import { logDiagnostic } from '../core/logger.ts';
import {
  streamOwner,
  streamSlotKey,
  validStreamDescriptors,
  type StreamDescriptor,
} from '../core/media/media_streams.ts';

/** Room state the receiver reads; the room manager owns peers, admission and native routes. */
export interface RoomRemoteMediaHost {
  isPreviewOnly(): boolean;
  /** Verified and, in rooms with an authority, admitted on both sides. */
  mayReceiveFrom(peerId: string): boolean;
  isNativeReceiving(peerId: string, mediaId: string): boolean;
  stopNativeReceive(mediaId: string, peerId: string): void;
  /** Marks the peer active and streaming when its media arrives. */
  markStreaming(peerId: string): void;
  /** Called when every announced transmission of a peer has live tracks. */
  onMediaComplete(peerId: string): void;
  /** Applies receive-side latency tuning for the peer's connections. */
  tuneReceiver(peerId: string): void;
  notifyStreamsUpdate(): void;
}

export interface MissingTracks {
  missingVideo: boolean;
  missingAudio: boolean;
}

/** A manifest describing removed transmissions and stalled tracks worth a recovery request. */
export interface ManifestChange extends MissingTracks {
  /** Transmissions started since the peer's previous manifest; empty for its first one. */
  added: StreamDescriptor[];
  removed: StreamDescriptor[];
}

const MAX_PENDING = 16;
const MAX_DESCRIPTORS = 16;
/** Tracks still missing after this long since a transmission was announced are recovered. */
const RECOVERY_GRACE_MS = 2500;

/**
 * A negotiated audio track stays muted until its first packet. Longer than this means the
 * sender never completed the negotiation, which only a new one repairs.
 */
const SILENT_AUDIO_GRACE_MS = 6000;
/** Wider than the request cooldown, so an attempt is not swallowed by it. */
const SILENT_AUDIO_RETRY_MS = 10_000;
/** Versions that send nothing while quiet look the same, so the attempts are bounded. */
const SILENT_AUDIO_ATTEMPTS = 3;

const isLive = (track: MediaStreamTrack) => track.readyState === 'live';

function missingTracks(entries: StreamDescriptor[], media: Map<string, MediaStream> | undefined): MissingTracks {
  let missingVideo = false;
  let missingAudio = false;
  for (const entry of entries) {
    const stream = media?.get(entry.id);
    if (!stream?.getVideoTracks().some(isLive)) missingVideo = true;
    const hasLiveAudio = Boolean(stream?.getAudioTracks().some(isLive));
    if (entry.kind === 'screen' && entry.hasAudio !== false && !hasLiveAudio) missingAudio = true;
  }
  return { missingVideo, missingAudio };
}

/**
 * Transmissions received from other peers: announced manifests (descriptors and revisions),
 * playable streams per media id, and browser streams queued until their sender is admitted.
 */
export class RoomRemoteMedia {
  /** Latest playable stream per peer (legacy single-stream view). */
  public readonly streams = new Map<string, MediaStream>();
  /** Playable stream per peer and media id. */
  public readonly media = new Map<string, Map<string, MediaStream>>();
  /** Announced transmissions per peer. */
  public readonly descriptors = new Map<string, StreamDescriptor[]>();
  private readonly host: RoomRemoteMediaHost;
  private pending = new Map<string, Array<{ stream: MediaStream; metadata?: StreamDescriptor }>>();
  private observed = new WeakSet<MediaStream>();
  private firstSeen = new Map<string, number>();
  private revisions = new Map<string, number>();
  private silentAudio = new Map<string, { track: MediaStreamTrack; attempts: number; checkAt: number }>();

  constructor(host: RoomRemoteMediaHost) {
    this.host = host;
  }

  /** Whether a peer announced this media id as a screen transmission. */
  public isScreen(peerId: string, mediaId: string | undefined): boolean {
    return Boolean(this.descriptors.get(peerId)?.some((entry) => entry.id === mediaId && entry.kind === 'screen'));
  }

  public hasMedia(peerId: string, mediaId: string): boolean {
    return Boolean(this.descriptors.get(peerId)?.some((entry) => entry.id === mediaId));
  }

  /** Missing live tracks for a peer's announced transmissions, or null when it announced none. */
  public missing(owner: string, mediaId?: string): MissingTracks | null {
    const descriptors = this.descriptors.get(owner);
    if (!descriptors?.length) return null;
    const targets = mediaId ? descriptors.filter((entry) => entry.id === mediaId) : descriptors;
    return missingTracks(targets, this.media.get(owner));
  }

