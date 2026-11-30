import type { GamepadTargetControl } from './input_bindings.ts';

/** A physical keyboard key (`KeyboardEvent.code`) or mouse button (`MouseEvent.button`). */
export type KeyboardGamepadSource = { kind: 'key'; code: string } | { kind: 'mouse'; button: number };

/** Extra binding slot that scales key-driven stick deflection down for precise movement. */
export type KeyboardGamepadModifier = 'slow';

export type KeyboardGamepadSlot = GamepadTargetControl | KeyboardGamepadModifier;

export type KeyboardGamepadMouseStick = 'right' | 'left' | 'off';

export interface KeyboardGamepadConfig {
  enabled: boolean;
  /** Set by "don't ask again" on the automatic no-controller prompt. */
  promptDisabled: boolean;
  bindings: Partial<Record<KeyboardGamepadSlot, KeyboardGamepadSource | null>>;
  /** Which stick follows relative mouse movement while the mouse is locked. */
  mouseStick: KeyboardGamepadMouseStick;
  /** Multiplier applied to mouse speed before it becomes stick deflection. */
  mouseSensitivity: number;
  /** Stick deflection kept while the slow modifier is held (0.2-0.8). */
  slowFactor: number;
}

/** Reserved virtual pad index so the keyboard pad never collides with physical pads (0-3). */
export const KEYBOARD_GAMEPAD_PAD_INDEX = 200;

export const KEYBOARD_GAMEPAD_MOUSE_SENSITIVITY_RANGE = { min: 0.2, max: 3, step: 0.1 } as const;
export const KEYBOARD_GAMEPAD_SLOW_FACTOR_RANGE = { min: 0.2, max: 0.8, step: 0.05 } as const;

const key = (code: string): KeyboardGamepadSource => ({ kind: 'key', code });
const mouse = (button: number): KeyboardGamepadSource => ({ kind: 'mouse', button });

export const DEFAULT_KEYBOARD_GAMEPAD_BINDINGS: Record<KeyboardGamepadSlot, KeyboardGamepadSource | null> = {
  lyPos: key('KeyW'),
  lyNeg: key('KeyS'),
  lxNeg: key('KeyA'),
  lxPos: key('KeyD'),
  ryPos: key('ArrowUp'),
  ryNeg: key('ArrowDown'),
  rxNeg: key('ArrowLeft'),
  rxPos: key('ArrowRight'),
  leftTrigger: mouse(2),
  rightTrigger: mouse(0),
  dpadUp: key('KeyT'),
  dpadDown: key('KeyG'),
  dpadLeft: key('KeyF'),
  dpadRight: key('KeyH'),
  a: key('KeyJ'),
  b: key('KeyK'),
  x: key('KeyU'),
  y: key('KeyI'),
  lb: key('KeyQ'),
  rb: key('KeyE'),
  back: key('Tab'),
  start: key('Enter'),
  guide: key('Backspace'),
  ls: key('ShiftLeft'),
  rs: key('ControlLeft'),
  slow: key('AltLeft'),
};

export const KEYBOARD_GAMEPAD_SLOTS = Object.keys(DEFAULT_KEYBOARD_GAMEPAD_BINDINGS) as KeyboardGamepadSlot[];

export function createDefaultKeyboardGamepadConfig(): KeyboardGamepadConfig {
  return {
    enabled: false,
    promptDisabled: false,
    bindings: { ...DEFAULT_KEYBOARD_GAMEPAD_BINDINGS },
    mouseStick: 'right',
    mouseSensitivity: 1,
    slowFactor: 0.5,
  };
}

export function keyboardGamepadSourceId(source: KeyboardGamepadSource): string {
  return source.kind === 'key' ? source.code : `Mouse${source.button}`;
}

export function isSameKeyboardGamepadSource(
  a: KeyboardGamepadSource | null | undefined,
  b: KeyboardGamepadSource | null | undefined,
): boolean {
  if (!a || !b) return a === b || (!a && !b);
  return keyboardGamepadSourceId(a) === keyboardGamepadSourceId(b);
}

