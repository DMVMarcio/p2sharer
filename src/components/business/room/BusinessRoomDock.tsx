import { isTauri } from '@tauri-apps/api/core';
import { t } from '../../../i18n';
import { useLocale } from '../../../hooks/useLocale';
import { Camera, Captions, CircleDot, Square, VideoOff, type LucideIcon } from 'lucide-react';
import React, { useCallback, useState } from 'react';
import { stateStore } from '../../../core/state_store';
import { useModal } from '../../../hooks/useModal';
import type { BusinessCaptureState } from '../../../services/business_media_transport';
import type { BusinessCaptureKind } from '../../../services/business_workspace';
import { AppIcon } from '../../common/AppIcon';
import { Tooltip } from '../../common/overlays/Tooltip';
import { BusinessVoicePopover } from './BusinessVoicePopover';
import type { BusinessRoomDevice } from './useBusinessRoom';

interface BusinessRoomDockProps {
  devices: Record<BusinessRoomDevice, boolean>;
  deafened: boolean;
  isLocalSpeaking?: boolean;
  inputDeviceId: string;
  outputDeviceId: string;
  appsAvailable: boolean;
  /** Kinds this person may start; empty for participants without permission. */
  captureKinds: BusinessCaptureKind[];
  capture: BusinessCaptureState;
  busyCapture: BusinessCaptureKind | null;
  onToggleDevice: (device: BusinessRoomDevice, enabled: boolean) => void;
  onToggleDeafened: () => void;
  onSelectInput: (deviceId: string) => void;
  onSelectOutput: (deviceId: string) => void;
  onToggleCapture: (kind: BusinessCaptureKind, action: 'start' | 'stop') => void;
  onLeave: () => void;
}

const CAPTURE_LABELS: Record<BusinessCaptureKind, { start: string; stop: string; icon: LucideIcon }> = {
  recording: { start: 'business.room.record', stop: 'business.room.stopRecord', icon: CircleDot },
  transcription: { start: 'business.room.transcribe', stop: 'business.room.stopTranscribe', icon: Captions },
};

