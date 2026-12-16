//! Consent-scoped chat file streams over Iroh QUIC.
//!
//! Unlike the direct TLS path, Iroh traverses NATs: it hole-punches a direct UDP path when
//! it can and otherwise relays the encrypted QUIC stream, and it migrates the connection
//! when either side changes networks. The endpoint is ephemeral per process (no long-lived
//! identifier) and publishes nothing to DNS: its address travels only inside the sender's
//! signed room acceptance. File bytes go from disk to disk without entering the WebView.
use crate::{
    chat_files::{self, ChatFileState},
    iroh_node::{self, IrohAddress, CONNECT_TIMEOUT, FILE_ALPN as ALPN},
};
use iroh::EndpointAddr;
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, sync::Mutex, time::Duration};
use subtle::ConstantTimeEq;
use tauri::{ipc::Channel, Manager, State};
use tokio::{
    io::AsyncReadExt,
    task::AbortHandle,
    time::{timeout, Instant},
};

/// Relay setup and hole punching take longer than a LAN TLS dial.
const OFFER_LIFETIME: Duration = Duration::from_secs(60);
const IO_TIMEOUT: Duration = Duration::from_secs(30);
const BUFFER: usize = 256 * 1024;
const MAX_TRANSFERS: usize = 8;

struct PendingOffer {
    id: String,
    token: String,
    source: std::fs::File,
    size: u64,
    expires: Instant,
}

