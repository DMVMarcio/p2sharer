import type { GamepadTargetControl } from './input_bindings.ts';

/** A physical keyboard key (`KeyboardEvent.code`) or mouse button (`MouseEvent.button`). */
export type KeyboardGamepadSource = { kind: 'key'; code: string } | { kind: 'mouse'; button: number };

/** Extra binding slot that scales key-driven stick deflection down for precise movement. */
export type KeyboardGamepadModifier = 'slow';

export type KeyboardGamepadSlot = GamepadTargetControl | KeyboardGamepadModifier;

export type KeyboardGamepadMouseStick = 'right' | 'left' | 'off';

/** Everything the translator needs to turn keys and mouse input into a pad. */
export interface KeyboardGamepadLayout {
  /** Every listed key or mouse button drives the control; an empty list leaves it unassigned. */
  bindings: Partial<Record<KeyboardGamepadSlot, KeyboardGamepadSource[]>>;
  /** Which stick follows relative mouse movement while the mouse is locked. */
  mouseStick: KeyboardGamepadMouseStick;
  /** Multiplier applied to mouse speed before it becomes stick deflection. */
  mouseSensitivity: number;
  /**
   * Smallest stick deflection any mouse motion produces (0-0.4), so slow aiming clears the
   * game's own inner deadzone instead of being swallowed by it.
   */
  mouseAntiDeadzone: number;
  /** Stick deflection kept while the slow modifier is held (0.2-0.8). */
  slowFactor: number;
}

export type KeyboardGamepadPresetId = 'fps' | 'racing' | 'fighting' | 'adventure';

/**
 * A named layout. Built-in profiles use their preset id as profile id and can be edited and
 * reset, but not renamed or deleted. Custom profiles start as a copy of another profile.
 */
export interface KeyboardGamepadProfile extends KeyboardGamepadLayout {
  id: string;
  /** Layout restored by "reset profile". */
  preset: KeyboardGamepadPresetId;
  /** Custom profile name; empty for built-in profiles, which show a localized preset name. */
  name: string;
}

export interface KeyboardGamepadConfig {
  enabled: boolean;
  /** Set by "don't ask again" on the automatic no-controller prompt. */
  promptDisabled: boolean;
  activeProfileId: string;
  /** Built-in profiles first, in preset order, then custom profiles in creation order. */
  profiles: KeyboardGamepadProfile[];
}

/** Reserved virtual pad index so the keyboard pad never collides with physical pads (0-3). */
export const KEYBOARD_GAMEPAD_PAD_INDEX = 200;

export const KEYBOARD_GAMEPAD_MOUSE_SENSITIVITY_RANGE = { min: 0.2, max: 3, step: 0.1 } as const;
export const KEYBOARD_GAMEPAD_MOUSE_ANTI_DEADZONE_RANGE = { min: 0, max: 0.4, step: 0.01 } as const;
export const KEYBOARD_GAMEPAD_SLOW_FACTOR_RANGE = { min: 0.2, max: 0.8, step: 0.05 } as const;
/** Alternatives per control, e.g. K and Space for A; enough for habits without crowding the editor. */
export const KEYBOARD_GAMEPAD_MAX_SOURCES_PER_SLOT = 3;
export const KEYBOARD_GAMEPAD_MAX_CUSTOM_PROFILES = 12;
export const KEYBOARD_GAMEPAD_PROFILE_NAME_MAX_LENGTH = 32;

export const KEYBOARD_GAMEPAD_PRESET_IDS: ReadonlyArray<KeyboardGamepadPresetId> = [
  'fps',
  'racing',
  'fighting',
  'adventure',
];
export const DEFAULT_KEYBOARD_GAMEPAD_PROFILE_ID: KeyboardGamepadPresetId = 'fps';

const key = (...codes: string[]): KeyboardGamepadSource[] => codes.map((code) => ({ kind: 'key', code }));
const mouse = (button: number): KeyboardGamepadSource => ({ kind: 'mouse', button });

type PresetBindings = Record<KeyboardGamepadSlot, KeyboardGamepadSource[]>;

// Face buttons shared by the non-fighting presets: Space jumps, the J/K/L/I diamond mirrors
// the pad's X/A/B/Y diamond under the right hand.
const faceButtons = () => ({
  a: key('Space', 'KeyK'),
  b: key('KeyL'),
  x: key('KeyJ'),
  y: key('KeyI'),
});

const menuButtons = () => ({
  back: key('Tab'),
  start: key('Enter'),
  guide: key('Backspace'),
});

