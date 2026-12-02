import { useEffect, type RefObject } from 'react';
import {
  hasMeaningfulGamepadInput,
  readGamepadSnapshotState,
  type GamepadSnapshotState,
} from '../../core/stream/remote_control.ts';
import { resolveGamepadProfile, type InputBindingsConfig } from '../../core/ui/input_bindings.ts';
import { isNeutralKeyboardGamepadState, type KeyboardGamepadTranslator } from '../../core/ui/keyboard_gamepad.ts';
import { KEYBOARD_GAMEPAD_PAD_INDEX } from '../../core/ui/keyboard_gamepad_config.ts';
import { roomService } from '../../services/room_service.ts';

/** Pads plugged on the host per watched stream; survives remounts so stale pads can be unplugged. */
const activeGamepadsBySlotPeer = new Map<string, Set<number>>();

function sameGamepadSnapshot(a: GamepadSnapshotState, b: GamepadSnapshotState): boolean {
  return (
    a.buttons === b.buttons &&
    a.leftTrigger === b.leftTrigger &&
    a.rightTrigger === b.rightTrigger &&
    a.thumbLx === b.thumbLx &&
    a.thumbLy === b.thumbLy &&
    a.thumbRx === b.thumbRx &&
    a.thumbRy === b.thumbRy
  );
}

/**
 * Forwards local gamepads and the keyboard virtual pad to the host while remote control is active.
 * Independent of host mouse/keyboard priority; a pad is plugged on its first real input, sent only
 * when its state changes, neutralized while the window or text fields have focus, and unplugged
 * when it disconnects or control ends.
 */
