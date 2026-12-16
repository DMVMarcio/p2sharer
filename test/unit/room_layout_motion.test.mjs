import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';

const dom = new JSDOM('<div id="stage"></div><div id="root"></div>', { url: 'http://localhost' });
for (const key of ['window', 'document', 'HTMLElement', 'Element', 'Node', 'localStorage'])
  globalThis[key] = dom.window[key];
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
window.matchMedia = () => ({ matches: false });

const { outputFiles } = await build({
  entryPoints: ['src/components/room/video/RoomLayoutMotion.tsx'],
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  logLevel: 'error',
  jsx: 'automatic',
  external: ['react', 'react/jsx-runtime'],
});
const module = { exports: {} };
new Function('module', 'exports', 'require', outputFiles[0].text)(
  module,
  module.exports,
  createRequire(import.meta.url),
);
const { RoomLayoutMotion } = module.exports;

test('layout changes move the cards without transforming the slots they are measured from', async () => {
  const stage = document.getElementById('stage');
  const animated = [];
  const add = (className, peerId, width) => {
    const element = document.createElement('div');
    element.className = className;
    element.dataset.peerId = peerId;
    element.getBoundingClientRect = () => ({ left: 0, top: 0, width: element.width ?? width, height: 100 });
    element.getAnimations = () => [];
    element.animate = (keyframes) => {
      animated.push([className, peerId, Array.isArray(keyframes) ? 'move' : 'appear']);
      return { finished: Promise.resolve(), cancel() {} };
    };
    stage.append(element);
    return element;
  };
  add('room-app-slot', 'app:chess', 300);
  const card = add('room-app-card', 'app:chess', 300);

  const hidden = add('room-app-card', 'app:notepad', 300);
  hidden.style.visibility = 'hidden';
  // Places cards during the commit, as the persistent layers do.
  const Placer = ({ place }) => {
    React.useLayoutEffect(() => place?.());
    return null;
  };

  const root = createRoot(document.getElementById('root'));
  const rootRef = { current: stage };
  const render = (layout, place) =>
    act(async () =>
      root.render([
        React.createElement(RoomLayoutMotion, { key: 'motion', layout, rootRef }),
        React.createElement(Placer, { key: 'placer', place }),
      ]),
    );
  await render('grid');
  assert.deepEqual(animated, []);

  await render('focus:app:chess', () => {
    card.width = 900;
    hidden.style.visibility = '';
  });
  assert.deepEqual(animated, [
    ['room-app-card', 'app:notepad', 'appear'],
    ['room-app-card', 'app:chess', 'move'],
  ]);
  assert.equal(stage.classList.contains('is-layout-moving'), false);
  await act(async () => root.unmount());
});
