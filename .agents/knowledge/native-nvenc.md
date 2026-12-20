# Native hardware H264 encoding

## Current scope

The native WGC handler defaults to automatic GPU-texture H264 encoding. Transmission
settings offer Automatic, Generic, and NVIDIA NVENC only after a real D3D11 encoder
session/preset/resource probe succeeds. The short probe runs off the command thread
and releases its hardware session immediately. Each actual capture still validates
its own device, dimensions and driver resources and falls back to generic on failure.
Automatic tries NVENC first, then the Windows Media Foundation hardware encoder.
Generic skips the NVENC SDK and tries Media Foundation before falling back to JPEG.
`video_hardware.rs` centralizes backend ownership and the shared P2NV packet contract.
The existing `nvenc_*` capture counters and enable/keyframe/budget atomics retain their
legacy names for IPC compatibility, but also cover Media Foundation H264.

`p2sharer_video_encoder` persists the preference. Unknown values or unavailable
explicit NVENC selections recover to Automatic (and generic when native encoding
cannot run). Settings Save applies to future screen/window captures, including source
restarts, without an application restart; existing captures remain intact. Cameras
keep their established path. `P2SHARER_NATIVE_NVENC=0` is a diagnostic override for
Automatic; `=1` remains accepted. Explicit Generic skips NVENC regardless of that flag,
and explicit NVENC overrides the automatic diagnostic disable. `P2SHARER_NATIVE_MF=0`
disables Windows hardware encoding for diagnostics; combine it with Generic to isolate JPEG.

The published path is WGC -> GPU area scaler -> hardware encoder -> native H264 RTP
packetization/pacing -> DTLS-SRTP -> the viewer's ordinary WebRTC video track.
`src-tauri/src/network/native_rtc.rs` uses pinned webrtc-rs 0.17.2. Native video uses one
standard RTP peer connection per capture/viewer. Targeted SDP/trickle ICE signaling
runs through `native_video_v1` on the existing verified/admitted room channel. The
same STUN/TURN configuration and relay policy are passed to the native stack.
Compatibility with every public NAT/TURN route has not been established.

**The published native video is not decoded and re-encoded by the browser.** The
existing authenticated H264/WebCodecs bridge still supplies the local preview and
local UI track. A WeakMap registers only live local capture tracks and their capture
generation tokens. Cameras, unsupported capture devices and JPEG fallback captures retain
the established browser WebRTC path. Native negotiation/encoding/transport rejection
also selects that path for the affected viewer without opening a browser picker.
Automatic negotiates native RTP on supported captures while only stream audio starts
on the established room connection; browser video joins after 2.5 s if native has
not decoded yet (see the bridge below). A muted receiver probe consumes native video
until RTP statistics prove that frames decode; only the receiver's `ready`
acknowledgement retires the browser video sender. Failed native setup therefore
cannot hold startup behind an ICE timeout. The temporary probe is released at
handoff or teardown.

`transmission.native.ice` records sender ICE/connection transitions, a bounded
connected snapshot and a snapshot before native teardown destroys the checklist.
Snapshots allowlist candidate type/network/family and pair nomination, STUN
request/response counters, bytes and RTT, without addresses, ports, candidate IDs,
server URLs or credentials. Collection has a 750 ms deadline, runs outside the
route registry lock and never polls the frame loop. Receiver logs reuse the shared
ICE/SDP summarizers and cache the existing startup stats sample, including its age,
for route retirement. Route IDs correlate sender and receiver across clock skew.

Audio retains the original Trystero connection and its filters. Its per-track
metadata callback and native video callback merge tracks into the same advertised
media slot. Stopping the audio-bearing screen transfers audio to the surviving
screen. Separate native video connections mean cross-connection audio/video timing
and real content lip sync still require measurement; receiving an audio track alone
is not proof of synchronization or audio fidelity.

