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
    React.useLayoutEffect(() => void place?.());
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

test('a focus swap sinks live cards into the tray but leaves the others resting in it', async () => {
  const stage = document.getElementById('stage');
  stage.innerHTML = '<div class="spotlight-featured-area"></div><div class="spotlight-tray-strip"></div>';
  const [area, tray] = stage.children;
  Object.defineProperties(tray, { scrollWidth: { value: 900 }, clientWidth: { value: 400 } });
  const box = (left, top, width, height) => ({
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
  });
  tray.getBoundingClientRect = () => box(0, 500, 400, 100);
  const big = box(0, 0, 900, 480);
  const played = [];
  window.HTMLElement.prototype.getAnimations = () => [];
  window.HTMLElement.prototype.animate = function (keyframes) {
    played.push({ card: this, keyframes });
    return { finished: new Promise(() => {}), cancel() {} };
  };
  const card = (parent, className, peerId, rect) => {
    const element = document.createElement('div');
    element.className = className;
    element.dataset.peerId = peerId;
    element.rect = rect;
    element.getBoundingClientRect = () => element.rect;
    parent.append(element);
    return element;
  };
  const restingAna = card(tray, 'participant-card selected-featured', 'ana', box(0, 500, 160, 100));
  const restingBen = card(tray, 'participant-card', 'ben', box(320, 500, 160, 100));
  const featuredAna = card(area, 'participant-card featured', 'ana', big);
  const live = card(stage, 'stream-card', 'live', box(160, 500, 160, 100));

  const root = createRoot(document.getElementById('root'));
  const rootRef = { current: stage };
  const Swap = ({ place }) => {
    React.useLayoutEffect(() => void place?.());
    return null;
  };
  const render = (layout, place) =>
    act(async () =>
      root.render([
        React.createElement(RoomLayoutMotion, { key: 'motion', layout, rootRef }),
        React.createElement(Swap, { key: 'swap', place }),
      ]),
    );
  await render('focus:ana');

  let featuredBen;
  await render('focus:ben', () => {
    featuredAna.remove();
    restingAna.classList.remove('selected-featured');
    restingBen.classList.add('selected-featured');
    featuredBen = card(area, 'participant-card featured', 'ben', big);
  });
  const of = (element) => played.filter((entry) => entry.card === element);
  assert.equal(of(restingAna).length, 0, 'it never left the tray');
  const [rise] = of(featuredBen);
  assert.equal(rise.keyframes[0].clipPath, 'inset(0% 50% 0% 0%)', 'starts as cut as it was in the tray');
  assert.ok(rise.keyframes[0].zIndex > 33);
  const ghost = area.firstElementChild;
  assert.equal(ghost.dataset.peerId, undefined);
  assert.deepEqual(of(ghost)[0].keyframes, { opacity: [1, 0] });
  assert.equal(stage.classList.contains('is-layout-moving'), true);
  assert.equal(stage.classList.contains('is-tray-open-for-motion'), false, 'a scrolled tray keeps its position');

  await render('focus:live', () => (live.rect = big));
  played.length = 0;
  await render('focus:ana', () => (live.rect = box(160, 500, 160, 100)));
  const [sink] = of(live);
  assert.match(sink.keyframes[0].transform, /translate\(-160px, -500px\)/);
  await act(async () => root.unmount());
});