#[derive(Default)]
pub struct IrohFileState {
    offers: Mutex<Vec<PendingOffer>>,
    tasks: Mutex<HashMap<String, AbortHandle>>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IrohFileOffer {
    #[serde(flatten)]
    pub address: IrohAddress,
    pub token: String,
}

#[derive(Serialize)]
pub struct IrohFileResult {
    bytes: u64,
    error: Option<String>,
}

fn valid_token(token: &str) -> bool {
    token.len() == 64 && token.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Parses and bounds a peer-supplied offer before any connection attempt.
fn endpoint_addr(offer: &IrohFileOffer) -> Result<EndpointAddr, String> {
    if !valid_token(&offer.token) {
        return Err("Invalid Iroh file offer".into());
    }
    offer.address.to_endpoint_addr()
}

fn take_offer(app: &tauri::AppHandle, token: &[u8]) -> Option<PendingOffer> {
    let state = app.state::<IrohFileState>();
    let mut offers = state.offers.lock().ok()?;
    let now = Instant::now();
    offers.retain(|offer| offer.expires > now);
    let index = offers
        .iter()
        .position(|offer| bool::from(offer.token.as_bytes().ct_eq(token)))?;
    Some(offers.swap_remove(index))
}

pub(crate) async fn serve_connection(
    app: &tauri::AppHandle,
    connection: iroh::endpoint::Connection,
) -> Result<(), String> {
    let (mut send, mut recv) = timeout(Duration::from_secs(5), connection.accept_bi())
        .await
        .map_err(|_| "Iroh stream timed out")?
        .map_err(|e| e.to_string())?;
    let mut token = [0u8; 64];
    timeout(Duration::from_secs(5), recv.read_exact(&mut token))
        .await
        .map_err(|_| "Iroh capability timed out")?
        .map_err(|e| e.to_string())?;
    let Some(offer) = take_offer(app, &token) else {
        connection.close(1u32.into(), b"invalid capability");
        return Err("Invalid file capability".into());
    };
    let task_id = offer.id.clone();
    let task = tokio::spawn(async move {
        let started = Instant::now();
        let sent = send_file(&mut send, offer.source, offer.size).await;
        // Keep the connection until the receiver has read everything and closes it.
        if sent.is_ok() {
            let _ = timeout(IO_TIMEOUT, connection.closed()).await;
        }
        iroh_node::log_transfer_summary(
            "send",
            &connection,
            if sent.is_ok() { offer.size } else { 0 },
            started.elapsed(),
            sent.as_ref().err().map(String::as_str),
        );
        sent
    });
    if let Ok(mut tasks) = app.state::<IrohFileState>().tasks.lock() {
        tasks.insert(task_id.clone(), task.abort_handle());
    }
    let result = task.await.map_err(|e| e.to_string())?;
    if let Ok(mut tasks) = app.state::<IrohFileState>().tasks.lock() {
        tasks.remove(&task_id);
    }
    result
}

async fn send_file(
    send: &mut iroh::endpoint::SendStream,
    source: std::fs::File,
    size: u64,
) -> Result<(), String> {
    let mut file = tokio::fs::File::from_std(source).take(size);
    let mut buffer = vec![0u8; BUFFER];
    let mut sent = 0;
    while sent < size {
        let count = file.read(&mut buffer).await.map_err(|e| e.to_string())?;
        if count == 0 {
            return Err("Source size changed".to_string());
        }
        timeout(IO_TIMEOUT, send.write_all(&buffer[..count]))
            .await
            .map_err(|_| "Iroh file send timed out")?
            .map_err(|e| e.to_string())?;
        sent += count as u64;
    }
    send.finish().map_err(|e| e.to_string())
}

/// Reads exactly `size` bytes, handing bounded coalesced blocks to `write` (which returns
/// the new contiguous offset) and reporting progress at most every 100 ms.
async fn read_file(
    recv: &mut iroh::endpoint::RecvStream,
    size: u64,
    bytes: &mut u64,
    mut write: impl FnMut(u64, &[u8]) -> Result<u64, String>,
    mut progress: impl FnMut(u64) -> Result<(), String>,
) -> Result<(), String> {
    let mut buffer = vec![0u8; BUFFER];
    let mut last = Instant::now();
    while *bytes < size {
        let limit = (BUFFER as u64).min(size - *bytes) as usize;
        let mut filled = 0;
        // Coalesce QUIC frames into bounded disk writes; the timeout applies per stalled read.
        while filled < limit {
            let count = timeout(IO_TIMEOUT, recv.read(&mut buffer[filled..limit]))
                .await
                .map_err(|_| "Iroh file receive timed out")?
                .map_err(|e| e.to_string())?
                .ok_or("Incomplete Iroh file transfer")?;
            filled += count;
            if last.elapsed() >= Duration::from_millis(100) {
                break;
            }
        }
        *bytes = write(*bytes, &buffer[..filled])?;
        if last.elapsed() >= Duration::from_millis(100) {
            progress(*bytes)?;
            last = Instant::now();
        }
    }
    progress(*bytes)
}

/// Binds the endpoint and reaches a relay ahead of time. Both can take seconds on first use,
/// which otherwise lands between the author's consent and the first byte.
#[tauri::command]
pub async fn warm_iroh_chat_files(app: tauri::AppHandle) -> Result<(), String> {
    let endpoint = iroh_node::endpoint(&app).await?;
    let _ = timeout(CONNECT_TIMEOUT, endpoint.online()).await;
    Ok(())
}

#[tauri::command]
pub async fn offer_iroh_chat_file(
    app: tauri::AppHandle,
    files: State<'_, ChatFileState>,
    id: String,
    source_id: String,
    size: u64,
) -> Result<IrohFileOffer, String> {
    if id.is_empty() || id.len() > 80 {
        return Err("Invalid transfer ID".into());
    }
    let source = chat_files::open_direct_source(&files, &source_id, size)?;
    let endpoint = iroh_node::endpoint(&app).await?;
    let token = format!("{}{}", chat_files::random_id()?, chat_files::random_id()?);
    let offer = IrohFileOffer {
        address: iroh_node::local_address(&endpoint, false).await,
        token: token.clone(),
    };
    let state = app.state::<IrohFileState>();
    let mut offers = state.offers.lock().map_err(|e| e.to_string())?;
    let now = Instant::now();
    offers.retain(|offer| offer.expires > now);
    if offers.len() >= MAX_TRANSFERS || offers.iter().any(|offer| offer.id == id) {
        return Err("Too many Iroh file transfers".into());
    }
    offers.push(PendingOffer {
        id,
        token,
        source,
        size,
        expires: now + OFFER_LIFETIME,
    });
    Ok(offer)
}

async fn receive(
    app: &tauri::AppHandle,
    id: &str,
    addr: EndpointAddr,
    token: String,
    size: u64,
    progress: Channel<u64>,
    bytes: &mut u64,
) -> Result<(), String> {
    let endpoint = iroh_node::endpoint(app).await?;
    let connection = timeout(CONNECT_TIMEOUT, endpoint.connect(addr, ALPN))
        .await
        .map_err(|_| "Iroh connection timed out")?
        .map_err(|e| e.to_string())?;
    let (mut send, mut recv) = connection.open_bi().await.map_err(|e| e.to_string())?;
    send.write_all(token.as_bytes())
        .await
        .map_err(|e| e.to_string())?;
    send.finish().map_err(|e| e.to_string())?;
    let files = app.state::<ChatFileState>();
    let started = Instant::now();
    let result = read_file(
        &mut recv,
        size,
        bytes,
        |offset, block| chat_files::write_download_bytes(&files, id, offset, block),
        |sent| progress.send(sent).map_err(|e| e.to_string()),
    )
    .await;
    iroh_node::log_transfer_summary(
        "receive",
        &connection,
        *bytes,
        started.elapsed(),
        result.as_ref().err().map(String::as_str),
    );
    result?;
    connection.close(0u32.into(), b"done");
    Ok(())
}

#[tauri::command]
pub async fn receive_iroh_chat_file(
    app: tauri::AppHandle,
    state: State<'_, IrohFileState>,
    id: String,
    offer: IrohFileOffer,
    size: u64,
    progress: Channel<u64>,
) -> Result<IrohFileResult, String> {
    chat_files::validate_direct_download(&app.state::<ChatFileState>(), &id, size)?;
    let addr = endpoint_addr(&offer)?;
    let (start, started) = tokio::sync::oneshot::channel();
    let task_app = app.clone();
    let task_id = id.clone();
    let task = {
        let mut tasks = state.tasks.lock().map_err(|e| e.to_string())?;
        tasks.retain(|_, task| !task.is_finished());
        if tasks.len() >= MAX_TRANSFERS || tasks.contains_key(&id) {
            return Err("Too many Iroh file transfers".into());
        }
        let task = tokio::spawn(async move {
            let _ = started.await;
            let mut bytes = 0;
            let error = receive(
                &task_app,
                &task_id,
                addr,
                offer.token,
                size,
                progress,
                &mut bytes,
            )
            .await
            .err();
            IrohFileResult { bytes, error }
        });
        tasks.insert(id.clone(), task.abort_handle());
        let _ = start.send(());
        task
    };
    let result = task.await.map_err(|e| e.to_string());
    if let Ok(mut tasks) = state.tasks.lock() {
        tasks.remove(&id);
    }
    result
}

#[tauri::command]
pub fn cancel_iroh_chat_file(state: State<'_, IrohFileState>, id: String) {
    if let Ok(mut offers) = state.offers.lock() {
        offers.retain(|offer| offer.id != id);
    }
    if let Ok(mut tasks) = state.tasks.lock() {
        if let Some(task) = tasks.remove(&id) {
            task.abort();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use iroh::{RelayMode, TransportAddr};

    fn offer() -> IrohFileOffer {
        IrohFileOffer {
            address: IrohAddress {
                endpoint_id: iroh::SecretKey::generate().public().to_string(),
                relay_url: Some("https://relay.example.org./".into()),
                addresses: vec!["192.0.2.1:4433".into()],
            },
            token: "a".repeat(64),
        }
    }

    #[tokio::test]
    async fn file_streams_between_two_endpoints_over_quic() {
        let bind = || async { iroh_node::bind(RelayMode::Disabled).await.unwrap() };
        let (sender, receiver) = (bind().await, bind().await);
        let expected: Vec<u8> = (0..BUFFER * 2 + 4099).map(|i| (i % 251) as u8).collect();
        let path = std::env::temp_dir().join(format!(
            "p2sharer-iroh-{}.bin",
            chat_files::random_id().unwrap()
        ));
        std::fs::write(&path, &expected).unwrap();
        let source = std::fs::File::open(&path).unwrap();
        let size = expected.len() as u64;
        let server = tokio::spawn({
            let sender = sender.clone();
            async move {
                let connection = sender
                    .accept()
                    .await
                    .unwrap()
                    .accept()
                    .unwrap()
                    .await
                    .unwrap();
                let (mut send, mut recv) = connection.accept_bi().await.unwrap();
                let mut token = [0u8; 64];
                recv.read_exact(&mut token).await.unwrap();
                assert_eq!(&token, &[b'a'; 64]);
                send_file(&mut send, source, size).await.unwrap();
                let _ = timeout(IO_TIMEOUT, connection.closed()).await;
            }
        });
        // Production dials relay-first; without a relay here, use the one loopback path.
        let port = sender
            .addr()
            .ip_addrs()
            .find(|ip| ip.is_ipv4())
            .unwrap()
            .port();
        let addr = EndpointAddr::new(sender.id()).with_addrs([TransportAddr::Ip(
            std::net::SocketAddr::from(([127, 0, 0, 1], port)),
        )]);
        let connection = receiver.connect(addr, ALPN).await.unwrap();
        assert_eq!(
            connection.remote_id(),
            sender.id(),
            "the dialed key authenticates the sender"
        );
        let (mut send, mut recv) = connection.open_bi().await.unwrap();
        send.write_all(&[b'a'; 64]).await.unwrap();
        send.finish().unwrap();
        let mut received = Vec::new();
        let mut bytes = 0;
        read_file(
            &mut recv,
            size,
            &mut bytes,
            |offset, block| {
                assert_eq!(offset as usize, received.len());
                received.extend_from_slice(block);
                Ok(received.len() as u64)
            },
            |_| Ok(()),
        )
        .await
        .unwrap();
        connection.close(0u32.into(), b"done");
        server.await.unwrap();
        assert_eq!(received, expected);
        std::fs::remove_file(path).unwrap();
    }

    const BULK_MIB: usize = 32;

    #[tokio::test]
    #[ignore = "Uses the public n0 relay over the Internet; run explicitly to check relay reachability"]
    async fn relay_only_route_reaches_a_second_endpoint() {
        let bind = || async { iroh_node::bind(RelayMode::Default).await.unwrap() };
        let (sender, receiver) = (bind().await, bind().await);
        timeout(Duration::from_secs(15), sender.online())
            .await
            .expect("sender reached a relay");
        let relay = sender
            .addr()
            .relay_urls()
            .next()
            .cloned()
            .expect("relay url");
        let server = tokio::spawn({
            let sender = sender.clone();
            async move {
                let connection = sender
                    .accept()
                    .await
                    .unwrap()
                    .accept()
                    .unwrap()
                    .await
                    .unwrap();
                let (mut send, mut recv) = connection.accept_bi().await.unwrap();
                let mut probe = [0u8; 4];
                recv.read_exact(&mut probe).await.unwrap();
                send.write_all(&probe).await.unwrap();
                // Keep streaming while Iroh may promote the relayed path to a direct one.
                let block = vec![7u8; 1 << 20];
                for _ in 0..BULK_MIB {
                    send.write_all(&block).await.unwrap();
                }
                send.finish().unwrap();
                let _ = timeout(IO_TIMEOUT, connection.closed()).await;
            }
        });
        // Only the relay URL: no IP addresses, as when neither side can be reached directly.
        let started = Instant::now();
        let addr = EndpointAddr::new(sender.id()).with_addrs([TransportAddr::Relay(relay)]);
        let connection = timeout(CONNECT_TIMEOUT, receiver.connect(addr, ALPN))
            .await
            .unwrap()
            .unwrap();
        let (mut send, mut recv) = connection.open_bi().await.unwrap();
        send.write_all(b"ping").await.unwrap();
        send.finish().unwrap();
        let mut echo = [0u8; 4];
        recv.read_exact(&mut echo).await.unwrap();
        assert_eq!(&echo, b"ping");
        eprintln!(
            "relay connection and echo in {} ms",
            started.elapsed().as_millis()
        );
        let bulk = Instant::now();
        let mut buffer = vec![0u8; BUFFER];
        let mut total = 0usize;
        while let Some(count) = timeout(IO_TIMEOUT, recv.read(&mut buffer))
            .await
            .unwrap()
            .unwrap()
        {
            total += count;
        }
        assert_eq!(
            total,
            BULK_MIB << 20,
            "a path upgrade must not interrupt the stream"
        );
        let seconds = bulk.elapsed().as_secs_f64();
        let paths = connection.paths();
        let selected = paths.iter().find(|path| path.is_selected());
        eprintln!(
            "{} MiB in {:.2}s ({:.1} MiB/s); selected path relay={:?}",
            BULK_MIB,
            seconds,
            BULK_MIB as f64 / seconds,
            selected.map(|path| path.is_relay())
        );
        connection.close(0u32.into(), b"done");
        server.await.unwrap();
    }

    #[test]
    fn offers_keep_the_flat_wire_shape_and_require_a_capability() {
        let json = serde_json::to_value(offer()).unwrap();
        for key in ["endpointId", "relayUrl", "addresses", "token"] {
            assert!(json.get(key).is_some(), "missing {key}");
        }
        assert!(endpoint_addr(&offer()).is_ok());
        let mut invalid = offer();
        invalid.token.push('a');
        assert!(endpoint_addr(&invalid).is_err());
        let mut invalid = offer();
        invalid.address.addresses = vec!["0.0.0.0:1".into()];
        assert!(endpoint_addr(&invalid).is_err());
    }
}
