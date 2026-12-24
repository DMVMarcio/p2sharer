# Deep Dive: Frontend Architecture, State & UI System

## Remote Screen PiP Audio

Remote screen PiP keeps audio in the main window's `AudioContextManager` sink, where remote stream playback already works, while its loopback WebRTC connection carries only the video track. The PiP video element stays muted for reliable autoplay in WebView2. Initial audio volume and mute state travel with the offer, and PiP control changes return as validated `audio-settings` signals to update the main sink. The sink remains active when PiP closes so the regular stream card inherits the latest volume. `audio/audio_context_recovery.ts` keeps activation, visibility/focus and context-state recovery bound to each live capture/playback context. Pending autoplay resume promises are coalesced during PCM delivery but retried synchronously on interaction; teardown removes those listeners. Audio event subscriptions reject setup failures and ignore retired listener generations.

`AudioContextManager` owns an independent audio-only `MediaStream` and a hidden,
playing HTML audio element with volume zero for each subscribed audio-bearing slot.
This keeps Chromium's remote audio sample pull active when the visible video is
removed for native PiP. Web Audio gain remains the single audible output. Audio
source nodes are keyed by actual audio track object identity, so changing a video
container or repeating the same tracks does not disconnect audio. Detach pauses,
clears and removes the auxiliary element without stopping shared remote tracks.

## Room Shell and Icons

- `RoomDock` is the single set of room controls (voice, transmission, audio filter, apps, leave) on desktop and mobile. It appears while the pointer or focus is in the stage and stays visible while this client sends audio or video or is deafened, so an open microphone or a live transmission is never hidden. Its three sections (voice; transmission, audio filter and apps; leave) each have their own surface. Flexible side spacers keep it centered, and it only shifts left when the chat button needs the space. In focus mode a smaller arrow floats beside it to open the thumbnail tray, so a collapsed tray reserves no more height than the grid. Stream cards center their controls the same way, with the volume in the bottom right corner. Room settings, invitation and save live beside the room name in `AppHeader`.
- `StreamFilterGroup` owns the content filters and counts. `AppHeader` renders it on desktop in every layout; `RoomView` renders it above the stage when `useIsMobile` matches.
- `RoomSidebar` floats over the stage by default or docks beside it (`StateStore.isChatDocked`, persisted as `p2sharer_chat_docked`). Both modes resize through `usePanelSize`/`PanelResizeHandle`. Joining a room opens the chat only when it is docked on a desktop layout. Mobile always uses the full-area panel, closed from its own header because it covers the chat button.
- The spotlight tray stays in the layout flow, so it never covers the featured card or its controls.
- `stream-top-hud` keeps the broadcaster identity (platform, own badge, voice state, source) visible on cards. Only the stats and controls hide until hover, focus or pin. The quality badge tooltip shows the encoder and decoder.
- Popups opened from a clipping panel use `AnchoredPopover` / `useAnchoredPosition`, which portal and place them. Never position a menu absolutely inside `RoomSidebar`. Dock menus open above their icon (`placement: 'top-center'` for context menus). The emoji picker opens beside the chat panel and falls back to its button.
- `useChatOutsideDismiss` minimizes the floating chat on a press in the stage or header and prevents that click from focusing a card. The dock, portaled menus and dialogs keep it open; docked and collapsed chats ignore it.
- `RoomLayoutMotion` moves cards between their previous and next positions when the grid/focus layout or featured card changes. Elements registered as card slots must never be transformed: `usePersistentSlotPlacements` measures them, and an entry scale makes the real card keep a wrong size until the next measurement. The motion also excludes `.room-app-slot` and `.room-video-slot` itself, because app slots carry `data-peer-id`, and starts in a microtask so no frame paints the destination first. Cards without a previous position fade in.
- When one card takes the focus from another, `RoomLayoutMotion` raises it above the tray and animates percentage `clip-path` insets, so a card partly scrolled out of the tray unfolds as it rises. Live surfaces (streams and apps) sink back into the tray. Other cards always keep their own tray card, so the previous large one dissolves in place as a copy instead of travelling.
- `useTrayWheelScroll` glides the focus tray with the wheel. It listens on the room container, since live cards are layered above the tray and their wheel events never reach it.
- `StateStore.focusCard` is the explicit way to focus a card (joining an app uses it); `togglePin` returns an already focused card to the grid. Entering focus from the grid collapses the tray.
- The microphone state is muted outside a room as well as on join, and a microphone that finishes opening after a room change is discarded.
- `AppIcon` draws the bundled Andrsrxn glyphs in `custom_icons.ts` (MIT) and maps the remaining names to Lucide. Icons are bundled: do not add an icon runtime that fetches glyphs from a network service.

