//! The process-wide Iroh endpoint shared by native chat files and port tunnels.
//!
//! One UDP socket and one relay connection serve every protocol; incoming connections are
//! dispatched by ALPN. The key is ephemeral per process and nothing is published to DNS:
//! endpoint addresses only travel inside authenticated room messages.
use iroh::{
    endpoint::{presets, Connection, QuicTransportConfig, VarInt},
    Endpoint, EndpointAddr, EndpointId, RelayMode, RelayUrl, TransportAddr,
};
use serde::{Deserialize, Serialize};
use std::{net::SocketAddr, str::FromStr, sync::Arc, time::Duration};
use tauri::Manager;
use tokio::sync::{OnceCell, Semaphore};

pub const FILE_ALPN: &[u8] = b"p2sharer/chat-file/1";
pub const TUNNEL_ALPN: &[u8] = b"p2sharer/tunnel/1";
pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
const ONLINE_WAIT: Duration = Duration::from_secs(5);
const MAX_ADDRESSES: usize = 8;
const MAX_HANDSHAKES: usize = 16;
/// Unacknowledged bytes one stream may have in flight. A single QUIC stream moves at most
/// window / RTT, and the 1.25 MiB default capped a 60 ms path near 20 MB/s; 8 MiB leaves
/// the link bandwidth as the limit up to roughly 130 MB/s at that latency.
const STREAM_WINDOW: u32 = 8 * 1024 * 1024;
/// Connection-wide bound, so many tunnel streams cannot claim unbounded receive buffers.
const CONNECTION_WINDOW: u32 = 32 * 1024 * 1024;

#[derive(Default)]
pub struct IrohNode(OnceCell<Endpoint>);

/// Serializable endpoint address carried in signed or authenticated room messages.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct IrohAddress {
    pub endpoint_id: String,
    pub relay_url: Option<String>,
    #[serde(default)]
    pub addresses: Vec<String>,
}

impl IrohAddress {
    /// Parses and bounds a peer-supplied address before any connection attempt.
    pub fn to_endpoint_addr(&self) -> Result<EndpointAddr, String> {
        if self.endpoint_id.len() > 80 || self.addresses.len() > MAX_ADDRESSES {
            return Err("Invalid Iroh address".into());
        }
        let id = EndpointId::from_str(&self.endpoint_id).map_err(|_| "Invalid Iroh endpoint")?;
        let mut addrs = Vec::new();
        if let Some(relay) = &self.relay_url {
            if relay.len() > 256 || !relay.starts_with("https://") {
                return Err("Invalid Iroh relay".into());
            }
            addrs.push(TransportAddr::Relay(
                RelayUrl::from_str(relay).map_err(|_| "Invalid Iroh relay")?,
            ));
        }
        for address in &self.addresses {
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
            return Err("Iroh address has no route".into());
        }
        Ok(EndpointAddr::new(id).with_addrs(addrs))
    }
}

/// Returns the shared endpoint, binding it and starting its accept loop on first use.
pub async fn endpoint(app: &tauri::AppHandle) -> Result<Endpoint, String> {
    app.state::<IrohNode>()
        .0
        .get_or_try_init(|| async {
            let endpoint = bind(RelayMode::Default).await?;
            tokio::spawn(accept_loop(app.clone(), endpoint.clone()));
            Ok::<_, String>(endpoint)
        })
        .await
        .cloned()
}

/// Iroh's transport defaults with larger flow-control windows for bulk file and tunnel streams.
/// BBR3 replaces Cubic: a two-computer test lost ~0.3% of packets on a direct path, and Cubic
/// cut its window on each loss, capping 500–600 Mbps links near 280 Mbps.
fn transport_config() -> QuicTransportConfig {
    QuicTransportConfig::builder()
        .congestion_controller_factory(Arc::new(noq_proto::congestion::Bbr3Config::default()))
        .stream_receive_window(VarInt::from_u32(STREAM_WINDOW))
        .receive_window(VarInt::from_u32(CONNECTION_WINDOW))
        .send_window(u64::from(CONNECTION_WINDOW))
        .build()
}

pub async fn bind(relay: RelayMode) -> Result<Endpoint, String> {
    Endpoint::builder(presets::Minimal)
        .relay_mode(relay)
        .transport_config(transport_config())
        .alpns(vec![FILE_ALPN.to_vec(), TUNNEL_ALPN.to_vec()])
        .bind()
        .await
        .map_err(|e| e.to_string())
}

/// This endpoint's dialable address. When a relay is known, only the relay URL is offered:
/// the connection then always starts through the relay and Iroh promotes it to a direct
/// path in the background. Offering every local address instead lets the initial handshake
/// pick a path through a virtual adapter (Hyper-V, VirtualBox, VPN) and stall; it did in
/// about half of the attempts on a multi-adapter Windows host, while relay-first dials
/// completed every time and still reached a direct path. Without a relay (an offline LAN)
/// the IP addresses are offered. `relay_only` never offers IP addresses.
pub async fn local_address(endpoint: &Endpoint, relay_only: bool) -> IrohAddress {
    // A relay URL makes the address dialable across NATs; direct addresses work without it.
    let _ = tokio::time::timeout(ONLINE_WAIT, endpoint.online()).await;
    let addr = endpoint.addr();
    let relay_url = addr.relay_urls().next().map(|url| url.to_string());
    IrohAddress {
        endpoint_id: endpoint.id().to_string(),
        relay_url: relay_url.clone(),
        addresses: if relay_only || relay_url.is_some() {
            Vec::new()
        } else {
            addr.ip_addrs()
                .take(MAX_ADDRESSES)
                .map(|socket| socket.to_string())
                .collect()
        },
    }
}

