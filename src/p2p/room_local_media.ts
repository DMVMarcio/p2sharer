import type { StreamDescriptor } from '../core/media/media_streams.ts';
import type { StreamStatusPayload } from '../core/types.ts';
import { MediaCoordinator } from './media_coordinator.ts';
import type { LocalMediaEntry } from './room_media_dispatch.ts';

/** The Trystero room surface used to retire and hand over local tracks. */
interface LifecycleRoom {
  getPeers?(): Record<string, unknown>;
  addTrack?(track: MediaStreamTrack, stream: MediaStream, options: { target: string; metadata?: unknown }): unknown[];
  removeTrack?(track: MediaStreamTrack, options?: { target: string }): void;
  removeStream?(stream: MediaStream, options?: { target: string }): void;
}

/** Room services the local media lifecycle drives; the room manager implements them. */
export interface RoomLocalMediaHost {
  getRoom(): LifecycleRoom | null;
  getUsername(): string;
  directPeers(): Iterable<string>;
  /** Room authorization: false while either side is not admitted. */
  mayReceiveMedia(peerId: string): boolean;
  sendToPeer(peerId: string): void;
  boostSenders(): void;
  clearDispatch(): void;
  releaseSender(mediaId: string, peerId: string): void;
  stopNativeSend(mediaId: string): void;
  clearNativeBlocked(mediaId: string): void;
  updateNativeBitrate(mediaId: string, bitrate: number): void;
  /** Ends watches of one local transmission, or of every local stream without an id. */
  endWatches(mediaId?: string): void;
  /** Publishes a localized-on-receipt system chat notice. */
  announce(text: string, type: 'stream-start' | 'stream-stop'): void;
  onStreamStarted(): void;
  onStreamStopped(): void;
  /** Sends the media manifest to one peer, as a heartbeat, or to every admitted peer. */
  sendManifest(payload: MediaManifest, mode: { target: string } | 'heartbeat' | 'broadcast'): void;
  /** Forces the next streams notification even when slot hashes look unchanged. */
  invalidateStreams(): void;
  notifyStreamsUpdate(): void;
}

export type MediaManifest = StreamStatusPayload & { revision: number; streams: StreamDescriptor[] };

function peerConnection(peer: unknown): RTCPeerConnection | undefined {
  const entry = peer as { connection?: RTCPeerConnection; pc?: RTCPeerConnection } | undefined;
  return (entry?.connection || entry?.pc || entry) as RTCPeerConnection | undefined;
}

/**
 * This client's transmissions: starting, replacing a source, adjusting quality and stopping,
 * plus the revisioned manifest that tells peers which transmissions exist.
 */
export class RoomLocalMedia {
  /** Active transmissions by media id. */
  public readonly entries = new Map<string, LocalMediaEntry>();
  /** The primary transmission (first screen, else any) used by legacy single-stream paths. */
  public stream: MediaStream | null = null;
  /** Bumped on every manifest change so peers and dispatch drop stale state. */
  public revision = 0;
  public targetFps = 60;
  private readonly host: RoomLocalMediaHost;

  constructor(host: RoomLocalMediaHost) {
    this.host = host;
  }

  public manifest(): MediaManifest {
    return {
      ...MediaCoordinator.buildStreamStatusPayload(this.stream, !!this.stream, this.host.getUsername()),
      revision: this.revision,
      streams: Array.from(this.entries.values(), (entry) => entry.descriptor),
    };
  }

  public publishManifest(target?: string, heartbeat = false): void {
    this.host.sendManifest(this.manifest(), target ? { target } : heartbeat ? 'heartbeat' : 'broadcast');
  }

  public share(stream: MediaStream, targetBitrateBps = 15000000, targetFps = 60, descriptor?: StreamDescriptor): void {
    const wasStreaming = this.entries.size > 0;
    const entry = descriptor || {
      id: stream.id,
      kind: 'screen' as const,
      label: 'Tela',
      videoTrackId: stream.getVideoTracks()[0]?.id || '',
      fps: targetFps,
      bitrate: targetBitrateBps / 1000,
    };
    this.entries.set(entry.id, { descriptor: entry, stream });
    this.revision++;
    this.stream = this.primaryScreen() || stream;
    this.targetFps = targetFps;
    this.publishManifest();
    for (const peerId of this.host.directPeers()) this.host.sendToPeer(peerId);
    this.host.onStreamStarted();
    if (!wasStreaming && this.host.getRoom())
      this.host.announce(`${this.host.getUsername()} iniciou uma transmissão`, 'stream-start');
    this.host.notifyStreamsUpdate();
  }

