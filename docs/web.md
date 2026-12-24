# Web and desktop workspace

The pnpm workspace contains three execution targets without duplicating the React application:

| Location | Responsibility |
| --- | --- |
| Root `package.json`, `src/`, `src-tauri/` | Existing desktop build, shared React interface, room services and P2P protocol |
| `apps/web/` | React landing page and browser entry point at `/app` |
| `apps/server/` | Node.js HTTP backend, same-origin public API and production static hosting |
| `src/platform/` | Browser implementations for commands that previously required native persistence or file dialogs |

The desktop paths remain stable for Tauri, signing, release tools and native build caches. pnpm handles the small workspace directly; a separate task orchestrator is not required. Dependencies and shared source remain at the root rather than copying components into another application. Extract independent packages when they have independent consumers or release boundaries.

## Environment configuration

Copy `.env.example` to `.env` at the repository root. Backend scripts and both Vite configurations automatically read that root regardless of their working directory. Actual environment files are ignored by Git; templates are tracked. Use literal values rather than shell interpolation.

Files load in this order: `.env`, `.env.local`, `.env.<mode>`, `.env.<mode>.local`. Later files override earlier ones; variables supplied by the shell or service manager override every file. Development commands use development mode; builds and `web:start` use production mode. Restart development processes after editing environment files. Public `VITE_*` values are embedded at build time: rebuild clients when changing deployment addresses; restarting the backend alone does not update distributed clients.

| Variable | Purpose / automatic default |
| --- | --- |
| `BACKEND_HOST` | Node listening interface; `127.0.0.1` |
| `BACKEND_PORT` | HTTP and MQTT/WebSocket port; `3000`; `PORT` is accepted when unset |
| `WEB_DEV_PORT` | Web Vite port; `1422` |
| `VITE_PUBLIC_SITE_URL` | Desktop website/invitation origin; local web dev URL or `https://p2sharer.com` |
| `VITE_PUBLIC_API_URL` | Backend HTTP origin, without `/api`; local backend port or `https://api.p2sharer.com` |
| `VITE_PUBLIC_BROKER_URL` | Full broker WebSocket URL; derived from the API origin with `/mqtt` unless provided |
| `API_ALLOWED_ORIGINS` | Optional replacement HTTP origin allowlist; defaults include configured site/API and Tauri origins |
| `BROKER_ALLOWED_ORIGINS` | Optional replacement WebSocket origin allowlist; defaults include configured site/API and Tauri origins |
| `BROKER_TRUST_PROXY` | `0` by default; use `1` only behind a trusted proxy that overwrites `X-Forwarded-For` |
| `DIAGNOSTIC_REPORTS_DIR` | Optional folder for received [diagnostic reports](diagnostic-reports.md); defaults to the ignored `apps/server/reports-data/` |
| `DIAGNOSTIC_ADMIN_TOKEN` | Optional server-only token (24+ characters) that enables reading reports remotely |
| `TURN_SHARED_SECRET` | Optional server-only Coturn `static-auth-secret` for issuing ephemeral fallback credentials |
| `TURN_URLS` | Optional comma-separated `turn:` / `turns:` URLs; derived from `VITE_PUBLIC_API_URL` port `3478` (UDP/TCP) when blank |
| `TURN_CREDENTIAL_TTL` | Ephemeral TURN credential lifetime in seconds (`60`–`86400`; default `21600`) |
| `TURN_MAX_PER_IP` | Maximum `/api/turn` credential requests per source IP per 10-minute window (`1`–`1000`; default `24`) |

Blank public URLs select automatic development/production defaults. Changing only `BACKEND_PORT` changes the local API, broker and Vite proxy destinations together. An explicit public URL overrides automatic derivation. Allowlists are comma-separated. `VITE_*` values are public; server-only credentials must not use that prefix. Custom server lists saved through app settings still override factory defaults.

## Run locally

Use Node.js 22.14+ and pnpm 10.30.1:

```powershell
Copy-Item .env.example .env
pnpm install --frozen-lockfile
pnpm run server:dev
```

