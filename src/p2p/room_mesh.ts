import { selfId } from '@trystero-p2p/core';
import type { PeerAuthenticator } from '../core/network/peer_auth.ts';
import type { AppPlatform } from '../core/types.ts';
import type { PeerTracker } from './peer_tracker.ts';
import type { PreviewPerson } from './room_peer_verification.ts';
import type { RoomSession } from './room_session.ts';

/** One roster entry of a `peer_exchange` packet. */
export interface PeerExchangeItem {
  peerId: string;
  username: string;
  isStreaming: boolean;
  isCreator: boolean;
  joinedAt: number;
  platform?: AppPlatform;
  publicKey?: string;
  inVoice?: boolean;
  voiceMuted?: boolean;
  voiceDeafened?: boolean;
}

/** A peer this client knows only through others' rosters or the mesh relay. */
export interface IndirectPeerReport {
  publicKey?: string;
  username: string;
  platform: AppPlatform;
  joinedAt: number;
  inVoice: boolean;
  muted: boolean;
  deafened: boolean;
  seenAt: number;
  reporters: Set<string>;
  wasIndirectBeforeJoin?: boolean;
  verifiedByPreview?: boolean;
  directHandshakingUntil?: number;
}

export interface MeshRelayPacket {
  target: string;
  origin: string;
  kind: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  payload: any;
  action?: string;
}

/** A Trystero action as used for room-control packets. */
interface ControlAction {
  send(data: unknown, options?: { target: string }): Promise<unknown> | unknown;
}

/** The Trystero room's mesh signaling entry points (WebRTC offers relayed through peers). */
interface MeshSignalingRoom {
  initiateMeshSignaling?(
    peerId: string,
    send: (destPeerId: string, payloadJson: string) => void,
  ): Promise<unknown> | unknown;
  receiveMeshSignaling?(
    peerId: string,
    payload: string,
    reply: (destPeerId: string, replyJson: string) => void,
  ): Promise<unknown> | unknown;
}

/** What the mesh needs from the room manager. */
export interface RoomMeshHost {
  readonly username: string;
  readonly isCreator: boolean;
  readonly myJoinedAt: number;
  readonly previewOnly: boolean;
  readonly chatAuth: PeerAuthenticator | null;
  readonly peerTracker: PeerTracker;
  readonly room: MeshSignalingRoom | null;
  readonly meshRelayAction: ControlAction | null;
  hasLocalStream(): boolean;
  hasAnnounced(peerId: string): boolean;
  isLivePeerTarget(peerId: string): boolean;
  sendStreamToPeer(peerId: string, recovery?: boolean): void;
  /** Delivers an action relayed by an indirect peer as if it came directly. */
  handleRelayedAction(
    action: string | undefined,
    payload: unknown,
    originPeerId: string,
    intermediaryPeerId: string,
  ): void;
  /** Re-announces on the signaling topic so the broker pairs this client with a peer. */
  reannounce(peerId: string): void;
  notifyPeersUpdate(): void;
  notifyStreamsUpdate(): void;
  notifyVoiceStatesUpdate(): void;
}

const MAX_INDIRECT_REPORTS = 64;

/**
 * The room mesh beyond direct edges: peers learned from `peer_exchange` rosters and signed
 * previews, which intermediary reaches them, `mesh_relay` hello/ack bridging with relayed
 * WebRTC signaling, and action forwarding to peers without a direct connection yet.
 */
export class RoomMesh {
  /** Indirect peers by id, with who reported them; bounded to 64. */
  public readonly indirectPeerReports = new Map<string, IndirectPeerReport>();
  /** The direct peer that relays to each indirect peer. */
  public readonly rumorIntermediaries = new Map<string, string>();
  public readonly lastBridgeAttempts = new Map<string, number>();
  private readonly session: RoomSession;
  private readonly host: RoomMeshHost;

  constructor(session: RoomSession, host: RoomMeshHost) {
    this.session = session;
    this.host = host;
  }

  public canTrackRumor(peerId: string): boolean {
    return (
      this.host.peerTracker.isVerified(peerId) ||
      this.host.peerTracker.getPendingRumors().includes(peerId) ||
      this.host.peerTracker.getPendingRumors().length < 64
    );
  }