const noRightStickKeys = (): Record<'ryPos' | 'ryNeg' | 'rxNeg' | 'rxPos', KeyboardGamepadSource[]> => ({
  ryPos: [],
  ryNeg: [],
  rxNeg: [],
  rxPos: [],
});

// T/F/G/H sit next to WASD and form a second arrow cluster for presets that use the arrows.
const tfghDpad = () => ({
  dpadUp: key('KeyT'),
  dpadDown: key('KeyG'),
  dpadLeft: key('KeyF'),
  dpadRight: key('KeyH'),
});

const PRESET_LAYOUTS: Record<KeyboardGamepadPresetId, () => KeyboardGamepadLayout> = {
  // Shooter: WASD moves, the mouse aims with the right stick, right click aims (LT), left
  // click fires (RT), and the arrow keys are free for the D-pad.
  fps: () => ({
    bindings: {
      lyPos: key('KeyW'),
      lyNeg: key('KeyS'),
      lxNeg: key('KeyA'),
      lxPos: key('KeyD'),
      ...noRightStickKeys(),
      leftTrigger: [mouse(2)],
      rightTrigger: [mouse(0)],
      dpadUp: key('ArrowUp'),
      dpadDown: key('ArrowDown'),
      dpadLeft: key('ArrowLeft'),
      dpadRight: key('ArrowRight'),
      ...faceButtons(),
      lb: key('KeyQ'),
      rb: key('KeyE'),
      ...menuButtons(),
      ls: key('ShiftLeft'),
      rs: key('ControlLeft'),
      slow: key('AltLeft'),
    } satisfies PresetBindings,
    mouseStick: 'right',
    mouseSensitivity: 1,
    mouseAntiDeadzone: 0.2,
    slowFactor: 0.5,
  }),
  // Racing: A/D steer, W accelerates (RT) and S brakes (LT), arrows as an alternative; the
  // slow modifier gives gentle steering and C looks back (RS).
  racing: () => ({
    bindings: {
      lyPos: [],
      lyNeg: [],
      lxNeg: key('KeyA', 'ArrowLeft'),
      lxPos: key('KeyD', 'ArrowRight'),
      ...noRightStickKeys(),
      leftTrigger: key('KeyS', 'ArrowDown'),
      rightTrigger: key('KeyW', 'ArrowUp'),
      ...tfghDpad(),
      ...faceButtons(),
      lb: key('KeyQ'),
      rb: key('KeyE'),
      ...menuButtons(),
      ls: key('ShiftLeft'),
      rs: key('KeyC'),
      slow: key('AltLeft'),
    } satisfies PresetBindings,
    mouseStick: 'off',
    mouseSensitivity: 1,
    mouseAntiDeadzone: 0.2,
    slowFactor: 0.4,
  }),
  // Fighting: WASD on the digital D-pad for clean motion inputs, punches on U/I/O and kicks on
  // J/K/L following the classic six-button pad layout (X/Y/RB punches, A/B/RT kicks), with
  // P and ; as the three-punch (LB) and three-kick (LT) shortcuts.
  fighting: () => ({
    bindings: {
      lyPos: key('ArrowUp'),
      lyNeg: key('ArrowDown'),
      lxNeg: key('ArrowLeft'),
      lxPos: key('ArrowRight'),
      ...noRightStickKeys(),
      leftTrigger: key('Semicolon'),
      rightTrigger: key('KeyL'),
      dpadUp: key('KeyW'),
      dpadDown: key('KeyS'),
      dpadLeft: key('KeyA'),
      dpadRight: key('KeyD'),
      a: key('KeyJ'),
      b: key('KeyK'),
      x: key('KeyU'),
      y: key('KeyI'),
      lb: key('KeyP'),
      rb: key('KeyO'),
      ...menuButtons(),
      ls: [],
      rs: [],
      slow: [],
    } satisfies PresetBindings,
    mouseStick: 'off',
    mouseSensitivity: 1,
    mouseAntiDeadzone: 0.2,
    slowFactor: 0.5,
  }),
  // Adventure and platformers, keyboard only: WASD moves, T/F/G/H turn the camera, the arrows
  // drive the D-pad, U/O are the triggers and the mouse stays free.
  adventure: () => ({
    bindings: {
      lyPos: key('KeyW'),
      lyNeg: key('KeyS'),
      lxNeg: key('KeyA'),
      lxPos: key('KeyD'),
      ryPos: key('KeyT'),
      ryNeg: key('KeyG'),
      rxNeg: key('KeyF'),
      rxPos: key('KeyH'),
      leftTrigger: key('KeyU'),
      rightTrigger: key('KeyO'),
      dpadUp: key('ArrowUp'),
      dpadDown: key('ArrowDown'),
      dpadLeft: key('ArrowLeft'),
      dpadRight: key('ArrowRight'),
      ...faceButtons(),
      lb: key('KeyQ'),
      rb: key('KeyE'),
      ...menuButtons(),
      ls: key('ShiftLeft'),
      rs: key('KeyC'),
      slow: key('AltLeft'),
    } satisfies PresetBindings,
    mouseStick: 'off',
    mouseSensitivity: 1,
    mouseAntiDeadzone: 0.2,
    slowFactor: 0.5,
  }),
};