async fn accept_loop(app: tauri::AppHandle, endpoint: Endpoint) {
    // Unsolicited connections are expected on a public UDP socket; bound concurrent work.
    let limit = Arc::new(Semaphore::new(MAX_HANDSHAKES));
    while let Some(incoming) = endpoint.accept().await {
        let Ok(permit) = limit.clone().try_acquire_owned() else {
            continue;
        };
        let app = app.clone();
        tokio::spawn(async move {
            let accepting = match incoming.accept() {
                Ok(accepting) => accepting,
                Err(_) => return,
            };
            let connection = match tokio::time::timeout(CONNECT_TIMEOUT, accepting).await {
                Ok(Ok(connection)) => connection,
                _ => return,
            };
            drop(permit);
            if connection.alpn() == FILE_ALPN {
                let _ = crate::chat_file_iroh::serve_connection(&app, connection).await;
            } else if connection.alpn() == TUNNEL_ALPN {
                crate::iroh_tunnel::accept(app, connection).await;
            } else {
                connection.close(2u32.into(), b"unknown protocol");
            }
        });
    }
}

/// Logs one line per finished bulk transfer: throughput, the route the bytes took and what
/// the congestion controller saw. Run on both sides, since only the sender's congestion
/// window limits throughput. Paths that closed mid-transfer no longer report their bytes.
pub(crate) fn log_transfer_summary(
    kind: &str,
    connection: &Connection,
    bytes: u64,
    elapsed: Duration,
    error: Option<&str>,
) {
    const MIB: u64 = 1024 * 1024;
    let seconds = elapsed.as_secs_f64().max(0.001);
    let (mut relay_bytes, mut direct_bytes) = (0u64, 0u64);
    let mut selected = None;
    for path in connection.paths().iter() {
        let stats = path.stats();
        let moved = stats.udp_tx.bytes + stats.udp_rx.bytes;
        if path.is_relay() {
            relay_bytes += moved;
        } else {
            direct_bytes += moved;
        }
        if path.is_selected() {
            selected = Some((path.is_relay(), stats));
        }
    }
    let totals = connection.stats();
    // The native logger keeps only warnings; INFO diagnostics go through log_msg.
    let message = format!(
        concat!(
            "{kind} transfer finished bytes={bytes} seconds={seconds:.1} mbps={:.0} ",
            "selected_relay={:?} direct_mib={} relay_mib={} rtt_ms={:?} cwnd_kib={:?} ",
            "estimate_mbps={:?} congestion_events={:?} lost_packets={} sent_packets={} error={:?}"
        ),
        bytes as f64 * 8.0 / seconds / 1e6,
        selected.as_ref().map(|(relay, _)| *relay),
        direct_bytes / MIB,
        relay_bytes / MIB,
        selected.as_ref().map(|(_, s)| s.rtt.as_millis()),
        selected.as_ref().map(|(_, s)| s.cwnd / 1024),
        selected
            .as_ref()
            .and_then(|(_, s)| s.bandwidth_estimate)
            .map(|bits| bits / 1_000_000),
        selected.as_ref().map(|(_, s)| s.congestion_events),
        totals.lost_packets,
        totals.sent_packets,
        error,
        kind = kind,
        bytes = bytes,
        seconds = seconds,
    );
    crate::logger::log_msg("INFO", "files.iroh", &message);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn address() -> IrohAddress {
        IrohAddress {
            endpoint_id: iroh::SecretKey::generate().public().to_string(),
            relay_url: Some("https://relay.example.org./".into()),
            addresses: vec!["192.0.2.1:4433".into()],
        }
    }

    #[test]
    fn addresses_are_bounded_before_dialing() {
        assert!(address().to_endpoint_addr().is_ok());
        let mut invalid = address();
        invalid.relay_url = Some("http://relay.example.org/".into());
        assert!(invalid.to_endpoint_addr().is_err());
        let mut invalid = address();
        invalid.addresses = vec!["0.0.0.0:1".into()];
        assert!(invalid.to_endpoint_addr().is_err());
        let mut invalid = address();
        invalid.addresses = vec!["192.0.2.1:1".into(); MAX_ADDRESSES + 1];
        assert!(invalid.to_endpoint_addr().is_err());
        let mut invalid = address();
        invalid.relay_url = None;
        invalid.addresses.clear();
        assert!(invalid.to_endpoint_addr().is_err());
        let mut invalid = address();
        invalid.endpoint_id = "not-a-key".into();
        assert!(invalid.to_endpoint_addr().is_err());
    }
}
