import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { selfId } from '@trystero-p2p/core';

const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost' });
for (const key of [
  'window',
  'document',
  'HTMLElement',
  'HTMLInputElement',
  'HTMLTextAreaElement',
  'Element',
  'Node',
  'MutationObserver',
  'CustomEvent',
  'localStorage',
]) {
  globalThis[key] = dom.window[key];
}
globalThis.getComputedStyle = window.getComputedStyle;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.ResizeObserver = class {
  observe() {}
  disconnect() {}
};
globalThis.requestAnimationFrame = () => 1;
globalThis.cancelAnimationFrame = () => {};
window.matchMedia = () => ({ matches: false });
HTMLElement.prototype.scrollIntoView = () => {};
const plays = new Map(),
  pauses = new Map(),
  loads = new Map();
const count = (map, element) => map.set(element, (map.get(element) || 0) + 1);
window.HTMLMediaElement.prototype.play = function () {
  count(plays, this);
  return Promise.resolve();
};
window.HTMLMediaElement.prototype.pause = function () {
  count(pauses, this);
};
window.HTMLMediaElement.prototype.load = function () {
  count(loads, this);
};
const actions = [];
const fixture = (globalThis.frontendLifecycleFixture = {
  instances: [],
  sinks: new Map(),
  pip: new Set(),
  room: {
    roomSlots: [],
    chatMessages: [],
    layoutMode: 'grid',
    pinnedPeerId: null,
    streamFilter: 'all',
    username: 'Alice',
    isSpotlightTrayCollapsed: false,
    toggleSpotlightTray() {},
    setStreamFilter() {},
    togglePin() {},
    returnToGrid() {},
    requestStream() {},
    stopWatchingStream() {},
    getPeerPing: () => 25,
    sendChatMessage() {},
    editChatMessage: async () => true,
    deleteChatMessage: async () => true,
    offerFile() {},
    requestFile() {},
    requestFilePreview() {},
    cancelFileTransfer() {},
    fileProgress: [],
    localFilePreviews: {},
    imagePreviews: {},
    savedDownloads: {},
    revealSavedFile() {},
    remoteControlViewerStates: {},
    remoteCursorStates: {},
    remoteCursorImages: {},
    selfPeerId: 'self-peer',
    remoteControllers: [],
  },
  store: {
    subscribedStreams: new Set(),
    streamOverlays: {},
    dismissedAutoOverlays: {},
    currentResolution: { width: 1920, height: 1080, label: '1080p' },
    currentFps: 60,
    currentBitrate: 15000,
    localPreviewStreams: {},
    isPeerInPip: (id) => fixture.pip.has(id),
    set: (updater) => updater(fixture.store),
  },
  copied: actions,
});
const mocks = {
  useRoom: 'export const useRoom = () => globalThis.frontendLifecycleFixture.room;',
  useStore: 'export const useStore = selector => selector(globalThis.frontendLifecycleFixture.store);',
  state: 'export const stateStore = globalThis.frontendLifecycleFixture.store;',
  service:
    'export const roomService = { capture: { localCaptures: new Map(), stopTransmission: id => globalThis.frontendLifecycleFixture.copied.push(id), setCaptureConsumer() {} }, voice: {}, watching: { requestStream() {}, overlayStream() {} }, roomManager: null };',
  apps: `export const roomAppsService = { subscribe: () => () => {},
    getInstances: () => globalThis.frontendLifecycleFixture.instances, getJoinedInstances: () => [] };`,
  appCard: `import React from 'react'; export const RoomAppCard = ({ instance, style }) =>
    React.createElement('div', { className: 'room-app-card', 'data-instance': instance.id, style });`,
  audio: `export const audioContextManager = {
    attachPeerAudio: (id, stream) => globalThis.frontendLifecycleFixture.sinks.set(id, stream),
    getPeerVolumeState: () => ({ volume: 100, isMuted: false }), setPeerVolume() {} };
    export class AudioContextManager { static getInstance() { return audioContextManager; } }`,
  pip: 'export const pipService = { updateStream() {}, restoreFromPip() {} };',
  pointer: 'export const useStreamPointer = () => ({ enabled: false, toggle() {}, toolbar: null, indicator: null });',
  modal:
    'export const useModal = () => ({ openModal() {} }); export const modalManager = { open() {}, openProfile: target => globalThis.frontendLifecycleFixture.profileTarget = target };',
  toast: 'export const showToast = () => {};',
  files:
    'export const useChatFileInput = () => ({ selectedFile: null, dragging: false, close() {}, markOffered() {}, pickFile() {} });',
  composer: `import React from 'react'; export const EmojiComposerInput = React.forwardRef((props, ref) => {
    React.useImperativeHandle(ref, () => ({ focus() {}, hasText: () => false }));
    return React.createElement('textarea', { 'aria-label': props['aria-label'] }); });`,
};
const names = {
  useRoom: 'useRoom',
  useStore: 'useStore',
  state_store: 'state',
  room_service: 'service',
  room_apps_service: 'apps',
  RoomAppCard: 'appCard',
  audio_context_manager: 'audio',
  pip_service: 'pip',
  useStreamPointer: 'pointer',
  useModal: 'modal',
  useToast: 'toast',
  useChatFileInput: 'files',
  EmojiComposerInput: 'composer',
};
const require = createRequire(import.meta.url);
const bundle = await build({
  stdin: {
    contents: `export { RoomVideoContainer } from './src/components/room/video/RoomVideoContainer.tsx';
export { ChatPane } from './src/components/room/chat/ChatPane.tsx';
export { ParticipantsPane } from './src/components/room/ParticipantsPane.tsx';
export { WatchersTooltipContent } from './src/components/room/stream/WatchersTooltipContent.tsx';
export { Nickname } from './src/components/common/profile/Nickname.tsx';
export { profileImages, profileBanners } from './src/core/profile/profile_image.ts';
export { ContextMenuProvider } from './src/components/common/overlays/ContextMenu.tsx';`,
    resolveDir: process.cwd(),
  },
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
  jsx: 'automatic',
  loader: { '.css': 'empty', '.png': 'dataurl' },
  plugins: [
    {
      name: 'fixtures',
      setup(builder) {
        builder.onResolve(
          {
            filter:
              /\/(useRoom|useStore|state_store|room_service|room_apps_service|RoomAppCard|audio_context_manager|pip_service|useStreamPointer|useModal|useToast|useChatFileInput|EmojiComposerInput)$/,
          },
          (args) => ({
            namespace: 'fixture',
            path: names[args.path.split('/').at(-1)],
          }),
        );
        builder.onLoad({ filter: /.*/, namespace: 'fixture' }, (args) => ({
          contents: mocks[args.path],
          loader: 'js',
        }));
        builder.onResolve({ filter: /^[^./]/ }, (args) => ({
          path: pathToFileURL(require.resolve(args.path)).href,
          external: true,
        }));
      },
    },
  ],
});
const {
  RoomVideoContainer,
  ChatPane,
  ParticipantsPane,
  ContextMenuProvider,
  WatchersTooltipContent,
  Nickname,
  profileImages,
  profileBanners,
} = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);
const { createRoot } = await import('react-dom/client');
const root = createRoot(document.getElementById('root'));
const render = async (Component = RoomVideoContainer) =>
  act(async () => root.render(React.createElement(ContextMenuProvider, null, React.createElement(Component))));
