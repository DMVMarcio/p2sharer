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
// Set once a choice is saved under the corrected label: "Generic" used to be shown as the default.
const ENCODER_CONFIRMED_KEY = 'p2sharer_video_encoder_confirmed';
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
  const mislabeled = saved === 'generic' && localStorage.getItem(ENCODER_CONFIRMED_KEY) === null;
  const value = mislabeled ? 'auto' : normalizeEncoderPreference(saved, nvencAvailable);
  if (saved !== null && saved !== value) localStorage.setItem(STORAGE_KEY, value);
  return value;
}
export function saveEncoderPreference(value: EncoderPreference): void {
  localStorage.setItem(STORAGE_KEY, normalizeEncoderPreference(value));
  localStorage.setItem(ENCODER_CONFIRMED_KEY, 'true');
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
let cachedHardwareReceiveCodecs: VideoCodecId[] | null = null;
let hardwareReceiveProbe: Promise<VideoCodecId[]> | null = null;

/**
 * Returns the cached list of hardware-accelerated WebRTC receive codecs.
 * Starts conservatively at ['h264'] until probeLocalHardwareReceiveCodecs()
 * confirms powerEfficient hardware decoding for HEVC/AV1, preventing software
 * CPU decoders (like Chromium's dav1d) from being negotiated automatically.
 */
export function detectLocalWebRtcReceiveCodecs(): VideoCodecId[] {
  return cachedHardwareReceiveCodecs ? [...cachedHardwareReceiveCodecs] : ['h264'];
}

/**
 * Probes WebRTC + MediaCapabilities once to advertise HEVC/AV1 only when
 * hardware decoding (powerEfficient === true) is confirmed on this host.
 */
export function probeLocalHardwareReceiveCodecs(): Promise<VideoCodecId[]> {
  if (cachedHardwareReceiveCodecs) return Promise.resolve([...cachedHardwareReceiveCodecs]);
  if (hardwareReceiveProbe) return hardwareReceiveProbe.then((list) => [...list]);

  hardwareReceiveProbe = (async () => {
    const result: VideoCodecId[] = ['h264'];
    try {
      const caps = typeof RTCRtpReceiver !== 'undefined' ? RTCRtpReceiver.getCapabilities?.('video') : null;
      const mimes = new Set((caps?.codecs ?? []).map((c) => c.mimeType.toLowerCase()));
      const mc = typeof navigator !== 'undefined' ? navigator.mediaCapabilities : undefined;
      if (!mc?.decodingInfo) {
        cachedHardwareReceiveCodecs = result;
        return result;
      }
      const candidates: Array<{ id: VideoCodecId; mime: string; contentType: string }> = [
        { id: 'hevc', mime: 'video/h265', contentType: 'video/H265' },
        { id: 'av1', mime: 'video/av1', contentType: 'video/AV1' },
      ];
      for (const candidate of candidates) {
        if (!mimes.has(candidate.mime)) continue;
        try {
          const info = await mc.decodingInfo({
            type: 'webrtc',
            video: {
              contentType: candidate.contentType,
              width: 1920,
              height: 1080,
              bitrate: 8_000_000,
              framerate: 60,
            },
          });
          if (info.supported && info.powerEfficient) {
            result.push(candidate.id);
          }
        } catch {
          // Skip codec if MediaCapabilities rejects its probe.
        }
      }
    } catch {
      // H.264 remains the universal baseline.
    }
    cachedHardwareReceiveCodecs = result;
    return result;
  })();

  return hardwareReceiveProbe.then((list) => [...list]);
}

/** Test-only helper to clear cached hardware receive codec probe state. */
export function resetHardwareReceiveCodecProbeForTests(): void {
  cachedHardwareReceiveCodecs = null;
  hardwareReceiveProbe = null;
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
