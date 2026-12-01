//! Port tunnel and virtual network links over the shared Iroh QUIC endpoint.
//!
//! The existing Rust WebRTC link (`native_tunnel`) still forms in parallel as a fallback.
//! Iroh adds QUIC congestion control, hole punching with relay fallback and connection
//! migration across network changes. Reliable frames travel on one ordered bidirectional
//! stream with length prefixes; UDP and virtual network packets use unreliable QUIC
//! datagrams, falling back to the reliable stream when a packet exceeds the path's
//! datagram size. Links are authenticated by the remote endpoint key received through
//! the room's authenticated tunnel signaling, then bound to one (scope, peer).
use crate::iroh_node::{self, IrohAddress, CONNECT_TIMEOUT, TUNNEL_ALPN};
use bytes::{Bytes, BytesMut};
use iroh::endpoint::{Connection, RecvStream, SendStream};
use std::{
    collections::{HashMap, HashSet},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, LazyLock, Mutex,
    },
    time::{Duration, Instant},
};
use tokio::{sync::mpsc, time::timeout};

const MAX_FRAME: usize = 256 * 1024;
const MAX_LINKS: usize = 64;
const EXPECTATION_LIFETIME: Duration = Duration::from_secs(60);
const HELLO_TIMEOUT: Duration = Duration::from_secs(10);
const HELLO_ACK: u8 = 1;

struct IrohLink {
    generation: u64,
    connection: Connection,
    reliable: mpsc::Sender<Bytes>,
    open: AtomicBool,
    /// Whether the selected path is a direct IP path rather than the relay.
    direct: AtomicBool,
}

/// A responder accepts one connection from the endpoint key announced for (scope, peer).
struct Expectation {
    scope: String,
    peer: String,
    expires: Instant,
}

static LINKS: LazyLock<Mutex<HashMap<(String, String), Arc<IrohLink>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static EXPECTED: LazyLock<Mutex<HashMap<String, Expectation>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static GENERATION: AtomicU64 = AtomicU64::new(1);

fn link(scope: &str, peer: &str) -> Option<Arc<IrohLink>> {
    let links = LINKS.lock().ok()?;
    links
        .get(&(scope.to_owned(), peer.to_owned()))
        .filter(|link| link.open.load(Ordering::Acquire))
        .cloned()
}

pub fn is_open(scope: &str, peer: &str) -> bool {
    link(scope, peer).is_some()
}

/// `None` without an open link; otherwise whether its selected path is direct.
pub fn is_direct(scope: &str, peer: &str) -> Option<bool> {
    link(scope, peer).map(|link| link.direct.load(Ordering::Acquire))
}

/// This side's address for a tunnel offer or answer, or `None` when Iroh is unavailable.
pub async fn local_address(app: &tauri::AppHandle, relay_only: bool) -> Option<IrohAddress> {
    let endpoint = iroh_node::endpoint(app).await.ok()?;
    Some(iroh_node::local_address(&endpoint, relay_only).await)
}

/// Registers the initiator's key so its incoming connection is bound to (scope, peer).
pub fn expect(scope: &str, peer: &str, remote: &IrohAddress) -> Result<(), String> {
    remote.to_endpoint_addr()?;
    let mut expected = EXPECTED.lock().map_err(|e| e.to_string())?;
    let now = Instant::now();
    expected.retain(|_, expectation| expectation.expires > now);
    if expected.len() >= MAX_LINKS && !expected.contains_key(&remote.endpoint_id) {
        return Err("Too many pending Iroh tunnel links".into());
    }
    expected.insert(
        remote.endpoint_id.clone(),
        Expectation {
            scope: scope.to_owned(),
            peer: peer.to_owned(),
            expires: now + EXPECTATION_LIFETIME,
        },
    );
    Ok(())
}

/// Initiator side: dials the responder's announced endpoint and binds the link.
pub async fn dial(
    app: tauri::AppHandle,
    scope: String,
    peer: String,
    remote: IrohAddress,
) -> Result<(), String> {
    let addr = remote.to_endpoint_addr()?;
    let endpoint = iroh_node::endpoint(&app).await?;
    let connection = timeout(CONNECT_TIMEOUT, endpoint.connect(addr, TUNNEL_ALPN))
        .await
        .map_err(|_| "Iroh tunnel connection timed out")?
        .map_err(|e| e.to_string())?;
    let (mut send, mut recv) = connection.open_bi().await.map_err(|e| e.to_string())?;
    if let Err(error) = timeout(HELLO_TIMEOUT, dial_handshake(&mut send, &mut recv, &scope))
        .await
        .unwrap_or(Err("Iroh tunnel handshake timed out".into()))
    {
        connection.close(1u32.into(), b"handshake failed");
        return Err(error);
    }
    install(app, scope, peer, connection, send, recv);
    Ok(())
}

