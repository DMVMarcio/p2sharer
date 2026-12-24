import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';

const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost' });
for (const key of ['window', 'document', 'HTMLElement']) globalThis[key] = dom.window[key];
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const callbacks = new Map();
const actions = [];
const titles = [];
let titlebarVisible;
let allowClose = true;
const confirmClose = async () => allowClose;
const onVisibilityChange = (value) => {
  titlebarVisible = value;
};
let desktop = true,
  maximized = false,
  fullscreen = false,
  focused = true,
  unlistens = 0;
const subscribe = async (key, callback) => {
  callbacks.set(key, callback);
  return () => {
    callbacks.delete(key);
    unlistens++;
  };
};
globalThis.windowChromeFixture = {
  isTauri: () => desktop,
  setTitle: async (title) => {
    titles.push(title);
  },
  isMaximized: async () => maximized,
  isFullscreen: async () => fullscreen,
  isFocused: async () => focused,
  onResized: (callback) => subscribe('resize', callback),
  onFocusChanged: (callback) => subscribe('focus', callback),
  onCloseRequested: (callback) => subscribe('close', callback),
  leaveRoom: async () => {
    actions.push('leaveRoom');
  },
  destroy: async () => {
    actions.push('destroy');
  },
  minimize: async () => {
    actions.push('minimize');
  },
  toggleMaximize: async () => {
    actions.push('toggleMaximize');
    maximized = !maximized;
    callbacks.get('resize')?.();
  },
  close: async () => {
    actions.push('close');
  },
};
const require = createRequire(import.meta.url);
const bundle = await build({
  stdin: {
    contents: `export { WindowTitlebar } from './src/components/header/WindowTitlebar.tsx'; export { stateStore } from './src/core/state_store.ts'; export { setLanguage } from './src/i18n/index.ts';`,
    resolveDir: process.cwd(),
  },
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
  jsx: 'automatic',
  loader: { '.png': 'dataurl', '.svg': 'dataurl' },
  plugins: [
    {
      name: 'native-window-fixture',
      setup(builder) {
        builder.onResolve({ filter: /services\/room_service$/ }, (args) => ({
          path: args.path,
          namespace: 'room-fixture',
        }));
        builder.onLoad({ filter: /.*/, namespace: 'room-fixture' }, () => ({
          contents: 'export const roomService = { leaveRoom: () => globalThis.windowChromeFixture.leaveRoom() };',
        }));
        builder.onResolve({ filter: /^@tauri-apps\/api\/(core|window)$/ }, (args) => ({
          path: args.path,
          namespace: 'fixture',
        }));
        builder.onLoad({ filter: /.*/, namespace: 'fixture' }, (args) => ({
          contents: args.path.endsWith('core')
            ? 'export const isTauri = () => globalThis.windowChromeFixture.isTauri(); export const invoke = async command => globalThis.windowChromeFixture.menuCommand = command; export class Channel {} export class Resource { constructor(rid) { this.rid = rid; } async close() {} }'
            : 'export const getCurrentWindow = () => globalThis.windowChromeFixture;',
        }));
        builder.onResolve({ filter: /^[^./]/ }, (args) => ({
          path: pathToFileURL(require.resolve(args.path)).href,
          external: true,
        }));
      },
    },
  ],
});
const { WindowTitlebar, stateStore, setLanguage } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);
const { createRoot } = await import('react-dom/client');
const root = createRoot(document.getElementById('root'));
after(async () => {
  await act(async () => root.unmount());
  dom.window.close();
  delete globalThis.windowChromeFixture;
});

test('caption buttons invoke native actions without becoming drag regions', async () => {
  await act(async () => root.render(React.createElement(WindowTitlebar, { onVisibilityChange, confirmClose })));
  assert.ok(document.querySelector('.window-titlebar-drag').hasAttribute('data-tauri-drag-region'));
  assert.ok([...document.querySelectorAll('button')].every((button) => !button.hasAttribute('data-tauri-drag-region')));
  await act(async () => document.querySelector('[aria-label="Minimizar"]').click());
  await act(async () => document.querySelector('[aria-label="Maximizar"]').click());
  assert.ok(document.querySelector('[aria-label="Restaurar"]'));
  await act(async () => document.querySelector('[aria-label="Restaurar"]').click());
  await act(async () => document.querySelector('[aria-label="Fechar"]').click());
  assert.deepEqual(actions, ['minimize', 'toggleMaximize', 'toggleMaximize', 'close']);
});

test('double clicking the caption leaves maximize to the native drag region', async () => {
  const before = actions.length;
  const drag = document.querySelector('.window-titlebar-drag');
  // "deep" makes the logo and title part of the native region, so neither needs its own handler.
  assert.equal(drag.getAttribute('data-tauri-drag-region'), 'deep');
  for (const target of [drag, ...drag.children]) {
    const event = new dom.window.MouseEvent('dblclick', { bubbles: true, cancelable: true, detail: 2 });
    await act(async () => target.dispatchEvent(event));
  }
  assert.equal(actions.length, before, 'a second toggle would restore the window right after maximizing it');
});

