import { selfId } from '@trystero-p2p/core';
import { logDiagnostic } from '../core/logger.ts';
import type { PeerAuthenticator } from '../core/network/peer_auth.ts';
import type { AdminAdmission, HostCommand } from '../core/room/room_authority.ts';
import {
  compareRoomInvites,
  formatRoomInvite,
  parseRoomInvite,
  signRoomInvite,
  validRoomName,
} from '../core/room/room_invite.ts';
import { isAuthorityChainPrefix, verifyRoomInvite } from '../core/room/room_invite_validation.ts';
import { savedRoomCustomName, savedRooms } from '../core/room/saved_rooms.ts';
import { roomStateFingerprint } from '../core/room/room_state_sync.ts';
import type { ChatMessage } from '../core/types.ts';
import type { PeerTracker } from './peer_tracker.ts';
import type { RoomSession } from './room_session.ts';

/** A Trystero action as used for room-control packets. */
interface ControlAction {
  send(data: unknown, options?: { target: string }): Promise<unknown> | unknown;
}

/** Room callbacks the administration reports to. */
interface AdministrationCallbacks {
  onStatusChange(status: string): void;
  onHostChange?(isHost: boolean): void;
  onPasswordChange?(password: string, changedBy: string): void;
  onInviteChange?(invite: string, roomName: string): void;
}

/** What administration needs from the room manager: identity, transport and peer handling. */
export interface RoomAdministrationHost {
  readonly roomId: string;
  readonly username: string;
  readonly previewOnly: boolean;
  /** Whether this client is the room's host; administration updates it on authority changes. */
  isCreator: boolean;
  readonly chatAuth: PeerAuthenticator | null;
  readonly peerTracker: PeerTracker;
  readonly room: { getPeers?(): Record<string, unknown> } | null;
  readonly callbacks: AdministrationCallbacks | null;
  readonly admissionAction: ControlAction | null;
  readonly inviteAction: ControlAction | null;
  readonly authorityAction: ControlAction | null;
  readonly passwordAction: ControlAction | null;
  /** Newcomers whose admission request arrived through a relay and awaits delivery. */
  readonly relayedAdmissionPeers: Set<string>;
  readonly indirectPeerCount: number;
  applyAdmittedPeer(peerId: string, key: string, batch?: boolean): void;
  removePeer(peerId: string): void;
  leave(): Promise<void>;
  announceToPeer(peerId: string): void;
  admittedTargets(): string[];
  isLivePeerTarget(peerId: string): boolean;
  sendRoomAction(action: ControlAction | null, data: unknown): void;
  sendSystemMessage(
    text: string,
    systemType: NonNullable<ChatMessage['systemType']>,
    systemActor?: string,
  ): Promise<ChatMessage>;
  /** Delivers media and voice queued while this client was not yet admitted. */
  flushPendingMedia(): void;
  isRoomAdmin(): boolean;
  isRoomHost(): boolean;
  notifyPeersUpdate(): void;
  notifyStreamsUpdate(): void;
  notifyVoiceStatesUpdate(): void;
}

/**
 * Signed room administration: admitting and expelling peers, administrator grants and
 * admin-issued admissions, password changes, ownership transfer offers, the signed invite
 * snapshot, and reconciling command histories between admitted peers.
 */
export class RoomAdministration {
  private readonly session: RoomSession;
  private readonly host: RoomAdministrationHost;

  constructor(session: RoomSession, host: RoomAdministrationHost) {
    this.session = session;
    this.host = host;
  }

