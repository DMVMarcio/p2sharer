import { selfId } from '@trystero-p2p/core';
import { logDiagnostic } from '../core/logger.ts';
import type { PeerAuthenticator } from '../core/network/peer_auth.ts';
import type { AdminAdmission, AuthorityTransfer, HostCommand } from '../core/room/room_authority.ts';
import { roomStateFingerprint } from '../core/room/room_state_sync.ts';
import type { RoomAdministration } from './room_administration.ts';
import type { RoomSession } from './room_session.ts';

// A restarted host or admin prompts admitted members once per connection; see reaffirm.
const REAFFIRM_ADMISSION_INTERVAL_MS = 10_000;
// Below the 20 s summary period, so a lost reply is still repeated by the next summary.
const SAME_MISMATCH_REPLY_INTERVAL_MS = 15_000;

/** A Trystero action as used for room-control packets. */
interface ControlAction {
  send(data: unknown, options?: { target: string }): Promise<unknown> | unknown;
}

export interface AuthorityPacket {
  kind?: string;
  chain?: AuthorityTransfer[];
  proposal?: Omit<AuthorityTransfer, 'nextSignature'>;
  transfer?: AuthorityTransfer;
}

export interface AdmissionPacket {
  kind?: string;
  password?: string;
  command?: HostCommand;
  commands?: HostCommand[];
  adminAdmissions?: AdminAdmission[];
  admission?: AdminAdmission;
  epoch?: number;
  fingerprint?: string;
  targetPeerId?: string;
  targetKey?: string;
  signature?: string;
}

/** What the admission protocol needs from the room manager. */
export interface RoomAdmissionHost {
  readonly roomId: string;
  readonly previewOnly: boolean;
  readonly chatAuth: PeerAuthenticator | null;
  readonly room: unknown;
  readonly callbacks: { onStatusChange(status: string): void } | null;
  readonly admissionAction: ControlAction | null;
  readonly authorityAction: ControlAction | null;
  directPeers(): Iterable<string>;
  isLivePeerTarget(peerId: string): boolean;
  admittedTargets(): string[];
  isPeerAdmin(peerId: string): boolean;
  isRoomAdmin(): boolean;
  isRoomHost(): boolean;
  /** Asks connected members for a signed room preview (preview-only sessions). */
  requestPreview(): void;
  applyAdmittedPeer(peerId: string, key: string): void;
}

/**
 * The `room_admission` and `room_authority` protocols. A joining client asks the host or an
 * administrator directly, or through an admitted member when none is reachable (a signed
 * relay request); the admitting side checks the password or a prior admission and issues a
 * signed command. Admitted peers reconcile command histories by fingerprint.
 */
export class RoomAdmissionProtocol {
  /** True after the host or an administrator rejected this client's password. */
  public denied = false;
  /** Admin admissions received before their sender's identity was verified. */
  public readonly pendingAdminAdmissions = new Map<string, AdminAdmission>();
  /** Newcomers whose relayed request this member forwarded and must deliver the result to. */
  public readonly relayedPeers = new Set<string>();
  private requests = new Map<string, number>();
  private reaffirmed = new Map<string, number>();
  /** The last state mismatch answered per peer; see shouldAnswerMismatch. */
  private answeredMismatches = new Map<string, { states: string; at: number }>();
  private readonly session: RoomSession;
  private readonly admin: RoomAdministration;
  private readonly host: RoomAdmissionHost;

  constructor(session: RoomSession, admin: RoomAdministration, host: RoomAdmissionHost) {
    this.session = session;
    this.admin = admin;
    this.host = host;
  }

  public async request(peerId: string): Promise<void> {
    if (this.host.previewOnly) {
      this.host.requestPreview();
      return;
    }
    if (this.session.localAdmitted || this.denied || !this.host.isLivePeerTarget(peerId)) return;
    await this.host.admissionAction?.send({ kind: 'request', password: this.session.password }, { target: peerId });
  }

