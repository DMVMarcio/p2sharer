import { logDiagnostic } from '../core/logger.ts';
import { MediaCoordinator } from './media_coordinator.ts';
import type { PeerTracker } from './peer_tracker.ts';
import type { RoomMesh } from './room_mesh.ts';
import type { RoomSession } from './room_session.ts';

/** A Trystero action as used for room packets. */
interface ControlAction {
  send(data: unknown, options?: { target: string }): Promise<unknown> | unknown;
}

type VoiceState = { inVoice: boolean; muted: boolean; deafened: boolean };

interface VoiceCallbacks {
  onVoiceStateUpdate?(states: Record<string, VoiceState>): void;
  onRemoteVoiceStream?(peerId: string, stream: MediaStream | null): void;
}

/** What room voice needs from the room manager. */
export interface RoomVoiceHost {
  readonly previewOnly: boolean;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly room: any;
  readonly peerTracker: PeerTracker;
  readonly mesh: RoomMesh;
  readonly callbacks: VoiceCallbacks | null;
  readonly voiceAction: ControlAction | null;
  readonly presenceAction: ControlAction | null;
  isLivePeerTarget(peerId: string): boolean;
  admittedTargets(): string[];
  sendRoomAction(action: ControlAction | null, data: unknown): void;
  buildPresencePayload(): unknown;
  notifyPeersUpdate(): void;
}

/**
 * Room voice calls: the local voice state and microphone stream, dispatching it to admitted
 * peers, receiving peers' voice streams (queued until admission), recovering a missing voice
 * track from receivers or by request, and the voice state shown for direct and indirect peers.
 */
export class RoomVoice {
  public localVoiceStream: MediaStream | null = null;
  public localVoiceState: { inVoice: boolean; muted: boolean; deafened: boolean } = {
    inVoice: false,
    muted: false,
    deafened: false,
  };
  public remoteVoiceStates = new Map<string, { inVoice: boolean; muted: boolean; deafened: boolean }>();
  public remoteVoiceTrackIds = new Map<string, string>();
  /** Playable voice stream per peer. */
  public readonly remoteVoiceStreams = new Map<string, MediaStream>();
  public pendingVoiceStreams = new Map<string, MediaStream>();
  public voiceRecoveryTimers = new Map<string, ReturnType<typeof setTimeout>[]>();
  public lastVoiceRecoveryRequest = new Map<string, number>();
  public voiceDispatches = new Map<string, { room: unknown; stream: MediaStream }>();
  public observedVoiceStreams = new WeakSet<MediaStream>();
  private readonly session: RoomSession;
  private readonly host: RoomVoiceHost;

  constructor(session: RoomSession, host: RoomVoiceHost) {
    this.session = session;
    this.host = host;
  }

  public buildVoiceStatePayload(requestVoice = false): {
    inVoice: boolean;
    muted: boolean;
    deafened: boolean;
    trackId?: string;
    requestVoice?: boolean;
  } {
    const trackId = this.localVoiceState.inVoice
      ? this.localVoiceStream?.getAudioTracks().find((track) => track.readyState !== 'ended')?.id
      : undefined;
    return {
      inVoice: this.localVoiceState.inVoice,
      muted: this.localVoiceState.muted,
      deafened: this.localVoiceState.deafened,
      ...(trackId ? { trackId } : {}),
      ...(requestVoice ? { requestVoice: true } : {}),
    };
  }

  public hasLiveRemoteVoiceStream(peerId: string): boolean {
    const stream = this.remoteVoiceStreams.get(peerId);
    return Boolean(stream && stream.getAudioTracks().some((track) => track.readyState === 'live'));
  }

  public clearVoiceRecovery(peerId?: string): void {
    for (const [id, timers] of this.voiceRecoveryTimers) {
      if (peerId !== undefined && id !== peerId) continue;
      timers.forEach(clearTimeout);
      this.voiceRecoveryTimers.delete(id);
    }
  }

