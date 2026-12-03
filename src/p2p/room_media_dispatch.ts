import type { StreamDescriptor } from '../core/media/media_streams.ts';
import { MediaCoordinator } from './media_coordinator.ts';
import type { NativeVideoTransport } from './native_video_transport.ts';

/** A local transmission: its manifest entry and the captured stream. */
export interface LocalMediaEntry {
  descriptor: StreamDescriptor;
  stream: MediaStream;
}

export interface MediaRecoveryOptions {
  missingVideo?: boolean;
  missingAudio?: boolean;
}

/** The Trystero room surface used to publish media. */
interface DispatchRoom {
  getPeers?(): Record<string, unknown>;
  addTrack?(track: MediaStreamTrack, stream: MediaStream, options: { target: string; metadata?: unknown }): unknown[];
  addStream?(stream: MediaStream, options: { target: string; metadata?: unknown }): unknown[];
  removeTrack?(track: MediaStreamTrack, options?: { target: string }): void;
  removeStream?(stream: MediaStream, options?: { target: string }): void;
  renegotiate?(peerId: string): unknown[];
}

/** Room state the dispatcher reads; the room manager owns the media lifecycle. */
export interface RoomMediaDispatchHost {
  getRoom(): DispatchRoom | null;
  getLocalMedia(): ReadonlyMap<string, LocalMediaEntry>;
  hasLocalStream(): boolean;
  getMediaRevision(): number;
  getNativeVideo(): NativeVideoTransport | null;
  isVerified(peerId: string): boolean;
  /** Room authorization: false while either side is not admitted. */
  mayReceiveMedia(peerId: string): boolean;
  directPeers(): Iterable<string>;
  publishManifest(target: string): void;
  onSenderConsumerChange(mediaId: string, consumerId: string, active: boolean): void;
}

interface Dispatch {
  room: unknown;
  connection: RTCPeerConnection | undefined;
  revision: number;
  at: number;
  timers: ReturnType<typeof setTimeout>[];
}

/** Sender tuning retries while a new connection settles its transceivers. */
const WARMUP_DELAYS_MS = [0, 30, 80, 150, 300, 600, 1200, 2000];
const RECOVERY_COOLDOWN_MS = 1000;

function peerConnection(peer: unknown): RTCPeerConnection | undefined {
  const entry = peer as { connection?: RTCPeerConnection; pc?: RTCPeerConnection } | undefined;
  return (entry?.connection || entry?.pc || entry) as RTCPeerConnection | undefined;
}

/**
 * Delivers local transmissions to each peer: native H.264 routes when available, otherwise
 * browser tracks on the room connection, with targeted dispatch so peers never receive
 * another peer's transceivers. Also tracks which capture consumers each route needs.
 */
export class RoomMediaDispatcher {
  private readonly host: RoomMediaDispatchHost;
  private dispatches = new Map<string, Dispatch>();

  constructor(host: RoomMediaDispatchHost) {
    this.host = host;
  }

  public sendToPeer(peerId: string, recovery = false, options?: MediaRecoveryOptions): void {
    const room = this.host.getRoom();
    if (!this.host.hasLocalStream() || !room || !this.host.isVerified(peerId)) return;
    if (!this.host.mayReceiveMedia(peerId)) return;
    try {
      const pc = peerConnection(room.getPeers?.()?.[peerId]);
      const revision = this.host.getMediaRevision();
      const previous = this.dispatches.get(peerId);
      if (
        previous &&
        previous.room === room &&
        previous.connection === pc &&
        previous.revision === revision &&
        (!recovery || Date.now() - previous.at < RECOVERY_COOLDOWN_MS)
      )
        return;
      this.clear(peerId);
      const dispatch: Dispatch = { room, connection: pc, revision, at: Date.now(), timers: [] };
      this.dispatches.set(peerId, dispatch);
      this.host.publishManifest(peerId);

      if (pc) {
        MediaCoordinator.patchPeerConnectionSdp(pc);
        MediaCoordinator.configureCodecPreferences(pc);
        const marked = pc as RTCPeerConnection & { __p2_stable_listener_attached?: boolean };
        if (typeof pc.addEventListener === 'function' && !marked.__p2_stable_listener_attached) {
          marked.__p2_stable_listener_attached = true;
          pc.addEventListener('signalingstatechange', () => {
            if (pc.signalingState === 'stable') {
              this.applyParameters(pc);
              MediaCoordinator.requestKeyFrame(pc);
            }
          });
        }
      }

      this.dispatchToPeer(peerId, recovery, undefined, options);

      for (const delay of WARMUP_DELAYS_MS) {
        dispatch.timers.push(
          setTimeout(() => {
            if (
              this.dispatches.get(peerId) !== dispatch ||
              this.host.getRoom() !== dispatch.room ||
              this.host.getMediaRevision() !== dispatch.revision ||
              !this.host.isVerified(peerId) ||
              !pc
            )
              return;
            this.applyParameters(pc);
            void MediaCoordinator.requestKeyFrame(pc);
          }, delay),
        );
      }
    } catch (err) {
      this.clear(peerId);
      console.warn('[P2P] Error sending stream to peer, fallback:', err);
      try {
        this.dispatchToPeer(peerId, recovery, undefined, options);
      } catch {}
    }
  }