export function useRemoteGamepadForwarding({
  slotPeerId,
  active,
  gamepadEnabled,
  windowFocused,
  textInputFocused,
  overlayMenuOpen,
  keyboardPadActiveRef,
  keyboardPadTranslatorRef,
  inputBindingsRef,
}: {
  slotPeerId: string;
  active: boolean;
  gamepadEnabled: boolean;
  windowFocused: boolean;
  textInputFocused: boolean;
  overlayMenuOpen: boolean;
  keyboardPadActiveRef: RefObject<boolean>;
  keyboardPadTranslatorRef: RefObject<KeyboardGamepadTranslator>;
  inputBindingsRef: RefObject<InputBindingsConfig>;
}): void {
  useEffect(() => {
    if (!active || !gamepadEnabled) {
      const stale = activeGamepadsBySlotPeer.get(slotPeerId);
      if (stale && stale.size > 0) {
        for (const padIndex of stale) {
          roomService.remoteControl.sendRemoteControlInput(slotPeerId, { kind: 'gamepadDisconnect', padIndex });
        }
        activeGamepadsBySlotPeer.delete(slotPeerId);
      }
      return;
    }

    let activated = activeGamepadsBySlotPeer.get(slotPeerId);
    if (!activated) {
      activated = new Set<number>();
      activeGamepadsBySlotPeer.set(slotPeerId, activated);
    }

    const neutralState: GamepadSnapshotState = {
      buttons: 0,
      leftTrigger: 0,
      rightTrigger: 0,
      thumbLx: 0,
      thumbLy: 0,
      thumbRx: 0,
      thumbRy: 0,
    };

    const sendNeutralAll = () => {
      for (const padIndex of activated!) {
        roomService.remoteControl.sendRemoteControlInput(slotPeerId, {
          kind: 'gamepadState',
          padIndex,
          ...neutralState,
        });
      }
    };

    const handleGamepadDisconnected = (event: GamepadEvent) => {
      const idx = event.gamepad.index;
      if (activated!.delete(idx)) {
        roomService.remoteControl.sendRemoteControlInput(slotPeerId, { kind: 'gamepadDisconnect', padIndex: idx });
      }
    };
    window.addEventListener('gamepaddisconnected', handleGamepadDisconnected);

    if (!windowFocused || textInputFocused || overlayMenuOpen) {
      // Key-up events are lost while unfocused, so the virtual pad starts clean on return.
      keyboardPadTranslatorRef.current.reset();
      sendNeutralAll();
      return () => {
        window.removeEventListener('gamepaddisconnected', handleGamepadDisconnected);
      };
    }

    const lastSentByPad = new Map<number, GamepadSnapshotState>();
    const handleRemoteGamepadRemoved = (event: Event) => {
      const detail = (event as CustomEvent<{ slotPeerId?: string; padIndex?: number }>).detail;
      if (!detail || detail.slotPeerId !== slotPeerId || typeof detail.padIndex !== 'number') {
        return;
      }
      activated!.delete(detail.padIndex);
      lastSentByPad.delete(detail.padIndex);
    };
    window.addEventListener('p2sharer:remote-gamepad-removed', handleRemoteGamepadRemoved);
    let rafId: number | null = null;
    let disposed = false;

    const poll = () => {
      if (disposed) return;
      const pads =
        typeof navigator !== 'undefined' && typeof navigator.getGamepads === 'function' ? navigator.getGamepads() : [];
      const bindingsConfig = inputBindingsRef.current;
      const presentIndices = new Set<number>();
      for (let i = 0; i < pads.length; i += 1) {
        const pad = pads[i];
        if (!pad || !pad.connected) continue;
        presentIndices.add(pad.index);
        const profile = resolveGamepadProfile(bindingsConfig, pad);
        if (!activated!.has(pad.index)) {
          if (!hasMeaningfulGamepadInput(pad, profile)) continue;
          activated!.add(pad.index);
        }
        const snap = readGamepadSnapshotState(pad, profile);
        const prev = lastSentByPad.get(pad.index);
        if (!prev || !sameGamepadSnapshot(prev, snap)) {
          lastSentByPad.set(pad.index, snap);
          roomService.remoteControl.sendRemoteControlInput(slotPeerId, {
            kind: 'gamepadState',
            padIndex: pad.index,
            ...snap,
          });
        }
      }
      // The keyboard pad is a separate controller, so it plugs in beside any physical pad and
      // stays plugged while enabled; switching it off unplugs it through the loop below.
      if (keyboardPadActiveRef.current) {
        const snap = keyboardPadTranslatorRef.current.snapshot(performance.now());
        if (activated!.has(KEYBOARD_GAMEPAD_PAD_INDEX) || !isNeutralKeyboardGamepadState(snap)) {
          activated!.add(KEYBOARD_GAMEPAD_PAD_INDEX);
          presentIndices.add(KEYBOARD_GAMEPAD_PAD_INDEX);
          const prev = lastSentByPad.get(KEYBOARD_GAMEPAD_PAD_INDEX);
          if (!prev || !sameGamepadSnapshot(prev, snap)) {
            lastSentByPad.set(KEYBOARD_GAMEPAD_PAD_INDEX, snap);
            roomService.remoteControl.sendRemoteControlInput(slotPeerId, {
              kind: 'gamepadState',
              padIndex: KEYBOARD_GAMEPAD_PAD_INDEX,
              ...snap,
            });
          }
        }
      }
      for (const knownIdx of [...activated!]) {
        if (!presentIndices.has(knownIdx)) {
          activated!.delete(knownIdx);
          lastSentByPad.delete(knownIdx);
          roomService.remoteControl.sendRemoteControlInput(slotPeerId, {
            kind: 'gamepadDisconnect',
            padIndex: knownIdx,
          });
        }
      }
      rafId = window.requestAnimationFrame(poll);
    };

    rafId = window.requestAnimationFrame(poll);
    return () => {
      disposed = true;
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      window.removeEventListener('gamepaddisconnected', handleGamepadDisconnected);
      window.removeEventListener('p2sharer:remote-gamepad-removed', handleRemoteGamepadRemoved);
    };
  }, [active, gamepadEnabled, overlayMenuOpen, slotPeerId, textInputFocused, windowFocused]);
}