  public recoverVoiceFromReceivers(peerId: string): boolean {
    if (this.host.previewOnly || !this.host.room || this.hasLiveRemoteVoiceStream(peerId)) return false;
    if (!this.host.peerTracker.isVerified(peerId)) return false;
    if (!this.session.mayExchange(peerId)) return false;
    const expectedTrackId = this.remoteVoiceTrackIds.get(peerId);
    if (!expectedTrackId) return false;

    const peers = this.host.room.getPeers?.() || {};
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const peerObj: any = peers[peerId];
    const pc: RTCPeerConnection | undefined = peerObj?.connection || peerObj?.pc || peerObj;
    if (!pc || typeof pc.getReceivers !== 'function') return false;

    const matchingReceiver = pc
      .getReceivers()
      .find(
        (receiver) =>
          receiver.track &&
          receiver.track.kind === 'audio' &&
          receiver.track.readyState === 'live' &&
          receiver.track.id === expectedTrackId,
      );
    if (!matchingReceiver?.track) return false;

    const stream = new MediaStream([matchingReceiver.track]);
    this.receiveVoiceStream(stream, peerId, 'receiver-fallback');
    return true;
  }

  public scheduleVoiceStreamRecovery(peerId: string): void {
    if (this.host.previewOnly || !this.host.room) return;
    if (this.hasLiveRemoteVoiceStream(peerId)) {
      this.clearVoiceRecovery(peerId);
      return;
    }
    if (this.voiceRecoveryTimers.has(peerId)) return;
    const boundRoom = this.host.room;
    const delays = [1200, 3500, 7000, 11000];
    const timers: ReturnType<typeof setTimeout>[] = [];
    delays.forEach((delay, index) => {
      const isLast = index === delays.length - 1;
      timers.push(
        setTimeout(() => {
          if (isLast && this.voiceRecoveryTimers.get(peerId) === timers) {
            this.voiceRecoveryTimers.delete(peerId);
          }
          if (this.host.room !== boundRoom || this.host.previewOnly) {
            this.clearVoiceRecovery(peerId);
            return;
          }
          const remote = this.remoteVoiceStates.get(peerId);
          if (!remote || !remote.inVoice || remote.muted || this.hasLiveRemoteVoiceStream(peerId)) {
            this.clearVoiceRecovery(peerId);
            return;
          }
          if (this.recoverVoiceFromReceivers(peerId)) {
            this.clearVoiceRecovery(peerId);
            return;
          }
          if (!this.host.peerTracker.isVerified(peerId) || !this.host.isLivePeerTarget(peerId)) return;
          if (!this.session.mayExchange(peerId)) return;
          this.lastVoiceRecoveryRequest.set(peerId, Date.now());
          logDiagnostic('WARN', 'voice.p2p', 'Requesting remote voice stream recovery', {
            peer: peerId.slice(0, 6),
            attempt: index + 1,
            expectedTrackId: this.remoteVoiceTrackIds.get(peerId)?.slice(0, 8),
          });
          try {
            this.host.voiceAction?.send(this.buildVoiceStatePayload(true), { target: peerId });
          } catch {}
        }, delay),
      );
    });
    this.voiceRecoveryTimers.set(peerId, timers);
  }

  public flushPendingVoiceStreams(peerId?: string): void {
    if (peerId !== undefined) {
      const pending = this.pendingVoiceStreams.get(peerId);
      if (pending) {
        this.pendingVoiceStreams.delete(peerId);
        this.receiveVoiceStream(pending, peerId, 'pending-flush');
      }
      return;
    }
    for (const [id, pending] of Array.from(this.pendingVoiceStreams.entries())) {
      this.pendingVoiceStreams.delete(id);
      this.receiveVoiceStream(pending, id, 'pending-flush');
    }
  }