  public seedFromPreview(responders: ReadonlyMap<string, PreviewPerson[]>): void {
    const now = Date.now();
    for (const [responderId, list] of responders) {
      for (const person of list) {
        if (!person.id || person.id === selfId || this.host.peerTracker.isVerified(person.id)) continue;
        if (!this.indirectPeerReports.has(person.id) && this.indirectPeerReports.size >= MAX_INDIRECT_REPORTS) continue;
        const prev = this.indirectPeerReports.get(person.id);
        const reporters = prev?.reporters ?? new Set<string>();
        reporters.add(responderId);
        this.indirectPeerReports.set(person.id, {
          publicKey: prev?.publicKey ?? this.host.chatAuth?.getKnownKey(person.id),
          username: person.username || prev?.username || `Participante (${person.id.slice(0, 4)})`,
          platform: prev?.platform ?? this.host.peerTracker.getPlatform(person.id) ?? 'desktop',
          joinedAt: prev?.joinedAt ?? this.host.peerTracker.getJoinedAt(person.id) ?? now,
          inVoice: prev?.inVoice ?? false,
          muted: prev?.muted ?? false,
          deafened: prev?.deafened ?? false,
          seenAt: now,
          reporters,
          wasIndirectBeforeJoin: true,
          verifiedByPreview: true,
          directHandshakingUntil: prev?.directHandshakingUntil,
        });
        this.rumorIntermediaries.set(person.id, responderId);
        this.host.peerTracker.receivePeerExchange(person.id, false, person.username);
        if (this.host.peerTracker.isVerified(responderId)) {
          this.bridge(person.id, responderId, person.username);
        }
      }
    }
  }

  public bridge(targetPeerId: string, intermediaryPeerId: string, targetUsername?: string): void {
    if (
      !targetPeerId ||
      targetPeerId === selfId ||
      targetPeerId === this.host.username ||
      targetPeerId === 'local' ||
      this.host.peerTracker.isVerified(targetPeerId)
    ) {
      return;
    }

    const now = Date.now();
    const lastAttempt = this.lastBridgeAttempts.get(targetPeerId) || 0;
    if (now - lastAttempt < 2500) {
      return;
    }
    this.lastBridgeAttempts.set(targetPeerId, now);

    console.log(`[P2P/Mesh] Bridging indirect peer ${targetPeerId} via intermediary ${intermediaryPeerId}`);

    // Proactively re-announce on signaling broker targeting the indirect peer
    this.host.reannounce(targetPeerId);

    if (this.host.meshRelayAction) {
      try {
        this.host.meshRelayAction?.send(
          {
            target: targetPeerId,
            origin: selfId,
            kind: 'mesh_hello',
            payload: {
              username: this.host.username,
              isCreator: this.host.isCreator,
              joinedAt: this.host.myJoinedAt,
              isStreaming: this.host.hasLocalStream(),
              publicKey: this.host.chatAuth?.publicKey,
              targetUsername,
            },
          },
          { target: intermediaryPeerId },
        );
      } catch (err) {
        console.warn(`[P2P/Mesh] Failed to send mesh_hello to ${targetPeerId}:`, err);
      }
      void this.host.room?.initiateMeshSignaling?.(targetPeerId, (destPeerId: string, payloadJson: string) => {
        this.sendWebRtcSignal(destPeerId, intermediaryPeerId, payloadJson);
      });
    }
  }

  public sendWebRtcSignal(targetPeerId: string, preferredIntermediary: string | undefined, signalJson: string): void {
    if (!this.host.meshRelayAction || typeof signalJson !== 'string' || signalJson.length > 24_000) return;
    const intermediary =
      preferredIntermediary &&
      this.host.peerTracker.isVerified(preferredIntermediary) &&
      this.host.isLivePeerTarget(preferredIntermediary)
        ? preferredIntermediary
        : this.rumorIntermediaries.get(targetPeerId);
    if (!intermediary || !this.host.peerTracker.isVerified(intermediary) || !this.host.isLivePeerTarget(intermediary))
      return;
    try {
      this.host.meshRelayAction?.send(
        { target: targetPeerId, origin: selfId, kind: 'webrtc_signal', payload: signalJson },
        { target: intermediary },
      );
    } catch {}
  }

