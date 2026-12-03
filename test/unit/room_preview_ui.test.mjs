import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';

const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost', pretendToBeVisual: true });
for (const key of ['window', 'document', 'HTMLElement', 'Element', 'Node', 'Event', 'localStorage'])
  globalThis[key] = dom.window[key];
globalThis.requestAnimationFrame = dom.window.requestAnimationFrame.bind(dom.window);
globalThis.cancelAnimationFrame = dom.window.cancelAnimationFrame.bind(dom.window);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const require = createRequire(import.meta.url);
let revision = 0;
const listeners = new Set();
let closed = 0;
let left = 0;
const joined = [];
let discovery;
let ready = Promise.resolve();
globalThis.previewUi = {
  roomService: {
    pendingJoinInvite: 'saved-fixture',
    pendingJoinPassword: 'remembered-fixture',
    pendingJoinAsOwner: true,
    pendingJoinError: '',
    joinOutcome: 'admitted',
    joinError: '',
    roomStatusText: 'Connecting',
    async startRoomPreview(manager, callbacks) {
      await manager.join(callbacks);
    },
    async stopRoomPreview(manager) {
      await ready.catch(() => {});
      await manager.leave();
    },
    async joinRoom(...args) {
      const { preview, signal, ...options } = args[3];
      joined.push([...args.slice(0, 3), options]);
      previewUi.adopted = preview;
      previewUi.signal = signal;
    },
    async leaveRoom() {
      left++;
    },
  },
  store: { username: 'Viewer', getTurnConfig: () => undefined },
  savedRooms: {
    fixture: { roomId: 'fixture', saved: true, invite: 'saved-fixture', name: 'Fixture room' },
    ['c'.repeat(32)]: { roomId: 'c'.repeat(32), saved: true, invite: 'saved-short-fixture', name: 'Saved short room' },
  },
  subscribe: (fn) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
  snapshot: () => revision,
  close: () => closed++,
  discover: (callbacks) => {
    discovery = callbacks;
    return ready;
  },
  release: () => left++,
};
const bundle = await build({
  stdin: {
    contents: "export { JoinRoomModal } from './src/components/modals/room/JoinRoomModal.tsx';",
    resolveDir: process.cwd(),
  },
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
  jsx: 'automatic',
  plugins: [
    {
      name: 'preview-fixture',
      setup(builder) {
        builder.onResolve(
          { filter: /useModal$|useRoom$|room_service$|state_store$|group_room$|room_invite_validation$|saved_rooms$/ },
          (args) => ({ path: args.path, namespace: 'fixture' }),
        );
        builder.onLoad({ filter: /.*/, namespace: 'fixture' }, (args) => ({
          contents: args.path.endsWith('useModal')
            ? 'export const useModal = () => ({ closeModal: globalThis.previewUi.close });'
            : args.path.endsWith('useRoom')
              ? "import { useSyncExternalStore } from 'react'; export const useRoom = () => { useSyncExternalStore(globalThis.previewUi.subscribe, globalThis.previewUi.snapshot); return globalThis.previewUi.roomService; };"
              : args.path.endsWith('room_service')
                ? 'export const roomService = globalThis.previewUi.roomService;'
                : args.path.endsWith('state_store')
                  ? 'export const stateStore = globalThis.previewUi.store;'
                  : args.path.endsWith('group_room')
                    ? 'export class GroupRoomManager { join(callbacks) { return globalThis.previewUi.discover(callbacks); } getInvite() { return globalThis.previewUi.resolvedInvite; } requestPreview() {} hasAdmitterOnline() { return globalThis.previewUi.admitterOnline ?? true; } hasVerifiedIdentityPeers() { return globalThis.previewUi.verifiedIdentityPeers ?? true; } isRoomHost() { return globalThis.previewUi.isHost ?? false; } async leave() { globalThis.previewUi.release(); } }'
                    : args.path.endsWith('saved_rooms')
                      ? 'export const savedRooms = { get: async (id) => globalThis.previewUi.savedRooms?.[id] };'
                      : "export const verifyRoomInvite = async (code) => code.startsWith('unsaved-') ? { version: 4, roomId: code, name: 'Signed Unsaved Room' } : { version: 4, roomId: 'fixture', name: 'Fixture room' };",
        }));
        builder.onResolve({ filter: /^[^./]/ }, (args) => ({
          path: pathToFileURL(require.resolve(args.path)).href,
          external: true,
        }));
      },
    },
  ],
});

