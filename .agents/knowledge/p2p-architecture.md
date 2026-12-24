# Deep Dive: P2P Networking, Signaling Failover & WebRTC Mesh

## Overview
P2Sharer uses a WebRTC mesh to connect participants for shared media, messages, file transfers and collaborative app state. This transport supports the broader [product purpose](../../docs/product-overview.md) of exploring what people can do together through P2P. It does not require centralized media servers (SFUs); Internet signaling uses a first-party MQTT broker and optional public transports with automatic multi-tier failover, and external content apps retain their own service dependencies.

---

## 1. Multi-Transport Signaling Failover (`src/p2p/signaling_manager.ts`)

### User-managed rendezvous servers

`src/p2p/relay_preferences.ts` stores separate MQTT, Nostr, and WebTorrent server lists in local storage. Each entry has a secure WebSocket URL and an enabled flag. The network settings editor can add, remove, and toggle entries. At room join, `SignalingManager` loads the saved lists, passes only enabled URLs to Trystero's `relayConfig`, and starts MQTT probe clients only for enabled brokers. Transports with no enabled servers are omitted from the failover chain. At least one enabled server across all transports is required. Changes made while a room is active apply on the next join to preserve existing peer channels.

WebRTC signaling is handled through Trystero multi-transport adapters in strict prioritized order:
1. **MQTT (`src/p2p/mqtt_signaling.ts`)**: Primary transport (~50–150ms connection latency). A first-party Trystero topic strategy keeps one shared MQTT.js client per broker (20s keep-alive, 4s reconnect); signaling, the health watchdog and re-announcement all use it, so no separate probe connection exists. The primary transport is hybrid (`hybrid_signaling.ts`): the same Trystero room also subscribes and publishes on the enabled Nostr relays through `nostr_relays.ts`, which reuses the event kind and `x` tag of `@trystero-p2p/nostr`. Peers reachable only through Nostr, including older clients that failed over, therefore still meet MQTT peers, and the watchdog counts MQTT and Nostr sockets together, failing over only when both are down. Presence re-announcement publishes on both networks. Nostr events are Schnorr-signed with BigInt arithmetic, which profiling showed as the renderer's largest allocation source when every relay signed every periodic announcement; `nostr_relays.ts` therefore shares one signed event per topic and content across relays (5s cache) and sends periodic announcements and presence beacons on Nostr at most every 20s per topic. Signals are never throttled. Uses the first-party `/mqtt` broker, with public Shiftr, EMQX and Mosquitto fallbacks on desktop. Browser defaults use only the configured first-party broker; custom lists remain supported. See [broker deployment and limits](../../docs/web.md#first-party-rendezvous-broker).
2. **Nostr (`@trystero-p2p/nostr`)**: Secondary transport (~200–500ms connection latency). Relies on decentralized Nostr relay servers (`wss://purplerelay.com`, etc.). `relay.damus.io` is a retired host because antivirus products flag it; retired hosts are also dropped from saved lists.
3. **WebTorrent (`@trystero-p2p/torrent`)**: Tertiary fallback (~1–3s latency). Employs public BitTorrent trackers (`wss://tracker.openwebtorrent.com`, etc.).

### Watchdog, Health Probing & Failover Protocol


