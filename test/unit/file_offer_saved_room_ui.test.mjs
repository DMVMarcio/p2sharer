import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { selfId } from '@trystero-p2p/core';

const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost', pretendToBeVisual: true });
for (const key of ['window', 'document', 'HTMLElement', 'Element', 'Node', 'localStorage'])
  globalThis[key] = dom.window[key];
globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
window.matchMedia = () => ({ matches: false });
globalThis.requestAnimationFrame =
  dom.window.requestAnimationFrame?.bind(dom.window) ?? ((cb) => setTimeout(() => cb(Date.now()), 16));
globalThis.cancelAnimationFrame = dom.window.cancelAnimationFrame?.bind(dom.window) ?? clearTimeout;
const record = {
  roomId: 'room-one',
  name: 'Original name',
  customName: 'My saved room',
  saved: true,
  owned: true,
  password: 'secret',
};
const writes = [];
const fixture = (globalThis.fileOfferSavedRoomFixture = {
  records: [record],
  listeners: new Set(),
  actions: [],
  async put(room) {
    writes.push(room);
    this.records = [room];
    this.listeners.forEach((listener) => listener());
  },
});
const mocks = {
  rooms: `export const savedRooms = {
    list: async () => globalThis.fileOfferSavedRoomFixture.records,
    subscribe: (listener) => { const set = globalThis.fileOfferSavedRoomFixture.listeners; set.add(listener); return () => set.delete(listener); },
    put: (room) => globalThis.fileOfferSavedRoomFixture.put(room), reorder: () => {},
  };`,
  useRoom:
    'export const useRoom = () => ({ username: "Alice", joinRoom: () => {}, fileProgress: globalThis.fileOfferSavedRoomFixture.progress ?? {}, cancelFileTransfer: () => {}, dismissFileProgress: () => {}, revealSavedFile: async () => {} });',
  service: 'export const roomService = {};',
  menu: 'export const useContextMenu = () => (event, actions) => { event.preventDefault(); globalThis.fileOfferSavedRoomFixture.actions = actions; };',
  editing: 'export const EditSavedRoomDialog = () => null;',
  sorting:
    'export const useSortableGrid = (ids) => ({ order: ids, draggingId: null, gridRef: null, cardRef: () => null, handleProps: () => ({}) });',
  toast: 'export const showToast = () => {};',
};
const require = createRequire(import.meta.url);
const bundle = await build({
  stdin: {
    contents: `export { ChatFileOfferDialog } from './src/components/room/chat/ChatFileOfferDialog.tsx';
export { ChatFileAttachment } from './src/components/room/chat/ChatFileAttachment.tsx';
export { ChatTransferCenter } from './src/components/room/chat/ChatTransferCenter.tsx';
export { SavedRoomsSection } from './src/components/home/SavedRoomsSection.tsx';`,
    resolveDir: process.cwd(),
  },
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
  jsx: 'automatic',
  plugins: [
    {
      name: 'fixture',
      setup(builder) {
        builder.onResolve(
          { filter: /\/(saved_rooms|useRoom|room_service|ContextMenu|EditSavedRoomDialog|useSortableGrid|useToast)$/ },
          (args) => ({
            namespace: 'fixture',
            path: args.path.endsWith('/saved_rooms')
              ? 'rooms'
              : args.path.endsWith('/useRoom')
                ? 'useRoom'
                : args.path.endsWith('/room_service')
                  ? 'service'
                  : args.path.endsWith('/ContextMenu')
                    ? 'menu'
                    : args.path.endsWith('/EditSavedRoomDialog')
                      ? 'editing'
                      : args.path.endsWith('/useSortableGrid')
                        ? 'sorting'
                        : 'toast',
          }),
        );
        builder.onLoad({ filter: /.*/, namespace: 'fixture' }, (args) => ({ contents: mocks[args.path] }));
        builder.onResolve({ filter: /^[^./]/ }, (args) => ({
          path: pathToFileURL(require.resolve(args.path)).href,
          external: true,
        }));
      },
    },
  ],
});
const { ChatFileOfferDialog, ChatFileAttachment, SavedRoomsSection, ChatTransferCenter } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);
const { createRoot } = await import('react-dom/client');
const root = createRoot(document.getElementById('root'));
const render = async (element) => {
  await act(async () => root.render(element));
};
const click = async (element) => {
  assert.ok(element);
  await act(async () => element.click());
};
const settleExit = async () => {
  await act(async () => new Promise((resolve) => setTimeout(resolve, 260)));
};

