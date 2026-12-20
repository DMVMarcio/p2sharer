//! Native H264 -> RTP/SRTP. No decoded pixels or browser encoder enter this transport.
use bytes::Bytes;
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering},
        Arc, LazyLock,
    },
    time::{Duration, Instant},
};
use tauri::Emitter;
use tokio::sync::Mutex;
use webrtc::{
    api::{
        interceptor_registry::register_default_interceptors, media_engine::MediaEngine, APIBuilder,
    },
    data_channel::{
        data_channel_init::RTCDataChannelInit, data_channel_message::DataChannelMessage,
    },
    ice_transport::{ice_candidate::RTCIceCandidateInit, ice_server::RTCIceServer},
    interceptor::registry::Registry,
    peer_connection::policy::{
        bundle_policy::RTCBundlePolicy, ice_transport_policy::RTCIceTransportPolicy,
    },
    peer_connection::{
        configuration::RTCConfiguration, peer_connection_state::RTCPeerConnectionState,
        sdp::session_description::RTCSessionDescription, RTCPeerConnection,
    },
    rtcp::{
        payload_feedbacks::{
            full_intra_request::FullIntraRequest, picture_loss_indication::PictureLossIndication,
        },
        receiver_report::ReceiverReport,
    },
    rtp::{
        codecs::h264::H264Payloader,
        extension::{playout_delay_extension::PlayoutDelayExtension, HeaderExtension},
        header::Header,
        packet::Packet,
        packetizer::Payloader,
    },
    rtp_transceiver::{
        rtp_codec::{
            RTCRtpCodecCapability, RTCRtpCodecParameters, RTCRtpHeaderExtensionCapability,
            RTPCodecType,
        },
        RTCPFeedback,
    },
    track::track_local::{
        track_local_static_rtp::TrackLocalStaticRTP, TrackLocal, TrackLocalWriter,
    },
};

struct Route {
    pc: Arc<RTCPeerConnection>,
    session: String,
    token: String,
    active: Arc<AtomicBool>,
    budget: AtomicU32,
    cap: AtomicU32,
    bitrate: Arc<AtomicU32>,
    frames: AtomicU64,
    bytes: AtomicU64,
    keys: AtomicU64,
    gaps: AtomicU64,
    started: Instant,
    local_candidates: Arc<AtomicU64>,
    remote_candidates: AtomicU64,
    remote_ice_errors: AtomicU64,
    #[cfg(feature = "media-diagnostics")]
    diagnostics: RouteDiagnostics,
}

/// Allowlisted statistics only: never serialize native reports, candidate IDs,
/// addresses, ports, URLs, certificates or SDP into the session log.
fn summarize_native_ice(stats: &webrtc::stats::StatsReport) -> serde_json::Value {
    use webrtc::stats::StatsReportType;
    let mut candidates = HashMap::new();
    let (mut local, mut remote) = (0, 0);
    for (id, report) in &stats.reports {
        let (side, candidate) = match report {
            StatsReportType::LocalCandidate(c) => {
                local += 1;
                ("local", c)
            }
            StatsReportType::RemoteCandidate(c) => {
                remote += 1;
                ("remote", c)
            }
            _ => continue,
        };
        let family = match candidate.ip.parse::<std::net::IpAddr>() {
            Ok(std::net::IpAddr::V4(_)) => "ipv4",
            Ok(std::net::IpAddr::V6(_)) => "ipv6",
            Err(_) => "unknown",
        };
        candidates.insert(
            id,
            serde_json::json!({ "side": side, "type": candidate.candidate_type.to_string(),
            "network": candidate.network_type.to_string(), "family": family }),
        );
    }
    let mut pairs: Vec<_> = stats
        .reports
        .values()
        .filter_map(|report| match report {
            StatsReportType::CandidatePair(pair) => Some(pair),
            _ => None,
        })
        .collect();
    pairs.sort_by_key(|pair| {
        (
            std::cmp::Reverse(pair.nominated),
            std::cmp::Reverse(pair.responses_received),
        )
    });
    serde_json::json!({ "schema": 1, "localCandidates": local, "remoteCandidates": remote,
        "candidateInventory": candidates.values().take(64).collect::<Vec<_>>(),
        "omittedCandidates": candidates.len().saturating_sub(64),
        "pairCount": pairs.len(), "omittedPairs": pairs.len().saturating_sub(24),
        "requestsSent": pairs.iter().map(|p| p.requests_sent).sum::<u64>(),
        "responsesReceived": pairs.iter().map(|p| p.responses_received).sum::<u64>(),
        "requestsReceived": pairs.iter().map(|p| p.requests_received).sum::<u64>(),
        "responsesSent": pairs.iter().map(|p| p.responses_sent).sum::<u64>(),
        "pairs": pairs.iter().take(24).map(|p| serde_json::json!({
            "state": p.state.to_string(), "nominated": p.nominated,
            "local": candidates.get(&p.local_candidate_id), "remote": candidates.get(&p.remote_candidate_id),
            "requestsSent": p.requests_sent, "responsesReceived": p.responses_received,
            "requestsReceived": p.requests_received, "responsesSent": p.responses_sent,
            "bytesSent": p.bytes_sent, "bytesReceived": p.bytes_received,
            "rttSeconds": p.current_round_trip_time,
        })).collect::<Vec<_>>() })
}

async fn log_native_route(id: &str, route: &Route, phase: &str) {
    let connection = route.pc.connection_state().to_string();
    let ice = route.pc.ice_connection_state().to_string();
    let dtls = route.pc.sctp().transport().state().to_string();
    let stats = match tokio::time::timeout(Duration::from_millis(750), route.pc.get_stats()).await {
        Ok(stats) => summarize_native_ice(&stats),
        Err(_) => serde_json::json!({ "status": "timeout" }),
    };
    crate::logger::log_msg("INFO", "transmission.native.ice", &serde_json::json!({
        "routeId": id, "phase": phase, "elapsedMs": route.started.elapsed().as_millis(),
        "connection": connection, "ice": ice, "dtls": dtls,
        "gathering": route.pc.ice_gathering_state().to_string(),
        "generatedCandidates": route.local_candidates.load(Ordering::Relaxed),
        "appliedCandidates": route.remote_candidates.load(Ordering::Relaxed),
        "candidateErrors": route.remote_ice_errors.load(Ordering::Relaxed),
        "frames": route.frames.load(Ordering::Relaxed), "bytes": route.bytes.load(Ordering::Relaxed),
        "routes": stats,
    }).to_string());
}

#[cfg(feature = "media-diagnostics")]
struct RouteDiagnostics {
    track: u32,
    loss: AtomicU32,
    rtt_us: AtomicU64,
    baseline_rtt_us: AtomicU64,
    queued: AtomicBool,
    reports: AtomicU64,
}