- **Current MQTT rendezvous topics**: Broker beacons must hash `Trystero@${appId}@${roomTopic}` and its per-peer variant using the actual `appId` passed to the active Trystero room. A stale hard-coded `v1` app ID silently publishes to the wrong topic when the active room uses `v5`, breaking rapid rediscovery and mesh bridging. Ignore delayed beacons from a previous room.
- **Identity handshake recovery**: An authenticated room retries a stable per-peer identity challenge while a direct WebRTC peer has no pinned public key. This covers an initial action sent before the receiving peer finished binding its handlers. Presence names are not required to be unique; cryptographic peer keys, rather than display names, anchor admission.
- **ICE diagnosis**: Trystero's `after exchanging SDP` error with a TURN hint reports a failed ICE route, not proof that the configured TURN endpoint is unreachable. Describe the failure without assigning an unverified cause. Remote-network testing is necessary to confirm candidate gathering and reachability.
- **Shared MQTT Keep-Alives**: MQTT.js hides its internal WebSocket from `getRelaySockets()`, and public brokers drop sockets that stay idle or never send `CONNECT`. `SignalingManager` observes the same shared broker clients created by `mqtt_signaling.ts` (20s `PINGREQ`/`PINGRESP` keep-alives) for socket status and re-announcement, detaching only its listeners on leave. Broker failures are reported once per outage as warnings.
- **Health Polling & Grace Window**: A watchdog runs every 1.5 seconds checking socket readiness states. During the initial 4.0 seconds after room join, watchdog failover is suppressed to allow WebSocket handshakes and TLS negotiation to complete.
- **Failover Safety with Active Peers**: The watchdog will never trigger transport failover when direct WebRTC peers are actively connected (`directConnectedPeers.size > 0`), protecting running voice and video sessions from unexpected teardown during brief broker hiccups.
- **Failover Reset**: When failover executes (`mqtt -> nostr -> torrent -> mqtt`), the grace timestamp resets to give the new transport an honest connection window. Clean room detachment (`activeRoom.leave()`) is executed before transition to prevent zombie socket leaks.
- **Network Awareness**: Listens to browser `online` and `offline` events. When the network reconnects, watchdog stalls are cleared and sockets are reprobed immediately. `SignalingManager.onNetworkChange` also fires on `navigator.connection` `change` (interface switches such as Wi-Fi to cable or VPN toggles); room managers then re-announce on the broker at once.
- **Failover History**: Records all transitions (`from`, `to`, `reason`, `timestamp`) for live diagnostics in the UI HUD.

- **Primary Transport Reset on Room Join & Drift Prevention**: In `SignalingManager`, `joinRoom` and `leaveRoom` deterministically reset `activeTransport = 'mqtt'`, `consecutiveStalls = 0`, and `isFailingOver = false`. This guarantees that if transport failover ever triggered during a previous session or network blip, the application never remains trapped in an alternate signaling realm (Nostr or Torrent) where other peers in the room (who are on MQTT) are invisible, eliminating the bug where users were forced to restart the desktop app repeatedly to connect.
- **ActiveRoom Fallback Priority in Relay Sockets**: In `signalingManager.getRelaySockets('mqtt')`, probe sockets (`mqttSocketStatuses`) are only returned if at least one socket is actively connected (`connectedCount > 0`). If probe sockets are still in-flight or connecting (`connectedCount === 0`), `getRelaySockets` falls back to `this.activeRoom` healthy sockets without merging unconnected probe entries. This prevents the relay health watchdog from diagnosing false-positive "0 connected relays" and triggering premature failover to Nostr/Torrent within the first 6 seconds of entering a room.
- **Reconnection Handler Registration**: When transport failover occurs, `GroupRoomManager.reconnectOnNewTransport` is registered via `signalingManager.setRoomReconnectionHandler`, ensuring room actions, listeners, and presence loops are properly rebound to the new transport.

### Room Lifecycle & Teardown Protection
- **Async Teardown Synchronization**: `RoomService.joinRoom` must `await oldManager.leave()` before creating a new `GroupRoomManager`. `GroupRoomManager.leave()` includes a 60ms socket flush delay. Without `await`, a new room's initialization races with the old room's exit, causing the old room's deferred `signalingManager.leaveRoom()` call to wipe `activeRoom` on the new session.
- **Instance-Guarded Signaling Teardown**: `SignalingManager.leaveRoom(targetRoom?)` checks room identity against `this.activeRoom`. If `targetRoom` does not match `this.activeRoom`, it ignores the stale teardown request, protecting the current active session.
- **Proactive Room Join Rendezvous & Continuous Broker Beaconing**: Trystero discovers peers by listening on SHA-1 room and peer MQTT topics. To prevent offer starvation or timing races when a user enters a room that is already occupied: (1) `GroupRoomManager.setupRoomInstance` immediately dispatches 4 rapid presence beacons (at 100ms, 400ms, 1000ms, and 2200ms) via `signalingManager.reannounce(signalingTopic)` to announce presence across all connected MQTT brokers without waiting for 5.3s Trystero ticks; (2) `onPeerJoin` immediately acknowledges the incoming peer on the broker; and (3) `startHeartbeatLoop` continuously re-announces on the broker every 2.0s whenever the local user is alone in the room (`directConnectedPeers.size === 0`) or pending rumors exist, preventing pre-gathered STUN ICE candidate expiration from deadlocking discovery.