  /**
   * Applies a revisioned media manifest. Returns null for a stale revision; otherwise the
   * removed transmissions and tracks still missing past the grace period.
   */
  public acceptManifest(peerId: string, streams: StreamDescriptor[], revision: number): ManifestChange | null {
    if (revision < (this.revisions.get(peerId) ?? -1)) return null;
    this.revisions.set(peerId, revision);
    const known = this.descriptors.get(peerId);
    const previous = known || [];
    const added = known ? streams.filter((entry) => !known.some((old) => old.id === entry.id)) : [];
    this.descriptors.set(peerId, streams);
    const now = Date.now();
    for (const entry of streams) {
      const key = streamSlotKey(peerId, entry.id);
      if (!this.firstSeen.has(key)) this.firstSeen.set(key, now);
    }
    const removed = previous.filter((entry) => !streams.some((next) => next.id === entry.id));
    for (const entry of removed) {
      this.firstSeen.delete(streamSlotKey(peerId, entry.id));
      this.silentAudio.delete(streamSlotKey(peerId, entry.id));
    }
    const media = this.media.get(peerId);
    if (media)
      for (const id of [...media.keys()])
        if (!streams.some((entry) => entry.id === id)) {
          this.host.stopNativeReceive(id, peerId);
          media.delete(id);
        }
    const settled = streams.filter(
      (entry) => now - (this.firstSeen.get(streamSlotKey(peerId, entry.id)) || now) >= RECOVERY_GRACE_MS,
    );
    const missing = missingTracks(settled, media);
    for (const entry of settled) if (this.needsAudioRecovery(peerId, entry, now)) missing.missingAudio = true;
    return { added, removed, ...missing };
  }

  /** Whether announced screen audio is attached but has never delivered a packet. */
  private needsAudioRecovery(peerId: string, entry: StreamDescriptor, now: number): boolean {
    const key = streamSlotKey(peerId, entry.id);
    const track = this.media.get(peerId)?.get(entry.id)?.getAudioTracks().find(isLive);
    if (entry.kind !== 'screen' || !track?.muted) {
      this.silentAudio.delete(key);
      return false;
    }
    const state = this.silentAudio.get(key);
    if (!state || state.track !== track) {
      const attempts = state?.attempts ?? 0;
      this.silentAudio.set(key, { track, attempts, checkAt: now + SILENT_AUDIO_GRACE_MS });
      return false;
    }
    if (now < state.checkAt || state.attempts >= SILENT_AUDIO_ATTEMPTS) return false;
    state.attempts++;
    state.checkAt = now + SILENT_AUDIO_RETRY_MS;
    logDiagnostic('WARN', 'transmission.receive', 'Remote audio never started; requesting recovery', {
      mediaId: entry.id,
      attempt: state.attempts,
    });
    return true;
  }

  public receiveBrowser(stream: MediaStream, peerId: string, metadata?: StreamDescriptor): void {
    this.receive(stream, peerId, metadata, true);
  }