/** Official P2Sharer room dock with VoiceControlsBar, ScreenPickerModal, AudioFilterModal, and Business actions. */
export const BusinessRoomDock: React.FC<BusinessRoomDockProps> = ({
  devices,
  deafened,
  isLocalSpeaking = false,
  inputDeviceId,
  outputDeviceId,
  appsAvailable,
  captureKinds,
  capture,
  busyCapture,
  onToggleDevice,
  onToggleDeafened,
  onSelectInput,
  onSelectOutput,
  onToggleCapture,
  onLeave,
}) => {
  useLocale();
  const { openModal } = useModal();
  const [popover, setPopover] = useState<{ panel: 'input' | 'output'; anchorEl: HTMLElement } | null>(null);
  const { mic, camera, screen } = devices;
  const isBroadcasting = screen || camera;
  const isSending = isBroadcasting || mic || deafened || capture.recording || capture.transcription;
  const native = isTauri();

  const closePopover = useCallback(() => setPopover(null), []);

  const togglePopover = (panel: 'input' | 'output', target: HTMLElement) => {
    setPopover((current) => {
      if (current && current.panel === panel && current.anchorEl === target) return null;
      return { panel, anchorEl: target };
    });
  };

  const openScreenPicker = () => {
    stateStore.set((state) => {
      state.editingStreamId = null;
    });
    openModal('screenPicker');
  };

  const handleScreenButton = () => {
    if (native) {
      openScreenPicker();
    } else {
      onToggleDevice('screen', !screen);
    }
  };

  const handleStopBroadcast = () => {
    if (screen) onToggleDevice('screen', false);
    if (camera) onToggleDevice('camera', false);
  };

  return (
    <div className={`room-dock-shell${isSending ? ' is-sending' : ''}`}>
      <nav className="room-dock" aria-label={t('voice.controlsGroupAria')}>
        {/* Section 1: Official VoiceControlsBar layout (Mic + Chevron, Deafen + Chevron) */}
        <div className="room-dock-section">
          <div className="voice-controls-bar" role="group" aria-label={t('voice.controlsGroupAria')}>
            <div className="voice-control-split">
              <Tooltip content={t(mic ? 'voice.muteMic' : 'voice.unmuteMic')}>
                <button
                  type="button"
                  id="btn-voice-mute"
                  className={`room-dock-btn ${mic ? '' : 'is-muted'} ${isLocalSpeaking && mic ? 'is-speaking' : ''}`}
                  aria-pressed={!mic}
                  aria-label={t(mic ? 'voice.muteMic' : 'voice.unmuteMic')}
                  onClick={() => onToggleDevice('mic', !mic)}
                >
                  <AppIcon name={mic ? 'microphone' : 'microphone-off'} size={18} />
                </button>
              </Tooltip>
              <Tooltip content={t('voice.configureInput')}>
                <button
                  type="button"
                  id="btn-voice-input-config"
                  className={`room-dock-chevron${popover?.panel === 'input' ? ' active' : ''}`}
                  aria-label={t('voice.configureInput')}
                  aria-haspopup="dialog"
                  aria-expanded={popover?.panel === 'input'}
                  onClick={(event) => togglePopover('input', event.currentTarget)}
                >
                  <AppIcon name="chevron-down" size={12} />
                </button>
              </Tooltip>
            </div>

            <div className="voice-control-split">
              <Tooltip content={t(deafened ? 'voice.undeafen' : 'voice.deafen')}>
                <button
                  type="button"
                  id="btn-voice-deafen"
                  className={`room-dock-btn ${deafened ? 'is-deafened' : ''}`}
                  aria-pressed={deafened}
                  aria-label={t(deafened ? 'voice.undeafen' : 'voice.deafen')}
                  onClick={onToggleDeafened}
                >
                  <AppIcon name={deafened ? 'headset-off' : 'headset'} size={18} />
                </button>
              </Tooltip>
              <Tooltip content={t('voice.configureOutput')}>
                <button
                  type="button"
                  id="btn-voice-output-config"
                  className={`room-dock-chevron${popover?.panel === 'output' ? ' active' : ''}`}
                  aria-label={t('voice.configureOutput')}
                  aria-haspopup="dialog"
                  aria-expanded={popover?.panel === 'output'}
                  onClick={(event) => togglePopover('output', event.currentTarget)}
                >
                  <AppIcon name="chevron-down" size={12} />
                </button>
              </Tooltip>
            </div>
          </div>

          <BusinessVoicePopover
            panel={popover?.panel ?? null}
            anchorEl={popover?.anchorEl ?? null}
            inputDeviceId={inputDeviceId}
            outputDeviceId={outputDeviceId}
            onSelectInput={onSelectInput}
            onSelectOutput={onSelectOutput}
            onClose={closePopover}
          />
        </div>

        {/* Section 2: Transmission (ScreenPicker / Camera), WASAPI Audio Filter, Apps, Capture */}
        <div className="room-dock-section">
          <Tooltip content={t(camera ? 'business.room.camOff' : 'business.room.camOn')}>
            <button
              type="button"
              className={`room-dock-btn ${camera ? 'is-active' : ''}`}
              aria-pressed={camera}
              aria-label={t(camera ? 'business.room.camOff' : 'business.room.camOn')}
              onClick={() => onToggleDevice('camera', !camera)}
            >
              {camera ? <Camera size={18} aria-hidden="true" /> : <VideoOff size={18} aria-hidden="true" />}
            </button>
          </Tooltip>

          <Tooltip content={isBroadcasting ? t('message.491c33633da0') : t('message.725623b9ce22')}>
            <button
              type="button"
              id="btn-toggle-share-screen"
              className={`room-dock-btn ${screen ? 'is-active' : ''}`}
              aria-pressed={screen}
              aria-label={isBroadcasting ? t('message.491c33633da0') : t('message.85344dae041c')}
              onClick={handleScreenButton}
            >
              <AppIcon name="device-pc" size={18} />
              <span className={`stream-sharing-indicator ${screen ? 'active' : ''}`} />
            </button>
          </Tooltip>

          {isBroadcasting && (
            <Tooltip content={t('message.6ef17b51fd93')}>
              <button
                type="button"
                id="btn-stop-transmission"
                className="room-dock-btn is-danger"
                aria-label={t('message.6ef17b51fd93')}
                onClick={handleStopBroadcast}
              >
                <Square size={15} fill="currentColor" aria-hidden="true" />
              </button>
            </Tooltip>
          )}

          {native && (
            <Tooltip content={t('message.44d9ce86bda1')}>
              <button
                type="button"
                id="btn-open-audio-filter"
                className="room-dock-btn"
                aria-label={t('message.44d9ce86bda1')}
                onClick={() => openModal('audioFilter')}
              >
                <AppIcon name="speech-to-film" size={18} />
              </button>
            </Tooltip>
          )}

          {appsAvailable && (
            <Tooltip content={t('message.88aff1752712')}>
              <button
                type="button"
                className="room-dock-btn"
                aria-label={t('message.7679ca8f8a85')}
                onClick={() => openModal('apps')}
              >
                <AppIcon name="dashboard" size={18} />
              </button>
            </Tooltip>
          )}

          {captureKinds.map((kind) => {
            const { start, stop, icon: Icon } = CAPTURE_LABELS[kind];
            const running = capture[kind];
            return (
              <Tooltip key={kind} content={t(running ? stop : start)}>
                <button
                  type="button"
                  aria-pressed={running}
                  aria-label={t(running ? stop : start)}
                  disabled={busyCapture !== null}
                  className={`room-dock-btn${running ? ' is-active' : ''}`}
                  onClick={() => onToggleCapture(kind, running ? 'stop' : 'start')}
                >
                  <Icon size={18} aria-hidden="true" />
                </button>
              </Tooltip>
            );
          })}
        </div>

        {/* Section 3: Leave Room */}
        <div className="room-dock-section">
          <Tooltip content={t('message.7b7b91d7fe87')}>
            <button
              type="button"
              id="btn-leave-room"
              className="room-dock-btn is-leave"
              aria-label={t('message.7b7b91d7fe87')}
              onClick={onLeave}
            >
              <AppIcon name="sign-out" size={18} />
            </button>
          </Tooltip>
        </div>
      </nav>
    </div>
  );
};