---

## 2. Peer Tracking & PEX Mesh Bridging (`src/p2p/peer_tracker.ts`, `src/p2p/group_room.ts`)

In P2P meshes (especially when using WebTorrent/PEX or multi-broker signaling), peer discovery can introduce "ghost peers" or partial mesh splits in 3+ peer sessions.

- **Instant PEX Rumor UI Visibility (`getAllRoomPeers()`)**: In multi-peer meshes (3+ participants), when peer A and B are connected, and peer B and C are connected, B gossips C to A via PEX. To eliminate the invisible participant bug where C is hidden from A until direct WebRTC finishes, `peer_tracker.ts` tracks `peerLastSeen` and `peerJoinedAt` for rumors. `getAllRoomPeers()` returns verified peers as `'connected'` and active PEX rumors as `'connecting'`. `GroupRoomManager` triggers `notifyPeersUpdate()` immediately upon receiving PEX rumors, rendering all room occupants in the UI without delay.
- **In-Mesh Signaling Re-Announcement**: Trystero's `makeAction` broadcasts exclusively across existing WebRTC DataChannels, meaning indirect peers cannot receive actions from peers they are not connected to. To solve this, `SignalingManager.reannounce(topic, targetPeerId)` was introduced. It calculates Trystero's SHA-1 topic strings (`Trystero@appId@topic` and `...topic@targetPeerId`) and directly publishes peer presence onto the active MQTT brokers, forcing Trystero to trigger native SDP offer/answer negotiation between the unmeshed pair.
- **STUN Pool**: Google and Cloudflare STUN servers are configured in `ice_config.ts` for direct candidate gathering. Mozilla STUN was removed after repeatable host lookup errors in live Windows tests.
- **Existing Room Stream Requesting**: When a peer enters an existing room where broadcasters are already active, presence announcements immediately trigger targeted `requestStreamFromPeer` actions to discover and pull remote streams without requiring broadcaster restarts.
- **Transport-owned presence lifetime**: Stale pruning uses a 25-second silence threshold, but retains verified peers still present in Trystero's active room map unless their connection or ICE state is terminal (`failed`/`closed`). Temporary `disconnected`, `checking` and `completed` states cannot invalidate a live edge's identity; doing so would make its subsequent presence fail the action authorization gate. Accepted current-room actions refresh liveness, including ping/pong traffic. A heartbeat scheduling gap over eight seconds or a backward clock correction starts a fresh 25-second pruning grace so queued transport/message events can drain after CPU starvation or suspension. Explicit leave and transport-confirmed departure still retire peers immediately; absent/terminal silent peers expire normally. Native video may use a separate RTP connection, so continuing video alone does not prove that the room's data connection is healthy.
- **Peer lifecycle**: `p2p/peer_lifecycle.ts` derives each participant's ordered stage (`rumored`, `connecting`, `connected`, `identified`, `admitted`, `present`, plus a `degraded` flag for a lost edge) from the peer tracker, Trystero transport, pinned keys, admission and announced presence. The heartbeat logs transitions with time in the previous stage and warns once when a directly connected peer stays short of presence for 20s (`[P2P] Peer lifecycle`). It is observational: admission, roster and pruning decisions still use their existing sources; new decisions should consume the derived stage instead of adding parallel maps.
- **Join notices**: `p2p/room_presence.ts` decides whether a peer was already in the room. Only rosters received within 15 s of the first one mark existing members, because every member repeats its roster every 2 s and soon lists newcomers. Before any roster, a peer that entered after this client had settled (`RoomSession.admittedAt`) is a newcomer.
- **Down-edge recovery**: ICE restarts would need signaling, but Trystero renegotiates over the data channel that is down with the edge. Trystero replaces a connected peer that has been unhealthy for over 6s only when that peer's broker message arrives. The heartbeat therefore records when each direct edge became `disconnected` and, after 6s (immediately for 30s after a network change), re-announces on the root and that peer's topic every 2.5s until the edge recovers or is replaced. Healthy edges are never re-announced.
- **Deterministic Host Election**: When host responsibilities (e.g. room moderation, relay coordinator) are needed, the active peer with the lexicographically lowest peer ID is deterministically elected as host.

