import { useCallback, useEffect, useState } from 'react';
import {
  loadInputBindings,
  subscribeInputBindings,
  updateKeyboardGamepadConfig,
} from '../../../core/ui/input_bindings';
import {
  getActiveKeyboardGamepadProfile,
  selectKeyboardGamepadProfile,
  type KeyboardGamepadProfile,
} from '../../../core/ui/keyboard_gamepad_config';

export interface KeyboardGamepadProfilesState {
  profiles: ReadonlyArray<KeyboardGamepadProfile>;
  activeProfileId: string;
  /** Saves the choice right away, outside the Settings draft. */
  selectProfile: (id: string) => void;
}

/** Saved keyboard-gamepad profiles for quick pickers outside Settings. */
export function useKeyboardGamepadProfiles(): KeyboardGamepadProfilesState {
  const [config, setConfig] = useState(() => loadInputBindings().keyboardGamepad);

  const selectProfile = useCallback((id: string) => {
    updateKeyboardGamepadConfig((prev) => selectKeyboardGamepadProfile(prev, id));
  }, []);

  useEffect(() => {
    setConfig(loadInputBindings().keyboardGamepad);
    return subscribeInputBindings((next) => setConfig(next.keyboardGamepad));
  }, []);

  return {
    profiles: config.profiles,
    activeProfileId: getActiveKeyboardGamepadProfile(config).id,
    selectProfile,
  };
}