/// Dialer: names the scope and waits until the acceptor has bound the link, so no frame
/// is sent into a connection the other side never finished accepting.
pub(crate) async fn dial_handshake(
    send: &mut SendStream,
    recv: &mut RecvStream,
    scope: &str,
) -> Result<(), String> {
    let mut hello = Vec::with_capacity(1 + scope.len());
    hello.push(scope.len() as u8);
    hello.extend_from_slice(scope.as_bytes());
    send.write_all(&hello).await.map_err(|e| e.to_string())?;
    let mut ack = [0u8; 1];
    recv.read_exact(&mut ack).await.map_err(|e| e.to_string())?;
    if ack[0] == HELLO_ACK {
        Ok(())
    } else {
        Err("Iroh tunnel was refused".into())
    }
}

/// Acceptor: reads the dialer's scope; `confirm` acknowledges it once it is authorized.
pub(crate) async fn read_hello(recv: &mut RecvStream) -> Result<Vec<u8>, String> {
    let mut length = [0u8; 1];
    recv.read_exact(&mut length)
        .await
        .map_err(|e| e.to_string())?;
    let mut scope = vec![0u8; length[0] as usize];
    recv.read_exact(&mut scope)
        .await
        .map_err(|e| e.to_string())?;
    Ok(scope)
}

pub(crate) async fn confirm_hello(send: &mut SendStream) -> Result<(), String> {
    send.write_all(&[HELLO_ACK])
        .await
        .map_err(|e| e.to_string())
}

/// Responder side: called by the shared endpoint for each tunnel-ALPN connection.
pub async fn accept(app: tauri::AppHandle, connection: Connection) {
    let remote = connection.remote_id().to_string();
    let expectation = EXPECTED
        .lock()
        .ok()
        .and_then(|mut expected| expected.remove(&remote));
    let Some(expectation) = expectation.filter(|expectation| expectation.expires > Instant::now())
    else {
        connection.close(1u32.into(), b"unexpected tunnel peer");
        return;
    };
    let hello = async {
        let (mut send, mut recv) = connection.accept_bi().await.map_err(|e| e.to_string())?;
        let scope = read_hello(&mut recv).await?;
        if scope != expectation.scope.as_bytes() {
            return Err("Iroh tunnel scope mismatch".to_string());
        }
        confirm_hello(&mut send).await?;
        Ok::<_, String>((send, recv))
    };
    match timeout(HELLO_TIMEOUT, hello).await {
        Ok(Ok((send, recv))) => install(
            app,
            expectation.scope,
            expectation.peer,
            connection,
            send,
            recv,
        ),
        _ => connection.close(1u32.into(), b"invalid tunnel hello"),
    }
}

fn install(
    app: tauri::AppHandle,
    scope: String,
    peer: String,
    connection: Connection,
    send: SendStream,
    recv: RecvStream,
) {
    let generation = GENERATION.fetch_add(1, Ordering::Relaxed);
    let (reliable, outgoing) = mpsc::channel::<Bytes>(2048);
    let link = Arc::new(IrohLink {
        generation,
        connection: connection.clone(),
        reliable,
        open: AtomicBool::new(true),
        direct: AtomicBool::new(false),
    });
    let previous = {
        let Ok(mut links) = LINKS.lock() else { return };
        if links.len() >= MAX_LINKS && !links.contains_key(&(scope.clone(), peer.clone())) {
            connection.close(1u32.into(), b"tunnel link limit");
            return;
        }
        links.insert((scope.clone(), peer.clone()), link.clone())
    };
    if let Some(old) = previous {
        close(&old);
    }
    tokio::spawn(write_frames(link.clone(), send, outgoing));
    tokio::spawn(read_frames(
        app.clone(),
        scope.clone(),
        peer.clone(),
        link.clone(),
        recv,
    ));
    tokio::spawn(read_datagrams(
        app,
        scope.clone(),
        peer.clone(),
        connection.clone(),
    ));
    tokio::spawn(watch_paths(link.clone(), connection.clone()));
    tokio::spawn(async move {
        connection.closed().await;
        link.open.store(false, Ordering::Release);
        if let Ok(mut links) = LINKS.lock() {
            if links
                .get(&(scope.clone(), peer.clone()))
                .is_some_and(|current| current.generation == generation)
            {
                links.remove(&(scope, peer));
            }
        }
    });
}

/// Tracks whether the connection runs on a direct path; the stream ends when it closes.
async fn watch_paths(link: Arc<IrohLink>, connection: Connection) {
    use futures_util::StreamExt;
    let mut paths = connection.paths_stream();
    while let Some(snapshot) = paths.next().await {
        let direct = snapshot
            .iter()
            .any(|path| path.is_selected() && path.is_ip());
        link.direct.store(direct, Ordering::Release);
    }
}

