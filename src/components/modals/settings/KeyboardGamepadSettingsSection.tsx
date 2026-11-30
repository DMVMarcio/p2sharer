import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  addKeyboardGamepadBinding,
  getActiveKeyboardGamepadProfile,
  getKeyboardGamepadBindings,
  getKeyboardGamepadPresetBindings,
  isSameKeyboardGamepadSourceList,
  KEYBOARD_GAMEPAD_MAX_SOURCES_PER_SLOT,
  KEYBOARD_GAMEPAD_MOUSE_SENSITIVITY_RANGE,
  KEYBOARD_GAMEPAD_MOUSE_ANTI_DEADZONE_RANGE,
  KEYBOARD_GAMEPAD_SLOW_FACTOR_RANGE,
  type KeyboardGamepadConfig,
  type KeyboardGamepadMouseStick,
  type KeyboardGamepadProfile,
  type KeyboardGamepadSlot,
  type KeyboardGamepadSource,
  removeKeyboardGamepadBinding,
  setKeyboardGamepadBindings,
  updateActiveKeyboardGamepadProfile,
} from '../../../core/ui/keyboard_gamepad_config';
import { setVoiceShortcutCapturePaused } from '../../../services/voice_shortcuts';
import { t } from '../../../i18n';
import { useLocale } from '../../../hooks/useLocale';
import { Select } from '../../common/inputs/Select';
import { GamepadVisualPreview } from './GamepadVisualPreview';
import { KeyboardGamepadBindingRow } from './KeyboardGamepadBindingRow';
import { KeyboardGamepadProfileBar } from './KeyboardGamepadProfileBar';
import { buildGamepadTargetGroups } from './gamepad_target_groups';
import { useKeyboardGamepadPreview } from './useKeyboardGamepadPreview';

interface KeyboardGamepadSettingsSectionProps {
  value: KeyboardGamepadConfig;
  onChange: (next: KeyboardGamepadConfig) => void;
}