  public syncHostRole(): void {
    if (!this.session.authority || !this.host.chatAuth) return;
    this.host.isCreator = this.session.authority.isLocalHost();
    const hostPeer = this.host.peerTracker
      .getVerifiedPeers()
      .find((peer) => this.host.chatAuth?.getKnownKey(peer.id) === this.session.authority?.currentKey);
    if (hostPeer) this.session.admittedPeers.set(hostPeer.id, this.session.authority.currentKey);
    this.host.peerTracker.setAuthenticatedHost(hostPeer?.id ?? null);
    this.host.callbacks?.onHostChange?.(this.host.isCreator);
    if (
      !this.host.previewOnly &&
      this.session.invite &&
      (!this.session.guestInOwnedRoom || this.session.authority.isLocalHost())
    ) {
      void savedRooms
        .get(this.host.roomId)
        .then((record) => {
          if (record && this.session.authority && this.host.chatAuth) {
            if (this.session.authority.isLocalHost()) this.session.guestInOwnedRoom = false;
            const nextInvite =
              this.session.invite && parseRoomInvite(this.session.invite)?.roomId === record.roomId
                ? this.session.invite
                : record.invite;
            const rawName =
              typeof this.session.roomName === 'string' && this.session.roomName.trim()
                ? this.session.roomName.trim()
                : record.name;
            const nextName = rawName.slice(0, 80) || record.name;
            return savedRooms.put({
              ...record,
              invite: nextInvite,
              name: nextName,
              customName: savedRoomCustomName(record),
              owned: this.session.authority.isLocalHost(),
              identity: this.session.authority.isLocalHost() ? this.host.chatAuth.exportIdentity() : record.identity,
              authorityChain: this.session.authority.history().slice(-100),
              hostCommands: record.hostCommands?.slice(-200),
            });
          }
        })
        .catch((error) => {
          console.warn('[Rooms] Failed to persist host transition:', error);
          logDiagnostic('WARN', 'p2p.rooms', 'Failed to persist host transition', {
            roomId: this.host.roomId.slice(0, 8),
            errorName: error instanceof Error ? error.name : typeof error,
            errorMessage: error instanceof Error ? error.message : String(error),
          });
        });
    }
    this.host.notifyPeersUpdate();
  }

  private removeKickedPeer(peerId: string, key: string): void {
    this.session.roles.bannedKeys.add(key);
    this.session.admittedPeers.delete(peerId);
    if (peerId === selfId && this.host.chatAuth?.publicKey === key) {
      this.session.localAdmitted = false;
      this.host.callbacks?.onStatusChange('Você foi removido da sala');
      void this.host.leave();
      return;
    }
    const connection = this.host.room?.getPeers?.()?.[peerId] as RTCPeerConnection | undefined;
    connection?.close();
    this.host.removePeer(peerId);
  }

  public async issueAdmission(peerId: string): Promise<void> {
    if (this.host.previewOnly) return;
    if (!this.session.authority?.isLocalHost() || !this.host.chatAuth) return;
    const key = this.host.chatAuth.getKnownKey(peerId);
    if (!key || this.session.roles.bannedKeys.has(key)) return;
    // A returning client may already have consumed the previous command while
    // restoring its saved history. Admission must renew its signed sequence.
    const command = await this.session.authority.makeCommand('admit', { targetPeerId: peerId, targetKey: key });
    this.session.roles.record(command);
    await this.persistHostCommands();
    // Send the admission command and history before announcing presence/media/voice so
    // the newcomer sets localAdmitted before our initial room packets arrive.
    await this.host.admissionAction?.send({ kind: 'command', command });
    await this.host.admissionAction?.send(
      {
        kind: 'sync',
        commands: this.session.roles.history,
        adminAdmissions: this.session.roles.activeAdminAdmissions(),
      },
      { target: peerId },
    );
    this.host.applyAdmittedPeer(peerId, key);
  }

  public async issueAdminAdmission(peerId: string): Promise<void> {
    if (this.host.previewOnly) return;
    if (!this.session.authority || !this.host.chatAuth || !this.session.localAdmitted) return;
    const key = peerId === selfId ? this.host.chatAuth.publicKey : this.host.chatAuth.getKnownKey(peerId);
    const grant = this.session.roles.adminGrant(this.host.chatAuth.publicKey);
    if (!key || !grant || this.session.roles.bannedKeys.has(key)) return;
    const admission = await this.session.authority.signAdminAdmission(peerId, key, grant);
    this.session.roles.adminAdmissions.set(peerId, admission);
    await this.host.admissionAction?.send({ kind: 'admin-admit', admission });
    if (peerId !== selfId) {
      await this.host.admissionAction?.send(
        {
          kind: 'sync',
          commands: this.session.roles.history,
          adminAdmissions: this.session.roles.activeAdminAdmissions(),
        },
        { target: peerId },
      );
      this.host.applyAdmittedPeer(peerId, key);
    }
  }