export function getKeyboardGamepadBinding(
  config: KeyboardGamepadConfig,
  slot: KeyboardGamepadSlot,
): KeyboardGamepadSource | null {
  const value = config.bindings[slot];
  return value === undefined ? DEFAULT_KEYBOARD_GAMEPAD_BINDINGS[slot] : value;
}

/** Assigns a source to one slot and clears any other slot that used the same key or button. */
export function assignKeyboardGamepadBinding(
  config: KeyboardGamepadConfig,
  slot: KeyboardGamepadSlot,
  source: KeyboardGamepadSource | null,
): KeyboardGamepadConfig {
  const bindings: KeyboardGamepadConfig['bindings'] = {};
  for (const other of KEYBOARD_GAMEPAD_SLOTS) {
    const current = getKeyboardGamepadBinding(config, other);
    bindings[other] = other !== slot && source && isSameKeyboardGamepadSource(current, source) ? null : current;
  }
  bindings[slot] = source;
  return { ...config, bindings };
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}

function sanitizeSource(raw: unknown): KeyboardGamepadSource | null | undefined {
  if (raw === null) return null;
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  if (obj.kind === 'key' && typeof obj.code === 'string' && obj.code.trim() && obj.code.length <= 48) {
    return { kind: 'key', code: obj.code.trim() };
  }
  if (
    obj.kind === 'mouse' &&
    typeof obj.button === 'number' &&
    Number.isInteger(obj.button) &&
    obj.button >= 0 &&
    obj.button <= 4
  ) {
    return { kind: 'mouse', button: obj.button };
  }
  return undefined;
}

export function sanitizeKeyboardGamepadConfig(raw: unknown): KeyboardGamepadConfig {
  const base = createDefaultKeyboardGamepadConfig();
  if (!raw || typeof raw !== 'object') return base;
  const obj = raw as Record<string, unknown>;
  base.enabled = obj.enabled === true;
  base.promptDisabled = obj.promptDisabled === true;
  if (obj.mouseStick === 'right' || obj.mouseStick === 'left' || obj.mouseStick === 'off') {
    base.mouseStick = obj.mouseStick;
  }
  base.mouseSensitivity = clampNumber(
    obj.mouseSensitivity,
    KEYBOARD_GAMEPAD_MOUSE_SENSITIVITY_RANGE.min,
    KEYBOARD_GAMEPAD_MOUSE_SENSITIVITY_RANGE.max,
    base.mouseSensitivity,
  );
  base.slowFactor = clampNumber(
    obj.slowFactor,
    KEYBOARD_GAMEPAD_SLOW_FACTOR_RANGE.min,
    KEYBOARD_GAMEPAD_SLOW_FACTOR_RANGE.max,
    base.slowFactor,
  );
  if (obj.bindings && typeof obj.bindings === 'object') {
    const rawBindings = obj.bindings as Record<string, unknown>;
    const seen = new Set<string>();
    for (const slot of KEYBOARD_GAMEPAD_SLOTS) {
      if (!(slot in rawBindings)) continue;
      const source = sanitizeSource(rawBindings[slot]);
      if (source === undefined) continue;
      // One physical input drives one control; a duplicate from older or edited storage is dropped.
      if (source && seen.has(keyboardGamepadSourceId(source))) {
        base.bindings[slot] = null;
        continue;
      }
      if (source) seen.add(keyboardGamepadSourceId(source));
      base.bindings[slot] = source;
    }
    for (const slot of KEYBOARD_GAMEPAD_SLOTS) {
      if (slot in rawBindings) continue;
      const fallback = DEFAULT_KEYBOARD_GAMEPAD_BINDINGS[slot];
      if (fallback && seen.has(keyboardGamepadSourceId(fallback))) base.bindings[slot] = null;
    }
  }
  return base;
}