  public receive(stream: MediaStream, peerId: string, metadata?: StreamDescriptor, browser = false): void {
    if (this.host.isPreviewOnly()) return;
    if (metadata !== undefined && !validStreamDescriptors([metadata])) return;
    if (!this.host.mayReceiveFrom(peerId)) {
      if (browser) {
        const queue = this.pending.get(peerId) ?? [];
        const key = metadata?.id ?? stream.id;
        const filtered = queue.filter((item) => (item.metadata?.id ?? item.stream.id) !== key);
        if (filtered.length < MAX_PENDING) {
          filtered.push({ stream, metadata });
          this.pending.set(peerId, filtered);
        }
      }
      return;
    }
    if (browser && metadata && this.host.isNativeReceiving(peerId, metadata.id)) {
      const incoming = stream;
      if (!this.observed.has(incoming)) {
        this.observed.add(incoming);
        incoming.addEventListener('addtrack', () => this.receiveBrowser(incoming, peerId, metadata));
      }
      // Browser audio can arrive after the native handoff. Preserve its
      // container observer, but never let its retired video undo the handoff.
      if (!stream.getAudioTracks().length) return;
      stream = new MediaStream(stream.getAudioTracks());
    }
    // Shared connections can replay a container emptied by SDP removal during
    // room detach. It must never replace a playable native/browser stream.
    if (!stream.getTracks().some(isLive)) {
      logDiagnostic('WARN', 'transmission.receive', 'Ignoring retired or empty remote stream', {
        mediaId: metadata?.id,
        streamId: stream.id,
      });
      return;
    }
    console.log(`[P2P] Received stream from peer: ${peerId}`);
    this.host.markStreaming(peerId);
    if (metadata) {
      const entries = this.descriptors.get(peerId) || [];
      if (this.revisions.has(peerId) && !entries.some((entry) => entry.id === metadata.id)) return;
      if (!entries.some((entry) => entry.id === metadata.id)) {
        if (entries.length >= MAX_DESCRIPTORS) return;
        this.descriptors.set(peerId, [...entries, metadata]);
      }
      const media = this.media.get(peerId) || new Map<string, MediaStream>();
      const existing = media.get(metadata.id);
      if (existing) {
        const liveVideo = stream.getVideoTracks().filter(isLive);
        const liveAudio = stream.getAudioTracks().filter(isLive);
        const video = liveVideo.length ? liveVideo : existing.getVideoTracks().filter(isLive);
        const audio = liveAudio.length ? liveAudio : existing.getAudioTracks().filter(isLive);
        const incoming = stream;
        const tracks = [...video, ...audio];
        const current = existing.getTracks();
        // Presence re-advertises the same tracks every two seconds. Keep the
        // playback container stable instead of resetting video, audio and pointing.
        stream =
          tracks.length === current.length && tracks.every((track) => current.includes(track))
            ? existing
            : new MediaStream(tracks);
        if (!this.observed.has(incoming)) {
          this.observed.add(incoming);
          incoming.addEventListener('addtrack', () => this.receive(incoming, peerId, metadata, browser));
        }
      }
      if (stream !== existing)
        logDiagnostic('INFO', 'transmission.receive', 'Remote media tracks attached', {
          mediaId: metadata.id,
          streamId: stream.id,
          tracks: stream
            .getTracks()
            .map((track) => ({ id: track.id, kind: track.kind, state: track.readyState, muted: track.muted })),
        });
      media.set(metadata.id, stream);
      this.media.set(peerId, media);
    }
    this.streams.set(peerId, stream);
    if (metadata && stream.addEventListener && !this.observed.has(stream)) {
      this.observed.add(stream);
      const observedStream = stream;
      stream.addEventListener('addtrack', () => {
        if (this.hasMedia(peerId, metadata.id)) this.receive(observedStream, peerId, metadata, browser);
      });
    }
    if (this.isComplete(peerId)) this.host.onMediaComplete(peerId);

    // Listen to track state so if host stops, remote stream clears cleanly
    const playable = stream;
    playable.getVideoTracks().forEach((track) => {
      track.onended = () => {
        console.log(`[P2P] Track ended for peer: ${peerId}`);
        let changed = false;
        if (metadata && this.media.get(peerId)?.get(metadata.id) === playable) {
          this.media.get(peerId)?.delete(metadata.id);
          changed = true;
        }
        if (this.streams.get(peerId)?.id === playable.id) {
          this.streams.delete(peerId);
          changed = true;
        }
        if (changed) this.host.notifyStreamsUpdate();
      };
    });

    // Eliminate video receiver jitter buffer delay for true real-time P2P while protecting audio NetEQ
    try {
      this.host.tuneReceiver(peerId);
    } catch {}
  }

  /** Delivers browser streams queued before their sender was verified and admitted. */
  public flushPending(peerId?: string): void {
    const ids = peerId !== undefined ? [peerId] : [...this.pending.keys()];
    for (const id of ids) {
      const queued = this.pending.get(id);
      if (!queued?.length) continue;
      this.pending.delete(id);
      for (const item of queued) this.receive(item.stream, id, item.metadata, true);
    }
  }

  /** True when every announced transmission has live video (and screen audio when announced). */
  public isComplete(peerId: string): boolean {
    const missing = this.missing(peerId);
    return !missing || (!missing.missingVideo && !missing.missingAudio);
  }

  public removePeer(peerId: string): void {
    this.streams.delete(peerId);
    this.media.delete(peerId);
    this.pending.delete(peerId);
    this.descriptors.delete(peerId);
    this.revisions.delete(peerId);
    for (const key of this.firstSeen.keys()) if (streamOwner(key) === peerId) this.firstSeen.delete(key);
    for (const key of this.silentAudio.keys()) if (streamOwner(key) === peerId) this.silentAudio.delete(key);
  }

  public clear(): void {
    this.streams.clear();
    this.media.clear();
    this.pending.clear();
    this.descriptors.clear();
    this.firstSeen.clear();
    this.silentAudio.clear();
    this.revisions.clear();
    this.observed = new WeakSet<MediaStream>();
  }
}
