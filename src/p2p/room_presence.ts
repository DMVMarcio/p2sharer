import { IROH_FILE_CAPABILITY } from '../core/chat/chat_file_iroh.ts';
import { normalizeNicknameStyle, type NicknameStyle } from '../core/profile/nickname_style.ts';
import type { AppPlatform, PeerInfo } from '../core/types.ts';
import type { PeerTracker } from './peer_tracker.ts';
import type { PeerExchangeItem } from './room_mesh.ts';
import type { RoomSession } from './room_session.ts';

/** After entering, peers take this long to connect; until then they count as already present. */
const ENTRY_SETTLE_MS = 15_000;

export interface PresencePacket {
  username: string;
  nicknameStyle?: unknown;
  isCreator?: boolean;
  isStreaming?: boolean;
  joinedAt?: number;
  watching?: unknown;
  watchRevision?: unknown;
  platform?: unknown;
  videoCodecs?: unknown;
  transports?: unknown;
}

/** A Trystero action as used for room packets. */
interface ControlAction {
  send(data: unknown, options?: { target: string }): Promise<unknown> | unknown;
}

interface PresenceCallbacks {
  onStatusChange(status: string): void;
  onPeerJoined?(peer: PeerInfo, existedBeforeJoin: boolean): void;
  onStreamStarted?(peerId: string, username: string, isLocal: boolean): void;
  onStreamStopped?(peerId: string, username: string, isLocal: boolean, stillStreaming: boolean): void;
}

/** What presence handling needs from the room manager. */
export interface RoomPresenceHost {
  readonly previewOnly: boolean;
  readonly isCreator: boolean;
  /** When this client entered the room (admitted, if the room requires it); 0 while waiting. */
  enteredAt(): number;
  readonly peerTracker: PeerTracker;
  readonly callbacks: PresenceCallbacks | null;
  readonly historyAction: ControlAction | null;
  readonly presenceAction: ControlAction | null;
  readonly pexAction: ControlAction | null;
  buildPresencePayload(): unknown;
  getPeersPayload(): PeerExchangeItem[];
  admittedTargets(): string[];
  isLivePeerTarget(peerId: string): boolean;
  publishMediaManifest(target: string): void;
  syncVoiceWithPeer(peerId: string): void;
  hasLocalStream(): boolean;
  hasRemoteStream(peerId: string): boolean;
  dropRemoteStream(peerId: string): void;
  sendStreamToPeer(peerId: string): void;
  requestStreamFromPeer(peerId: string): void;
  endWatches(broadcasterId: string): void;
  applyWatchSnapshot(peerId: string, watching: unknown, revision: unknown): void;
  /** A peer announced presence directly, so it is no longer an indirect report. */
  forgetIndirect(peerId: string): void;
  reportConnectedStatus(): void;
  notifyPeersUpdate(): void;
  notifyStreamsUpdate(): void;
}

/**
 * Peers' self-announced presence (name, nickname style, role, platform, receive codecs,
 * transports, streaming and watch state) and the "joined" notices, which separate people
 * already in the room from newcomers using the first `peer_exchange` roster.
 */
export class RoomPresence {
  public readonly peerNicknameStyles = new Map<string, NicknameStyle>();
  public readonly peerVideoCodecs = new Map<string, string[]>();
  public readonly peerTransports = new Map<string, Set<string>>();
  /** Names peers announced; a peer counts as present only after announcing. */
  public readonly announcedPeerNames = new Map<string, string>();
  public readonly existingAtJoinIds = new Set<string>();
  public readonly pendingJoinNotices = new Map<string, PeerInfo>();
  public initialRosterReceived = false;
  private rosterReceivedAt = 0;
  private readonly session: RoomSession;
  private readonly host: RoomPresenceHost;

  constructor(session: RoomSession, host: RoomPresenceHost) {
    this.session = session;
    this.host = host;
  }

  public reportPeerJoined(peer: PeerInfo): void {
    if (this.host.isCreator) {
      // The host receives no roster; an older entry met while still connecting was already here.
      const enteredAt = this.host.enteredAt();
      const settling = Date.now() - enteredAt < ENTRY_SETTLE_MS;
      this.host.callbacks?.onPeerJoined?.(peer, settling && peer.joinedAt < enteredAt);
      return;
    }
    if (!this.initialRosterReceived && !this.isNewcomer(peer.joinedAt)) {
      this.pendingJoinNotices.set(peer.id, peer);
      return;
    }
    this.host.callbacks?.onPeerJoined?.(peer, this.existingAtJoinIds.has(peer.id));
  }

  /** True when a peer entered after this client had already settled in the room. */
  private isNewcomer(joinedAt: number | undefined): boolean {
    const enteredAt = this.host.enteredAt();
    return enteredAt > 0 && Date.now() - enteredAt >= ENTRY_SETTLE_MS && joinedAt !== undefined && joinedAt > enteredAt;
  }

  /**
   * Records who was already in the room from the `peer_exchange` rosters received while entering.
   * Rosters repeat for the whole session and soon list newcomers, so later ones say nothing about it.
   */
  public receiveRoster(peers: PeerExchangeItem[], senderId: string): void {
    if (!this.host.isCreator) {
      if (!this.initialRosterReceived) this.rosterReceivedAt = Date.now();
      else if (Date.now() - this.rosterReceivedAt >= ENTRY_SETTLE_MS) return;
      // The entry time is only known once the sender announced its presence.
      const senderIsNew =
        this.announcedPeerNames.has(senderId) && this.isNewcomer(this.host.peerTracker.getJoinedAt(senderId));
      if (!senderIsNew) this.existingAtJoinIds.add(senderId);
      peers.forEach((peer) => {
        if (typeof peer?.peerId !== 'string' || peer.peerId.length > 80 || this.isNewcomer(peer.joinedAt)) return;
        this.existingAtJoinIds.add(peer.peerId);
      });
      if (!this.initialRosterReceived) {
        this.initialRosterReceived = true;
        this.pendingJoinNotices.forEach((peer) => {
          this.existingAtJoinIds.add(peer.id);
          this.host.callbacks?.onPeerJoined?.(peer, true);
        });
        this.pendingJoinNotices.clear();
      }
    }
  }

