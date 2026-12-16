import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';

const dom = new JSDOM('<div id="app"></div>', { url: 'http://localhost' });
for (const key of ['window', 'document', 'HTMLElement', 'Element', 'Node']) globalThis[key] = dom.window[key];
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const { outputFiles } = await build({
  entryPoints: ['src/hooks/stream/useStreamZoom.ts'],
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

test('a zoomed stream acts as unzoomed in the tray and gets its zoom back when focused', async () => {
  const cardRef = { current: document.createElement('div') };
  let state;
  const Host = ({ enabled }) => {
    state = module.exports.useStreamZoom(cardRef, null, enabled);
    return null;
  };
  const root = createRoot(document.getElementById('app'));
  const render = (enabled) => act(async () => root.render(React.createElement(Host, { enabled })));
  await render(true);
  await act(async () => state.setZoomDirect(2));
  assert.equal(state.zoom, 2);
  await render(false);
  assert.equal(state.zoom, 1);
  await render(true);
  assert.equal(state.zoom, 2);
  await act(async () => root.unmount());
});