  public async reaffirm(peerId: string): Promise<void> {
    if (this.host.previewOnly || !this.session.localAdmitted || !this.host.isLivePeerTarget(peerId)) return;
    // One re-affirmation per admitter connection is enough; ignore duplicated prompts.
    const now = Date.now();
    if (now - (this.reaffirmed.get(peerId) ?? 0) < REAFFIRM_ADMISSION_INTERVAL_MS) return;
    this.reaffirmed.set(peerId, now);
    await this.host.admissionAction?.send({ kind: 'request', password: this.session.password }, { target: peerId });
  }

  public relayTarget(): string | null {
    for (const peerId of this.host.directPeers()) {
      if (
        this.host.isLivePeerTarget(peerId) &&
        this.host.chatAuth?.getKnownKey(peerId) &&
        (this.session.authority?.isPeerHost(peerId) || this.host.isPeerAdmin(peerId))
      ) {
        return peerId;
      }
    }
    return null;
  }

  public async sendRelayedRequest(relayPeerId: string): Promise<void> {
    if (
      this.host.previewOnly ||
      !this.session.authority ||
      !this.host.chatAuth ||
      this.session.localAdmitted ||
      this.denied ||
      !this.host.admissionAction
    )
      return;
    if (!this.host.isLivePeerTarget(relayPeerId)) return;
    const signature = await this.host.chatAuth.signControl('relay-admit', [
      this.host.roomId,
      selfId,
      this.host.chatAuth.publicKey,
    ]);
    if (
      !this.host.room ||
      this.host.previewOnly ||
      this.session.localAdmitted ||
      this.denied ||
      !this.host.isLivePeerTarget(relayPeerId)
    )
      return;
    await this.host.admissionAction?.send(
      {
        kind: 'relay-request',
        targetPeerId: selfId,
        targetKey: this.host.chatAuth.publicKey,
        password: '',
        signature,
      },
      { target: relayPeerId },
    );
    logDiagnostic('INFO', 'p2p.admission', 'Sent relayed admission request via admitted peer', {
      relayPeer: relayPeerId.slice(0, 6),
    });
  }
  /** Handles `room_authority`: chain requests and imports, ownership offers and commits. */
  public async receiveAuthority(data: AuthorityPacket, peerId: string, isCurrentRoom: () => boolean): Promise<void> {
    if (!this.session.authority || !data) return;
    if (this.host.previewOnly && data.kind !== 'request' && data.kind !== 'chain') return;
    if (data.kind === 'request') {
      await this.host.authorityAction?.send(
        { kind: 'chain', chain: this.session.authority.history() },
        { target: peerId },
      );
    } else if (data.kind === 'chain' && data.chain && (await this.session.authority.importChain(data.chain))) {
      if (!isCurrentRoom()) return;
      this.admin.syncHostRole();
      if (this.host.previewOnly) {
        this.host.requestPreview();
        return;
      }
      await this.host.admissionAction?.send({ kind: 'sync-request' }, { target: peerId });
      for (const peerId of this.host.directPeers()) {
        if (this.session.authority.isPeerHost(peerId) || this.host.isPeerAdmin(peerId)) {
          await this.request(peerId);
        }
      }
    } else if (data.kind === 'offer' && data.proposal?.nextPeerId === selfId) {
      try {
        const transfer = await this.session.authority.acceptTransfer(data.proposal);
        if (isCurrentRoom()) await this.host.authorityAction?.send({ kind: 'commit', transfer });
      } catch {}
    } else if (data.kind === 'commit' && data.transfer) {
      if ((await this.session.authority.applyTransfer(data.transfer)) && isCurrentRoom()) {
        this.admin.syncHostRole();
        if (this.host.isRoomHost()) {
          await this.host.authorityAction?.send({ kind: 'chain', chain: this.session.authority.history() });
          await this.admin.publishSnapshot(this.session.roomName);
          for (const peerId of this.host.directPeers()) await this.admin.issueAdmission(peerId);
        }
      }
    }
  }

