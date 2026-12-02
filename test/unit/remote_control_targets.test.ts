import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';

test('remote control forwards input only from the video area and never from local fields or overlays', async () => {
  const dom = new JSDOM(`
    <div id="stream">
      <video id="video"></video>
      <div class="remote-control-floating-overlay"><button id="overlay-button"></button></div>
      <input id="search" type="text" />
      <input id="volume" type="range" />
      <div id="notes" contenteditable="true"></div>
    </div>
    <div id="outside"></div>
  `);
  const previous = { Element: globalThis.Element, document: globalThis.document };
  Object.assign(globalThis, { Element: dom.window.Element, document: dom.window.document });
  try {
    const { isEditableTarget, isLocalDialogOpen, isTextInputElement, isVideoInteractionTarget } =
      await import('../../src/core/stream/remote_control_targets.ts');
    const doc = dom.window.document;
    const byId = (id: string) => doc.getElementById(id);
    const stream = byId('stream');

    assert.equal(isVideoInteractionTarget(byId('video'), stream), true);
    assert.equal(isVideoInteractionTarget(byId('overlay-button'), stream), false, 'the floating overlay is local UI');
    assert.equal(isVideoInteractionTarget(byId('outside'), stream), false);
    assert.equal(isVideoInteractionTarget(byId('video'), null), false);

    assert.equal(isTextInputElement(byId('search')), true);
    assert.equal(isTextInputElement(byId('notes')), true);
    assert.equal(isTextInputElement(byId('volume')), false, 'a slider does not take typed text');
    assert.equal(isEditableTarget(byId('volume')), true, 'but it still keeps keys local');
    assert.equal(isEditableTarget(byId('overlay-button')), true);
    assert.equal(isEditableTarget(byId('video')), false);

    assert.equal(isLocalDialogOpen(), false);
    doc.body.insertAdjacentHTML('beforeend', '<div role="dialog" aria-modal="true"></div>');
    assert.equal(isLocalDialogOpen(), true);
  } finally {
    Object.assign(globalThis, previous);
    dom.window.close();
  }
});
