import { compareRoomInvites, parseRoomInvite, type RoomInvite } from '../core/room/room_invite.ts';
import { savedRooms } from '../core/room/saved_rooms.ts';

/**
 * Saves a room the user chose to keep once they are admitted, never replacing a newer
 * saved invite for the same room or one with a different root key.
 */
export async function saveRoomOnEntry(
  currentInvite: string,
  currentParsed: RoomInvite,
  isCreator: boolean,
  pass: string,
): Promise<void> {
  try {
    const existing = await savedRooms.get(currentParsed.roomId);
    const existingInvite = existing ? parseRoomInvite(existing.invite) : null;
    if (existingInvite && existingInvite.rootKey !== currentParsed.rootKey) return;
    const versionOrder = existingInvite ? compareRoomInvites(currentParsed, existingInvite) : 1;
    const retainExistingInvite = versionOrder <= 0;
    const resolvedInviteText = retainExistingInvite ? existing!.invite : currentInvite;
    const resolvedParsed = parseRoomInvite(resolvedInviteText) ?? currentParsed;
    await savedRooms.put({
      ...existing,
      roomId: currentParsed.roomId,
      invite: resolvedInviteText,
      name: resolvedParsed.version !== 3 ? resolvedParsed.name : (existing?.name ?? currentParsed.roomId.slice(0, 8)),
      customName: existing?.customName,
      saved: true,
      owned: isCreator || Boolean(existing?.owned),
      protected: Boolean(pass || existing?.protected),
      password: pass || existing?.password,
    });
  } catch (error) {
    console.warn('[Rooms] Failed to save room on entry:', error);
  }
}

/** Mirrors a room password change into its saved record, keeping it only where it was kept before. */
export async function refreshSavedRoomPassword(roomId: string, nextPassword: string | undefined): Promise<void> {
  try {
    const record = await savedRooms.get(roomId);
    if (record)
      await savedRooms.put({
        ...record,
        protected: Boolean(nextPassword),
        password: record.owned || record.password !== undefined ? nextPassword : undefined,
      });
  } catch (error) {
    console.warn('[Rooms] Failed to refresh saved password:', error);
  }
}
