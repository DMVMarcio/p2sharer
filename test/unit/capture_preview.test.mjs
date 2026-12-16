import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';

const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost' });
for (const key of ['window', 'document', 'HTMLElement', 'localStorage']) globalThis[key] = dom.window[key];
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
window.matchMedia = () => ({ matches: false });
window.HTMLMediaElement.prototype.play = () => Promise.resolve();
const require = createRequire(import.meta.url);
const bundle = await build({ stdin: { contents: `export { useCapturePreview } from './src/hooks/media/useCapturePreview.ts';
export { NativeVideoBridge } from './src/video/native_video_bridge.ts';
export { MediaPreview } from './src/components/common/media/MediaPreview.tsx';`, resolveDir: process.cwd() }, bundle: true,
  write: false, format: 'esm', platform: 'node', jsx: 'automatic', plugins: [{ name: 'external', setup(builder) {
    builder.onResolve({ filter: /^[^./]/ }, (args) => ({ path: pathToFileURL(require.resolve(args.path)).href, external: true }));
  } }] });
const { useCapturePreview, NativeVideoBridge, MediaPreview } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);
const { createRoot } = await import('react-dom/client');
const root = createRoot(document.getElementById('root'));
let preview, captures = [], pending;
NativeVideoBridge.prototype.startCapture = async function(sourceId, fps, resolution) {
  if (pending) await pending;
  const track = { stopped: false, stop() { this.stopped = true; }, getSettings: () => ({ ...resolution, frameRate: fps }) };
  const capture = { sourceId, bridge: this, track, getVideoTracks: () => [track], getTracks: () => [track] };
  captures.push(capture); this.testCapture = capture;
  return capture;
};
NativeVideoBridge.prototype.stopCapture = async function() { this.testCapture?.track.stop(); };
function Harness({ source = 'screen:1', width = 640, disabled = false }) {
  preview = useCapturePreview(source, { width, height: 360 }, 30, false, 90, disabled, () => {}, () => {});
  return null;
}
const render = async (props) => { await act(async () => { root.render(React.createElement(Harness, props)); }); };

test('selected native preview replaces its own session and releases it when cancelled', async () => {
  await render({});
  assert.equal(captures.length, 1); assert.equal(preview.stream, captures[0]);
  await render({ source: 'window:2' });
  assert.equal(captures[0].track.stopped, true);
  assert.equal(captures[1].track.stopped, false);
  assert.notEqual(captures[0].bridge.sessionId, captures[1].bridge.sessionId);
  await render({ source: 'window:2', disabled: true });
  assert.equal(captures[1].track.stopped, true); assert.equal(preview.stream, null);
});

test('preview ownership transfers without stopping or reopening the published track', async () => {
  await render({ source: 'screen:4' });
  const owned = preview.stream;
  let prepared;
  await act(async () => { prepared = await preview.take(); });
  assert.equal(prepared.stream, owned);
  await render({ source: 'screen:4', disabled: true });
  assert.equal(owned.track.stopped, false);
  await prepared.bridge.stopCapture();
});

test('a window without preview frames remains publishable and keeps its capture alive', async () => {
  await render({ source: 'window:waiting' });
  const owned = preview.stream;
  await act(async () => preview.reportPlaybackError());
  assert.equal(preview.stream, owned);
  assert.equal(owned.track.stopped, false);
  assert.equal(preview.error, '');
  let prepared;
  await act(async () => { prepared = await preview.take(true); });
  assert.equal(prepared.stream, owned);
  await render({ source: 'window:waiting', disabled: true });
  assert.equal(owned.track.stopped, false);
  await prepared.bridge.stopCapture();
});

test('late capture completion after cancellation cannot retain a live session', async () => {
  let resolve;
  pending = new Promise((done) => { resolve = done; });
  await render({ source: 'screen:5' });
  await render({ source: 'screen:5', disabled: true });
  await act(async () => { resolve(); await new Promise((done) => setTimeout(done, 0)); });
  pending = null;
  assert.equal(captures.at(-1).track.stopped, true); assert.equal(preview.stream, null);
});

test('a screen preview restarts on its own before reporting a failure, and a manual retry starts over', async () => {
  const start = NativeVideoBridge.prototype.startCapture;
  let attempts = 0, failures = 1;
  NativeVideoBridge.prototype.startCapture = async function(...args) {
    attempts++;
    if (failures-- > 0) throw new Error('no first frame');
    return start.apply(this, args);
  };
  const settle = () => act(async () => { for (let i = 0; i < 10; i++) await new Promise((done) => setTimeout(done, 0)); });
  try {
    await render({ source: 'screen:7' }); await settle();
    assert.equal(attempts, 2); assert.ok(preview.stream); assert.equal(preview.error, ''); assert.equal(preview.busy, false);
    // A producer whose frames never reach the player is replaced as well.
    const silent = preview.stream;
    await act(async () => preview.reportPlaybackError()); await settle();
    assert.equal(silent.track.stopped, true); assert.notEqual(preview.stream, silent); assert.equal(preview.error, '');

    attempts = 0; failures = Infinity;
    await render({ source: 'screen:8' }); await settle();
    assert.equal(attempts, 3); assert.ok(preview.error); assert.equal(preview.busy, false);
    // Publishing stays possible: the share opens its own capture session.
    let prepared;
    await act(async () => { prepared = await preview.take(true); });
    assert.equal(prepared, undefined);
    attempts = 0; failures = 1;
    await act(async () => preview.retry()); await settle();
    assert.equal(attempts, 2); assert.ok(preview.stream); assert.equal(preview.error, '');
  } finally {
    NativeVideoBridge.prototype.startCapture = start;
    await render({ source: 'screen:7', disabled: true });
  }
});

