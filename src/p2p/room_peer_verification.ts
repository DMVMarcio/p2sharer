import { selfId } from '@trystero-p2p/core';
import { logDiagnostic } from '../core/logger.ts';
import type { PeerAuthenticator } from '../core/network/peer_auth.ts';
import { profileImages } from '../core/profile/profile_image.ts';
import type { AdminAdmission, HostCommand } from '../core/room/room_authority.ts';
import { profileThumbnail, validRoomPreview, type RoomPreview } from '../core/room/room_preview.ts';
import type { PeerTracker } from './peer_tracker.ts';
import type { RoomAdministration } from './room_administration.ts';
import type { RoomAdmissionProtocol } from './room_admission.ts';
import type { RoomSession } from './room_session.ts';

/** A Trystero action as used for room-control packets. */
interface ControlAction {
  send(data: unknown, options?: { target: string }): Promise<unknown> | unknown;
}

export interface PreviewPacket {
  kind?: string;
  nonce?: string;
  preview?: unknown;
  signature?: string;
  membership?: HostCommand;
  adminMembership?: AdminAdmission;
  canAdmit?: boolean;
}

export interface IdentityPacket {
  kind?: string;
  nonce?: string;
  key?: string;
  signature?: string;
}

/** A participant listed by a verified member's signed preview. */
export interface PreviewPerson {
  id: string;
  username: string;
  color?: string;
}

/** What peer verification needs from the room manager. */
export interface RoomPeerVerificationHost {
  readonly roomId: string;
  readonly username: string;
  readonly previewOnly: boolean;
  /** True while the room is being left; no new previews are requested. */
  readonly isLeaving: boolean;
  readonly chatAuth: PeerAuthenticator | null;
  readonly peerTracker: PeerTracker;
  readonly room: { getPeers?(): Record<string, unknown> } | null;
  readonly callbacks: { onPreview?(preview: RoomPreview, peerId: string): void } | null;
  readonly previewAction: ControlAction | null;
  readonly identityAction: ControlAction | null;
  readonly inviteAction: ControlAction | null;
  readonly admissionAction: ControlAction | null;
  /** Whether the peer announced presence (it took part in the room). */
  hasAnnounced(peerId: string): boolean;
  isRoomAdmin(): boolean;
  isPeerAdmin(peerId: string): boolean;
  isLivePeerTarget(peerId: string): boolean;
  announceToPeer(peerId: string): void;
  canTrackRumor(peerId: string): boolean;
  /** Re-announces on the signaling topic, optionally to reach one peer. */
  reannounce(peerId?: string): void;
  /** A verified member answered: a short room-code lookup may complete. */
  markShortLookupReady(): void;
  notifyPeersUpdate(): void;
  notifyStreamsUpdate(): void;
}

/**
 * Peer verification: the `peer_identity` challenge proving each direct peer's signing key,
 * and the signed `room_preview_v1` exchange that shows a joining client who is inside and
 * whether someone online can admit it.
 */
export class RoomPeerVerification {
  /** Participants listed by each verified preview responder, until this client is admitted. */
  public readonly verifiedPreviewByResponder = new Map<string, PreviewPerson[]>();
  private verifiedPreviewCanAdmit = new Map<string, boolean>();
  private pendingChallenges = new Map<string, string>();
  private previewNonce = crypto.randomUUID();
  private previewRequests = new Map<string, number>();
  private readonly session: RoomSession;
  private readonly admin: RoomAdministration;
  private readonly admission: RoomAdmissionProtocol;
  private readonly host: RoomPeerVerificationHost;

  constructor(
    session: RoomSession,
    admin: RoomAdministration,
    admission: RoomAdmissionProtocol,
    host: RoomPeerVerificationHost,
  ) {
    this.session = session;
    this.admin = admin;
    this.admission = admission;
    this.host = host;
  }