## Overview
Element fullscreen is shared by stream cards, PiP, YouTube and whiteboards. `useElementFullscreen` serializes complete DOM/native transitions and preserves mounted media nodes. It snapshots the host before requesting WebView2's DOM fullscreen top layer; `NativeFullscreenSession` restores on button exit, Escape, disposal and failed entry. The native placement bridge in `window_placement.rs` captures initialized Win32 `WINDOWPLACEMENT` records and restores their normal workspace rectangle and maximized state through the matching API, avoiding mixed client/frame or screen/workspace coordinates. Main-window placement is restored before the initial show and persisted on close/destruction under app-local data. Fullscreen snapshots guard resize events and closing during fullscreen so temporary monitor dimensions never replace the remembered windowed size. Minimized launch states and invalid saved records are not restored.

The frontend is built using TypeScript 5.6, HTML5, and CSS3, bundled via Vite 6. React owns rendering and lifecycle; shared services coordinate state and native/P2P boundaries.

External room invitations use `p2sharer://invite/<signed-code-or-short-code>` (with `convite` accepted as an alias). The code belongs in the case-sensitive path. Tauri's deep-link plugin registers the scheme through Windows installers and reads invitations from startup arguments. Multiple application processes are allowed. `invitation_routing.rs` advertises a hidden native receiver in each Windows instance and forwards only bounded invitation launches over acknowledged `WM_COPYDATA`; normal launches always open another instance. A live receiver focuses its main window and feeds the existing deep-link listener; if no receiver accepts, the new instance previews the startup link. This remains available when the first instance closes. Only `MainApp` listens. `services/room_deep_links.ts` verifies signed invitations, routes public short codes to canonical discovery, and retains the latest pending invitation while profile setup, another modal or a connection is active, then opens the existing `JoinRoomModal` preview without joining. Manual join/save fields also unwrap links through `core/room/room_deep_links.ts`; stored credentials remain raw signed codes. Packaging does not register the workspace executable on the user's machine; testing OS dispatch requires installing the generated bundle.

---

## 1. Directory & Layer Organization (`src/`)

```
src/
├── components/              # Modular React UI components
│   ├── common/              # Common UI widgets (ToastContainer, etc.)
│   ├── header/              # Titlebar header & room code / user pills (AppHeader)
│   ├── home/                # Welcome & lobby action cards (HomeView)
│   ├── room/                # Room view, grid/spotlight, stream cards, chat, sidebar
│   │   ├── RoomView.tsx
│   │   ├── RoomDock.tsx
│   │   ├── RoomVideoContainer.tsx
│   │   ├── ParticipantCard.tsx
│   │   ├── VideoCard.tsx
│   │   ├── StreamHudOverlay.tsx
│   │   ├── RoomSidebar.tsx
│   │   ├── ChatPane.tsx
│   │   └── ParticipantsPane.tsx
│   └── modals/              # Modular modal dialogs
│       ├── SettingsModal.tsx
│       ├── ScreenPickerModal.tsx
│       ├── UsernameModal.tsx
│       ├── AudioFilterModal.tsx
│       ├── CreateRoomModal.tsx
│       ├── JoinRoomModal.tsx
│       ├── RoomSecurityModal.tsx
│       └── ConnectingOverlay.tsx
├── hooks/                   # Specialized business logic hooks
│   ├── useStore.ts          # Reactive subscription via useSyncExternalStore
│   ├── useRoom.ts           # Room lifecycle, P2P mesh & chat
│   ├── useCapturePreview.ts # Managed screen/camera picker previews
│   ├── useScreenPicker.ts   # Screen/window source selection & GPU direct
│   ├── useAudioFilter.ts    # Windows process audio filtering
│   ├── useAppTheme.ts       # Dark/Light/System & 16-color accent palette
│   ├── useModal.ts          # Declarative modal dialog manager
│   └── useToast.ts          # Reactive floating toast notifications
├── services/                # Core service coordinator
│   └── room_service.ts      # Singleton bridge between React and WebRTC/WASAPI
├── core/                    # Fundamental app primitives
│   ├── types.ts             # Shared interfaces, message contracts, states
│   ├── state_store.ts       # Central state management & reactive subscriptions
│   └── logger.ts            # Frontend logger forwarding to Rust backend
├── p2p/                     # WebRTC networking & signaling
│   ├── group_room.ts        # Mesh room coordinator & lifecycle
│   ├── signaling_manager.ts # Multi-transport failover (MQTT/Nostr/Torrent)
│   ├── media_coordinator.ts # WebRTC stream negotiation & recovery
│   ├── peer_tracker.ts      # Ghost peer quarantine & heartbeats
│   └── ice_config.ts        # STUN/TURN parsing & sanitization
├── audio/                   # Audio pipeline & playback
│   ├── audio_bridge.ts      # WASAPI loopback receiver & Web Audio router
│   └── audio_context_manager.ts # Zero-allocation buffer reuse & AudioContext lifecycle
├── video/                   # Video pipeline & presentation
│   ├── native_video_bridge.ts # Rust WebSocket client & getDisplayMedia fallback
├── ui/                      # Audio SFX & diagnostics
│   └── sound_effects.ts     # Synthesized Web Audio UI sound indicators
├── App.tsx                  # Root application component
├── main.tsx                 # React DOM mount entrypoint
├── style.css                # Ordered @import index of the global stylesheet
├── styles/                  # Global design system partials (tokens, themes, accents, base, buttons, surfaces…)
└── index.html               # App HTML shell with #root mount point
```

