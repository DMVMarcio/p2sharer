//! Consent-scoped chat file streams over Iroh QUIC.
//!
//! Unlike the direct TLS path, Iroh traverses NATs: it hole-punches a direct UDP path when
//! it can and otherwise relays the encrypted QUIC stream, and it migrates the connection
//! when either side changes networks. The endpoint is ephemeral per process (no long-lived
//! identifier) and publishes nothing to DNS: its address travels only inside the sender's
//! signed room acceptance. File bytes go from disk to disk without entering the WebView.
use crate::chat_files::{self, ChatFileState};
use iroh::{
    endpoint::presets, Endpoint, EndpointAddr, EndpointId, RelayMode, RelayUrl, TransportAddr,
};
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, net::SocketAddr, str::FromStr, sync::Mutex, time::Duration};
use subtle::ConstantTimeEq;
use tauri::{ipc::Channel, Manager, State};
use tokio::{
    io::AsyncReadExt,
    sync::{OnceCell, Semaphore},
    task::AbortHandle,
    time::{timeout, Instant},
};

const ALPN: &[u8] = b"p2sharer/chat-file/1";
/// Relay setup and hole punching take longer than a LAN TLS dial.
const OFFER_LIFETIME: Duration = Duration::from_secs(60);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
const IO_TIMEOUT: Duration = Duration::from_secs(30);
const ONLINE_WAIT: Duration = Duration::from_secs(5);
const BUFFER: usize = 256 * 1024;
const MAX_TRANSFERS: usize = 8;
const MAX_ADDRESSES: usize = 8;

struct PendingOffer {
    id: String,
    token: String,
    source: std::fs::File,
    size: u64,
    expires: Instant,
}

