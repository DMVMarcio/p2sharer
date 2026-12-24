import type { RoomAuthority } from '../core/room/room_authority.ts';
import { parseRoomInvite, type NamedRoomInvite } from '../core/room/room_invite.ts';
import { RoomRoleLedger } from '../core/room/room_role_ledger.ts';

/** How the session learns a peer's verified identity; owned by the room manager. */
export interface RoomSessionIdentity {
  /** The directly authenticated signing key of a peer, if known. */
  knownKey(peerId: string): string | undefined;
  isVerified(peerId: string): boolean;
}

/**
 * Authorization state of one room session: the signed invite snapshot and authority chain,
 * the role ledger, who is admitted (including this client) and the current join password.
 * Every room collaborator reads admission through this one object.
 */
export class RoomSession {
  /** Host authority chain; null in rooms without a signed invitation. */
  public authority: RoomAuthority | null = null;
  public invite: string | null;
  public roomName: string;
  public snapshot: NamedRoomInvite | null = null;
  public rootKey: string | null;
  public password: string;
  /** Signing key each admitted peer was admitted with. */
  public readonly admittedPeers = new Map<string, string>();
  public readonly roles = new RoomRoleLedger(() => ({ epoch: this.authority?.epoch ?? null, snapshot: this.snapshot }));
  /** When this client last became admitted (0 while it is not); separates newcomers from existing members. */
  public admittedAt = 0;
  private admitted = false;

  /** True once this client holds a valid admission (or role) in an authority room. */
  public get localAdmitted(): boolean {
    return this.admitted;
  }

  public set localAdmitted(value: boolean) {
    if (value !== this.admitted) this.admittedAt = value ? Date.now() : 0;
    this.admitted = value;
  }

  /** Joined someone else's room with a locally owned record; ownership is not persisted. */
  public guestInOwnedRoom = false;
  private readonly identity: RoomSessionIdentity;

  /** `roomInput` is a room id or a full invitation; `roomId` is the parsed identifier. */
  constructor(roomInput: string, roomId: string, password: string, identity: RoomSessionIdentity) {
    const parsedInvite = parseRoomInvite(roomInput);
    this.invite = parsedInvite ? roomInput.trim() : null;
    this.roomName = parsedInvite && parsedInvite.version !== 3 ? parsedInvite.name : roomId.slice(0, 8);
    this.rootKey = parsedInvite?.rootKey ?? null;
    this.password = password.trim();
    this.identity = identity;
  }

  /** A verified peer admitted with its current, unbanned key. */
  public isAdmittedPeer(peerId: string): boolean {
    const key = this.identity.knownKey(peerId);
    return Boolean(
      this.identity.isVerified(peerId) &&
      key &&
      !this.roles.bannedKeys.has(key) &&
      this.admittedPeers.get(peerId) === key,
    );
  }

  /**
   * Whether room content and media may flow with a peer: always without an authority,
   * otherwise only once both this client and the peer are admitted.
   */
  public mayExchange(peerId: string): boolean {
    return !this.authority || (this.localAdmitted && this.isAdmittedPeer(peerId));
  }
}
