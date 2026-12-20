import {
  diagnosticOpaqueId,
  isMediaDiagnosticsActive,
  registerDiagnosticBridge,
} from '../core/media/media_diagnostics.ts';
import { localizeError, t } from '../i18n/index.ts';
import {
  getEncoderPreference,
  getVideoCodecPreference,
  getWindowDxgiFallbackPreference,
  resolveEffectiveVideoCodec,
  type NativeEncoderSupport,
} from '../core/media/encoder_preferences.ts';
import { invoke } from '@tauri-apps/api/core';
import type { ScreenSourcesResponse, VideoCaptureBridge, VideoSourceOptions } from '../core/types.ts';
import { BridgeLoadMeter } from './bridge_load_meter.ts';
import { VideoFrameClock } from './frame_timing.ts';
import { isNativeEncodedPacket, NativeEncodedDecoder } from './native_encoded_video.ts';
import { registerNativeSenderSource } from './native_sender_source.ts';
import { logDiagnostic } from '../core/logger.ts';
import { NativeJpegDecoder, type DecodedJpegFrame } from './native_jpeg_decoder.ts';

export class NativeVideoBridge implements VideoCaptureBridge {
  public readonly sessionId: string;
  constructor(sessionId = 'default') {
    this.sessionId = sessionId;
  }
  private activeStream: MediaStream | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private ws: WebSocket | null = null;
  private isCapturing: boolean = false;
  private isDirectGpu: boolean = false;
  private latestJpegFrame: DecodedJpegFrame | null = null;
  private jpegDecoder: NativeJpegDecoder | null = null;
  private encodedDecoder: NativeEncodedDecoder | null = null;
  private latestEncodedFrame: VideoFrame | null = null;
  private animationFrameId: number | null = null;
  private currentFps: number = 60;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private trackGenerator: any = null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private trackWriter: any = null;
  private frameClock = new VideoFrameClock();
  private effectiveFps = 60;
  private loadMeter: BridgeLoadMeter | null = null;
  private processingCost = 0;
  private disposeDiagnostics: (() => void) | null = null;
  private diagnosticPackets = 0;
  private diagnosticLastPacket = 0;
  private diagnosticPressure = 0;
  private pendingBuffer: ArrayBuffer | null = null;
  private isDecoding: boolean = false;
  private captureGeneration = 0;
  private encoderFeedbackToken: string | null = null;
  private fallbackHandler: ((reason: string, stream?: MediaStream) => void) | null = null;
  private captureFailure: string | undefined;
  private consumers = new Set<string>();
  private managedConsumers = false;
  private lastReportedConsumersActive: boolean | null = null;
  private hasFirstFrame = false;
  private previewEncoderFailed = false;
  private noticeHandler: ((notice: CaptureNotice) => void) | null = null;
  private lastNotice: CaptureNotice | null = null;
  /** Non-terminal capture notices; the latest one replays to a handler attached later. */
  public set onCaptureNotice(handler: ((notice: CaptureNotice) => void) | null) {
    this.noticeHandler = handler;
    const notice = this.lastNotice;
    if (handler && notice) queueMicrotask(() => this.noticeHandler === handler && handler(notice));
  }
  public get onFallbackNeeded() {
    return this.fallbackHandler;
  }
  public set onFallbackNeeded(handler: ((reason: string, stream?: MediaStream) => void) | null) {
    this.fallbackHandler = handler;
    const reason = this.captureFailure;
    const generation = this.captureGeneration;
    if (handler && reason)
      queueMicrotask(() => {
        if (generation === this.captureGeneration && this.fallbackHandler === handler) handler(reason);
      });
  }

  private syncNativeConsumerActivity(): void {
    if (!this.isCapturingNative() || !this.hasFirstFrame || !this.encoderFeedbackToken || !this.managedConsumers) {
      return;
    }
    const active = this.consumers.size > 0;
    if (active === this.lastReportedConsumersActive) return;
    this.lastReportedConsumersActive = active;
    void invoke('control_capture_encoder', {
      sessionId: this.sessionId,
      feedbackToken: this.encoderFeedbackToken,
      disable: false,
      consumersActive: active,
    }).catch(() => {});
  }

  private isRequiredBrowserWebRtcConsumerId(consumerId: string): boolean {
    return (
      consumerId === 'webrtc-peer' || (consumerId.startsWith('webrtc-') && !consumerId.startsWith('webrtc-probing-'))
    );
  }

  private hasRequiredBrowserWebRtcConsumer(): boolean {
    for (const id of this.consumers) {
      if (this.isRequiredBrowserWebRtcConsumerId(id)) return true;
    }
    return false;
  }

