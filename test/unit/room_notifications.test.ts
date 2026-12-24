import assert from 'node:assert/strict';
import { after, beforeEach, mock, test } from 'node:test';

// The service talks to the page, the toast stack and the native host; only those edges are replaced.
const page = { hidden: false, focused: true };
const pageListeners = new Map<string, () => void>();
const storage = new Map<string, string>();
let commands: Array<{ command: string; args: any }> = [];
let nextCallback = 0;
let activate: ((event: { payload: string }) => void) | undefined;
const callbacks = new Map<number, (event: { payload: string }) => void>();

const globals = {
  isTauri: true,
  localStorage: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
  },
  document: {
    get hidden() {
      return page.hidden;
    },
    hasFocus: () => page.focused,
    addEventListener: (type: string, listener: () => void) => pageListeners.set(type, listener),
    createElement: () => ({ getContext: () => null }),
  },
  window: {
    addEventListener: (type: string, listener: () => void) => pageListeners.set(type, listener),
    __TAURI_INTERNALS__: {
      transformCallback: (callback: (event: { payload: string }) => void) => {
        callbacks.set(++nextCallback, callback);
        return nextCallback;
      },
      invoke: async (command: string, args: any) => {
        if (command === 'plugin:event|listen') activate = callbacks.get(args.handler);
        else if (command.includes('room_notification')) commands.push({ command, args });
        return null;
      },
    },
  },
};
const previous = Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
for (const [key, value] of Object.entries(globals))
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
after(() => {
  mock.timers.reset();
  for (const [key, descriptor] of previous)
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else delete (globalThis as any)[key];
});

const { stateStore } = await import('../../src/core/state_store.ts');
const { toastManager } = await import('../../src/hooks/useToast.ts');
const { saveWindowsNotifications } = await import('../../src/core/ui/notification_preferences.ts');
const { roomNotifications } = await import('../../src/services/room_notifications.ts');

let toasts: any[] = [];
toastManager.subscribe((items) => (toasts = items));
const ana = { id: 'ana', name: 'Ana' };
const beto = { id: 'beto', name: 'Beto' };
const say = (text: string, person = ana) =>
  roomNotifications.message({ id: text, sender: person.name, authorId: person.id, text, timestamp: 1 } as any);
const setChatOpen = (open: boolean) =>
  stateStore.set((state) => {
    state.isSidebarCollapsed = !open;
    state.sidebarTab = 'chat';
  });
async function advance(ms: number) {
  mock.timers.tick(ms);
  for (let turn = 0; turn < 10; turn++) await Promise.resolve();
}
const shown = () =>
  commands.filter(({ command }) => command === 'show_room_notification').map(({ args }) => [args.title, args.body]);

// One clock for the whole file: the service and the toast stack keep timers across tests.
mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
beforeEach(() => {
  Object.assign(page, { hidden: false, focused: true });
  storage.clear();
  setChatOpen(false);
  roomNotifications.clear();
  commands = [];
});

test('a single message shows its content and a burst becomes one counted notice in both channels', async () => {
  page.focused = false;
  say('**oi**');
  await advance(0);
  assert.equal(toasts.length, 1);
  assert.deepEqual([toasts[0].title, toasts[0].message, toasts[0].person], ['Ana', 'oi', ana]);
  for (const text of ['dois', 'três', 'quatro']) say(text);
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].title, 'Ana enviou 4 mensagens');
  await advance(3999);
  assert.deepEqual(shown(), [['Ana', 'oi']], 'the burst waits instead of alerting for every message');
  await advance(1);
  assert.deepEqual(shown().at(-1), ['Ana enviou 4 mensagens', 'quatro']);
  const keys = new Set(commands.map(({ args }) => args.key));
  assert.equal(keys.size, 1, 'updates replace the same Windows notification');
  say('oi do Beto', beto);
  await advance(0);
  assert.deepEqual(shown().at(-1), ['Beto', 'oi do Beto']);
});

test('Windows notifications stay out of the way while the app is in use, when disabled, and after returning', async () => {
  say('focused');
  roomNotifications.joined(ana, false);
  page.focused = false;
  saveWindowsNotifications(false);
  say('disabled');
  await advance(5000);
  assert.deepEqual(commands, []);
  saveWindowsNotifications(true);
  say('visible');
  await advance(0);
  say('pending');
  page.focused = true;
  pageListeners.get('focus')!();
  await advance(60_000);
  assert.deepEqual(
    commands.map(({ command }) => command),
    ['show_room_notification', 'clear_room_notifications'],
  );
  page.focused = false;
  say('again');
  await advance(0);
  assert.deepEqual(shown().at(-1), ['Ana', 'again'], 'the count starts over once seen');
});

test('arrivals and departures group people, and a reconnection is not announced', async () => {
  page.focused = false;
  roomNotifications.joined(ana, false);
  roomNotifications.joined(beto, false);
  await advance(1500);
  assert.deepEqual(shown(), [['2 pessoas entraram na sala', 'Ana, Beto']]);
  assert.equal(toasts.at(-1).message, 'Ana, Beto');
  roomNotifications.left(ana);
  assert.deepEqual(toasts.map((toast) => toast.message).sort(), ['Ana saiu da sala', 'Beto entrou na sala']);
  roomNotifications.joined(ana, true);
  assert.deepEqual(
    toasts.map((toast) => toast.message),
    ['Beto entrou na sala'],
  );
  await advance(60_000);
  assert.ok(!shown().some(([title]) => title.includes('saiu')));
  roomNotifications.joined({ id: 'carla', name: 'Carla' }, true);
  assert.equal(toasts.length, 0, 'people already in the room are not arrivals');
});

test('messages already on screen raise no toast and opening the chat dismisses waiting ones', () => {
  setChatOpen(true);
  say('visible in the chat');
  assert.equal(toasts.length, 0);
  page.hidden = true;
  say('while minimized');
  assert.equal(toasts.length, 1);
  page.hidden = false;
  setChatOpen(false);
  setChatOpen(true);
  assert.equal(toasts.length, 0);
});

test('activating a message notification opens the chat', async () => {
  page.focused = false;
  say('oi');
  await advance(0);
  activate!({ payload: 'join' });
  assert.equal(stateStore.isSidebarCollapsed, true);
  activate!({ payload: 'message' });
  assert.equal(stateStore.isSidebarCollapsed, false);
});