export const KEYBOARD_GAMEPAD_SLOTS = Object.keys(PRESET_LAYOUTS.fps().bindings) as KeyboardGamepadSlot[];

export function isKeyboardGamepadPresetId(value: unknown): value is KeyboardGamepadPresetId {
  return typeof value === 'string' && (KEYBOARD_GAMEPAD_PRESET_IDS as ReadonlyArray<string>).includes(value);
}

export function createKeyboardGamepadPresetLayout(preset: KeyboardGamepadPresetId): KeyboardGamepadLayout {
  return PRESET_LAYOUTS[preset]();
}

export function getKeyboardGamepadPresetBindings(
  preset: KeyboardGamepadPresetId,
  slot: KeyboardGamepadSlot,
): KeyboardGamepadSource[] {
  return PRESET_LAYOUTS[preset]().bindings[slot] ?? [];
}

function createBuiltInProfile(preset: KeyboardGamepadPresetId): KeyboardGamepadProfile {
  return { id: preset, preset, name: '', ...createKeyboardGamepadPresetLayout(preset) };
}

export function createDefaultKeyboardGamepadConfig(): KeyboardGamepadConfig {
  return {
    enabled: false,
    promptDisabled: false,
    activeProfileId: DEFAULT_KEYBOARD_GAMEPAD_PROFILE_ID,
    profiles: KEYBOARD_GAMEPAD_PRESET_IDS.map(createBuiltInProfile),
  };
}

export function isBuiltInKeyboardGamepadProfile(profile: KeyboardGamepadProfile): boolean {
  return profile.id === profile.preset;
}

export function getActiveKeyboardGamepadProfile(config: KeyboardGamepadConfig): KeyboardGamepadProfile {
  return (
    config.profiles.find((profile) => profile.id === config.activeProfileId) ??
    config.profiles.find((profile) => profile.id === DEFAULT_KEYBOARD_GAMEPAD_PROFILE_ID) ??
    createBuiltInProfile(DEFAULT_KEYBOARD_GAMEPAD_PROFILE_ID)
  );
}

export function selectKeyboardGamepadProfile(config: KeyboardGamepadConfig, id: string): KeyboardGamepadConfig {
  return config.profiles.some((profile) => profile.id === id) ? { ...config, activeProfileId: id } : config;
}

export function updateActiveKeyboardGamepadProfile(
  config: KeyboardGamepadConfig,
  update: (profile: KeyboardGamepadProfile) => KeyboardGamepadProfile,
): KeyboardGamepadConfig {
  const active = getActiveKeyboardGamepadProfile(config);
  return {
    ...config,
    activeProfileId: active.id,
    profiles: config.profiles.map((profile) =>
      profile.id === active.id ? { ...update(profile), id: profile.id, preset: profile.preset } : profile,
    ),
  };
}

export function normalizeKeyboardGamepadProfileName(name: string): string {
  return name.replace(/\s+/g, ' ').trim().slice(0, KEYBOARD_GAMEPAD_PROFILE_NAME_MAX_LENGTH);
}

export function canCreateKeyboardGamepadProfile(config: KeyboardGamepadConfig): boolean {
  return (
    config.profiles.filter((profile) => !isBuiltInKeyboardGamepadProfile(profile)).length <
    KEYBOARD_GAMEPAD_MAX_CUSTOM_PROFILES
  );
}