  private async deliverRelayedAdmission(
    targetPeerId: string,
    packet: Record<string, unknown>,
    issuer: 'host' | 'admin',
  ): Promise<void> {
    if (
      !this.host.relayedAdmissionPeers.delete(targetPeerId) ||
      !this.host.isLivePeerTarget(targetPeerId) ||
      !this.host.admissionAction
    )
      return;
    const selfKey = this.host.chatAuth?.publicKey;
    const selfAdmit = selfKey ? this.session.roles.latestAdmission(selfId, selfKey) : undefined;
    if (selfAdmit) {
      await this.host.admissionAction.send({ kind: 'command', command: selfAdmit }, { target: targetPeerId });
    } else {
      const selfAdminAdmit = this.session.roles.adminAdmissions.get(selfId);
      if (selfAdminAdmit) {
        await this.host.admissionAction.send(
          { kind: 'admin-admit', admission: selfAdminAdmit },
          { target: targetPeerId },
        );
      }
    }
    await this.host.admissionAction.send(packet, { target: targetPeerId });
    await this.host.admissionAction.send(
      {
        kind: 'sync',
        commands: this.session.roles.history,
        adminAdmissions: this.session.roles.activeAdminAdmissions(),
      },
      { target: targetPeerId },
    );
    logDiagnostic('INFO', 'p2p.admission', 'Delivered relayed admission to newcomer', {
      targetPeer: targetPeerId.slice(0, 6),
      issuer,
    });
  }

  /**
   * Applies an admin-signed admission. `replayed` marks one listed in a `sync` packet. Only an
   * admission that changes something is announced: announcing answers a summary with more
   * summaries, so repeating known admissions would multiply packets without end.
   */
  public async acceptAdminAdmission(admission: AdminAdmission, replayed = false): Promise<void> {
    if (
      !this.session.authority ||
      !this.host.chatAuth ||
      !(await this.session.authority.verifyAdminAdmission(admission)) ||
      this.session.roles.bannedKeys.has(admission.adminKey) ||
      this.session.roles.bannedKeys.has(admission.targetKey)
    )
      return;
    const knownGrant = this.session.roles.has({ epoch: admission.epoch, sequence: admission.grant.sequence });
    if (!knownGrant) await this.acceptHostCommand(admission.grant);
    if (this.session.roles.adminGrant(admission.adminKey)?.sequence !== admission.grant.sequence) return;
    const targetKey =
      admission.targetPeerId === selfId
        ? this.host.chatAuth.publicKey
        : this.host.chatAuth.getKnownKey(admission.targetPeerId);
    if (!targetKey) {
      this.session.roles.adminAdmissions.set(admission.targetPeerId, admission);
      return;
    }
    if (targetKey !== admission.targetKey) return;
    const known =
      this.session.admittedPeers.get(admission.targetPeerId) === admission.targetKey &&
      (replayed || this.session.roles.adminAdmissions.get(admission.targetPeerId)?.signature === admission.signature);
    this.session.roles.adminAdmissions.set(admission.targetPeerId, admission);
    await this.deliverRelayedAdmission(admission.targetPeerId, { kind: 'admin-admit', admission }, 'admin');
    if (!known) this.host.applyAdmittedPeer(admission.targetPeerId, admission.targetKey);
  }

  public async persistHostCommands(): Promise<void> {
    if (this.host.previewOnly) return;
    if (!this.session.invite || !this.session.authority) return;
    const record = await savedRooms.get(this.host.roomId);
    if (record) await savedRooms.put({ ...record, hostCommands: this.session.roles.history.slice(-200) });
  }

  public async ensureInitialHostPasswordCommand(): Promise<void> {
    if (
      this.host.previewOnly ||
      !this.session.authority?.isLocalHost() ||
      !this.session.password ||
      !this.session.roles.passwordUnset
    )
      return;
    const command = await this.session.authority.makeCommand('password', { password: this.session.password });
    this.session.roles.applyPassword(command);
    this.session.roles.record(command);
    await this.persistHostCommands();
  }