static ROUTES: LazyLock<Mutex<HashMap<String, Arc<Route>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IceServer {
    urls: Vec<String>,
    #[serde(default)]
    username: String,
    #[serde(default)]
    credential: String,
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SignalEvent {
    id: String,
    kind: String,
    candidate: Option<RTCIceCandidateInit>,
    reason: Option<String>,
}

fn initial_rate(budget: u32, width: u32, height: u32, fps: u32) -> u32 {
    // Start close to the configured user budget while scaling the minimum floor
    // to picture geometry so text and edges are sharp from the first second.
    let geometry_floor = if width > 0 && height > 0 {
        let rate =
            4_000_000u64 * u64::from(width) * u64::from(height) * u64::from(fps.clamp(15, 120))
                / (1280 * 720 * 60);
        rate.clamp(2_000_000, 16_000_000) as u32
    } else {
        2_000_000
    };
    let budget_start = (u64::from(budget) * 70 / 100) as u32;
    geometry_floor.max(budget_start).min(budget)
}

/// Computes nanosecond wire-pacing credit per RTP packet using a burst multiplier
/// above the encoded bitrate so delta frames flush immediately while large IDRs
/// avoid overflowing UDP socket buffers.
fn packet_pacing_ns(payload_bytes: usize, bitrate: u32) -> u64 {
    let burst_bps = u64::from(bitrate)
        .max(100_000)
        .saturating_mul(3)
        .clamp(50_000_000, 120_000_000);
    let wire_bits = (payload_bytes as u64).saturating_add(64).saturating_mul(8);
    wire_bits.saturating_mul(1_000_000_000) / burst_bps
}

fn native_candidate_available(ip: std::net::IpAddr) -> bool {
    !ip.is_unspecified()
        && !ip.is_multicast()
        && !tunneled_ipv6(ip)
        && std::net::UdpSocket::bind((ip, 0)).is_ok()
}

/// Teredo (2001:0::/32) and 6to4 (2002::/16) carry IPv6 inside IPv4 UDP through public relays.
/// Windows lists the Teredo address like a local interface, so ICE ranked it as a host
/// candidate above the direct IPv4 route and video crossed a lossy, slow tunnel.
fn tunneled_ipv6(ip: std::net::IpAddr) -> bool {
    match ip {
        std::net::IpAddr::V6(v6) => {
            let s = v6.segments();
            (s[0] == 0x2001 && s[1] == 0) || s[0] == 0x2002
        }
        std::net::IpAddr::V4(_) => false,
    }
}

fn tunneled_candidate(candidate: &str) -> bool {
    candidate
        .trim_start_matches("a=")
        .split_whitespace()
        .nth(4)
        .and_then(|address| address.parse::<std::net::IpAddr>().ok())
        .is_some_and(tunneled_ipv6)
}

fn without_tunneled_candidates(sdp: &str) -> String {
    let sep = if sdp.contains("\r\n") { "\r\n" } else { "\n" };
    sdp.split(sep)
        .filter(|line| !(line.starts_with("a=candidate:") && tunneled_candidate(line)))
        .collect::<Vec<_>>()
        .join(sep)
}

/// Work around a webrtc-util 0.17 Windows bug where `v6_socket_from_adapter`
/// converts network-byte-order `u16` words directly into `Ipv6Addr` without
/// byte-swapping on little-endian hosts, making every enumerated IPv6 host
/// address unbindable.
fn repair_windows_ipv6(ip: std::net::IpAddr) -> std::net::IpAddr {
    #[cfg(all(target_os = "windows", target_endian = "little"))]
    if let std::net::IpAddr::V6(v6) = ip {
        if !native_candidate_available(ip) {
            let swapped = std::net::Ipv6Addr::from(v6.segments().map(u16::swap_bytes));
            if native_candidate_available(std::net::IpAddr::V6(swapped)) {
                return std::net::IpAddr::V6(swapped);
            }
        }
    }
    ip
}

fn native_vnet() -> Arc<webrtc::util::vnet::net::Net> {
    use webrtc::util::vnet::interface::Interface;
    use webrtc::util::vnet::net::Net;

    let raw = Net::new(None);
    let Net::Ifs(ifs) = raw else {
        return Arc::new(raw);
    };
    let repaired = ifs
        .into_iter()
        .map(|iface| {
            let addrs = iface
                .addrs()
                .iter()
                .filter_map(|ipnet| {
                    let ip = repair_windows_ipv6(ipnet.addr());
                    Interface::convert(std::net::SocketAddr::new(ip, 0), None).ok()
                })
                .collect();
            Interface::new(iface.name().to_owned(), addrs)
        })
        .collect();
    Arc::new(Net::Ifs(repaired))
}

/// Cap STUN URLs so multi-interface hosts do not duplicate reflexive candidates across
/// several public endpoints while keeping all TURN servers (which also supply reflexive
/// bindings when present).
fn trim_native_ice_servers(ice_servers: Vec<IceServer>) -> Vec<RTCIceServer> {
    let has_turn = ice_servers.iter().any(|s| {
        s.urls.iter().any(|u| {
            let n = u.trim().to_ascii_lowercase();
            n.starts_with("turn:") || n.starts_with("turns:")
        })
    });
    let max_stun = if has_turn { 1 } else { 2 };
    let mut seen_stun = std::collections::HashSet::new();
    let mut result = Vec::with_capacity(ice_servers.len());
    for server in ice_servers {
        let mut urls = Vec::with_capacity(server.urls.len());
        for url in server.urls {
            let normalized = url.trim().to_ascii_lowercase();
            if normalized.starts_with("stun:") {
                if seen_stun.len() < max_stun && seen_stun.insert(normalized) {
                    urls.push(url);
                }
            } else {
                urls.push(url);
            }
        }
        if !urls.is_empty() {
            result.push(RTCIceServer {
                urls,
                username: server.username,
                credential: server.credential,
            });
        }
    }
    result
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 100
        && id
            .bytes()
            .all(|v| v.is_ascii_alphanumeric() || v == b'-' || v == b'_')
}
async fn route(id: &str, token: &str) -> Result<Arc<Route>, String> {
    let routes = ROUTES.lock().await;
    let value = routes.get(id).ok_or("Native route no longer exists")?;
    if value.token != token {
        return Err("Native route token mismatch".into());
    }
    Ok(value.clone())
}
async fn update_budget(session: &str, token: &str) {
    let routes = ROUTES.lock().await;
    let budget = routes
        .values()
        .filter(|r| r.session == session && r.token == token && r.active.load(Ordering::Relaxed))
        .map(|r| {
            r.cap
                .load(Ordering::Relaxed)
                .min(r.budget.load(Ordering::Relaxed))
        })
        .min();
    if let Some(budget) = budget {
        for r in routes
            .values()
            .filter(|r| r.session == session && r.token == token)
        {
            r.bitrate
                .store(budget.clamp(100_000, 50_000_000), Ordering::Relaxed);
        }
    }
}

async fn attach_rc_channel(
    pc: &RTCPeerConnection,
    label: &str,
    max_retransmits: u16,
    lane_is_datagram: bool,
    peer_id: &str,
    media_id: &str,
    session_id: &str,
    live: Arc<AtomicBool>,
) -> Result<(), String> {
    let channel = pc
        .create_data_channel(
            label,
            Some(RTCDataChannelInit {
                ordered: Some(false),
                max_retransmits: Some(max_retransmits),
                ..Default::default()
            }),
        )
        .await
        .map_err(|e| e.to_string())?;
    let peer = peer_id.to_string();
    let media = media_id.to_string();
    let session = session_id.to_string();
    let seq_state = Arc::new(std::sync::Mutex::new(
        crate::remote_control::NativeInputSeqState::default(),
    ));
    channel.on_message(Box::new(move |msg: DataChannelMessage| {
        let active = live.clone();
        let peer = peer.clone();
        let media = media.clone();
        let session = session.clone();
        let seq_state = seq_state.clone();
        Box::pin(async move {
            if !active.load(Ordering::Relaxed) || !crate::remote_control::is_host_control_active() {
                return;
            }
            if let Ok(mut seq) = seq_state.lock() {
                let _ = crate::remote_control::apply_native_datachannel_input(
                    &peer,
                    &media,
                    &session,
                    lane_is_datagram,
                    &mut seq,
                    &msg.data,
                );
            }
        })
    }));
    Ok(())
}

/// How long a relay pair waits before it can be nominated when a direct route is expected.
const PREFER_DIRECT_RELAY_WAIT: Duration = Duration::from_secs(5);

#[tauri::command]
pub async fn create_native_video_offer(
    app: tauri::AppHandle,
    id: String,
    session_id: String,
    feedback_token: String,
    peer_id: Option<String>,
    stream_id: String,
    track_id: String,
    bitrate: u32,
    ice_servers: Vec<IceServer>,
    relay_only: bool,
    prefer_direct: Option<bool>,
) -> Result<String, String> {
    if !valid_id(&id)
        || !valid_id(&stream_id)
        || !valid_id(&track_id)
        || peer_id
            .as_ref()
            .is_some_and(|p| p.is_empty() || p.len() > 240)
        || !(100_000..=50_000_000).contains(&bitrate)
        || ice_servers.len() > 8
    {
        return Err("Invalid native video offer parameters".into());
    }
    let capture = crate::screen_sources::encoded_capture(&session_id, &feedback_token)?;
    let mut routes = ROUTES.lock().await;
    if routes.contains_key(&id) || routes.len() >= 128 {
        return Err("Native route limit reached or ID reused".into());
    }
    let mut engine = MediaEngine::default();
    let rtcp_feedback = vec![
        RTCPFeedback {
            typ: "nack".into(),
            parameter: String::new(),
        },
        RTCPFeedback {
            typ: "nack".into(),
            parameter: "pli".into(),
        },
        RTCPFeedback {
            typ: "ccm".into(),
            parameter: "fir".into(),
        },
    ];
    let route_codec = capture.codec.load(Ordering::Acquire);
    let (codec_capability, default_pt) = match route_codec {
        1 => {
            engine
                .register_codec(
                    RTCRtpCodecParameters {
                        capability: RTCRtpCodecCapability {
                            mime_type: "video/H265".into(),
                            clock_rate: 90_000,
                            sdp_fmtp_line: "profile-id=1;tier-flag=0;level-id=153;tx-mode=SRST"
                                .into(),
                            rtcp_feedback: rtcp_feedback.clone(),
                            ..Default::default()
                        },
                        payload_type: 106,
                        ..Default::default()
                    },
                    RTPCodecType::Video,
                )
                .map_err(|e| e.to_string())?;
            (
                RTCRtpCodecCapability {
                    mime_type: "video/H265".into(),
                    clock_rate: 90_000,
                    rtcp_feedback,
                    ..Default::default()
                },
                106u8,
            )
        }
        2 => {
            engine
                .register_codec(
                    RTCRtpCodecParameters {
                        capability: RTCRtpCodecCapability {
                            mime_type: "video/AV1".into(),
                            clock_rate: 90_000,
                            sdp_fmtp_line: "profile=0;level-idx=13;tier=0".into(),
                            rtcp_feedback: rtcp_feedback.clone(),
                            ..Default::default()
                        },
                        payload_type: 107,
                        ..Default::default()
                    },
                    RTPCodecType::Video,
                )
                .map_err(|e| e.to_string())?;
            (
                RTCRtpCodecCapability {
                    mime_type: "video/AV1".into(),
                    clock_rate: 90_000,
                    rtcp_feedback,
                    ..Default::default()
                },
                107u8,
            )
        }
        _ => {
            for (payload_type, fmtp) in [
                (
                    102u8,
                    "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=640033",
                ),
                (
                    103u8,
                    "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=4d0033",
                ),
                (
                    104u8,
                    "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f",
                ),
                (
                    105u8,
                    "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42001f",
                ),
            ] {
                engine
                    .register_codec(
                        RTCRtpCodecParameters {
                            capability: RTCRtpCodecCapability {
                                mime_type: "video/H264".into(),
                                clock_rate: 90_000,
                                sdp_fmtp_line: fmtp.into(),
                                rtcp_feedback: rtcp_feedback.clone(),
                                ..Default::default()
                            },
                            payload_type,
                            ..Default::default()
                        },
                        RTPCodecType::Video,
                    )
                    .map_err(|e| e.to_string())?;
            }
            // Leave sdp_fmtp_line empty on TrackLocalStaticRTP so webrtc-rs binds to whichever
            // H.264 profile the remote receiver accepts and rewrites packet payload_type automatically.
            (
                RTCRtpCodecCapability {
                    mime_type: "video/H264".into(),
                    clock_rate: 90_000,
                    rtcp_feedback,
                    ..Default::default()
                },
                102u8,
            )
        }
    };
    let codec = codec_capability;
    engine
        .register_header_extension(
            RTCRtpHeaderExtensionCapability {
                uri: "http://www.webrtc.org/experiments/rtp-hdrext/playout-delay".into(),
            },
            RTPCodecType::Video,
            None,
        )
        .map_err(|e| e.to_string())?;
    let registry =
        register_default_interceptors(Registry::new(), &mut engine).map_err(|e| e.to_string())?;
    let mut setting = webrtc::api::setting_engine::SettingEngine::default();
    setting.set_network_types(vec![
        webrtc::ice::network_type::NetworkType::Udp4,
        webrtc::ice::network_type::NetworkType::Udp6,
    ]);
    // Windows can enumerate addresses from detached/retired adapters. Keep only
    // addresses that can actually own a local socket, including usable LAN/VPNs.
    setting.set_vnet(Some(native_vnet()));
    setting.set_ip_filter(Box::new(native_candidate_available));
    setting.set_ice_timeouts(
        Some(Duration::from_secs(6)),
        Some(Duration::from_secs(18)),
        Some(Duration::from_secs(2)),
    );
    if prefer_direct == Some(true) && !relay_only {
        // The room connection already reached this peer directly, and the receiver
        // rejects a relayed native route in that case. Give hole-punched pairs time
        // to succeed before a TURN pair (which answers sooner) can be nominated.
        setting.set_relay_acceptance_min_wait(Some(PREFER_DIRECT_RELAY_WAIT));
    }
    let api = APIBuilder::new()
        .with_media_engine(engine)
        .with_interceptor_registry(registry)
        .with_setting_engine(setting)
        .build();
    let servers = trim_native_ice_servers(ice_servers);
    let pc = Arc::new(
        api.new_peer_connection(RTCConfiguration {
            ice_servers: servers,
            bundle_policy: RTCBundlePolicy::MaxBundle,
            ice_transport_policy: if relay_only {
                RTCIceTransportPolicy::Relay
            } else {
                RTCIceTransportPolicy::All
            },
            ..Default::default()
        })
        .await
        .map_err(|e| e.to_string())?,
    );
    let live = Arc::new(AtomicBool::new(true));
    let local_candidates = Arc::new(AtomicU64::new(0));
    let geometry = capture.load.snapshot();
    let value = Arc::new(Route {
        pc: pc.clone(),
        session: session_id.clone(),
        token: feedback_token,
        active: live.clone(),
        budget: AtomicU32::new(bitrate),
        cap: AtomicU32::new(initial_rate(
            bitrate,
            geometry.output_width,
            geometry.output_height,
            geometry.effective_fps,
        )),
        bitrate: capture.bitrate.clone(),
        frames: AtomicU64::new(0),
        bytes: AtomicU64::new(0),
        keys: AtomicU64::new(0),
        gaps: AtomicU64::new(0),
        started: Instant::now(),
        local_candidates: local_candidates.clone(),
        remote_candidates: AtomicU64::new(0),
        remote_ice_errors: AtomicU64::new(0),
        #[cfg(feature = "media-diagnostics")]
        diagnostics: RouteDiagnostics {
            track: crate::media_diagnostics::opaque_id(&track_id),
            loss: AtomicU32::new(0),
            rtt_us: AtomicU64::new(0),
            baseline_rtt_us: AtomicU64::new(0),
            queued: AtomicBool::new(false),
            reports: AtomicU64::new(0),
        },
    });
    let media_id = stream_id.clone();
    let track = Arc::new(TrackLocalStaticRTP::new(codec, track_id, stream_id));
    let sender = match pc
        .add_track(track.clone() as Arc<dyn TrackLocal + Send + Sync>)
        .await
    {
        Ok(sender) => sender,
        Err(e) => {
            let _ = pc.close().await;
            return Err(e.to_string());
        }
    };
    if let Some(ref peer) = peer_id {
        for (label, retransmits, is_dgram) in
            [("p2_rc_datagram", 0u16, true), ("p2_rc_input", 2u16, false)]
        {
            if let Err(e) = attach_rc_channel(
                &pc,
                label,
                retransmits,
                is_dgram,
                peer,
                &media_id,
                &session_id,
                live.clone(),
            )
            .await
            {
                let _ = pc.close().await;
                return Err(e);
            }
        }
    }
    let ice_app = app.clone();
    let ice_id = id.clone();
    pc.on_ice_candidate(Box::new(move |candidate| {
        let app = ice_app.clone();
        let id = ice_id.clone();
        let generated = local_candidates.clone();
        Box::pin(async move {
            if let Some(candidate) = candidate {
                generated.fetch_add(1, Ordering::Relaxed);
                if let Ok(mut candidate) = candidate.to_json() {
                    candidate.sdp_mid = Some("0".into());
                    let _ = app.emit(
                        "native-video-signal",
                        SignalEvent {
                            id,
                            kind: "ice".into(),
                            candidate: Some(candidate),
                            reason: None,
                        },
                    );
                }
            }
        })
    }));
    let state_app = app.clone();
    let ice_state_id = id.clone();
    let ice_state_route = Arc::downgrade(&value);
    pc.on_ice_connection_state_change(Box::new(move |state| {
        let id = ice_state_id.clone();
        let route = ice_state_route.upgrade();
        Box::pin(async move {
            if let Some(route) = route {
                crate::logger::log_msg(
                    "INFO",
                    "transmission.native.ice",
                    &serde_json::json!({
                        "routeId": id, "phase": "ice_state", "ice": state.to_string(),
                        "elapsedMs": route.started.elapsed().as_millis(),
                        "generatedCandidates": route.local_candidates.load(Ordering::Relaxed),
                        "appliedCandidates": route.remote_candidates.load(Ordering::Relaxed),
                    })
                    .to_string(),
                );
            }
        })
    }));
    let state_id = id.clone();
    let state_key = capture.keyframe.clone();
    let state_wgc_thread = capture.wgc_thread_id.clone();
    let diagnostic_route = Arc::downgrade(&value);
    pc.on_peer_connection_state_change(Box::new(move |state| {
        let app = state_app.clone();
        let id = state_id.clone();
        let key = state_key.clone();
        let wgc_thread = state_wgc_thread.clone();
        let diagnostic_route = diagnostic_route.clone();
        Box::pin(async move {
            crate::logger::log_msg(
                "INFO",
                "transmission.native.ice",
                &format!("Native sender state routeId={id} connection={state}"),
            );
            if state == RTCPeerConnectionState::Connected {
                crate::screen_sources::request_capture_keyframe(&key, &wgc_thread);
                let _ = app.emit(
                    "native-video-signal",
                    SignalEvent {
                        id: id.clone(),
                        kind: "connected".into(),
                        candidate: None,
                        reason: None,
                    },
                );
                if let Some(route) = diagnostic_route.upgrade() {
                    let id = id.clone();
                    tokio::spawn(async move {
                        log_native_route(&id, &route, "connected").await;
                    });
                }
            }
            if matches!(
                state,
                RTCPeerConnectionState::Failed | RTCPeerConnectionState::Closed
            ) {
                let _ = app.emit(
                    "native-video-signal",
                    SignalEvent {
                        id,
                        kind: "failed".into(),
                        candidate: None,
                        reason: Some(state.to_string()),
                    },
                );
            }
        })
    }));
    routes.insert(id.clone(), value.clone());
    drop(routes);
    update_budget(&session_id, &value.token).await;
    let offer_result = async {
        let offer = pc.create_offer(None).await?;
        let sdp = offer.sdp.clone();
        pc.set_local_description(offer).await?;
        Ok::<_, webrtc::Error>(sdp)
    }
    .await;
    let sdp = match offer_result {
        Ok(sdp) => sdp,
        Err(e) => {
            close_native_video(id, value.token.clone()).await?;
            return Err(e.to_string());
        }
    };

    let rtcp_value = value.clone();
    let rtcp_key = capture.keyframe.clone();
    let rtcp_wgc_thread = capture.wgc_thread_id.clone();
    tokio::spawn(async move {
        let mut last_key = Instant::now() - Duration::from_secs(1);
        let mut last_adjust = Instant::now();
        let mut baseline_rtt = f64::INFINITY;
        while rtcp_value.active.load(Ordering::Relaxed) {
            let Ok((packets, _)) = sender.read_rtcp().await else {
                break;
            };
            let mut cap = rtcp_value.cap.load(Ordering::Relaxed);
            for p in packets {
                if (p.as_any().is::<PictureLossIndication>() || p.as_any().is::<FullIntraRequest>())
                    && last_key.elapsed() >= Duration::from_millis(250)
                {
                    crate::screen_sources::request_capture_keyframe(&rtcp_key, &rtcp_wgc_thread);
                    last_key = Instant::now();
                }
                if let Some(rr) = p.as_any().downcast_ref::<ReceiverReport>() {
                    #[cfg(feature = "media-diagnostics")]
                    rtcp_value
                        .diagnostics
                        .reports
                        .fetch_add(1, Ordering::Relaxed);
                    if last_adjust.elapsed() >= Duration::from_millis(1000) {
                        let loss = rr
                            .reports
                            .iter()
                            .map(|r| r.fraction_lost)
                            .max()
                            .unwrap_or(0);
                        let rtt = rr
                            .reports
                            .iter()
                            .filter_map(|r| report_rtt(r.last_sender_report, r.delay))
                            .reduce(f64::max);
                        if let Some(rtt) = rtt {
                            baseline_rtt = baseline_rtt.min(rtt);
                        }
                        let queued = rtt.is_some_and(|rtt| {
                            rtt > baseline_rtt + 0.080 && rtt > baseline_rtt * 1.6
                        });
                        #[cfg(feature = "media-diagnostics")]
                        {
                            let d = &rtcp_value.diagnostics;
                            d.loss.store(u32::from(loss), Ordering::Relaxed);
                            d.rtt_us.store(
                                (rtt.unwrap_or(0.0) * 1_000_000.0) as u64,
                                Ordering::Relaxed,
                            );
                            d.baseline_rtt_us.store(
                                (if baseline_rtt.is_finite() {
                                    baseline_rtt * 1_000_000.0
                                } else {
                                    0.0
                                }) as u64,
                                Ordering::Relaxed,
                            );
                            d.queued.store(queued, Ordering::Relaxed);
                        }
                        cap = adjust_rate(
                            cap,
                            rtcp_value.budget.load(Ordering::Relaxed),
                            if queued { loss.max(13) } else { loss },
                        );
                        last_adjust = Instant::now();
                    }
                }
            }
            if cap != rtcp_value.cap.swap(cap, Ordering::Relaxed) {
                update_budget(&rtcp_value.session, &rtcp_value.token).await;
            }
        }
    });
    let runtime = tokio::runtime::Handle::current();
    spawn_media_sender(async move {
        let _route_guard = capture.route_guard.clone();
        let mut rx = capture.frames;
        let mut gate = FrameGate::default();
        let mut h264_payloader = H264Payloader::default();
        let mut seed = [0u8; 6];
        let _ = getrandom::getrandom(&mut seed);
        let mut sequence = u16::from_le_bytes(seed[..2].try_into().unwrap());
        let timestamp_origin = u32::from_le_bytes(seed[2..].try_into().unwrap());
        let mut first_time = None;
        let mut next_packet = tokio::time::Instant::now();
        let mut send_failures = 0;
        let mut recovery_age = RecoveryAgeBudget::default();
        let mut last_key = Instant::now() - Duration::from_secs(1);
        while live.load(Ordering::Relaxed) && capture.active.load(Ordering::Relaxed) {
            let packet = match tokio::time::timeout(Duration::from_secs(1), rx.recv()).await {
                Ok(Ok(tokio_tungstenite::tungstenite::Message::Binary(p))) => p,
                Ok(Ok(_)) | Err(_) => continue,
                Ok(Err(tokio::sync::broadcast::error::RecvError::Lagged(_))) => {
                    gate.wait_key = true;
                    crate::screen_sources::request_capture_keyframe(
                        &capture.keyframe,
                        &capture.wgc_thread_id,
                    );
                    continue;
                }
                _ => break,
            };
            if packet.len() <= 4 {
                continue;
            }
            let Some(frame) = EncodedFrame::parse(&packet) else {
                break;
            };
            if frame.codec != route_codec {
                gate.wait_key = true;
                continue;
            }
            if pc.connection_state() != RTCPeerConnectionState::Connected {
                gate.wait_key = true;
                continue;
            }
            let age_us = capture
                .load
                .elapsed_ms()
                .saturating_mul(1000)
                .saturating_sub(frame.timestamp);
            let max_age_us = if gate.wait_key && frame.key {
                // Allow a higher latency ceiling for an initial/recovery IDR so slow hardware
                // encoders (>100 ms/frame) do not loop forever dropping keyframes and spamming IDRs.
                recovery_age.limit_us(Instant::now()).max(500_000)
            } else {
                recovery_age.limit_us(Instant::now())
            };
            if age_us > max_age_us {
                gate.wait_key = true;
                value.gaps.fetch_add(1, Ordering::Relaxed);
                if last_key.elapsed() >= Duration::from_millis(250) {
                    crate::screen_sources::request_capture_keyframe(
                        &capture.keyframe,
                        &capture.wgc_thread_id,
                    );
                    last_key = Instant::now();
                }
                continue;
            }
            let decision = gate.accept(&frame);
            if decision == Decision::Recover {
                value.gaps.fetch_add(1, Ordering::Relaxed);
                if last_key.elapsed() >= Duration::from_millis(250) {
                    crate::screen_sources::request_capture_keyframe(
                        &capture.keyframe,
                        &capture.wgc_thread_id,
                    );
                    last_key = Instant::now();
                }
                continue;
            }
            if decision == Decision::Skip {
                continue;
            }
            let Some(timestamp) = rtp_timestamp(
                timestamp_origin,
                *first_time.get_or_insert(frame.timestamp),
                frame.timestamp,
            ) else {
                gate.wait_key = true;
                continue;
            };
            let payloads = match route_codec {
                1 => payload_hevc(1188, frame.payload),
                2 => payload_av1(1188, frame.payload, frame.key),
                _ => match h264_payloader.payload(1188, &Bytes::copy_from_slice(frame.payload)) {
                    Ok(p) => p,
                    Err(_) => {
                        gate.wait_key = true;
                        continue;
                    }
                },
            };
            if payloads.is_empty() {
                gate.wait_key = true;
                continue;
            }
            let count = payloads.len();
            let send_started = Instant::now();
            let deadline = tokio::time::Instant::now()
                + Duration::from_millis(if frame.key { 200 } else { 80 });
            let mut complete = true;
            let current_bitrate = value.bitrate.load(Ordering::Relaxed);
            // Burst small delta frames directly at socket speed and sleep only when
            // pacing credit exceeds 1 ms during large keyframes or scene cuts.
            next_packet = next_packet.max(tokio::time::Instant::now());
            for (index, payload) in payloads.into_iter().enumerate() {
                let now = tokio::time::Instant::now();
                if next_packet > deadline {
                    complete = false;
                    break;
                }
                if next_packet > now + Duration::from_micros(1000) {
                    tokio::time::sleep_until(next_packet).await;
                }
                let bytes = payload.len();
                let packet = Packet {
                    header: Header {
                        version: 2,
                        payload_type: default_pt,
                        marker: index + 1 == count,
                        sequence_number: sequence,
                        timestamp,
                        ..Default::default()
                    },
                    payload,
                };
                sequence = sequence.wrapping_add(1);
                let write_result = if index == 0 {
                    let ext = [HeaderExtension::PlayoutDelay(PlayoutDelayExtension {
                        min_delay: 0,
                        max_delay: 0,
                    })];
                    tokio::time::timeout_at(
                        deadline,
                        track.write_rtp_with_extensions(&packet, &ext),
                    )
                    .await
                } else {
                    tokio::time::timeout_at(deadline, track.write_rtp(&packet)).await
                };
                if !matches!(write_result, Ok(Ok(_))) {
                    complete = false;
                    break;
                }
                value.bytes.fetch_add(bytes as u64, Ordering::Relaxed);
                next_packet += Duration::from_nanos(packet_pacing_ns(bytes, current_bitrate));
            }
            if !complete {
                gate.wait_key = true;
                crate::screen_sources::request_capture_keyframe(
                    &capture.keyframe,
                    &capture.wgc_thread_id,
                );
                send_failures += 1;
                if send_failures >= 3 {
                    break;
                }
                continue;
            }
            send_failures = 0;
            value.frames.fetch_add(1, Ordering::Relaxed);
            if frame.key {
                value.keys.fetch_add(1, Ordering::Relaxed);
                recovery_age.sent_key(Instant::now(), send_started.elapsed());
            }
        }
        if live.load(Ordering::Relaxed) {
            let _ = app.emit(
                "native-video-signal",
                SignalEvent {
                    id: id.clone(),
                    kind: "failed".into(),
                    candidate: None,
                    reason: Some("Native capture ended or selected generic fallback".into()),
                },
            );
            // Teardown spawns WebRTC tasks; they must outlive this sender's runtime.
            let token = value.token.clone();
            runtime.spawn(async move {
                let _ = close_native_video(id, token).await;
            });
        }
    })?;
    Ok(sdp)
}

/// Runs the RTP send loop on its own raised thread. On a machine saturated by a game, the shared
/// async workers ran at normal priority and released packets in bursts that viewers saw as
/// stutter while the local preview stayed smooth.
fn spawn_media_sender<F>(sender: F) -> Result<(), String>
where
    F: std::future::Future<Output = ()> + Send + 'static,
{
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| e.to_string())?;
    std::thread::Builder::new()
        .name("native-video-sender".into())
        .spawn(move || {
            crate::capture_priority::raise_media_thread();
            runtime.block_on(sender);
        })
        .map(|_| ())
        .map_err(|e| e.to_string())
}

