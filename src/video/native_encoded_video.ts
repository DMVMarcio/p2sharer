import { invoke } from '@tauri-apps/api/core';

export type NativeVideoCodec = 'h264' | 'hevc' | 'av1';

export interface NativeEncodedPacket {
  codec: NativeVideoCodec;
  key: boolean;
  width: number;
  height: number;
  sequence: number;
  timestamp: number;
  data: Uint8Array;
}
export function isNativeEncodedPacket(buffer: ArrayBuffer): boolean {
  return buffer.byteLength >= 4 && new DataView(buffer).getUint32(0, true) === 0x564e3250;
}
export function parseNativeEncodedPacket(buffer: ArrayBuffer): NativeEncodedPacket {
  if (!isNativeEncodedPacket(buffer) || buffer.byteLength <= 28 || buffer.byteLength > 16 * 1024 * 1024 + 28) {
    throw new Error('Invalid native encoded video packet');
  }
  const view = new DataView(buffer);
  const codecByte = view.getUint8(6);
  if (view.getUint8(4) !== 1 || view.getUint8(5) > 1 || codecByte > 2 || view.getUint8(7) !== 0) {
    throw new Error('Unsupported native encoded video packet');
  }
  const codec: NativeVideoCodec = codecByte === 1 ? 'hevc' : codecByte === 2 ? 'av1' : 'h264';
  const width = view.getUint32(8, true),
    height = view.getUint32(12, true);
  const timestamp = Number(view.getBigUint64(20, true));
  if (!width || !height || width > 8192 || height > 8192 || !Number.isSafeInteger(timestamp)) {
    throw new Error('Invalid native encoded video dimensions or timestamp');
  }
  return {
    codec,
    key: Boolean(view.getUint8(5)),
    width,
    height,
    sequence: view.getUint32(16, true),
    timestamp,
    data: new Uint8Array(buffer, 28),
  };
}

/** Reads Annex B SPS profile/constraint/level bytes into an RFC 6381 `avc1.PPCCLL` string. */
export function detectAvcCodecString(data: Uint8Array): string | null {
  for (let i = 0; i + 7 < data.length; i++) {
    if (data[i] !== 0 || data[i + 1] !== 0) continue;
    let headerIndex = -1;
    if (data[i + 2] === 1) headerIndex = i + 3;
    else if (data[i + 2] === 0 && data[i + 3] === 1) headerIndex = i + 4;
    if (headerIndex < 0 || headerIndex + 3 >= data.length) continue;
    if ((data[headerIndex] & 0x1f) === 7) {
      const hex = (v: number) => v.toString(16).padStart(2, '0');
      return `avc1.${hex(data[headerIndex + 1])}${hex(data[headerIndex + 2])}${hex(data[headerIndex + 3])}`;
    }
  }
  return null;
}