  private async persistRememberedPassword(): Promise<void> {
    if (this.host.previewOnly) return;
    if (!this.session.invite) return;
    const record = await savedRooms.get(this.host.roomId);
    if (!record) return;
    const nextPassword = this.session.password || undefined;
    if (record.owned || record.password !== undefined || record.protected !== Boolean(nextPassword)) {
      await savedRooms.put({
        ...record,
        protected: Boolean(nextPassword),
        password: record.owned || record.password !== undefined ? nextPassword : undefined,
      });
    }
  }

  private async persistSnapshot(): Promise<void> {
    if (this.host.previewOnly) return;
    if (!this.session.invite) return;
    const record = await savedRooms.get(this.host.roomId);
    if (record)
      await savedRooms.put({
        ...record,
        invite: this.session.invite,
        name: this.session.roomName,
        customName: savedRoomCustomName(record),
      });
    this.host.callbacks?.onInviteChange?.(this.session.invite, this.session.roomName);
  }

  public async publishSnapshot(name: string): Promise<boolean> {
    if (!this.session.authority?.isLocalHost() || !this.host.chatAuth || !this.session.rootKey || !validRoomName(name))
      return false;
    const revision = this.session.authority.nextSnapshotRevision();
    const snapshot = await signRoomInvite(
      {
        version: this.session.snapshot?.version ?? 4,
        roomId: this.host.roomId,
        rootKey: this.session.rootKey,
        name,
        epoch: this.session.authority.epoch,
        revision,
        adminKeys: this.session.roles.activeAdminKeys(),
        authorityChain: this.session.authority.history(),
        ...(this.session.snapshot?.connection ? { connection: this.session.snapshot.connection } : {}),
      },
      this.host.chatAuth,
    );
    this.session.snapshot = snapshot;
    this.session.roomName = name;
    this.session.invite = formatRoomInvite(snapshot);
    await this.persistSnapshot();
    this.host.sendRoomAction(this.host.inviteAction, { invite: this.session.invite });
    this.host.notifyPeersUpdate();
    return true;
  }

  public async acceptSnapshot(value: string): Promise<void> {
    if (!this.session.authority || !this.session.rootKey || typeof value !== 'string' || value.length > 30010) return;
    const candidate = await verifyRoomInvite(value);
    if (
      !candidate ||
      candidate.version === 3 ||
      candidate.roomId !== this.host.roomId ||
      candidate.rootKey !== this.session.rootKey
    )
      return;
    // Renaming and role changes cannot silently move an active room to another endpoint/mode.
    if (JSON.stringify(candidate.connection) !== JSON.stringify(this.session.snapshot?.connection)) return;
    if (this.session.snapshot && compareRoomInvites(candidate, this.session.snapshot) <= 0) return;
    const knownChain = this.session.authority.history();
    if (candidate.epoch < this.session.authority.epoch || !isAuthorityChainPrefix(knownChain, candidate.authorityChain))
      return;
    if (!(await this.session.authority.importChain(candidate.authorityChain))) return;
    this.session.authority.observeRevision(candidate.revision);
    this.session.snapshot = candidate;
    this.session.invite = value;
    this.session.roomName = candidate.name;
    if (this.host.isRoomAdmin() && !this.session.localAdmitted) {
      this.session.localAdmitted = true;
      await this.issueAdminAdmission(selfId);
    }
    this.syncHostRole();
    await this.persistSnapshot();
    this.host.notifyPeersUpdate();
  }

  public async updateRoomName(name: string): Promise<boolean> {
    return this.publishSnapshot(name.trim());
  }

  public async sendAuthoritySummary(peerId?: string): Promise<void> {
    if (!this.session.authority || !this.session.localAdmitted || !this.host.admissionAction) return;
    const targets = peerId ? [peerId] : this.host.admittedTargets();
    const fingerprint = await roomStateFingerprint(this.session.authority.epoch, this.session.roles.history);
    for (const target of targets) {
      const key = this.host.chatAuth?.getKnownKey(target);
      if (!key || this.session.admittedPeers.get(target) !== key) continue;
      await this.host.admissionAction.send(
        { kind: 'summary', epoch: this.session.authority.epoch, fingerprint },
        { target },
      );
      if (this.session.snapshot && this.session.invite) {
        await this.host.inviteAction?.send({ invite: this.session.invite }, { target });
      }
    }
  }