const { JoinRoomModal } = await import(
  'data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64')
);
const { createRoot } = await import('react-dom/client');
const root = createRoot(document.getElementById('root'));
async function submit() {
  await act(async () => {
    document.querySelector('form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  });
}
async function outcome(state, error = '') {
  await act(async () => {
    Object.assign(previewUi.roomService, { joinOutcome: state, joinError: error });
    revision++;
    listeners.forEach((fn) => fn());
  });
}
after(async () => {
  await act(async () => root.unmount());
  dom.window.close();
  delete globalThis.previewUi;
});

test('a saved room previews people and keeps connection and password errors in the dialog until admitted', async () => {
  await act(async () => root.render(React.createElement(JoinRoomModal)));
  assert.ok(document.querySelector('[role="dialog"]'));
  assert.equal(joined.length, 0);
  assert.equal(
    document.getElementById('join-room-password'),
    null,
    'a remembered password must not expose the field before protection is confirmed',
  );
  await act(async () =>
    discovery.onPreview({
      name: 'Online room',
      protected: false,
      participants: [{ id: 'host', name: 'Host', color: '#06b6d4' }],
    }),
  );
  assert.equal(document.getElementById('join-room-password'), null, 'an unprotected room must not request a password');
  await act(async () =>
    discovery.onPreview({
      name: 'Online room',
      protected: true,
      participants: [{ id: 'host', name: 'Host', color: '#06b6d4' }],
    }),
  );
  assert.ok(document.querySelector('li').textContent.includes('Host'));
  const host = { id: 'host', name: 'Host', color: '#06b6d4' };
  const guest = { id: 'guest', name: 'Guest', color: '#ff8844' };
  await act(async () => discovery.onPreview({ name: 'Online room', protected: true, participants: [host, guest] }));
  const originalRows = [...document.querySelectorAll('.join-room-participants li')];
  await act(async () =>
    discovery.onPreview({ name: 'Online room', protected: true, participants: [{ ...guest, color: '#123456' }, host] }),
  );
  const updatedRows = [...document.querySelectorAll('.join-room-participants li')];
  assert.ok(
    updatedRows.length === originalRows.length && updatedRows.every((row, index) => row === originalRows[index]),
    'responses from different members must update identities without moving existing rows',
  );
  assert.equal(document.getElementById('join-room-password').value, 'remembered-fixture');
  const releasedBefore = left;
  await submit();
  assert.ok(previewUi.adopted, 'entry must adopt the discovery connection');
  assert.equal(left, releasedBefore, 'entry must not disconnect and redo the WebRTC handshake');
  assert.equal(closed, 0, 'an old admission result must not close a new attempt');
  assert.equal(joined.length, 1);
  assert.deepEqual(joined[0], ['saved-fixture', 'remembered-fixture', true, { waitForAdmission: false }]);
  assert.equal(document.querySelector('button[type="submit"]').disabled, true);
  await outcome('error', 'Senha incorreta para esta sala');
  assert.ok(document.querySelector('[role="alert"]'));
  assert.equal(document.getElementById('join-room-password').disabled, false);
  assert.equal(closed, 0);
  await submit();
  assert.equal(joined.length, 2);
  await outcome('admitted');
  assert.equal(closed, 1);
  await act(async () => root.render(null));
});

test('unmount during discovery releases the connection after initialization without joining', async () => {
  Object.assign(previewUi.roomService, { pendingJoinInvite: 'another-fixture', pendingJoinAsOwner: false });
  let resolve;
  ready = new Promise((done) => {
    resolve = done;
  });
  const before = left;
  await act(async () => root.render(React.createElement(JoinRoomModal)));
  await act(async () => root.render(null));
  assert.equal(left, before);
  await act(async () => {
    resolve();
    await ready;
  });
  assert.equal(left, before + 1);
  assert.equal(joined.length, 2);
});

test('an unanswered discovery allows immediate entry and closes on local waiting readiness', async () => {
  ready = Promise.resolve();
  Object.assign(previewUi.roomService, {
    pendingJoinInvite: 'empty-fixture',
    pendingJoinPassword: '',
    pendingJoinAsOwner: false,
    pendingJoinError: '',
    joinOutcome: 'admitted',
  });
  const before = closed;
  await act(async () => root.render(React.createElement(JoinRoomModal)));
  assert.equal(document.getElementById('join-room-password'), null);
  assert.equal(
    document.querySelector('button[type="submit"]').disabled,
    false,
    'participant discovery must not disable joining after invite validation',
  );
  await submit();
  assert.deepEqual(joined.at(-1), ['empty-fixture', '', false, { waitForAdmission: false }]);
  assert.equal(closed, before);
  await outcome('waiting');
  assert.equal(closed, before + 1);
  await act(async () => root.render(null));
});

test('a deferred password rejection resumes the same dialog without another discovery delay', async () => {
  Object.assign(previewUi.roomService, {
    pendingJoinInvite: 'protected-fixture',
    pendingJoinPassword: 'wrong-fixture',
    pendingJoinAsOwner: false,
    pendingJoinError: 'Senha incorreta para esta sala',
    joinOutcome: 'error',
  });
  const before = closed;
  await act(async () => root.render(React.createElement(JoinRoomModal)));
  assert.ok(document.querySelector('[role="alert"]'));
  assert.equal(document.getElementById('join-room-password').value, 'wrong-fixture');
  await submit();
  assert.deepEqual(joined.at(-1), ['protected-fixture', 'wrong-fixture', false, { waitForAdmission: true }]);
  assert.equal(closed, before);
  await outcome('admitted');
  await act(async () => root.render(null));
});

test('closing during initialization cancels admission immediately and a fresh dialog can enter again', async () => {
  Object.assign(previewUi.roomService, {
    pendingJoinInvite: 'cancelled-fixture',
    pendingJoinPassword: '',
    pendingJoinAsOwner: false,
    pendingJoinError: '',
    joinOutcome: 'idle',
  });
  let resolve;
  ready = new Promise((done) => {
    resolve = done;
  });
  await act(async () => root.render(React.createElement(JoinRoomModal, { key: 'cancelled' })));
  const before = joined.length;
  await act(async () => {
    document.querySelector('form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    document.querySelector('.btn-close').click();
  });
  await act(async () => {
    resolve();
    await ready;
  });
  assert.equal(joined.length, before, 'a cancelled initialization must never promote into the room');
  await act(async () => root.render(null));
  ready = Promise.resolve();
  Object.assign(previewUi.roomService, { pendingJoinInvite: 'fresh-fixture', joinOutcome: 'idle' });
  await act(async () => root.render(React.createElement(JoinRoomModal, { key: 'fresh' })));
  await submit();
  assert.equal(joined.length, before + 1, 'a subsequent room entry must remain usable');
  await outcome('waiting');
  await act(async () => root.render(null));
});

test('short invitation cannot enter without an online response and times out back to code entry', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  Object.assign(previewUi.roomService, {
    pendingJoinInvite: 'a'.repeat(32),
    pendingJoinPassword: '',
    pendingJoinAsOwner: false,
    pendingJoinError: '',
    joinOutcome: 'idle',
  });
  const before = joined.length;
  const released = left;
  await act(async () => root.render(React.createElement(JoinRoomModal, { key: 'short-empty' })));
  assert.ok(document.querySelector('.join-room-trust'), 'unsaved short code prompts for trust before discovery');
  await submit();
  assert.equal(document.querySelector('button[type="submit"]').disabled, true);
  await submit();
  assert.equal(joined.length, before);
  await act(async () => context.mock.timers.tick(20000));
  assert.ok(document.getElementById('join-room-code'), 'an unanswered lookup must allow correction and retry');
  assert.ok(document.querySelector('[role="alert"]'));
  assert.equal(left, released + 1, 'timeout retires the discovery connection');
  assert.equal(joined.length, before);
  await act(async () => root.render(null));
});

test('short invitation promotes the resolved signed invitation only after a member response', async () => {
  Object.assign(previewUi.roomService, {
    pendingJoinInvite: 'b'.repeat(32),
    pendingJoinPassword: '',
    pendingJoinAsOwner: false,
    pendingJoinError: '',
    joinOutcome: 'idle',
  });
  previewUi.resolvedInvite = 'resolved-signed-fixture';
  const before = joined.length;
  await act(async () => root.render(React.createElement(JoinRoomModal, { key: 'short-online' })));
  await submit(); // confirm trust
  await submit();
  assert.equal(joined.length, before);
  await act(async () => discovery.onPreview({ name: 'Online room', protected: false, participants: [] }));
  await submit();
  assert.deepEqual(joined.at(-1), ['resolved-signed-fixture', '', false, { waitForAdmission: true }]);
  await act(async () => root.render(null));
});

test('unsaved room asks trust with signed room name before connecting and honors save-room checkbox', async () => {
  let discoveriesBeforeTrust = 0;
  const originalDiscover = previewUi.discover;
  previewUi.discover = (callbacks) => {
    discoveriesBeforeTrust++;
    return originalDiscover(callbacks);
  };
  Object.assign(previewUi.roomService, {
    pendingJoinInvite: 'unsaved-room-1',
    pendingJoinPassword: '',
    pendingJoinAsOwner: false,
    pendingJoinError: '',
    joinOutcome: 'idle',
  });
  await act(async () => root.render(React.createElement(JoinRoomModal, { key: 'unsaved-trust' })));
  assert.equal(discoveriesBeforeTrust, 0, 'must not start P2P discovery before user confirms trust');
  assert.ok(document.querySelector('.join-room-trust-target')?.textContent.includes('Signed Unsaved Room'));
  await submit();
  assert.equal(discoveriesBeforeTrust, 1);
  await act(async () =>
    discovery.onPreview({
      name: 'Signed Unsaved Room',
      protected: false,
      participants: [{ id: 'host', name: 'Host', color: '#06b6d4' }],
    }),
  );
  const checkbox = document.getElementById('join-save-room');
  assert.ok(checkbox, 'first-time room entry renders save-room checkbox');
  assert.equal(checkbox.checked, false);
  await act(async () => {
    checkbox.click();
  });
  assert.equal(checkbox.checked, true);
  await submit();
  assert.deepEqual(joined.at(-1), ['unsaved-room-1', '', false, { waitForAdmission: true, saveOnJoin: true }]);
  previewUi.discover = originalDiscover;
  await act(async () => root.render(null));
});

test('empty password is blocked for protected rooms and verified hosts skip the password prompt', async () => {
  Object.assign(previewUi.roomService, {
    pendingJoinInvite: 'saved-fixture',
    pendingJoinPassword: '',
    pendingJoinAsOwner: false,
    pendingJoinError: '',
    joinOutcome: 'idle',
  });
  previewUi.isHost = false;
  const before = joined.length;
  await act(async () => root.render(React.createElement(JoinRoomModal, { key: 'empty-pass-blocked' })));
  await act(async () =>
    discovery.onPreview({
      name: 'Protected room',
      protected: true,
      participants: [{ id: 'host', name: 'Host', color: '#06b6d4' }],
    }),
  );
  assert.ok(document.getElementById('join-room-password'));
  await submit();
  assert.equal(joined.length, before, 'must not enter protected room without a password');
  assert.ok(document.querySelector('[role="alert"]'));
  await act(async () => root.render(null));

  Object.assign(previewUi.roomService, {
    pendingJoinInvite: 'saved-fixture',
    pendingJoinPassword: '',
    pendingJoinAsOwner: true,
    pendingJoinError: '',
    joinOutcome: 'idle',
  });
  previewUi.isHost = true;
  await act(async () => root.render(React.createElement(JoinRoomModal, { key: 'host-skips-password' })));
  await act(async () =>
    discovery.onPreview({
      name: 'Protected owned room',
      protected: true,
      participants: [{ id: 'admin', name: 'Admin', color: '#06b6d4' }],
    }),
  );
  assert.equal(
    document.getElementById('join-room-password'),
    null,
    'verified host must not be prompted for a password',
  );
  await submit();
  assert.equal(joined.length, before + 1);
  previewUi.isHost = false;
  await act(async () => root.render(null));
});

test('a saved room entered by its short code joins with the saved signed invitation', async () => {
  Object.assign(previewUi.roomService, {
    pendingJoinInvite: 'c'.repeat(32),
    pendingJoinPassword: '',
    pendingJoinAsOwner: false,
    pendingJoinError: '',
    joinOutcome: 'idle',
  });
  previewUi.resolvedInvite = undefined;
  await act(async () => root.render(React.createElement(JoinRoomModal, { key: 'saved-short' })));
  assert.equal(document.querySelector('.join-room-trust'), null, 'a saved room skips the trust prompt');
  await submit();
  assert.deepEqual(joined.at(-1), ['saved-short-fixture', '', false, { waitForAdmission: false }]);
  await act(async () => root.render(null));
});
