import assert from 'node:assert/strict';
import test from 'node:test';
import { createDefaultInputBindings, sanitizeInputBindingsConfig } from '../../src/core/ui/input_bindings.ts';
import { isNeutralKeyboardGamepadState, KeyboardGamepadTranslator } from '../../src/core/ui/keyboard_gamepad.ts';
import {
  assignKeyboardGamepadBinding,
  createDefaultKeyboardGamepadConfig,
  getKeyboardGamepadBinding,
} from '../../src/core/ui/keyboard_gamepad_config.ts';

const A_BIT = 0x1000;
const LB_BIT = 0x0100;

test('Keyboard gamepad is off by default and survives storage round trips', () => {
  const defaults = createDefaultInputBindings();
  assert.equal(defaults.keyboardGamepad.enabled, false);
  assert.equal(defaults.keyboardGamepad.promptDisabled, false);

  const stored = sanitizeInputBindingsConfig(
    JSON.parse(
      JSON.stringify({
        ...defaults,
        keyboardGamepad: {
          ...defaults.keyboardGamepad,
          enabled: true,
          mouseSensitivity: 99,
          bindings: { a: { kind: 'key', code: 'KeyW' }, b: { kind: 'mouse', button: 9 } },
        },
      }),
    ),
  );
  assert.equal(stored.keyboardGamepad.enabled, true);
  assert.equal(stored.keyboardGamepad.mouseSensitivity, 3, 'sensitivity is clamped');
  assert.deepEqual(getKeyboardGamepadBinding(stored.keyboardGamepad, 'a'), { kind: 'key', code: 'KeyW' });
  // W now drives A, so the untouched default that also used W is dropped instead of firing twice.
  assert.equal(getKeyboardGamepadBinding(stored.keyboardGamepad, 'lyPos'), null);
  assert.deepEqual(getKeyboardGamepadBinding(stored.keyboardGamepad, 'b'), { kind: 'key', code: 'KeyK' });
});

test('Assigning a key moves it away from the control that used it before', () => {
  const config = assignKeyboardGamepadBinding(createDefaultKeyboardGamepadConfig(), 'a', {
    kind: 'key',
    code: 'KeyQ',
  });
  assert.deepEqual(getKeyboardGamepadBinding(config, 'a'), { kind: 'key', code: 'KeyQ' });
  assert.equal(getKeyboardGamepadBinding(config, 'lb'), null);
});

test('Keys become buttons and sticks with last-input priority and normalized diagonals', () => {
  const pad = new KeyboardGamepadTranslator(createDefaultKeyboardGamepadConfig());
  assert.equal(pad.key('KeyZ', true), false, 'unbound keys stay with the host keyboard');
  assert.equal(pad.key('KeyJ', true), true);
  assert.equal(pad.key('KeyQ', true), true);
  assert.equal(pad.snapshot(0).buttons, A_BIT | LB_BIT);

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

test('Mouse buttons pull triggers and mouse motion steers a stick that settles back to center', () => {
  const pad = new KeyboardGamepadTranslator(createDefaultKeyboardGamepadConfig());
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

  pad.setConfig({ ...createDefaultKeyboardGamepadConfig(), mouseStick: 'off' });
  assert.equal(pad.mouseDelta(40, 0), false, 'mouse motion is ignored when not mapped to a stick');
});