---

## 3. Media Coordination & Recovery Protocol (`src/p2p/media_coordinator.ts`)

### Targeted Stream Dispatch
Streams are routed explicitly per peer using `{ target: peerId }`. This prevents accidental broadcast storms and ensures viewers only receive streams they subscribe to.

### Hardware Codec Prioritization (SDP Mangling)
When negotiating WebRTC peer connections, `MediaCoordinator` reorders SDP `m=video` codec definitions to prioritize hardware-accelerated codecs:
1. **H.264** (Constrained Baseline / High profile with packetization-mode=1)
2. **AV1**
3. **VP9**
4. **VP8** (software fallback)

### Bidirectional Stream Recovery
When a remote track enters `ended` state, produces zero frames, or reports a stream ID mismatch during renegotiation:
1. The subscriber sends a targeted `stream-recovery-request` action to the broadcaster.
2. The broadcaster receives the request, re-acquires the sender track, and re-adds the stream via `targetedAddStream`.
3. If renegotiation fails, the subscriber drops the dead card and gracefully falls back to idle card state.

### Dynamic Bitrate & FPS Control
- Uses `RTCRtpSender.setParameters` to adjust `maxBitrate` (up to 50 Mbps) and `maxFramerate` (up to 120 FPS) without tearing down peer connections.

---

## 4. ICE, STUN & TURN Configuration (`src/p2p/ice_config.ts`)

- **Default STUN**: Uses Google and Cloudflare public STUN servers (`stun:stun.l.google.com:19302`, `stun:stun1.l.google.com:19302`, `stun:stun.cloudflare.com:3478`).
- **First-party automatic TURN fallback**: When no custom TURN server is configured and `stateStore.turnFallbackEnabled` (`p2sharer_turn_fallback`) is enabled (default `true`), `resolveTurnConfig()` fetches short-lived HMAC-SHA1 Coturn credentials from `/api/turn` (requiring `X-P2Sharer-Client: 1` and cached until 5 minutes before TTL expiry). `GroupRoomManager.join()`, `reconnectOnNewTransport()`, and `P2PConnectionTester` resolve this automatically for internet rooms while keeping `iceTransportPolicy: 'all'` so direct routes remain preferred and LAN rooms exclude public STUN/TURN.
- **No bundled static TURN credentials**: Hard-coded static public OpenRelay credentials are not used. The first-party relay relies on ephemeral server-issued credentials (`TURN_SHARED_SECRET` + Coturn `use-auth-secret`) with per-IP rate limiting and Coturn fair-use caps.
- **Optional TURN override & opt-out**: Users can disable automatic first-party TURN fallback in Security & Privacy or Network settings, or supply custom UDP/TCP TURN URLs with one credential set (and optional `relay`-only mode) for manual relay configuration or isolated comparison.
- **ICE Candidate Pre-Gathering**: `iceCandidatePoolSize` is zero. Trystero 0.25.3 normally prewarms 20 offer connections; a tracked native pnpm patch reduces the idle pool to four while preserving on-demand offer creation. This lowers potential TURN allocation bursts on every join. Keep the patch and `test/unit/turn_offer_pool.test.ts` synchronized with Trystero upgrades.
- **Coturn listener binding**: Listener and relay interfaces must be selected explicitly when diagnosing an externally operated relay. Check that the configured address is assigned to that server; Docker/private interfaces can otherwise introduce ambiguity. Correlate client attempts with actual allocation records before assigning a cause. Do not record deployment addresses, regions, or personal test timestamps in shared memory.
- **Sanitization & Schemes**: Normalizes URLs missing the `turn:` or `turns:` prefix and validates each configured route.
- **Relay-Only Mode**: Supports `iceTransportPolicy: 'relay'` for restrictive NAT/firewall environments.
- **Accurate Traversal Diagnostics**: WebRTC connection timeouts (`could not connect to peer after exchanging SDP`) are classified honestly as potential NAT/ICE routing timeouts rather than falsely claiming both users have restrictive symmetric NAT routers.