test('a camera stalled by mode discovery reopens once with its negotiated default and releases a failed recovery', async (context) => {
  await render({ disabled: true });
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const tracks = [], devices = [];
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { mediaDevices: {
    getSupportedConstraints: () => ({ resizeMode: true }),
    getUserMedia: async (constraints) => {
      devices.push(constraints);
      const track = { stopped: false, stop() { this.stopped = true; },
        getCapabilities: () => ({}), getSettings: () => ({ width: 640, height: 480, frameRate: 25 }),
        applyConstraints: () => new Promise(() => {}),
      };
      tracks.push(track);
      return { id: `camera-${tracks.length}`, getVideoTracks: () => [track], getTracks: () => [track] };
    },
  } } });
  await render({ source: 'camera:usb' });
  assert.equal(preview.busy, true);
  await act(async () => { context.mock.timers.tick(4000); });
  assert.equal(devices.length, 2); assert.equal(tracks[0].stopped, true);
  assert.deepEqual(devices[1].video.deviceId, { exact: 'usb' });
  assert.equal(devices[1].video.width, undefined);
  assert.deepEqual(preview.settings, { width: 640, height: 480, frameRate: 25 });
  assert.equal(preview.busy, false); assert.equal(preview.error, '');
  assert.equal(preview.stream.getVideoTracks()[0], tracks[1]);
  await act(async () => preview.reportPlaybackError());
  assert.equal(tracks[1].stopped, true); assert.equal(preview.stream, null);
  assert.ok(preview.error); assert.equal(devices.length, 2);
  await render({ source: 'camera:usb', disabled: true });
});

test('side preview crossfades only after a decoded frame and repeats loading on source switches', async () => {
  const callbacks = [];
  window.HTMLVideoElement.prototype.requestVideoFrameCallback = (callback) => { callbacks.push(callback); return callbacks.length; };
  window.HTMLVideoElement.prototype.cancelVideoFrameCallback = () => {};
  const display = async (stream, busy, sourceKey) => {
    await act(async () => root.render(React.createElement(MediaPreview, { stream, busy, sourceKey, label: sourceKey, settings: {} })));
  };
  await display(null, true, 'screen:1');
  assert.ok(document.querySelector('.media-preview-skeleton'));
  await display(null, false, 'screen:1');
  assert.ok(document.querySelector('.media-preview-skeleton:not(.fade-out)'));
  await display({ id: 'first' }, false, 'screen:1');
  await act(async () => document.querySelector('video').dispatchEvent(new window.Event('loadeddata')));
  assert.equal(document.querySelector('.media-preview-video').classList.contains('ready'), false);
  const staleFrame = callbacks.at(-1);
  await act(async () => staleFrame());
  assert.ok(document.querySelector('.media-preview-skeleton.fade-out'));
  assert.ok(document.querySelector('.media-preview-video.ready'));
  await act(async () => new Promise((resolve) => setTimeout(resolve, 425)));
  assert.equal(document.querySelector('.media-preview-skeleton'), null);
  await display(null, true, 'window:2');
  assert.ok(document.querySelector('.media-preview-skeleton:not(.fade-out)'));
  await display({ id: 'second' }, false, 'window:2');
  await act(async () => staleFrame());
  assert.equal(document.querySelector('.media-preview-video.ready'), null);
  await act(async () => document.querySelector('video').dispatchEvent(new window.Event('loadeddata')));
  await act(async () => callbacks.at(-1)());
  assert.ok(document.querySelector('.media-preview-video.ready'));
});

test('preview skeleton respects reduced motion while retaining frame readiness', async () => {
  window.matchMedia = () => ({ matches: true });
  let frame;
  window.HTMLVideoElement.prototype.requestVideoFrameCallback = (callback) => { frame = callback; return 1; };
  await act(async () => root.render(React.createElement(MediaPreview, { stream: null, busy: true, label: 'camera', settings: {} })));
  await act(async () => root.render(React.createElement(MediaPreview, { stream: { id: 'camera' }, busy: false, label: 'camera', settings: {} })));
  assert.ok(document.querySelector('.media-preview-skeleton'));
  await act(async () => document.querySelector('video').dispatchEvent(new window.Event('loadeddata')));
  await act(async () => frame());
  assert.equal(document.querySelector('.media-preview-skeleton'), null);
  window.matchMedia = () => ({ matches: false });
});

test('preview readiness falls back to a decoded frame and reports sources that never send video with a retry action', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  let failures = 0, retries = 0;
  const props = { label: 'Camera', sourceKey: 'camera:usb', busy: false, settings: {},
    onError: () => failures++, onRetry: () => retries++ };
  await act(async () => root.render(React.createElement(MediaPreview, { ...props, stream: { id: 'decoded' } })));
  Object.defineProperty(document.querySelector('video'), 'readyState', { configurable: true, value: 2 });
  await act(async () => context.mock.timers.tick(8000));
  assert.ok(document.querySelector('.media-preview-video.ready')); assert.equal(failures, 0);
  await act(async () => root.render(React.createElement(MediaPreview, { ...props, stream: { id: 'stalled' } })));
  await act(async () => context.mock.timers.tick(8000));
  assert.equal(failures, 1);
  await act(async () => root.render(React.createElement(MediaPreview, { ...props, stream: null, error: 'Unavailable' })));
  await act(async () => document.querySelector('.media-preview button').dispatchEvent(new window.MouseEvent('click', { bubbles: true })));
  assert.equal(retries, 1);
});

after(async () => { await act(async () => root.unmount()); dom.window.close(); });