  public async acceptHostCommands(commands: HostCommand[], silent = false): Promise<void> {
    if (!this.session.authority || commands.length === 0) return;
    let historyAdded = false;
    let peersUpdated = false;
    let selfAdmitted = false;
    const announcedTargets = new Set<string>();
    for (const command of commands) {
      const result = await this.acceptHostCommand(command, true, silent);
      if (!result) continue;
      if (result.historyAdded) historyAdded = true;
      if (result.peersUpdated) peersUpdated = true;
      if (result.selfAdmitted) selfAdmitted = true;
      if (
        result.admittedPeerId &&
        result.admittedKey &&
        this.host.chatAuth?.getKnownKey(result.admittedPeerId) === result.admittedKey &&
        result.admittedPeerId !== selfId
      ) {
        announcedTargets.add(result.admittedPeerId);
      }
    }
    if (historyAdded) void this.persistHostCommands();
    if (selfAdmitted) {
      this.host.flushPendingMedia();
      for (const peerId of this.host.peerTracker.directConnectedPeers) {
        if (this.session.admittedPeers.has(peerId)) announcedTargets.add(peerId);
      }
    }
    for (const peerId of announcedTargets) {
      if (this.session.admittedPeers.has(peerId)) this.host.announceToPeer(peerId);
    }
    if (peersUpdated || selfAdmitted || announcedTargets.size > 0) {
      this.host.notifyPeersUpdate();
      if (this.host.indirectPeerCount > 0) {
        this.host.notifyStreamsUpdate();
        this.host.notifyVoiceStatesUpdate();
      }
    }
    if (selfAdmitted || announcedTargets.size > 0) {
      void this.sendAuthoritySummary().catch((error) =>
        console.warn('[Rooms] Initial authority reconciliation failed:', error),
      );
    }
  }

  public async acceptHostCommand(
    command: HostCommand,
    batch = false,
    silent = false,
  ): Promise<{
    historyAdded: boolean;
    peersUpdated: boolean;
    selfAdmitted: boolean;
    admittedPeerId?: string;
    admittedKey?: string;
  } | null> {
    if (!this.session.authority || !(await this.session.authority.verifyCommand(command))) return null;
    let historyAdded = false;
    let peersUpdated = false;
    let selfAdmitted = false;
    let admittedPeerId: string | undefined;
    let admittedKey: string | undefined;
    if (this.session.roles.record(command)) {
      historyAdded = true;
      if (!batch) void this.persistHostCommands();
    }
    if (command.kind === 'admit' && command.targetPeerId && command.targetKey) {
      if (command.targetPeerId !== selfId) {
        await this.deliverRelayedAdmission(command.targetPeerId, { kind: 'command', command }, 'host');
      }
      this.host.applyAdmittedPeer(command.targetPeerId, command.targetKey, batch);
      peersUpdated = true;
      admittedPeerId = command.targetPeerId;
      admittedKey = command.targetKey;
      if (command.targetPeerId === selfId) {
        selfAdmitted = true;
      }
    } else if (command.kind === 'kick' && command.targetPeerId && command.targetKey) {
      this.removeKickedPeer(command.targetPeerId, command.targetKey);
      peersUpdated = true;
    } else if (command.kind === 'admin' && command.targetKey) {
      if (command.targetKey === this.host.chatAuth?.publicKey && this.host.isRoomAdmin()) {
        this.session.localAdmitted = true;
        this.host.callbacks?.onStatusChange('Administrador conectado');
      }
      peersUpdated = true;
      if (!batch) this.host.notifyPeersUpdate();
    } else if (command.kind === 'revoke-admin' && command.targetKey) {
      this.session.roles.dropAdmissionsBy(command.targetKey);
      peersUpdated = true;
      if (!batch) this.host.notifyPeersUpdate();
    } else if (
      command.kind === 'password' &&
      typeof command.password === 'string' &&
      this.session.roles.applyPassword(command)
    ) {
      this.session.password = command.password;
      if (!silent) {
        void this.persistRememberedPassword();
        this.host.callbacks?.onPasswordChange?.(this.session.password, 'Anfitrião');
      }
    }
    return { historyAdded, peersUpdated, selfAdmitted, admittedPeerId, admittedKey };
  }