const clear = async () => act(async () => root.render(null));
const stream = (id) => ({
  id,
  getAudioTracks: () => [],
  getVideoTracks: () => [{ id: `${id}-video`, readyState: 'live' }],
});
const slot = (id, name = id) => ({
  peerId: id,
  senderName: name,
  color: '#abcdef',
  isLocal: false,
  isStreaming: true,
  stream: stream(id),
});
const card = (id) => document.querySelector(`[data-peer-id="${id}"]`);
const video = (id) => card(id)?.querySelector('video');
const reset = async (slots) => {
  await clear();
  fixture.room.roomSlots = slots;
  fixture.room.layoutMode = 'grid';
  fixture.room.streamFilter = 'all';
  fixture.room.pinnedPeerId = null;
  fixture.store.subscribedStreams = new Set(slots.map((entry) => entry.peerId));
  fixture.store.localPreviewStreams = {};
  fixture.pip.clear();
  await render();
};
after(async () => {
  await clear();
  await act(async () => root.unmount());
  dom.window.close();
});

test('profile menus target participant owners from streaming cards, chat identity and the people list', async () => {
  const openProfile = async (element) => {
    await act(async () =>
      element.dispatchEvent(
        new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 30, clientY: 30 }),
      ),
    );
    const action = [...document.querySelectorAll('[role="menuitem"]')].find((item) =>
      /Ver perfil|View profile/.test(item.textContent),
    );
    assert.ok(action);
    await act(async () => action.click());
    assert.equal(fixture.profileTarget.peerId, 'profile-owner');
  };
  try {
    await reset([{ ...slot('profile-owner::camera', 'Profile owner'), ownerPeerId: 'profile-owner' }]);
    await openProfile(card('profile-owner::camera'));
    await clear();
    fixture.room.chatMessages = [
      { id: 'profile-chat', authorId: 'profile-owner', sender: 'Profile owner', text: 'Hello', timestamp: Date.now() },
    ];
    await render(ChatPane);
    assert.ok(document.querySelector('.profile-identity-button').getAttribute('aria-label').includes('Profile owner'));
    await openProfile(document.querySelector('.chat-msg-avatar'));
    await openProfile(document.querySelector('.chat-msg-sender'));
    for (const identity of document.querySelectorAll('.chat-msg-avatar, .chat-msg-sender')) {
      delete fixture.profileTarget;
      await act(async () => identity.click());
      assert.equal(fixture.profileTarget.peerId, 'profile-owner');
    }
    await clear();
    fixture.room.peers = [{ id: 'profile-owner', username: 'Profile owner', connectionState: 'connected' }];
    await render(ParticipantsPane);
    await openProfile(document.querySelectorAll('.participant-item')[1]);
    delete fixture.profileTarget;
    await act(async () => document.querySelectorAll('.participant-item-identity')[1].click());
    assert.equal(fixture.profileTarget.peerId, 'profile-owner');
    await act(async () => document.querySelector('.participant-item-identity').click());
    assert.equal(fixture.profileTarget.isLocal, true);
  } finally {
    await clear();
    fixture.room.peers = [];
    fixture.room.chatMessages = [];
    delete fixture.profileTarget;
  }
});

