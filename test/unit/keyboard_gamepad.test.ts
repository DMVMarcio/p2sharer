import assert from 'node:assert/strict';
import test from 'node:test';
import { createDefaultInputBindings, sanitizeInputBindingsConfig } from '../../src/core/ui/input_bindings.ts';
import { isNeutralKeyboardGamepadState, KeyboardGamepadTranslator } from '../../src/core/ui/keyboard_gamepad.ts';
import {
  addKeyboardGamepadBinding,
  createDefaultKeyboardGamepadConfig,
  createKeyboardGamepadPresetLayout,
  createKeyboardGamepadProfile,
  deleteKeyboardGamepadProfile,
  getActiveKeyboardGamepadProfile,
  getKeyboardGamepadBindings,
  removeKeyboardGamepadBinding,
  resetKeyboardGamepadProfile,
  selectKeyboardGamepadProfile,
  updateActiveKeyboardGamepadProfile,
  type KeyboardGamepadSource,
} from '../../src/core/ui/keyboard_gamepad_config.ts';

const A_BIT = 0x1000;
const B_BIT = 0x2000;
const X_BIT = 0x4000;
const Y_BIT = 0x8000;
const LB_BIT = 0x0100;
const DPAD_UP_BIT = 0x0001;

const codes = (sources: KeyboardGamepadSource[]) =>
  sources.map((s) => (s.kind === 'key' ? s.code : `Mouse${s.button}`));
const fps = () => createKeyboardGamepadPresetLayout('fps');

test('Keyboard gamepad is off by default, starts on the FPS profile and survives storage round trips', () => {
  const defaults = createDefaultInputBindings();
  assert.equal(defaults.keyboardGamepad.enabled, false);
  assert.equal(defaults.keyboardGamepad.promptDisabled, false);
  assert.equal(getActiveKeyboardGamepadProfile(defaults.keyboardGamepad).id, 'fps');
  assert.deepEqual(
    defaults.keyboardGamepad.profiles.map((profile) => profile.id),
    ['fps', 'racing', 'fighting', 'adventure'],
  );

  const edited = updateActiveKeyboardGamepadProfile(
    selectKeyboardGamepadProfile(defaults.keyboardGamepad, 'racing'),
    (profile) => ({
      ...profile,
      mouseSensitivity: 99,
      bindings: { ...profile.bindings, a: [{ kind: 'key', code: 'KeyW' }] },
    }),
  );
  const stored = sanitizeInputBindingsConfig(
    JSON.parse(JSON.stringify({ ...defaults, keyboardGamepad: { ...edited, enabled: true } })),
  ).keyboardGamepad;
  assert.equal(stored.enabled, true);
  const racing = getActiveKeyboardGamepadProfile(stored);
  assert.equal(racing.id, 'racing');
  assert.equal(racing.mouseSensitivity, 3, 'sensitivity is clamped');
  assert.deepEqual(codes(getKeyboardGamepadBindings(racing, 'a')), ['KeyW']);
  // W now drives A, so the racing accelerator that also used W keeps only its arrow key.
  assert.deepEqual(codes(getKeyboardGamepadBindings(racing, 'rightTrigger')), ['ArrowUp']);
});

test('Storage without profiles, unknown ids or broken entries falls back to the built-in profiles', () => {
  const legacy = sanitizeInputBindingsConfig({
    keyboardGamepad: { enabled: true, bindings: { a: [{ kind: 'key', code: 'KeyZ' }] } },
  }).keyboardGamepad;
  assert.equal(legacy.enabled, true);
  assert.deepEqual(codes(getKeyboardGamepadBindings(getActiveKeyboardGamepadProfile(legacy), 'a')), ['Space', 'KeyK']);

  const messy = sanitizeInputBindingsConfig({
    keyboardGamepad: {
      activeProfileId: 'custom-gone',
      profiles: [
        { id: 'custom-ok', preset: 'fighting', name: '  Street   Fighter  ' },
        { id: 'custom-bad', preset: 'moba', name: 'Nope' },
        { id: '../evil', preset: 'fps', name: 'Nope' },
        { id: 'custom-noname', preset: 'fps', name: '   ' },
      ],
    },
  }).keyboardGamepad;
  assert.equal(messy.activeProfileId, 'fps', 'a missing active profile falls back to FPS');
  assert.deepEqual(
    messy.profiles.map((profile) => profile.id),
    ['fps', 'racing', 'fighting', 'adventure', 'custom-ok'],
  );
  assert.equal(messy.profiles[4].name, 'Street Fighter');
});

