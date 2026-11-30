import React, { useEffect, useMemo, useRef, useState } from 'react';
import { RotateCcw, X } from 'lucide-react';
import { formatKeyCode } from '../../../core/ui/input_bindings';
import {
  assignKeyboardGamepadBinding,
  createDefaultKeyboardGamepadConfig,
  DEFAULT_KEYBOARD_GAMEPAD_BINDINGS,
  getKeyboardGamepadBinding,
  isSameKeyboardGamepadSource,
  KEYBOARD_GAMEPAD_MOUSE_SENSITIVITY_RANGE,
  KEYBOARD_GAMEPAD_SLOW_FACTOR_RANGE,
  type KeyboardGamepadConfig,
  type KeyboardGamepadMouseStick,
  type KeyboardGamepadSlot,
  type KeyboardGamepadSource,
} from '../../../core/ui/keyboard_gamepad_config';
import { setVoiceShortcutCapturePaused } from '../../../services/voice_shortcuts';
import { t } from '../../../i18n';
import { useLocale } from '../../../hooks/useLocale';
import { Select } from '../../common/inputs/Select';
import { Tooltip } from '../../common/overlays/Tooltip';
import { GamepadTargetGlyph, GamepadVisualPreview } from './GamepadVisualPreview';
import { buildGamepadTargetGroups } from './gamepad_target_groups';
import { useKeyboardGamepadPreview } from './useKeyboardGamepadPreview';

interface KeyboardGamepadSettingsSectionProps {
  value: KeyboardGamepadConfig;
  onChange: (next: KeyboardGamepadConfig) => void;
}

const MOUSE_BUTTON_LABEL_KEYS: Record<number, string> = {
  0: 'keyboardGamepad.mouseLeft',
  1: 'keyboardGamepad.mouseMiddle',
  2: 'keyboardGamepad.mouseRight',
  3: 'keyboardGamepad.mouseBack',
  4: 'keyboardGamepad.mouseForward',
};

function formatSource(source: KeyboardGamepadSource | null): string {
  if (!source) return t('inputBindings.unbound');
  if (source.kind === 'key') return formatKeyCode(source.code);
  return t(MOUSE_BUTTON_LABEL_KEYS[source.button] ?? 'keyboardGamepad.mouseLeft');
}