  /** Sends (or repeats) an identity challenge; the nonce stays until a valid proof arrives. */
  public challenge(peerId: string): void {
    if (!this.host.room || !this.host.identityAction) return;
    let nonce = this.pendingChallenges.get(peerId);
    if (!nonce) {
      nonce = crypto.randomUUID();
      this.pendingChallenges.set(peerId, nonce);
    }
    try {
      void Promise.resolve(this.host.identityAction.send({ kind: 'challenge', nonce }, { target: peerId })).catch(
        () => {},
      );
    } catch {}
  }

  public requestPreview(): void {
    if (this.host.isLeaving || (!this.host.previewOnly && (this.session.localAdmitted || this.admission.denied)))
      return;
    if (this.host.peerTracker.directConnectedPeers.size === 0) this.host.reannounce();
    for (const peerId of this.host.peerTracker.directConnectedPeers) {
      if (this.host.isLivePeerTarget(peerId) && this.host.chatAuth?.getKnownKey(peerId))
        void this.host.previewAction?.send({ kind: 'request', nonce: this.previewNonce }, { target: peerId });
    }
  }

  public hasVerifiedPreviewMembers(): boolean {
    return this.verifiedPreviewByResponder.size > 0;
  }

  /** Whether a verified preview responder said it can admit this client. */
  public canAdmit(peerId: string): boolean {
    return Boolean(this.verifiedPreviewCanAdmit.get(peerId));
  }

  /** Drops preview rosters once this client is admitted and sees the room directly. */
  public clearVerifiedPreview(): void {
    this.verifiedPreviewByResponder.clear();
    this.verifiedPreviewCanAdmit.clear();
  }

  /**
   * A peer whose pinned key never gained a role here: not admitted, never announced presence,
   * not host or admin. Only such a pin may be replaced (see `PeerAuthenticator.repinDirect`).
   */
  public isUnadmittedStranger(peerId: string): boolean {
    return (
      !this.session.admittedPeers.has(peerId) &&
      !this.host.hasAnnounced(peerId) &&
      !this.session.authority?.isPeerHost(peerId) &&
      !this.host.isPeerAdmin(peerId)
    );
  }

