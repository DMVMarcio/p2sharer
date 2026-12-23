import assert from 'node:assert/strict';
import test from 'node:test';
import { availableAppKinds, withoutUnavailableApps } from '../../src/components/business/room/room_app_filter.ts';
import { roomErrorMessage } from '../../src/components/business/room/room_error_message.ts';
import { BusinessRoomAppChannel } from '../../src/services/business_room_app_channel.ts';
import { BusinessApiError, businessRoomUrl } from '../../src/services/business_workspace.ts';

test('room app events of any size survive the packet limit, even from two senders at once', async () => {
  const packets: Uint8Array[] = [];
  const sender = new BusinessRoomAppChannel(async (packet) => void packets.push(packet));
  const event = { kind: 'data', id: 'a', payload: 'ação 日本 '.repeat(5000) };
  await Promise.all([sender.send(event), sender.send({ kind: 'sync-request' })]);

  assert.ok(packets.length > 2);
  assert.ok(packets.every((packet) => packet.length <= 14_008));
  const receiver = new BusinessRoomAppChannel(async () => {});
  const received = packets.flatMap((packet) =>
    ['ana', 'bia'].map((from) => receiver.receive(packet, from)).filter((value) => value !== undefined),
  );
  assert.deepEqual(received, [event, event, { kind: 'sync-request' }, { kind: 'sync-request' }]);
});

test('an app message with a missing chunk is dropped without affecting the next one', async () => {
  const packets: Uint8Array[] = [];
  const sender = new BusinessRoomAppChannel(async (packet) => void packets.push(packet));
  await sender.send({ payload: 'x'.repeat(40_000) });
  await sender.send({ kind: 'sync-request' });
  packets.splice(1, 1);

  const receiver = new BusinessRoomAppChannel(async () => {});
  const received = packets.map((packet) => receiver.receive(packet, 'ana')).filter((value) => value !== undefined);
  assert.deepEqual(received, [{ kind: 'sync-request' }]);
});

test('a room only offers enabled apps that need no direct connection', () => {
  const apps = [{ kind: 'notepad' }, { kind: 'chess' }, { kind: 'tunnels', desktopOnly: true }];
  const kinds = availableAppKinds(['notepad', 'tunnels'], apps);
  assert.deepEqual(kinds, ['notepad']);

  const instance = (kind: string) => ({ id: kind, kind, createdBy: 'ana', createdAt: 1 });
  assert.equal(withoutUnavailableApps({ kind: 'start', instance: instance('tunnels') }, kinds), null);
  assert.equal(withoutUnavailableApps({ kind: 'start' }, kinds), null);
  const sync = { kind: 'sync', instances: [instance('chess'), instance('notepad')], snapshots: {}, closed: [] };
  assert.deepEqual(withoutUnavailableApps(sync, kinds), { ...sync, instances: [instance('notepad')] });
});

test('workspace errors are explained by code, never with the raw server text', () => {
  const denied = roomErrorMessage(new BusinessApiError('raw', 403, 'ADMISSION_DENIED'));
  const unknown = roomErrorMessage(new BusinessApiError('raw', 500));
  assert.notEqual(denied, unknown);
  for (const message of [denied, unknown]) assert.doesNotMatch(message, /raw|business\.room/);
});

test('room links open a page that exists on the workspace website', () => {
  const config = { version: 1, orgSlug: 'acme', tenantUrl: 'https://acme.example/', apiBaseUrl: 'https://api.example' };
  assert.equal(businessRoomUrl(config, 'sala 1'), 'https://acme.example/r/sala%201');
});