/// Writes one length-prefixed frame on the ordered stream.
pub(crate) async fn write_frame(send: &mut SendStream, frame: &[u8]) -> Result<(), String> {
    let mut buffer = BytesMut::with_capacity(4 + frame.len());
    buffer.extend_from_slice(&(frame.len() as u32).to_be_bytes());
    buffer.extend_from_slice(frame);
    send.write_all(&buffer).await.map_err(|e| e.to_string())
}

/// Reads one length-prefixed frame; `None` when the stream ended or the frame is invalid.
pub(crate) async fn read_frame(recv: &mut RecvStream) -> Option<Vec<u8>> {
    let mut length = [0u8; 4];
    recv.read_exact(&mut length).await.ok()?;
    let length = u32::from_be_bytes(length) as usize;
    if length == 0 || length > MAX_FRAME {
        return None;
    }
    let mut frame = vec![0u8; length];
    recv.read_exact(&mut frame).await.ok()?;
    Some(frame)
}

/// Whether `frame` fits a QUIC datagram on the current path.
pub(crate) fn fits_datagram(connection: &Connection, frame: &[u8]) -> bool {
    connection
        .max_datagram_size()
        .is_some_and(|limit| frame.len() <= limit)
}

async fn write_frames(
    link: Arc<IrohLink>,
    mut send: SendStream,
    mut outgoing: mpsc::Receiver<Bytes>,
) {
    while let Some(frame) = outgoing.recv().await {
        if write_frame(&mut send, &frame).await.is_err() {
            break;
        }
    }
    close(&link);
}

async fn read_frames(
    app: tauri::AppHandle,
    scope: String,
    peer: String,
    link: Arc<IrohLink>,
    mut recv: RecvStream,
) {
    let reliable = crate::native_tunnel::reliable_worker(app.clone(), scope.clone(), peer.clone());
    while let Some(frame) = read_frame(&mut recv).await {
        if !crate::native_tunnel::dispatch_frame(&app, &scope, &peer, &reliable, frame).await {
            break;
        }
    }
    close(&link);
}

async fn read_datagrams(
    app: tauri::AppHandle,
    scope: String,
    peer: String,
    connection: Connection,
) {
    while let Ok(datagram) = connection.read_datagram().await {
        crate::native_tunnel::dispatch_datagram(&app, &scope, &peer, &datagram).await;
    }
}

fn close(link: &IrohLink) {
    link.open.store(false, Ordering::Release);
    link.connection.close(0u32.into(), b"closed");
}

/// Sends an ordered reliable frame. Returns false when no open link can take it.
pub fn try_send_reliable(scope: &str, peer: &str, frame: Bytes) -> bool {
    link(scope, peer).is_some_and(|link| link.reliable.try_send(frame).is_ok())
}

/// Sends an unreliable frame as a QUIC datagram, or on the reliable stream when it is larger
/// than the current path allows.
pub fn try_send_datagram(scope: &str, peer: &str, frame: Bytes) -> bool {
    let Some(link) = link(scope, peer) else {
        return false;
    };
    if fits_datagram(&link.connection, &frame) {
        // A full send buffer drops the datagram, like the WebRTC zero-retransmit channel.
        let _ = link.connection.send_datagram(frame);
        true
    } else {
        link.reliable.try_send(frame).is_ok()
    }
}

pub fn retain_peers(scope: &str, peers: &HashSet<String>) {
    let removed: Vec<Arc<IrohLink>> = match LINKS.lock() {
        Ok(mut links) => {
            let keys: Vec<_> = links
                .keys()
                .filter(|(s, p)| s == scope && !peers.contains(p))
                .cloned()
                .collect();
            keys.into_iter()
                .filter_map(|key| links.remove(&key))
                .collect()
        }
        Err(_) => Vec::new(),
    };
    removed.iter().for_each(|link| close(link));
    if let Ok(mut expected) = EXPECTED.lock() {
        expected.retain(|_, expectation| {
            expectation.scope != scope || peers.contains(&expectation.peer)
        });
    }
}

pub fn stop_scope(scope: &str) {
    retain_peers(scope, &HashSet::new());
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expectations_require_a_valid_address_and_follow_membership() {
        let remote = IrohAddress {
            endpoint_id: iroh::SecretKey::generate().public().to_string(),
            relay_url: Some("https://relay.example.org./".into()),
            addresses: Vec::new(),
        };
        let scope = "e".repeat(32);
        expect(&scope, "peer-a", &remote).unwrap();
        assert!(EXPECTED.lock().unwrap().contains_key(&remote.endpoint_id));
        retain_peers(&scope, &HashSet::from(["peer-b".to_owned()]));
        assert!(
            !EXPECTED.lock().unwrap().contains_key(&remote.endpoint_id),
            "a departed peer's expectation is dropped"
        );
        let invalid = IrohAddress {
            relay_url: None,
            ..remote
        };
        assert!(expect(&scope, "peer-a", &invalid).is_err());
    }
}