---

## 2. State Management (`src/core/state_store.ts`)

Nickname appearance is separate from identity text. `core/profile/nickname_style.ts` owns the font registry, effect/animation allowlists, hexadecimal color validation, defaults and versioned local persistence. `NicknameField` owns a cancellable `NicknameStyleEditor` dialog within the parent profile/username draft; only the parent Save persists appearance. `Nickname` renders shared appearance with grapheme-aware letters, independently clipped glyph effects for animated letters, and reduced-motion/forced-color fallbacks. Chat default name colors subscribe to the same ProfileImages background used by participant cards. Direct admitted presence carries normalized styles; gossip does not. RoomService publishes styles by peer ID into StateStore and clears them on room changes. PiP receives current names/styles through its existing offer/stats channel and watcher snapshots. Font identifiers refer to bundled registry entries with localized labels; peer-provided CSS and font URLs are unsupported.

`StateStore` is a singleton holding the client's operational state:
- **User Identity & Room**: `username`, `currentRoomCode`, `currentRoomPassword`, `isCreator`.
- **Layout & Subscriptions**: `layoutMode` (`'grid'` or `'spotlight'`), `pinnedPeerId`, `subscribedStreams` (Set of peer IDs), `roomSlots` (array of `RoomSlotInfo`).
- **Capture Settings**: `currentFps` (30/60/120), `currentBitrate` (5000–50000 kbps), `currentResolution` (1080p, 720p, 1440p, 4K).
- **Process Audio Filtering**: `selectedFilterMode` (`'exclude'` or `'include'`), `excludeProcessNames`, `includeProcessNames`, `excludePids`, `includePids`.
- **Theme & Appearance**: `currentThemeMode` (`'dark'` | `'light'`), `currentAccentColor` (`cyan`, `emerald`, `amber`, `rose`, `indigo`).

Persistent settings are automatically synchronized to and restored from `localStorage`.

`usePanelSize` retains device-local preferred panel sizes independently of temporary viewport constraints. `PanelResizeHandle` shares pointer capture and keyboard separator semantics for right/bottom-anchored panels; container ResizeObservers bound the rendered size while preserving room for the main surface. Collapsing a panel does not overwrite its preference.

---

### Room service notifications

`useRoom()` (about 36 consumers, including `MainApp`) tracks which fields each consumer reads during render through a proxy and re-renders it only when one of those fields changes (`Object.is`), for both `roomService` and the 15 `stateStore` fields it exposes. Consumers must destructure during render, and the service must replace fields rather than mutate them in place. The service still avoids no-op notifications. Presence heartbeats arrive every 2 s per peer and repeat the same status text; `onStatusChange` compares `joinStatusSignature()` before notifying. The voice input meter changes about 20 times per second; `RoomVoiceControls.syncVoiceSnapshot()` (`roomService.voice`) reports only non-meter changes, and `VoiceInputMeter` subscribes to `voiceManager` directly. A render-count probe through CDP measured a two-person idle room going from a whole-tree render every 2 s to none, and 200 meter updates causing no commits. With field tracking, a speaking-indicator toggle went from about 150 component renders to 24 and a chat message from about 175 to 47. Chat rows are memoized `ChatMessageRow`s fed by stable per-message props and handlers through a ref, so typing re-renders about 41 components per key regardless of history length (809 with 72 messages before). New high-frequency values belong in a narrow subscriber, not in `useRoom()`.

## 3. React Media Rendering (`RoomVideoContainer` and `VideoCard`)

### Keyed Media Elements