  public async updateRoomPassword(newPassword: string): Promise<boolean> {
    if (!this.host.isRoomHost() || newPassword.length > 128) return false;
    if (this.session.authority) {
      const command = await this.session.authority.makeCommand('password', { password: newPassword.trim() });
      this.session.password = newPassword.trim();
      this.session.roles.record(command);
      await this.persistHostCommands();
      await this.persistRememberedPassword();
      for (const peerId of this.host.admittedTargets()) {
        await this.host.admissionAction?.send({ kind: 'command', command }, { target: peerId });
      }
      this.host.callbacks?.onPasswordChange?.(this.session.password, this.host.username);
      return true;
    }
    this.session.password = newPassword.trim();
    if (this.host.passwordAction) {
      this.host.passwordAction.send({
        newPassword: this.session.password,
        updatedBy: this.host.username,
      });
    }
    if (this.host.callbacks?.onPasswordChange) {
      this.host.callbacks.onPasswordChange(this.session.password, this.host.username);
    }
    void this.host
      .sendSystemMessage(`Senha alterada por ${this.host.username}`, 'info', this.host.username)
      .catch((error) => console.warn('[Chat] Failed to publish password notice:', error));
    return true;
  }

  public async transferOwnership(peerId: string): Promise<boolean> {
    if (!this.session.authority?.isLocalHost() || !this.host.chatAuth || !this.session.isAdmittedPeer(peerId))
      return false;
    const key = this.host.chatAuth.getKnownKey(peerId);
    if (!key) return false;
    const proposal = await this.session.authority.proposeTransfer(key, peerId);
    await this.host.authorityAction?.send({ kind: 'offer', proposal }, { target: peerId });
    return true;
  }

  public async setAdministrator(peerId: string, enabled: boolean): Promise<boolean> {
    if (!this.session.authority?.isLocalHost() || !this.host.chatAuth || !this.host.peerTracker.isVerified(peerId))
      return false;
    const key = this.host.chatAuth.getKnownKey(peerId);
    if (!key || this.session.admittedPeers.get(peerId) !== key || this.session.roles.hasAdminGrant(key) === enabled)
      return false;
    if (enabled && this.session.roles.activeAdminKeys().length >= 32) return false;
    const command = await this.session.authority.makeCommand(enabled ? 'admin' : 'revoke-admin', {
      targetPeerId: peerId,
      targetKey: key,
    });
    await this.acceptHostCommand(command);
    await this.host.admissionAction?.send({ kind: 'command', command });
    await this.publishSnapshot(this.session.roomName);
    return true;
  }

  public async kickPeer(peerId: string): Promise<boolean> {
    if (!this.session.authority?.isLocalHost() || !this.host.chatAuth || !this.host.peerTracker.isVerified(peerId))
      return false;
    const key = this.host.chatAuth.getKnownKey(peerId);
    if (!key || this.session.admittedPeers.get(peerId) !== key) return false;
    const command = await this.session.authority.makeCommand('kick', { targetPeerId: peerId, targetKey: key });
    this.session.roles.record(command);
    await this.persistHostCommands();
    const rotatedPassword = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
      byte.toString(16).padStart(2, '0'),
    ).join('');
    this.session.password = rotatedPassword;
    if (this.session.invite) {
      const record = await savedRooms.get(this.host.roomId);
      if (record) await savedRooms.put({ ...record, protected: true, password: rotatedPassword });
    }
    await this.host.admissionAction?.send({ kind: 'command', command });
    this.removeKickedPeer(peerId, key);
    const rotation = await this.session.authority.makeCommand('password', { password: rotatedPassword });
    this.session.roles.record(rotation);
    await this.persistHostCommands();
    for (const remaining of this.host.peerTracker.directConnectedPeers) {
      if (this.session.isAdmittedPeer(remaining)) {
        await this.host.admissionAction?.send({ kind: 'command', command: rotation }, { target: remaining });
      }
    }
    this.host.callbacks?.onPasswordChange?.(rotatedPassword, this.host.username);
    return true;
  }
}
