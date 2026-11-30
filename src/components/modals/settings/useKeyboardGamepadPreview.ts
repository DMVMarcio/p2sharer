import { useEffect, useRef, useState } from 'react';
import { KeyboardGamepadTranslator, type KeyboardGamepadState } from '../../../core/ui/keyboard_gamepad';
import type { KeyboardGamepadLayout } from '../../../core/ui/keyboard_gamepad_config';

function sameState(a: KeyboardGamepadState, b: KeyboardGamepadState): boolean {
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
 * Feeds real key presses (and mouse buttons over the test area) through the same translator the
 * remote control session uses, so the settings preview shows exactly what the host receives.
 *
 * Keys are read only while `testing` (the test area has focus). Mapped keys are then fully
 * captured, so Tab, Space, Enter or the arrows test the pad instead of moving focus, scrolling
 * or pressing buttons; Escape calls `onExit` rather than closing Settings.
 */
export function useKeyboardGamepadPreview(config: KeyboardGamepadLayout, testing: boolean, onExit: () => void) {
  const translatorRef = useRef(new KeyboardGamepadTranslator(config));
  const onExitRef = useRef(onExit);
  onExitRef.current = onExit;
  const [state, setState] = useState<KeyboardGamepadState | null>(null);

  useEffect(() => {
    translatorRef.current.setLayout(config);
  }, [config]);

  useEffect(() => {
    const translator = translatorRef.current;
    if (!testing) {
      translator.reset();
      setState(null);
      return;
    }
    const swallow = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation?.();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.code === 'Escape') {
        swallow(event);
        onExitRef.current();
        return;
      }
      if (translator.key(event.code, true)) swallow(event);
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (translator.key(event.code, false)) swallow(event);
    };
    const onBlur = () => translator.reset();
    window.addEventListener('keydown', onKeyDown, { capture: true });
    window.addEventListener('keyup', onKeyUp, { capture: true });
    window.addEventListener('blur', onBlur);

    let rafId = 0;
    let last: KeyboardGamepadState | null = null;
    const tick = () => {
      const next = translator.snapshot(performance.now());
      if (!last || !sameState(last, next)) {
        last = next;
        setState(next);
      }
      rafId = window.requestAnimationFrame(tick);
    };
    rafId = window.requestAnimationFrame(tick);
    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener('keydown', onKeyDown, { capture: true });
      window.removeEventListener('keyup', onKeyUp, { capture: true });
      window.removeEventListener('blur', onBlur);
      translator.reset();
    };
  }, [testing]);

  const handleMouseButton = (button: number, down: boolean) => {
    if (testing) translatorRef.current.mouseButton(button, down);
  };

  return { state, handleMouseButton };
}