  public visibleReport(peerId: string, now = Date.now()): IndirectPeerReport | null {
    if (this.host.previewOnly) return null;
    if (this.session.authority && !this.session.localAdmitted) return null;
    const report = this.indirectPeerReports.get(peerId);
    if (!report || now - report.seenAt > 15_000) return null;
    if (this.host.peerTracker.isVerified(peerId)) {
      if (
        !report.wasIndirectBeforeJoin ||
        this.host.hasAnnounced(peerId) ||
        report.directHandshakingUntil === undefined ||
        now >= report.directHandshakingUntil
      ) {
        return null;
      }
    }
    if (this.session.authority) {
      const candidateKey = report.publicKey ?? this.host.chatAuth?.getKnownKey(peerId);
      if (candidateKey && this.session.roles.bannedKeys.has(candidateKey)) return null;
      const admittedKey =
        this.session.admittedPeers.get(peerId) ??
        this.session.roles.adminAdmissions.get(peerId)?.targetKey ??
        (candidateKey &&
        (candidateKey === this.session.authority.currentKey || this.session.roles.hasAdminGrant(candidateKey))
          ? candidateKey
          : undefined);
      if (admittedKey) {
        if (this.session.roles.bannedKeys.has(admittedKey)) return null;
        if (candidateKey && candidateKey !== admittedKey) return null;
        return report;
      }
      if (!report.verifiedByPreview) return null;
    }
    return report;
  }

  /** Forwards a room action to relayed (not yet direct) peers through their intermediaries. */
  public relayAction(actionName: string, data: unknown): void {
    if (!this.host.meshRelayAction) return;
    for (const [indirectPeerId, intermediaryPeerId] of this.rumorIntermediaries) {
      if (
        this.host.peerTracker.isRelayed(indirectPeerId) &&
        this.host.peerTracker.directConnectedPeers.has(intermediaryPeerId) &&
        this.host.isLivePeerTarget(intermediaryPeerId)
      ) {
        try {
          this.host.meshRelayAction?.send(
            { target: indirectPeerId, origin: selfId, kind: 'action_relay', action: actionName, payload: data },
            { target: intermediaryPeerId },
          );
        } catch {}
      }
    }
  }

  /** Handles `peer_exchange` rosters: records indirect peers and bridges to unknown ones. */
  public receiveExchange(peers: PeerExchangeItem[], peerId: string): void {
    let hasNewRumors = false;
    let indirectVoiceChanged = false;
    const now = Date.now();
    const reportedBySender = new Set<string>();
    peers.forEach((p) => {
      if (
        p &&
        typeof p.peerId === 'string' &&
        p.peerId.length > 0 &&
        p.peerId.length <= 80 &&
        p.peerId !== selfId &&
        this.canTrackRumor(p.peerId)
      ) {
        reportedBySender.add(p.peerId);
        const isDirect = this.host.peerTracker.isVerified(p.peerId);
        const peerPlatform: AppPlatform =
          p.platform === 'web' || p.platform === 'desktop' || p.platform === 'mobile' ? p.platform : 'desktop';
        const cleanName = typeof p.username === 'string' ? p.username.trim().slice(0, 80) : '';
        const validKey =
          typeof p.publicKey === 'string' && /^04[0-9a-f]{128}$/.test(p.publicKey) ? p.publicKey : undefined;
        if (
          !isDirect &&
          cleanName &&
          (this.indirectPeerReports.has(p.peerId) || this.indirectPeerReports.size < MAX_INDIRECT_REPORTS)
        ) {
          const prevReport = this.indirectPeerReports.get(p.peerId);
          const nextInVoice = Boolean(p.inVoice);
          const nextMuted = Boolean(p.voiceMuted);
          const nextDeafened = Boolean(p.voiceDeafened);
          if (
            !prevReport ||
            prevReport.inVoice !== nextInVoice ||
            prevReport.muted !== nextMuted ||
            prevReport.deafened !== nextDeafened
          ) {
            indirectVoiceChanged = true;
          }
          if (
            !prevReport ||
            prevReport.username !== cleanName ||
            prevReport.publicKey !== (validKey ?? prevReport.publicKey)
          ) {
            hasNewRumors = true;
          }
          const reporters = prevReport?.reporters ?? new Set<string>();
          reporters.add(peerId);
          this.indirectPeerReports.set(p.peerId, {
            publicKey: validKey ?? prevReport?.publicKey,
            username: cleanName,
            platform: peerPlatform,
            joinedAt: Number.isFinite(p.joinedAt) ? p.joinedAt : (prevReport?.joinedAt ?? now),
            inVoice: nextInVoice,
            muted: nextMuted,
            deafened: nextDeafened,
            seenAt: now,
            reporters,
            wasIndirectBeforeJoin: true,
            verifiedByPreview: prevReport?.verifiedByPreview,
            directHandshakingUntil: prevReport?.directHandshakingUntil,
          });
        }
        if (isDirect) return;
        if (!isDirect) {
          this.rumorIntermediaries.set(p.peerId, peerId);
          hasNewRumors = true;
        }
        this.host.peerTracker.receivePeerExchange(
          p.peerId,
          false,
          cleanName || undefined,
          undefined,
          undefined,
          peerPlatform,
        );

        // If peer is not yet directly connected to us, bridge via intermediary peer
        if (!isDirect && !this.host.peerTracker.isVerified(p.peerId)) {
          this.bridge(p.peerId, peerId, p.username);
        }
      }
    });
    for (const [indirectId, report] of this.indirectPeerReports) {
      if (!reportedBySender.has(indirectId) && report.reporters.delete(peerId)) {
        if (report.reporters.size === 0 && !this.host.peerTracker.isVerified(indirectId)) {
          this.indirectPeerReports.delete(indirectId);
          this.host.peerTracker.unverifiedRumors.delete(indirectId);
          hasNewRumors = true;
          if (report.inVoice) indirectVoiceChanged = true;
        }
      }
    }

    if (hasNewRumors) {
      this.host.notifyPeersUpdate();
      this.host.notifyStreamsUpdate();
    }
    if (indirectVoiceChanged || hasNewRumors) {
      this.host.notifyVoiceStatesUpdate();
    }
  }