fn normalize_answer_sdp_ice(sdp: &str) -> String {
    let sep = if sdp.contains("\r\n") { "\r\n" } else { "\n" };
    let trailing_sep = sdp.ends_with('\n');
    let raw_lines: Vec<&str> = sdp.lines().collect();
    let mut in_media = false;
    let mut active_section = false;
    let mut primary_ufrag: Option<String> = None;
    let mut primary_pwd: Option<String> = None;
    let mut fallback_ufrag: Option<String> = None;
    let mut fallback_pwd: Option<String> = None;
    for line in &raw_lines {
        if let Some(rest) = line.strip_prefix("m=") {
            in_media = true;
            let port = rest.split_whitespace().nth(1);
            active_section = port != Some("0");
            continue;
        }
        if let Some(val) = line.strip_prefix("a=ice-ufrag:") {
            if !in_media || active_section {
                if primary_ufrag.is_none() {
                    primary_ufrag = Some(val.to_string());
                }
            } else if fallback_ufrag.is_none() {
                fallback_ufrag = Some(val.to_string());
            }
        } else if let Some(val) = line.strip_prefix("a=ice-pwd:") {
            if !in_media || active_section {
                if primary_pwd.is_none() {
                    primary_pwd = Some(val.to_string());
                }
            } else if fallback_pwd.is_none() {
                fallback_pwd = Some(val.to_string());
            }
        }
    }
    let chosen_ufrag = primary_ufrag.or(fallback_ufrag);
    let chosen_pwd = primary_pwd.or(fallback_pwd);
    let mut out: Vec<String> = Vec::with_capacity(raw_lines.len());
    for line in raw_lines {
        if line.starts_with("a=ice-ufrag:") {
            if let Some(ref u) = chosen_ufrag {
                out.push(format!("a=ice-ufrag:{u}"));
                continue;
            }
        } else if line.starts_with("a=ice-pwd:") {
            if let Some(ref p) = chosen_pwd {
                out.push(format!("a=ice-pwd:{p}"));
                continue;
            }
        }
        out.push(line.to_string());
    }
    let mut joined = out.join(sep);
    if trailing_sep && !joined.is_empty() {
        joined.push_str(sep);
    }
    joined
}