Do not overwrite an existing `.env`. In a second terminal run `pnpm run web:dev`. The default site is `http://localhost:1422/`, the app is `/app`, and the backend is `http://127.0.0.1:3000`. The browser uses the configured API origin with CORS and the configured broker directly. Vite also proxies `/api` and `/mqtt` for same-origin consumers. `pnpm run tauri:dev` uses that same backend.

For example, `BACKEND_PORT=4317` moves the local backend, API requests and broker to port 4317. Leave public URLs blank for automatic local configuration. To use a remote development backend, fill in its public API/broker URLs and allow the local site origin on that server.

## Deploy on a VPS

Copy `.env.production.example` to `.env.production` on the build machine and VPS. It separates `https://p2sharer.com` from `https://api.p2sharer.com`, with `wss://api.p2sharer.com/mqtt` for signaling. Customize the addresses and listening port, then run:

```powershell
pnpm run web:build
pnpm run web:start
```

Run `pnpm run tauri:build` with the same production public URLs when packaging desktop clients. `web:start` loads production environment files automatically. The Node service serves `apps/web/dist`, HTTP API and broker on the configured backend port. A reverse proxy can route both hostnames to that listener, or host the static distribution separately. The API hostname must forward `/api/*` and WebSocket Upgrade requests for `/mqtt`. Default allowlists derive the configured site/API origins and retain desktop origins.

Use HTTPS for both public hostnames. The Node listener stays HTTP behind the proxy and binds to loopback by default. Forward the original Host header, use an idle timeout longer than MQTT keepalive, and overwrite `X-Forwarded-For` before enabling proxy trust. Deployment credentials, certificates and generated files do not belong in Git. Building does not publish the site, provision DNS or configure a VPS.

Room URLs use `/app/<short-code>` with the complete random identifier, never a password or signed invitation. Browser room links use the current site origin. Opening a link waits for profile setup and opens the normal room preview without bypassing admission; returning home preserves the unsaved-room confirmation.

### Automatic deployment from main

`.github/workflows/deploy.yml` deploys the web service on every push to `main`,
independently of desktop validation and the release workflow. It can also be run
manually from `main`. Only one deployment runs at a time; an active deployment is
not canceled by a newer push. Each run deploys the latest fetched `origin/main`.

Configure these repository Actions secrets under **Settings > Secrets and
variables > Actions**:

| Secret | Value |
| --- | --- |
| `SSH_HOST` | VPS hostname or address, without a URL scheme |
| `SSH_USER` | Linux user owning the checkout and PM2 process |
| `SSH_PORT` | SSH port; defaults to `22` when omitted |
| `SSH_SECRET_KEY` | Complete private key, including its opening and closing lines |

The repository variable `SSH_DEPLOY_PATH` overrides the remote checkout directory;
the default is `/root/apps/p2sharer/p2sharer`. This must be a dedicated deployment
checkout on `main`: tracked edits are discarded when updating from `origin/main`.
Ignored environment files are preserved; no `git clean` is performed.

Prepare the VPS once:

1. Install Node.js 22.14+ (Node 22 LTS), pnpm 10.30.1, Git and PM2. Make
   their executables available to noninteractive SSH sessions, not just an
   interactive shell or an unloaded version manager.
2. Clone the repository at the deployment path and ensure `git fetch origin main`
   works noninteractively as `SSH_USER`. Private repositories require separate
   read access from the VPS to GitHub; the Actions-to-VPS key does not grant that.
3. Create `.env.production` from the sanitized root template and configure the
   public URLs, backend port and proxy settings. Install dependencies and build
   the site once with `pnpm install --frozen-lockfile` and `pnpm run web:build`.
4. Configure Nginx and TLS as described above. Run `pm2 startup` as the deployment
   user and execute the system setup command it prints to enable boot recovery.

Before the first automated deployment, create the PM2 process from the checkout
root if it does not already exist:

```sh
pm2 start apps/server/server.mjs --name P2Sharer -- --mode production
pm2 save
```

