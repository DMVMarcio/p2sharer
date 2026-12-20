# Application tests

Install the pinned toolchain dependencies with `pnpm install --frozen-lockfile`.

- `pnpm test` runs every `test/unit/*.test.ts` and `*.test.mjs` file using Node's test runner. It covers actual React components, hooks, application services, security, chat/file transfer, synchronization, P2P signaling and media bridges with isolated browser/native fixtures.
- `pnpm run test:native --release` runs the Rust library and integration tests on Windows. Install the native development prerequisites from the project README. The runner reuses the build's CMake discovery and Cargo's standard `src-tauri/target/` directory.
- `pnpm run tauri:build` generates and validates the final production desktop executable and installers after every application change, including CSS and text. Select local checks using the [central validation matrix](../.agents/rules/agent-persistence.md#2-desktop-runtime--build-validation); frontend presentation changes need no Rust regressions, and Tauri's frontend compilation avoids a duplicate standalone build. Documentation needs no application build.

For selected frontend files, use `pnpm exec node --experimental-strip-types --import ./test/support/locale.mjs --test test/unit/<name>.test.ts` (or `.mjs`; multiple paths are supported). Do not pass a filename to `pnpm run test` expecting selection: the script appends the full suite. For native selection, use `pnpm run test:native --release <filter>`. Native tests need frontend `dist` assets first; build them when required, then run selected tests before final packaging. Skip an extra standalone frontend build when packaging itself supplies all needed compilation.

Run full suites only for broad impact, impractical selection, relevant failures or an explicit request. Reuse passed checks until their relevant inputs change.

Both test commands derive their checkout directory from the runner's own location. They do not require a specific username, drive, checkout directory, application installation, GPU, audio device, camera, or display configuration. Native tests require Windows because the product uses Windows APIs. D3D11 texture checks use Windows WARP software rendering.

`test/helpers/browser_mocks.ts` supplies deterministic fixtures for native IPC, Web Audio, media streams and browser APIs. Mocks isolate dependencies; assertions must exercise production code, not a separate implementation of the feature inside a fixture. Give every test an observable assertion and restore modified globals, timers, listeners and shared state.

## Hardware and interactive checks

Live capture, default-device audio and NVENC tests are marked `#[ignore]` with their requirements. A normal native run reports them as ignored. Run a named test explicitly only after checking its prerequisites:

```powershell
pnpm run test:native --release hardware_encodes_recreates_portrait_and_forces_recovery_keyframes -- --ignored --test-threads=1
pnpm run test:native --release live_capture_produces_images_and_stops_idempotently -- --ignored --test-threads=1
pnpm run test:native --release a_second_session_on_a_duplicated_monitor_returns_to_dxgi_once_it_is_free -- --ignored --nocapture --test-threads=1
```

The last one needs a primary monitor where DXGI duplication works. It starts two captures of that monitor, checks that the second waits on WGC, and that it returns to DXGI after the first stops.

`live_generic_wgc_retains_requested_profile_without_nvenc` explicitly checks live
WGC startup and decodable JPEG output at the selected monitor's aspect ratio within
1080p/60, with NVENC disabled. Set `$env:P2SHARER_NATIVE_MF='0'` and
`$env:P2SHARER_CAPTURE_BACKEND='wgc'` for this WGC/JPEG-only fixture.
It samples capture for twelve seconds, asserts that
native load adaptation preserves the requested profile, and reports processing cost.
It retains pixels only in memory and does not measure browser encoding, receiver
playback, Internet throughput or motion FPS on a static desktop. Run it by name with
`pnpm run test:native --release live_generic_wgc_retains_requested_profile_without_nvenc '--' --ignored --nocapture --test-threads=1`.
Quoting the separator preserves it when PowerShell resolves pnpm to a `.ps1` shim.

The Cargo `--` separates the test executable's flags from Cargo's flags. Do not run all ignored tests indiscriminately: some capture the desktop or play audio. The live tone fixture specifically requires a 32-bit floating-point default output mix; that requirement is local to this explicit manual check, not to the automatic suite. Hardware tests fail when explicitly requested on unsupported hardware, rather than returning early and reporting a false pass.

The preserved scripts in `test/bench/` and Rust examples are manual diagnostics. See `test/bench/README.md` for setup and limitations. FPS, wall-clock speed and CPU/GPU scheduling vary across contributors; do not make personal benchmark measurements universal acceptance thresholds.

## Maintenance review

Keep a test when it protects observable production behavior or a meaningful contract: authorization, consent, data integrity, persistence, lifecycle, keyboard access, or synchronization. A feature request does not automatically require a new test.

Do not freeze incidental appearance with CSS/source substring checks, exact decorative dimensions, button positions, animation literals, labels, or internal variable names. Static checks may enforce an explicit repository-wide rule or a packaging contract. When removing a mixed suite's appearance checks, retain its real behavior tests; do not add replacement assertions merely to preserve the test count.

The retired tier-based `test/e2e/` harness mostly validated handwritten DSP, signaling, IPC and UI models, with stale capture signatures. Its useful browser mocks were relocated to `test/helpers/`; actual codec selection and capture fallback remain covered by production-backed unit tests. This repository currently does not provide an automated end-to-end desktop suite.

The retired capture-cadence script extracted Rust source with regular expressions and no longer compiled against the current handler; the production frame-pacer regressions remain in the native suite. Removed native diagnostics measured `Instant`, `Vec`, polling thread timings or duplicated resource guards. Production resampler, downmix, continuity, clipping, serialization, transport authentication, JPEG/readback and event-guard lifetime checks remain. The encoder preference regression is now included in the standard frontend command. Retain regressions because they protect behavior, even when their filenames originated in an earlier milestone.

Keep generated results, packet fixtures, screenshots and logs under ignored output directories or outside the repository. Do not commit private room credentials, machine profiles, deployment addresses, personal paths or media captured during testing.

The ignored `hardware_mf_encodes_recreates_and_forces_recovery_keys` fixture validates
Windows hardware MFT encoding on the actual D3D11 adapter, including portrait and
1080p, capture timestamps, shared packet sequence, bitrate edits and recovery IDRs.
Run it with `pnpm run test:native --release hardware_mf_encodes_recreates_and_forces_recovery_keys '--' --ignored --nocapture --test-threads=1`.
It requires a hardware H264 MFT; unsupported hardware fails explicitly. Validate
Intel, AMD and integrated GPUs separately rather than inferring compatibility from
one vendor's result. No proprietary encoder runtime is bundled.

`live_dxgi_recreates_producer_with_preserved_session_and_recovery_key` retires a
real monitor producer and verifies that the supervisor recreates DXGI while
preserving the session, packet sequence, dimensions and a recovery keyframe.
Select `P2SHARER_CAPTURE_BACKEND=dxgi`, leave Media Foundation enabled and run this
fixture explicitly with `--ignored --test-threads=1`. It requires a visible desktop
and hardware H264; it does not lock Windows or claim a physical display-mode test.