  public setConsumerActive(consumerId: string, active: boolean): void {
    this.managedConsumers = true;
    if (active) {
      const wasEmpty = this.consumers.size === 0;
      this.consumers.add(consumerId);
      if (
        this.isRequiredBrowserWebRtcConsumerId(consumerId) &&
        this.previewEncoderFailed &&
        this.isCapturingNative() &&
        this.encoderFeedbackToken
      ) {
        void invoke('control_capture_encoder', {
          sessionId: this.sessionId,
          feedbackToken: this.encoderFeedbackToken,
          disable: true,
        }).catch(() => {});
      } else if (wasEmpty && this.isCapturingNative() && this.encoderFeedbackToken && !this.previewEncoderFailed) {
        this.lastReportedConsumersActive = true;
        void invoke('control_capture_encoder', {
          sessionId: this.sessionId,
          feedbackToken: this.encoderFeedbackToken,
          disable: false,
          consumersActive: true,
        }).catch(() => {});
        return;
      }
      this.syncNativeConsumerActivity();
    } else {
      this.consumers.delete(consumerId);
      if (this.consumers.size === 0) {
        this.latestEncodedFrame?.close();
        this.latestEncodedFrame = null;
        if (this.latestJpegFrame) {
          try {
            this.latestJpegFrame.close();
          } catch {}
          this.latestJpegFrame = null;
        }
        this.pendingBuffer = null;
        this.encodedDecoder?.releaseResources();
        this.jpegDecoder?.releaseResources();
      }
      this.syncNativeConsumerActivity();
    }
  }

  public hasActiveConsumers(): boolean {
    if (!this.managedConsumers) return true;
    return this.consumers.size > 0;
  }

  /** Requests an immediate keyframe and canvas frame flush after live track handoff. */
  public requestKeyframe(): void {
    if (this.isCapturingNative() && this.encoderFeedbackToken && !this.previewEncoderFailed) {
      void invoke('control_capture_encoder', {
        sessionId: this.sessionId,
        feedbackToken: this.encoderFeedbackToken,
        disable: false,
      }).catch(() => {});
    }
    const track = this.activeStream?.getVideoTracks()[0];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    if (track && typeof (track as any).requestFrame === 'function') {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      try {
        (track as any).requestFrame();
      } catch {}
    }
  }

  public isCapturingDirectGpu(): boolean {
    return this.isCapturing && this.isDirectGpu;
  }

  public isCapturingNative(): boolean {
    return this.isCapturing && !this.isDirectGpu;
  }

  /**
   * Captures screen directly via Chromium/WebView2 GPU pipeline (Zero CPU copy / HW NVENC/QSV/VCN)
   */
  public async startDisplayMediaCapture(
    frameRate: number = 60,
    resolution?: { width: number; height: number },
    cursor: boolean = true,
    preferSurface?: 'monitor' | 'window',
  ): Promise<MediaStream> {
    await this.stopCapture();
    this.captureFailure = undefined;
    this.isCapturing = true;
    this.isDirectGpu = true;
    this.currentFps = frameRate;

    try {
      const videoConstraints: MediaTrackConstraints = {
        frameRate: { ideal: frameRate, max: 120 },
      };

      if (resolution && resolution.width > 0 && resolution.height > 0) {
        videoConstraints.width = { ideal: resolution.width, max: resolution.width };
        videoConstraints.height = { ideal: resolution.height, max: resolution.height };
      }

      if (preferSurface) {
        // Hint to Chromium whether we prefer monitor or window picker tab
        (videoConstraints as Record<string, unknown>).displaySurface = preferSurface;
      }

      if (!cursor) {
        (videoConstraints as Record<string, unknown>).cursor = 'never';
      }

      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: videoConstraints,
        audio: false,
      });

      const videoTrack = stream.getVideoTracks()[0];
      if (videoTrack) {
        if ('contentHint' in videoTrack) {
          videoTrack.contentHint = 'detail';
        }
        videoTrack.onended = () => {
          this.stopCapture();
        };
      }

