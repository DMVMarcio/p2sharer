import React, { useEffect, useRef, useState } from 'react';
import { Check, Pencil, Plus, RotateCcw, Trash2, X } from 'lucide-react';
import {
  canCreateKeyboardGamepadProfile,
  createKeyboardGamepadProfile,
  deleteKeyboardGamepadProfile,
  getActiveKeyboardGamepadProfile,
  isBuiltInKeyboardGamepadProfile,
  KEYBOARD_GAMEPAD_MAX_CUSTOM_PROFILES,
  KEYBOARD_GAMEPAD_PROFILE_NAME_MAX_LENGTH,
  renameKeyboardGamepadProfile,
  resetKeyboardGamepadProfile,
  selectKeyboardGamepadProfile,
  updateActiveKeyboardGamepadProfile,
  type KeyboardGamepadConfig,
} from '../../../core/ui/keyboard_gamepad_config';
import {
  keyboardGamepadProfileLabel,
  keyboardGamepadProfileOptions,
} from '../../../core/ui/keyboard_gamepad_profile_label';
import { t } from '../../../i18n';
import { useLocale } from '../../../hooks/useLocale';
import { Select } from '../../common/inputs/Select';
import { TooltipButton } from '../../common/overlays/TooltipButton';

interface KeyboardGamepadProfileBarProps {
  value: KeyboardGamepadConfig;
  onChange: (next: KeyboardGamepadConfig) => void;
}

type NameEditMode = 'create' | 'rename';

/** Chooses, creates, renames, deletes and restores keyboard-gamepad profiles in the Settings draft. */
export const KeyboardGamepadProfileBar: React.FC<KeyboardGamepadProfileBarProps> = ({ value, onChange }) => {
  useLocale();
  const [editMode, setEditMode] = useState<NameEditMode | null>(null);
  const [draftName, setDraftName] = useState('');
  const inputRef = useRef<HTMLInputElement | null>(null);
  const profile = getActiveKeyboardGamepadProfile(value);
  const builtIn = isBuiltInKeyboardGamepadProfile(profile);
  const canCreate = canCreateKeyboardGamepadProfile(value);
  const profileName = keyboardGamepadProfileLabel(profile);

  useEffect(() => {
    if (editMode) inputRef.current?.select();
  }, [editMode]);

  const startEdit = (mode: NameEditMode) => {
    setDraftName(mode === 'create' ? t('keyboardGamepad.profileCopyName', { name: profileName }) : profile.name);
    setEditMode(mode);
  };

  const commitEdit = () => {
    if (!draftName.trim()) return;
    onChange(
      editMode === 'create'
        ? createKeyboardGamepadProfile(value, draftName)
        : renameKeyboardGamepadProfile(value, profile.id, draftName),
    );
    setEditMode(null);
  };

  return (
    <div className="settings-row keyboard-gamepad-profile-bar">
      <label className="settings-label" htmlFor="settings-keyboard-gamepad-profile">
        {t('keyboardGamepad.profileLabel')}
      </label>
      <p className="input-bindings-subdesc">
        {builtIn
          ? t('keyboardGamepad.profileHint')
          : t('keyboardGamepad.profileBasedOn', { preset: t(`keyboardGamepad.preset.${profile.preset}`) })}
      </p>
      {editMode ? (
        <div className="keyboard-gamepad-profile-actions">
          <input
            ref={inputRef}
            autoComplete="off"
            type="text"
            className="text-input-sm keyboard-gamepad-profile-name"
            aria-label={t('keyboardGamepad.profileNameLabel')}
            maxLength={KEYBOARD_GAMEPAD_PROFILE_NAME_MAX_LENGTH}
            value={draftName}
            onChange={(event) => setDraftName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                commitEdit();
              } else if (event.key === 'Escape') {
                // Cancel the rename without closing Settings.
                event.preventDefault();
                event.stopPropagation();
                setEditMode(null);
              }
            }}
          />
          <TooltipButton
            type="button"
            className="btn btn-primary btn-sm"
            tooltip={t('keyboardGamepad.profileNameSave')}
            aria-label={t('keyboardGamepad.profileNameSave')}
            disabled={!draftName.trim()}
            onClick={commitEdit}
          >
            <Check size={14} aria-hidden="true" />
          </TooltipButton>
          <TooltipButton
            type="button"
            className="btn btn-secondary btn-sm"
            tooltip={t('keyboardGamepad.profileNameCancel')}
            aria-label={t('keyboardGamepad.profileNameCancel')}
            onClick={() => setEditMode(null)}
          >
            <X size={14} aria-hidden="true" />
          </TooltipButton>
        </div>
      ) : (
        <div className="keyboard-gamepad-profile-actions">
          <Select
            id="settings-keyboard-gamepad-profile"
            className="select-input-sm keyboard-gamepad-profile-select"
            value={profile.id}
            onValueChange={(id) => onChange(selectKeyboardGamepadProfile(value, id))}
            options={keyboardGamepadProfileOptions(value.profiles)}
          />
          <TooltipButton
            type="button"
            className="btn btn-secondary btn-sm"
            tooltip={
              canCreate
                ? t('keyboardGamepad.profileNew')
                : t('keyboardGamepad.profileLimit', { count: KEYBOARD_GAMEPAD_MAX_CUSTOM_PROFILES })
            }
            aria-label={t('keyboardGamepad.profileNew')}
            disabled={!canCreate}
            onClick={() => startEdit('create')}
          >
            <Plus size={14} aria-hidden="true" />
          </TooltipButton>
          {!builtIn && (
            <>
              <TooltipButton
                type="button"
                className="btn btn-secondary btn-sm"
                tooltip={t('keyboardGamepad.profileRename')}
                aria-label={t('keyboardGamepad.profileRename')}
                onClick={() => startEdit('rename')}
              >
                <Pencil size={14} aria-hidden="true" />
              </TooltipButton>
              <TooltipButton
                type="button"
                className="btn btn-secondary btn-sm"
                tooltip={t('keyboardGamepad.profileDelete')}
                aria-label={t('keyboardGamepad.profileDelete')}
                onClick={() => onChange(deleteKeyboardGamepadProfile(value, profile.id))}
              >
                <Trash2 size={14} aria-hidden="true" />
              </TooltipButton>
            </>
          )}
          <TooltipButton
            type="button"
            className="btn btn-secondary btn-sm"
            tooltip={t('keyboardGamepad.profileReset')}
            aria-label={t('keyboardGamepad.profileReset')}
            onClick={() => onChange(updateActiveKeyboardGamepadProfile(value, resetKeyboardGamepadProfile))}
          >
            <RotateCcw size={14} aria-hidden="true" />
          </TooltipButton>
        </div>
      )}
    </div>
  );
};