  /** Handles `room_admission` for both the joining and the admitting side. */
  public async receive(data: AdmissionPacket, peerId: string): Promise<void> {
    if (this.host.previewOnly || !this.session.authority || !this.host.chatAuth || !data) return;
    const senderKey = this.host.chatAuth.getKnownKey(peerId);
    const trustedStateSender = Boolean(
      senderKey &&
      (this.session.authority.isPeerHost(peerId) ||
        this.host.isPeerAdmin(peerId) ||
        (this.session.localAdmitted && this.session.admittedPeers.get(peerId) === senderKey)),
    );
    if (data.kind === 'request' && (this.session.authority.isLocalHost() || this.host.isRoomAdmin())) {
      const key = this.host.chatAuth.getKnownKey(peerId);
      if (!key || this.session.roles.bannedKeys.has(key)) return;
      if (this.session.authority.isPeerHost(peerId) || this.host.isPeerAdmin(peerId)) {
        this.session.admittedPeers.set(peerId, key);
        return;
      }
      const returningMember = this.session.roles.wasAdmitted(key);
      if (data.password === this.session.password || returningMember) {
        const now = Date.now();
        const previous = this.requests.get(peerId);
        if (previous !== undefined && now - previous < 1500) return;
        this.requests.set(peerId, now);
        if (this.session.authority.isLocalHost()) await this.admin.issueAdmission(peerId);
        else await this.admin.issueAdminAdmission(peerId);
      } else if (this.host.isLivePeerTarget(peerId)) {
        await this.host.admissionAction?.send({ kind: 'denied' }, { target: peerId });
      }
    } else if (data.kind === 'prompt') {
      if (this.session.authority.isPeerHost(peerId) || this.host.isPeerAdmin(peerId)) {
        // A host or admin that restarted has forgotten who it admitted and prompts us like
        // a newcomer; an admitted member re-affirms instead of waiting for silence pruning.
        if (this.session.localAdmitted) await this.reaffirm(peerId);
        else await this.request(peerId);
      } else if (!this.session.localAdmitted && this.host.isLivePeerTarget(peerId)) {
        await this.host.admissionAction?.send({ kind: 'admin-hello-request' }, { target: peerId });
      }
    } else if (data.kind === 'admin-hello-request' && this.host.isRoomAdmin()) {
      await this.admin.issueAdminAdmission(selfId);
      if (this.host.isLivePeerTarget(peerId)) {
        await this.host.admissionAction?.send({ kind: 'prompt' }, { target: peerId });
      }
    } else if (
      data.kind === 'admin-hello-request' &&
      this.session.localAdmitted &&
      this.relayTarget() &&
      this.host.isLivePeerTarget(peerId)
    ) {
      await this.host.admissionAction?.send({ kind: 'relay-ready' }, { target: peerId });
    } else if (data.kind === 'relay-ready') {
      if (!this.session.localAdmitted && !this.denied && !this.relayTarget()) {
        await this.sendRelayedRequest(peerId);
      }
    } else if (data.kind === 'relay-request') {
      const targetPeerId =
        typeof data.targetPeerId === 'string' && data.targetPeerId.length > 0 && data.targetPeerId.length <= 80
          ? data.targetPeerId
          : null;
      const targetKey =
        typeof data.targetKey === 'string' && /^04[0-9a-f]{128}$/.test(data.targetKey) ? data.targetKey : null;
      const signature =
        typeof data.signature === 'string' && /^[0-9a-f]{128}$/.test(data.signature) ? data.signature : null;
      if (!targetPeerId || !targetKey || !signature || this.session.roles.bannedKeys.has(targetKey)) return;

      if (this.session.authority.isLocalHost() || this.host.isRoomAdmin()) {
        const relayAllowed = trustedStateSender || (peerId === targetPeerId && senderKey === targetKey);
        if (
          !relayAllowed ||
          !(await this.host.chatAuth.verifyControl(
            'relay-admit',
            [this.host.roomId, targetPeerId, targetKey],
            signature,
            targetKey,
          ))
        ) {
          logDiagnostic('WARN', 'p2p.admission', 'Relayed admission rejected (invalid relay proof)', {
            targetPeer: targetPeerId.slice(0, 6),
            viaPeer: peerId.slice(0, 6),
          });
          return;
        }
        const returningMember = this.session.roles.wasAdmitted(targetKey);
        if ((data.password ?? '') !== this.session.password && !returningMember) {
          logDiagnostic('WARN', 'p2p.admission', 'Relayed admission rejected (password required)', {
            targetPeer: targetPeerId.slice(0, 6),
            viaPeer: peerId.slice(0, 6),
          });
          return;
        }
        const now = Date.now();
        const previous = this.requests.get(targetPeerId);
        if (previous !== undefined && now - previous < 1500) return;
        this.requests.set(targetPeerId, now);

        if (this.session.authority.isLocalHost()) {
          const command = await this.session.authority.makeCommand('admit', { targetPeerId, targetKey });
          this.session.roles.record(command);
          await this.admin.persistHostCommands();
          if (this.host.isLivePeerTarget(peerId)) {
            await this.host.admissionAction?.send({ kind: 'command', command }, { target: peerId });
          }
          for (const target of this.host.admittedTargets()) {
            if (target !== peerId) {
              await this.host.admissionAction?.send({ kind: 'command', command }, { target });
            }
          }
          this.host.applyAdmittedPeer(targetPeerId, targetKey);
          logDiagnostic('INFO', 'p2p.admission', 'Host issued relayed admission', {
            targetPeer: targetPeerId.slice(0, 6),
            viaPeer: peerId.slice(0, 6),
          });
        } else {
          const grant = this.session.roles.adminGrant(this.host.chatAuth.publicKey);
          if (!grant) return;
          const admission = await this.session.authority.signAdminAdmission(targetPeerId, targetKey, grant);
          this.session.roles.adminAdmissions.set(targetPeerId, admission);
          if (this.host.isLivePeerTarget(peerId)) {
            await this.host.admissionAction?.send({ kind: 'admin-admit', admission }, { target: peerId });
          }
          for (const target of this.host.admittedTargets()) {
            if (target !== peerId) {
              await this.host.admissionAction?.send({ kind: 'admin-admit', admission }, { target });
            }
          }
          this.host.applyAdmittedPeer(targetPeerId, targetKey);
          logDiagnostic('INFO', 'p2p.admission', 'Admin issued relayed admission', {
            targetPeer: targetPeerId.slice(0, 6),
            viaPeer: peerId.slice(0, 6),
          });
        }
      } else if (this.session.localAdmitted) {
        if (peerId !== targetPeerId || senderKey !== targetKey) return;
        const now = Date.now();
        const previous = this.requests.get(targetPeerId);
        if (previous !== undefined && now - previous < 1500) return;
        this.requests.set(targetPeerId, now);
        const hostTarget = this.relayTarget();
        if (!hostTarget) {
          logDiagnostic('WARN', 'p2p.admission', 'Cannot relay admission request: no live host/admin connected', {
            targetPeer: targetPeerId.slice(0, 6),
          });
          return;
        }
        this.relayedPeers.add(targetPeerId);
        await this.host.admissionAction?.send(
          {
            kind: 'relay-request',
            targetPeerId,
            targetKey,
            password: '',
            signature,
          },
          { target: hostTarget },
        );
        logDiagnostic('INFO', 'p2p.admission', 'Forwarded relayed admission request to host/admin', {
          targetPeer: targetPeerId.slice(0, 6),
          hostPeer: hostTarget.slice(0, 6),
        });
      }
    } else if (
      data.kind === 'sync-request' &&
      this.session.localAdmitted &&
      senderKey &&
      this.session.admittedPeers.get(peerId) === senderKey &&
      this.host.isLivePeerTarget(peerId)
    ) {
      await this.host.admissionAction?.send(
        {
          kind: 'sync',
          commands: this.session.roles.history,
          adminAdmissions: this.session.roles.activeAdminAdmissions(),
        },
        { target: peerId },
      );
    } else if (
      data.kind === 'summary' &&
      trustedStateSender &&
      this.session.localAdmitted &&
      Number.isSafeInteger(data.epoch) &&
      typeof data.fingerprint === 'string' &&
      /^[0-9a-f]{64}$/.test(data.fingerprint)
    ) {
      const localFingerprint = await roomStateFingerprint(this.session.authority.epoch, this.session.roles.history);
      if (
        (data.epoch !== this.session.authority.epoch || data.fingerprint !== localFingerprint) &&
        this.shouldAnswerMismatch(peerId, `${data.epoch}:${data.fingerprint}:${localFingerprint}`)
      ) {
        await this.host.authorityAction?.send(
          { kind: 'chain', chain: this.session.authority.history() },
          { target: peerId },
        );
        await this.host.admissionAction?.send(
          {
            kind: 'sync',
            commands: this.session.roles.history,
            adminAdmissions: this.session.roles.activeAdminAdmissions(),
          },
          { target: peerId },
        );
      }
    } else if (data.kind === 'sync' && trustedStateSender) {
      if (Array.isArray(data.commands) && data.commands.length <= 200) {
        await this.admin.acceptHostCommands(data.commands);
      }
      if (Array.isArray(data.adminAdmissions) && data.adminAdmissions.length <= 64) {
        for (const adm of data.adminAdmissions) {
          if (adm && typeof adm === 'object') await this.admin.acceptAdminAdmission(adm, true);
        }
      }
    } else if (data.kind === 'command' && data.command) {
      await this.admin.acceptHostCommand(data.command);
    } else if (data.kind === 'admin-admit' && data.admission) {
      const senderPeerKey = this.host.chatAuth.getKnownKey(peerId);
      if (!senderPeerKey) {
        if (this.pendingAdminAdmissions.size < 64) {
          this.pendingAdminAdmissions.set(peerId, data.admission);
        }
        return;
      }
      if (
        data.admission.adminKey === senderPeerKey ||
        data.admission.targetKey === senderPeerKey ||
        trustedStateSender
      ) {
        await this.admin.acceptAdminAdmission(data.admission);
        if (data.admission.targetPeerId === peerId && this.host.isPeerAdmin(peerId)) {
          if (!this.session.localAdmitted) await this.request(peerId);
        }
      }
    } else if (
      data.kind === 'denied' &&
      !this.session.localAdmitted &&
      !this.denied &&
      (this.session.authority.isPeerHost(peerId) || this.host.isPeerAdmin(peerId))
    ) {
      this.denied = true;
      this.host.callbacks?.onStatusChange('Senha incorreta para esta sala');
    }
  }

  /**
   * Older versions answer every `sync` with several new summaries. Answering each one again
   * multiplied packets until the room channel and the interface stopped responding.
   */
  private shouldAnswerMismatch(peerId: string, states: string): boolean {
    const now = Date.now();
    const last = this.answeredMismatches.get(peerId);
    if (last?.states === states && now - last.at < SAME_MISMATCH_REPLY_INTERVAL_MS) return false;
    this.answeredMismatches.set(peerId, { states, at: now });
    return true;
  }

  /** A new connection to a peer resets request throttling and re-affirmation. */
  public forgetConnection(peerId: string): void {
    this.requests.delete(peerId);
    this.reaffirmed.delete(peerId);
    this.answeredMismatches.delete(peerId);
  }

  public removePeer(peerId: string): void {
    this.forgetConnection(peerId);
    this.pendingAdminAdmissions.delete(peerId);
    this.relayedPeers.delete(peerId);
  }

  public clear(): void {
    this.requests.clear();
    this.answeredMismatches.clear();
    this.pendingAdminAdmissions.clear();
    this.relayedPeers.clear();
  }
}