- React owns peer cards and their markup. Stable peer keys retain video nodes across name/status updates, sibling churn, and reordering. A stable callback ref attaches each node; stream replacements update its native srcObject without ref detachment. Unmount releases the decoder through pause, source clearing, and load.
- Only the active grid or spotlight layout mounts layout slots; `PersistentVideoCards` keeps active `VideoCard` and `<video>` decoders mounted in a single persistent layer across grid, spotlight, and tray transitions without duplicate decoders, while the selected spotlight tray slot keeps its lightweight placeholder.
- Persistent room apps retain keyed player/editor components while React callback refs register their grid, featured, and tray slots. Layout measurement and ResizeObserver follow those refs and preserve clipping and transitions.
- Saved-room sorting registers cards through useSortableGrid.cardRef; keyboard and pointer gestures share the existing draft, focus, rollback, and animation lifecycle.
- Room cards share a keyed session-local order across grid and spotlight. `core/room/room_card_layout.ts` fits automatic and manual 16:9 rows against the viewport while retaining independent size overrides. When the viewport is taller than wide, rows with fewer cards fill the width on their own, rows hold sizes that differ by at most one card, and leftover height makes cards taller, down to 4:3; manual rows follow the same sizing. `useRoomCardGestures` starts body dragging after a movement threshold, protects controls/editors and stream annotation mode, resizes from invisible border hit areas, and supports keyboard alternatives. Draft geometry uses the same keyed card plus an empty destination, with no cloned content or competing FLIP transforms. The grid viewport uses size containment and disables scroll anchoring; bounded fixed-position dragging cannot enlarge its scrollable area. Only the spotlight tray edge-scrolls. Membership changes discard stale previews before rendering removed cards. Persistent apps measure slot placement synchronously before paint. Reset actions come from `RoomCardLayoutContext` through the canonical right-click menus. Narrow viewports reflow saved rows without replacing their arrangement; room changes reset the session-local layout.
- Selector options, context-menu buttons, transmission tabs, and inline drawing editors use refs instead of selector lookups. Chat right-click actions use React onContextMenu and the same action builder as dots menus.
- Native DOM APIs remain at explicit boundaries: React's root mount, media playback/capture, third-party editor/player integrations, geometry/animation measurements, selection highlighting, document-level dismissal, and modal focus traps. These are necessary browser contracts; do not replace them with HTML strings or duplicate feature renderers.

---

## 4. UI Design Tokens & Theme Engine (`src/styles/`)

- **Design System Tokens**:
  - CSS Custom Properties define all surfaces (`--bg-app`, `--bg-surface`, `--bg-elevated`, `--bg-card`, `--bg-input`), borders (`--border-subtle`, `--border-focus`), text (`--text-primary`, `--text-muted`), and accent hues.
  - Background preferences are normalized and persisted as preset IDs or hexadecimal colors under `p2sharer_background_color`. `core/appearance/background_color.ts` derives opaque surfaces, independent control/hover colors, and readable text; `useAppTheme` applies them in the main and detached WebViews. Dark mode deepens preset and custom colors, with subtly lighter content surfaces. Light mode uses the selected color's luminance to determine the effective contrast scheme; OLED retains a black application background in either mode. Hero tokens have their own dark contrast scheme, with OLED and custom black sharing the card surface. Appearance palettes reuse `ColorPalette` and the cancellable `ColorPicker` dialog; swatches show the source hues, and background and accent selections apply immediately.
  - Accent colors dynamically update `--accent-color`, `--accent-glow`, and `--accent-hover`.
- **Accessibility & Feedback**:
  - Custom SVG icons from `lucide`.
  - Micro-animations with transition curves (`cubic-bezier(0.4, 0, 0.2, 1)`).
  - Floating toast notifications and interactive connection overlays.

## Application Context Menus

`components/common/overlays/ContextMenu.tsx` owns the shared portal, viewport clamping, keyboard navigation, focus return, dismissal, and retained dropdown exit. `AppContextMenu` installs it for the main and PiP WebViews. Feature surfaces pass typed action lists; optional `selected` actions render radio menu items with a selected background, and `{ toggle: true }` allows a trigger to dismiss its own open menu without pointerdown reopening it; messages share their action builder between dots and right-click, and participant moderation keeps its existing confirmation dialog. Stream menus use existing local audio, preview, layout, fullscreen, and PiP actions, preventing WebView2's native media menu from altering playback. Text fields use shared selection-aware editing actions from `text_editing_actions.tsx` and snapshots in `core/ui/text_editing.ts`. Tiptap editors register through `useTextEditorContextMenu` so mutations and undo/redo use their own commands, including collaboration history. Native fields use WebView2 editing commands to preserve undo and React input events. Modal backgrounds suppress underlying room actions. Add new contexts through `useContextMenu` rather than separate popups.

## Canonical Select Controls

`components/common/inputs/Select.tsx` replaces all native selects. Pass controlled `value`, `options` (value, plain-text label, optional decorative icon and disabled), and `onValueChange` (string value), with an associated label or `aria-label`. It uses the shared dropdown presence and duration tokens, retaining inert exit content, and Floating UI for fixed portal positioning, boundary flipping, resize/scroll tracking, and available-height sizing. Keyboard navigation, Home/End, typeahead, Enter/Space, Escape, and Tab work through a select-only combobox with active-descendant semantics. Decorative option icons appear in both the list and selected value, hidden from assistive technology; plain-text labels remain the basis for typeahead. Focus stays on its trigger so modal traps and rich-editor selection remain stable. `ModalDialog` delegates Escape to an expanded combobox before closing the dialog. Application UI must not introduce native `<select>` controls.

## Shared Code Editing