test('each file initializes image acceptance independently and still permits manual overrides', async () => {
  const offers = [];
  const show = async (id, name, isImage) =>
    render(
      React.createElement(ChatFileOfferDialog, {
        key: id,
        file: { id, name, isImage, size: 12, hash: 'hash' },
        onClose: () => {},
        onOffer: async (...args) => {
          offers.push(args);
        },
      }),
    );
  for (const extension of ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp']) {
    await show(extension, `photo.${extension}`, true);
    assert.equal(document.querySelector('[aria-label="Aceitar solicitações"]').checked, true);
    assert.equal(document.querySelector('.modal-overlay').parentElement, document.body);
  }
  await click(document.querySelector('[aria-label="Aceitar solicitações"]'));
  await click([...document.querySelectorAll('button')].find((button) => button.textContent === 'Anexar'));
  assert.deepEqual(offers.at(-1), ['photo.bmp', false, 'hash']);
  await show('document', 'report.pdf', false);
  assert.equal(document.querySelector('[aria-label="Aceitar solicitações"]').checked, false);
  await click(document.querySelector('[aria-label="Aceitar solicitações"]'));
  await show('archive', 'files.zip', false);
  assert.equal(document.querySelector('[aria-label="Aceitar solicitações"]').checked, false);
});

test('saved room removal requires confirmation through the card and context menu; cancel and Escape preserve it', async () => {
  await render(React.createElement(SavedRoomsSection));
  await click(document.querySelector('.saved-room-remove'));
  assert.deepEqual(writes, []);
  assert.ok(document.querySelector('[role="dialog"]').textContent.includes('My saved room'));
  assert.equal(document.activeElement.textContent, 'Cancelar');
  await click(
    [...document.querySelectorAll('[role="dialog"] button')].find((button) => button.textContent === 'Cancelar'),
  );
  await settleExit();
  assert.equal(document.querySelector('[role="dialog"]'), null);
  assert.deepEqual(writes, []);
  await click(document.querySelector('.saved-room-remove'));
  await act(async () => document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  await settleExit();
  assert.deepEqual(writes, []);
  await act(async () =>
    document
      .querySelector('.saved-room-card')
      .dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true })),
  );
  await act(async () => fixture.actions.find((action) => action.id === 'remove').onSelect());
  assert.deepEqual(writes, []);
  await click(
    [...document.querySelectorAll('[role="dialog"] button')].find((button) => button.textContent === 'Remover'),
  );
  await settleExit();
  assert.equal(writes.length, 1);
  assert.equal(writes[0].saved, false);
  assert.equal(writes[0].password, undefined);
  assert.equal(writes[0].owned, true);
  assert.equal(document.querySelector('.saved-room-card'), null);
});

