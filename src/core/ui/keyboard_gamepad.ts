import { GAMEPAD_DIGITAL_TARGETS, type GamepadTargetControl } from './input_bindings.ts';
import {
  getKeyboardGamepadBindings,
  keyboardGamepadSourceId,
  KEYBOARD_GAMEPAD_SLOTS,
  type KeyboardGamepadConfig,
  type KeyboardGamepadSlot,
} from './keyboard_gamepad_config.ts';

/** Wire-level gamepad state, matching the remote control `gamepadState` fields. */
export interface KeyboardGamepadState {
  buttons: number;
  leftTrigger: number;
  rightTrigger: number;
  thumbLx: number;
  thumbLy: number;
  thumbRx: number;
  thumbRy: number;
}

// Mouse speed (counts per ms, before sensitivity) that maps to full stick deflection.
const MOUSE_FULL_DEFLECTION_SPEED = 1.6;
// Smoothing time constant: short enough to feel direct, long enough to hide polling jitter
// and let the stick glide back to center once the mouse stops.
const MOUSE_STICK_SMOOTHING_MS = 45;
const MOUSE_STICK_REST_EPSILON = 0.01;
const DEFAULT_FRAME_MS = 16;
const MAX_FRAME_MS = 100;

function toAxisI16(value: number): number {
  const clamped = Math.max(-1, Math.min(1, value));
  return clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
}

function limitToUnitCircle(x: number, y: number): { x: number; y: number } {
  const magnitude = Math.hypot(x, y);
  return magnitude > 1 ? { x: x / magnitude, y: y / magnitude } : { x, y };
}

/**
 * Turns keyboard keys, mouse buttons and relative mouse movement into a virtual Xbox pad.
 * Keys are digital, so sticks get two refinements: opposite directions resolve to the most
 * recent press (last-input priority) and diagonals are normalized so they are not faster
 * than a single direction. Mouse movement becomes a velocity-driven, smoothed stick.
 */
export class KeyboardGamepadTranslator {
  private config: KeyboardGamepadConfig;
  private sourceSlots = new Map<string, KeyboardGamepadSlot>();
  private pressed = new Map<string, number>();
  private pressSeq = 0;
  private pendingMouse = { x: 0, y: 0 };
  private mouseStick = { x: 0, y: 0 };
  private lastSnapshotAt: number | null = null;

  constructor(config: KeyboardGamepadConfig) {
    this.config = config;
    this.indexSources();
  }

  setConfig(config: KeyboardGamepadConfig): void {
    this.config = config;
    this.indexSources();
    for (const id of [...this.pressed.keys()]) {
      if (!this.sourceSlots.has(id)) this.pressed.delete(id);
    }
    if (config.mouseStick === 'off') this.clearMouse();
  }

  get usesMouseStick(): boolean {
    return this.config.mouseStick !== 'off';
  }

  handlesKey(code: string): boolean {
    return Boolean(code) && this.sourceSlots.has(code);
  }

  handlesMouseButton(button: number): boolean {
    return this.sourceSlots.has(keyboardGamepadSourceId({ kind: 'mouse', button }));
  }

  hasPressedInput(): boolean {
    return this.pressed.size > 0;
  }

  isKeyPressed(code: string): boolean {
    return this.pressed.has(code);
  }

  isMouseButtonPressed(button: number): boolean {
    return this.pressed.has(keyboardGamepadSourceId({ kind: 'mouse', button }));
  }

  /** Returns true when the key belongs to the virtual pad and must not reach the host keyboard. */
  key(code: string, down: boolean): boolean {
    if (!this.handlesKey(code)) return false;
    this.setPressed(code, down);
    return true;
  }

  mouseButton(button: number, down: boolean): boolean {
    if (!this.handlesMouseButton(button)) return false;
    this.setPressed(keyboardGamepadSourceId({ kind: 'mouse', button }), down);
    return true;
  }

  mouseDelta(dx: number, dy: number): boolean {
    if (!this.usesMouseStick) return false;
    if (Number.isFinite(dx)) this.pendingMouse.x += dx;
    if (Number.isFinite(dy)) this.pendingMouse.y += dy;
    return true;
  }

  reset(): void {
    this.pressed.clear();
    this.clearMouse();
  }

