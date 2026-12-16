import { PeerAuthenticator } from '../network/peer_auth.ts';

export interface AuthorityTransfer {
  roomId: string;
  epoch: number;
  previousKey: string;
  nextKey: string;
  nextPeerId: string;
  previousSignature: string;
  nextSignature: string;
}

export interface HostCommand {
  roomId: string;
  epoch: number;
  sequence: number;
  kind: 'admit' | 'kick' | 'password' | 'admin' | 'revoke-admin';
  targetPeerId?: string;
  targetKey?: string;
  password?: string;
  signature: string;
}

/** The host's signed choice of room banner; an empty hash means the room has none. */
export interface RoomBannerDescriptor {
  roomId: string;
  epoch: number;
  revision: number;
  hash: string;
  size: number;
  signature: string;
}

export interface AdminAdmission {
  roomId: string;
  epoch: number;
  targetPeerId: string;
  targetKey: string;
  adminKey: string;
  grant: HostCommand;
  signature: string;
}

const transferData = (value: AuthorityTransfer) => [
  value.roomId, value.epoch, value.previousKey, value.nextKey, value.nextPeerId,
];
const commandData = (value: HostCommand) => [
  value.roomId, value.epoch, value.sequence, value.kind,
  value.targetPeerId ?? null, value.targetKey ?? null, value.password ?? null,
];
const adminAdmissionData = (value: AdminAdmission) => [
  value.roomId, value.epoch, value.targetPeerId, value.targetKey,
  value.adminKey, value.grant.sequence,
];
const bannerData = (value: RoomBannerDescriptor) => [
  value.roomId, value.epoch, value.revision, value.hash, value.size,
];

export class RoomAuthority {
  readonly roomId: string;
  readonly rootKey: string;
  currentKey: string;
  epoch = 0;
  commandSequence = Date.now() * 1000;
  private readonly seenCommands = new Set<string>();
  private readonly chain: AuthorityTransfer[] = [];
  private readonly auth: PeerAuthenticator;

  constructor(roomId: string, rootKey: string, auth: PeerAuthenticator) {
    this.roomId = roomId;
    this.rootKey = rootKey;
    this.currentKey = rootKey;
    this.auth = auth;
  }

  isLocalHost(): boolean { return this.auth.publicKey === this.currentKey; }
  isPeerHost(peerId: string): boolean { return this.auth.getKnownKey(peerId) === this.currentKey; }
  history(): AuthorityTransfer[] { return [...this.chain]; }

  nextSnapshotRevision(): number {
    if (!this.isLocalHost()) throw new Error('Only the authenticated host may update room metadata');
    this.commandSequence = Math.max(this.commandSequence + 1, Date.now() * 1000);
    return this.commandSequence;
  }

  observeRevision(revision: number): void {
    if (Number.isSafeInteger(revision) && revision > this.commandSequence) this.commandSequence = revision;
  }

  async proposeTransfer(nextKey: string, nextPeerId: string): Promise<Omit<AuthorityTransfer, 'nextSignature'>> {
    if (!this.isLocalHost() || !/^04[0-9a-f]{128}$/.test(nextKey) || !nextPeerId) {
      throw new Error('Only the authenticated host may transfer authority');
    }
    const transfer = {
      roomId: this.roomId, epoch: this.epoch + 1,
      previousKey: this.currentKey, nextKey, nextPeerId,
    };
    return { ...transfer, previousSignature: await this.auth.signControl('transfer', transferData({
      ...transfer, previousSignature: '', nextSignature: '',
    })) };
  }

  async acceptTransfer(proposal: Omit<AuthorityTransfer, 'nextSignature'>): Promise<AuthorityTransfer> {
    if (proposal.nextKey !== this.auth.publicKey || proposal.roomId !== this.roomId ||
        proposal.previousKey !== this.currentKey || proposal.epoch !== this.epoch + 1 ||
        !await this.auth.verifyControl('transfer', transferData({ ...proposal, nextSignature: '' }),
          proposal.previousSignature, this.currentKey)) {
      throw new Error('Invalid ownership transfer');
    }
    const nextSignature = await this.auth.signControl('transfer-accept',
      [...transferData({ ...proposal, nextSignature: '' }), proposal.previousSignature]);
    return { ...proposal, nextSignature };
  }

  async applyTransfer(transfer: AuthorityTransfer): Promise<boolean> {
    if (transfer.roomId !== this.roomId || transfer.epoch !== this.epoch + 1 ||
        transfer.previousKey !== this.currentKey || !transfer.nextPeerId ||
        !/^04[0-9a-f]{128}$/.test(transfer.nextKey)) return false;
    if (!await this.auth.verifyControl('transfer', transferData(transfer),
      transfer.previousSignature, this.currentKey)) return false;
    if (!await this.auth.verifyControl('transfer-accept',
      [...transferData(transfer), transfer.previousSignature], transfer.nextSignature, transfer.nextKey)) return false;
    this.chain.push(transfer);
    this.currentKey = transfer.nextKey;
    this.epoch = transfer.epoch;
    this.commandSequence = Date.now() * 1000;
    this.seenCommands.clear();
    return true;
  }

