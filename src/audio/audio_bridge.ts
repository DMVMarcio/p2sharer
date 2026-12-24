import { logDiagnostic } from '../core/logger.ts';
import { AudioContextRecovery } from './audio_context_recovery.ts';
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import type { AudioStreamPayload } from '../core/types.ts';

export type { AudioStreamPayload };

/** Chunks arrive every 10 ms, so a clock frozen this long is not scheduling jitter. */
const CLOCK_STALL_MS = 1000;

export class AudioBridge {
  private audioCtx: AudioContext | null = null;
  private recovery: AudioContextRecovery | undefined;
  private destNode: MediaStreamAudioDestinationNode | null = null;
  private unlisten: UnlistenFn | null = null;
  private onLevelCallback: ((level: number) => void) | null = null;
  private isCapturing = false;
  private prepared = false;
  private listenerGeneration = 0;
  private nextPlayTime = 0;
  private lastAudioTimestampUs = 0;
  private targetLead = 0.05;
  private stableChunks = 0;
  private receivedPcm = false;
  private remoteConsumersActive = true;
  private nativeCaptureStarted = false;
  private clockStall: { time: number; since: number } | undefined;

  // Preallocated buffer cache to eliminate per-chunk allocations (200 allocs/sec)
  private byteBuffer: Uint8Array = new Uint8Array(16384);
  private floatBuffer: Float32Array = new Float32Array(this.byteBuffer.buffer);

  private ensureBufferCapacity(byteLen: number): void {
    if (this.byteBuffer.byteLength < byteLen) {
      const newCapacity = Math.max(byteLen, this.byteBuffer.byteLength * 2);
      this.byteBuffer = new Uint8Array(newCapacity);
      this.floatBuffer = new Float32Array(this.byteBuffer.buffer);
    }
  }

  private createAudioGraph(): void {
    const AudioContextClass =
      window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    this.audioCtx = new AudioContextClass({ sampleRate: 48000 });
    this.recovery?.dispose();
    this.recovery = new AudioContextRecovery(this.audioCtx, undefined, 'capture');
    this.destNode = this.audioCtx.createMediaStreamDestination();
    // A destination without inputs sends no RTP at all, so viewers could not tell a quiet
    // stream from broken audio. Inaudible silence keeps the track flowing.
    const silence = this.audioCtx.createConstantSource();
    silence.offset.value = 0;
    silence.connect(this.destNode);
    silence.start();
  }

  /**
   * The context clock follows an output device and can stop when that device disappears, which
   * would drop every later chunk. A sinkless context keeps the same track on a system clock.
   */
  private recoverStalledClock(): void {
    const context = this.audioCtx as (AudioContext & { setSinkId?: (sink: { type: 'none' }) => Promise<void> }) | null;
    if (!context) return;
    const now = performance.now();
    if (!this.clockStall || this.clockStall.time !== context.currentTime) {
      this.clockStall = { time: context.currentTime, since: now };
      return;
    }
    if (now - this.clockStall.since < CLOCK_STALL_MS) return;
    this.clockStall = undefined;
    this.nextPlayTime = 0;
    logDiagnostic('WARN', 'audio.capture', 'Capture clock stopped; detaching from the output device', {
      contextState: context.state,
    });
    void context
      .setSinkId?.({ type: 'none' })
      .then(() => this.recovery?.resume(true))
      .catch((error) => console.warn('Could not detach the capture clock:', error));
  }

  /** Primes the capture AudioContext synchronously during user interaction before async capture delays. */
  public prepare(): void {
    if (this.audioCtx && this.audioCtx.state !== 'closed' && this.destNode) {
      this.recovery?.resume(true);
      return;
    }
    try {
      this.createAudioGraph();
      this.prepared = true;
    } catch (e) {
      console.warn('Web Audio API not initialized:', e);
    }
  }

  public init(onLevel?: (level: number) => void): MediaStreamTrack | null {
    const reusePrepared =
      this.prepared && !this.isCapturing && !!this.audioCtx && this.audioCtx.state !== 'closed' && !!this.destNode;
    if (!reusePrepared && this.audioCtx) this.stop();
    this.prepared = false;
    this.onLevelCallback = onLevel || null;
    try {
      if (!reusePrepared) this.createAudioGraph();
      else this.recovery?.resume();
      this.nextPlayTime = 0;
      this.targetLead = 0.05;
      this.stableChunks = 0;
      return this.destNode?.stream.getAudioTracks()[0] || null;
    } catch (e) {
      console.warn('Web Audio API not initialized:', e);
      return null;
    }
  }

  public async startCapture(
    mode: string = 'exclude',
    targetPids: number[] = [],
    targetNames: string[] = [],
    targetSubKeys: string[] = [],
  ): Promise<MediaStreamTrack | null> {
    const track = this.init();
    try {
      await this.startListening();
    } catch (error) {
      this.stop();
      throw error;
    }
    try {
      this.nativeCaptureStarted = true;
      await invoke('start_audio_capture', {
        config: {
          mode,
          target_pids: targetPids,
          target_names: targetNames,
          target_sub_keys: targetSubKeys,
          sample_rate: 48000,
        },
      });
    } catch (err) {
      this.nativeCaptureStarted = false;
      console.warn('Rust start_audio_capture warning:', err);
    }
    return track;
  }