      this.activeStream = stream;
      return stream;
    } catch (err) {
      this.isCapturing = false;
      this.isDirectGpu = false;
      this.hasFirstFrame = false;
      this.previewEncoderFailed = false;
      this.managedConsumers = false;
      this.consumers.clear();
      throw err;
    }
  }

  public async startCapture(
    optionsOrSourceId: VideoSourceOptions | string,
    fps: number = 60,
    resolution: { width: number; height: number } = { width: 1920, height: 1080 },
    captureMouse: boolean = true,
    quality: number = 90,
    peerReceiveCodecs?: readonly (readonly string[] | undefined)[],
  ): Promise<MediaStream> {
    if (typeof optionsOrSourceId === 'object' && optionsOrSourceId !== null) {
      const opts = optionsOrSourceId as VideoSourceOptions;
      if (opts.mode === 'gpu_direct') {
        return this.startDisplayMediaCapture(
          opts.frameRate || fps,
          opts.resolution || resolution,
          opts.cursor !== false,
          opts.preferSurface || 'monitor',
        );
      }
      const sId = !opts.sourceId ? 'screen:0' : opts.sourceId;
      return this.startNativeCapture(
        sId,
        opts.frameRate || fps,
        opts.resolution || resolution,
        opts.cursor !== false,
        opts.quality || quality,
        peerReceiveCodecs,
      );
    }

    const rawId = (optionsOrSourceId as string) || 'screen:0';
    const sId = rawId === 'gpu_direct' || rawId === 'direct_gpu' || rawId === 'screen:direct_gpu' ? 'screen:0' : rawId;

    // Official native in-app capture with hardware WGC
    return this.startNativeCapture(sId, fps, resolution, captureMouse, quality, peerReceiveCodecs);
  }

  private async startNativeCapture(
    sourceId: string,
    fps: number,
    resolution: { width: number; height: number },
    captureMouse: boolean,
    quality: number,
    peerReceiveCodecs?: readonly (readonly string[] | undefined)[],
  ): Promise<MediaStream> {
    await this.stopCapture();
    this.captureFailure = undefined;
    this.currentFps = fps;
    this.frameClock.reset();
    this.effectiveFps = Math.min(120, Math.max(15, fps));
    const captureStarted = performance.now();
    let wireEncoder: string | undefined;
    const generation = this.captureGeneration;
    const feedbackToken = crypto.randomUUID();
    this.encoderFeedbackToken = feedbackToken;
    let encodedDecoder = new NativeEncodedDecoder(this.sessionId, feedbackToken);
    this.encodedDecoder = encodedDecoder;
    this.diagnosticPackets = 0;
    this.diagnosticLastPacket = 0;
    this.diagnosticPressure = 0;
    this.disposeDiagnostics = registerDiagnosticBridge(() => ({
      session: diagnosticOpaqueId(this.sessionId),
      packets: this.diagnosticPackets,
      last_packet_age_ms: this.diagnosticLastPacket ? performance.now() - this.diagnosticLastPacket : null,
      pending: Boolean(this.pendingBuffer),
      effective_fps: this.effectiveFps,
      pressure_percent: this.diagnosticPressure,
      ...this.encodedDecoder?.diagnosticSnapshot(),
    }));
    const loadMeter = new BridgeLoadMeter(fps, performance.now());
    this.loadMeter = loadMeter;
    this.processingCost = 0;
    const jpegDecoder = new NativeJpegDecoder((error) =>
      logDiagnostic('WARN', 'capture.decoder', 'Direct JPEG video decoding unavailable; retaining bitmap decoding', {
        sessionId: this.sessionId,
        error,
      }),
    );
    this.jpegDecoder = jpegDecoder;
    let jpegDecoderLogged = false;
    let feedbackPending = false;
    let nativeEncodingFailed = false;
    let receivedNativeEncoding = false;
    let decoderRecoveries = 0;
    this.previewEncoderFailed = false;
    let terminalReason: string | undefined;
    let onFirstFrame: (() => void) | null = null;
    const requestPreviewKeyframe = () =>
      void invoke('control_capture_encoder', { sessionId: this.sessionId, feedbackToken, disable: false }).catch(
        () => {},
      );
    // A decoder that stalls or fails keeps no usable state. Replace it, leaving the codec
    // implementation to the browser, before giving up on the local preview.
    const recoverPreviewDecoder = (error?: unknown): boolean => {
      if (decoderRecoveries >= 2 || nativeEncodingFailed || this.hasRequiredBrowserWebRtcConsumer()) return false;
      decoderRecoveries++;
      logDiagnostic('WARN', 'capture.decoder', 'Restarting the local preview decoder', {
        sessionId: this.sessionId,
        sourceId,
        recovery: decoderRecoveries,
        error,
        elapsedMs: Math.round(performance.now() - captureStarted),
      });
      const failed = encodedDecoder;
      encodedDecoder = new NativeEncodedDecoder(this.sessionId, feedbackToken, 'no-preference');
      this.encodedDecoder = encodedDecoder;
      failed.close();
      requestPreviewKeyframe();
      return true;
    };

    // 1. Initialize WebCodecs MediaStreamTrackGenerator if available for zero-copy GPU video pipeline
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const GeneratorClass = (globalThis as any).MediaStreamTrackGenerator;
    if (typeof GeneratorClass === 'function') {
      try {
        this.trackGenerator = new GeneratorClass({ kind: 'video' });
        this.trackWriter = this.trackGenerator.writable.getWriter();
        if ('contentHint' in this.trackGenerator) {
          this.trackGenerator.contentHint = 'detail';
        }
      } catch (err) {
        console.warn('[NativeVideoBridge] MediaStreamTrackGenerator failed, using canvas fallback:', err);
        this.trackGenerator = null;
        this.trackWriter = null;
      }
    }

    // Fallback: Create high performance canvas attached to DOM to prevent Chromium power throttle
    if (!this.trackGenerator) {
      this.canvas = document.createElement('canvas');
      this.canvas.width = resolution.width;
      this.canvas.height = resolution.height;
      this.canvas.style.position = 'fixed';
      this.canvas.style.top = '-99999px';
      this.canvas.style.left = '-99999px';
      this.canvas.style.width = '1px';
      this.canvas.style.height = '1px';
      this.canvas.style.opacity = '0';
      this.canvas.style.pointerEvents = 'none';
      this.canvas.setAttribute('aria-hidden', 'true');
      if (typeof document !== 'undefined' && document.body) {
        document.body.appendChild(this.canvas);
      }

      this.ctx = this.canvas.getContext('2d', { alpha: false, desynchronized: true });
      if (this.ctx) {
        this.ctx.imageSmoothingEnabled = false;
        this.ctx.fillStyle = '#000000';
        this.ctx.fillRect(0, 0, resolution.width, resolution.height);
      }
    }

    this.isCapturing = true;
    this.isDirectGpu = false;
    this.hasFirstFrame = false;
    this.previewEncoderFailed = false;
    this.managedConsumers = false;
    this.lastReportedConsumersActive = null;
    this.consumers.clear();

    // 2. Start native Rust capture thread
    let encoderPreference = getEncoderPreference();
    try {
      const requestedEncoder = encoderPreference;
      logDiagnostic('INFO', 'capture.bridge', 'Native capture requested', {
        sessionId: this.sessionId,
        sourceId,
        resolution,
        fps,
        captureMouse,
        quality,
        encoderPreference,
        output: this.trackGenerator ? 'MediaStreamTrackGenerator' : 'canvas',
      });
      if (encoderPreference === 'nvenc') {
        const support = await invoke<NativeEncoderSupport>('get_native_encoder_support').catch((error) => {
          logDiagnostic('WARN', 'capture.encoder', 'Native encoder capability probe failed', {
            sessionId: this.sessionId,
            error,
          });
          return null;
        });
        encoderPreference = getEncoderPreference(support?.driver_api_available ?? false);
        logDiagnostic(
          support?.driver_api_available ? 'INFO' : 'WARN',
          'capture.encoder',
          'NVENC preference validated',
          {
            sessionId: this.sessionId,
            requestedEncoder,
            effectivePreference: encoderPreference,
            available: support?.driver_api_available ?? false,
            reason: support?.reason ?? 'capability probe unavailable',
            elapsedMs: Math.round(performance.now() - captureStarted),
          },
        );
      }
      const requestedCodecPref = getVideoCodecPreference();
      let effectiveVideoCodec = 'h264';
      // Automatic selection needs the peers' codecs; without them it is always H264.
      if (requestedCodecPref !== 'h264' && (requestedCodecPref !== 'auto' || peerReceiveCodecs?.length)) {
        const support = await invoke<NativeEncoderSupport>('get_native_encoder_support').catch(() => null);
        const localEncodeCodecs = support?.supported_codecs ?? ['h264'];
        effectiveVideoCodec = resolveEffectiveVideoCodec(requestedCodecPref, localEncodeCodecs, peerReceiveCodecs);
      }
      await invoke('start_capture_session', {
        sessionId: this.sessionId,
        sourceId,
        targetFps: fps,
        targetWidth: resolution.width,
        targetHeight: resolution.height,
        captureMouse,
        quality,
        feedbackToken,
        encoderPreference,
        windowDxgiFallback: getWindowDxgiFallbackPreference(),
        videoCodec: effectiveVideoCodec,
      });
      logDiagnostic('INFO', 'capture.bridge', 'Native capture command completed; awaiting video', {
        sessionId: this.sessionId,
        elapsedMs: Math.round(performance.now() - captureStarted),
        encoderPreference,
      });
    } catch (err) {
      this.isCapturing = false;
      this.isDirectGpu = false;
      this.hasFirstFrame = false;
      this.previewEncoderFailed = false;
      this.managedConsumers = false;
      this.consumers.clear();
      const reason = err instanceof Error ? err.message : String(err);
      console.error('[NativeVideoBridge] Native capture failed to start:', {
        sessionId: this.sessionId,
        sourceId,
        elapsedMs: Math.round(performance.now() - captureStarted),
        error: err,
        reason,
      });
      throw new Error(t('message.879ac52b7cbf', { v0: localizeError(reason) }));
    }

    // 3. Connect to local binary WebSocket stream
    const port = (await invoke<number>('get_video_ws_port').catch(() => 49153)) || 49153;
    let accessToken: string;
    try {
      accessToken = await invoke<string>('get_video_ws_token');
    } catch {
      await this.stopCapture();
      throw new Error(t('message.c5919d3eedd0'));
    }
    this.pendingBuffer = null;
    this.isDecoding = false;

    const pumpNextFrame = async () => {
      if (generation !== this.captureGeneration || this.isDecoding || !this.pendingBuffer || !this.isCapturing) return;
      this.isDecoding = true;
      const buffer = this.pendingBuffer;
      this.pendingBuffer = null;
      const processingStarted = performance.now();

      try {
        let bitmap: DecodedJpegFrame | null = this.latestEncodedFrame || this.latestJpegFrame;

        // Decode independent JPEGs directly to VideoFrame when WebCodecs supports it.
        if (buffer.byteLength > 4) {
          this.latestEncodedFrame?.close();
          this.latestEncodedFrame = null;
          const newBitmap = await jpegDecoder.decode(buffer);

          if (!this.isCapturing || generation !== this.captureGeneration) {
            newBitmap.close();
            return;
          }

          if (this.latestJpegFrame) {
            this.latestJpegFrame.close();
          }
          this.latestJpegFrame = newBitmap;
          bitmap = newBitmap;
          if (!jpegDecoderLogged) {
            jpegDecoderLogged = true;
            logDiagnostic('INFO', 'capture.decoder', 'Observed JPEG preview decoder', {
              sessionId: this.sessionId,
              decoder: 'displayWidth' in newBitmap ? 'ImageDecoder/VideoFrame' : 'createImageBitmap',
              format: 'format' in newBitmap ? newBitmap.format : 'RGB bitmap',
            });
          }
        }

        if (!bitmap || !this.isCapturing) {
          this.isDecoding = false;

          return;
        }

        // Direct WebCodecs GPU pathway
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const VideoFrameClass = (globalThis as any).VideoFrame;
        if (this.trackWriter && typeof VideoFrameClass === 'function') {
          try {
            // Keep only the newest pending JPEG while the encoder consumes this frame.
            // Check backpressure before copying decoded YUV planes on the main thread.
            const writer = this.trackWriter;
            if (writer.desiredSize !== null && writer.desiredSize <= 0) return;
            const frameInit = this.frameClock.next(performance.now(), this.effectiveFps);
            const videoFrame =
              bitmap === this.latestJpegFrame && 'displayWidth' in bitmap
                ? await jpegDecoder.createTrackFrame(bitmap, frameInit)
                : new VideoFrameClass(bitmap, frameInit);
            try {
              await writer.ready;
              if (this.isCapturing && generation === this.captureGeneration) {
                await writer.write(videoFrame);
              }
            } finally {
              videoFrame.close();
            }
          } catch (writeErr) {
            console.warn('[NativeVideoBridge] VideoFrame write failed:', writeErr);
          } finally {
            if (bitmap === this.latestEncodedFrame && this.hasFirstFrame) {
              this.latestEncodedFrame?.close();
              this.latestEncodedFrame = null;
            }
          }
        } else {
          // Canvas fallback
          if (this.ctx && this.canvas) {
            const width = 'displayWidth' in bitmap ? bitmap.displayWidth : bitmap.width;
            const height = 'displayHeight' in bitmap ? bitmap.displayHeight : bitmap.height;
            if (this.canvas.width !== width || this.canvas.height !== height) {
              this.canvas.width = width;
              this.canvas.height = height;
            }
            this.ctx.drawImage(bitmap, 0, 0, this.canvas.width, this.canvas.height);
          }

          const track = this.activeStream?.getVideoTracks()[0];
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          if (track && typeof (track as any).requestFrame === 'function') {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            (track as any).requestFrame();
          }
          if (bitmap === this.latestEncodedFrame && this.hasFirstFrame) {
            this.latestEncodedFrame?.close();
            this.latestEncodedFrame = null;
          }
        }
      } catch {
        // Ignore frame decode failure
      } finally {
        if (generation === this.captureGeneration) {
          if (buffer.byteLength > 4 || (buffer.byteLength === 4 && new Uint8Array(buffer)[0] === 1)) {
            const cost = performance.now() - processingStarted;
            loadMeter.complete(cost);
            this.processingCost = this.processingCost ? this.processingCost * 0.9 + cost * 0.1 : cost;
          }
          this.isDecoding = false;

          if (this.pendingBuffer) pumpNextFrame();
        }
      }
    };

    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const timeout = setTimeout(() => fail('authentication_timeout'), 3000);
        const succeed = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timeout);
          logDiagnostic('INFO', 'capture.websocket', 'Native video bridge authenticated', {
            sessionId: this.sessionId,
            elapsedMs: Math.round(performance.now() - captureStarted),
          });
          resolve();
        };
        const fail = (reason = 'authentication_failed', details?: unknown) => {
          logDiagnostic('ERROR', 'capture.websocket', 'Native video bridge failed', {
            sessionId: this.sessionId,
            sourceId,
            reason,
            details,
            authenticated: settled,
            elapsedMs: Math.round(performance.now() - captureStarted),
          });
          if (settled) return;
          settled = true;
          clearTimeout(timeout);
          reject(new Error(t('message.35654175ba2a')));
        };
        const wsUrl = `ws://127.0.0.1:${port}`;
        this.ws = new WebSocket(wsUrl);
        this.ws.binaryType = 'arraybuffer';

        this.ws.onopen = () => {
          try {
            this.ws?.send(`${accessToken}:${this.sessionId}`);
          } catch (error) {
            fail('authentication_send_failed', error);
          }
        };

        this.ws.onmessage = (evt: MessageEvent) => {
          if (!this.isCapturing) return;

          if (evt.data === 'auth-ok') {
            succeed();
            return;
          }

          // Handle error signaling from native backend (window minimized, DRM, capture error)
          if (typeof evt.data === 'string') {
            let reason = 'capture_error';
            try {
              const parsed = JSON.parse(evt.data);
              if (parsed?.type === 'notice') {
                const notice = parseCaptureNotice(parsed);
                if (notice) {
                  this.lastNotice = notice.reason === 'capture_visible' ? null : notice;
                  this.noticeHandler?.(notice);
                }
                return;
              }
              reason = parsed.reason || parsed.type || 'capture_error';
            } catch {
              reason = evt.data;
            }
            console.warn('[NativeVideoBridge] Received capture signal from native backend:', {
              sessionId: this.sessionId,
              sourceId,
              reason,
              elapsedMs: Math.round(performance.now() - captureStarted),
            });
            if (reason === 'window_minimized') return;
            terminalReason = reason;
            this.captureFailure = reason;
            this.activeStream?.getTracks().forEach((track) => track.stop());
            if (this.onFallbackNeeded) {
              this.onFallbackNeeded(reason);
            } else void this.stopCapture();
            return;
          }

          if (evt.data instanceof ArrayBuffer) {
            if (this.hasFirstFrame && this.managedConsumers && this.consumers.size === 0) {
              return;
            }
            if (evt.data.byteLength > 4) {
              const encoder = isNativeEncodedPacket(evt.data) ? 'native/H264' : 'libjpeg-turbo/JPEG';
              if (wireEncoder !== encoder) {
                logDiagnostic('INFO', 'capture.encoder', 'Observed native video payload', {
                  sessionId: this.sessionId,
                  encoder,
                  previousEncoder: wireEncoder,
                  elapsedMs: Math.round(performance.now() - captureStarted),
                  packetBytes: evt.data.byteLength,
                });
                wireEncoder = encoder;
              }
            }
            if (isMediaDiagnosticsActive()) {
              this.diagnosticPackets++;
              this.diagnosticLastPacket = performance.now();
            }
            const nativeEncoded = isNativeEncodedPacket(evt.data);
            const pressurePercent = loadMeter.receive(
              evt.data.byteLength > 4,
              Boolean(this.pendingBuffer && this.pendingBuffer.byteLength > 4),
              performance.now(),
            );
            if (isMediaDiagnosticsActive() && pressurePercent !== undefined) this.diagnosticPressure = pressurePercent;
            // Only forward bridge preview pressure when the browser WebRTC path consumes
            // decoded preview frames; local SW preview load must never downscale NativeVideoTransport.
            const reportPressure =
              !nativeEncoded || this.hasRequiredBrowserWebRtcConsumer()
                ? pressurePercent
                : pressurePercent !== undefined
                  ? 0
                  : undefined;
            if (reportPressure !== undefined && !feedbackPending && generation === this.captureGeneration) {
              feedbackPending = true;
              void invoke<number>('report_capture_load', {
                sessionId: this.sessionId,
                feedbackToken,
                pressurePercent: reportPressure,
              })
                .then((effectiveFps) => {
                  if (generation === this.captureGeneration) {
                    loadMeter.setEffectiveFps(effectiveFps);
                    if (Number.isFinite(effectiveFps) && effectiveFps >= 15 && effectiveFps <= 120)
                      this.effectiveFps = effectiveFps;
                  }
                })
                .catch(() => {}) // Stopped/replaced sessions reject stale feedback.
                .finally(() => {
                  feedbackPending = false;
                });
            }
            if (nativeEncoded) {
              if (!receivedNativeEncoding) {
                receivedNativeEncoding = true;
                const track = this.activeStream?.getVideoTracks()[0];
                if (track) registerNativeSenderSource(track, { sessionId: this.sessionId, feedbackToken });
              }
              if (nativeEncodingFailed) return;
              // Hardware decoders may need several input frames before producing the first output.
              // Submit asynchronously to the decoder's bounded queue; serialize only track writes.
              const decoder = encodedDecoder;
              void decoder
                .decode(evt.data)
                .then((frame) => {
                  if (!frame) return;
                  if (
                    generation !== this.captureGeneration ||
                    !this.isCapturing ||
                    nativeEncodingFailed ||
                    decoder !== encodedDecoder
                  ) {
                    frame.close();
                    return;
                  }
                  this.previewEncoderFailed = false;
                  const track = this.activeStream?.getVideoTracks()[0];
                  if (track) registerNativeSenderSource(track, { sessionId: this.sessionId, feedbackToken });
                  if (!this.hasFirstFrame) {
                    this.hasFirstFrame = true;
                    onFirstFrame?.();
                  }
                  this.latestEncodedFrame?.close();
                  this.latestEncodedFrame = frame;
                  this.pendingBuffer = new Uint8Array([1, 0, 0, 0]).buffer;
                  void pumpNextFrame();
                })
                .catch((error) => {
                  if (
                    generation !== this.captureGeneration ||
                    !this.isCapturing ||
                    nativeEncodingFailed ||
                    decoder !== encodedDecoder
                  )
                    return;
                  this.previewEncoderFailed = true;
                  if (recoverPreviewDecoder(error)) return;
                  nativeEncodingFailed = true;
                  encodedDecoder.close();
                  console.warn(
                    '[NativeVideoBridge] Local H264 preview decoder failed; keeping native H264 encoder for direct P2P unless browser consumer activates:',
                    {
                      sessionId: this.sessionId,
                      sourceId,
                      error,
                      elapsedMs: Math.round(performance.now() - captureStarted),
                    },
                  );
                  if (this.hasRequiredBrowserWebRtcConsumer()) {
                    void invoke('control_capture_encoder', {
                      sessionId: this.sessionId,
                      feedbackToken,
                      disable: true,
                    }).catch(() => {});
                  } else {
                    onFirstFrame?.();
                  }
                });
              return;
            }
            if (evt.data.byteLength > 4 && receivedNativeEncoding && !nativeEncodingFailed) {
              nativeEncodingFailed = true;
              encodedDecoder.close();
            }
            // Never allow a 1-byte pacer tick to overwrite an awaiting real video frame!
            if (evt.data.byteLength <= 4 && this.pendingBuffer && this.pendingBuffer.byteLength > 4) {
              return;
            }
            if (!this.hasFirstFrame && evt.data.byteLength > 4) {
              this.hasFirstFrame = true;
              onFirstFrame?.();
            }
            this.pendingBuffer = evt.data;
            pumpNextFrame();
          }
        };

        this.ws.onerror = () => fail('websocket_error');
        this.ws.onclose = (event) =>
          fail('websocket_closed', { code: event.code, reason: event.reason, wasClean: event.wasClean });
      });
    } catch (error) {
      await this.stopCapture();
      throw error;
    }

    let stream: MediaStream;
    if (this.trackGenerator) {
      stream = new MediaStream([this.trackGenerator]);
    } else if (this.canvas) {
      stream = this.canvas.captureStream(0);
      const videoTrack = stream.getVideoTracks()[0];
      if (videoTrack && 'contentHint' in videoTrack) {
        videoTrack.contentHint = 'detail';
      }
    } else {
      stream = new MediaStream();
    }

    this.activeStream = stream;
    if (terminalReason) {
      await this.stopCapture();
      throw new Error(terminalReason);
    }
    // A window can exist without a compositor surface while minimized. Publish its
    // live track now; the same bridge consumes frames when the window renders again.
    if (encoderPreference === 'nvenc' && stream.getVideoTracks()[0]) {
      registerNativeSenderSource(stream.getVideoTracks()[0], { sessionId: this.sessionId, feedbackToken });
    }
    if (sourceId.startsWith('window:')) return stream;
    try {
      await new Promise<void>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | null = null;
        const cleanup = () => {
          onFirstFrame = null;
          if (timer) clearTimeout(timer);
        };
        const succeed = () => {
          cleanup();
          this.hasFirstFrame = true;
          this.syncNativeConsumerActivity();
          const frame = this.latestEncodedFrame || this.latestJpegFrame;
          logDiagnostic('INFO', 'capture.preview', 'First native preview frame decoded', {
            sessionId: this.sessionId,
            sourceId,
            encoder: wireEncoder,
            nativeRtpEligible: receivedNativeEncoding,
            width: frame ? ('displayWidth' in frame ? frame.displayWidth : frame.width) : undefined,
            height: frame ? ('displayHeight' in frame ? frame.displayHeight : frame.height) : undefined,
            elapsedMs: Math.round(performance.now() - captureStarted),
          });
          if (receivedNativeEncoding && stream.getVideoTracks()[0]) {
            registerNativeSenderSource(stream.getVideoTracks()[0], { sessionId: this.sessionId, feedbackToken });
          }
          resolve();
        };
        if (this.hasFirstFrame || this.latestEncodedFrame || this.latestJpegFrame) {
          succeed();
          return;
        }
        onFirstFrame = succeed;
        const started = performance.now();
        let keyframeRequested = started;
        const check = () => {
          if (this.hasFirstFrame || this.latestEncodedFrame || this.latestJpegFrame) {
            succeed();
            return;
          }
          const now = performance.now();
          if (receivedNativeEncoding && !nativeEncodingFailed && now - keyframeRequested > 600) {
            keyframeRequested = now;
            if (now - started < 1500 || decoderRecoveries || !recoverPreviewDecoder()) requestPreviewKeyframe();
          }
          if (receivedNativeEncoding && !nativeEncodingFailed && performance.now() - started > 3000) {
            nativeEncodingFailed = true;
            this.previewEncoderFailed = true;
            encodedDecoder.close();
            if (this.hasRequiredBrowserWebRtcConsumer()) {
              logDiagnostic(
                'WARN',
                'capture.preview',
                'Native H264 preview did not decode within 3000ms; falling back to JPEG for browser WebRTC consumer',
                {
                  sessionId: this.sessionId,
                  sourceId,
                  elapsedMs: Math.round(performance.now() - captureStarted),
                },
              );
              void invoke('control_capture_encoder', { sessionId: this.sessionId, feedbackToken, disable: true }).catch(
                () => {},
              );
            } else {
              logDiagnostic(
                'WARN',
                'capture.preview',
                'Local H264 preview delayed beyond 3000ms; preserving hardware encoder for NativeVideoTransport',
                {
                  sessionId: this.sessionId,
                  sourceId,
                  elapsedMs: Math.round(performance.now() - captureStarted),
                },
              );
              const track = this.activeStream?.getVideoTracks()[0];
              if (track) registerNativeSenderSource(track, { sessionId: this.sessionId, feedbackToken });
              succeed();
              return;
            }
          }
          if (!this.isCapturing || performance.now() - started > 6000) {
            cleanup();
            logDiagnostic('ERROR', 'capture.preview', 'Native preview did not decode its first frame', {
              sessionId: this.sessionId,
              sourceId,
              encoder: wireEncoder ?? 'no image payload received',
              elapsedMs: Math.round(performance.now() - captureStarted),
              waitMs: Math.round(performance.now() - started),
              capturing: this.isCapturing,
              nativeEncodingFailed,
            });
            reject(new Error(t('message.08b5364da3c6')));
            return;
          }
          timer = setTimeout(check, 50);
        };
        timer = setTimeout(check, 50);
      });
    } catch (error) {
      await this.stopCapture();
      throw error;
    }
    return stream;
  }

  public async triggerFallback(reason: string, fps: number): Promise<void> {
    if (this.isDirectGpu) return;
    try {
      const fallbackStream = await this.startDisplayMediaCapture(fps);
      if (this.onFallbackNeeded) {
        this.onFallbackNeeded(reason, fallbackStream);
      }
    } catch (err) {
      console.warn('[NativeVideoBridge] Screen capture fallback was cancelled or failed:', err);
    }
  }

  public getActiveStream(): MediaStream | null {
    return this.activeStream;
  }

  public async listSources(): Promise<Array<{ id: string; name: string; thumbnail?: string }>> {
    try {
      const resp = await invoke<ScreenSourcesResponse>('list_screen_sources');
      const list: Array<{ id: string; name: string; thumbnail?: string }> = [];
      if (resp.monitors) {
        resp.monitors.forEach((m) => {
          list.push({ id: m.id, name: m.name, thumbnail: m.thumbnail });
        });
      }
      if (resp.windows) {
        resp.windows.forEach((w) => {
          list.push({ id: w.id, name: w.title || w.process_name, thumbnail: w.thumbnail });
        });
      }
      return list;
    } catch {
      return [];
    }
  }

  public getCurrentFps(): number {
    return this.currentFps;
  }
  public getProcessingCost(): number {
    return this.processingCost;
  }
  public async updateProfile(fps: number, width: number, height: number): Promise<void> {
    if (!this.isCapturingNative() || !this.encoderFeedbackToken) return;
    await invoke('update_capture_profile', {
      sessionId: this.sessionId,
      feedbackToken: this.encoderFeedbackToken,
      targetFps: fps,
      targetWidth: width,
      targetHeight: height,
    });
    this.currentFps = this.effectiveFps = fps;
    this.loadMeter?.setEffectiveFps(fps);
  }

  public async stop(): Promise<void> {
    await this.stopCapture();
  }

  /** Retain the current MediaStreamTrack while returning to generic native encoding. */
  public async disableNativeEncoding(): Promise<void> {
    if (!this.isCapturingNative() || !this.encoderFeedbackToken) return;
    await invoke('control_capture_encoder', {
      sessionId: this.sessionId,
      feedbackToken: this.encoderFeedbackToken,
      disable: true,
    });
  }

  public async stopCapture(): Promise<void> {
    this.disposeDiagnostics?.();
    this.disposeDiagnostics = null;
    this.captureGeneration++;
    this.lastNotice = null;
    this.encoderFeedbackToken = null;
    this.loadMeter = null;
    this.isCapturing = false;
    this.isDirectGpu = false;
    this.hasFirstFrame = false;
    this.previewEncoderFailed = false;
    this.managedConsumers = false;
    this.lastReportedConsumersActive = null;
    this.consumers.clear();
    this.pendingBuffer = null;
    this.isDecoding = false;

    this.encodedDecoder?.close();
    this.encodedDecoder = null;
    this.latestEncodedFrame?.close();
    this.latestEncodedFrame = null;
    this.jpegDecoder?.close();
    this.jpegDecoder = null;

    if (this.animationFrameId !== null) {
      cancelAnimationFrame(this.animationFrameId);
      this.animationFrameId = null;
    }

    if (this.latestJpegFrame) {
      try {
        this.latestJpegFrame.close();
      } catch {}
      this.latestJpegFrame = null;
    }

    if (this.ws) {
      this.ws.onmessage = null;
      this.ws.onerror = null;
      this.ws.onopen = null;
      this.ws.onclose = null;
      try {
        this.ws.close(1000);
      } catch {}
      this.ws = null;
    }

    if (this.activeStream) {
      this.activeStream.getTracks().forEach((t) => {
        try {
          t.stop();
        } catch {}
      });
      this.activeStream = null;
    }

    if (this.trackWriter) {
      try {
        this.trackWriter.abort().catch(() => {});
      } catch {}
      this.trackWriter = null;
    }

    if (this.trackGenerator) {
      try {
        this.trackGenerator.stop();
      } catch {}
      this.trackGenerator = null;
    }

    if (this.canvas) {
      if (this.canvas.parentNode) {
        this.canvas.parentNode.removeChild(this.canvas);
      }
      this.canvas = null;
    }
    this.ctx = null;
    await invoke('stop_capture_session', { sessionId: this.sessionId }).catch(() => {});
    await invoke('update_stream_pointer_overlay', { sessionId: this.sessionId, visuals: [] }).catch(console.warn);
  }
}

/** A capture keeps running but viewers cannot see a window: one that hides itself from capture. */
export type CaptureNotice = { reason: 'capture_excluded'; title: string } | { reason: 'capture_visible' };

export function parseCaptureNotice(value: unknown): CaptureNotice | null {
  const notice = value as { reason?: unknown; title?: unknown } | null;
  if (notice?.reason === 'capture_visible') return { reason: 'capture_visible' };
  if (notice?.reason === 'capture_excluded')
    return { reason: 'capture_excluded', title: typeof notice.title === 'string' ? notice.title.slice(0, 200) : '' };
  return null;
}