  /** Handles `room_preview_v1`: answers members' previews and verifies responses while joining. */
  public async receivePreview(data: PreviewPacket, peerId: string, isCurrentRoom: () => boolean): Promise<void> {
    const key = this.host.chatAuth?.getKnownKey(peerId);
    if (
      !key ||
      this.session.roles.bannedKeys.has(key) ||
      !this.host.chatAuth ||
      !data ||
      typeof data.nonce !== 'string' ||
      !/^[0-9a-f-]{36}$/.test(data.nonce)
    )
      return;
    if (data.kind === 'request' && !this.host.previewOnly && this.session.localAdmitted) {
      const now = Date.now();
      if (now - (this.previewRequests.get(peerId) ?? 0) < 1500) return;
      this.previewRequests.set(peerId, now);
      const people = [
        { id: selfId, name: this.host.username, local: true },
        ...this.host.peerTracker
          .getAllRoomPeers()
          .filter(
            (peer) =>
              peer.id !== peerId &&
              this.session.isAdmittedPeer(peer.id) &&
              this.host.hasAnnounced(peer.id) &&
              Boolean(this.host.room?.getPeers?.()[peer.id]),
          )
          .map((peer) => ({ id: peer.id, name: peer.username, local: false })),
      ].slice(0, 64);
      const preview: RoomPreview = {
        name: this.session.roomName,
        protected: Boolean(this.session.password),
        participants: await Promise.all(
          people.map(async (person) => ({
            id: person.id,
            name: person.name.slice(0, 100),
            color: profileImages.color(person.id, person.local) ?? '#06b6d4',
            avatar: await profileThumbnail(profileImages.url(person.id, person.local)),
          })),
        ),
      };
      const signature = await this.host.chatAuth.signControl('room-preview', [data.nonce, preview]);
      const membership = this.host.chatAuth.publicKey
        ? this.session.roles.latestAdmission(selfId, this.host.chatAuth.publicKey, this.session.authority?.epoch)
        : undefined;
      if (isCurrentRoom())
        await this.host.previewAction?.send(
          {
            kind: 'response',
            nonce: data.nonce,
            preview,
            signature,
            membership,
            adminMembership: this.session.roles.adminAdmissions.get(selfId),
            canAdmit: Boolean(this.session.authority?.isLocalHost() || this.host.isRoomAdmin()),
          },
          { target: peerId },
        );
    } else if (
      data.kind === 'response' &&
      (this.host.previewOnly || (!this.session.localAdmitted && !this.admission.denied)) &&
      data.nonce === this.previewNonce &&
      validRoomPreview(data.preview) &&
      typeof data.signature === 'string' &&
      (await this.host.chatAuth.verifyControl('room-preview', [data.nonce, data.preview], data.signature, key))
    ) {
      let member =
        this.session.authority?.isPeerHost(peerId) ||
        this.host.isPeerAdmin(peerId) ||
        this.session.isAdmittedPeer(peerId);
      if (
        !member &&
        data.membership?.kind === 'admit' &&
        data.membership.targetPeerId === peerId &&
        data.membership.targetKey === key &&
        (await this.session.authority?.verifyCommand(data.membership))
      )
        member = true;
      if (
        !member &&
        data.adminMembership?.targetPeerId === peerId &&
        data.adminMembership.targetKey === key &&
        (await this.session.authority?.verifyAdminAdmission(data.adminMembership))
      )
        member = true;
      if (isCurrentRoom() && member) {
        this.session.admittedPeers.set(peerId, key);
        this.host.markShortLookupReady();
        this.verifiedPreviewCanAdmit.set(
          peerId,
          Boolean(data.canAdmit || this.session.authority?.isPeerHost(peerId) || this.host.isPeerAdmin(peerId)),
        );
        this.verifiedPreviewByResponder.set(
          peerId,
          data.preview.participants
            .filter((person) => person.id !== selfId && person.id && person.id.length <= 80)
            .map((person) => ({ id: person.id, username: person.name, color: person.color })),
        );
        this.host.callbacks?.onPreview?.(data.preview, peerId);
        if (!this.host.previewOnly && !this.session.localAdmitted) {
          // Signed preview rosters aid rendezvous only; every edge still needs identity and admission.
          for (const person of data.preview.participants) {
            if (
              person.id === selfId ||
              !person.id ||
              person.id.length > 80 ||
              this.host.peerTracker.isVerified(person.id) ||
              this.host.peerTracker.getPendingRumors().includes(person.id) ||
              !this.host.canTrackRumor(person.id)
            )
              continue;
            this.host.peerTracker.receivePeerExchange(person.id, false, person.name);
            this.host.reannounce(person.id);
          }
          this.host.notifyPeersUpdate();
          this.host.notifyStreamsUpdate();
        }
      }
    }
  }

