import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { ROOM_APP_HIBERNATE_AFTER_MS, useHibernatedRoomApps } from '../../src/apps/useHibernatedRoomApps.ts';
import type { RoomAppInstance } from '../../src/apps/types.ts';

test('hidden model-backed apps unmount after a delay while media apps stay mounted', async (context) => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost' });
  const globals: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries(globals)) {
    previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const instances = [
    { id: 'board', kind: 'whiteboard' },
    { id: 'video', kind: 'youtube' },
  ] as RoomAppInstance[];
  let result: ReadonlySet<string> = new Set();
  const Probe = ({ visible }: { visible: string[] }) => {
    result = useHibernatedRoomApps(instances, new Set(visible));
    return null;
  };
  const root = createRoot(dom.window.document.getElementById('root')!);
  try {
    await act(async () => root.render(React.createElement(Probe, { visible: [] })));
    await act(async () => context.mock.timers.tick(ROOM_APP_HIBERNATE_AFTER_MS - 1));
    assert.equal(result.size, 0, 'brief hiding keeps every view mounted');
    await act(async () => context.mock.timers.tick(1));
    assert.deepEqual([...result], ['board'], 'only the model-backed app hibernates');
    await act(async () => root.render(React.createElement(Probe, { visible: ['board', 'video'] })));
    assert.equal(result.size, 0, 'a visible slot remounts the view at once');
  } finally {
    await act(async () => root.unmount());
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as Record<string, unknown>)[key];
    }
    dom.window.close();
  }
});
