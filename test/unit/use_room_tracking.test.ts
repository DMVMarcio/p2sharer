import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { setupTestDOM } from '../helpers/browser_mocks.ts';

/** Bundles the real hook, service and store together (sources import without extensions). */
async function loadRoomModules() {
  const require = createRequire(import.meta.url);
  const bundle = await build({
    stdin: {
      contents: `export { useRoom } from './src/hooks/useRoom.ts';
        export { roomService } from './src/services/room_service.ts';
        export { stateStore } from './src/core/state_store.ts';`,
      resolveDir: process.cwd(),
      loader: 'ts',
    },
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    jsx: 'automatic',
    logLevel: 'silent',
    plugins: [
      {
        name: 'external-packages',
        setup(b) {
          b.onResolve({ filter: /^[^./]/ }, (args) => ({
            path: pathToFileURL(require.resolve(args.path)).href,
            external: true,
          }));
        },
      },
    ],
  });
  return import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);
}

test('useRoom re-renders a consumer only when a field it read changes', async () => {
  const mocks = setupTestDOM();
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost' });
  const previous = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const { useRoom, roomService, stateStore } = await loadRoomModules();
  const service = roomService as { chat: { chatMessages: unknown[] }; notify(): void };
  let voiceRenders = 0;
  let chatRenders = 0;
  let lastCount = -1;
  const VoiceProbe = () => {
    const { inVoice } = useRoom();
    voiceRenders++;
    return React.createElement('span', null, String(inVoice));
  };
  const ChatProbe = () => {
    const { chatMessages } = useRoom();
    chatRenders++;
    lastCount = chatMessages.length;
    return null;
  };
  const root = createRoot(dom.window.document.getElementById('root')!);
  try {
    await act(async () =>
      root.render(
        React.createElement(React.Fragment, null, React.createElement(VoiceProbe), React.createElement(ChatProbe)),
      ),
    );
    const voiceBaseline = voiceRenders;
    const chatBaseline = chatRenders;

    await act(async () => {
      service.chat.chatMessages = [...service.chat.chatMessages, { id: 'tracking-probe' }];
      service.notify();
    });
    assert.equal(voiceRenders, voiceBaseline, 'a chat message does not re-render a voice-only consumer');
    assert.equal(chatRenders, chatBaseline + 1, 'the chat consumer sees the new message');
    assert.equal(lastCount, service.chat.chatMessages.length);

    await act(async () => {
      service.notify();
      stateStore.set((state: { streamFilter: string }) => {
        state.streamFilter = state.streamFilter === 'all' ? 'streaming' : 'all';
      });
    });
    assert.equal(voiceRenders, voiceBaseline, 'unrelated store and service updates are ignored');
    assert.equal(chatRenders, chatBaseline + 1);
  } finally {
    await act(async () => root.unmount());
    service.chat.chatMessages = service.chat.chatMessages.filter(
      (message) => (message as { id: string }).id !== 'tracking-probe',
    );
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as Record<string, unknown>)[key];
    }
    dom.window.close();
    mocks.cleanup();
  }
});
