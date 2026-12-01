import type { AdminAdmission, HostCommand } from './room_authority.ts';
import type { NamedRoomInvite } from './room_invite.ts';
import { latestAdminCommand } from './room_state_sync.ts';

/** The authority epoch and signed room snapshot the ledger evaluates roles against. */
export interface RoleLedgerContext {
  /** Current authority epoch, or null in rooms without an authority. */
  epoch: number | null;
  snapshot: NamedRoomInvite | null;
}

const MAX_HISTORY = 200;
const MAX_ADMIN_ADMISSIONS = 64;

const isRoleCommand = (command: HostCommand) => command.kind === 'admin' || command.kind === 'revoke-admin';

/**
 * Signed host commands (admissions, kicks, admin grants, passwords), admin-issued admissions
 * and banned keys for one room. Role grants survive the history bound so a long room never
 * forgets who its administrators are.
 */
export class RoomRoleLedger {
  /** Bounded command history, oldest first; shared with peers in `sync` packets. */
  public history: HostCommand[] = [];
  /** Admin-signed admissions by admitted peer id. */
  public readonly adminAdmissions = new Map<string, AdminAdmission>();
  public readonly bannedKeys = new Set<string>();
  private passwordEpoch = -1;
  private passwordSequence = -1;
  private readonly context: () => RoleLedgerContext;

  constructor(context: () => RoleLedgerContext) {
    this.context = context;
  }

  public has(command: Pick<HostCommand, 'epoch' | 'sequence'>): boolean {
    return this.history.some((item) => item.epoch === command.epoch && item.sequence === command.sequence);
  }

  /** Appends a command unless already known, keeping the latest role per key within the bound. */
  public record(command: HostCommand): boolean {
    if (this.has(command)) return false;
    this.history.push(command);
    this.retain();
    return true;
  }

  /** Whether any admission was ever issued for this key (a returning member skips the password). */
  public wasAdmitted(key: string): boolean {
    return this.history.some((command) => command.kind === 'admit' && command.targetKey === key);
  }

  /** The newest admission of one peer identity, optionally limited to an epoch. */
  public latestAdmission(peerId: string, key: string, epoch?: number): HostCommand | undefined {
    for (let i = this.history.length - 1; i >= 0; i--) {
      const command = this.history[i];
      if (
        command.kind === 'admit' &&
        command.targetPeerId === peerId &&
        command.targetKey === key &&
        (epoch === undefined || command.epoch === epoch)
      )
        return command;
    }
    return undefined;
  }

  public hasAdminGrant(key: string): boolean {
    const { epoch, snapshot } = this.context();
    if (epoch === null || this.bannedKeys.has(key)) return false;
    const latest = latestAdminCommand(this.history, epoch, key);
    // A newer signed snapshot outranks commands it already folded into its admin list.
    if (snapshot?.epoch === epoch && (!latest || latest.sequence <= snapshot.revision)) {
      return snapshot.adminKeys.includes(key);
    }
    return latest?.kind === 'admin';
  }

  /** The admin command backing a current grant, used to sign admin-issued admissions. */
  public adminGrant(key: string): HostCommand | undefined {
    const { epoch } = this.context();
    if (epoch === null || !this.hasAdminGrant(key)) return undefined;
    return this.history
      .filter((command) => command.epoch === epoch && command.kind === 'admin' && command.targetKey === key)
      .sort((left, right) => right.sequence - left.sequence)[0];
  }

  /** Keys currently holding admin, from commands and the signed snapshot. */
  public activeAdminKeys(): string[] {
    const { epoch, snapshot } = this.context();
    if (epoch === null) return [];
    const keys = new Set<string>();
    for (const command of this.history)
      if (command.epoch === epoch && command.targetKey && isRoleCommand(command)) keys.add(command.targetKey);
    if (snapshot?.epoch === epoch) for (const key of snapshot.adminKeys) keys.add(key);
    return [...keys].filter((key) => this.hasAdminGrant(key)).sort();
  }

  /** Admin-issued admissions still valid to replay to peers. */
  public activeAdminAdmissions(): AdminAdmission[] {
    const { epoch } = this.context();
    return [...this.adminAdmissions.values()]
      .filter(
        (admission) =>
          !this.bannedKeys.has(admission.adminKey) &&
          !this.bannedKeys.has(admission.targetKey) &&
          (epoch === null || admission.epoch === epoch),
      )
      .slice(-MAX_ADMIN_ADMISSIONS);
  }

  /** Drops admissions signed by an administrator who lost the role. */
  public dropAdmissionsBy(adminKey: string): void {
    if (this.hasAdminGrant(adminKey)) return;
    for (const [peerId, admission] of this.adminAdmissions)
      if (admission.adminKey === adminKey) this.adminAdmissions.delete(peerId);
  }

  /** True until any password command has been applied; then the room password is authoritative. */
  public get passwordUnset(): boolean {
    return this.passwordSequence === -1;
  }

  /** Applies a password command only when newer than the last one applied. */
  public applyPassword(command: Pick<HostCommand, 'epoch' | 'sequence'>): boolean {
    if (
      command.epoch < this.passwordEpoch ||
      (command.epoch === this.passwordEpoch && command.sequence <= this.passwordSequence)
    )
      return false;
    this.passwordEpoch = command.epoch;
    this.passwordSequence = command.sequence;
    return true;
  }

  private retain(): void {
    const latestRoles = new Map<string, HostCommand>();
    for (const command of this.history) {
      if (!isRoleCommand(command) || !command.targetKey) continue;
      const key = `${command.epoch}:${command.targetKey}`;
      if ((latestRoles.get(key)?.sequence ?? -1) < command.sequence) latestRoles.set(key, command);
    }
    const roles = [...latestRoles.values()].sort((left, right) => left.sequence - right.sequence).slice(-MAX_HISTORY);
    const otherLimit = MAX_HISTORY - roles.length;
    const others = otherLimit > 0 ? this.history.filter((command) => !isRoleCommand(command)).slice(-otherLimit) : [];
    this.history = [...roles, ...others];
  }
}