test('participant banners react to remote metadata and return to the preserved card color when disabled', async () => {
  const entry = { ...slot('banner-peer'), isStreaming: false, stream: null };
  const previous = profileBanners.local;
  profileBanners.local = { hash: '8'.repeat(64), data: 'YmFubmVy', color: '#06b6d4' };
  try {
    await reset([entry]);
    await act(async () => {
      profileImages.announce('banner-peer', '', '#123456', '#fafafa');
      profileBanners.announce('banner-peer', profileBanners.local.hash, '#06b6d4', '#06b6d4', true, true);
    });
    assert.equal(card('banner-peer').querySelector('.profile-card-banner img').src, profileBanners.url('local'));
    assert.equal(card('banner-peer').style.getPropertyValue('--card-text'), '#ffffff');
    await act(async () =>
      profileBanners.announce('banner-peer', profileBanners.local.hash, '#06b6d4', '#06b6d4', false, false),
    );
    assert.equal(card('banner-peer').querySelector('.profile-card-banner'), null);
    assert.equal(card('banner-peer').style.getPropertyValue('--card-color'), '#fafafa');
    assert.notEqual(card('banner-peer').style.getPropertyValue('--card-text'), '#ffffff');
  } finally {
    await clear();
    profileBanners.local = previous;
    profileBanners.forget('banner-peer');
    profileImages.forget('banner-peer');
  }
});

