import React, { useId } from 'react';
import { useLocale } from '../../../hooks/useLocale';
import { keyboardGamepadProfileLabel } from '../../../core/ui/keyboard_gamepad_profile_label';
import { useKeyboardGamepadProfiles } from './useKeyboardGamepadProfiles';

interface KeyboardGamepadProfilePickerProps {
  label: string;
  className?: string;
}

/**
 * Compact profile chips for the remote control overlay and the no-controller prompt. Native
 * radios give arrow-key navigation, and nothing is portaled, so choosing a profile never
 * reaches the shared screen underneath.
 */
export const KeyboardGamepadProfilePicker: React.FC<KeyboardGamepadProfilePickerProps> = ({
  label,
  className = '',
}) => {
  useLocale();
  const name = useId();
  const { profiles, activeProfileId, selectProfile } = useKeyboardGamepadProfiles();

  return (
    <fieldset className={`keyboard-gamepad-profile-picker ${className}`} aria-label={label}>
      {profiles.map((profile) => (
        <label
          key={profile.id}
          className={`keyboard-gamepad-profile-chip${profile.id === activeProfileId ? ' is-selected' : ''}`}
        >
          <input
            autoComplete="off"
            type="radio"
            name={name}
            value={profile.id}
            checked={profile.id === activeProfileId}
            onChange={() => selectProfile(profile.id)}
          />
          <span>{keyboardGamepadProfileLabel(profile)}</span>
        </label>
      ))}
    </fieldset>
  );
};