#[derive(Default)]
pub struct IrohFileState {
    endpoint: OnceCell<Endpoint>,
    offers: Mutex<Vec<PendingOffer>>,
    tasks: Mutex<HashMap<String, AbortHandle>>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IrohFileOffer {
    pub endpoint_id: String,
    pub relay_url: Option<String>,
    pub addresses: Vec<String>,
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
    if !valid_token(&offer.token)
        || offer.endpoint_id.len() > 80
        || offer.addresses.len() > MAX_ADDRESSES
    {
        return Err("Invalid Iroh file offer".into());
    }
    let id = EndpointId::from_str(&offer.endpoint_id).map_err(|_| "Invalid Iroh endpoint")?;
    let mut addrs = Vec::new();
    if let Some(relay) = &offer.relay_url {
        if relay.len() > 256 || !relay.starts_with("https://") {
            return Err("Invalid Iroh relay".into());
        }
        addrs.push(TransportAddr::Relay(
            RelayUrl::from_str(relay).map_err(|_| "Invalid Iroh relay")?,
        ));
    }
    for address in &offer.addresses {
        if address.len() > 64 {
            return Err("Invalid Iroh address".into());
        }
        let socket = SocketAddr::from_str(address).map_err(|_| "Invalid Iroh address")?;
        if socket.port() == 0 || socket.ip().is_unspecified() || socket.ip().is_multicast() {
            return Err("Invalid Iroh address".into());
        }
        addrs.push(TransportAddr::Ip(socket));
    }
    if addrs.is_empty() {
        return Err("Iroh offer has no route".into());
    }
    Ok(EndpointAddr::new(id).with_addrs(addrs))
}

async fn shared_endpoint(app: &tauri::AppHandle) -> Result<Endpoint, String> {
    let state = app.state::<IrohFileState>();
    state
        .endpoint
        .get_or_try_init(|| async {
            let endpoint = Endpoint::builder(presets::Minimal)
                .relay_mode(RelayMode::Default)
                .alpns(vec![ALPN.to_vec()])
                .bind()
                .await
                .map_err(|e| e.to_string())?;
            tokio::spawn(accept_loop(app.clone(), endpoint.clone()));
            Ok::<_, String>(endpoint)
        })
        .await
        .cloned()
}

async fn accept_loop(app: tauri::AppHandle, endpoint: Endpoint) {
    // Unsolicited connections are expected on a public UDP socket; bound concurrent work.
    let limit = std::sync::Arc::new(Semaphore::new(MAX_TRANSFERS));
    while let Some(incoming) = endpoint.accept().await {
        let Ok(permit) = limit.clone().try_acquire_owned() else {
            continue;
        };
        let app = app.clone();
        tokio::spawn(async move {
            let _permit = permit;
            let _ = serve_connection(&app, incoming).await;
        });
    }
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

async fn serve_connection(
    app: &tauri::AppHandle,
    incoming: iroh::endpoint::Incoming,
) -> Result<(), String> {
    let connection = timeout(
        CONNECT_TIMEOUT,
        incoming.accept().map_err(|e| e.to_string())?,
    )
    .await
    .map_err(|_| "Iroh handshake timed out")?
    .map_err(|e| e.to_string())?;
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
        send_file(&mut send, offer.source, offer.size).await?;
        // Keep the connection until the receiver has read everything and closes it.
        let _ = timeout(IO_TIMEOUT, connection.closed()).await;
        Ok(())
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
    let endpoint = shared_endpoint(&app).await?;
    // A relay URL makes the offer dialable across NATs; direct addresses still work without it.
    let _ = timeout(ONLINE_WAIT, endpoint.online()).await;
    let addr = endpoint.addr();
    let token = format!("{}{}", chat_files::random_id()?, chat_files::random_id()?);
    let offer = IrohFileOffer {
        endpoint_id: endpoint.id().to_string(),
        relay_url: addr.relay_urls().next().map(|url| url.to_string()),
        addresses: addr
            .ip_addrs()
            .take(MAX_ADDRESSES)
            .map(|socket| socket.to_string())
            .collect(),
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
    let endpoint = shared_endpoint(app).await?;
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
    read_file(
        &mut recv,
        size,
        bytes,
        |offset, block| chat_files::write_download_bytes(&files, id, offset, block),
        |sent| progress.send(sent).map_err(|e| e.to_string()),
    )
    .await?;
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

    fn offer() -> IrohFileOffer {
        let key = iroh::SecretKey::generate();
        IrohFileOffer {
            endpoint_id: key.public().to_string(),
            relay_url: Some("https://relay.example.org./".into()),
            addresses: vec!["192.0.2.1:4433".into()],
            token: "a".repeat(64),
        }
    }

    #[tokio::test]
    async fn file_streams_between_two_endpoints_over_quic() {
        let bind = || async {
            Endpoint::builder(presets::Minimal)
                .relay_mode(RelayMode::Disabled)
                .alpns(vec![ALPN.to_vec()])
                .bind()
                .await
                .unwrap()
        };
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
        let addr = EndpointAddr::new(sender.id())
            .with_addrs(sender.addr().ip_addrs().map(|ip| TransportAddr::Ip(*ip)));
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

    #[tokio::test]
    #[ignore = "Uses the public n0 relay over the Internet; run explicitly to check relay reachability"]
    async fn relay_only_route_reaches_a_second_endpoint() {
        let bind = || async {
            Endpoint::builder(presets::Minimal)
                .relay_mode(RelayMode::Default)
                .alpns(vec![ALPN.to_vec()])
                .bind()
                .await
                .unwrap()
        };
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
        connection.close(0u32.into(), b"done");
        server.await.unwrap();
    }

    #[test]
    fn offers_are_bounded_before_dialing() {
        assert!(endpoint_addr(&offer()).is_ok());
        let mut invalid = offer();
        invalid.token.push('a');
        assert!(endpoint_addr(&invalid).is_err());
        let mut invalid = offer();
        invalid.relay_url = Some("http://relay.example.org/".into());
        assert!(endpoint_addr(&invalid).is_err());
        let mut invalid = offer();
        invalid.addresses = vec!["0.0.0.0:1".into()];
        assert!(endpoint_addr(&invalid).is_err());
        let mut invalid = offer();
        invalid.addresses = vec!["192.0.2.1:1".into(); MAX_ADDRESSES + 1];
        assert!(endpoint_addr(&invalid).is_err());
        let mut invalid = offer();
        invalid.relay_url = None;
        invalid.addresses.clear();
        assert!(endpoint_addr(&invalid).is_err());
    }
}