#[tauri::command]
pub async fn answer_native_video(
    id: String,
    feedback_token: String,
    sdp: String,
) -> Result<(), String> {
    if sdp.len() > 128 * 1024 {
        return Err("Answer too large".into());
    }
    let normalized = without_tunneled_candidates(&normalize_answer_sdp_ice(&sdp));
    route(&id, &feedback_token)
        .await?
        .pc
        .set_remote_description(
            RTCSessionDescription::answer(normalized).map_err(|e| e.to_string())?,
        )
        .await
        .map_err(|e| e.to_string())
}
#[tauri::command]
pub async fn add_native_video_ice(
    id: String,
    feedback_token: String,
    candidate: RTCIceCandidateInit,
) -> Result<(), String> {
    if candidate.candidate.len() > 4096 {
        return Err("Candidate too large".into());
    }
    let r = route(&id, &feedback_token).await?;
    if tunneled_candidate(&candidate.candidate) {
        return Ok(());
    }
    let result = r.pc.add_ice_candidate(candidate).await;
    if result.is_ok() {
        r.remote_candidates.fetch_add(1, Ordering::Relaxed);
    } else {
        r.remote_ice_errors.fetch_add(1, Ordering::Relaxed);
    }
    result.map_err(|e| e.to_string())
}
#[tauri::command]
pub async fn set_native_video_bitrate(
    id: String,
    feedback_token: String,
    bitrate: u32,
) -> Result<(), String> {
    if !(100_000..=50_000_000).contains(&bitrate) {
        return Err("Invalid bitrate".into());
    }
    let r = route(&id, &feedback_token).await?;
    r.budget.store(bitrate, Ordering::Relaxed);
    r.cap.fetch_min(bitrate, Ordering::Relaxed);
    update_budget(&r.session, &r.token).await;
    Ok(())
}
#[tauri::command]
pub async fn close_native_video(id: String, feedback_token: String) -> Result<(), String> {
    let mut routes = ROUTES.lock().await;
    let Some(r) = routes.get(&id) else {
        return Ok(());
    };
    if r.token != feedback_token {
        return Err("Native route token mismatch".into());
    }
    let r = routes.remove(&id).unwrap();
    drop(routes);
    r.active.store(false, Ordering::Relaxed);
    // Sample before close destroys the ICE checklist. No per-frame polling.
    log_native_route(&id, &r, "before_close").await;
    r.bitrate
        .store(r.budget.load(Ordering::Relaxed), Ordering::Relaxed);
    let result = r.pc.close().await.map_err(|e| e.to_string());
    update_budget(&r.session, &r.token).await;
    result
}
#[tauri::command]
pub async fn get_native_video_stats(
    id: String,
    feedback_token: String,
) -> Result<serde_json::Value, String> {
    let r = route(&id, &feedback_token).await?;
    Ok(
        serde_json::json!({ "state": r.pc.connection_state().to_string(), "frames": r.frames.load(Ordering::Relaxed),
        "bytes": r.bytes.load(Ordering::Relaxed), "keyframes": r.keys.load(Ordering::Relaxed), "gaps": r.gaps.load(Ordering::Relaxed),
        "encoderBitrate": r.bitrate.load(Ordering::Relaxed), "budget": r.budget.load(Ordering::Relaxed), "cap": r.cap.load(Ordering::Relaxed), "routeCount": ROUTES.lock().await.len(),
        "encoder": crate::screen_sources::encoder_identity(&r.session) }),
    )
}