/** Sequential low-delay Annex B decoding, with keyframe recovery after bounded-queue drops. */
export class NativeEncodedDecoder {
  private decoder: VideoDecoder | null = null;
  private pending = new Map<
    number,
    {
      resolve: (frame: VideoFrame | null) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private queued: Array<{
    buffer: ArrayBuffer;
    sequence: number;
    resolve: (frame: VideoFrame | null) => void;
    reject: (error: Error) => void;
  }> = [];
  private sequence: number | null = null;
  private geometry = '';
  private configuredCodec: string | null = null;
  private waitingForKey = true;
  private closed = false;
  private requestingKey = false;
  private hasFirstOutput = false;
  private lastKeyRequest = -Infinity;
  private consecutiveTimeouts = 0;
  private sessionId: string;
  private feedbackToken: string;
  private acceleration: HardwareAcceleration | undefined;
  constructor(sessionId: string, feedbackToken: string, acceleration?: HardwareAcceleration) {
    this.sessionId = sessionId;
    this.feedbackToken = feedbackToken;
    this.acceleration = acceleration;
  }

  public diagnosticSnapshot(): Record<string, number | boolean> {
    return {
      pending: this.pending.size,
      queued: this.queued.length,
      waiting_for_key: this.waitingForKey,
      decode_queue_size: this.decoder?.decodeQueueSize ?? 0,
      has_first_output: this.hasFirstOutput,
    };
  }

  private requestKey(): void {
    const now = performance.now();
    if (this.requestingKey || this.closed || now - this.lastKeyRequest < 250) return;
    this.lastKeyRequest = now;
    this.requestingKey = true;
    void invoke('control_capture_encoder', {
      sessionId: this.sessionId,
      feedbackToken: this.feedbackToken,
      disable: false,
    })
      .catch(() => {})
      .finally(() => {
        this.requestingKey = false;
      });
  }

  private rejectPending(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    for (const queued of this.queued) queued.reject(error);
    this.queued = [];
  }

  private discardPending(): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.resolve(null);
    }
    this.pending.clear();
  }

  public async decode(buffer: ArrayBuffer): Promise<VideoFrame | null> {
    if (this.closed) return null;
    const packet = parseNativeEncodedPacket(buffer);
    if (packet.sequence === (this.queued.length ? this.queued[this.queued.length - 1].sequence : this.sequence))
      return null;
    // WebView UI stalls deliver intact WS pictures in a burst. Keep at most eight
    // compressed inputs behind the eight submitted pictures instead of destroying
    // valid prediction state. Presentation can discard decoded pictures safely.
    if (this.pending.size >= 8 || this.queued.length) {
      if (this.queued.length >= 8) {
        if (!this.hasFirstOutput) {
          this.rejectPending(new Error('Native H264 decoder stalled before first output'));
          return null;
        }
        this.discardPending();
        for (const queued of this.queued) queued.resolve(null);
        this.queued = [];
        this.waitingForKey = true;
        this.requestKey();
        return null;
      }
      return new Promise((resolve, reject) => this.queued.push({ buffer, sequence: packet.sequence, resolve, reject }));
    }
    return this.decodePacket(buffer);
  }

  private drainQueued(): void {
    while (!this.closed && this.pending.size < 8 && this.queued.length) {
      const queued = this.queued.shift()!;
      void this.decodePacket(queued.buffer).then(queued.resolve, queued.reject);
    }
  }

  private async decodePacket(buffer: ArrayBuffer): Promise<VideoFrame | null> {
    if (this.closed) return null;
    const packet = parseNativeEncodedPacket(buffer);
    // A cached JPEG-style refresh is repetition, not another dependent H264 frame.
    if (packet.sequence === this.sequence) return null;
    if (this.sequence !== null && packet.sequence !== (this.sequence + 1) >>> 0) this.waitingForKey = true;
    this.sequence = packet.sequence;
    const geometry = `${packet.width}x${packet.height}`;
    if (geometry !== this.geometry) {
      this.geometry = geometry;
      this.waitingForKey = true;
    }
    if (this.waitingForKey && !packet.key) {
      this.requestKey();
      return null;
    }
    if (this.pending.size >= 8) {
      if (!this.hasFirstOutput) {
        this.rejectPending(new Error('Native H264 decoder stalled before first output'));
        return null;
      }
      this.discardPending();
      this.waitingForKey = true;
      this.requestKey();
      return null;
    }
    const codecString =
      packet.codec === 'hevc'
        ? 'hvc1.1.6.L153.B0'
        : packet.codec === 'av1'
          ? 'av01.0.13M.08'
          : (detectAvcCodecString(packet.data) ?? this.configuredCodec ?? 'avc1.640033');
    if (!this.decoder || (packet.key && (this.waitingForKey || this.configuredCodec !== codecString))) {
      if (typeof VideoDecoder === 'undefined') throw new Error('WebCodecs decoder unavailable');
      this.discardPending();
      if (this.decoder && this.decoder.state !== 'closed') this.decoder.close();
      this.decoder = new VideoDecoder({
        output: (frame) => {
          this.hasFirstOutput = true;
          this.consecutiveTimeouts = 0;
          let pending = this.pending.get(frame.timestamp);
          if (!pending && this.pending.size > 0) {
            const oldestKey = this.pending.keys().next().value;
            if (oldestKey !== undefined) {
              pending = this.pending.get(oldestKey);
              this.pending.delete(oldestKey);
            }
          } else {
            this.pending.delete(frame.timestamp);
          }
          if (!pending || this.closed) {
            frame.close();
            return;
          }
          clearTimeout(pending.timer);
          pending.resolve(frame);
          this.drainQueued();
        },
        error: (error) => this.rejectPending(error),
      });
      // H.264 local bridge prefers software decoding to avoid 83 ms WebView2 HW stalls;
      // HEVC and AV1 use hardware decoding (with browser fallback if unavailable).
      this.configuredCodec = codecString;
      this.decoder.configure({
        codec: codecString,
        optimizeForLatency: true,
        hardwareAcceleration: this.acceleration ?? (packet.codec === 'h264' ? 'prefer-software' : 'prefer-hardware'),
      });
    }
    this.waitingForKey = false;
    return new Promise<VideoFrame | null>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.closed) return;
        if (this.hasFirstOutput && this.consecutiveTimeouts < 2) {
          this.consecutiveTimeouts++;
          this.discardPending();
          for (const queued of this.queued) queued.resolve(null);
          this.queued = [];
          this.waitingForKey = true;
          if (this.decoder && this.decoder.state !== 'closed') this.decoder.close();
          this.decoder = null;
          this.requestKey();
          return;
        }
        this.rejectPending(new Error('Native H264 decoding timed out'));
      }, 3000);
      this.pending.set(packet.timestamp, { resolve, reject, timer });
      try {
        this.decoder!.decode(
          new EncodedVideoChunk({ type: packet.key ? 'key' : 'delta', timestamp: packet.timestamp, data: packet.data }),
        );
      } catch (error) {
        this.rejectPending(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  /** Releases the underlying WebCodecs decoder while idle without closing the instance permanently. */
  public releaseResources(): void {
    if (this.closed) return;
    this.discardPending();
    for (const queued of this.queued) queued.resolve(null);
    this.queued = [];
    this.waitingForKey = true;
    if (this.decoder && this.decoder.state !== 'closed') this.decoder.close();
    this.decoder = null;
  }

  public close(): void {
    this.closed = true;
    this.rejectPending(new Error('Native encoded decoder stopped'));
    if (this.decoder && this.decoder.state !== 'closed') this.decoder.close();
    this.decoder = null;
  }
}