The workflow stops on command failure, updates the checkout, installs dependencies
with the frozen lockfile, builds the browser application and restarts the existing
`P2Sharer` process with `--update-env`. Build dependencies must be available when
installing; do not configure the deployment shell to omit development dependencies.
The Node process stays running during installation and compilation; this is an
in-place deployment, so it does not provide atomic asset replacement or rollback.
Restarting the single broker disconnects signaling clients, which must reconnect.
Desktop installers and GitHub releases are not generated or published here.

To generate a dedicated Actions login key **on the VPS**, log in as `SSH_USER`
and run the following once. Use a new filename if this key already exists.

```sh
mkdir -p ~/.ssh
chmod 700 ~/.ssh
ssh-keygen -t ed25519 -C "p2sharer-github-actions" -f ~/.ssh/p2sharer_actions -N ""
cat ~/.ssh/p2sharer_actions.pub >> ~/.ssh/authorized_keys
chmod 600 ~/.ssh/authorized_keys ~/.ssh/p2sharer_actions
cat ~/.ssh/p2sharer_actions
```

Copy the last command's complete output into `SSH_SECRET_KEY`, never into Git or
workflow logs. The `.pub` key remains authorized on the VPS. This key has no
passphrase so the workflow can use it noninteractively.

## Backend contract

| Endpoint | Result |
| --- | --- |
| `GET /api/health` | Health response |
| `GET /api/config` | Public runtime metadata, official release-page URL and `turnFallback` availability |
| `GET /api/turn` | Short-lived HMAC-SHA1 TURN fallback credentials (requires `X-P2Sharer-Client: 1`; rate-limited per IP) |
| `POST /api/diagnostics` | Stores a [diagnostic report](diagnostic-reports.md) for 30 days and returns its code (requires `X-P2Sharer-Client: 1`; rate-limited per IP) |
| `GET /api/admin/diagnostics`, `GET` / `DELETE /api/admin/diagnostics/<code>` | List, read or delete reports with the administrator token; absent when no token is configured |
| `GET /api/download` | Redirect to official Windows releases |
| `GET /api/downloads` | Latest stable release's available installer, MSI and portable downloads |

Download links on the landing page and web app header open `/download`; the app header uses a new tab to preserve the current room. The page offers two steps: enabled system buttons, then a flat package list with direct download actions. Unavailable systems and packages remain disabled. The page uses `/api/downloads`. The backend coalesces GitHub requests, caches successful results for five minutes and only advertises official, published assets that actually exist. macOS and Linux remain unavailable until packaging support is added. Temporary GitHub failures return an error with a retry option rather than fabricated download URLs.

The HTTP API does not accept room messages, profile data, invitations or file uploads; the only content it stores is a diagnostic report its sender chose to send. Room admission, signatures, public multi-transport discovery and WebRTC media/data channels remain shared with the desktop application. The first-party MQTT broker provides rendezvous signaling; it is not an account service or room database. When `TURN_SHARED_SECRET` is configured, `/api/turn` issues time-limited Coturn credentials so participants behind strict NAT or without IPv6 can fall back automatically to the first-party TURN relay unless they disable fallback in settings or configure a custom TURN server. Custom discovery services and content sources must permit browser requests and comply with HTTPS/CORS rules.

The production host restricts methods, rejects traversal and hidden-file requests, sets a content security policy and serves only the web distribution directory. Only hashed build assets receive immutable caching. App HTML and API responses are not cached. `/app` and `/app/` load the same entry; unknown asset/API paths return errors instead of HTML.

## Browser capabilities and limits