test('own sent images expose Save and Save As while own non-image files retain their existing actions', async () => {
  const requests = [];
  const props = {
    message: {
      id: 'my-image',
      authorId: selfId,
      file: { name: 'clipboard.png', size: 12, sha256: 'a'.repeat(64), isImage: true },
    },
    transfers: [],
    preview: 'data:image/png;base64,AA==',
    speedUnit: 'MBps',
    onRequest: (saveAs) => requests.push(saveAs),
    onPreview: () => {},
    onCancel: () => {},
    onReveal: () => {},
  };
  await render(React.createElement(ChatFileAttachment, props));
  assert.equal(document.querySelector('.chat-file-card-row'), null, 'a visible image carries no file row');
  await click(document.querySelector('.chat-file-image-button'));
  assert.equal(document.querySelector('.chat-image-viewer').parentElement, document.body);
  assert.ok(document.querySelector('.chat-image-viewer').contains(document.activeElement));
  await act(async () => document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  assert.equal(document.querySelector('.chat-image-viewer'), null);
  const save = async (id) => {
    await click(document.querySelector('[aria-label="Baixar"]'));
    await act(async () => fixture.actions.find((action) => action.id === id).onSelect());
  };
  await save('save');
  await save('save-as');
  assert.deepEqual(requests, [false, true]);
  await render(
    React.createElement(ChatFileAttachment, {
      ...props,
      message: { ...props.message, file: { ...props.message.file, name: 'report.pdf', isImage: false } },
    }),
  );
  assert.equal(document.querySelector('[aria-label="Baixar"]'), null);
});

test('an unverified file asks before downloading and cancelling requests nothing', async () => {
  const requests = [];
  const handle = React.createRef();
  await render(
    React.createElement(ChatFileAttachment, {
      ref: handle,
      message: {
        id: 'unverified',
        authorId: 'other-peer',
        sender: 'Bob',
        file: { name: 'huge.iso', size: 70 * 1024 ** 3, sha256: '', isImage: false },
      },
      transfers: [],
      speedUnit: 'MBps',
      onRequest: (saveAs) => requests.push(saveAs),
      onPreview: () => {},
      onCancel: () => {},
      onReveal: () => {},
    }),
  );
  const choose = async (label) => {
    await click(document.querySelector('[aria-label="Baixar"]'));
    await act(async () => fixture.actions.find((action) => action.id === 'save-as').onSelect());
    assert.ok(document.querySelector('[role="dialog"]').textContent.includes('Bob'));
    await click(
      [...document.querySelectorAll('[role="dialog"] button')].find((button) => button.textContent === label),
    );
    await settleExit();
    assert.equal(document.querySelector('[role="dialog"]'), null);
  };
  await act(async () => handle.current.download(true));
  assert.ok(document.querySelector('[role="dialog"]').textContent.includes('Bob'), 'the message menu warns too');
  await click([...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === 'Cancelar'));
  await settleExit();
  await choose('Cancelar');
  assert.deepEqual(requests, []);
  await choose('Baixar mesmo assim');
  assert.deepEqual(requests, [true]);
  await render(null);
});

test('a large file can be offered without its hash, and a small one cannot', async () => {
  const offers = [];
  const commands = [];
  const channels = [];
  window.__TAURI_INTERNALS__ = {
    transformCallback: (callback) => {
      channels.push(callback);
      return channels.length;
    },
    unregisterCallback: () => {},
    invoke: (command) => {
      commands.push(command);
      return command === 'hash_chat_file' ? new Promise(() => {}) : Promise.resolve();
    },
  };
  const show = (id, size) =>
    render(
      React.createElement(ChatFileOfferDialog, {
        key: id,
        file: { id, name: `${id}.iso`, isImage: false, size, hash: '' },
        onClose: () => {},
        onOffer: async (...args) => {
          offers.push(args);
        },
      }),
    );
  const submit = () => document.querySelector('.chat-file-dialog .btn-primary');
  const skip = () => document.querySelector('[aria-label="Pular a verificação do arquivo"]');
  try {
    await show('small', 100 * 1024 ** 2);
    assert.deepEqual(commands, ['hash_chat_file']);
    assert.equal(skip(), null);
    assert.equal(submit().disabled, true);
    await show('huge', 70 * 1024 ** 3);
    await act(async () => channels.at(-1)({ message: 35 * 1024 ** 3, index: 0 }));
    assert.ok(document.querySelector('.chat-file-dialog').textContent.includes('50%'));
    assert.equal(submit().disabled, true);
    await click(skip());
    assert.equal(commands.filter((command) => command === 'cancel_chat_file_hash').length, 2);
    await click(submit());
    assert.deepEqual(offers, [['huge.iso', false, '']]);
  } finally {
    await render(null);
    delete window.__TAURI_INTERNALS__;
  }
});

test('transfer menus keep diagnostics in a keyboard-accessible hint beside the speed', async () => {
  const originalFrame = globalThis.requestAnimationFrame;
  const originalCancel = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = (callback) => setTimeout(() => callback(Date.now()), 16);
  globalThis.cancelAnimationFrame = clearTimeout;
  fixture.progress = Object.fromEntries(
    ['send', 'receive'].map((direction) => [
      direction,
      {
        requestId: direction,
        messageId: 'fixture-file',
        direction,
        status: 'active',
        fileName: 'example.bin',
        peerName: 'Peer',
        bytes: 512,
        total: 1024,
        bytesPerSecond: 1000000,
        connectionType: 'P2P Direto',
        rttMs: 25,
        transport: {
          channelLabel: 'chat_file_bulk_v1',
          protocol: 'udp',
          localCandidateType: 'srflx',
          remoteCandidateType: 'srflx',
          pairBytesPerSecond: 1000000,
        },
        timings: { readMs: 100, prepareMs: 100, wireMs: 100, verifyMs: 100, writeMs: 100, ackMs: 100 },
      },
    ]),
  );
  try {
    await render(React.createElement(ChatTransferCenter));
    for (const direction of ['send', 'receive']) {
      await click(document.querySelector(`[aria-label="${direction === 'send' ? 'Envios' : 'Downloads'}"]`));
      const item = document.querySelector('.chat-transfer-item');
      assert.ok(item.textContent.includes('50%'));
      assert.ok(item.textContent.includes('512 B'));
      assert.ok(item.textContent.includes('MB/s'));
      assert.ok(!item.textContent.includes('WebRTC'));
      assert.ok(!item.textContent.includes('25 ms'));
      const hint = item.querySelector('[aria-label="Detalhes da transferência"]');
      await act(async () => {
        document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
        hint.focus();
      });
      await act(async () => new Promise((resolve) => setTimeout(resolve, 120)));
      const tooltip = document.querySelector('[role="tooltip"]');
      assert.ok(tooltip);
      for (const detail of ['P2P', '25 ms', 'Canal dedicado', 'UDP', 'srflx → srflx', 'WebRTC']) {
        assert.ok(tooltip.textContent.includes(detail), detail);
      }
      assert.ok(tooltip.textContent.includes(direction === 'send' ? 'Preparação' : 'Verificação'));
      if (direction === 'receive') assert.ok(tooltip.textContent.includes('ACK'));
      await act(async () =>
        document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })),
      );
      await settleExit();
    }
  } finally {
    await render(null);
    delete fixture.progress;
    globalThis.requestAnimationFrame = originalFrame;
    globalThis.cancelAnimationFrame = originalCancel;
  }
});