test('per-letter nicknames preserve emoji and combining characters with one accessible name', async () => {
  await clear();
  const name = 'A👩‍💻e\u0301';
  await act(async () =>
    root.render(
      React.createElement(Nickname, {
        name,
        appearance: {
          font: 'default',
          effect: 'letters',
          animation: 'wave',
          color: '#abcdef',
          secondaryColor: '#123456',
        },
      }),
    ),
  );
  const identity = document.querySelector('[role="img"]');
  assert.equal(identity.getAttribute('aria-label'), name);
  assert.deepEqual(
    [...identity.querySelectorAll('[aria-hidden="true"]')].map((letter) => letter.textContent),
    ['A', '👩‍💻', 'e\u0301'],
  );
});

test('default chat nickname color follows the author card background and its profile updates', async () => {
  await clear();
  fixture.room.roomSlots = [slot('chat-author')];
  fixture.room.chatMessages = [
    { id: 'card-color-message', authorId: 'chat-author', sender: 'Author', text: 'Hello', timestamp: Date.now() },
  ];
  profileImages.announce('chat-author', '', '#abcdef', '#123456');
  await render(ChatPane);
  const sender = document.querySelector('.chat-msg-sender .nickname');
  assert.equal(sender.style.color, 'rgb(18, 52, 86)');
  assert.equal(document.querySelector('.chat-msg-avatar').getAttribute('aria-label'), 'Author');
  await act(async () => profileImages.announce('chat-author', '', '#abcdef', '#654321'));
  assert.equal(sender.style.color, 'rgb(101, 67, 33)');
  await clear();
  profileImages.forget('chat-author');
});

test('stream avatars resolve the owner profile rather than the media slot and react to updates', async () => {
  const previous = profileImages.local;
  profileImages.local = { hash: '9'.repeat(64), data: 'YXZhdGFy', color: '#123456' };
  try {
    await reset([{ ...slot('owner::camera', 'Owner'), ownerPeerId: 'avatar-owner' }]);
    await act(async () => profileImages.announce('avatar-owner', profileImages.local.hash, '#123456'));
    assert.equal(card('owner::camera').querySelector('.stream-profile-avatar img').src, profileImages.url('local'));
    await act(async () => profileImages.announce('avatar-owner', '', '#654321'));
    assert.equal(card('owner::camera').querySelector('.stream-profile-avatar img'), null);
    assert.equal(card('owner::camera').querySelector('.stream-profile-avatar').textContent, 'O');
  } finally {
    await clear();
    profileImages.local = previous;
    profileImages.forget('avatar-owner');
  }
});

test('stream controls place volume before pointing and distinguish interface visibility from window pinning', async () => {
  await reset([slot('controls')]);
  const streamCard = card('controls');
  const controls = streamCard.querySelector('.stream-controls-group');
  assert.ok(
    controls
      .querySelector('.stream-volume-controller')
      .compareDocumentPosition(controls.querySelector('[aria-label="Apontar na transmissão"]')) &
      dom.window.Node.DOCUMENT_POSITION_FOLLOWING,
  );
  assert.ok(streamCard.querySelector('.stream-card-stats-hud .btn-stream-pin .lucide-panels-top-left'));
});

test('viewer identity badge remains correct when two participants share a username', async () => {
  await clear();
  await act(async () =>
    root.render(
      React.createElement(WatchersTooltipContent, {
        watchers: [
          { peerId: 'other', username: 'Same name', isSelf: false },
          { peerId: 'self', username: 'Same name', isSelf: true },
        ],
      }),
    ),
  );
  const rows = [...document.querySelectorAll('.watchers-tooltip-item')];
  assert.equal(rows[0].querySelector('.badge-you'), null);
  assert.equal(rows[1].querySelector('.badge-you').textContent, 'VOCÊ');
});

test('the grid stop control ends only its own local transmission without changing the layout', async () => {
  const local = { ...slot('local/camera'), isLocal: true, mediaId: 'camera-session', mediaKind: 'camera' };
  await reset([local, slot('other')]);
  const button = card(local.peerId).querySelector('.btn-stop-watch-stream');
  assert.ok(button);
  const count = actions.length;
  await act(async () => button.dispatchEvent(new window.MouseEvent('click', { bubbles: true })));
  assert.deepEqual(actions.slice(count), ['camera-session']);
  assert.equal(fixture.room.layoutMode, 'grid');
});

