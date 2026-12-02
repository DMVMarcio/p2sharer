import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createAuthenticatedInvite,
  formatRoomInvite,
  parseRoomInvite,
  signRoomInvite,
} from '../../src/core/room/room_invite.ts';
import { PeerAuthenticator } from '../../src/core/network/peer_auth.ts';
import { savedRooms } from '../../src/core/room/saved_rooms.ts';
import { refreshSavedRoomPassword, saveRoomOnEntry } from '../../src/services/room_saved_entry.ts';

test('entering a room saves it once and never replaces a newer saved invitation', async () => {
  const created = await createAuthenticatedInvite('Entry room');
  const original = parseRoomInvite(created.invite);
  assert.ok(original && original.version === 4);
  const host = await PeerAuthenticator.create(original.roomId, 'entry-owner', created.identity);
  const renamed = await signRoomInvite({ ...original, name: 'Renamed entry', revision: 2 }, host);
  const renamedText = formatRoomInvite(renamed);
  try {
    await saveRoomOnEntry(renamedText, renamed, false, 'secret');
    let saved = await savedRooms.get(original.roomId);
    assert.equal(saved?.invite, renamedText);
    assert.equal(saved?.name, 'Renamed entry');
    assert.equal(saved?.saved, true);
    assert.equal(saved?.owned, false);
    assert.equal(saved?.password, 'secret');

    // Entering again through the older invitation keeps the newer saved one and its password.
    await saveRoomOnEntry(created.invite, original, false, '');
    saved = await savedRooms.get(original.roomId);
    assert.equal(saved?.invite, renamedText);
    assert.equal(saved?.name, 'Renamed entry');
    assert.equal(saved?.password, 'secret');
    assert.equal(saved?.protected, true);
  } finally {
    await savedRooms.remove(original.roomId);
  }
});

test('a password change updates the saved record only where the password was kept', async () => {
  const created = await createAuthenticatedInvite('Password room');
  const invite = parseRoomInvite(created.invite);
  assert.ok(invite);
  try {
    await savedRooms.put({
      roomId: invite.roomId,
      invite: created.invite,
      name: 'Password room',
      saved: true,
      owned: false,
    });
    await refreshSavedRoomPassword(invite.roomId, 'changed');
    let saved = await savedRooms.get(invite.roomId);
    assert.equal(saved?.protected, true);
    assert.equal(saved?.password, undefined, 'a guest that never kept the password does not start keeping it');

    await savedRooms.put({ ...saved!, owned: true });
    await refreshSavedRoomPassword(invite.roomId, 'owner-secret');
    saved = await savedRooms.get(invite.roomId);
    assert.equal(saved?.password, 'owner-secret');

    await refreshSavedRoomPassword(invite.roomId, undefined);
    saved = await savedRooms.get(invite.roomId);
    assert.equal(saved?.protected, false);
    assert.equal(saved?.password, undefined);
  } finally {
    await savedRooms.remove(invite.roomId);
  }
});