  async importChain(chain: AuthorityTransfer[]): Promise<boolean> {
    if (!Array.isArray(chain) || chain.length > 100) return false;
    for (const transfer of chain) {
      if (transfer.epoch <= this.epoch) continue;
      if (!await this.applyTransfer(transfer)) return false;
    }
    return true;
  }

  async makeCommand(kind: HostCommand['kind'], fields: Partial<HostCommand>): Promise<HostCommand> {
    if (!this.isLocalHost()) throw new Error('Only the authenticated host may issue room commands');
    const command: HostCommand = {
      roomId: this.roomId, epoch: this.epoch, sequence: ++this.commandSequence,
      kind, ...fields, signature: '',
    };
    command.signature = await this.auth.signControl('host-command', commandData(command));
    return command;
  }

  async verifyCommand(command: HostCommand): Promise<boolean> {
    if (!command || command.roomId !== this.roomId || command.epoch !== this.epoch ||
        !Number.isSafeInteger(command.sequence) || command.sequence <= 0 ||
        !['admit', 'kick', 'password', 'admin', 'revoke-admin'].includes(command.kind)) return false;
    const identifier = `${command.epoch}:${command.sequence}`;
    if (this.seenCommands.has(identifier)) return false;
    if (command.kind === 'password' && (typeof command.password !== 'string' || command.password.length > 128)) return false;
    if (command.kind !== 'password' && (!command.targetPeerId || !command.targetKey)) return false;
    if (!await this.auth.verifyControl('host-command', commandData(command), command.signature, this.currentKey)) return false;
    this.seenCommands.add(identifier);
    this.commandSequence = Math.max(this.commandSequence, command.sequence);
    return true;
  }

  /** The signing key that owned the room during an epoch, when its transfer is known. */
  private keyAt(epoch: number): string | undefined {
    return epoch === 0 ? this.rootKey : this.chain.find((transfer) => transfer.epoch === epoch)?.nextKey;
  }

  async signBanner(hash: string, size: number, previousRevision = 0): Promise<RoomBannerDescriptor> {
    const revision = Math.max(this.nextSnapshotRevision(), previousRevision + 1);
    const descriptor: RoomBannerDescriptor = {
      roomId: this.roomId, epoch: this.epoch, revision, hash, size, signature: '',
    };
    descriptor.signature = await this.auth.signControl('room-banner', bannerData(descriptor));
    return descriptor;
  }

  /** Any member may relay a banner, so it stands on the signature of that epoch's host. */
  async verifyBanner(descriptor: RoomBannerDescriptor): Promise<boolean> {
    const key = this.keyAt(descriptor.epoch);
    return Boolean(key && descriptor.roomId === this.roomId && descriptor.epoch <= this.epoch &&
      await this.auth.verifyControl('room-banner', bannerData(descriptor), descriptor.signature, key));
  }

  async verifyGrant(command: HostCommand): Promise<boolean> {
    return Boolean(command && command.roomId === this.roomId && command.epoch === this.epoch &&
      command.kind === 'admin' && Number.isSafeInteger(command.sequence) && command.sequence > 0 &&
      typeof command.targetPeerId === 'string' && command.targetPeerId.length > 0 &&
      typeof command.targetKey === 'string' && /^04[0-9a-f]{128}$/.test(command.targetKey) &&
      await this.auth.verifyControl('host-command', commandData(command), command.signature, this.currentKey));
  }

  async signAdminAdmission(targetPeerId: string, targetKey: string, grant: HostCommand): Promise<AdminAdmission> {
    if (grant.targetKey !== this.auth.publicKey || !await this.verifyGrant(grant)) {
      throw new Error('Administrator credential is invalid');
    }
    const admission: AdminAdmission = {
      roomId: this.roomId, epoch: this.epoch, targetPeerId, targetKey,
      adminKey: this.auth.publicKey, grant, signature: '',
    };
    admission.signature = await this.auth.signControl('admin-admission', adminAdmissionData(admission));
    return admission;
  }

  async verifyAdminAdmission(admission: AdminAdmission): Promise<boolean> {
    return Boolean(admission && admission.roomId === this.roomId && admission.epoch === this.epoch &&
      typeof admission.targetPeerId === 'string' && admission.targetPeerId.length > 0 &&
      typeof admission.targetKey === 'string' && /^04[0-9a-f]{128}$/.test(admission.targetKey) &&
      admission.adminKey === admission.grant?.targetKey && await this.verifyGrant(admission.grant) &&
      await this.auth.verifyControl('admin-admission', adminAdmissionData(admission),
        admission.signature, admission.adminKey));
  }
}
