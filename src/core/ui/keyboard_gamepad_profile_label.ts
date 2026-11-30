import { t } from '../../i18n/index.ts';
import { isBuiltInKeyboardGamepadProfile, type KeyboardGamepadProfile } from './keyboard_gamepad_config.ts';

/** Built-in profiles follow the app language; custom profiles show the name the person chose. */
export function keyboardGamepadProfileLabel(profile: KeyboardGamepadProfile): string {
  return isBuiltInKeyboardGamepadProfile(profile) ? t(`keyboardGamepad.preset.${profile.preset}`) : profile.name;
}

export function keyboardGamepadProfileOptions(
  profiles: ReadonlyArray<KeyboardGamepadProfile>,
): Array<{ value: string; label: string }> {
  return profiles.map((profile) => ({ value: profile.id, label: keyboardGamepadProfileLabel(profile) }));
}
