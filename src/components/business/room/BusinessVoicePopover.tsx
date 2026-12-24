import { Headphones, Mic } from 'lucide-react';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { listAudioDevices, onAudioDevicesChanged, type AudioDeviceLists } from '../../../audio/voice_devices';
import { useLocale } from '../../../hooks/useLocale';
import { useDropdownPresence } from '../../../hooks/presence/useDropdownPresence';
import { useAnchoredPosition } from '../../../hooks/ui/useAnchoredPosition';
import { t } from '../../../i18n';
import { Select } from '../../common/inputs/Select';

export interface BusinessVoicePopoverProps {
  panel: 'input' | 'output' | null;
  anchorEl: HTMLElement | null;
  inputDeviceId: string;
  outputDeviceId: string;
  onSelectInput: (deviceId: string) => void;
  onSelectOutput: (deviceId: string) => void;
  onClose: () => void;
}

/** Quick audio input/output selector matching the official VoiceQuickPopover geometry. */
export const BusinessVoicePopover: React.FC<BusinessVoicePopoverProps> = ({
  panel,
  anchorEl,
  inputDeviceId,
  outputDeviceId,
  onSelectInput,
  onSelectOutput,
  onClose,
}) => {
  useLocale();
  const popoverState = useMemo(() => (panel && anchorEl ? { panel, anchorEl } : null), [panel, anchorEl]);
  const presence = useDropdownPresence(popoverState);
  const retained = presence.value;
  const popoverRef = useRef<HTMLDivElement>(null);
  const position = useAnchoredPosition({
    anchor: anchorEl?.closest('.voice-control-split')?.querySelector('.room-dock-btn') ?? anchorEl,
    floatingRef: popoverRef,
    placement: 'top',
    gap: 14,
  });
  const [devices, setDevices] = useState<AudioDeviceLists>({ inputs: [], outputs: [] });

  useEffect(() => {
    if (!panel) return;
    let active = true;
    const refresh = (requestPerm: boolean) => {
      void listAudioDevices(requestPerm)
        .then((lists) => {
          if (active) setDevices(lists);
        })
        .catch(() => {});
    };
    refresh(true);
    const unsub = onAudioDevicesChanged(() => refresh(false));
    return () => {
      active = false;
      unsub();
    };
  }, [panel]);

  useEffect(() => {
    if (!popoverState) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (!target) return;
      if (popoverRef.current?.contains(target)) return;
      if (popoverState.anchorEl.contains(target)) return;
      if (target.closest('.app-select-list')) return;
      onClose();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (document.querySelector('.app-select-list:not(.dropdown-closing)')) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
      popoverState.anchorEl.focus({ preventScroll: true });
    };
    const handleBlur = () => onClose();
    document.addEventListener('pointerdown', handlePointerDown, true);
    document.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('blur', handleBlur);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true);
      document.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('blur', handleBlur);
    };
  }, [popoverState, onClose]);

  if (!retained) return null;

  const isInput = retained.panel === 'input';
  const options = isInput
    ? [
        { value: 'default', label: t('voice.defaultDevice') },
        ...devices.inputs.map((device, idx) => ({
          value: device.deviceId,
          label: device.label || t('voice.inputFallbackName', { index: idx + 1 }),
        })),
      ]
    : [
        { value: 'default', label: t('voice.defaultDevice') },
        ...devices.outputs.map((device, idx) => ({
          value: device.deviceId,
          label: device.label || t('voice.outputFallbackName', { index: idx + 1 }),
        })),
      ];

  return createPortal(
    <div
      ref={popoverRef}
      role="dialog"
      aria-label={isInput ? t('voice.configureInput') : t('voice.configureOutput')}
      className={`voice-quick-popover${presence.closing ? ' dropdown-closing' : ''}`}
      inert={presence.closing || undefined}
      style={position}
    >
      <div className="voice-quick-popover-header">
        {isInput ? <Mic size={15} aria-hidden="true" /> : <Headphones size={15} aria-hidden="true" />}
        <span>{isInput ? t('voice.inputDeviceLabel') : t('voice.outputDeviceLabel')}</span>
      </div>
      <div className="voice-quick-popover-body">
        <Select
          value={isInput ? inputDeviceId : outputDeviceId}
          options={options}
          onValueChange={(value) => {
            if (isInput) onSelectInput(value);
            else onSelectOutput(value);
          }}
        />
      </div>
    </div>,
    document.body,
  );
};