fn adjust_rate(cap: u32, budget: u32, loss: u8) -> u32 {
    let next = if loss >= 13 {
        cap.saturating_mul(80) / 100
    } else if loss <= 2 {
        cap.saturating_add((cap / 3).max(200_000))
    } else {
        cap
    };
    next.clamp(100_000, budget)
}
fn report_rtt(last_sr: u32, delay: u32) -> Option<f64> {
    if last_sr == 0 {
        return None;
    }
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?;
    let compact = (((now.as_secs() + 2_208_988_800) & 0xffff) as u32) << 16
        | ((u64::from(now.subsec_nanos()) * 65_536 / 1_000_000_000) as u32);
    let rtt = compact.wrapping_sub(last_sr).wrapping_sub(delay) as f64 / 65_536.0;
    if rtt <= 10.0 {
        Some(rtt)
    } else {
        None
    }
}
fn rtp_timestamp(origin: u32, first: u64, timestamp: u64) -> Option<u32> {
    let elapsed = timestamp.checked_sub(first)?;
    Some(
        origin.wrapping_add(
            ((u128::from(elapsed) * 90_000 / 1_000_000) & u128::from(u32::MAX)) as u32,
        ),
    )
}
struct EncodedFrame<'a> {
    codec: u8,
    sequence: u32,
    timestamp: u64,
    key: bool,
    width: u32,
    height: u32,
    payload: &'a [u8],
}
impl<'a> EncodedFrame<'a> {
    fn parse(p: &'a [u8]) -> Option<Self> {
        if p.len() <= 28
            || p.len() > 16 * 1024 * 1024 + 28
            || &p[..5] != b"P2NV\x01"
            || p[5] > 1
            || p[6] > 2
            || p[7] != 0
        {
            return None;
        }
        let width = u32::from_le_bytes(p[8..12].try_into().ok()?);
        let height = u32::from_le_bytes(p[12..16].try_into().ok()?);
        if width == 0 || height == 0 || width > 8192 || height > 8192 {
            return None;
        }
        Some(Self {
            codec: p[6],
            sequence: u32::from_le_bytes(p[16..20].try_into().ok()?),
            timestamp: u64::from_le_bytes(p[20..28].try_into().ok()?),
            key: p[5] == 1,
            width,
            height,
            payload: &p[28..],
        })
    }
}