Chat drafts and collaborative notes replace StarterKit's code block with
`components/common/code/CodeBlockExtension.tsx`. Its language attribute survives HTML,
Markdown and the note's Yjs fragment; the React node view keeps its canonical
`CodeLanguageSelect` outside editable content and serialized exports. Sent chat
blocks use `HighlightedCodeBlock`, whose language override is local to the reader.
`core/ui/code_highlighting.ts` owns the Lowlight grammar registry, aliases and bounded
highlighting, with plain-text fallback for unknown languages and large snippets.
Tokens render as React text/spans, never injected HTML, using shared theme colors.
Code bypasses emoji decorations and mention rendering. `CodeEditing` applies
selection-aware line edits as editor transactions, preserving collaborative undo;
its optional note Tab handling retains list indentation and table navigation.
Chat Enter inserts lines inside code; Ctrl/Command+Enter sends from that context.

## Canonical UI Control Catalog

The application-wide rule covers reusable React components and shared CSS recipes. Styled native buttons, text inputs, checkboxes, and ranges retain their semantic behavior; browser select menus, context menus, and `title` tooltips are replaced by the application's shared implementations.

| Control family | Canonical implementation |
| --- | --- |
| Buttons and icon actions | `styles/buttons.css`: `.btn` with semantic/size variants and established specialized icon-button recipes; `TooltipButton` for actions with tooltips |
| Text fields and rich composition | `.text-input`, `.text-input-sm`, `EmojiComposerInput`; shared `text_editing_actions` and editor registration for context editing |
| Selection fields | `components/common/inputs/Select.tsx` |
| Context and dots menus | `ContextMenu`, `AppContextMenu`, `useContextMenu`, and shared feature action builders |
| Tooltips | `Tooltip`, `TooltipButton`, and shared positioning utilities |
| Dialogs | `ModalDialog` and the existing modal presence lifecycle |
| Switches | `.modern-switch` / `.switch-slider` with semantic checkbox inputs |
| Sliders and playback controls | `.settings-slider-input`, `.stream-volume-range`, existing zoom styles, `MediaSeekBar`, and shared stream-control recipes |
| Emoji and message rendering | `EmojiPickerPopover`, `EmojiPicker`, `EmojiGlyph`, `EmojiText`, `ChatMessageContent` |
| Notifications and activity feedback | `ToastContainer`, `ActivityToast`, `ActivityParticipants`, and established loading/empty/error patterns |
| Shared settings editors | `RendezvousServerEditor` and existing common editors for their supported domain |

Before adding a control, inspect the common components and its existing usage. Extend the canonical implementation when a new variant is needed. Apply shared tokens, keyboard and focus behavior, disabled/read-only states, and reduced-motion handling across main, settings, activities, and PiP surfaces. Menus/dropdowns retain their 320 ms enter / 260 ms exit lifecycle; dialogs and other families keep their established motion rather than inheriting dropdown timings indiscriminately.

`Tooltip` cancels pending shows and dismisses after activation, Escape, outside focus, scroll/resize, window blur, document visibility changes and pointer exit. While open it checks whether the trigger moves or is detached. Global listeners are attached only during an active/pending tooltip, and `onOpenChange` emits each transition exactly once, including unmount. Interactive hover and keyboard focus remain supported; mouse activation cannot reopen a tooltip through its resulting focus event.

Stream PiP creation receives available video track dimensions and falls back to 16:9 until the receiver reports metadata. `PipView` reports video metadata/resolution changes to `set_pip_aspect_ratio`, scoped to its own PiP window. The Windows UI thread installs a subclass for `WM_SIZING`, adjusting the client rectangle proportionally on every resize edge, accounting for frame thickness and DPI, and removing the subclass on destruction. Corner drags project the proposed client size onto the aspect-ratio line, independently of the previous corrected size, to avoid axis-switch feedback during diagonal resizing. Initial stream sizing fits the current monitor work area. Stream windows preserve the video aspect during manual resizing; detached app and YouTube player windows resize freely. All PiP headers reuse `PipWindowControls` for native minimize/maximize/restore actions, with resize events synchronizing the restore icon. Maximized stream windows fit the video without distortion; metadata updates retain maximized, minimized and fullscreen states. Explicit fullscreen remains available. `usePipWindowDrag` starts native dragging after a small primary-pointer movement anywhere outside controls; Shift-drag retains zoom panning, and the enabled pointing/drawing mode retains ownership of video interactions.

## Consent-Based Stream Pointing

`useStreamPointer` and `StreamPointerToggle` share viewer pointing in stream cards and native PiP. Pointing starts off, resets when the stream/surface changes, excludes HUD controls and letterboxing, inverts the video element's transformed contain rectangle, and captures primary video clicks instead of layout selection or pan drags. Over active video, the native mouse is hidden and replaced by the same named, participant-colored `StreamPointerGlyph` used on the desktop. The local ring was removed. Movement is targeted at 25 Hz with an 800 ms stationary heartbeat; leaving, blur, visibility changes, and unmount send `leave`. PiP forwards visual packets to the main WebView through a targeted Tauri event.