export const KeyboardGamepadSettingsSection: React.FC<KeyboardGamepadSettingsSectionProps> = ({ value, onChange }) => {
  useLocale();
  const [capturingSlot, setCapturingSlot] = useState<KeyboardGamepadSlot | null>(null);
  const listeningButtonRef = useRef<HTMLButtonElement | null>(null);
  // The click that follows a mouse-button assignment must not start listening again.
  const assignedByMouseRef = useRef(false);
  const valueRef = useRef(value);
  valueRef.current = value;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const preview = useKeyboardGamepadPreview(value, capturingSlot !== null);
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

  const assign = (slot: KeyboardGamepadSlot, source: KeyboardGamepadSource | null) => {
    onChangeRef.current(assignKeyboardGamepadBinding(valueRef.current, slot, source));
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
      if (event.code !== 'Escape') assign(capturingSlot, { kind: 'key', code: event.code });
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

  const sensitivityPct = Math.round(value.mouseSensitivity * 100);
  const slowPct = Math.round(value.slowFactor * 100);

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

      <div
        className="input-bindings-gamepad-monitor"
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
        <div className="input-bindings-raw-telemetry">{t('keyboardGamepad.previewHint')}</div>
      </div>

      <div className="settings-row">
        <label className="settings-label" htmlFor="settings-keyboard-gamepad-mouse-stick">
          {t('keyboardGamepad.mouseStickLabel')}
        </label>
        <p className="input-bindings-subdesc">{t('keyboardGamepad.mouseStickHint')}</p>
        <Select
          id="settings-keyboard-gamepad-mouse-stick"
          className="select-input-sm"
          value={value.mouseStick}
          onValueChange={(next) => onChange({ ...value, mouseStick: next as KeyboardGamepadMouseStick })}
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
            disabled={value.mouseStick === 'off'}
            onChange={(event) => onChange({ ...value, mouseSensitivity: Number(event.target.value) / 100 })}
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
            onChange={(event) => onChange({ ...value, slowFactor: Number(event.target.value) / 100 })}
          />
        </div>
      </div>

      <div className="settings-row">
        <div className="input-bindings-section-head">
          <div>
            <label className="settings-label">{t('keyboardGamepad.bindingsHeading')}</label>
            <p className="input-bindings-subdesc">{t('keyboardGamepad.bindingsHint')}</p>
          </div>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => {
              const defaults = createDefaultKeyboardGamepadConfig();
              onChange({ ...value, bindings: defaults.bindings });
            }}
          >
            <RotateCcw size={13} aria-hidden="true" />
            <span>{t('inputBindings.resetDefaults')}</span>
          </button>
        </div>
      </div>

      <div className="input-bindings-gamepad-groups">
        {groups.map((group) => (
          <div className="input-bindings-gamepad-group" key={group.title}>
            <h4 className="input-bindings-group-title">{group.title}</h4>
            <div className="input-bindings-gamepad-grid">
              {group.targets.map(({ target, label }) => {
                const binding = getKeyboardGamepadBinding(value, target);
                const isListening = capturingSlot === target;
                const isDefault = isSameKeyboardGamepadSource(binding, DEFAULT_KEYBOARD_GAMEPAD_BINDINGS[target]);
                const shownLabel = isListening ? t('keyboardGamepad.pressInputPrompt') : formatSource(binding);
                return (
                  <div className="input-binding-row input-binding-pad-row" key={target}>
                    <Tooltip content={label}>
                      <span className="input-binding-pad-target">
                        {target === 'slow' ? (
                          <span className="gp-glyph gp-glyph-shoulder" aria-label={label}>
                            {t('keyboardGamepad.slowShort')}
                          </span>
                        ) : (
                          <GamepadTargetGlyph target={target} label={label} />
                        )}
                      </span>
                    </Tooltip>
                    <div className="input-binding-actions">
                      <button
                        type="button"
                        ref={isListening ? listeningButtonRef : undefined}
                        aria-label={`${label}: ${shownLabel}`}
                        className={`btn btn-sm input-binding-capture-btn ${isListening ? 'is-listening' : ''}`}
                        onClick={() => {
                          if (assignedByMouseRef.current) {
                            assignedByMouseRef.current = false;
                            return;
                          }
                          if (!isListening) setCapturingSlot(target);
                        }}
                        onMouseDown={(event) => {
                          // While listening, any mouse button pressed on this button is the new binding.
                          if (!isListening) return;
                          event.preventDefault();
                          assignedByMouseRef.current = event.button === 0;
                          assign(target, { kind: 'mouse', button: event.button });
                          setCapturingSlot(null);
                        }}
                        onContextMenu={(event) => event.preventDefault()}
                      >
                        {shownLabel}
                      </button>
                      <Tooltip content={t('inputBindings.resetSingleBinding')}>
                        <button
                          type="button"
                          className="btn-stream-pin"
                          disabled={isDefault}
                          aria-label={`${t('inputBindings.resetSingleBinding')}: ${label}`}
                          onClick={() => assign(target, DEFAULT_KEYBOARD_GAMEPAD_BINDINGS[target])}
                        >
                          <RotateCcw size={13} aria-hidden="true" />
                        </button>
                      </Tooltip>
                      {binding !== null && (
                        <Tooltip content={t('inputBindings.clearAction')}>
                          <button
                            type="button"
                            className="btn-stream-pin"
                            aria-label={`${t('inputBindings.clearAction')}: ${label}`}
                            onClick={() => assign(target, null)}
                          >
                            <X size={13} aria-hidden="true" />
                          </button>
                        </Tooltip>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        ))}
      </div>
    </>
  );
};