test('Custom profiles copy the active one, can be renamed away from presets, and fall back on delete', () => {
  let config = selectKeyboardGamepadProfile(createDefaultKeyboardGamepadConfig(), 'fighting');
  config = createKeyboardGamepadProfile(config, 'Tekken');
  const custom = getActiveKeyboardGamepadProfile(config);
  assert.match(custom.id, /^custom-/);
  assert.equal(custom.preset, 'fighting');
  assert.deepEqual(codes(getKeyboardGamepadBindings(custom, 'x')), ['KeyU']);

  config = updateActiveKeyboardGamepadProfile(config, (profile) =>
    addKeyboardGamepadBinding(profile, 'x', { kind: 'key', code: 'KeyY' }),
  );
  const fighting = config.profiles.find((profile) => profile.id === 'fighting');
  assert.ok(fighting);
  assert.deepEqual(codes(getKeyboardGamepadBindings(fighting, 'x')), ['KeyU'], 'the original stays untouched');

  const restored = resetKeyboardGamepadProfile(getActiveKeyboardGamepadProfile(config));
  assert.deepEqual(codes(getKeyboardGamepadBindings(restored, 'x')), ['KeyU']);
  assert.equal(restored.name, 'Tekken');

  config = deleteKeyboardGamepadProfile(config, custom.id);
  assert.equal(config.activeProfileId, 'fighting');
  assert.equal(deleteKeyboardGamepadProfile(config, 'fps'), config, 'built-in profiles cannot be deleted');
});

test('A control keeps several keys, and adding one moves it away from its previous control', () => {
  let layout = addKeyboardGamepadBinding(fps(), 'a', { kind: 'key', code: 'KeyQ' });
  assert.deepEqual(codes(getKeyboardGamepadBindings(layout, 'a')), ['Space', 'KeyK', 'KeyQ']);
  assert.deepEqual(getKeyboardGamepadBindings(layout, 'lb'), []);

  // At the limit, the newest key replaces the last one instead of growing the list.
  layout = addKeyboardGamepadBinding(layout, 'a', { kind: 'key', code: 'KeyZ' });
  assert.equal(getKeyboardGamepadBindings(layout, 'a').length, 3);
  assert.equal(codes(getKeyboardGamepadBindings(layout, 'a')).includes('KeyZ'), true);

  layout = removeKeyboardGamepadBinding(layout, 'a', { kind: 'key', code: 'Space' });
  assert.equal(codes(getKeyboardGamepadBindings(layout, 'a')).includes('Space'), false);
});

test('Keys become buttons and sticks with last-input priority and normalized diagonals', () => {
  const pad = new KeyboardGamepadTranslator(fps());
  assert.equal(pad.key('KeyZ', true), false, 'unbound keys stay with the host keyboard');
  assert.equal(pad.key('KeyK', true), true);
  assert.equal(pad.key('KeyQ', true), true);
  assert.equal(pad.snapshot(0).buttons, A_BIT | LB_BIT);
  pad.key('KeyK', false);
  pad.key('Space', true);
  assert.equal(pad.snapshot(8).buttons, A_BIT | LB_BIT, 'Space is also A by default');
  pad.key('ArrowUp', true);
  assert.equal(pad.snapshot(12).buttons & DPAD_UP_BIT, DPAD_UP_BIT, 'arrow keys drive the D-pad');

  pad.reset();
  pad.key('KeyJ', true);
  pad.key('KeyI', true);
  pad.key('KeyL', true);
  assert.equal(pad.snapshot(14).buttons, X_BIT | Y_BIT | B_BIT, 'J/I/L are X/Y/B');

  pad.reset();
  pad.key('KeyA', true);
  pad.key('KeyD', true);
  assert.equal(pad.snapshot(16).thumbLx, 32767, 'D pressed last wins');
  pad.key('KeyD', false);
  assert.equal(pad.snapshot(32).thumbLx, -32768, 'releasing D falls back to A');

  pad.reset();
  pad.key('KeyW', true);
  pad.key('KeyD', true);
  const diagonal = pad.snapshot(48);
  assert.ok(Math.abs(Math.hypot(diagonal.thumbLx, diagonal.thumbLy) - 32767) < 2, 'diagonal is not faster');

  pad.key('AltLeft', true);
  const slow = pad.snapshot(64);
  assert.ok(Math.abs(Math.hypot(slow.thumbLx, slow.thumbLy) - 32767 * 0.5) < 2, 'slow walk halves deflection');
});

