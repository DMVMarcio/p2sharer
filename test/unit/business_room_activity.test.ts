import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import { ConnectionState, RoomEvent, Track } from 'livekit-client';

const page = { focused: true };
const globals = {
  document: { hidden: false, hasFocus: () => page.focused, addEventListener: () => {} },
  window: { addEventListener: () => {} },
};
const previous = Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
for (const [key, value] of Object.entries(globals))
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
after(() => {
  roomNotifications.clear();
  for (const [key, descriptor] of previous)
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else delete (globalThis as any)[key];
});

const { stateStore } = await import('../../src/core/state_store.ts');
const { toastManager } = await import('../../src/hooks/useToast.ts');
const { BusinessMediaTransport } = await import('../../src/services/business_media_transport.ts');
const { BusinessRoomActivity } = await import('../../src/services/business_room_activity.ts');
const { roomNotifications } = await import('../../src/services/room_notifications.ts');
const { soundEffects } = await import('../../src/ui/sound_effects.ts');

let cues: string[] = [];
(soundEffects as any).play = (event: string) => void cues.push(event);
let toasts: any[] = [];
toastManager.subscribe((items) => (toasts = items));
const heard = () => cues.splice(0);
const texts = () => toasts.map((toast) => toast.message);

const person = (name: string, screenEnabled = false, isLocal = false) => ({
  identity: name.toLowerCase(),
  name,
  isLocal,
  screenEnabled,
});
const me = (screenEnabled = false) => person('Eu', screenEnabled, true);
const message = (id: string, text: string, isLocal = false) => ({
  id,
  senderIdentity: 'ana',
  senderName: 'Ana',
  isLocal,
  text,
  sentAt: 1,
});

beforeEach(() => {
  roomNotifications.clear();
  page.focused = true;
  stateStore.isSidebarCollapsed = true;
  cues = [];
});

test('entering announces nobody who was already there, then follows people and transmissions', () => {
  const activity = new BusinessRoomActivity();
  activity.update([me(), person('Ana', true)]);
  assert.deepEqual(heard(), ['userJoin']);
  assert.deepEqual(texts(), []);

  activity.update([me(), person('Ana', true), person('Beto')]);
  assert.deepEqual(heard(), ['userJoin']);
  assert.deepEqual(texts(), ['Beto entrou na sala']);
  assert.match(toasts[0].person.color, /^#[0-9a-f]{6}$/);

  activity.update([me(true), person('Ana'), person('Beto', true)]);
  assert.deepEqual(heard(), ['screenShareStart', 'screenShareStop', 'screenShareStart']);
  assert.equal(toasts.length, 2, 'my own transmission raises no notice');

  activity.update([me(true), person('Ana')]);
  assert.deepEqual(heard(), ['userLeave']);
  assert.deepEqual(texts(), ['Beto saiu da sala']);

  activity.leave();
  activity.leave();
  assert.deepEqual(heard(), ['userLeave']);
  assert.deepEqual(texts(), []);
});

test('live messages are announced once and stay quiet while the chat is being read', () => {
  const activity = new BusinessRoomActivity();
  activity.update([me(), person('Ana')]);
  heard();
  activity.message(message('1', 'oi'));
  activity.message(message('1', 'oi'));
  activity.message(message('2', 'minha', true));
  assert.deepEqual(heard(), ['message']);
  assert.deepEqual([toasts[0].title, toasts[0].message], ['Ana', 'oi']);
  activity.message(message('3', 'tudo bem?'));
  assert.equal(toasts[0].title, 'Ana enviou 2 mensagens');

  toasts[0].action.onAction();
  assert.equal(stateStore.isSidebarCollapsed, false, 'the notice opens the room chat');
  heard();
  roomNotifications.clear();
  activity.message(message('4', 'lendo'));
  assert.deepEqual(heard(), []);
  assert.deepEqual(texts(), []);
});

test('a reconnection reports only who really changed, even though LiveKit drops everyone first', async () => {
  const settled: string[][] = [];
  const transport = new BusinessMediaTransport({
    onParticipantsChanged: () => {},
    onPresenceSettled: (people) =>
      settled.push(people.map(({ name, screenEnabled }) => (screenEnabled ? `${name}*` : name)).slice(1)),
    onChatMessage: () => {},
    onAppEvent: () => {},
    onCaptureChanged: () => {},
    onReconnecting: () => {},
    onDisconnected: () => {},
  });
  const room = (transport as any).room;
  const remote = (name: string, sharing = false) => ({
    identity: name.toLowerCase(),
    name,
    isScreenShareEnabled: sharing,
    getTrackPublication: (source: Track.Source) =>
      sharing && source === Track.Source.ScreenShare ? { isMuted: false } : undefined,
  });
  const ana = remote('Ana', true);
  const beto = remote('Beto');
  room.state = ConnectionState.Connected;
  room.remoteParticipants.set('ana', ana).set('beto', beto);
  room.emit(RoomEvent.ParticipantConnected, beto);
  await Promise.resolve();
  assert.deepEqual(settled.splice(0), [['Ana*', 'Beto']]);

  for (const participant of [ana, beto]) {
    room.remoteParticipants.delete(participant.identity);
    room.emit(RoomEvent.ParticipantDisconnected, participant);
  }
  room.state = ConnectionState.Reconnecting;
  room.emit(RoomEvent.Reconnecting);
  await Promise.resolve();
  assert.deepEqual(settled, []);

  room.remoteParticipants.set('ana', ana);
  room.state = ConnectionState.Connected;
  room.emit(RoomEvent.Reconnected);
  await Promise.resolve();
  assert.deepEqual(settled, [['Ana*']]);
});