test('chat file offer dialog renders loading state immediately and is cancelable during indexing', async () => {
  let closed = false;
  let offered = false;
  await render(
    React.createElement(ChatFileOfferDialog, {
      file: { id: 'test-1', name: 'large-video.mp4', size: 1024 * 1024 * 500, hash: '', isImage: false, loading: true },
      onClose: () => {
        closed = true;
      },
      onOffer: async () => {
        offered = true;
      },
    }),
  );
  assert.ok(document.querySelector('.chat-file-spinner'));
  const buttons = Array.from(document.querySelectorAll('.chat-file-dialog button'));
  const cancelButton = buttons.find((b) => b.textContent === 'Cancelar');
  const submitButton = buttons.find((b) => b.classList.contains('btn-primary'));
  assert.ok(cancelButton);
  assert.ok(submitButton);
  assert.equal(submitButton.disabled, true);
  assert.equal(cancelButton.disabled, false);

  await click(cancelButton);
  await settleExit();
  assert.equal(closed, true);
  assert.equal(offered, false);

  await render(
    React.createElement(ChatFileOfferDialog, {
      file: {
        id: 'test-1',
        name: 'large-video.mp4',
        size: 1024 * 1024 * 500,
        hash: 'abc12345',
        isImage: false,
        loading: false,
      },
      onClose: () => {},
      onOffer: async () => {
        offered = true;
      },
    }),
  );
  const readySubmit = Array.from(document.querySelectorAll('.chat-file-dialog button')).find((b) =>
    b.classList.contains('btn-primary'),
  );
  assert.ok(readySubmit);
  assert.equal(readySubmit.disabled, false);
  await click(readySubmit);
  assert.equal(offered, true);
  await render(null);
});

after(async () => {
  await act(async () => root.unmount());
  dom.window.close();
  delete globalThis.fileOfferSavedRoomFixture;
});
