# P2Sharer patch of webrtc-ice 0.17.2

Copy of the published `webrtc-ice` 0.17.2 crate (MIT/Apache-2.0, see the
license files), used through `[patch.crates-io]` in `src-tauri/Cargo.toml`. Only these
changes differ from the release:

- `src/agent/agent_selector.rs`: the controlling agent runs an RFC 8445 triggered check
  when a binding request arrives on a pair that already failed, instead of leaving it
  failed.
- `src/agent/agent_config.rs`: `DEFAULT_MAX_BINDING_REQUESTS` is 25 instead of 7.

Both let the native video connection find the direct path that the browser room
connection already uses, instead of settling on a TURN relay. Drop this copy when
`webrtc` is upgraded to a release that includes equivalent behavior.
