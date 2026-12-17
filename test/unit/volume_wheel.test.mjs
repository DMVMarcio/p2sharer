import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { volumeWheelRef } from '../../src/core/ui/volume_wheel.ts';

const { window } = new JSDOM(
  '<main><div><button></button><input type="range" min="0" max="100" value="50"></div></main>',
);
globalThis.Event = window.Event;
const area = window.document.querySelector('div');
const slider = area.querySelector('input');
const wheel = (deltaY, deltaMode = 0) => {
  const event = new window.WheelEvent('wheel', { deltaY, deltaMode, bubbles: true, cancelable: true });
  area.querySelector('button').dispatchEvent(event);
  return event;
};

test('the wheel steps the volume slider without reaching the surface behind it', () => {
  const inputs = [];
  let leaked = 0;
  slider.addEventListener('input', () => inputs.push(Number(slider.value)));
  window.document.querySelector('main').addEventListener('wheel', () => leaked++);
  const detach = volumeWheelRef(area);

  assert.equal(wheel(-100).defaultPrevented, true);
  wheel(3, 1);
  assert.deepEqual(inputs, [55, 50]);

  // Small trackpad deltas add up to one step, and a change of direction starts over.
  wheel(-30);
  wheel(30);
  assert.equal(inputs.length, 2);
  wheel(15);
  assert.deepEqual(inputs, [55, 50, 45]);

  for (let i = 0; i < 20; i++) wheel(100);
  assert.equal(inputs.at(-1), 0);
  assert.equal(inputs.length, 12, 'the limit reports no further changes');
  assert.equal(leaked, 0);

  detach();
  assert.equal(wheel(-100).defaultPrevented, false);
  assert.equal(slider.value, '0');
});