  /** Cancels pending sender work for one peer, or for all peers without an id. */
  public clear(peerId?: string): void {
    for (const [id, dispatch] of this.dispatches) {
      if (peerId !== undefined && id !== peerId) continue;
      dispatch.timers.forEach(clearTimeout);
      this.dispatches.delete(id);
    }
  }

  public dispatchToPeer(peerId: string, recovery = false, mediaId?: string, options?: MediaRecoveryOptions): void {
    const room = this.host.getRoom();
    if (!room) return;
    const pc = peerConnection(room.getPeers?.()?.[peerId]);
    const nativeVideo = this.host.getNativeVideo();

    const wantsVideoRecovery = options?.missingVideo !== false;
    for (const entry of this.host.getLocalMedia().values()) {
      if (mediaId !== undefined && entry.descriptor.id !== mediaId) continue;
      if (recovery && pc) void MediaCoordinator.requestKeyFrame(pc);
      if (nativeVideo?.isBlocked?.(peerId, entry.descriptor.id)) {
        this.setSenderConsumer(entry.descriptor.id, peerId, 'required');
        this.dispatchBrowserToPeer(peerId, entry, recovery);
        continue;
      }
      const forceNativeRestart = Boolean(
        recovery &&
        wantsVideoRecovery &&
        nativeVideo?.sending(peerId, entry.descriptor.id) &&
        !nativeVideo?.recentlyConfirmed?.(peerId, entry.descriptor.id),
      );
      if (nativeVideo?.dispatch(peerId, entry.stream, entry.descriptor, forceNativeRestart)) {
        const nativeReady = nativeVideo.sending(peerId, entry.descriptor.id);
        if (!nativeReady && nativeVideo.bridging?.(peerId, entry.descriptor.id)) {
          // Viewers keep the browser video until the native route decodes.
          this.setSenderConsumer(entry.descriptor.id, peerId, 'required');
          this.dispatchBrowserToPeer(peerId, entry, recovery);
          continue;
        }
        this.setSenderConsumer(entry.descriptor.id, peerId, 'off');
        if (nativeReady && typeof room.removeTrack === 'function') {
          for (const video of entry.stream.getVideoTracks()) room.removeTrack(video, { target: peerId });
        }
        // Keep the room connection for stream audio only while native H.264
        // negotiates so starting a share does not fire overlapping video+audio
        // SDP renegotiations (which can cause m-line order mismatches). If
        // native setup fails, the transport's fallback callback publishes
        // browser video on the room connection.
        const operations: Promise<unknown>[] = [];
        if (typeof room.addTrack === 'function') {
          for (const track of entry.stream.getAudioTracks()) {
            for (const operation of room.addTrack(track, entry.stream, {
              target: peerId,
              metadata: entry.descriptor,
            }) || []) {
              operations.push(
                Promise.resolve(operation).catch((error) => console.warn('[Media] Track dispatch failed:', error)),
              );
            }
          }
        }
        if (recovery) this.renegotiateAfter(room, peerId, entry, operations);
        continue;
      }
      this.setSenderConsumer(entry.descriptor.id, peerId, 'required');
      this.dispatchBrowserToPeer(peerId, entry, recovery);
    }
  }