  public receiveVoiceStream(
    stream: MediaStream,
    peerId: string,
    source: 'trystero' | 'pending-flush' | 'receiver-fallback' | 'addtrack' = 'trystero',
  ): void {
    if (this.host.previewOnly) return;
    if (!this.host.peerTracker.isVerified(peerId) || !this.session.mayExchange(peerId)) {
      // Buffer voice tracks that arrive before admission/verification completes so Trystero's
      // one-shot track emission is never permanently lost.
      this.pendingVoiceStreams.set(peerId, stream);
      logDiagnostic('INFO', 'voice.p2p', 'Buffered early remote voice stream awaiting admission', {
        peer: peerId.slice(0, 6),
        source,
        verified: this.host.peerTracker.isVerified(peerId),
        localAdmitted: this.session.localAdmitted,
        peerAdmitted: this.session.isAdmittedPeer(peerId),
      });
      return;
    }
    this.pendingVoiceStreams.delete(peerId);
    this.host.peerTracker.touchPeer(peerId);
    if (!this.observedVoiceStreams.has(stream)) {
      this.observedVoiceStreams.add(stream);
      stream.addEventListener?.('addtrack', () => {
        this.receiveVoiceStream(stream, peerId, 'addtrack');
      });
    }
    const audioTracks = stream.getAudioTracks().filter((track) => track.readyState === 'live');
    if (audioTracks.length === 0) return;

    const alreadyAttached = this.remoteVoiceStreams.get(peerId) === stream;
    this.clearVoiceRecovery(peerId);
    this.remoteVoiceStreams.set(peerId, stream);
    if (!alreadyAttached) {
      logDiagnostic('INFO', 'voice.p2p', 'Remote voice stream received', {
        peer: peerId.slice(0, 6),
        source,
        tracks: audioTracks.map((t) => ({ id: t.id.slice(0, 8), state: t.readyState, muted: t.muted })),
      });
    }
    this.host.callbacks?.onRemoteVoiceStream?.(peerId, stream);
    if (
      !this.host.peerTracker.isVerified(peerId) &&
      this.host.mesh.indirectPeerReports.has(peerId) &&
      !this.host.previewOnly &&
      this.session.localAdmitted &&
      (!this.session.authority || this.session.isAdmittedPeer(peerId))
    ) {
      try {
        this.host.presenceAction?.send(this.host.buildPresencePayload(), { target: peerId });
      } catch {}
      this.host.notifyPeersUpdate();
    }

    audioTracks.forEach((track) => {
      track.addEventListener('ended', () => {
        const current = this.remoteVoiceStreams.get(peerId);
        if (current !== stream) return;
        const stillLive = stream.getAudioTracks().some((t) => t.readyState === 'live');
        if (!stillLive) {
          this.remoteVoiceStreams.delete(peerId);
          this.host.callbacks?.onRemoteVoiceStream?.(peerId, null);
          const remote = this.remoteVoiceStates.get(peerId);
          if (remote?.inVoice && !remote.muted) {
            this.scheduleVoiceStreamRecovery(peerId);
          }
        }
      });
    });
  }

  public notifyVoiceStatesUpdate(): void {
    if (!this.host.callbacks?.onVoiceStateUpdate) return;
    const snapshot: Record<string, { inVoice: boolean; muted: boolean; deafened: boolean }> = {};
    this.remoteVoiceStates.forEach((state, peerId) => {
      snapshot[peerId] = { ...state };
    });
    const now = Date.now();
    for (const peerId of this.host.mesh.indirectPeerReports.keys()) {
      if (snapshot[peerId]) continue;
      const report = this.host.mesh.visibleReport(peerId, now);
      if (report?.inVoice) {
        snapshot[peerId] = {
          inVoice: true,
          muted: report.muted,
          deafened: report.deafened,
        };
      }
    }
    this.host.callbacks.onVoiceStateUpdate(snapshot);
  }

  public syncVoiceWithPeer(peerId: string): void {
    if (!this.host.room || this.host.previewOnly) return;
    if (!this.host.peerTracker.isVerified(peerId) || !this.host.isLivePeerTarget(peerId)) return;
    if (!this.session.mayExchange(peerId)) return;
    if (this.localVoiceState.inVoice) {
      try {
        this.host.voiceAction?.send(this.buildVoiceStatePayload(), { target: peerId });
      } catch {}
      if (this.localVoiceStream) {
        this.sendVoiceStreamToPeer(peerId);
      }
    }
  }