`GroupRoomManager` uses the independent `stream_pointer` action, its existing verified/admitted peer gate, targeted sends, and broadcaster watcher membership. The receiver derives names/colors from peer identity rather than packet claims, rate-limits motion and pings, expires stale cursors after three seconds, and clears departed watchers. Independent persistent `allowParticipantCursors` and `allowParticipantPings` switches default on and apply on Settings Save. Pings animate for one second and require cursor consent. The broadcaster relays bounded `StreamPointerState` snapshots only to verified/admitted watchers, including passive viewers and the pointer author. Snapshots are accepted only from the broadcaster whose media is present and locally subscribed. `streamPointerView` converts sender-relative TTLs to local time; `StreamPointerVideoLayer` projects shared glyphs onto the transformed video image, with expiry and clipping. Own cursors are rendered locally to avoid echoed duplicates; own pings arrive in the same shared snapshots as other participants. Targeted main/PiP events provide identity and the current snapshot even when interactive mode is off. Passive video views include spotlight tray streams and local previews.

`stream_pointer.rs` tracks the native capture source and hosts an unfocusable, click-through, transparent topmost WebView. It follows monitor physical bounds using the capture library's monitor ordering and window extended frame bounds, hiding minimized/closed windows. The annotation WebView starts with a transparent native background and waits for its frontend readiness handshake before being shown; empty snapshots clear the existing surface rather than destroy it. Capture teardown closes the retained per-session overlay. Display affinity excludes the annotation layer from captured monitor video. The main WebView publishes bounded, expiring visual snapshots; the overlay itself only reads snapshots/events. No mouse injection or remote desktop input commands exist in this feature. Capture stop clears the native source; room/stream lifecycle clears receiver state. Runtime verification with two desktop clients remains separate from compilation and unit checks.

Virtual cursor motion is centralized in `StreamPointerGlyph` and the `.stream-pointer-remote.is-interpolated` recipe. Received cursor coordinates use a 70 ms linear transition, covering the 50 ms snapshot cadence plus modest jitter. Interrupted transitions retarget from the currently rendered position rather than the last network sample. This shared recipe works for pixel-based video coordinates and percentage-based native overlay coordinates. The locally controlled cursor explicitly opts out of interpolation, ripple coordinates do not interpolate, newly mounted cursors start at their received position, and reduced-motion preferences disable the transition.

## Interactive Stream Annotations

`StreamDrawingToolbar` extends viewer interactive mode in cards and PiP with pointer, brush, outline rectangle/ellipse, text, preset colors through the canonical ContextMenu, and a semantic 0-10 size slider. Text uses the inline `StreamDrawingTextEditor` described below. Gestures use pointer capture and a local SVG draft; completed drawings travel through the verified watcher pointer channel. `StreamDrawingLayer` projects normalized geometry into the transformed contain rectangle or native desktop bounds, with tool-specific widths and text sizes scaled against 1080 pixels. Pointer events stay visual-only.

`allowParticipantDrawings` is persisted under `p2sharer_participant_drawings`, defaults on, and is independent of pings; both require `allowParticipantCursors`. Changes publish immediately to existing watchers, and new watchers receive permission/scene snapshots. Drawing packets validate tool, hexadecimal color, 0-10 integer size, up to 192 normalized points, and up to 160 text characters. The broadcaster retains a configurable 1-1024 drawings (default 1024), each with up to 192 points, evicting oldest instructions at capacity. The Transmission slider persists under `p2sharer_drawing_limit`. Broadcaster-owned `StreamDrawingHistory` maintains independent author undo/redo stacks, including clear operations, trims evicted drawings/history, resets redo on a new action, and clears history on watch departure or revoked consent. History button state is relayed with snapshots; Ctrl+Z/Ctrl+Y (and Ctrl+Shift+Z) are scoped to the active interactive surface and bypass text fields and active dialogs/menus. Drawings persist when a viewer leaves interactive mode, and disappear when their author clears them, stops watching/disconnects, the capture ends, or consent is revoked. Snapshots renew drawing TTLs and idle scenes publish at most every 800 ms. `drawingsIncluded=false` sends cursor-only frames that retain existing drawings; complete drawing lists travel only on geometry/history/consent changes or watcher readiness. Main viewer readiness requests a rate-limited full `sync` snapshot after the media surface mounts, and PiP readiness exports a full merged scene. Native event frames use the same distinction, Rust shares immutable drawing geometry with Arc, and memoized SVG shapes retain geometry during cursor updates. Authors can clear only their own drawings. Native overlay exclusion prevents capture recursion, so passive viewers and PiP receive the same drawings through shared snapshots.

Text annotations use `StreamDrawingTextEditor`, a borderless native textarea anchored to the same normalized video bounds as the SVG scene. The toolbar has no text field. Text drafts remain local until Enter or outside click confirms one history action; Shift+Enter preserves newlines, empty drafts are discarded, and IME composition does not commit on Enter. Shared SVG text uses one tspan per line across native overlays, viewers, and PiP. Consent revocation or stream departure removes the editor without publishing.

