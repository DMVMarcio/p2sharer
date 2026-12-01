/**
 * Video encoder and decoder identities shown on stream overlays. The streamer's encoder comes
 * from its own WebRTC sender or native capture and is shared with viewers; each viewer's decoder
 * comes from its own WebRTC receiver.
 */
export interface CodecInfo {
  /** Codec name such as H.264, HEVC, AV1, VP8 or VP9. */
  codec: string;
  /** Implementation name, or null when WebView2 does not report it. */
  implementation: string | null;
  /** True for a GPU/hardware codec, false for software, null when unknown. */
  hardware: boolean | null;
}

export interface NativeEncoderIdentity {
  kind: 'nvenc' | 'mediafoundation';
  codec: string;
}

const CODEC_NAMES: Record<string, string> = {
  h264: 'H.264',
  h265: 'HEVC',
  hevc: 'HEVC',
  av1: 'AV1',
  vp8: 'VP8',
  vp9: 'VP9',
};

/** Accepts a MIME type (`video/H264`) or a bare codec name (`hevc`). */
export function codecName(value: string | undefined | null): string | null {
  if (!value) return null;
  const bare = value.toLowerCase().replace(/^video\//, '');
  return CODEC_NAMES[bare] ?? null;
}

const KNOWN_IMPLEMENTATIONS: Array<{ pattern: RegExp; name: string; hardware: boolean }> = [
  { pattern: /nvenc/i, name: 'NVIDIA NVENC', hardware: true },
  { pattern: /nvdec|cuvid/i, name: 'NVIDIA NVDEC', hardware: true },
  { pattern: /mediafoundation|\bmf\b/i, name: 'Media Foundation', hardware: true },
  { pattern: /d3d11|dxva/i, name: 'Direct3D 11', hardware: true },
  { pattern: /d3d12/i, name: 'Direct3D 12', hardware: true },
  { pattern: /vaapi/i, name: 'VA-API', hardware: true },
  { pattern: /videotoolbox/i, name: 'VideoToolbox', hardware: true },
  { pattern: /openh264/i, name: 'OpenH264', hardware: false },
  { pattern: /libvpx/i, name: 'libvpx', hardware: false },
  { pattern: /dav1d/i, name: 'dav1d', hardware: false },
  { pattern: /libaom/i, name: 'libaom', hardware: false },
  { pattern: /ffmpeg/i, name: 'FFmpeg', hardware: false },
];

/**
 * Turns a WebRTC `encoderImplementation`/`decoderImplementation` string into a readable name.
 * Chromium wraps platform codecs as `ExternalEncoder (…)`/`ExternalDecoder (…)`; a bare
 * `External…` names the platform (hardware) codec without saying which one.
 */
export function describeImplementation(
  raw: unknown,
  powerEfficient?: unknown,
): { name: string | null; hardware: boolean | null } {
  const text = typeof raw === 'string' ? raw.trim() : '';
  const efficient = typeof powerEfficient === 'boolean' ? powerEfficient : null;
  if (!text || /^unknown$/i.test(text)) return { name: null, hardware: efficient };
  const known = KNOWN_IMPLEMENTATIONS.find((entry) => entry.pattern.test(text));
  if (known) return { name: known.name, hardware: efficient ?? known.hardware };
  if (/^external(encoder|decoder)$/i.test(text)) return { name: 'WebView2', hardware: efficient ?? true };
  const inner = /\(([^)]+)\)/.exec(text)?.[1]?.split(',')[0]?.trim();
  return { name: (inner || text).slice(0, 48), hardware: efficient };
}

interface RtpReport {
  type?: string;
  kind?: string;
  codecId?: string;
  encoderImplementation?: unknown;
  decoderImplementation?: unknown;
  powerEfficientEncoder?: unknown;
  powerEfficientDecoder?: unknown;
  framesEncoded?: number;
  framesDecoded?: number;
}

