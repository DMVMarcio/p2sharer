import { useEffect, useRef, useState } from 'react';
import { KeyboardGamepadTranslator, type KeyboardGamepadState } from '../../../core/ui/keyboard_gamepad';
import type { KeyboardGamepadConfig } from '../../../core/ui/keyboard_gamepad_config';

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

function isTextEntryTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest('input[type="text"], textarea, [contenteditable="true"]'));
}

/**
 * Feeds real key presses (and mouse buttons over the preview) through the same translator the
 * remote control session uses, so the settings preview shows exactly what the host receives.
 */
export function useKeyboardGamepadPreview(config: KeyboardGamepadConfig, paused: boolean) {
  const translatorRef = useRef(new KeyboardGamepadTranslator(config));
  const [state, setState] = useState<KeyboardGamepadState | null>(null);

  useEffect(() => {
    translatorRef.current.setConfig(config);
  }, [config]);

  useEffect(() => {
    const translator = translatorRef.current;
    if (paused) {
      translator.reset();
      return;
    }
    const onKey = (event: KeyboardEvent, down: boolean) => {
      if (down && isTextEntryTarget(event.target)) return;
      translator.key(event.code, down);
    };
    const onKeyDown = (event: KeyboardEvent) => onKey(event, true);
    const onKeyUp = (event: KeyboardEvent) => onKey(event, false);
    const onBlur = () => translator.reset();
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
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
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
      translator.reset();
    };
  }, [paused]);

  const handleMouseButton = (button: number, down: boolean) => {
    if (!paused) translatorRef.current.mouseButton(button, down);
  };

  return { state, handleMouseButton };
}