## Transmission settings sections

The default-on `StateStore.rememberTransmissionSettings` preference is persisted under `p2sharer_remember_transmission_settings`. Settings exposes it beside transmission defaults and applies it only on Save. `saveTransmissionDefaults` centralizes persistence of resolution, FPS, bitrate, image quality, and cursor capture. The picker saves screen/window defaults only after a successful start or edit; cancellation and capture failure leave both saved defaults and the previous runtime configuration intact. The capture service accepts an explicit bitrate so starting a capture does not require changing global defaults beforehand. When remembering is off, picker changes still configure that capture but do not replace stored defaults. Camera choices remain independent per-picker drafts constrained by the device; editing retains exact active camera constraints without updating global defaults.

`core/media/encoder_preferences.ts` centralizes validated encoder persistence and stale hardware selection recovery. Hardware options require a native probe; Automatic and Generic remain available. Settings drafts survive local tab changes and apply on Save. Encoder changes affect future screen/window captures, preserving active sessions and the camera path. Generic is labelled as the compatibility choice: it used to read "default", so a stored Generic without the `p2sharer_video_encoder_confirmed` mark returns once to Automatic, and any explicit choice sets the mark.

## Volume wheel

Attach `volumeWheelRef` (`core/ui/volume_wheel.ts`) to the element that wraps a volume range input. It steps the input by 5 through its own `input` event, so each control keeps its persistence and limits, and it consumes the wheel so the stream below neither zooms nor scrolls.

## Chat images

A visible image preview in `ChatFileAttachment` renders without the file card. Download controls appear in the image corner on hover or keyboard focus, and the message context menu offers the same download actions through `ChatFileAttachmentHandle`, including the unverified-file warning.

## Local transmission previews

`StateStore.localPreviewStreams` stores a boolean override per local media slot, with cameras defaulting to preview on and screens defaulting off. Every `VideoCard` in grid, stage, and tray reads the same choice, so remounting a layout cannot reset it. Room slot reconciliation removes ended stream keys and room teardown clears all choices. Local spotlight tray cards reuse the stop-watching control recipe to stop only their own `mediaId`. The selected featured tray card retains the existing lightweight placeholder, matching other selected streams.

## Saved room ordering

`SavedRoomsSection` displays device-local order from `core/room/saved_room_order.ts`, persisted as room IDs under `p2sharer_saved_room_order_v1`; it never rewrites signed invitations, identities, or passwords to reorder cards. Existing rooms initially use their display-name alphabetical order. `settleSavedRoomOrder` then records every position, so new records, including rooms removed and saved again, always append last. A skeleton grid covers the first load and `SavedRoomsSearch` expands in place from its icon, collapsing on blur while empty. Room cards show the image from `core/room/room_banners.ts` over their gradient. In the manual order, renames retain their positions. `useSortableGrid` provides shared pointer/keyboard sorting with a six-dot handle, a transient draft, grid-aware nearest-slot placement, scroll-edge movement, and FLIP animations using the shared normal transition and reduced-motion setting. Drop commits once; Escape, pointer cancellation, and blur restore the initial order. Storage failures roll back the gesture and show a toast. The focused handle remains attached to its keyed card. Unit DOM checks verify gestures, keyboard focus, animations, and reduced motion; storage tests cover corruption and write failure.

Dialog focus trapping, focus restoration, Escape priority for child menus, and opt-in backdrop dismissal are shared through `useModalDialogBehavior`, including custom modal layouts. `ModalDialog` owns its animated presence and defers explicitly requested programmatic dismissal until busy work finishes; custom layouts retain the modal manager lifecycle. Draft editors protect against backdrop dismissal and pending operations guard dismissal. Toast lifetime is owned by `core/ui/toast_manager.ts`; explicit notification types drive icons and progress colors, and hover or keyboard focus pauses both the countdown animation and its removal timer. `useToastStack` retains inert outgoing notifications and animates stack geometry independently of each toast's entrance/exit; resize, interrupted motion, reduced-motion changes, timers, and unmount share cleanup.

UI sound playback remains centralized in `ui/sound_effects.ts`, preserving global/event preferences and the public event methods. Original mono waveforms are rendered by `core/ui/sound_cues.ts` at the AudioContext sample rate and cached per event. Sources disconnect after playback; settings previews use independent gains without changing saved preferences or the master gain. Identical cues within 150 ms play once, so simultaneous events do not stack in volume. Room cues describe new activity only: `RoomStreamWatchController` marks watches learned from a first or repeated snapshot as `ongoing` and watches closed by a transmission as `streamEnded`, and a peer's first presence or manifest is a baseline rather than a started stream.

### Room activity notices

