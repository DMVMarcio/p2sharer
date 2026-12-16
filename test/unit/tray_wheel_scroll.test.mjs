import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';

const dom = new JSDOM('<div id="room"><div id="tray"></div><div id="live"></div></div><div id="app"></div>', {
  url: 'http://localhost',
});
for (const key of ['window', 'document', 'HTMLElement', 'Element', 'Node', 'localStorage'])
  globalThis[key] = dom.window[key];
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
let reduced = false;
window.matchMedia = () => ({ matches: reduced });

const { outputFiles } = await build({
  entryPoints: ['src/hooks/room/useTrayWheelScroll.ts'],
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  logLevel: 'error',
  external: ['react'],
});
const module = { exports: {} };
new Function('module', 'exports', 'require', outputFiles[0].text)(
  module,
  module.exports,
  createRequire(import.meta.url),
);
const { useTrayWheelScroll } = module.exports;

test('the wheel glides the tray even over a live card drawn above it', async () => {
  const room = document.getElementById('room');
  const tray = document.getElementById('tray');
  Object.defineProperties(tray, { scrollWidth: { value: 1000 }, clientWidth: { value: 400 } });
  tray.getBoundingClientRect = () => ({ left: 0, right: 400, top: 500, bottom: 600 });
  let pending = null;
  let now = performance.now();
  globalThis.requestAnimationFrame = (callback) => ((pending = callback), 1);
  globalThis.cancelAnimationFrame = () => (pending = null);
  const frame = () => {
    const callback = pending;
    pending = null;
    callback((now += 16));
  };
  const wheel = (clientY, deltaY) => {
    const event = new window.WheelEvent('wheel', { clientX: 50, clientY, deltaY, bubbles: true, cancelable: true });
    document.getElementById('live').dispatchEvent(event);
    return event.defaultPrevented;
  };
  const Host = () => {
    useTrayWheelScroll({ current: room }, { current: tray }, true);
    return null;
  };
  const root = createRoot(document.getElementById('app'));
  await act(async () => root.render(React.createElement(Host)));

  assert.equal(wheel(100, 100), false, 'the wheel outside the tray is left alone');
  assert.equal(wheel(550, 100), true);
  frame();
  assert.ok(tray.scrollLeft > 0 && tray.scrollLeft < 100, 'the first frame covers only part of the step');
  wheel(550, 100);
  while (pending) frame();
  assert.equal(tray.scrollLeft, 200, 'quick steps add up');
  wheel(550, 5000);
  while (pending) frame();
  assert.equal(tray.scrollLeft, 600, 'the glide stops at the end');

  reduced = true;
  wheel(550, -100);
  assert.equal(pending, null);
  assert.equal(tray.scrollLeft, 500);
  await act(async () => root.unmount());
});