## Room discovery before admission

Home saved-room presence (`services/home_room_presence.ts`) opens one preview-only room per saved room, at most three at a time, every five minutes. Each probe still costs a signaling room with prewarmed offers and, in occupied rooms, a short direct edge per member, so probing pauses while the window is hidden and resumes due rooms when it becomes visible. A broker-level preview would avoid WebRTC entirely but needs an encrypted, authenticated query protocol.

Room cards, participant rosters, and advertised peer lists share the `GroupRoomManager.getConnectedPeers()` projection. Authenticated rooms require both a valid admission and an announced presence on the current direct edge. A transport connection, identity handshake, cached admission, or host key alone does not establish visible participation. A new direct connection clears its old announced name; normal presence publishes the card after entry.

Short invitations resolve a full room ID through the existing identity and signed-snapshot exchange before using the same preview and admission flow. They require an authenticated online member response, including for previously saved rooms. See [invitation trust](peer-security.md#authenticated-invitations) for first-use trust and persistence boundaries. Signed invitations retain the unanswered-discovery waiting behavior described below.

`GroupRoomManager.join(callbacks, true)` opens a discovery connection on the same
signaling topic without requesting admission, announcing presence, receiving room
content, or rewriting saved credentials. `room_preview_v1` returns nonce-bound,
signed summaries from authenticated members, with membership proofs when needed,
room name, password requirement, and bounded static avatar thumbnails. Summaries
never authorize admission or contain the password. `RoomService` serializes
discovery, cleanup and room entry. Entry promotes the existing discovery manager
without replacing its transport or authenticated identity; password retries reuse
that same room connection. Cancellation aborts entry and retires the discovery
connection before the next attempt. Saved rooms use this same path. An unanswered
query cannot distinguish an empty room from an
unreachable room. Older clients do not answer the discovery action, but the modal
still permits a normal admission attempt.

Discovery does not block entry after invitation validation. With no preview
response, the room service can open a local waiting session as soon as transport
setup finishes, keeping discovery and admission active without a participant
timeout. This is distinct from signed admission: room content remains gated,
and a later password rejection resumes the join dialog. A confirmed occupied
room or a password retry still waits for admission before dismissing the dialog.

While admission is pending, the manager repeats preview and host/admin admission
requests every four seconds and continues broker re-announcement even when a
direct edge already exists. Late signed previews may seed bounded unverified
rendezvous hints; they never authorize room content. Explicit password denial
pauses entry retries until another join attempt. Successful admission retires them.
The preview dialog retains existing participant ID order across respondents while
applying current names, thumbnails, arrivals and removals.

Preview rosters exclude the requester and require admitted direct peers with
announced names and live transport edges. A failed handshake with an individual
peer remains a diagnostic while the admission attempt and signaling retries
continue; it is not a fatal room setup error. The main window's close-request
handler waits for room teardown before destroying the window, so the native
process exits after its leave messages and transport cleanup.

## Host or admin restart

A host or admin whose app restarts keeps no in-memory admissions and prompts existing members like newcomers. An admitted member answers a host/admin `prompt` with one re-affirming `request` per connection (`RoomAdmissionProtocol.reaffirm`, at most every 10 s); the host admits it as a returning member or by password. Without this, both sides stayed at `identified` until silence pruning, then reconnected into the same state.

Trystero keeps one peer id per page, so a room preview and the following join share it. Restoring an owned room previews with a temporary key and then joins with the saved owner key. Peers pin a key per peer id for the session (`PeerAuthenticator.pinDirect`); a new proven key may replace the pin only for an `isUnadmittedStranger` peer (`RoomPeerVerification`) (never admitted, no announced presence, not host or admin). Members' pins never change. `room_preview.test.ts` covers both. Two copies of the app on one machine share the native saved-room vault: each copy rewrites the room record and can replace the other's owner record, so manual restart tests need separate machines or a guest that does not persist rooms.

## Diagnostic interpretation

Signaling reachability, SDP exchange, a relay candidate, and a connected MQTT probe do not establish a complete peer mesh. Inspect actual Trystero subscriptions and each ICE edge. Partial meshes can occur with or without TURN; a smaller offer pool or a configured relay alone is not proof of recovery. Warnings from an unused prewarmed connection do not prove an active route failed. Rate-limit duplicate errors from prewarmed connections and correlate sanitized process-local timing with relay logs when needed. Relay-only configuration omits unnecessary STUN lookups.

Ordinary ICE summaries sample pending negotiations at five and twelve seconds and include allowlisted candidate-pair checks, selected route metadata and DTLS state. Counts include peer-reflexive candidates; browser-unavailable measurements remain explicit. Aggregate route groups cover omitted pairs. The bounded candidate inventory classifies address scopes and uses `core/network/ice_address_diagnostics.ts` for profile-keyed HMAC address, IPv6 /64 and endpoint tokens; compare tokens only with matching key identifiers. Reuse `selectedIcePair` for route selection and the shared opaque identifier function; never log raw ICE reports or fingerprint keys. See [diagnostic collection](../../docs/media-diagnostics.md) for comparing failed and successful admission on unchanged networks.

## Join-time synchronization and media dispatch

The pinned Trystero core patch rechecks the physical data channel budget after every buffered-amount wakeup. Concurrent actions and multiplexed room bindings share that budget; a single pre-wait check allows all resumed senders to overfill it. Closed or timed-out channels retire the pending chunk loop. Production wire regressions exercise concurrent snapshot delivery and channel closure. Waiting sends queue per channel (`waitForChannelTurn`), so one drain wakes one waiter; waking all of them was quadratic and a queue of thousands froze the interface.

The core patch also ties SDP answers to offers. A repeated offer produces two answers, and the late one can hit a newer offer: Chromium rejects it with `Incompatible send direction`, which used to tear down the peer. Answers carry the offer's `o=` line in `answers`; mismatches are skipped, and untagged answers from older versions that fail this way are ignored. An unanswered offer is first sent again unchanged. A rollback assigns new mids, so a remote that already applied the first offer must reject the replacement.

Room state reconciliation must never multiply packets. A `summary` that differs from the local state is answered with `chain` and `sync` once per mismatch and peer within 15 s, and a `sync` announces room state only for admissions that were not applied yet. Announcing every replayed admission answered each `sync` with several summaries, and stale summaries on a slow channel then grew the exchange until every member's app hung.

`RoomMediaDispatcher.sendToPeer` (`p2p/room_media_dispatch.ts`, behind `GroupRoomManager.sendStreamToPeer`) retains publications by room, direct connection and media revision. Routine presence does not resend unchanged track metadata. Explicit recovery can resend after a short cooldown, while a replacement connection or publication bypasses that cooldown. Startup sender adjustments and keyframes target only the recipient connection; stop, departure and replacement cancel pending adjustment timers. App arrival synchronization exchanges targeted requests with the new peer instead of requesting full snapshots from every established participant.
