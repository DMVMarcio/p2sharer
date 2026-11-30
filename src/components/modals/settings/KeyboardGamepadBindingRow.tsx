import React, { useRef, type Ref } from 'react';
import { Plus, RotateCcw, X } from 'lucide-react';
import { formatKeyCode, type GamepadTargetControl } from '../../../core/ui/input_bindings';
import {
  keyboardGamepadSourceId,
  type KeyboardGamepadSlot,
  type KeyboardGamepadSource,
} from '../../../core/ui/keyboard_gamepad_config';
import { t } from '../../../i18n';
import { Tooltip } from '../../common/overlays/Tooltip';
import { GamepadTargetGlyph } from './GamepadVisualPreview';

interface KeyboardGamepadBindingRowProps {
  slot: KeyboardGamepadSlot;
  label: string;
  sources: ReadonlyArray<KeyboardGamepadSource>;
  isListening: boolean;
  canAdd: boolean;
  isDefault: boolean;
  listeningButtonRef: Ref<HTMLButtonElement>;
  onStartCapture: () => void;
  onMouseCapture: (button: number) => void;
  onRemove: (source: KeyboardGamepadSource) => void;
  onReset: () => void;
}

const MOUSE_BUTTON_LABEL_KEYS: Record<number, string> = {
  0: 'keyboardGamepad.mouseLeft',
  1: 'keyboardGamepad.mouseMiddle',
  2: 'keyboardGamepad.mouseRight',
  3: 'keyboardGamepad.mouseBack',
  4: 'keyboardGamepad.mouseForward',
};

function formatSource(source: KeyboardGamepadSource): string {
  if (source.kind === 'key') return formatKeyCode(source.code);
  return t(MOUSE_BUTTON_LABEL_KEYS[source.button] ?? 'keyboardGamepad.mouseLeft');
}

/** One virtual-pad control with its keys shown as removable chips plus an add/listen button. */
export const KeyboardGamepadBindingRow: React.FC<KeyboardGamepadBindingRowProps> = ({
  slot,
  label,
  sources,
  isListening,
  canAdd,
  isDefault,
  listeningButtonRef,
  onStartCapture,
  onMouseCapture,
  onRemove,
  onReset,
}) => {
  // The click that follows a left-button assignment must not start listening again.
  const assignedByMouseRef = useRef(false);
  const showCaptureButton = isListening || sources.length === 0;

  return (
    <div className="input-binding-row input-binding-pad-row">
      <Tooltip content={label}>
        <span className="input-binding-pad-target">
          {slot === 'slow' ? (
            <span className="gp-glyph gp-glyph-shoulder" aria-label={label}>
              {t('keyboardGamepad.slowShort')}
            </span>
          ) : (
            <GamepadTargetGlyph target={slot as GamepadTargetControl} label={label} />
          )}
        </span>
      </Tooltip>
      <div className="input-binding-actions input-binding-actions-multi">
        {sources.map((source) => {
          const sourceLabel = formatSource(source);
          return (
            <span className="input-binding-key-chip" key={keyboardGamepadSourceId(source)}>
              <span>{sourceLabel}</span>
              <button
                type="button"
                className="input-binding-key-chip-remove"
                aria-label={`${t('keyboardGamepad.removeKey', { key: sourceLabel })}: ${label}`}
                onClick={() => onRemove(source)}
              >
                <X size={11} aria-hidden="true" />
              </button>
            </span>
          );
        })}
        {showCaptureButton ? (
          <button
            type="button"
            ref={isListening ? listeningButtonRef : undefined}
            aria-label={`${label}: ${isListening ? t('keyboardGamepad.pressInputPrompt') : t('inputBindings.unbound')}`}
            className={`btn btn-sm input-binding-capture-btn ${isListening ? 'is-listening' : ''}`}
            onClick={() => {
              if (assignedByMouseRef.current) {
                assignedByMouseRef.current = false;
                return;
              }
              if (!isListening) onStartCapture();
            }}
            onMouseDown={(event) => {
              // While listening, the mouse button pressed on this button becomes a binding.
              if (!isListening) return;
              event.preventDefault();
              assignedByMouseRef.current = event.button === 0;
              onMouseCapture(event.button);
            }}
            onContextMenu={(event) => event.preventDefault()}
          >
            {isListening ? t('keyboardGamepad.pressInputPrompt') : t('inputBindings.unbound')}
          </button>
        ) : (
          canAdd && (
            <Tooltip content={t('keyboardGamepad.addKey')}>
              <button
                type="button"
                className="btn-stream-pin"
                aria-label={`${t('keyboardGamepad.addKey')}: ${label}`}
                onClick={onStartCapture}
              >
                <Plus size={13} aria-hidden="true" />
              </button>
            </Tooltip>
          )
        )}
        <Tooltip content={t('inputBindings.resetSingleBinding')}>
          <button
            type="button"
            className="btn-stream-pin"
            disabled={isDefault}
            aria-label={`${t('inputBindings.resetSingleBinding')}: ${label}`}
            onClick={onReset}
          >
            <RotateCcw size={13} aria-hidden="true" />
          </button>
        </Tooltip>
      </div>
    </div>
  );
};
