import { useSyncExternalStore } from 'react';
import {
  getKeyboardGamepadPrompt,
  subscribeKeyboardGamepadPrompt,
  type KeyboardGamepadPrompt,
} from '../../../core/stream/keyboard_gamepad_prompt';

export function useKeyboardGamepadPrompt(): KeyboardGamepadPrompt | null {
  return useSyncExternalStore(subscribeKeyboardGamepadPrompt, getKeyboardGamepadPrompt, getKeyboardGamepadPrompt);
}