/// RFC 7798 HEVC (H.265) RTP payloader: Single NAL unit packets and FU (type 49) fragmentation.
fn payload_hevc(mtu: usize, annex_b: &[u8]) -> Vec<Bytes> {
    if mtu < 4 || annex_b.is_empty() {
        return Vec::new();
    }
    let mut nals: Vec<&[u8]> = Vec::new();
    let mut i = 0;
    let mut nal_start: Option<usize> = None;
    while i < annex_b.len() {
        let sc_len = if i + 3 < annex_b.len()
            && annex_b[i] == 0
            && annex_b[i + 1] == 0
            && annex_b[i + 2] == 0
            && annex_b[i + 3] == 1
        {
            4
        } else if i + 2 < annex_b.len()
            && annex_b[i] == 0
            && annex_b[i + 1] == 0
            && annex_b[i + 2] == 1
        {
            3
        } else {
            0
        };
        if sc_len > 0 {
            if let Some(start) = nal_start {
                if i > start {
                    nals.push(&annex_b[start..i]);
                }
            }
            i += sc_len;
            nal_start = Some(i);
        } else {
            i += 1;
        }
    }
    if let Some(start) = nal_start {
        if annex_b.len() > start {
            nals.push(&annex_b[start..]);
        }
    }

    let mut packets = Vec::new();
    for nal in nals {
        if nal.len() < 2 {
            continue;
        }
        if nal.len() <= mtu {
            packets.push(Bytes::copy_from_slice(nal));
            continue;
        }
        let nal_type = (nal[0] >> 1) & 0x3F;
        // FU PayloadHdr preserves F, LayerId and TID while setting Type = 49 (FU).
        let fu_hdr0 = (nal[0] & 0x81) | (49 << 1);
        let fu_hdr1 = nal[1];
        let max_frag = mtu - 3;
        let body = &nal[2..];
        let mut offset = 0;
        while offset < body.len() {
            let end = (offset + max_frag).min(body.len());
            let mut fu_indicator = nal_type;
            if offset == 0 {
                fu_indicator |= 0x80; // S bit
            }
            if end == body.len() {
                fu_indicator |= 0x40; // E bit
            }
            let mut buf = Vec::with_capacity(3 + (end - offset));
            buf.push(fu_hdr0);
            buf.push(fu_hdr1);
            buf.push(fu_indicator);
            buf.extend_from_slice(&body[offset..end]);
            packets.push(Bytes::from(buf));
            offset = end;
        }
    }
    packets
}

fn read_leb128(data: &[u8]) -> Option<(usize, usize)> {
    let mut value = 0usize;
    for (idx, &byte) in data.iter().take(8).enumerate() {
        value |= ((byte & 0x7F) as usize) << (idx * 7);
        if byte & 0x80 == 0 {
            return Some((value, idx + 1));
        }
    }
    None
}