NVENC uses H264 baseline level 5.1, P1 ultra-low-latency, no B frames/lookahead,
on-demand IDRs and SPS/PPS on IDR. Periodic GOP refreshes are disabled; startup,
new viewers and actual decoder/dependency recovery still request explicit IDRs.
The local-only default budget is 15 Mbps.
Published capture budget follows the user's selected bitrate and native transport
feedback, with live NVENC reconfiguration. Bitrate-only changes preserve prediction
and rate-control history (`resetEncoder=0`, `forceIDR=0`); geometry changes still
recreate the session. H264 targets 80% of the shared wire/pacer budget, leaving room
for RTP/SRTP overhead and timing variance. `encoderBitrate` route statistics report
that shared wire budget, not the encoder's 80% elementary-stream target. VBV uses
an 80 ms bit reservoir (at least one frame) instead of the one-frame cap. This is a
bit allowance, not an added frame queue or a guarantee of a maximum packet size.
JPEG quality is not an H264 quality scale.

## Native transport control and recovery

Each viewer has independent SRTP keys, RTP sequence numbers and a random timestamp
origin. RTP timestamps derive directly from native capture microseconds, preserving
elapsed time across skipped frames and wraparound. H264 NAL/FU-A/STAP-A packetization
uses the library payloader; native packet pacing includes overhead and allows at most
2 ms of timer credit. A frame has a 120 ms send deadline; three consecutive send
failures select generic publication. Ordinary queued capture frames older than
100 ms are skipped while waiting for a fresh IDR. After a successfully sent IDR,
allow its serialization duration (capped at 120 ms) temporarily on top of that age
limit, retiring the allowance at 20% per elapsed microsecond. The allowance expires
within 600 ms, and total allowed pre-send age never exceeds 220 ms. This prevents a
bounded recovery burst from making its dependent frames request another IDR before
the headroom can drain the queue; the per-frame send deadline remains 120 ms.

Repeated cached encoded packets are not treated as new motion. Sequence gaps,
resize and queue overflow require IDR before more delta frames. Library interceptors
provide RTCP reports and NACK response. Actual PLI/FIR requests reach the capture's
keyframe flag, with a 250 ms request cooldown. Tokens isolate restarted capture
generations; old routes cannot change a replacement capture's budget or encoder.

Native rate control starts with a 2 Mbps 720p/60 reference scaled by actual encoded
pixel count and effective FPS, clamped to 2-8 Mbps and capped by the user's limit
(1080p/60 starts at 4.5 Mbps). Unknown dimensions retain the 2 Mbps reference. It
reduces by 20% for >=5% loss
or elevated RTT (over baseline +100 ms and 1.5x baseline), and increases by 20% every
two healthy seconds, bounded by the user limit. It uses receiver reports; it is not
Chromium GCC/TWCC bandwidth estimation. Advertising REMB without the corresponding
probing path initially locked healthy loopback video near 300 kbps, so that approach
was removed. The shared encoder uses the lowest active viewer cap for the same
capture generation. Thus a constrained viewer can reduce that capture's quality for
other native viewers; per-viewer renditions would need additional encoders.

Receiver setup validates bounded signaling against current advertised descriptors.
Incoming candidates are queued only for known route IDs, with a 64-candidate bound.
Native source rejection, disconnected/failed routes, missing initial RTP and old
clients that do not answer trigger generic publication. Setup has a 15-second
deadline; the receiver grants 3.5 seconds for first video after the full peer
connection reaches connected, independently of ICE connectivity. Native ICE
gathering excludes local addresses that cannot bind a socket, preserving usable
LAN/VPN addresses. Sender statistics sample answered routes only and discard
results retired during IPC. Stopping/editing sources, room rebinding and peer
leave close their native routes. Local stops and remote owner stops are scoped to
their direction; matching media IDs from different owners do not cross-stop. Successful initial receiver checks stop polling;
failed connection events retain recovery. Native byte counters feed the existing
per-transmission bitrate/FPS UI (transmitted frames, not preview repeats); receivers retain ordinary browser RTP statistics.

### Direct routes and background retry

The receiver rejects a TURN-relayed native route while the room connection to that
peer is direct (`native_relay_when_main_direct`). Two measures keep the native route
on the direct path the browser already found:

- `src-tauri/vendor/webrtc-ice` patches webrtc-ice 0.17.2 through `[patch.crates-io]`
  (see its `P2SHARER_PATCH.md`). Upstream fails each candidate pair after 8 checks
  (about 1.6 s) and the controlling agent ignores later requests on a failed pair, so
  a hole-punched pair died before a browser peer that trickles candidates late began
  its own checks. The patch keeps pairs alive for about 5 s and runs an RFC 8445
  triggered check when the peer's request arrives on a failed pair. It also
  releases a nominated pair that never answers its nomination and tries the other pairs;
  without that, one silent path (typically a peer-reflexive IPv6 one) kept every attempt
  in `checking` until `setup_timeout` and left that viewer on browser VP8.
- With `preferDirect` (the room route is direct), the sender raises the relay
  acceptance wait to 5 s, so a TURN pair that answers first cannot be nominated before
  direct pairs had their chance. Relayed room routes keep the 2 s default, so this
  adds no delay where the relay is accepted.

Route failures (`native_relay_when_main_direct`, `connection_failed`,
`receiver_setup_timeout`, or an answered route that timed out or was never confirmed) still publish browser
video at once, then retry native after 8, 30 and 90 s while that video keeps
playing. Retries reuse the receiver probe handoff: only a decoded `ready` unblocks
the route and retires browser video. The receiver repeats `ready` a few
times and the sender keeps one that arrives before its answer is registered, because a
lost confirmation would retire a working route. Receivers do not block these route rejections,
so the new offer is accepted; older receivers answer `already_blocked`, which ends
retries. Decoder and setup failures of other kinds stay blocked without retry. A
source restart or `clearBlocked` cancels a pending retry.

A first route that has not decoded after 2.5 s publishes browser video meanwhile
(`bridge`), so viewers no longer wait on a black stream through slow negotiation. A
route that decodes sooner never starts the browser encoder. While bridging, dispatch
and consumer sync keep the browser sender required; the decoded `ready` handoff
retires it as for retries, and a bridged route that fails before decoding needs no further
fallback publication. Retries never bridge because browser video is already playing. Browser
and native video overlap only for the rest of the negotiation.

A route that already delivered (`ready`) has retired browser video, so when it later fails,
for example an ICE failure mid-stream, the sender publishes browser video again whatever its
attempt or bridge state and retries native. A route that delivered for 60 s or more starts the
8/30/90 s retry budget over; a shorter-lived one continues it, so a flapping path stops retrying.

## Driver boundary and fallback

### Windows hardware backend

`native/mf/encoder.cpp` enumerates only hardware H264 MFTs, filtering by the actual
capture adapter LUID through dynamically resolved `MFTEnum2` when available. The
older enumeration fallback still binds and validates the capture D3D11 device.
It does not instantiate the Windows software H264 encoder. Intel, AMD and integrated
GPU support depends on the adapter's installed hardware MFT, D3D11 video conversion,
baseline H264 and low-latency controls; actual devices need explicit validation.
Separate vendor SDK implementations are not required for a functioning hardware MFT.

The GPU video processor converts full-range desktop RGBA into limited-range BT.709
NV12. A bounded Media Foundation sample pool retains each texture until the MFT
releases it. Event callbacks signal Win32 semaphores with a shared failure event;
no polling or CPU raw pixel readback is used. Each submission requires low-delay output within a bounded
150 ms wait; an unsupported/buffering driver selects JPEG for that generation.
Output retains capture timestamps, Annex B framing, recovery keys and SPS/PPS.
The H264 HRD size is configured in bytes before output type negotiation, with an
80 ms reservoir and the same transport overhead reservation as NVENC. Live bitrate
edits do not intentionally recreate the encoder. Hardware MFTs can still overshoot
the requested burst budget on complex recovery pictures at very low bitrates. The
existing native RTP send deadline then selects browser compatibility fallback;
native continuity at a higher bitrate does not establish continuity at those limits.
Geometry/FPS changes release the previous session before creating another. COM/MF resources and
callbacks retire on the capture thread. Delay-loaded runtime libraries with an
explicit availability check preserve fallback on Windows editions missing media APIs.
Win32 heap allocation and waits avoid an MSVCP dependency; the shim retains the
existing VCRUNTIME140 baseline rather than requiring VCRUNTIME140_1.