test('React keeps video nodes and decoders stable across repeated updates, sibling churn and reordering', async () => {
  const first = slot('first'),
    second = slot('second');
  await reset([first, second]);
  const firstVideo = video('first'),
    secondVideo = video('second');
  const playCount = plays.get(firstVideo);
  for (let i = 0; i < 50; i++) {
    fixture.room.roomSlots = [{ ...first, senderName: `Name ${i}` }, second];
    await render();
  }
  assert.equal(video('first'), firstVideo);
  assert.equal(plays.get(firstVideo), playCount);
  assert.equal(pauses.get(firstVideo), undefined);
  const third = slot('third');
  fixture.store.subscribedStreams.add('third');
  fixture.room.roomSlots = [third, second, first];
  await render();
  assert.equal(video('first'), firstVideo);
  assert.equal(video('second'), secondVideo);
  fixture.room.roomSlots = [second, first];
  await render();
  assert.equal(video('first'), firstVideo);
  assert.equal(video('second'), secondVideo);
});

test('stream replacement updates the existing video and unsubscription releases only that decoder', async () => {
  const first = slot('first'),
    second = slot('second');
  await reset([first, second]);
  const original = video('first'),
    unaffected = video('second');
  const replacement = stream('replacement');
  fixture.room.roomSlots = [{ ...first, stream: replacement }, second];
  await render();
  assert.equal(video('first'), original);
  assert.equal(original.srcObject, replacement);
  assert.equal(pauses.get(original), undefined);
  assert.equal(loads.get(original), undefined);
  fixture.store.subscribedStreams.delete('first');
  await render();
  assert.equal(video('first'), null);
  assert.equal(original.srcObject, null);
  assert.equal(pauses.get(original), 1);
  assert.equal(loads.get(original), 1);
  assert.equal(video('second'), unaffected);
});

test('persistent video cards keep one video per stream across grid and spotlight, keep the tray placeholder, and teardown releases all nodes', async () => {
  await reset([slot('first'), slot('second')]);
  const firstVideo = video('first'),
    secondVideo = video('second');
  for (let i = 0; i < 10; i++) {
    fixture.room.layoutMode = 'spotlight';
    fixture.room.pinnedPeerId = 'first';
    await render();
    assert.equal(document.querySelectorAll('video').length, 2);
    assert.equal(video('first'), firstVideo);
    assert.equal(video('second'), secondVideo);
    assert.equal(pauses.get(firstVideo), undefined);
    assert.equal(loads.get(firstVideo), undefined);
    assert.equal(document.querySelector('.streams-grid-wrapper').children.length, 0);
    assert.equal(document.querySelector('.spotlight-tray-strip .tray-featured-placeholder') !== null, true);
    assert.equal(document.querySelector('.spotlight-tray-strip video'), null);
    fixture.room.layoutMode = 'grid';
    await render();
    assert.equal(document.querySelectorAll('video').length, 2);
    assert.equal(video('first'), firstVideo);
    assert.equal(video('second'), secondVideo);
    assert.equal(pauses.get(firstVideo), undefined);
    assert.equal(loads.get(firstVideo), undefined);
    assert.equal(document.querySelector('.spotlight-stage').children.length, 0);
  }
  const nodes = [...document.querySelectorAll('video')];
  await clear();
  for (const node of nodes) {
    assert.equal(node.srcObject, null);
    assert.equal(pauses.get(node), 1);
    assert.equal(loads.get(node), 1);
  }
});

test('React escapes participant names and preserves native preview and external-window placeholders', async () => {
  const name = '<img id="injected" src="x" onerror="alert(1)">';
  await reset([{ ...slot('local', name), isLocal: true, mediaKind: 'screen' }]);
  assert.equal(video('local'), null);
  assert.ok(card('local').textContent.includes(name));
  assert.equal(document.getElementById('injected'), null);
  fixture.store.localPreviewStreams.local = true;
  await render();
  const preview = video('local');
  assert.ok(preview);
  fixture.pip.add('local');
  await render();
  assert.equal(video('local'), null);
  assert.equal(preview.srcObject, null);
  assert.ok(card('local').querySelector('.pip-broadcaster-placeholder'));
  fixture.pip.delete('local');
  await render();
  assert.ok(video('local'));
});

