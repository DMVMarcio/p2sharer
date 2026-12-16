import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';

const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost' });
for (const key of ['window', 'document', 'HTMLElement', 'Element', 'localStorage']) globalThis[key] = dom.window[key];
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.ResizeObserver = class {
  observe() {}
  disconnect() {}
};
const require = createRequire(import.meta.url);
const bundle = await build({
  stdin: {
    contents: `export { RoomView } from './src/components/room/RoomView.tsx'; export { stateStore } from './src/core/state_store.ts';`,
    resolveDir: process.cwd(),
  },
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
  jsx: 'automatic',
  plugins: [
    {
      name: 'room-media-fixtures',
      setup(builder) {
        builder.onResolve({ filter: /services\/room_service/ }, () => ({ path: 'service', namespace: 'fixture' }));
        builder.onResolve(
          { filter: /\/(RoomDock|RoomVideoContainer|ChatFileRequests|ChatPane|ParticipantsPane)$/ },
          (args) => ({ path: args.path.split('/').pop(), namespace: 'fixture' }),
        );
        builder.onLoad({ filter: /.*/, namespace: 'fixture' }, (args) => ({
          contents:
            args.path === 'service'
              ? 'export const roomService = new Proxy({ peers: [], subscribe: () => () => {}, remoteControl: new Proxy({}, { get: () => () => {} }), chat: new Proxy({}, { get: () => () => {} }), capture: new Proxy({}, { get: () => () => {} }), pointers: new Proxy({}, { get: () => () => {} }), voice: new Proxy({}, { get: () => () => {} }) }, { get: (target, key) => key in target ? target[key] : () => {} });'
              : `export const ${args.path} = () => null;`,
        }));
        builder.onResolve({ filter: /^[^./]/ }, (args) => ({
          path: pathToFileURL(require.resolve(args.path)).href,
          external: true,
        }));
      },
    },
  ],
});
const { RoomView, stateStore } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);
const { createRoot } = await import('react-dom/client');
const root = createRoot(document.getElementById('root'));
after(async () => {
  await act(async () => root.unmount());
  dom.window.close();
});

test('collapsed chat shows an accessible counter and opening chat clears it', async () => {
  await act(async () => {
    stateStore.set((state) => {
      state.isSidebarCollapsed = true;
      state.unreadChatMessages = 3;
    });
    root.render(React.createElement(RoomView));
  });
  const opener = document.getElementById('btn-sidebar-edge-toggle');
  assert.equal(opener.querySelector('[role="status"]').textContent, '3');
  assert.equal(opener.querySelector('[role="status"]').getAttribute('aria-label'), '3 mensagens não lidas');
  assert.ok(opener.parentElement.classList.contains('has-unread'));
  await act(async () => opener.click());
  assert.equal(stateStore.unreadChatMessages, 0);
  assert.equal(document.querySelector('.chat-unread-badge'), null);
});

test('opening participants retains unread messages until the chat tab is selected', async () => {
  await act(async () =>
    stateStore.set((state) => {
      state.isSidebarCollapsed = true;
      state.sidebarTab = 'participants';
      state.unreadChatMessages = 120;
    }),
  );
  assert.equal(document.querySelector('.chat-unread-badge').textContent, '99+');
  await act(async () => document.getElementById('btn-sidebar-edge-toggle').click());
  assert.equal(stateStore.unreadChatMessages, 120);
  assert.equal(document.getElementById('tab-btn-chat').querySelector('[role="status"]').textContent, '99+');
  await act(async () => document.getElementById('tab-btn-chat').click());
  assert.equal(stateStore.unreadChatMessages, 0);
  assert.equal(stateStore.sidebarTab, 'chat');
});

test('the chat can be docked beside the stage, resized and closed from its own header', async () => {
  await act(async () =>
    stateStore.set((state) => {
      state.isSidebarCollapsed = false;
      state.isChatDocked = false;
    }),
  );
  const panel = document.getElementById('room-sidebar');
  assert.ok(panel.classList.contains('is-floating'));
  assert.equal(panel.querySelectorAll('[role="separator"]').length, 2, 'a floating chat resizes both ways');
  await act(async () => panel.querySelector('.chat-dock-toggle').click());
  assert.ok(panel.classList.contains('is-docked'));
  assert.equal(panel.querySelectorAll('[role="separator"]').length, 1);
  assert.equal(localStorage.getItem('p2sharer_chat_docked'), 'true');
  await act(async () => panel.querySelector('.chat-panel-close').click());
  assert.equal(stateStore.isSidebarCollapsed, true);
  await act(async () =>
    stateStore.set((state) => {
      state.isChatDocked = false;
    }),
  );
});

test('a click in the room minimizes the floating chat, while room controls and dialogs keep it open', async () => {
  const press = async (target) =>
    act(async () => target.dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true, button: 0 })));
  const dialog = document.body.appendChild(document.createElement('div'));
  const dock = document.querySelector('.stream-area').appendChild(document.createElement('div'));
  dock.className = 'room-dock-shell';
  await act(async () =>
    stateStore.set((state) => {
      state.isChatDocked = false;
      state.isSidebarCollapsed = false;
    }),
  );
  for (const inside of [dialog, dock, document.getElementById('room-sidebar')]) {
    await press(inside);
    assert.equal(stateStore.isSidebarCollapsed, false);
  }
  await press(document.querySelector('.stream-area'));
  assert.equal(stateStore.isSidebarCollapsed, true);

  await act(async () =>
    stateStore.set((state) => {
      state.isChatDocked = true;
      state.isSidebarCollapsed = false;
    }),
  );
  await press(document.querySelector('.stream-area'));
  assert.equal(stateStore.isSidebarCollapsed, false, 'a docked chat covers nothing, so it stays');
  dialog.remove();
  dock.remove();
});
