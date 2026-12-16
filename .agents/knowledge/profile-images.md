# Profile Images

`core/profile/profile_image.ts` owns the saved local profile, process-only remote hash cache,
peer-to-hash associations and reactive subscriptions. Card background mode is
saved as nullable `cardColor` (automatic by default); native `dominantColor` caches
an alpha-weighted palette from the visible circle of the first cropped frame.
Hue families aggregate nearby colors; meaningful chromatic regions outrank
neutral pixels and warm beige/brown tones. Earth-tone priority applies across
brightness levels, with a gradual saturation ramp that preserves vivid warm
accents; this is a color heuristic, not a skin or ethnicity classifier. A minimum visible-area threshold
rejects tiny accents, with quantized population fallback for neutral images.
Existing profiles are re-evaluated on load and Save without changing image hashes.
Automatic mode
preserves the extracted hue with moderate saturation and brightness caps, then
reduces brightness only as needed for white text contrast through
`core/profile/profile_card_color.ts`. It also softens the initial
color without a visible image; manual colors are used verbatim. The card preset
palette is independent of the interface accent palette. Old profiles are upgraded
on load; custom and dominant colors are validated hex values. Resolved card color
travels as optional offer metadata, independent of hash-based image transfers.
`ColorPalette` shares preset swatches and the HSV picker between appearance and
profile card colors. `ParticipantCard` derives readable text from its background
through the shared contrast helper. `ProfileAvatar` renders the
same circular image/initial and contrast-aware fallback color across participants,
the header, watchers and activity participants. Repeated small avatars show a first-frame copy produced by `core/profile/profile_still.ts` (released with its source URL) and animate on hover; focal avatars (participant card badge, profile view) pass `animated`. Profile settings retain image,
crop, removal and fallback-color drafts until Save. The crop stage supports
wheel zoom, pointer dragging and keyboard zoom/panning. An extended preview
viewport shows source overflow; image geometry and drag scale remain anchored to
the centered square crop frame. `ColorPicker` shares an HSV
saturation/brightness plane, hue slider, keyboard-accessible channel sliders and
hex input; conversion functions live in `core/appearance/hsv_color.ts`.

Every `rfd` picker opened from a blocking task must go through `file_dialog::run`
(`src-tauri/src/files/file_dialog.rs`). Pool threads may already belong to a
multithreaded COM apartment, where `rfd` fails silently and looks like a cancelled
picker. Code that initializes COM on a pool thread must also uninitialize it.

`src-tauri/src/files/profile_image.rs` uses the native file picker and keeps original
image bytes behind temporary random tokens. The frontend receives a bounded,
data URL containing the original validated raster bytes, preserving animation and
using the detected MIME type rather than the file extension or an arbitrary path.
Selection validates all frames without resizing or re-encoding; transformations
run only on Save. Native decoders accept PNG/APNG, JPEG, GIF and WebP by their
contents, apply JPEG orientation, validate all frames,
crop to a square, cap output at 512 pixels without upscaling, and encode PNG/APNG
without imported metadata. Animation frames, transparency, loop count and bounded
frame delays survive this normalization. Original files are never overwritten.
The processed image, SHA-256 and fallback color persist together in
`profile-image.json` in the application data directory using replacement writes.

Safety bounds are 32 MiB input, 8192 pixels per axis, 16 million pixels per source
frame, 512 animation frames, 128 million cumulative decoded pixels, 128 MiB of
retained frame buffers and 8 MiB encoded output. Decoding jobs are serialized.
Oversized or malformed animations fail explicitly instead of being flattened.
Selected originals are released on cancellation, replacement or settings close.

`p2p/profile_transfer.ts` handles `profile_image_v1` on admitted, verified direct
edges through the existing room action guard. Offers contain only hash, encoded
size, fallback color and resolved card color. A cache miss creates a targeted
request with a random,
expiring token. Either an avatar or banner offer negotiates binary capability,
independently of arrival order. Appearance-only updates preserve the active
request token and partial bytes when image hash and size are unchanged.
Binary-capable peers send ordered binary chunks on the dedicated
profile data channel, with bounded buffering independent of tunnel queues.
The legacy room action retains Base64 chunks. Both paths enforce the announced
size, request token and chunk index. At most four transfers are pending; other offers wait, and
duplicate hashes share cached data. Rapid offers coalesce, failed requests have
bounded retries, and disconnected peers lose pending transfers. The receiver
checks SHA-256, square PNG/APNG dimensions and complete native decoding before
display. Binary images cross native validation through raw IPC and use Blob URLs;
cache eviction revokes them and accounts for their actual image bytes.
The 64 MiB remote image cache has no disk persistence and dies with
the application process. Room departure clears associations and transfer state.

Save broadcasts updated metadata to existing members; admission announces it to
new members. Photo changes do not restart media or synchronize chat history.
Automatic regressions cover crop/save/cancel behavior, consent and hash reuse,
queue bounds, malformed data and GIF/APNG/animated WebP normalization. Live
two-process desktop interoperability is a separate runtime check.