test('Strict Mode probes retain active media and final unmount releases the video', async () => {
  await clear();
  fixture.room.roomSlots = [slot('strict')];
  fixture.store.subscribedStreams.add('strict');
  await act(async () =>
    root.render(React.createElement(React.StrictMode, null, React.createElement(RoomVideoContainer))),
  );
  const node = video('strict');
  assert.ok(node);
  assert.equal(node.srcObject, fixture.room.roomSlots[0].stream);
  await clear();
  assert.equal(node.srcObject, null);
  assert.ok(loads.get(node) > 0);
});

test('registered app slots retain the same app node across grid and spotlight placement', async () => {
  await clear();
  fixture.room.roomSlots = [];
  fixture.instances = [];
  fixture.room.layoutMode = 'grid';
  const originalMeasure = HTMLElement.prototype.getBoundingClientRect;
  HTMLElement.prototype.getBoundingClientRect = function () {
    const left = this.dataset.roomAppRole === 'featured' ? 30 : 10;
    return { left, top: 20, right: left + 200, bottom: 120, width: 200, height: 100, x: left, y: 20 };
  };
  try {
    await render();
    fixture.instances = [{ id: 'notes', kind: 'notepad' }];
    await render();
    const app = document.querySelector('[data-instance="notes"]');
    assert.ok(app);
    assert.equal(app.style.width, '200px');
    assert.equal(app.style.visibility, '');
    fixture.room.layoutMode = 'spotlight';
    fixture.room.pinnedPeerId = 'app:notes';
    await render();
    assert.equal(document.querySelector('[data-instance="notes"]'), app);
    assert.equal(app.style.left, '20px');
    fixture.room.layoutMode = 'grid';
    await render();
    assert.equal(document.querySelector('[data-instance="notes"]'), app);
    assert.equal(app.style.left, '0px');
  } finally {
    fixture.instances = [];
    HTMLElement.prototype.getBoundingClientRect = originalMeasure;
    await clear();
  }
});

test('message right-click and dots share actions, including editor exclusions and menu keyboard focus', async () => {
  await clear();
  fixture.room.chatMessages = [
    { id: 'message', authorId: 'remote', sender: '<b>Sender</b>', text: 'Hello', timestamp: Date.now() },
  ];
  await render(ChatPane);
  const message = document.querySelector('.chat-msg');
  await act(async () =>
    message.dispatchEvent(
      new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 30, clientY: 30 }),
    ),
  );
  const labels = () => [...document.querySelectorAll('[role="menuitem"]')].map((button) => button.textContent);
  assert.deepEqual(labels(), ['Responder', 'Copiar Texto']);
  assert.equal(document.activeElement.textContent, 'Responder');
  await act(async () =>
    document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })),
  );
  assert.equal(document.activeElement.textContent, 'Copiar Texto');
  await act(async () =>
    document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })),
  );
  await act(async () => document.querySelector('.chat-msg-menu-trigger').click());
  assert.deepEqual(labels(), ['Responder', 'Copiar Texto']);
  assert.ok(document.querySelector('.chat-msg-sender').textContent.includes('<b>Sender</b>'));
  assert.equal(document.querySelector('.chat-msg-sender b'), null);
  await clear();
  fixture.room.chatMessages[0].authorId = selfId;
  await render(ChatPane);
  await act(async () => document.querySelector('.chat-msg-menu-trigger').click());
  assert.deepEqual(labels(), ['Responder', 'Copiar Texto', 'Editar', 'Excluir']);
  await act(async () =>
    [...document.querySelectorAll('[role="menuitem"]')].find((button) => button.textContent === 'Editar').click(),
  );
  await act(async () => new Promise((resolve) => setTimeout(resolve, 280)));
  const editor = document.querySelector('.chat-msg textarea');
  assert.ok(editor);
  await act(async () =>
    editor.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true })),
  );
  assert.equal(labels().includes('Responder'), false);
});