/** Reads the active video encoder (`outbound-rtp`) or decoder (`inbound-rtp`) from a stats report. */
export function codecFromRtpStats(reports: RTCStatsReport, side: 'encoder' | 'decoder'): CodecInfo | null {
  let found: CodecInfo | null = null;
  reports.forEach((report: RtpReport) => {
    if (found || report.kind !== 'video') return;
    if (
      side === 'encoder'
        ? report.type !== 'outbound-rtp' || !(Number(report.framesEncoded) > 0)
        : report.type !== 'inbound-rtp' || !(Number(report.framesDecoded) > 0)
    )
      return;
    const codec = codecName((reports.get(report.codecId ?? '') as { mimeType?: string } | undefined)?.mimeType);
    if (!codec) return;
    const { name, hardware } =
      side === 'encoder'
        ? describeImplementation(report.encoderImplementation, report.powerEfficientEncoder)
        : describeImplementation(report.decoderImplementation, report.powerEfficientDecoder);
    found = { codec, implementation: name, hardware };
  });
  return found;
}

const WEBRTC_CONTENT_TYPES: Record<string, string> = {
  'H.264': 'video/H264',
  HEVC: 'video/H265',
  AV1: 'video/AV1',
  VP8: 'video/VP8',
  VP9: 'video/VP9',
};
const decodeCapability = new Map<string, Promise<boolean | null>>();

/**
 * Whether WebView2 decodes this WebRTC codec on the GPU, from MediaCapabilities. Chromium
 * hides `decoderImplementation` unless the page is capturing a camera or microphone, while
 * `powerEfficient` stays available and reports hardware decoding.
 */
export function webrtcDecodeIsHardware(codec: string): Promise<boolean | null> {
  let probe = decodeCapability.get(codec);
  if (!probe) {
    const contentType = WEBRTC_CONTENT_TYPES[codec];
    const capabilities = typeof navigator !== 'undefined' ? navigator.mediaCapabilities : undefined;
    probe =
      contentType && capabilities?.decodingInfo
        ? capabilities
            .decodingInfo({
              type: 'webrtc',
              video: { contentType, width: 1920, height: 1080, bitrate: 8_000_000, framerate: 60 },
            })
            .then((info) => (info.supported ? info.powerEfficient : null))
            .catch(() => null)
        : Promise.resolve(null);
    decodeCapability.set(codec, probe);
  }
  return probe;
}

/** Completes a decoder whose implementation Chromium withheld with the platform capability. */
export async function completeHiddenDecoder(info: CodecInfo | null): Promise<CodecInfo | null> {
  if (!info || info.implementation !== null) return info;
  const hardware = info.hardware ?? (await webrtcDecodeIsHardware(info.codec));
  return { codec: info.codec, implementation: 'WebView2', hardware };
}

export function codecFromNativeEncoder(identity: unknown): CodecInfo | null {
  if (!identity || typeof identity !== 'object') return null;
  const { kind, codec } = identity as Partial<NativeEncoderIdentity>;
  const name = codecName(codec);
  if (!name || (kind !== 'nvenc' && kind !== 'mediafoundation')) return null;
  return { codec: name, implementation: kind === 'nvenc' ? 'NVIDIA NVENC' : 'Media Foundation', hardware: true };
}

/** Validates a codec description received from another peer. */
export function validCodecInfo(value: unknown): value is CodecInfo {
  if (!value || typeof value !== 'object') return false;
  const info = value as Partial<CodecInfo>;
  return (
    typeof info.codec === 'string' &&
    Object.values(CODEC_NAMES).includes(info.codec) &&
    (info.implementation === null ||
      (typeof info.implementation === 'string' &&
        info.implementation.length <= 48 &&
        /^[\w .()+/-]*$/.test(info.implementation))) &&
    (info.hardware === null || typeof info.hardware === 'boolean')
  );
}

export function sameCodecInfo(a: CodecInfo | null | undefined, b: CodecInfo | null | undefined): boolean {
  return a?.codec === b?.codec && a?.implementation === b?.implementation && a?.hardware === b?.hardware;
}