- Internet rooms, signed invitations, chat, media subscriptions, camera/screen sharing, shared notes, whiteboard and synchronized YouTube reuse the existing implementation. Capture starts from a user gesture through browser permission prompts; available sources, codecs and audio depend on browser support.
- Saved rooms, room identities, profile images and document libraries live in origin-local IndexedDB. Preferences remain in origin-local storage. Clearing site data removes these records; desktop and browser storage are separate and do not synchronize through the backend.
- Chat attachments use the existing consent-based signed WebRTC transfer protocol. Browser-selected sources stream via `File.slice()` with incremental SHA-256 and support sending multiple files of any size without aggregate memory limits. Active downloads stream incoming chunks directly to disk via the File System Access API (`showSaveFilePicker`) where available with streaming SHA-256 validation, and fall back to in-memory export on unsupported browsers; filesystem reveal and restoring source files after a reload are unavailable.
- The browser can view/control a shared browser hosted by a Windows participant. Starting its own native browser host, process audio filtering, native encoders, LAN discovery, tunnels and virtual networking require the desktop runtime. Unsupported OS commands fail explicitly; the web API never proxies native commands.
- Native detached app windows and native PiP controls remain desktop integrations. Web video uses browser picture-in-picture when available. Mobile layouts of the shared desktop-oriented workspace may still need further adaptation.
- Changing a shared screen source in the browser requires stopping that transmission and starting another capture. This keeps source audio tied to the browser permission prompt; desktop live source editing remains available. Browser-selected profile animations are saved as a static PNG.
- Browser transmission settings expose resolution, frame rate and sending bitrate. Resolution/frame rate are capture preferences constrained by browser and device support, not guarantees. Native quality, encoder, cursor-overlay and automatic picker-persistence controls are omitted. Capture cards hint at screen versus window/tab selection; the browser retains the final permission picker. Camera names are shown only when the browser exposes actual device identities.

Web builds and automated checks are not interactive interoperability verification. User-operated checks should cover two independent browser sessions, browser-to-desktop rooms, permissions/cancellation, audio support, reconnects and actual transfers on the intended browsers and networks.

## Validation

`pnpm run test:web` validates HTTP routes, static hosting and access boundaries. The frontend suite includes browser persistence and file-integrity regressions with isolated IndexedDB, in addition to existing desktop behavior tests. Run `pnpm run web:build` for browser compilation. Application changes must also finish with `pnpm run tauri:build` according to the central workspace validation rules.

## First-party rendezvous broker

The Node process also accepts MQTT 3.1.1 over WebSocket at `/mqtt`. Production clients use `wss://api.p2sharer.com/mqtt` unless public API/broker settings override it. Browser defaults enable only that broker. Desktop defaults retain the supported public MQTT, Nostr and WebTorrent fallbacks. Custom lists remain supported. Untouched legacy factory lists upgrade automatically; customized lists retain user choices while retired hosts are removed. WebSocket URLs without TLS are accepted only for loopback development.

Deploy this as a long-running Node service behind HTTPS with WebSocket Upgrade forwarding on `/mqtt`, and a proxy idle timeout greater than the MQTT keepalive. A static host or request-only serverless function cannot host it. Building the app does not deploy or activate `p2sharer.com`. Publish the backend before distributing clients that depend on that endpoint. A single instance keeps all rendezvous in memory; multiple replicas require a shared MQTT backend or routing all `/mqtt` traffic to one broker, not independent in-memory instances.

The broker accepts clean sessions, QoS 0 and the exact alphanumeric topic format used by Trystero. It rejects wildcard subscriptions, retained publications, wills and persistent sessions. It limits total connections (512), connections per source IP (64), subscriptions per client (32), MQTT/WS packets (128 KiB), inbound packet/byte rates and slow receiver buffers. It does not persist or log topic contents, SDP, client identifiers or source addresses. Public hashed topics provide discovery, not room authorization: the existing signed invitation, preview and admission policies remain mandatory. The service still observes live network metadata and signaling payloads, as a public broker would.

`BROKER_ALLOWED_ORIGINS` replaces the derived origin allowlist; same-host requests and originless MQTT clients remain supported. The defaults include configured site/API origins, Tauri origins and local development origins when appropriate. `BROKER_TRUST_PROXY=1` enables per-IP limits using `X-Forwarded-For`; enable it only behind a trusted reverse proxy that overwrites that header and prevents direct access to the Node listener. Otherwise limits use the socket peer address.

The broker replaces public rendezvous endpoints, not STUN/TURN or external content services. No deployment or antivirus reputation guarantee follows from using a first-party hostname.

## First-party TURN fallback relay (Coturn)