  public removeVoiceDispatchFromPeer(peerId: string): void {
    const dispatched = this.voiceDispatches.get(peerId);
    if (!dispatched) return;
    this.voiceDispatches.delete(peerId);
    if (this.host.room === dispatched.room) {
      try {
        this.host.room.removeStream?.(dispatched.stream, { target: peerId });
        for (const track of dispatched.stream.getTracks()) {
          this.host.room.removeTrack?.(track, { target: peerId });
        }
      } catch {}
    }
  }

  public sendVoiceStreamToPeer(peerId: string, recovery = false): void {
    const room = this.host.room;
    const stream = this.localVoiceStream;
    if (!room || !stream || !this.localVoiceState.inVoice) return;
    if (!this.host.peerTracker.isVerified(peerId) || !this.host.isLivePeerTarget(peerId)) return;
    if (!this.session.mayExchange(peerId)) return;
    const liveTracks = stream.getAudioTracks().filter((track) => track.readyState !== 'ended');
    if (liveTracks.length === 0) return;

    const existing = this.voiceDispatches.get(peerId);
    if (!recovery && existing && existing.room === room && existing.stream === stream) return;
    this.voiceDispatches.set(peerId, { room, stream });

    const peers = room.getPeers?.() || {};
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const peerObj: any = peers[peerId];
    const pc: RTCPeerConnection | undefined = peerObj?.connection || peerObj?.pc || peerObj;
    if (pc) {
      MediaCoordinator.patchPeerConnectionSdp(pc);
    }

    const senderAlreadyPresent = Boolean(
      pc &&
      typeof pc.getSenders === 'function' &&
      liveTracks.some((track) => pc.getSenders().some((s) => s.track === track)),
    );
    logDiagnostic('INFO', 'voice.p2p', 'Dispatching local voice stream to peer', {
      peer: peerId.slice(0, 6),
      recovery,
      senderAlreadyPresent,
      signaling: pc?.signalingState,
      trackId: liveTracks[0]?.id?.slice(0, 8),
    });

    const metadata = { kind: 'voice', id: 'voice' };
    const operations: Promise<unknown>[] = [];
    try {
      if (typeof room.addTrack === 'function') {
        for (const track of liveTracks) {
          for (const op of room.addTrack(track, stream, { target: peerId, metadata }) || []) {
            operations.push(
              Promise.resolve(op).catch((err) => {
                if (this.voiceDispatches.get(peerId)?.stream === stream) {
                  this.voiceDispatches.delete(peerId);
                }
                console.warn('[Voice] Track dispatch failed:', peerId, err);
              }),
            );
          }
        }
      } else if (typeof room.addStream === 'function') {
        for (const op of room.addStream(stream, { target: peerId, metadata }) || []) {
          operations.push(
            Promise.resolve(op).catch((err) => {
              if (this.voiceDispatches.get(peerId)?.stream === stream) {
                this.voiceDispatches.delete(peerId);
              }
              console.warn('[Voice] Stream dispatch failed:', peerId, err);
            }),
          );
        }
      }
      if (recovery && typeof room.renegotiate === 'function') {
        void Promise.allSettled(operations).then(() => {
          if (this.host.room === room && this.localVoiceStream === stream && this.localVoiceState.inVoice) {
            for (const pending of room.renegotiate(peerId) || []) {
              void Promise.resolve(pending).catch(() => {});
            }
          }
        });
      }
    } catch (err) {
      if (this.voiceDispatches.get(peerId)?.stream === stream) {
        this.voiceDispatches.delete(peerId);
      }
      console.warn('[Voice] Failed to dispatch voice stream to peer:', peerId, err);
    }
  }