  /** Handles `mesh_relay`: hello/ack bridging, relayed WebRTC signaling and forwarded actions. */
  public receiveRelay(data: MeshRelayPacket, peerId: string): void {
    if (
      !data ||
      typeof data.origin !== 'string' ||
      !data.origin ||
      data.origin.length > 80 ||
      typeof data.target !== 'string' ||
      data.target.length > 80
    )
      return;
    if (data.origin === selfId || !this.canTrackRumor(data.origin)) return;
    this.host.peerTracker.touchPeer(peerId);

    if (data.target === selfId || data.target === 'all') {
      if (data.kind === 'mesh_hello') {
        console.log(`[P2P/Mesh] Received mesh_hello from indirect peer ${data.origin}`);
        const p = data.payload || {};
        this.rumorIntermediaries.set(data.origin, peerId);
        this.host.peerTracker.receivePeerExchange(
          data.origin,
          false,
          typeof p.username === 'string' ? p.username.slice(0, 80) : undefined,
        );

        this.recordKeyedPeer(data.origin, peerId, p);
        this.host.peerTracker.setPeerRelayed(data.origin, true);
        this.host.notifyPeersUpdate();
        this.host.notifyStreamsUpdate();

        // Reply with mesh_ack back through the intermediary
        if (this.host.meshRelayAction) {
          try {
            this.host.meshRelayAction?.send(
              {
                target: data.origin,
                origin: selfId,
                kind: 'mesh_ack',
                payload: {
                  username: this.host.username,
                  isCreator: this.host.isCreator,
                  joinedAt: this.host.myJoinedAt,
                  isStreaming: this.host.hasLocalStream(),
                  publicKey: this.host.chatAuth?.publicKey,
                },
              },
              { target: peerId },
            );
          } catch {}
          void this.host.room?.initiateMeshSignaling?.(data.origin, (destPeerId: string, payloadJson: string) => {
            this.sendWebRtcSignal(destPeerId, peerId, payloadJson);
          });
        }

        // Force signaling re-announcement on the broker to immediately pair the indirect peers!
        this.host.reannounce(data.origin);
      } else if (data.kind === 'mesh_ack') {
        console.log(`[P2P/Mesh] Received mesh_ack from indirect peer ${data.origin}`);
        const p = data.payload || {};
        this.rumorIntermediaries.set(data.origin, peerId);
        this.host.peerTracker.receivePeerExchange(
          data.origin,
          false,
          typeof p.username === 'string' ? p.username.slice(0, 80) : undefined,
        );
        this.recordKeyedPeer(data.origin, peerId, p);
        this.host.peerTracker.setPeerRelayed(data.origin, true);
        this.host.notifyPeersUpdate();
        this.host.notifyStreamsUpdate();
        void this.host.room?.initiateMeshSignaling?.(data.origin, (destPeerId: string, payloadJson: string) => {
          this.sendWebRtcSignal(destPeerId, peerId, payloadJson);
        });

        // Force signaling re-announcement on the broker
        this.host.reannounce(data.origin);
      } else if (
        data.kind === 'webrtc_signal' &&
        data.target === selfId &&
        typeof data.payload === 'string' &&
        data.payload.length <= 24_000
      ) {
        if (!this.host.peerTracker.isVerified(data.origin)) {
          this.rumorIntermediaries.set(data.origin, peerId);
        }
        void this.host.room?.receiveMeshSignaling?.(
          data.origin,
          data.payload,
          (destPeerId: string, replyJson: string) => {
            this.sendWebRtcSignal(destPeerId, peerId, replyJson);
          },
        );
      } else if (data.kind === 'peer_leave' && !this.host.peerTracker.isVerified(data.origin)) {
        const removedIndirect = this.indirectPeerReports.delete(data.origin);
        this.host.peerTracker.unverifiedRumors.delete(data.origin);
        this.rumorIntermediaries.delete(data.origin);
        if (removedIndirect) {
          this.host.notifyPeersUpdate();
          this.host.notifyStreamsUpdate();
          this.host.notifyVoiceStatesUpdate();
        }
      } else if (data.kind === 'action_relay') {
        this.host.handleRelayedAction(data.action, data.payload, data.origin, peerId);
      } else if (data.kind === 'stream_req' && data.origin === peerId && this.host.hasLocalStream()) {
        this.host.sendStreamToPeer(data.origin, true);
      }
    } else if (
      data.target &&
      data.origin === peerId &&
      (this.host.peerTracker.hasPeer(data.target) || this.session.isAdmittedPeer(data.target)) &&
      this.host.isLivePeerTarget(data.target)
    ) {
      try {
        this.host.meshRelayAction?.send(data, { target: data.target });
      } catch {}
    }
  }