`services/room_notifications.ts` (`roomNotifications`) is the single entry for telling the user about arrivals, departures, chat messages and started streams. It feeds two channels with separate `core/ui/activity_groups.ts` instances: in-app toasts (a group ends when its toast does) and Windows notifications (people and chat only, while the app is unfocused; a group ends when the user returns). Reuse a `dedupeKey` to update a toast in place. `useToastHold`, mounted by `ToastContainer`, freezes every toast while the main window is minimized and restarts its full time on return. Toasts with a `person` show text exactly as sent; never pass authored text through `localizeText`.

The native side is `src-tauri/src/app/room_notifications.rs`: one tag per group key, one notification group per process, silent audio (the app plays its own cues), avatars as temporary PNG files, and a per-user AppUserModelId registration outside the Store package so the portable version also has a name and icon. `core/ui/notification_preferences.ts` holds the user switch. Workspace (business) rooms feed the same service and cues through `services/business_room_activity.ts`, which compares participant snapshots. It must only receive `onPresenceSettled` snapshots: LiveKit removes everyone right before it announces a full reconnection, so raw participant events would report false departures. The workspace server sends no photos; notices carry the participant's color instead.

Screen and tab replacement uses `useContentPresence` and `ContentTransition`: the previous keyed content stays mounted but inert for the shared content exit duration, then the latest requested content enters. Changing the destination cancels obsolete swaps; reduced-motion preferences skip the delay. UI retention does not delay room-service teardown. Custom settings layouts apply the same lifecycle directly to their existing pane roots.


`useAudioFilter` owns an isolated modal draft with full, exclude, include, and explicit mute-all choices. Mute-all commits native include mode with empty names/PIDs; draft app selections survive mode switching until Apply. Process ordering snapshots the opening selection once and retains those ranks across toggles, mode changes, and refreshes; new apps append. Executable aliases share `audioProcessKey` normalization, and `StateStore` loads default exclusions only when no valid saved list exists, preserving intentional empty lists. The filter dialog reuses `ModalDialog`, `Select`, themed inputs, and switch rows.

## Hidden main window

Wry leaves the WebView2 controller visible while its window is minimized, so the page would never report `document.hidden`. `browser_shortcuts::sync_main_webview_visibility` mirrors the main window's minimized state to `ICoreWebView2Controller::SetIsVisible` on resize events. The resulting `visibilitychange` lets `startWindowVisibilityTracking` lower the WebView2 memory target and set `data-window-hidden` (pausing decorative animations), and pauses home saved-room probing. Renderer backgrounding and timer throttling stay disabled by browser flags, so WebRTC, audio and room heartbeats keep running; animation frames stop while hidden, so send-critical paths must not depend on `requestAnimationFrame`.

## Stuck interface recovery

The page draws every control, including the close button, so a stuck page would leave the whole app stuck. `ui_heartbeat.ts` sends a beat every second with whether a frame was drawn recently, and `ui_watchdog.rs` judges beats over a 10 s window, which also catches a page that still runs now and then. Missing frames count only while the user is using the window, because Windows also stops drawing for locked or covered ones. Minimizing and sleep start the observation over.

On a stall, `ui_watchdog_profile.rs` logs a 3 s CPU profile and the split between script, layout and style work under `ui.watchdog.profile`. The profiler answers when the page is overloaded by many tasks, but not while it is inside one endless function, so recovery must never depend on it. Function names in release logs are minified; map `index.js:line:column` with source maps built from the same tag. After about 15 s, `ui_watchdog_prompt.rs` shows a native dialog to restart, close or wait, and dismisses it if the page recovers. Closing from the taskbar or Alt+F4 exits natively when the page does not call `confirm_close_request` within 5 s.

## Memory diagnostics

`tools/memory-snapshot.mjs` (`pnpm run memory:snapshot`) attaches to a WebView started with a remote debugging port (the host appends `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` to its own flags). It reports per-process private memory for the host and WebView2 processes, renderer JS heap and DOM counters, decoded image, canvas and video surface estimates, and optionally forces GC or writes a heap snapshot. The report has sizes and counts only. A small JS heap with a large renderer points at media, decoded images or canvases rather than script leaks. `--dump` requests a Chromium memory-infra dump through the browser target and summarizes allocators per process (`blink_gc`, `v8`, `cc`, `skia`, `gpu/dawn`...); the dump runs a deterministic GC, so compare it with the pre-dump process totals to separate garbage from retained memory. Running animations are listed by name and owning class.

Repeated nicknames (chat, lists, overlays, stream cards) render with `nickname-static`, which holds their effect animations still until hover; glow (`text-shadow`) and shine (`background-position`) repaint on the main thread every frame. Focal names (header, participant card, profile, style editor previews) pass `animated`. Keep heap snapshots private: they contain room content.

The host disables `SkiaGraphite`. On WebView2 158 with a discrete GPU, Graphite's Dawn backend held about 50 MB more GPU-process memory at rest and grew past 200 MB in long room sessions, while Ganesh over ANGLE/D3D11 did not; WebGL and video do not depend on this backend. Re-measure with `pnpm run memory:snapshot -- --dump` before reverting it after WebView2 upgrades.