  public setLocalVoiceState(
    state: { inVoice: boolean; muted: boolean; deafened: boolean },
    stream?: MediaStream | null,
  ): void {
    const previousStream = this.localVoiceStream;
    this.localVoiceState = {
      inVoice: Boolean(state.inVoice),
      muted: Boolean(state.muted),
      deafened: Boolean(state.deafened),
    };
    if (stream !== undefined) {
      this.localVoiceStream = stream;
    }
    if (!this.localVoiceState.inVoice) {
      this.localVoiceStream = null;
    }

    if (previousStream && (!this.localVoiceStream || previousStream !== this.localVoiceStream)) {
      for (const peerId of Array.from(this.voiceDispatches.keys())) {
        this.removeVoiceDispatchFromPeer(peerId);
      }
    }

    if (this.host.room && !this.host.previewOnly) {
      this.host.sendRoomAction(this.host.voiceAction, this.buildVoiceStatePayload());
      if (this.localVoiceState.inVoice && this.localVoiceStream) {
        for (const peerId of this.host.admittedTargets()) {
          this.sendVoiceStreamToPeer(peerId);
        }
      }
    }
  }

  public getRemoteVoiceStreams(): ReadonlyMap<string, MediaStream> {
    return this.remoteVoiceStreams;
  }

  /** Handles `voice_state_v1`: a peer's voice state and the voice track it announces. */
  public receiveState(data: unknown, peerId: string): void {
    if (!data || typeof data !== 'object') return;
    const payload = data as Record<string, unknown>;
    if (
      typeof payload.inVoice !== 'boolean' ||
      typeof payload.muted !== 'boolean' ||
      typeof payload.deafened !== 'boolean'
    ) {
      return;
    }
    const requestVoice = payload.requestVoice === true;
    const trackId =
      typeof payload.trackId === 'string' && payload.trackId.length > 0 && payload.trackId.length <= 128
        ? payload.trackId
        : undefined;
    const state = {
      inVoice: payload.inVoice,
      muted: payload.muted,
      deafened: payload.deafened,
    };
    const prev = this.remoteVoiceStates.get(peerId);
    const stateChanged =
      !prev || prev.inVoice !== state.inVoice || prev.muted !== state.muted || prev.deafened !== state.deafened;
    this.remoteVoiceStates.set(peerId, state);
    if (state.inVoice) {
      if (trackId) {
        this.remoteVoiceTrackIds.set(peerId, trackId);
      }
      if (this.localVoiceState.inVoice && this.localVoiceStream) {
        this.sendVoiceStreamToPeer(peerId, requestVoice);
      }
      if (!state.muted && !this.hasLiveRemoteVoiceStream(peerId)) {
        if (!this.recoverVoiceFromReceivers(peerId)) {
          this.scheduleVoiceStreamRecovery(peerId);
        }
      } else {
        this.clearVoiceRecovery(peerId);
      }
    } else {
      this.clearVoiceRecovery(peerId);
      this.remoteVoiceTrackIds.delete(peerId);
      this.lastVoiceRecoveryRequest.delete(peerId);
      this.pendingVoiceStreams.delete(peerId);
      if (this.remoteVoiceStreams.has(peerId)) {
        this.remoteVoiceStreams.delete(peerId);
        this.host.callbacks?.onRemoteVoiceStream?.(peerId, null);
      }
      this.removeVoiceDispatchFromPeer(peerId);
    }
    if (stateChanged) {
      this.notifyVoiceStatesUpdate();
    }
  }

  /** Forgets a departed peer's voice state, stream and pending recovery. */
  public removePeer(peerId: string): boolean {
    this.removeVoiceDispatchFromPeer(peerId);
    this.clearVoiceRecovery(peerId);
    this.remoteVoiceTrackIds.delete(peerId);
    this.lastVoiceRecoveryRequest.delete(peerId);
    this.pendingVoiceStreams.delete(peerId);
    if (this.remoteVoiceStreams.has(peerId)) {
      this.remoteVoiceStreams.delete(peerId);
      this.host.callbacks?.onRemoteVoiceStream?.(peerId, null);
    }
    return this.remoteVoiceStates.delete(peerId);
  }

  public clear(): void {
    this.clearVoiceRecovery();
    this.remoteVoiceTrackIds.clear();
    this.lastVoiceRecoveryRequest.clear();
    this.pendingVoiceStreams.clear();
    this.remoteVoiceStates.clear();
    this.remoteVoiceStreams.clear();
    this.voiceDispatches.clear();
  }
}
