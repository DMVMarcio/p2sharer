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
  /** Every listed key or mouse button drives the control; an empty list leaves it unassigned. */
  bindings: Partial<Record<KeyboardGamepadSlot, KeyboardGamepadSource[]>>;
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
/** Alternatives per control, e.g. J and Space for A; enough for habits without crowding the editor. */
export const KEYBOARD_GAMEPAD_MAX_SOURCES_PER_SLOT = 3;

const key = (code: string): KeyboardGamepadSource => ({ kind: 'key', code });
const mouse = (button: number): KeyboardGamepadSource => ({ kind: 'mouse', button });

// The right stick follows the mouse by default, so the arrow keys are free for the D-pad.
export const DEFAULT_KEYBOARD_GAMEPAD_BINDINGS: Record<KeyboardGamepadSlot, KeyboardGamepadSource[]> = {
  lyPos: [key('KeyW')],
  lyNeg: [key('KeyS')],
  lxNeg: [key('KeyA')],
  lxPos: [key('KeyD')],
  ryPos: [],
  ryNeg: [],
  rxNeg: [],
  rxPos: [],
  leftTrigger: [mouse(2)],
  rightTrigger: [mouse(0)],
  dpadUp: [key('ArrowUp')],
  dpadDown: [key('ArrowDown')],
  dpadLeft: [key('ArrowLeft')],
  dpadRight: [key('ArrowRight')],
  a: [key('KeyJ'), key('Space')],
  b: [key('KeyK')],
  x: [key('KeyU')],
  y: [key('KeyI')],
  lb: [key('KeyQ')],
  rb: [key('KeyE')],
  back: [key('Tab')],
  start: [key('Enter')],
  guide: [key('Backspace')],
  ls: [key('ShiftLeft')],
  rs: [key('ControlLeft')],
  slow: [key('AltLeft')],
};

export const KEYBOARD_GAMEPAD_SLOTS = Object.keys(DEFAULT_KEYBOARD_GAMEPAD_BINDINGS) as KeyboardGamepadSlot[];

function copyDefaultBindings(): Record<KeyboardGamepadSlot, KeyboardGamepadSource[]> {
  const bindings = {} as Record<KeyboardGamepadSlot, KeyboardGamepadSource[]>;
  for (const slot of KEYBOARD_GAMEPAD_SLOTS) bindings[slot] = [...DEFAULT_KEYBOARD_GAMEPAD_BINDINGS[slot]];
  return bindings;
}

export function createDefaultKeyboardGamepadConfig(): KeyboardGamepadConfig {
  return {
    enabled: false,
    promptDisabled: false,
    bindings: copyDefaultBindings(),
    mouseStick: 'right',
    mouseSensitivity: 1,
    slowFactor: 0.5,
  };
}

export function keyboardGamepadSourceId(source: KeyboardGamepadSource): string {
  return source.kind === 'key' ? source.code : `Mouse${source.button}`;
}

export function getKeyboardGamepadBindings(
  config: KeyboardGamepadConfig,
  slot: KeyboardGamepadSlot,
): KeyboardGamepadSource[] {
  return config.bindings[slot] ?? DEFAULT_KEYBOARD_GAMEPAD_BINDINGS[slot];
}

export function isSameKeyboardGamepadSourceList(
  a: ReadonlyArray<KeyboardGamepadSource>,
  b: ReadonlyArray<KeyboardGamepadSource>,
): boolean {
  return (
    a.length === b.length && a.every((source, i) => keyboardGamepadSourceId(source) === keyboardGamepadSourceId(b[i]))
  );
}

/**
 * Replaces one control's sources. A key or button drives exactly one control, so each new
 * source is taken away from whichever control used it before.
 */
export function setKeyboardGamepadBindings(
  config: KeyboardGamepadConfig,
  slot: KeyboardGamepadSlot,
  sources: ReadonlyArray<KeyboardGamepadSource>,
): KeyboardGamepadConfig {
  const next: KeyboardGamepadSource[] = [];
  const ids = new Set<string>();
  for (const source of sources) {
    const id = keyboardGamepadSourceId(source);
    if (ids.has(id) || next.length >= KEYBOARD_GAMEPAD_MAX_SOURCES_PER_SLOT) continue;
    ids.add(id);
    next.push(source);
  }
  const bindings: KeyboardGamepadConfig['bindings'] = {};
  for (const other of KEYBOARD_GAMEPAD_SLOTS) {
    bindings[other] =
      other === slot
        ? next
        : getKeyboardGamepadBindings(config, other).filter((source) => !ids.has(keyboardGamepadSourceId(source)));
  }
  return { ...config, bindings };
}

/** Adds an alternative source; at the limit, the newest replaces the last one. */
export function addKeyboardGamepadBinding(
  config: KeyboardGamepadConfig,
  slot: KeyboardGamepadSlot,
  source: KeyboardGamepadSource,
): KeyboardGamepadConfig {
  const id = keyboardGamepadSourceId(source);
  const kept = getKeyboardGamepadBindings(config, slot)
    .filter((existing) => keyboardGamepadSourceId(existing) !== id)
    .slice(0, KEYBOARD_GAMEPAD_MAX_SOURCES_PER_SLOT - 1);
  return setKeyboardGamepadBindings(config, slot, [...kept, source]);
}

export function removeKeyboardGamepadBinding(
  config: KeyboardGamepadConfig,
  slot: KeyboardGamepadSlot,
  source: KeyboardGamepadSource,
): KeyboardGamepadConfig {
  const id = keyboardGamepadSourceId(source);
  return setKeyboardGamepadBindings(
    config,
    slot,
    getKeyboardGamepadBindings(config, slot).filter((existing) => keyboardGamepadSourceId(existing) !== id),
  );
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}

function sanitizeSource(raw: unknown): KeyboardGamepadSource | null {
  if (!raw || typeof raw !== 'object') return null;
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
  return null;
}

/** Accepts a source list, or the earlier single source / null format. */
function sanitizeSourceList(raw: unknown): KeyboardGamepadSource[] | undefined {
  if (raw === null) return [];
  const items = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? [raw] : undefined;
  if (!items) return undefined;
  return items.map(sanitizeSource).filter((source): source is KeyboardGamepadSource => source !== null);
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
  if (!obj.bindings || typeof obj.bindings !== 'object') return base;
  const rawBindings = obj.bindings as Record<string, unknown>;
  // Stored choices win over defaults; applying them through setKeyboardGamepadBindings keeps
  // every key on a single control even if storage was edited by hand.
  let config = base;
  for (const slot of KEYBOARD_GAMEPAD_SLOTS) {
    if (!(slot in rawBindings)) continue;
    const sources = sanitizeSourceList(rawBindings[slot]);
    if (sources) config = setKeyboardGamepadBindings(config, slot, sources);
  }
  return config;
}