## Profile banners

`profileBanners` is an independent instance of the shared image store. The native
image commands accept an optional `banner` flag and use `profile-banner.json`
instead of the avatar file. The same bounded decoders, orientation handling,
metadata stripping, high-compression PNG/APNG encoder and hash validation apply.
Banner crops have a fixed 3:1 profile aspect, capped at 960 by 320 without upscaling;
the card aspect never changes the stored crop. `ProfileCropDialog` and
`core/profile/profile_crop.ts` share preview, zoom and pan geometry between both assets.
Four native source tokens allow replacement drafts for both images; settings
retains applied sources until close so failed saves can be retried.

`profile_banner_v1` uses `ProfileTransfer` with the banner store, preserving the
same direct-peer admission, request-token, chunk, cache and native validation
boundaries. Its independent hash namespace also carries boolean `bannerEnabled`
and `bannerBlur` preferences. Card display defaults to enabled and blurred when
an image is present. Disabling card display retains the image for future profile
surfaces and reveals the unchanged avatar-derived or custom card color.
`ParticipantCard` renders a decorative cover layer with optional blur and a dark
scrim for readable foreground text. Settings owns banner upload, removal and
display-option drafts. `ProfileModal` displays the full banner regardless of its
card visibility/blur settings and uses the shared nickname and avatar components.

## Room banners

Room card banners reuse the profile picker and `ProfileCropDialog`, then
`core/room/room_banner_image.ts` crops to the card shape and encodes a still JPEG of
640 by 280, stepping quality down to fit 96 KiB. Animations keep their first frame.
Receivers check size, JPEG header dimensions and SHA-256 before the image reaches a decoder.

`core/room/room_banners.ts` stores one IndexedDB record per room on every platform, outside
the encrypted room records. It holds the shared image with its signed descriptor and an optional
personal override (an image or none). The override wins for display and room updates never
replace it; clearing it follows the room again. Records of deleted rooms are pruned once per run.

Only the host sets the shared banner: while creating the room, in the room settings, or from the
saved room editor, where it stays unpublished until the host enters. `RoomAuthority.signBanner`
signs room, epoch, revision, hash and size. Any admitted member can relay it because receivers
verify the signature against the host key of that epoch; a new host signs the inherited banner again.
`p2p/room_banner_sync.ts` uses `room_banner_v1`: peers offer the descriptor, only members missing
the image request it, and accepted changes are offered onward for members without a host edge.

## Browser GIF processing

The browser command adapter retains the original validated GIF bytes for selection
and crop previews. `platform/web_profile_gif.ts` bounds dimensions, frame count and
cumulative pixels before decompression, composites GIF patches with transparent,
restore-background and restore-previous disposal, then applies the canonical crop
to every displayed frame. Work is serialized and yields between frame batches.
`core/png_animation.ts` streams full RGBA frames into metadata-free PNG/APNG chunks
using the shared pako compressor, preserving frame delays and the desktop decoder's
loop-count convention. Output caps match the native avatar/banner dimensions and
8 MiB encoded limit, without upscaling. The saved hash, IndexedDB record and existing
PNG-based profile transfer contract remain unchanged. Other browser raster formats
continue through the existing static canvas normalization. Software-canvas tests
exercise selection, saving, reloading, crop geometry, disposal and independent
APNG decoding without requiring interactive browser automation or physical devices.

## Profile statistics and viewing

`core/profile/profile_stats.ts` stores versioned aggregate totals in the main WebView local
storage. RoomService starts/stops admitted room sessions (including solo sessions),
counts successfully published new messages, and counts acknowledged complete file
transfers once per request, excluding image previews and local copies of cached
images. Call time uses a monotonic
clock, checkpoints every 15 seconds and flushes on departure/beforeunload; an abrupt
process termination can lose the final checkpoint interval. Calls, longest call,
messages, sent/received files and byte totals accumulate on this device from the
feature's introduction; history replay and message edits do not increase totals.

`profile_stats_v1` shares only bounded aggregate counters on direct admitted edges
through the room action guard, with coalesced updates and admission announcements.
Remote totals are self-reported, remain in process memory, and disappear on room
exit. The persisted visibility preference keeps local counting active while
publishing a null snapshot instead of counters when disabled. Receivers discard
previous totals and omit the statistics section on that snapshot. Settings uses a
cancellable visibility draft, applied only on Save. Remote snapshots never
overwrite local storage or trigger announcement loops. The shared
`profile_actions.tsx` action opens `ProfileModal` through ModalManager with the
owner identity, including media slots, chat identity context menus, participant
lists and the local header. Unknown/older clients display an unavailable state.
Chat identities and participant-list identity buttons also open profiles directly.
The headerless ModalDialog variant preserves focus trapping, dismissal and its
shared closing lifecycle without a visible heading or footer.