  public async startListening(eventName = 'p2sharer://audio-stream'): Promise<void> {
    if (this.isCapturing) return;
    this.isCapturing = true;
    const generation = ++this.listenerGeneration;

    try {
      const remove = await listen<AudioStreamPayload>(eventName, (event) => {
        if (!this.isCapturing || generation !== this.listenerGeneration) return;
        const payload = event.payload;
        if (this.onLevelCallback) {
          this.onLevelCallback(payload.rms_level);
        }

        if (this.audioCtx && this.destNode && payload.pcm_base64) {
          this.playPCMChunk(payload);
        }
      });
      if (!this.isCapturing || generation !== this.listenerGeneration) remove();
      else this.unlisten = remove;
    } catch (err) {
      if (generation === this.listenerGeneration) this.isCapturing = false;
      console.warn('Tauri audio event listening failed:', err);
      throw err;
    }
  }

  public setRemoteConsumersActive(active: boolean): void {
    if (this.remoteConsumersActive === active) return;
    this.remoteConsumersActive = active;
    if (!active) {
      this.nextPlayTime = 0;
    }
  }

  private playPCMChunk(payload: AudioStreamPayload) {
    if (!this.remoteConsumersActive || !this.audioCtx || !this.destNode || !payload.pcm_base64) return;

    try {
      this.recovery?.resume();

      if (typeof payload.timestamp_us === 'number') {
        this.lastAudioTimestampUs = payload.timestamp_us;
      }

      const binary = atob(payload.pcm_base64);
      const len = binary.length;
      if (len === 0) return;

      const channels = payload.channels || 2;
      const sampleRate = payload.sample_rate || 48000;
      if (channels < 1 || channels > 8 || sampleRate < 8000 || len % (channels * 4) !== 0) return;

      if (!this.receivedPcm) {
        this.receivedPcm = true;
        logDiagnostic('INFO', 'audio.capture', 'First native PCM received', {
          channels,
          sampleRate,
          contextState: this.audioCtx.state,
        });
      }
      const currentTime = this.audioCtx.currentTime;
      // Delayed IPC bursts must not overlap audio already queued for playout.
      if (this.nextPlayTime - currentTime > 0.2) {
        this.recoverStalledClock();
        return;
      }
      this.clockStall = undefined;

      this.ensureBufferCapacity(len);

      for (let i = 0; i < len; i++) {
        this.byteBuffer[i] = binary.charCodeAt(i);
      }

      const totalFloats = len >> 2;
      const frames = Math.floor(totalFloats / channels);
      if (frames === 0) return;

      const buffer = this.audioCtx.createBuffer(channels, frames, sampleRate);

      // Unrolled fast copy for standard stereo channels
      if (channels === 2) {
        const left = buffer.getChannelData(0);
        const right = buffer.getChannelData(1);
        for (let i = 0, j = 0; i < frames; i++, j += 2) {
          left[i] = this.floatBuffer[j]!;
          right[i] = this.floatBuffer[j + 1]!;
        }
      } else {
        for (let ch = 0; ch < channels; ch++) {
          const chData = buffer.getChannelData(ch);
          for (let i = 0; i < frames; i++) {
            chData[i] = this.floatBuffer[i * channels + ch]!;
          }
        }
      }

      const source = this.audioCtx.createBufferSource();
      source.buffer = buffer;
      source.connect(this.destNode);

      // Clean up Web Audio node lifecycle on ended
      source.onended = () => {
        source.disconnect();
        source.buffer = null;
      };

      // Adapt the playout cushion to IPC and renderer scheduling jitter.
      if (this.nextPlayTime < currentTime + 0.005) {
        if (this.nextPlayTime > 0) {
          this.targetLead = Math.min(0.12, this.targetLead + 0.01);
        }
        this.stableChunks = 0;
        this.nextPlayTime = currentTime + this.targetLead;
      } else if (++this.stableChunks >= 500) {
        this.targetLead = Math.max(0.05, this.targetLead - 0.005);
        this.stableChunks = 0;
      }

      const scheduleTime = this.nextPlayTime;
      source.start(scheduleTime);
      this.nextPlayTime = scheduleTime + buffer.duration;
    } catch (e) {
      console.error('Error playing PCM chunk in AudioBridge:', e);
    }
  }

  public getLastTimestampUs(): number {
    return this.lastAudioTimestampUs;
  }

  public stop(): void {
    this.recovery?.dispose();
    this.recovery = undefined;
    this.isCapturing = false;
    this.prepared = false;
    this.listenerGeneration++;
    this.nextPlayTime = 0;
    this.targetLead = 0.05;
    this.stableChunks = 0;
    this.lastAudioTimestampUs = 0;
    this.receivedPcm = false;
    this.clockStall = undefined;
    if (this.nativeCaptureStarted) {
      this.nativeCaptureStarted = false;
      void invoke('stop_audio_capture').catch(() => {});
    }
    if (this.unlisten) {
      this.unlisten();
      this.unlisten = null;
    }
    if (this.audioCtx && this.audioCtx.state !== 'closed') {
      void this.audioCtx.close().catch(() => {});
      this.audioCtx = null;
    }
    this.destNode = null;
  }
}