Native publication, preview rejection and viewer fallback reuse the existing token
and lifecycle contracts. Preview software decoding remains deliberate because the
hardware preview decoder previously introduced delivery stalls; native publication
does not pass through that decoder or a browser encoder.

### NVIDIA backend

`native/nvenc/encoder.cpp` uses the pinned, MIT-licensed NVIDIA SDK 12.1 header and negotiates API 12.1, 11.1, or 11.0 at runtime with matching struct version tags. It loads the driver DLL from Windows System32, checks API compatibility, opens a session
on the actual WGC D3D11 device and queries H264 RGBA input support. A successful DLL
probe or vendor name is not evidence that a particular capture device can encode.
No CUDA runtime, driver DLL, NVIDIA import library or C++ standard-library runtime
is bundled or required by the shim. The final PE import list must not acquire a
mandatory NVENC/MSVCP dependency. Generic captures do not instantiate the encoder.

Each handler owns its encoder, input texture, registered/mapped resource, compressed
output and driver reference. Resize/FPS/device changes destroy the old session before
creating its replacement. Failed initialization/encoding or unavailable GPU scaling
permanently selects JPEG for that capture generation. Decoder rejection sends a
token-checked disable command; the same track/socket/session continues with JPEG.
`disableNativeEncoding()` exposes this same transition. Subsequent starts may retry
NVENC. Old generation tokens cannot disable or request keys from a replacement.

`P2NV` v1 packets carry key flag, actual dimensions, sequence and native microsecond
timestamp followed by Annex B. The parser rejects invalid size/version/geometry and
unsafe timestamps. Queues that drop dependent H264 frames trigger an IDR request.
The decoder caps submitted input at eight pictures and retains at most eight more
compressed packets in FIFO order during WebView event-loop bursts. Valid prediction
is preserved until that bounded capacity is exceeded or a real sequence/geometry
change needs recovery. IDR requests are coalesced with a 250 ms cooldown. A 1.5-second
failure timeout remains; stop/fallback rejects both submitted and queued work.
Asynchronous submission is necessary: waiting for output after every input stalled
the first hardware decode. Repeated cached packets are not decoded twice.

`prefer-software` is the local preview decoding policy. It affects bridge
decoding only: native encoding still uses NVENC. The decoded GPU/frame cache
and existing track writer retain bounded latest-frame ownership. Native metrics
separate `nvenc_images`, `nvenc_us` and `nvenc_fallbacks` from JPEG/readback and repeats.

## Maintenance and limits

Native H264 delivery preserves admitted dependent pictures in FIFO order. When the ready queue is full, source pixels are skipped before NVENC advances prediction; the JPEG path may discard independently decodable images. Preview event-loop stalls retain a bounded compressed backlog rather than resetting valid prediction state on every submitted-frame limit.

Local loopback or decoded FPS alone does not establish Internet throughput, text/game fidelity, physical high-refresh support, driver portability, or audio/video synchronization. Inspect dependency gaps, recovery keys, decode drops, content, and route statistics when diagnosing encoded delivery. Bitrate-only changes must preserve prediction; genuine recovery keys can still lose detail at low budgets.

Native NVENC fixtures are explicitly ignored and require a compatible device. Run a named fixture with `pnpm run test:native --release <test-name> -- --ignored --test-threads=1`. Default texture/invalid-limit checks use Windows WARP software rendering. Quality exports remain ignored. See [test instructions](../../test/README.md) and [benchmark instructions](../../test/bench/README.md).

## Tunneled IPv6 candidates

Windows exposes its Teredo address (`2001:0::/32`) like a local interface, and 6to4 (`2002::/16`)
behaves the same way. ICE ranks either as a host candidate above srflx IPv4, so a route could
nominate a Teredo pair and push video through public relays with heavy loss and inflated RTT.
The native sender excludes tunneled local addresses in its IP filter and drops tunneled remote
candidates (trickled or in the answer SDP). Browser peer connections strip them in
`createFileOptimizedPeerConnection` (local candidate events, `localDescription`, remote SDP and
`addIceCandidate`), and native receivers neither signal nor apply them.
