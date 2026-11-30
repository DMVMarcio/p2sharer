import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import {
  answerKeyboardGamepadPrompt,
  hideKeyboardGamepadPrompt,
  showKeyboardGamepadPrompt,
  wasKeyboardGamepadPromptAnswered,
} from '../../core/stream/keyboard_gamepad_prompt.ts';
import { KeyboardGamepadTranslator } from '../../core/ui/keyboard_gamepad.ts';
import {
  loadInputBindings,
  subscribeInputBindings,
  updateKeyboardGamepadConfig,
} from '../../core/ui/input_bindings.ts';
import { getActiveKeyboardGamepadProfile, type KeyboardGamepadConfig } from '../../core/ui/keyboard_gamepad_config.ts';

export interface KeyboardGamepadHookState {
  /** The virtual pad is switched on and the host currently allows gamepad input. */
  active: boolean;
  /** Mouse movement drives a stick, so locking the mouse belongs to the virtual pad. */
  mouseStickActive: boolean;
  enabled: boolean;
  translatorRef: MutableRefObject<KeyboardGamepadTranslator>;
  activeRef: MutableRefObject<boolean>;
  mouseStickActiveRef: MutableRefObject<boolean>;
  toggle: () => void;
}

// WebView2 only exposes a physical pad after it is used, so give the person a moment to touch
// theirs before offering the keyboard; a pad that appears later withdraws the offer.
const PROMPT_DELAY_MS = 4500;

function hasConnectedPhysicalGamepad(): boolean {
  if (typeof navigator === 'undefined' || typeof navigator.getGamepads !== 'function') return false;
  return Array.from(navigator.getGamepads()).some((pad) => Boolean(pad?.connected));
}

export function useKeyboardGamepad(
  slotPeerId: string,
  remoteControlActive: boolean,
  gamepadEnabled: boolean,
  keyboardEnabled: boolean,
): KeyboardGamepadHookState {
  const [config, setConfig] = useState<KeyboardGamepadConfig>(() => loadInputBindings().keyboardGamepad);
  const profile = getActiveKeyboardGamepadProfile(config);
  const translatorRef = useRef(new KeyboardGamepadTranslator(profile));
  const active = remoteControlActive && gamepadEnabled && config.enabled;
  const mouseStickActive = active && profile.mouseStick !== 'off';
  const activeRef = useRef(active);
  activeRef.current = active;
  const mouseStickActiveRef = useRef(mouseStickActive);
  mouseStickActiveRef.current = mouseStickActive;

  const toggle = useCallback(() => {
    updateKeyboardGamepadConfig((prev) => ({ ...prev, enabled: !prev.enabled }));
    answerKeyboardGamepadPrompt(slotPeerId);
  }, [slotPeerId]);

  useEffect(() => {
    setConfig(loadInputBindings().keyboardGamepad);
    return subscribeInputBindings((next) => setConfig(next.keyboardGamepad));
  }, []);

  useEffect(() => {
    translatorRef.current.setLayout(profile);
  }, [profile]);

  useEffect(() => {
    if (!active) translatorRef.current.reset();
  }, [active]);

  // Offer the keyboard pad when the host only allows a gamepad and none is plugged in here.
  const shouldOffer =
    remoteControlActive && gamepadEnabled && !keyboardEnabled && !config.enabled && !config.promptDisabled;
  useEffect(() => {
    if (!shouldOffer || wasKeyboardGamepadPromptAnswered(slotPeerId)) return;
    const timer = window.setTimeout(() => {
      if (!hasConnectedPhysicalGamepad()) showKeyboardGamepadPrompt(slotPeerId);
    }, PROMPT_DELAY_MS);
    const handleConnected = () => hideKeyboardGamepadPrompt(slotPeerId);
    window.addEventListener('gamepadconnected', handleConnected);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('gamepadconnected', handleConnected);
      hideKeyboardGamepadPrompt(slotPeerId);
    };
  }, [shouldOffer, slotPeerId]);

  return {
    active,
    mouseStickActive,
    enabled: config.enabled,
    translatorRef,
    activeRef,
    mouseStickActiveRef,
    toggle,
  };
}