test('Racing and fighting presets put throttle, brake and attacks on keys instead of the mouse', () => {
  const racing = new KeyboardGamepadTranslator(createKeyboardGamepadPresetLayout('racing'));
  assert.equal(racing.usesMouseStick, false);
  assert.equal(racing.mouseButton(0, true), false, 'mouse clicks stay with the host');
  racing.key('KeyW', true);
  racing.key('KeyA', true);
  let state = racing.snapshot(0);
  assert.equal(state.rightTrigger, 255, 'W accelerates');
  assert.equal(state.thumbLx, -32768, 'A steers left');
  racing.key('KeyS', true);
  assert.equal(racing.snapshot(16).leftTrigger, 255, 'S brakes');

  const fighting = new KeyboardGamepadTranslator(createKeyboardGamepadPresetLayout('fighting'));
  fighting.key('KeyW', true);
  fighting.key('KeyU', true);
  fighting.key('KeyL', true);
  state = fighting.snapshot(0);
  assert.equal(state.buttons, DPAD_UP_BIT | X_BIT, 'WASD is the D-pad and U is light punch (X)');
  assert.equal(state.rightTrigger, 255, 'L is heavy kick (RT)');
  assert.equal(state.thumbLy, 0);
});

test('Mouse buttons pull triggers and mouse motion steers a stick that settles back to center', () => {
  const pad = new KeyboardGamepadTranslator(fps());
  assert.equal(pad.mouseButton(0, true), true);
  assert.equal(pad.snapshot(0).rightTrigger, 255);
  pad.mouseButton(0, false);

  let now = 0;
  let state = pad.snapshot(now);
  for (let i = 0; i < 10; i += 1) {
    pad.mouseDelta(40, 0);
    now += 16;
    state = pad.snapshot(now);
  }
  assert.ok(state.thumbRx > 20000, 'steady motion pushes the right stick');
  assert.equal(state.thumbLx, 0, 'left stick is untouched');

  for (let i = 0; i < 40; i += 1) {
    now += 16;
    state = pad.snapshot(now);
  }
  assert.equal(isNeutralKeyboardGamepadState(state), true, 'stick returns to center once the mouse stops');

  pad.setLayout({ ...fps(), mouseStick: 'off' });
  assert.equal(pad.mouseDelta(40, 0), false, 'mouse motion is ignored when not mapped to a stick');
});

test('The release-focus shortcut is on by default and can be cleared', () => {
  const defaults = createDefaultInputBindings();
  assert.deepEqual(defaults.shortcuts.releaseRemoteControlFocus, {
    code: 'KeyQ',
    ctrlKey: true,
    shiftKey: true,
    altKey: false,
  });
  const cleared = sanitizeInputBindingsConfig({ shortcuts: { releaseRemoteControlFocus: null } });
  assert.equal(cleared.shortcuts.releaseRemoteControlFocus, null);
});

test('The adventure preset turns the camera with T/F/G/H and keeps the arrows on the D-pad', () => {
  const pad = new KeyboardGamepadTranslator(createKeyboardGamepadPresetLayout('adventure'));
  pad.key('KeyH', true);
  pad.key('ArrowUp', true);
  const state = pad.snapshot(0);
  assert.equal(state.thumbRx, 32767, 'H turns the camera right');
  assert.equal(state.buttons & DPAD_UP_BIT, DPAD_UP_BIT, 'the up arrow is D-pad up');
  assert.equal(state.thumbRy, 0);
});

test('Slow mouse aiming clears the game deadzone and the camera stops promptly', () => {
  const steady = (antiDeadzone: number, countsPerMs: number) => {
    const pad = new KeyboardGamepadTranslator({ ...fps(), mouseAntiDeadzone: antiDeadzone });
    let now = 0;
    let state = pad.snapshot(now);
    for (let i = 0; i < 20; i += 1) {
      pad.mouseDelta(countsPerMs * 16, 0);
      now += 16;
      state = pad.snapshot(now);
    }
    return { pad, now, deflection: state.thumbRx / 32767 };
  };
  // About 1 cm/s with an 800 DPI mouse: below a typical 20% game deadzone without the offset.
  assert.ok(steady(0, 0.3).deflection < 0.4);
  const slow = steady(0.2, 0.3);
  assert.ok(slow.deflection > 0.35, `slow aim reaches ${slow.deflection.toFixed(2)}`);
  assert.ok(steady(0.2, 0.6).deflection > slow.deflection, 'faster motion still turns faster');

  let { now } = slow;
  let state = slow.pad.snapshot(now);
  for (let i = 0; i < 8; i += 1) {
    now += 16;
    state = slow.pad.snapshot(now);
  }
  assert.equal(state.thumbRx, 0, 'the stick is centered within ~130 ms of the mouse stopping');
});

test('Stored profiles keep a clamped mouse anti-deadzone', () => {
  const stored = sanitizeInputBindingsConfig({
    keyboardGamepad: { profiles: [{ id: 'fps', preset: 'fps', mouseAntiDeadzone: 0.9 }] },
  }).keyboardGamepad;
  assert.equal(getActiveKeyboardGamepadProfile(stored).mouseAntiDeadzone, 0.4);
  assert.equal(createDefaultKeyboardGamepadConfig().profiles[0].mouseAntiDeadzone, 0.2);
});