  snapshot(nowMs: number): KeyboardGamepadState {
    const dt =
      this.lastSnapshotAt === null
        ? DEFAULT_FRAME_MS
        : Math.max(1, Math.min(MAX_FRAME_MS, nowMs - this.lastSnapshotAt));
    this.lastSnapshotAt = nowMs;
    this.advanceMouseStick(dt);

    let buttons = 0;
    for (const entry of GAMEPAD_DIGITAL_TARGETS) {
      if (this.isSlotPressed(entry.control)) buttons |= entry.bit;
    }

    const scale = this.isSlotPressed('slow') ? this.config.slowFactor : 1;
    let left = this.keyStick('lxNeg', 'lxPos', 'lyNeg', 'lyPos', scale);
    let right = this.keyStick('rxNeg', 'rxPos', 'ryNeg', 'ryPos', scale);
    if (this.config.mouseStick === 'left') {
      left = limitToUnitCircle(left.x + this.mouseStick.x, left.y + this.mouseStick.y);
    } else if (this.config.mouseStick === 'right') {
      right = limitToUnitCircle(right.x + this.mouseStick.x, right.y + this.mouseStick.y);
    }

    return {
      buttons,
      leftTrigger: this.isSlotPressed('leftTrigger') ? 255 : 0,
      rightTrigger: this.isSlotPressed('rightTrigger') ? 255 : 0,
      thumbLx: toAxisI16(left.x),
      thumbLy: toAxisI16(left.y),
      thumbRx: toAxisI16(right.x),
      thumbRy: toAxisI16(right.y),
    };
  }

  private indexSources(): void {
    this.sourceSlots.clear();
    for (const slot of KEYBOARD_GAMEPAD_SLOTS) {
      for (const source of getKeyboardGamepadBindings(this.config, slot)) {
        this.sourceSlots.set(keyboardGamepadSourceId(source), slot);
      }
    }
  }

  private setPressed(id: string, down: boolean): void {
    if (down) {
      if (!this.pressed.has(id)) this.pressed.set(id, ++this.pressSeq);
    } else {
      this.pressed.delete(id);
    }
  }

  /** Most recent press among the control's sources, or 0 when none is held. */
  private slotPressSeq(slot: KeyboardGamepadSlot): number {
    let latest = 0;
    for (const source of getKeyboardGamepadBindings(this.config, slot)) {
      latest = Math.max(latest, this.pressed.get(keyboardGamepadSourceId(source)) ?? 0);
    }
    return latest;
  }

  private isSlotPressed(slot: KeyboardGamepadSlot): boolean {
    return this.slotPressSeq(slot) > 0;
  }

  /** Last-input priority for opposite directions on one axis. */
  private resolveAxis(negative: GamepadTargetControl, positive: GamepadTargetControl): number {
    const neg = this.slotPressSeq(negative);
    const pos = this.slotPressSeq(positive);
    if (!neg && !pos) return 0;
    return pos > neg ? 1 : -1;
  }

  private keyStick(
    xNeg: GamepadTargetControl,
    xPos: GamepadTargetControl,
    yNeg: GamepadTargetControl,
    yPos: GamepadTargetControl,
    scale: number,
  ): { x: number; y: number } {
    const x = this.resolveAxis(xNeg, xPos);
    const y = this.resolveAxis(yNeg, yPos);
    const length = Math.hypot(x, y) || 1;
    return { x: (x / length) * scale, y: (y / length) * scale };
  }

  private advanceMouseStick(dt: number): void {
    const gain = this.config.mouseSensitivity / MOUSE_FULL_DEFLECTION_SPEED;
    // Screen Y grows downward while stick Y grows upward.
    const target = limitToUnitCircle((this.pendingMouse.x / dt) * gain, (-this.pendingMouse.y / dt) * gain);
    this.pendingMouse = { x: 0, y: 0 };
    const alpha = 1 - Math.exp(-dt / MOUSE_STICK_SMOOTHING_MS);
    this.mouseStick.x += (target.x - this.mouseStick.x) * alpha;
    this.mouseStick.y += (target.y - this.mouseStick.y) * alpha;
    if (Math.hypot(this.mouseStick.x, this.mouseStick.y) < MOUSE_STICK_REST_EPSILON) {
      this.mouseStick = { x: 0, y: 0 };
    }
  }

  private clearMouse(): void {
    this.pendingMouse = { x: 0, y: 0 };
    this.mouseStick = { x: 0, y: 0 };
  }
}

export function isNeutralKeyboardGamepadState(state: KeyboardGamepadState): boolean {
  return (
    state.buttons === 0 &&
    state.leftTrigger === 0 &&
    state.rightTrigger === 0 &&
    state.thumbLx === 0 &&
    state.thumbLy === 0 &&
    state.thumbRx === 0 &&
    state.thumbRy === 0
  );
}