/** Copies the active profile under a new name and makes the copy active. */
export function createKeyboardGamepadProfile(config: KeyboardGamepadConfig, name: string): KeyboardGamepadConfig {
  const cleanName = normalizeKeyboardGamepadProfileName(name);
  if (!cleanName || !canCreateKeyboardGamepadProfile(config)) return config;
  const source = getActiveKeyboardGamepadProfile(config);
  const ids = new Set(config.profiles.map((profile) => profile.id));
  let id = '';
  do {
    id = `custom-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  } while (ids.has(id));
  const copy: KeyboardGamepadProfile = {
    ...source,
    bindings: cloneBindings(source.bindings),
    id,
    name: cleanName,
  };
  return { ...config, activeProfileId: id, profiles: [...config.profiles, copy] };
}

export function renameKeyboardGamepadProfile(
  config: KeyboardGamepadConfig,
  id: string,
  name: string,
): KeyboardGamepadConfig {
  const cleanName = normalizeKeyboardGamepadProfileName(name);
  if (!cleanName) return config;
  return {
    ...config,
    profiles: config.profiles.map((profile) =>
      profile.id === id && !isBuiltInKeyboardGamepadProfile(profile) ? { ...profile, name: cleanName } : profile,
    ),
  };
}

/** Removes a custom profile; when it was active, the preset it came from takes over. */
export function deleteKeyboardGamepadProfile(config: KeyboardGamepadConfig, id: string): KeyboardGamepadConfig {
  const target = config.profiles.find((profile) => profile.id === id);
  if (!target || isBuiltInKeyboardGamepadProfile(target)) return config;
  return {
    ...config,
    activeProfileId: config.activeProfileId === id ? target.preset : config.activeProfileId,
    profiles: config.profiles.filter((profile) => profile.id !== id),
  };
}

/** Restores the layout of the preset the profile is based on, keeping its identity and name. */
export function resetKeyboardGamepadProfile(profile: KeyboardGamepadProfile): KeyboardGamepadProfile {
  return { ...profile, ...createKeyboardGamepadPresetLayout(profile.preset) };
}

export function keyboardGamepadSourceId(source: KeyboardGamepadSource): string {
  return source.kind === 'key' ? source.code : `Mouse${source.button}`;
}

export function getKeyboardGamepadBindings(
  layout: KeyboardGamepadLayout,
  slot: KeyboardGamepadSlot,
): KeyboardGamepadSource[] {
  return layout.bindings[slot] ?? [];
}

export function isSameKeyboardGamepadSourceList(
  a: ReadonlyArray<KeyboardGamepadSource>,
  b: ReadonlyArray<KeyboardGamepadSource>,
): boolean {
  return (
    a.length === b.length && a.every((source, i) => keyboardGamepadSourceId(source) === keyboardGamepadSourceId(b[i]))
  );
}

function cloneBindings(bindings: KeyboardGamepadLayout['bindings']): KeyboardGamepadLayout['bindings'] {
  const copy: KeyboardGamepadLayout['bindings'] = {};
  for (const slot of KEYBOARD_GAMEPAD_SLOTS) copy[slot] = [...(bindings[slot] ?? [])];
  return copy;
}

/**
 * Replaces one control's sources. A key or button drives exactly one control, so each new
 * source is taken away from whichever control used it before.
 */
export function setKeyboardGamepadBindings<T extends KeyboardGamepadLayout>(
  layout: T,
  slot: KeyboardGamepadSlot,
  sources: ReadonlyArray<KeyboardGamepadSource>,
): T {
  const next: KeyboardGamepadSource[] = [];
  const ids = new Set<string>();
  for (const source of sources) {
    const id = keyboardGamepadSourceId(source);
    if (ids.has(id) || next.length >= KEYBOARD_GAMEPAD_MAX_SOURCES_PER_SLOT) continue;
    ids.add(id);
    next.push(source);
  }
  const bindings: KeyboardGamepadLayout['bindings'] = {};
  for (const other of KEYBOARD_GAMEPAD_SLOTS) {
    bindings[other] =
      other === slot
        ? next
        : getKeyboardGamepadBindings(layout, other).filter((source) => !ids.has(keyboardGamepadSourceId(source)));
  }
  return { ...layout, bindings };
}

/** Adds an alternative source; at the limit, the newest replaces the last one. */
export function addKeyboardGamepadBinding<T extends KeyboardGamepadLayout>(
  layout: T,
  slot: KeyboardGamepadSlot,
  source: KeyboardGamepadSource,
): T {
  const id = keyboardGamepadSourceId(source);
  const kept = getKeyboardGamepadBindings(layout, slot)
    .filter((existing) => keyboardGamepadSourceId(existing) !== id)
    .slice(0, KEYBOARD_GAMEPAD_MAX_SOURCES_PER_SLOT - 1);
  return setKeyboardGamepadBindings(layout, slot, [...kept, source]);
}

export function removeKeyboardGamepadBinding<T extends KeyboardGamepadLayout>(
  layout: T,
  slot: KeyboardGamepadSlot,
  source: KeyboardGamepadSource,
): T {
  const id = keyboardGamepadSourceId(source);
  return setKeyboardGamepadBindings(
    layout,
    slot,
    getKeyboardGamepadBindings(layout, slot).filter((existing) => keyboardGamepadSourceId(existing) !== id),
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

function sanitizeSourceList(raw: unknown): KeyboardGamepadSource[] | undefined {
  if (raw === null) return [];
  if (!Array.isArray(raw)) return undefined;
  return raw.map(sanitizeSource).filter((source): source is KeyboardGamepadSource => source !== null);
}

function sanitizeProfile(raw: unknown): KeyboardGamepadProfile | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (!isKeyboardGamepadPresetId(obj.preset)) return null;
  const preset = obj.preset;
  const id = typeof obj.id === 'string' ? obj.id : '';
  const builtIn = id === preset;
  if (!builtIn && !/^custom-[a-z0-9-]{1,40}$/.test(id)) return null;
  const name = builtIn ? '' : normalizeKeyboardGamepadProfileName(typeof obj.name === 'string' ? obj.name : '');
  if (!builtIn && !name) return null;

  const base = createKeyboardGamepadPresetLayout(preset);
  let profile: KeyboardGamepadProfile = { id, preset, name, ...base };
  if (obj.mouseStick === 'right' || obj.mouseStick === 'left' || obj.mouseStick === 'off') {
    profile.mouseStick = obj.mouseStick;
  }
  profile.mouseSensitivity = clampNumber(
    obj.mouseSensitivity,
    KEYBOARD_GAMEPAD_MOUSE_SENSITIVITY_RANGE.min,
    KEYBOARD_GAMEPAD_MOUSE_SENSITIVITY_RANGE.max,
    base.mouseSensitivity,
  );
  profile.mouseAntiDeadzone = clampNumber(
    obj.mouseAntiDeadzone,
    KEYBOARD_GAMEPAD_MOUSE_ANTI_DEADZONE_RANGE.min,
    KEYBOARD_GAMEPAD_MOUSE_ANTI_DEADZONE_RANGE.max,
    base.mouseAntiDeadzone,
  );
  profile.slowFactor = clampNumber(
    obj.slowFactor,
    KEYBOARD_GAMEPAD_SLOW_FACTOR_RANGE.min,
    KEYBOARD_GAMEPAD_SLOW_FACTOR_RANGE.max,
    base.slowFactor,
  );
  if (obj.bindings && typeof obj.bindings === 'object') {
    const rawBindings = obj.bindings as Record<string, unknown>;
    // Stored choices win over the preset; applying them through setKeyboardGamepadBindings
    // keeps every key on a single control even if storage was edited by hand.
    for (const slot of KEYBOARD_GAMEPAD_SLOTS) {
      if (!(slot in rawBindings)) continue;
      const sources = sanitizeSourceList(rawBindings[slot]);
      if (sources) profile = setKeyboardGamepadBindings(profile, slot, sources);
    }
  }
  return profile;
}

export function sanitizeKeyboardGamepadConfig(raw: unknown): KeyboardGamepadConfig {
  const config = createDefaultKeyboardGamepadConfig();
  if (!raw || typeof raw !== 'object') return config;
  const obj = raw as Record<string, unknown>;
  config.enabled = obj.enabled === true;
  config.promptDisabled = obj.promptDisabled === true;
  if (!Array.isArray(obj.profiles)) return config;

  const stored = new Map<string, KeyboardGamepadProfile>();
  const custom: KeyboardGamepadProfile[] = [];
  for (const item of obj.profiles) {
    const profile = sanitizeProfile(item);
    if (!profile || stored.has(profile.id)) continue;
    stored.set(profile.id, profile);
    if (!isBuiltInKeyboardGamepadProfile(profile) && custom.length < KEYBOARD_GAMEPAD_MAX_CUSTOM_PROFILES) {
      custom.push(profile);
    }
  }
  // Built-in profiles always exist, so a preset added in a later version shows up too.
  config.profiles = [...KEYBOARD_GAMEPAD_PRESET_IDS.map((id) => stored.get(id) ?? createBuiltInProfile(id)), ...custom];
  if (typeof obj.activeProfileId === 'string') {
    config.activeProfileId = getActiveKeyboardGamepadProfile({ ...config, activeProfileId: obj.activeProfileId }).id;
  }
  return config;
}