/// AOMedia AV1 RTP payloader: strips Temporal Delimiter OBUs (type 2), strips
/// obu_size_field (replaced by RTP OBU element framing), and fragments OBUs across MTU.
fn payload_av1(mtu: usize, obu_stream: &[u8], is_keyframe: bool) -> Vec<Bytes> {
    if mtu < 4 || obu_stream.is_empty() {
        return Vec::new();
    }
    // Extract OBUs as (header_without_size_flag, payload_bytes).
    let mut obus: Vec<Vec<u8>> = Vec::new();
    let mut pos = 0;
    while pos < obu_stream.len() {
        let header = obu_stream[pos];
        let obu_type = (header >> 3) & 0x0F;
        let has_extension = (header & 0x04) != 0;
        let has_size = (header & 0x02) != 0;
        let mut cur = pos + 1;
        let ext_byte = if has_extension {
            if cur >= obu_stream.len() {
                break;
            }
            let b = obu_stream[cur];
            cur += 1;
            Some(b)
        } else {
            None
        };
        let (payload_len, size_bytes) = if has_size {
            let Some((len, used)) = read_leb128(&obu_stream[cur..]) else {
                break;
            };
            (len, used)
        } else {
            (obu_stream.len().saturating_sub(cur), 0)
        };
        cur += size_bytes;
        if cur + payload_len > obu_stream.len() {
            break;
        }
        let body = &obu_stream[cur..cur + payload_len];
        pos = cur + payload_len;
        // AV1 RTP spec forbids Temporal Delimiter (type 2) and Tile List (type 8) OBUs.
        if obu_type == 2 || obu_type == 8 {
            continue;
        }
        let mut element = Vec::with_capacity(1 + usize::from(ext_byte.is_some()) + payload_len);
        element.push(header & !0x02); // Clear obu_has_size_field per AV1 RTP spec
        if let Some(ext) = ext_byte {
            element.push(ext);
        }
        element.extend_from_slice(body);
        obus.push(element);
    }

    let mut packets = Vec::new();
    let mut first_packet = true;
    let max_body = mtu - 1; // 1 byte aggregation header
    for obu in obus {
        if obu.len() <= max_body {
            // Single complete OBU in packet: Z=0, Y=0, W=1 (0x10), N=first_packet && keyframe
            let mut aggr = 0x10u8;
            if first_packet && is_keyframe {
                aggr |= 0x08;
            }
            first_packet = false;
            let mut buf = Vec::with_capacity(1 + obu.len());
            buf.push(aggr);
            buf.extend_from_slice(&obu);
            packets.push(Bytes::from(buf));
            continue;
        }
        let mut offset = 0;
        while offset < obu.len() {
            let end = (offset + max_body).min(obu.len());
            // W=1 (single OBU element in packet, no LEB128 length prefix needed)
            let mut aggr = 0x10u8;
            if offset > 0 {
                aggr |= 0x80; // Z = continuation from previous packet
            }
            if end < obu.len() {
                aggr |= 0x40; // Y = continues in next packet
            }
            if first_packet && is_keyframe && offset == 0 {
                aggr |= 0x08; // N = new coded video sequence
            }
            first_packet = false;
            let mut buf = Vec::with_capacity(1 + (end - offset));
            buf.push(aggr);
            buf.extend_from_slice(&obu[offset..end]);
            packets.push(Bytes::from(buf));
            offset = end;
        }
    }
    packets
}
/// A bounded keyframe burst must not make its dependent pictures request another
/// key immediately. With 20% payload headroom, retire that serialization allowance
/// over at most 600 ms. Ordinary queue age stays at 100 ms; no send deadline grows.
#[derive(Default)]
struct RecoveryAgeBudget {
    completed: Option<Instant>,
    serialization_us: u64,
}
impl RecoveryAgeBudget {
    fn sent_key(&mut self, now: Instant, duration: Duration) {
        self.completed = Some(now);
        self.serialization_us = (duration.as_micros().min(120_000)) as u64;
    }
    fn limit_us(&self, now: Instant) -> u64 {
        let retired = self.completed.map_or(u64::MAX, |completed| {
            (now.saturating_duration_since(completed).as_micros() / 5).min(u64::MAX as u128) as u64
        });
        100_000 + self.serialization_us.saturating_sub(retired)
    }
}
#[derive(PartialEq, Debug)]
enum Decision {
    Send,
    Skip,
    Recover,
}
struct FrameGate {
    sequence: Option<u32>,
    dimensions: Option<(u32, u32)>,
    wait_key: bool,
}
impl Default for FrameGate {
    fn default() -> Self {
        Self {
            sequence: None,
            dimensions: None,
            wait_key: true,
        }
    }
}
impl FrameGate {
    fn accept(&mut self, frame: &EncodedFrame) -> Decision {
        if self.sequence == Some(frame.sequence) {
            return Decision::Skip;
        }
        if self
            .sequence
            .is_some_and(|s| frame.sequence != s.wrapping_add(1))
            || self
                .dimensions
                .is_some_and(|d| d != (frame.width, frame.height))
        {
            self.wait_key = true;
        }
        self.sequence = Some(frame.sequence);
        self.dimensions = Some((frame.width, frame.height));
        if self.wait_key && !frame.key {
            return Decision::Recover;
        }
        self.wait_key = false;
        Decision::Send
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn native_ice_diagnostics_allowlist_excludes_addresses_credentials_and_identifiers() {
        use webrtc::stats::{ICECandidateStats, RTCStatsType, StatsReport, StatsReportType};
        let candidate = ICECandidateStats {
            timestamp: tokio::time::Instant::now(),
            stats_type: RTCStatsType::LocalCandidate,
            id: "private-candidate-identifier".into(),
            candidate_type: webrtc::ice::candidate::CandidateType::Host,
            deleted: false,
            ip: "192.0.2.25".into(),
            network_type: webrtc::ice::network_type::NetworkType::Udp4,
            port: 23456,
            priority: 1,
            relay_protocol: "udp".into(),
            url: "fixture-url-not-for-logging".into(),
        };
        let stats = StatsReport {
            reports: HashMap::from([(
                "private-report-identifier".into(),
                StatsReportType::LocalCandidate(candidate),
            )]),
        };
        let summary = summarize_native_ice(&stats);
        assert_eq!(summary["localCandidates"], 1);
        assert_eq!(summary["remoteCandidates"], 0);
        assert_eq!(summary["pairCount"], 0);
        assert_eq!(summary["candidateInventory"][0]["family"], "ipv4");
        assert_eq!(summary["candidateInventory"][0]["type"], "host");
        let serialized = summary.to_string();
        for excluded in [
            "192.0.2.25",
            "23456",
            "private-candidate-identifier",
            "private-report-identifier",
            "fixture-url-not-for-logging",
        ] {
            assert!(!serialized.contains(excluded));
        }
    }
    #[test]
    fn tunneled_ipv6_candidates_never_join_a_native_route() {
        use std::net::IpAddr;
        // RFC 4380 and RFC 3056 example addresses, built from segments.
        let teredo = IpAddr::V6(std::net::Ipv6Addr::new(
            0x2001, 0, 0x4136, 0xe378, 0x8000, 0x63bf, 0x3fff, 0xfdd2,
        ));
        let six_to_four = IpAddr::V6(std::net::Ipv6Addr::new(
            0x2002, 0xc000, 0x204, 0, 0, 0, 0, 1,
        ));
        let native: IpAddr = "2001:db8:1:2::5".parse().unwrap();
        assert!(!native_candidate_available(teredo));
        assert!(tunneled_ipv6(six_to_four));
        assert!(!tunneled_ipv6(native));
        assert!(!tunneled_ipv6("203.0.113.7".parse().unwrap()));
        let line = &format!("candidate:1 1 udp 2122260223 {teredo} 62317 typ host");
        assert!(tunneled_candidate(line));
        assert!(tunneled_candidate(&format!("a={line}")));
        assert!(!tunneled_candidate(
            "candidate:2 1 udp 1686052607 203.0.113.7 45175 typ srflx raddr 0.0.0.0 rport 0"
        ));
        let sdp = format!(
            "v=0\r\na={line}\r\na=candidate:3 1 udp 2122194687 192.0.2.5 5000 typ host\r\n"
        );
        assert_eq!(
            without_tunneled_candidates(&sdp),
            "v=0\r\na=candidate:3 1 udp 2122194687 192.0.2.5 5000 typ host\r\n"
        );
    }
    #[test]
    fn native_candidates_require_a_bindable_unicast_address() {
        use std::net::{IpAddr, Ipv4Addr};
        assert!(native_candidate_available(IpAddr::V4(Ipv4Addr::LOCALHOST)));
        assert!(!native_candidate_available(IpAddr::V4(
            Ipv4Addr::UNSPECIFIED
        )));
        assert!(!native_candidate_available(IpAddr::V4(Ipv4Addr::new(
            224, 0, 0, 1
        ))));
    }
    #[test]
    fn startup_probe_scales_to_encoded_geometry_without_exceeding_user_budget() {
        assert_eq!(initial_rate(15_000_000, 1280, 720, 60), 10_500_000);
        assert_eq!(initial_rate(5_000_000, 1920, 1080, 60), 5_000_000);
        assert_eq!(initial_rate(3_000_000, 1920, 1080, 120), 3_000_000);
        assert_eq!(initial_rate(50_000_000, 3840, 2160, 120), 35_000_000);
        assert_eq!(initial_rate(800_000, 640, 360, 30), 800_000);
        assert_eq!(initial_rate(15_000_000, 0, 0, 60), 10_500_000);
        assert!(packet_pacing_ns(1188, 15_000_000) < 300_000);
    }
    #[test]
    fn recovery_age_allows_key_serialization_then_returns_to_normal_bound() {
        let now = Instant::now();
        let mut age = RecoveryAgeBudget::default();
        assert_eq!(age.limit_us(now), 100_000);
        age.sent_key(now, Duration::from_millis(110));
        assert_eq!(age.limit_us(now), 210_000);
        assert_eq!(age.limit_us(now + Duration::from_millis(250)), 160_000);
        assert_eq!(age.limit_us(now + Duration::from_millis(550)), 100_000);
        age.sent_key(now, Duration::from_secs(1));
        assert_eq!(age.limit_us(now), 220_000);
        assert_eq!(age.limit_us(now + Duration::from_millis(600)), 100_000);
    }
    #[test]
    fn dependency_gate_requires_keys_after_gaps_resize_and_restart() {
        let mut g = FrameGate::default();
        let mut f = EncodedFrame {
            codec: 0,
            sequence: u32::MAX,
            timestamp: 0,
            key: false,
            width: 180,
            height: 320,
            payload: &[0],
        };
        assert_eq!(g.accept(&f), Decision::Recover);
        f.sequence = 0;
        f.key = true;
        assert_eq!(g.accept(&f), Decision::Send);
        assert_eq!(g.accept(&f), Decision::Skip);
        f.sequence = 1;
        f.key = false;
        assert_eq!(g.accept(&f), Decision::Send);
        f.sequence = 3;
        assert_eq!(g.accept(&f), Decision::Recover);
        f.sequence = 4;
        f.key = true;
        assert_eq!(g.accept(&f), Decision::Send);
        f.sequence = 5;
        f.key = false;
        f.width = 320;
        assert_eq!(g.accept(&f), Decision::Recover);
    }
    #[test]
    fn congestion_rate_obeys_user_budget_and_recovers_gradually() {
        assert_eq!(adjust_rate(2_000_000, 15_000_000, 13), 1_600_000);
        assert_eq!(adjust_rate(2_000_000, 15_000_000, 0), 2_666_666);
        assert_eq!(adjust_rate(2_000_000, 1_000_000, 0), 1_000_000);
        assert_eq!(adjust_rate(100_000, 1_000_000, 100), 100_000);
    }
    #[test]
    fn timestamps_follow_native_capture_time_across_dropped_frames_and_wrap() {
        assert_eq!(rtp_timestamp(100, 1_000_000, 1_033_333), Some(3099));
        assert_eq!(rtp_timestamp(u32::MAX - 89, 0, 1000), Some(0));
        assert_eq!(rtp_timestamp(0, 1000, 999), None);
        assert_eq!(report_rtt(0, 0), None);
    }
    #[test]
    fn invalid_wire_packets_never_reach_rtp() {
        assert!(EncodedFrame::parse(&[0; 29]).is_none());
        let mut p = vec![0; 29];
        p[..5].copy_from_slice(b"P2NV\x01");
        p[8..12].copy_from_slice(&180u32.to_le_bytes());
        p[12..16].copy_from_slice(&320u32.to_le_bytes());
        assert!(EncodedFrame::parse(&p).is_some());
        p[5] = 2;
        assert!(EncodedFrame::parse(&p).is_none());
    }
    #[test]
    fn trim_native_ice_servers_caps_stun_at_two_and_keeps_all_turn() {
        let input = vec![
            IceServer {
                urls: vec![
                    "stun:stun.cloudflare.com:3478".into(),
                    "stun:stun.l.google.com:19302".into(),
                    "stun:stun.l.google.com:19302".into(),
                    "stun:stun1.l.google.com:19302".into(),
                    "stun:stun2.l.google.com:19302".into(),
                ],
                username: String::new(),
                credential: String::new(),
            },
            IceServer {
                urls: vec!["stun:stun3.l.google.com:19302".into()],
                username: String::new(),
                credential: String::new(),
            },
            IceServer {
                urls: vec![
                    "turn:turn.example.invalid:3478?transport=udp".into(),
                    "turns:turn.example.invalid:5349?transport=tcp".into(),
                ],
                username: "user".into(),
                credential: "pass".into(),
            },
        ];
        let trimmed = trim_native_ice_servers(input);
        assert_eq!(trimmed.len(), 2);
        assert_eq!(trimmed[0].urls, vec!["stun:stun.cloudflare.com:3478"]);
        assert_eq!(
            trimmed[1].urls,
            vec![
                "turn:turn.example.invalid:3478?transport=udp",
                "turns:turn.example.invalid:5349?transport=tcp",
            ]
        );
        assert_eq!(trimmed[1].username, "user");
        assert_eq!(trimmed[1].credential, "pass");

        let stun_only = trim_native_ice_servers(vec![IceServer {
            urls: vec![
                "stun:stun.cloudflare.com:3478".into(),
                "stun:stun.l.google.com:19302".into(),
                "stun:stun1.l.google.com:19302".into(),
            ],
            username: String::new(),
            credential: String::new(),
        }]);
        assert_eq!(stun_only.len(), 1);
        assert_eq!(
            stun_only[0].urls,
            vec![
                "stun:stun.cloudflare.com:3478",
                "stun:stun.l.google.com:19302",
            ]
        );
    }
    #[test]
    fn normalize_answer_sdp_ice_unifies_conflicting_section_credentials() {
        let conflicting = [
            "v=0",
            "m=video 9 UDP/TLS/RTP/SAVPF 102",
            "a=ice-ufrag:firstUfrag",
            "a=ice-pwd:firstPassword1234567890",
            "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
            "a=ice-ufrag:secondUfrag",
            "a=ice-pwd:secondPassword1234567890",
            "",
        ]
        .join("\r\n");
        let normalized = normalize_answer_sdp_ice(&conflicting);
        assert_eq!(normalized.matches("a=ice-ufrag:firstUfrag").count(), 2);
        assert_eq!(
            normalized
                .matches("a=ice-pwd:firstPassword1234567890")
                .count(),
            2
        );
        assert!(!normalized.contains("secondUfrag"));
        assert!(!normalized.contains("secondPassword1234567890"));
        assert!(normalized.ends_with("\r\n"));

        let clean = [
            "v=0",
            "a=ice-ufrag:sharedUfrag",
            "a=ice-pwd:sharedPassword1234567890",
            "m=video 9 UDP/TLS/RTP/SAVPF 102",
            "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
            "",
        ]
        .join("\r\n");
        assert_eq!(normalize_answer_sdp_ice(&clean), clean);
    }
    #[test]
    fn repair_windows_ipv6_unswaps_little_endian_segments() {
        let loopback = std::net::IpAddr::V6(std::net::Ipv6Addr::LOCALHOST);
        assert_eq!(repair_windows_ipv6(loopback), loopback);
        #[cfg(all(target_os = "windows", target_endian = "little"))]
        {
            let swapped =
                std::net::IpAddr::V6(std::net::Ipv6Addr::from([0, 0, 0, 0, 0, 0, 0, 0x0100]));
            assert_eq!(repair_windows_ipv6(swapped), loopback);
        }
    }

    /// Covers the vendored webrtc-ice patch: the preferred path answers plain checks but
    /// never a nomination, so the sender must settle on the other working path.
    #[tokio::test(flavor = "multi_thread")]
    async fn unanswered_ice_nomination_falls_back_to_another_working_path() {
        use webrtc::ice::agent::agent_config::AgentConfig;
        use webrtc::ice::agent::Agent;
        use webrtc::ice::candidate::{candidate_base::unmarshal_candidate, Candidate};
        use webrtc::ice::network_type::NetworkType;

        async fn loopback_agent(is_controlling: bool) -> (Arc<Agent>, u16) {
            let agent = Arc::new(
                Agent::new(AgentConfig {
                    network_types: vec![NetworkType::Udp4],
                    include_loopback: true,
                    is_controlling,
                    ip_filter: Arc::new(Some(Box::new(|ip| ip.is_loopback()))),
                    ..Default::default()
                })
                .await
                .unwrap(),
            );
            let (tx, mut rx) = tokio::sync::mpsc::channel(8);
            agent.on_candidate(Box::new(move |candidate| {
                let tx = tx.clone();
                Box::pin(async move {
                    let _ = tx.send(candidate.map(|c| c.port())).await;
                })
            }));
            agent.gather_candidates().unwrap();
            let port = rx.recv().await.unwrap().expect("loopback candidate");
            (agent, port)
        }

        fn has_use_candidate(packet: &[u8]) -> bool {
            let mut at = 20;
            while at + 4 <= packet.len() {
                let length = usize::from(u16::from_be_bytes([packet[at + 2], packet[at + 3]]));
                if packet[at..at + 2] == [0x00, 0x25] {
                    return true;
                }
                at += 4 + length.div_ceil(4) * 4;
            }
            false
        }

        let (sender, _) = loopback_agent(true).await;
        let (viewer, viewer_port) = loopback_agent(false).await;
        let relay = tokio::net::UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let relay_port = relay.local_addr().unwrap().port();
        let dropped = Arc::new(AtomicU64::new(0));
        let dropped_nominations = dropped.clone();
        let forwarding = tokio::spawn(async move {
            let viewer_addr = std::net::SocketAddr::from(([127, 0, 0, 1], viewer_port));
            let mut sender_addr = None;
            let mut packet = [0u8; 1500];
            loop {
                let Ok((size, from)) = relay.recv_from(&mut packet).await else {
                    continue;
                };
                let target = if from == viewer_addr {
                    sender_addr
                } else {
                    sender_addr = Some(from);
                    Some(viewer_addr)
                };
                if has_use_candidate(&packet[..size]) {
                    dropped_nominations.fetch_add(1, Ordering::Relaxed);
                } else if let Some(target) = target {
                    let _ = relay.send_to(&packet[..size], target).await;
                }
            }
        });

        for candidate in [
            format!("1 1 udp 2130706431 127.0.0.1 {relay_port} typ host"),
            format!("2 1 udp 1000 127.0.0.1 {viewer_port} typ host"),
        ] {
            let candidate: Arc<dyn Candidate + Send + Sync> =
                Arc::new(unmarshal_candidate(&candidate).unwrap());
            sender.add_remote_candidate(&candidate).unwrap();
        }
        let (sender_ufrag, sender_pwd) = sender.get_local_user_credentials().await;
        let (viewer_ufrag, viewer_pwd) = viewer.get_local_user_credentials().await;
        let (_keep_viewer, viewer_cancel) = tokio::sync::mpsc::channel(1);
        let (_keep_sender, sender_cancel) = tokio::sync::mpsc::channel(1);
        let accepting = viewer.clone();
        let accepted = tokio::spawn(async move {
            let _ = accepting
                .accept(viewer_cancel, sender_ufrag, sender_pwd)
                .await;
        });

        let connected = tokio::time::timeout(
            Duration::from_secs(8),
            sender.dial(sender_cancel, viewer_ufrag, viewer_pwd),
        )
        .await;
        let selected = sender
            .get_selected_candidate_pair()
            .map(|pair| pair.remote.port());
        forwarding.abort();
        accepted.abort();
        let _ = sender.close().await;
        let _ = viewer.close().await;

        assert!(dropped.load(Ordering::Relaxed) > 0, "path never nominated");
        assert!(connected.is_ok(), "sender stayed on the silent path");
        assert_eq!(selected, Some(viewer_port));
    }
}

#[cfg(feature = "media-diagnostics")]
pub(crate) fn diagnostic_snapshot() -> serde_json::Value {
    match ROUTES.try_lock() {
        Ok(routes) => serde_json::json!({ "routes": routes.iter().take(32).map(|(id, route)| {
            serde_json::json!({"route": crate::media_diagnostics::opaque_id(id),
                "session": crate::media_diagnostics::opaque_id(&route.session),
                "active": route.active.load(Ordering::Relaxed),
                "connection_state": route.pc.connection_state().to_string(),
                "budget": route.budget.load(Ordering::Relaxed),
                "cap": route.cap.load(Ordering::Relaxed),
                "encoder_bitrate": route.bitrate.load(Ordering::Relaxed),
                "frames": route.frames.load(Ordering::Relaxed),
                "bytes": route.bytes.load(Ordering::Relaxed),
                "keys": route.keys.load(Ordering::Relaxed),
                "gaps": route.gaps.load(Ordering::Relaxed),
                "track": route.diagnostics.track,
                "rr_fraction_lost_256": route.diagnostics.loss.load(Ordering::Relaxed),
                "rr_rtt_us": route.diagnostics.rtt_us.load(Ordering::Relaxed),
                "rr_baseline_rtt_us": route.diagnostics.baseline_rtt_us.load(Ordering::Relaxed),
                "rr_queued": route.diagnostics.queued.load(Ordering::Relaxed),
                "receiver_reports": route.diagnostics.reports.load(Ordering::Relaxed)})
        }).collect::<Vec<_>>() }),
        Err(_) => serde_json::json!({"route_lock_busy": true}),
    }
}

#[cfg(test)]
mod codec_payloader_tests {
    use super::*;