  /** Handles `peer_identity`: answers challenges and pins verified proofs, then starts admission. */
  public async receiveIdentity(data: IdentityPacket, peerId: string, isCurrentRoom: () => boolean): Promise<void> {
    if (!this.host.chatAuth || !data || typeof data.nonce !== 'string' || !/^[0-9a-f-]{20,50}$/.test(data.nonce))
      return;
    if (data.kind === 'challenge') {
      const signature = await this.host.chatAuth.signControl('identity', [this.host.roomId, selfId, data.nonce]);
      if (isCurrentRoom())
        await this.host.identityAction?.send(
          {
            kind: 'proof',
            nonce: data.nonce,
            key: this.host.chatAuth.publicKey,
            signature,
          },
          { target: peerId },
        );
    } else if (
      data.kind === 'proof' &&
      data.key &&
      data.signature &&
      this.pendingChallenges.get(peerId) === data.nonce &&
      !this.session.roles.bannedKeys.has(data.key) &&
      (await this.host.chatAuth.verifyControl(
        'identity',
        [this.host.roomId, peerId, data.nonce],
        data.signature,
        data.key,
      ))
    ) {
      if (!isCurrentRoom()) return;
      if (!this.host.chatAuth.pinDirect(peerId, data.key)) {
        if (!this.isUnadmittedStranger(peerId)) return;
        this.host.chatAuth.repinDirect(peerId, data.key);
      }
      this.pendingChallenges.delete(peerId);
      logDiagnostic('INFO', 'p2p.admission', 'Peer identity proof verified', {
        peer: peerId.slice(0, 6),
        isHost: Boolean(this.session.authority?.isPeerHost(peerId)),
        isAdmin: this.host.isPeerAdmin(peerId),
      });
      if (this.session.invite && this.session.snapshot && this.host.isLivePeerTarget(peerId)) {
        await this.host.inviteAction?.send({ invite: this.session.invite }, { target: peerId });
      }
      this.admin.syncHostRole();
      if (this.host.previewOnly) {
        this.requestPreview();
        return;
      }
      if (this.session.authority?.isPeerHost(peerId) || this.host.isPeerAdmin(peerId)) {
        this.session.admittedPeers.set(peerId, data.key);
      }
      const deferredAdmin = this.admission.pendingAdminAdmissions.get(peerId);
      if (deferredAdmin) {
        this.admission.pendingAdminAdmissions.delete(peerId);
        if (
          deferredAdmin.adminKey === data.key ||
          deferredAdmin.targetKey === data.key ||
          this.session.authority?.isPeerHost(peerId) ||
          this.host.isPeerAdmin(peerId) ||
          this.session.admittedPeers.get(peerId) === data.key
        ) {
          await this.admin.acceptAdminAdmission(deferredAdmin);
        }
      }
      const pendingAdminAdmission = this.session.roles.adminAdmissions.get(peerId);
      if (pendingAdminAdmission) await this.admin.acceptAdminAdmission(pendingAdminAdmission);
      if (
        this.session.localAdmitted &&
        this.host.isLivePeerTarget(peerId) &&
        (this.host.isRoomAdmin() ||
          this.session.authority?.isPeerHost(peerId) ||
          this.host.isPeerAdmin(peerId) ||
          this.session.admittedPeers.get(peerId) === data.key)
      ) {
        for (const admission of this.session.roles.activeAdminAdmissions()) {
          await this.host.admissionAction?.send({ kind: 'admin-admit', admission }, { target: peerId });
        }
      }
      if (this.session.admittedPeers.get(peerId) === data.key) this.host.announceToPeer(peerId);
      if (this.session.admittedPeers.get(peerId) === data.key && this.host.isLivePeerTarget(peerId)) {
        await this.admin.sendAuthoritySummary(peerId);
      }
      if (this.session.authority?.isPeerHost(peerId) || this.host.isPeerAdmin(peerId)) {
        if (this.host.isRoomAdmin()) await this.admin.issueAdminAdmission(selfId);
        if (!this.session.localAdmitted) await this.admission.request(peerId);
      } else if (this.session.authority?.isLocalHost() || this.host.isRoomAdmin()) {
        if (this.host.isRoomAdmin()) await this.admin.issueAdminAdmission(selfId);
        if (this.host.isLivePeerTarget(peerId)) {
          await this.host.admissionAction?.send({ kind: 'prompt' }, { target: peerId });
        }
      } else if (this.host.isLivePeerTarget(peerId)) {
        if (this.session.localAdmitted && this.admission.relayTarget()) {
          await this.host.admissionAction?.send({ kind: 'relay-ready' }, { target: peerId });
        }
        await this.host.admissionAction?.send({ kind: 'admin-hello-request' }, { target: peerId });
      }
    }
  }

  /** A departed connection may ask for a preview again immediately. */
  public forgetConnection(peerId: string): void {
    this.previewRequests.delete(peerId);
  }

  public removePeer(peerId: string): void {
    this.verifiedPreviewByResponder.delete(peerId);
    this.verifiedPreviewCanAdmit.delete(peerId);
    this.pendingChallenges.delete(peerId);
  }

  public clear(): void {
    this.previewRequests.clear();
    this.clearVerifiedPreview();
  }
}