When `TURN_SHARED_SECRET` is configured in `.env.production`, the Node backend serves `GET /api/turn` to issue short-lived Coturn REST API credentials (`HMAC-SHA1` over `<unix-expiry>:p2s-<hex>`). Clients enforce `X-P2Sharer-Client: 1` and in-memory per-IP and global rate limits, cache credentials locally, and use `iceTransportPolicy: 'all'` so direct P2P routes (LAN, IPv6, STUN) always take priority and the VPS relay is used only as fallback when direct routes fail. Users can disable this automatic fallback in **Settings > Security & Privacy** or **Settings > Network**.

Install Coturn on Ubuntu 24.04 LTS:

```sh
sudo apt update && sudo apt install -y coturn
```

Enable `/etc/default/coturn` (`TURNSERVER_ENABLED=1`) and configure `/etc/turnserver.conf` with fair-use limits, REST authentication matching `TURN_SHARED_SECRET`, and internal-network blocking (replace `198.51.100.10` with your VPS public IPv4 address):

```ini
listening-port=3478
listening-ip=0.0.0.0
external-ip=198.51.100.10
realm=api.p2sharer.com

use-auth-secret
static-auth-secret=REPLACE_WITH_LONG_RANDOM_SECRET

fingerprint
no-cli
no-tlsv1
no-tlsv1_1
stale-nonce=600

# Fair-use caps per allocation and global server capacity
max-bps=3000000
user-quota=16
total-quota=240
max-allocate-lifetime=21600

# Prevent SSRF / internal network proxying
no-loopback-peers
no-multicast-peers
# Also add denied-peer-ip blocks on your VPS for RFC 1918 private networks,
# RFC 6598 CGNAT space, IPv4 link-local, and IPv6 ULA/link-local ranges.

min-port=49152
max-port=65535
```

Open firewall ports `3478/tcp`, `3478/udp`, and `49152:65535/udp` on the VPS, then restart Coturn (`sudo systemctl enable --now coturn`). Keep `TURN_SHARED_SECRET` identical to `static-auth-secret` in `.env.production` and restart the Node server.

### Client routing

The web entry owns one React root and a React Router data router. The site layout retains its header and footer between the landing, download and privacy policy routes; `/downloads` aliases `/download`. Each site page updates its localized title, description, canonical URL and social preview tags through `pageMetadata.ts`. The web build injects the configured public site origin into the static `index.html` metadata and emits `robots.txt`, `sitemap.xml` and the social share image; `theme-color` sets the embed accent used by link previews such as Discord. Keep the privacy policy aligned with any new data flow, stored data or external service. The application route loads its runtime and styles on demand. `NavigationFeedback` subscribes directly to router state outside `RouterProvider`, keeping its top progress bar and localized status independent of deferred route rendering. Lazy application loading yields a paint before evaluating the module; a timer fallback handles suspended animation frames in hidden tabs. Same-origin links request native View Transitions through the DOM RouterProvider, using shared content entrance/exit recipes and both system and application reduced-motion preferences. `WebsiteLink` uses client navigation for same-origin links inside this router and preserves ordinary links in desktop windows, downloads, hash anchors and explicit new tabs.

`AppPage` adapts room URL synchronization to the router instead of overwriting its history state. Active-room navigation is blocked until the existing room-exit dialog approves; room teardown completes before the destination mounts. Room-code changes within `/app` retain the app instance and use the canonical invitation preview. The server serves the SPA entry for supported direct routes. Favicons live at stable public URLs and use the existing desktop application icon.


Room-invitation cancellation replaces the URL with `/app` only after the preview
closes and connection teardown settles; admitted rooms keep their public code.
Invitation routes schedule one desktop-protocol attempt per room and document in
a hidden frame, using `p2sharer://invite/<short-code>`. Plain `/app`, the
landing page and room URL changes after joining do not launch the desktop.
Cleanup removes pending timers and protocol frames. The CSP permits only the
P2Sharer custom scheme alongside the existing video frame origins. Browser policy
may require confirmation or block automatic protocol launches; the web preview
remains usable without installation detection, success assumptions or redirects.
The desktop accepts both signed invitations and public short codes. Short codes
open canonical room discovery and preview; admission and signature verification
continue through the existing join flow.