  /** Pins the signing key announced in a mesh hello/ack and records the sender as an indirect peer. */
  private recordKeyedPeer(
    origin: string,
    reporterId: string,
    p: { publicKey?: unknown; username?: unknown; joinedAt?: unknown },
  ): void {
    if (typeof p.publicKey !== 'string' || !/^04[0-9a-f]{128}$/.test(p.publicKey)) return;
    this.host.chatAuth?.pinDirect(origin, p.publicKey);
    if (
      this.host.peerTracker.isVerified(origin) ||
      (!this.indirectPeerReports.has(origin) && this.indirectPeerReports.size >= MAX_INDIRECT_REPORTS)
    )
      return;
    const prev = this.indirectPeerReports.get(origin);
    const reporters = prev?.reporters ?? new Set<string>();
    reporters.add(reporterId);
    const uname = (typeof p.username === 'string' && p.username.trim().slice(0, 80)) || prev?.username || '';
    if (!uname) return;
    this.indirectPeerReports.set(origin, {
      publicKey: p.publicKey,
      username: uname,
      platform: prev?.platform ?? 'desktop',
      joinedAt:
        typeof p.joinedAt === 'number' && Number.isFinite(p.joinedAt) ? p.joinedAt : (prev?.joinedAt ?? Date.now()),
      inVoice: prev?.inVoice ?? false,
      muted: prev?.muted ?? false,
      deafened: prev?.deafened ?? false,
      seenAt: Date.now(),
      reporters,
      wasIndirectBeforeJoin: true,
      verifiedByPreview: prev?.verifiedByPreview,
      directHandshakingUntil: prev?.directHandshakingUntil,
    });
  }

  public removePeer(peerId: string): void {
    this.lastBridgeAttempts.delete(peerId);
    this.rumorIntermediaries.delete(peerId);
  }

  public clear(): void {
    this.indirectPeerReports.clear();
    this.lastBridgeAttempts.clear();
    this.rumorIntermediaries.clear();
  }
}
