export type EncoderPreference = 'auto' | 'generic' | 'nvenc';
export type VideoCodecId = 'h264' | 'hevc' | 'av1';
export type VideoCodecPreference = 'auto' | VideoCodecId;
export interface NativeEncoderSupport {
  driver_api_available: boolean;
  experimental_enabled: boolean;
  reason: string | null;
  window_dxgi_fallback_eligible?: boolean;
  supported_codecs?: VideoCodecId[];
}
const STORAGE_KEY = 'p2sharer_video_encoder';
const WINDOW_DXGI_FALLBACK_KEY = 'p2sharer_window_dxgi_fallback';
const VIDEO_CODEC_KEY = 'p2sharer_video_codec';
export function normalizeEncoderPreference(value: string | null, nvencAvailable?: boolean): EncoderPreference {
  if (value === 'generic') return 'generic';
  if (value === 'nvenc' && nvencAvailable !== false) return 'nvenc';
  return 'auto';
}
export function getEncoderPreference(nvencAvailable?: boolean): EncoderPreference {
  if (typeof localStorage === 'undefined') return 'auto';
  const saved = localStorage.getItem(STORAGE_KEY);
  const value = normalizeEncoderPreference(saved, nvencAvailable);
  if (saved !== null && saved !== value) localStorage.setItem(STORAGE_KEY, value);
  return value;
}
export function saveEncoderPreference(value: EncoderPreference): void {
  localStorage.setItem(STORAGE_KEY, normalizeEncoderPreference(value));
}
export function getWindowDxgiFallbackPreference(): boolean {
  if (typeof localStorage === 'undefined') return true;
  return localStorage.getItem(WINDOW_DXGI_FALLBACK_KEY) !== 'false';
}
export function saveWindowDxgiFallbackPreference(enabled: boolean): void {
  if (typeof localStorage === 'undefined') return;
  localStorage.setItem(WINDOW_DXGI_FALLBACK_KEY, enabled ? 'true' : 'false');
}
export function normalizeVideoCodecPreference(
  value: string | null,
  supportedCodecs?: readonly string[],
): VideoCodecPreference {
  if (value === 'h264') return 'h264';
  if (value === 'hevc' && (!supportedCodecs || supportedCodecs.includes('hevc'))) return 'hevc';
  if (value === 'av1' && (!supportedCodecs || supportedCodecs.includes('av1'))) return 'av1';
  return 'auto';
}
export function getVideoCodecPreference(supportedCodecs?: readonly string[]): VideoCodecPreference {
  if (typeof localStorage === 'undefined') return 'auto';
  const saved = localStorage.getItem(VIDEO_CODEC_KEY);
  const value = normalizeVideoCodecPreference(saved, supportedCodecs);
  if (saved !== null && saved !== value) localStorage.setItem(VIDEO_CODEC_KEY, value);
  return value;
}
export function saveVideoCodecPreference(value: VideoCodecPreference): void {
  if (typeof localStorage === 'undefined') return;
  localStorage.setItem(VIDEO_CODEC_KEY, normalizeVideoCodecPreference(value));
}
/** Detects which native video codecs this browser/WebView2 can receive over WebRTC. */
export function detectLocalWebRtcReceiveCodecs(): VideoCodecId[] {
  const result: VideoCodecId[] = ['h264'];
  try {
    const caps = typeof RTCRtpReceiver !== 'undefined' ? RTCRtpReceiver.getCapabilities?.('video') : null;
    if (!caps?.codecs) return result;
    const mimes = new Set(caps.codecs.map((c) => c.mimeType.toLowerCase()));
    if (mimes.has('video/h265')) result.push('hevc');
    if (mimes.has('video/av1')) result.push('av1');
  } catch {
    // Ignore capability probe failures; H.264 remains universal.
  }
  return result;
}
/**
 * Picks the concrete capture codec for a session.
 * Explicit user selections are honored when supported locally; 'auto' picks the
 * highest codec (AV1 > HEVC > H.264) supported by the local encoder and every peer.
 */
export function resolveEffectiveVideoCodec(
  preference: VideoCodecPreference,
  localEncodeCodecs: readonly string[],
  peerReceiveCodecLists?: readonly (readonly string[] | undefined)[],
): VideoCodecId {
  if (preference === 'h264') return 'h264';
  if (preference === 'hevc') return localEncodeCodecs.includes('hevc') ? 'hevc' : 'h264';
  if (preference === 'av1') return localEncodeCodecs.includes('av1') ? 'av1' : 'h264';
  if (!peerReceiveCodecLists || peerReceiveCodecLists.length === 0) return 'h264';
  for (const candidate of ['av1', 'hevc'] as const) {
    if (!localEncodeCodecs.includes(candidate)) continue;
    if (peerReceiveCodecLists.every((list) => Array.isArray(list) && list.includes(candidate))) {
      return candidate;
    }
  }
  return 'h264';
}