  /** Publishes one transmission's browser tracks on the room connection (native fallback). */
  public dispatchBrowserToPeer(peerId: string, entry: LocalMediaEntry, recovery = false): void {
    const room = this.host.getRoom();
    if (!room) return;
    const pc = peerConnection(room.getPeers?.()?.[peerId]);

    const operations: Promise<unknown>[] = [];
    if (typeof room.addTrack === 'function') {
      for (const track of entry.stream.getTracks()) {
        for (const operation of room.addTrack(track, entry.stream, { target: peerId, metadata: entry.descriptor }) ||
          []) {
          operations.push(
            Promise.resolve(operation).catch((error) => console.warn('[Media] Track dispatch failed:', error)),
          );
        }
      }
    } else if (typeof room.addStream === 'function') {
      for (const operation of room.addStream(entry.stream, { target: peerId, metadata: entry.descriptor }) || []) {
        operations.push(
          Promise.resolve(operation)
            .then(() => {
              if (this.host.getRoom() !== room || this.host.getLocalMedia().get(entry.descriptor.id) !== entry) {
                room.removeStream?.(entry.stream, { target: peerId });
                for (const track of entry.stream.getTracks()) room.removeTrack?.(track, { target: peerId });
              }
            })
            .catch((error) => console.warn('[Media] Stream dispatch failed:', error)),
        );
      }
    }
    if (recovery) this.renegotiateAfter(room, peerId, entry, operations);
    if (pc) {
      this.applyParameters(pc);
      void MediaCoordinator.requestKeyFrame(pc);
    }
    this.host.publishManifest(peerId);
  }

  public setSenderConsumer(mediaId: string, peerId: string, mode: 'off' | 'probing' | 'required'): void {
    this.host.onSenderConsumerChange(mediaId, `webrtc-${peerId}`, mode === 'required');
    this.host.onSenderConsumerChange(mediaId, `webrtc-probing-${peerId}`, mode === 'probing');
  }

  /** Re-derives whether each direct peer needs the browser encoder for one capture. */
  public syncCaptureConsumers(mediaId: string): void {
    if (!this.host.getRoom() || !this.host.getLocalMedia().has(mediaId)) return;
    const nativeVideo = this.host.getNativeVideo();
    for (const peerId of this.host.directPeers()) {
      if (!this.host.mayReceiveMedia(peerId)) continue;
      const mode =
        nativeVideo?.sending(peerId, mediaId) ||
        (!nativeVideo?.isBlocked?.(peerId, mediaId) &&
          nativeVideo?.hasOutgoing?.(peerId, mediaId) &&
          !nativeVideo?.bridging?.(peerId, mediaId))
          ? 'off'
          : 'required';
      this.setSenderConsumer(mediaId, peerId, mode);
    }
  }

  public applyParameters(pc: RTCPeerConnection): void {
    for (const entry of this.host.getLocalMedia().values())
      void MediaCoordinator.applySenderBitrate(
        pc,
        entry.descriptor.bitrate * 1000,
        entry.descriptor.fps,
        entry.stream.getVideoTracks()[0]?.id,
      );
  }

  /** Reapplies codec preferences, bitrate and a keyframe on every peer connection. */
  public boostSenders(): void {
    try {
      for (const peer of Object.values(this.host.getRoom()?.getPeers?.() || {})) {
        const pc = peerConnection(peer);
        if (pc) {
          MediaCoordinator.patchPeerConnectionSdp(pc);
          MediaCoordinator.configureCodecPreferences(pc);
          this.applyParameters(pc);
          MediaCoordinator.requestKeyFrame(pc);
        }
      }
    } catch {}
  }

  /** Recovery renegotiates once the track operations settle, if the transmission still exists. */
  private renegotiateAfter(
    room: DispatchRoom,
    peerId: string,
    entry: LocalMediaEntry,
    operations: Promise<unknown>[],
  ): void {
    if (typeof room.renegotiate !== 'function') return;
    void Promise.allSettled(operations).then(() => {
      if (this.host.getRoom() === room && this.host.getLocalMedia().get(entry.descriptor.id) === entry) {
        for (const pending of room.renegotiate?.(peerId) || []) {
          void Promise.resolve(pending).catch(() => {});
        }
      }
    });
  }
}