  /** Swaps a transmission's video track in place on every sender, rolling back on failure. */
  public async replaceTrack(id: string, replacement: MediaStreamTrack, descriptor: StreamDescriptor): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry) throw new Error('Transmission no longer exists');
    const old = entry.stream.getVideoTracks()[0];
    const replaced: RTCRtpSender[] = [];
    try {
      for (const peer of Object.values(this.host.getRoom()?.getPeers?.() || {})) {
        for (const sender of peerConnection(peer)?.getSenders?.() || [])
          if (sender.track === old) {
            await sender.replaceTrack(replacement);
            replaced.push(sender);
          }
      }
    } catch (error) {
      await Promise.allSettled(replaced.map((sender) => sender.replaceTrack(old)));
      throw error;
    }
    entry.stream.addTrack(replacement);
    if (old) entry.stream.removeTrack(old);
    entry.descriptor = descriptor;
    this.revision++;
    old?.stop();
    this.publishManifest();
    this.host.stopNativeSend(id);
    this.host.clearNativeBlocked(id);
    for (const peerId of this.host.directPeers()) this.host.sendToPeer(peerId);
    this.host.boostSenders();
    this.host.invalidateStreams();
    this.host.notifyStreamsUpdate();
  }

  public updateSettings(id: string, fps: number, bitrate: number): void {
    const entry = this.entries.get(id);
    if (!entry) throw new Error('Transmission no longer exists');
    entry.descriptor = { ...entry.descriptor, fps, bitrate };
    this.host.updateNativeBitrate(id, bitrate);
    this.revision++;
    this.publishManifest();
    this.host.boostSenders();
    this.host.notifyStreamsUpdate();
  }

  /** Stops one transmission, or all of them; screen audio moves to the next screen share. */
  public stop(id?: string): void {
    this.host.clearDispatch();
    const wasStreaming = id ? this.entries.has(id) : this.entries.size > 0;
    this.revision++;
    const room = this.host.getRoom();
    const stopping = id ? [this.entries.get(id)] : [...this.entries.values()];
    for (const entry of stopping) {
      if (!entry) continue;
      const audio = entry.stream.getAudioTracks()[0];
      const nextScreen =
        id && audio
          ? Array.from(this.entries.values()).find(
              (other) => other.descriptor.id !== id && other.descriptor.kind === 'screen',
            )
          : undefined;
      if (audio && nextScreen) this.handOverAudio(audio, nextScreen);
      this.host.stopNativeSend(entry.descriptor.id);
      for (const peerId of this.host.directPeers()) this.host.releaseSender(entry.descriptor.id, peerId);
      for (const track of entry.stream.getTracks()) room?.removeTrack?.(track);
      room?.removeStream?.(entry.stream);
      for (const track of entry.stream.getTracks()) track.stop();
      this.host.endWatches(entry.descriptor.id);
      this.entries.delete(entry.descriptor.id);
    }
    this.stream = this.primaryScreen() || this.entries.values().next().value?.stream || null;
    this.publishManifest();
    // Every started transmission is reported, so every ended one is too.
    if (wasStreaming) this.host.onStreamStopped();
    if (wasStreaming && !this.stream) {
      if (room) this.host.announce(`${this.host.getUsername()} parou de transmitir`, 'stream-stop');
      this.host.endWatches();
    }
    this.host.notifyStreamsUpdate();
  }

  public clear(): void {
    this.entries.clear();
  }

  private primaryScreen(): MediaStream | undefined {
    return Array.from(this.entries.values()).find((entry) => entry.descriptor.kind === 'screen')?.stream;
  }

  /** Keeps application audio playing when the screen it belonged to stops but another remains. */
  private handOverAudio(audio: MediaStreamTrack, nextScreen: LocalMediaEntry): void {
    const transferredAudio = audio.clone();
    nextScreen.stream.addTrack(transferredAudio);
    // Viewers only recover missing audio on transmissions announced with it.
    nextScreen.descriptor = { ...nextScreen.descriptor, hasAudio: true };
    for (const peerId of this.host.directPeers()) {
      if (!this.host.mayReceiveMedia(peerId)) continue;
      for (const pending of this.host.getRoom()?.addTrack?.(transferredAudio, nextScreen.stream, {
        target: peerId,
        metadata: nextScreen.descriptor,
      }) || []) {
        void Promise.resolve(pending)
          .then(() => {
            if (!this.entries.has(nextScreen.descriptor.id))
              this.host.getRoom()?.removeTrack?.(transferredAudio, { target: peerId });
          })
          .catch((error) => console.warn('[Media] Audio transfer failed:', error));
      }
    }
  }
}