test('native and custom titles follow room join, rename, missing name and leave', async () => {
  const defaultTitle = 'P2Sharer - Conecte, crie e explore com P2P';
  assert.equal(titles.at(-1), defaultTitle);
  assert.equal(document.querySelector('.window-titlebar-title').textContent, defaultTitle);
  await act(async () =>
    stateStore.set((state) => {
      state.currentRoomCode = 'room-code';
      state.currentRoomName = 'Example room';
      state.roomSlots = [{ peerId: 'local', isLocal: true }];
    }),
  );
  assert.equal(titles.at(-1), 'P2Sharer - Example room');
  assert.equal(document.title, 'P2Sharer - Example room');
  assert.equal(document.querySelector('.window-titlebar-title').textContent, 'P2Sharer - Example room');
  await act(async () =>
    stateStore.set((state) => {
      state.currentRoomName = 'Renamed room';
    }),
  );
  assert.equal(titles.at(-1), 'P2Sharer - Renamed room');
  await act(async () =>
    stateStore.set((state) => {
      state.currentRoomName = '';
    }),
  );
  assert.equal(titles.at(-1), 'P2Sharer - room-code');
  await act(async () =>
    stateStore.set((state) => {
      state.currentRoomCode = '';
      state.currentRoomName = '';
      state.roomSlots = [];
    }),
  );
  assert.equal(titles.at(-1), defaultTitle);
  assert.equal(document.querySelector('.window-titlebar-title').textContent, defaultTitle);
});

test('native close waits for room teardown before destroying the main window', async () => {
  allowClose = false;
  const previousActions = actions.length;
  globalThis.windowChromeFixture.menuCommand = '';
  await callbacks.get('close')({ preventDefault() {} });
  assert.equal(actions.length, previousActions, 'cancelled consent preserves the window and room');
  assert.equal(
    globalThis.windowChromeFixture.menuCommand,
    'confirm_close_request',
    'the watchdog must not close an app that answered',
  );
  allowClose = true;
  let finish;
  const teardown = new Promise((resolve) => {
    finish = resolve;
  });
  windowChromeFixture.leaveRoom = () => teardown;
  let prevented = false;
  const before = actions.length;
  const closing = callbacks.get('close')({
    preventDefault: () => {
      prevented = true;
    },
  });
  assert.equal(prevented, true);
  assert.equal(actions.length, before, 'the window must remain alive until the leave notice is flushed');
  finish();
  await closing;
  assert.equal(actions.at(-1), 'destroy');
});

test('caption right click invokes Windows menu and suppresses the application fallback', async () => {
  let fallback = 0;
  const listener = () => {
    fallback++;
  };
  document.addEventListener('contextmenu', listener);
  const event = new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true });
  await act(async () => document.querySelector('.window-titlebar-title').dispatchEvent(event));
  document.removeEventListener('contextmenu', listener);
  assert.equal(event.defaultPrevented, true);
  assert.equal(fallback, 0);
  assert.equal(globalThis.windowChromeFixture.menuCommand, 'show_window_menu');
});

test('language switches update native and custom captions while room names remain authored text', async () => {
  const button = document.querySelector('.window-titlebar button');
  await act(async () => setLanguage('en'));
  assert.equal(titles.at(-1), 'P2Sharer - Connect, create and explore through P2P');
  assert.deepEqual(
    [...document.querySelectorAll('button')].map((button) => button.getAttribute('aria-label')),
    ['Minimize', 'Maximize', 'Close'],
  );
  assert.equal(document.querySelector('.window-titlebar button'), button);
  await act(async () =>
    stateStore.set((state) => {
      state.currentRoomCode = 'example-code';
      state.currentRoomName = 'Sala';
      state.roomSlots = [{ peerId: 'local', isLocal: true }];
    }),
  );
  assert.equal(titles.at(-1), 'P2Sharer - Sala');
  await act(async () => setLanguage('pt-BR'));
  assert.equal(titles.at(-1), 'P2Sharer - Sala');
  await act(async () =>
    stateStore.set((state) => {
      state.currentRoomCode = '';
      state.currentRoomName = '';
      state.roomSlots = [];
    }),
  );
});

test('external window changes update chrome, fullscreen hides it, and teardown releases listeners', async () => {
  maximized = true;
  focused = false;
  await act(async () => callbacks.get('focus')());
  assert.ok(document.querySelector('.window-titlebar.is-inactive'));
  assert.ok(document.querySelector('[aria-label="Restaurar"]'));
  fullscreen = true;
  await act(async () => window.dispatchEvent(new dom.window.Event('p2sharer-native-fullscreen-changed')));
  assert.equal(document.querySelector('.window-titlebar'), null);
  assert.equal(titlebarVisible, false);
  fullscreen = false;
  await act(async () => window.dispatchEvent(new dom.window.Event('p2sharer-native-fullscreen-changed')));
  assert.ok(document.querySelector('.window-titlebar'));
  assert.equal(titlebarVisible, true);
  await act(async () => root.render(null));
  assert.equal(callbacks.size, 0);
  assert.equal(unlistens, 3);
  desktop = false;
  await act(async () => root.render(React.createElement(WindowTitlebar, { onVisibilityChange, confirmClose })));
  assert.equal(document.querySelector('.window-titlebar'), null);
  assert.equal(titlebarVisible, false);
  assert.equal(callbacks.size, 0);
});
