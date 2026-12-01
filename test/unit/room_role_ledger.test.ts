import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AdminAdmission, HostCommand } from '../../src/core/room/room_authority.ts';
import type { NamedRoomInvite } from '../../src/core/room/room_invite.ts';
import { RoomRoleLedger } from '../../src/core/room/room_role_ledger.ts';

let sequence = 0;
const command = (kind: HostCommand['kind'], extra: Partial<HostCommand> = {}): HostCommand => ({
  roomId: 'room',
  epoch: 1,
  sequence: ++sequence,
  kind,
  signature: `sig-${sequence}`,
  ...extra,
});

test('administrator grants survive a long history of kicks and admissions', () => {
  const ledger = new RoomRoleLedger(() => ({ epoch: 1, snapshot: null }));
  ledger.record(command('admin', { targetKey: 'admin-key' }));
  for (let index = 0; index < 250; index++) {
    ledger.record(command(index % 2 ? 'kick' : 'admit', { targetPeerId: `p${index}`, targetKey: `k${index}` }));
  }
  assert.ok(ledger.history.length <= 200);
  assert.equal(ledger.hasAdminGrant('admin-key'), true, 'the grant is retained past the history bound');
  assert.equal(ledger.adminGrant('admin-key')?.kind, 'admin');
  assert.equal(ledger.wasAdmitted('k248'), true);
  assert.equal(ledger.wasAdmitted('k0'), false, 'old admissions roll off');

  const latest = ledger.history.at(-1)!;
  assert.equal(ledger.record(latest), false, 'a known command is not recorded twice');
});

test('a newer signed snapshot outranks the commands it already includes', () => {
  let snapshot: NamedRoomInvite | null = null;
  const ledger = new RoomRoleLedger(() => ({ epoch: 1, snapshot }));
  const grant = command('admin', { targetKey: 'a' });
  ledger.record(grant);
  ledger.record(command('admin', { targetKey: 'b' }));
  assert.deepEqual(ledger.activeAdminKeys(), ['a', 'b']);

  snapshot = { epoch: 1, revision: grant.sequence + 5, adminKeys: ['b'] } as NamedRoomInvite;
  assert.equal(ledger.hasAdminGrant('a'), false, 'the snapshot revoked a');
  ledger.record(command('admin', { targetKey: 'a', sequence: grant.sequence + 10 }));
  assert.equal(ledger.hasAdminGrant('a'), true, 'a grant newer than the snapshot applies');

  ledger.bannedKeys.add('b');
  assert.deepEqual(ledger.activeAdminKeys(), ['a'], 'banned keys never hold a role');
  assert.equal(new RoomRoleLedger(() => ({ epoch: null, snapshot: null })).hasAdminGrant('a'), false);
});

test('admin admissions follow the issuing administrator and password commands only move forward', () => {
  const ledger = new RoomRoleLedger(() => ({ epoch: 1, snapshot: null }));
  const grant = command('admin', { targetKey: 'admin' });
  ledger.record(grant);
  const admission = (peer: string, epoch = 1): AdminAdmission => ({
    roomId: 'room',
    epoch,
    targetPeerId: peer,
    targetKey: `${peer}-key`,
    adminKey: 'admin',
    grant,
    signature: 'sig',
  });
  ledger.adminAdmissions.set('guest', admission('guest'));
  ledger.adminAdmissions.set('stale', admission('stale', 0));
  assert.deepEqual(
    ledger.activeAdminAdmissions().map((item) => item.targetPeerId),
    ['guest'],
    'admissions from another epoch are not replayed',
  );
  ledger.dropAdmissionsBy('admin');
  assert.equal(ledger.adminAdmissions.size, 2, 'a current admin keeps its admissions');
  ledger.record(command('revoke-admin', { targetKey: 'admin' }));
  ledger.dropAdmissionsBy('admin');
  assert.equal(ledger.adminAdmissions.size, 0);

  assert.equal(ledger.passwordUnset, true);
  assert.equal(ledger.applyPassword({ epoch: 1, sequence: 10 }), true);
  assert.equal(ledger.applyPassword({ epoch: 1, sequence: 9 }), false, 'an older password is ignored');
  assert.equal(ledger.applyPassword({ epoch: 2, sequence: 1 }), true, 'a new epoch restarts the sequence');
  assert.equal(ledger.passwordUnset, false);

  const self = command('admit', { targetPeerId: 'me', targetKey: 'my-key', epoch: 2 });
  ledger.record(self);
  assert.equal(ledger.latestAdmission('me', 'my-key'), self);
  assert.equal(ledger.latestAdmission('me', 'my-key', 1), undefined);
});
