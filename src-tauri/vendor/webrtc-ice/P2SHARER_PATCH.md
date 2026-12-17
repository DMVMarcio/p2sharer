# P2Sharer patch of webrtc-ice 0.17.2

Copy of the published `webrtc-ice` 0.17.2 crate (MIT/Apache-2.0, see the
license files), used through `[patch.crates-io]` in `src-tauri/Cargo.toml`. Only these
changes differ from the release:

- `src/agent/agent_selector.rs`: the controlling agent runs an RFC 8445 triggered check
  when a binding request arrives on a pair that already failed, instead of leaving it
  failed.
- `src/agent/agent_config.rs`: `DEFAULT_MAX_BINDING_REQUESTS` is 25 instead of 7.
- `src/agent/agent_selector.rs`, `agent_config.rs`, `agent_transport.rs` and
  `src/candidate/mod.rs`: a nominated pair that leaves `MAX_NOMINATION_REQUESTS` (7)
  USE-CANDIDATE requests unanswered is released, the other pairs are checked again, and
  the released pair ranks below pairs that never failed a nomination. Upstream repeats the
  nomination forever, so a path that answers once and goes silent blocks the connection.
  Covered by `unanswered_ice_nomination_falls_back_to_another_working_path` in
  `src-tauri/src/network/native_rtc.rs`.

The first two let the native video connection find the direct path that the browser room
connection already uses, instead of settling on a TURN relay. Drop this copy when
`webrtc` is upgraded to a release that includes equivalent behavior.