    #[test]
    fn hevc_payloader_handles_single_and_fragmented_nals() {
        // 4-byte start code + VPS (type 32 -> 0x40, 0x01) + large IDR slice (type 19 -> 0x26, 0x01)
        let mut annex_b = vec![0, 0, 0, 1, 0x40, 0x01, 0xAA, 0xBB];
        annex_b.extend_from_slice(&[0, 0, 1, 0x26, 0x01]);
        annex_b.extend(std::iter::repeat_n(0x55u8, 25));
        let packets = payload_hevc(12, &annex_b);
        assert_eq!(packets.len(), 4);
        assert_eq!(&packets[0][..], &[0x40, 0x01, 0xAA, 0xBB]);
        // First FU packet: type=49 ((49<<1)=0x62), S=1, E=0, fuType=19
        assert_eq!((packets[1][0] >> 1) & 0x3F, 49);
        assert_eq!(packets[1][2], 0x80 | 19);
        // Middle FU packet: S=0, E=0, fuType=19
        assert_eq!(packets[2][2], 19);
        // Final FU packet: S=0, E=1, fuType=19
        assert_eq!(packets[3][2], 0x40 | 19);
    }

    #[test]
    fn av1_payloader_strips_temporal_delimiter_and_fragments_obus() {
        // Temporal Delimiter OBU (type 2, has_size=1, len=0): [0x12, 0x00]
        // Sequence Header OBU (type 1, has_size=1, len=4): [0x0A, 0x04, 1, 2, 3, 4]
        // Frame OBU (type 6, has_size=1, len=14): [0x32, 0x0E, ...]
        let mut stream = vec![0x12, 0x00, 0x0A, 0x04, 1, 2, 3, 4, 0x32, 0x0E];
        stream.extend(std::iter::repeat_n(0x77u8, 14));
        let packets = payload_av1(10, &stream, true);
        // 1 packet for SeqHdr (5 bytes <= 9) + 2 fragmented packets for Frame OBU (15 bytes -> 9 + 6)
        assert_eq!(packets.len(), 3);
        // First packet has W=1 (0x10) and N=1 (0x08), and OBU size bit cleared (0x0A -> 0x08)
        assert_eq!(packets[0][0], 0x18);
        assert_eq!(packets[0][1], 0x08);
        // Second packet: start of fragmented Frame OBU -> Z=0, Y=1 (0x40), W=1 (0x10)
        assert_eq!(packets[1][0], 0x50);
        // Third packet: end of fragmented Frame OBU -> Z=1 (0x80), Y=0, W=1 (0x10)
        assert_eq!(packets[2][0], 0x90);
    }

    #[test]
    fn encoded_frame_parse_accepts_h264_hevc_av1_and_rejects_unknown_codec() {
        let mut p = crate::video_nvenc::packet_with_codec(
            &[0, 0, 0, 1, 0x40],
            1920,
            1080,
            7,
            1000,
            true,
            crate::video_nvenc::VideoCodec::Hevc,
        );
        let parsed = EncodedFrame::parse(&p).expect("HEVC packet must parse");
        assert_eq!(parsed.codec, 1);
        assert!(parsed.key);
        p[6] = 2;
        assert_eq!(EncodedFrame::parse(&p).unwrap().codec, 2);
        p[6] = 3;
        assert!(EncodedFrame::parse(&p).is_none());
    }
}