  /** Handles `presence`: name, role, platform, codecs, streaming and watch state of a peer. */
  public receive(data: PresencePacket, peerId: string): void {
    if (
      !data ||
      typeof data.username !== 'string' ||
      data.username.length > 80 ||
      (data.joinedAt !== undefined && !Number.isFinite(data.joinedAt)) ||
      (data.isCreator !== undefined && typeof data.isCreator !== 'boolean') ||
      (data.isStreaming !== undefined && typeof data.isStreaming !== 'boolean')
    )
      return;
    this.peerNicknameStyles.set(peerId, normalizeNicknameStyle(data.nicknameStyle));
    if (Array.isArray(data.videoCodecs)) {
      const sanitized = data.videoCodecs
        .filter((c: unknown): c is string => c === 'h264' || c === 'hevc' || c === 'av1')
        .slice(0, 4);
      if (sanitized.length > 0) this.peerVideoCodecs.set(peerId, sanitized);
    }
    if (Array.isArray(data.transports)) {
      this.peerTransports.set(
        peerId,
        new Set(data.transports.filter((t: unknown): t is string => t === IROH_FILE_CAPABILITY).slice(0, 4)),
      );
    }
    this.host.peerTracker.touchPeer(peerId);

    const platform: AppPlatform =
      data.platform === 'web' || data.platform === 'desktop' || data.platform === 'mobile' ? data.platform : 'desktop';

    const suppliedName = typeof data.username === 'string' ? data.username.trim() : '';
    const newName = suppliedName || this.host.peerTracker.getUsername(peerId) || `Usuário (${peerId.slice(0, 4)})`;
    this.host.peerTracker.addPeer(
      peerId,
      newName,
      this.session.authority ? this.session.authority.isPeerHost(peerId) : Boolean(data.isCreator),
      data.joinedAt,
      platform,
    );

    const alreadyAnnounced = this.announcedPeerNames.has(peerId);
    if (suppliedName) {
      this.announcedPeerNames.set(peerId, suppliedName);
      this.host.forgetIndirect(peerId);
      if (!alreadyAnnounced) {
        this.reportPeerJoined({
          id: peerId,
          username: suppliedName,
          connectionState: 'connected',
          joinedAt: this.host.peerTracker.getJoinedAt(peerId) || Date.now(),
          isCreator: this.session.authority ? this.session.authority.isPeerHost(peerId) : Boolean(data.isCreator),
          platform,
        });
        // A signed history may arrive before the sender's role/name presence.
        // Retry after identity metadata is pinned so claims can be validated.
        try {
          this.host.historyAction?.send({ request: true }, { target: peerId });
        } catch {}
        // Reply once with our own presence/media/voice so a newcomer whose admission
        // finished milliseconds after our initial announce sees us immediately without
        // waiting for the 2-second heartbeat.
        if (!this.host.previewOnly && this.host.isLivePeerTarget(peerId) && this.session.mayExchange(peerId)) {
          try {
            this.host.presenceAction?.send(this.host.buildPresencePayload(), { target: peerId });
          } catch {}
          this.host.publishMediaManifest(peerId);
          this.host.syncVoiceWithPeer(peerId);
          for (const otherPeer of this.host.admittedTargets()) {
            if (otherPeer !== peerId) {
              try {
                this.host.pexAction?.send({ peers: this.host.getPeersPayload() }, { target: otherPeer });
              } catch {}
            }
          }
        }
      }
    }

    const wasStreaming = this.host.peerTracker.isStreaming(peerId);
    if (data.isStreaming) {
      this.host.peerTracker.setStreaming(peerId, true);
      // A first presence describes a transmission that was already live.
      if (!wasStreaming && alreadyAnnounced) {
        this.host.callbacks?.onStreamStarted?.(peerId, newName, false);
      }
    } else if (data.isStreaming === false) {
      this.host.peerTracker.setStreaming(peerId, false);
      this.host.dropRemoteStream(peerId);
      if (wasStreaming) {
        this.host.callbacks?.onStreamStopped?.(peerId, newName, false, false);
        this.host.endWatches(peerId);
      }
    }

    if (data.watching !== undefined) this.host.applyWatchSnapshot(peerId, data.watching, data.watchRevision);

    // If I am currently streaming, push stream to this peer on presence
    if (this.host.hasLocalStream()) {
      this.host.sendStreamToPeer(peerId);
    }

    // Proactive stream request for joining existing sessions:
    // If this peer is broadcasting and we do not have their stream yet, request it!
    if (data.isStreaming && !this.host.hasRemoteStream(peerId)) {
      this.host.requestStreamFromPeer(peerId);
    }

    this.host.notifyPeersUpdate();
    this.host.notifyStreamsUpdate();
    this.host.reportConnectedStatus();
  }

  public clear(): void {
    this.peerNicknameStyles.clear();
    this.announcedPeerNames.clear();
    this.existingAtJoinIds.clear();
    this.pendingJoinNotices.clear();
    this.initialRosterReceived = false;
  }
}