export const KeyboardGamepadSettingsSection: React.FC<KeyboardGamepadSettingsSectionProps> = ({ value, onChange }) => {
  useLocale();
  const [capturingSlot, setCapturingSlot] = useState<KeyboardGamepadSlot | null>(null);
  const listeningButtonRef = useRef<HTMLButtonElement | null>(null);
  const valueRef = useRef(value);
  valueRef.current = value;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const profile = getActiveKeyboardGamepadProfile(value);
  const updateProfile = (update: (prev: KeyboardGamepadProfile) => KeyboardGamepadProfile) => {
    onChangeRef.current(updateActiveKeyboardGamepadProfile(valueRef.current, update));
  };

  const testAreaRef = useRef<HTMLDivElement | null>(null);
  const [testing, setTesting] = useState(false);
  const preview = useKeyboardGamepadPreview(profile, testing && capturingSlot === null, () =>
    testAreaRef.current?.blur(),
  );
  const groups = useMemo(
    () => [
      ...buildGamepadTargetGroups(),
      {
        title: t('keyboardGamepad.groupModifiers'),
        targets: [{ target: 'slow' as const, label: t('keyboardGamepad.slowModifier') }],
      },
    ],
    [],
  );
  const mouseStickOptions = useMemo(
    () => [
      { value: 'right', label: t('keyboardGamepad.mouseStickRight') },
      { value: 'left', label: t('keyboardGamepad.mouseStickLeft') },
      { value: 'off', label: t('keyboardGamepad.mouseStickOff') },
    ],
    [],
  );

  const addSource = (slot: KeyboardGamepadSlot, source: KeyboardGamepadSource) => {
    updateProfile((prev) => addKeyboardGamepadBinding(prev, slot, source));
  };

  // Pause global voice shortcuts so a key being assigned does not also toggle audio.
  useEffect(() => {
    setVoiceShortcutCapturePaused(capturingSlot !== null);
    return () => setVoiceShortcutCapturePaused(false);
  }, [capturingSlot]);

  // While listening, the next key is assigned; Escape cancels before the Settings dialog sees it,
  // and pressing anywhere other than the listening button cancels too.
  useEffect(() => {
    if (!capturingSlot) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation?.();
      if (event.repeat || !event.code) return;
      if (event.code !== 'Escape') addSource(capturingSlot, { kind: 'key', code: event.code });
      setCapturingSlot(null);
    };
    const swallowKeyUp = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation?.();
    };
    const handlePointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && listeningButtonRef.current?.contains(event.target)) return;
      setCapturingSlot(null);
    };
    window.addEventListener('keydown', handleKeyDown, { capture: true });
    window.addEventListener('keyup', swallowKeyUp, { capture: true });
    window.addEventListener('pointerdown', handlePointerDown, { capture: true });
    return () => {
      window.removeEventListener('keydown', handleKeyDown, { capture: true });
      window.removeEventListener('keyup', swallowKeyUp, { capture: true });
      window.removeEventListener('pointerdown', handlePointerDown, { capture: true });
    };
  }, [capturingSlot]);

  const sensitivityPct = Math.round(profile.mouseSensitivity * 100);
  const antiDeadzonePct = Math.round(profile.mouseAntiDeadzone * 100);
  const slowPct = Math.round(profile.slowFactor * 100);

  return (
    <>
      <label className="settings-switch-row" htmlFor="settings-keyboard-gamepad-enabled">
        <div className="settings-switch-label-group">
          <span className="settings-switch-title">{t('keyboardGamepad.enableToggle')}</span>
          <span className="settings-switch-subtitle">{t('keyboardGamepad.enableToggleHint')}</span>
        </div>
        <div className="modern-switch">
          <input
            autoComplete="off"
            type="checkbox"
            id="settings-keyboard-gamepad-enabled"
            checked={value.enabled}
            onChange={(event) => onChange({ ...value, enabled: event.target.checked })}
          />
          <span className="switch-slider" />
        </div>
      </label>

      <label className="settings-switch-row" htmlFor="settings-keyboard-gamepad-prompt">
        <div className="settings-switch-label-group">
          <span className="settings-switch-title">{t('keyboardGamepad.promptToggle')}</span>
          <span className="settings-switch-subtitle">{t('keyboardGamepad.promptToggleHint')}</span>
        </div>
        <div className="modern-switch">
          <input
            autoComplete="off"
            type="checkbox"
            id="settings-keyboard-gamepad-prompt"
            checked={!value.promptDisabled}
            onChange={(event) => onChange({ ...value, promptDisabled: !event.target.checked })}
          />
          <span className="switch-slider" />
        </div>
      </label>

      <KeyboardGamepadProfileBar value={value} onChange={onChange} />

      {/* Focusing the test area turns this screen's keyboard into the virtual pad. */}
      <div
        ref={testAreaRef}
        className={`input-bindings-gamepad-monitor input-bindings-gamepad-test-area ${testing ? 'is-testing' : ''}`}
        tabIndex={0}
        role="group"
        aria-label={t('keyboardGamepad.previewHint')}
        onFocus={() => setTesting(true)}
        onBlur={() => setTesting(false)}
        onMouseDown={(event) => preview.handleMouseButton(event.button, true)}
        onMouseUp={(event) => preview.handleMouseButton(event.button, false)}
        onMouseLeave={() => {
          for (const button of [0, 1, 2, 3, 4]) preview.handleMouseButton(button, false);
        }}
        onContextMenu={(event) => event.preventDefault()}
      >
        <GamepadVisualPreview
          snapshot={preview.state}
          connected
          previewPaused={capturingSlot !== null}
          highlightedTarget={capturingSlot && capturingSlot !== 'slow' ? capturingSlot : null}
        />
        <div className="input-bindings-raw-telemetry" aria-live="polite">
          {testing ? t('keyboardGamepad.previewTesting') : t('keyboardGamepad.previewHint')}
        </div>
      </div>

      <div className="settings-row">
        <label className="settings-label" htmlFor="settings-keyboard-gamepad-mouse-stick">
          {t('keyboardGamepad.mouseStickLabel')}
        </label>
        <p className="input-bindings-subdesc">{t('keyboardGamepad.mouseStickHint')}</p>
        <Select
          id="settings-keyboard-gamepad-mouse-stick"
          className="select-input-sm"
          value={profile.mouseStick}
          onValueChange={(next) =>
            updateProfile((prev) => ({ ...prev, mouseStick: next as KeyboardGamepadMouseStick }))
          }
          options={mouseStickOptions}
        />
      </div>

      <div className="settings-row">
        <label className="settings-label" htmlFor="settings-keyboard-gamepad-sensitivity">
          {t('keyboardGamepad.mouseSensitivity')} <output>{sensitivityPct}%</output>
        </label>
        <div className="settings-slider-container">
          <input
            autoComplete="off"
            type="range"
            id="settings-keyboard-gamepad-sensitivity"
            className="settings-slider-input"
            min={Math.round(KEYBOARD_GAMEPAD_MOUSE_SENSITIVITY_RANGE.min * 100)}
            max={Math.round(KEYBOARD_GAMEPAD_MOUSE_SENSITIVITY_RANGE.max * 100)}
            step={Math.round(KEYBOARD_GAMEPAD_MOUSE_SENSITIVITY_RANGE.step * 100)}
            value={sensitivityPct}
            disabled={profile.mouseStick === 'off'}
            onChange={(event) => {
              const mouseSensitivity = Number(event.target.value) / 100;
              updateProfile((prev) => ({ ...prev, mouseSensitivity }));
            }}
          />
        </div>
      </div>

      <div className="settings-row">
        <label className="settings-label" htmlFor="settings-keyboard-gamepad-anti-deadzone">
          {t('keyboardGamepad.mouseAntiDeadzone')} <output>{antiDeadzonePct}%</output>
        </label>
        <p className="input-bindings-subdesc">{t('keyboardGamepad.mouseAntiDeadzoneHint')}</p>
        <div className="settings-slider-container">
          <input
            autoComplete="off"
            type="range"
            id="settings-keyboard-gamepad-anti-deadzone"
            className="settings-slider-input"
            min={Math.round(KEYBOARD_GAMEPAD_MOUSE_ANTI_DEADZONE_RANGE.min * 100)}
            max={Math.round(KEYBOARD_GAMEPAD_MOUSE_ANTI_DEADZONE_RANGE.max * 100)}
            step={Math.round(KEYBOARD_GAMEPAD_MOUSE_ANTI_DEADZONE_RANGE.step * 100)}
            value={antiDeadzonePct}
            disabled={profile.mouseStick === 'off'}
            onChange={(event) => {
              const mouseAntiDeadzone = Number(event.target.value) / 100;
              updateProfile((prev) => ({ ...prev, mouseAntiDeadzone }));
            }}
          />
        </div>
      </div>

      <div className="settings-row">
        <label className="settings-label" htmlFor="settings-keyboard-gamepad-slow">
          {t('keyboardGamepad.slowFactor')} <output>{slowPct}%</output>
        </label>
        <p className="input-bindings-subdesc">{t('keyboardGamepad.slowFactorHint')}</p>
        <div className="settings-slider-container">
          <input
            autoComplete="off"
            type="range"
            id="settings-keyboard-gamepad-slow"
            className="settings-slider-input"
            min={Math.round(KEYBOARD_GAMEPAD_SLOW_FACTOR_RANGE.min * 100)}
            max={Math.round(KEYBOARD_GAMEPAD_SLOW_FACTOR_RANGE.max * 100)}
            step={Math.round(KEYBOARD_GAMEPAD_SLOW_FACTOR_RANGE.step * 100)}
            value={slowPct}
            onChange={(event) => {
              const slowFactor = Number(event.target.value) / 100;
              updateProfile((prev) => ({ ...prev, slowFactor }));
            }}
          />
        </div>
      </div>

      <div className="settings-row">
        <div className="input-bindings-section-head">
          <div>
            <label className="settings-label">{t('keyboardGamepad.bindingsHeading')}</label>
            <p className="input-bindings-subdesc">{t('keyboardGamepad.bindingsHint')}</p>
          </div>
        </div>
      </div>

      <div className="input-bindings-gamepad-groups">
        {groups.map((group) => (
          <div className="input-bindings-gamepad-group" key={group.title}>
            <h4 className="input-bindings-group-title">{group.title}</h4>
            <div className="input-bindings-gamepad-grid">
              {group.targets.map(({ target, label }) => {
                const sources = getKeyboardGamepadBindings(profile, target);
                return (
                  <KeyboardGamepadBindingRow
                    key={target}
                    slot={target}
                    label={label}
                    sources={sources}
                    isListening={capturingSlot === target}
                    canAdd={sources.length < KEYBOARD_GAMEPAD_MAX_SOURCES_PER_SLOT}
                    isDefault={isSameKeyboardGamepadSourceList(
                      sources,
                      getKeyboardGamepadPresetBindings(profile.preset, target),
                    )}
                    listeningButtonRef={listeningButtonRef}
                    onStartCapture={() => setCapturingSlot(target)}
                    onMouseCapture={(button) => {
                      addSource(target, { kind: 'mouse', button });
                      setCapturingSlot(null);
                    }}
                    onRemove={(source) => updateProfile((prev) => removeKeyboardGamepadBinding(prev, target, source))}
                    onReset={() =>
                      updateProfile((prev) =>
                        setKeyboardGamepadBindings(prev, target, getKeyboardGamepadPresetBindings(prev.preset, target)),
                      )
                    }
                  />
                );
              })}
            </div>
          </div>
        ))}
      </div>
    </>
  );
};
