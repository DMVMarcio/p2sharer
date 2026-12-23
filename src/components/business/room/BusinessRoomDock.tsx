import { t } from '../../../i18n';
import { useLocale } from '../../../hooks/useLocale';
import { Camera, Captions, CircleDot, VideoOff, type LucideIcon } from 'lucide-react';
import React from 'react';
import { useModal } from '../../../hooks/useModal';
import type { BusinessCaptureState } from '../../../services/business_media_transport';
import type { BusinessCaptureKind } from '../../../services/business_workspace';
import { AppIcon } from '../../common/AppIcon';
import { Tooltip } from '../../common/overlays/Tooltip';
import type { BusinessRoomDevice } from './useBusinessRoom';

interface BusinessRoomDockProps {
  devices: Record<BusinessRoomDevice, boolean>;
  isLocalSpeaking?: boolean;
  appsAvailable: boolean;
  /** Kinds this person may start; empty for participants without permission. */
  captureKinds: BusinessCaptureKind[];
  capture: BusinessCaptureState;
  busyCapture: BusinessCaptureKind | null;
  onToggleDevice: (device: BusinessRoomDevice, enabled: boolean) => void;
  onToggleCapture: (kind: BusinessCaptureKind, action: 'start' | 'stop') => void;
  onLeave: () => void;
}

const CAPTURE_LABELS: Record<BusinessCaptureKind, { start: string; stop: string; icon: LucideIcon }> = {
  recording: { start: 'business.room.record', stop: 'business.room.stopRecord', icon: CircleDot },
  transcription: { start: 'business.room.transcribe', stop: 'business.room.stopTranscribe', icon: Captions },
};

/** Official P2Sharer room dock geometry and icon set adapted for server-hosted Business rooms. */
export const BusinessRoomDock: React.FC<BusinessRoomDockProps> = ({
  devices,
  isLocalSpeaking = false,
  appsAvailable,
  captureKinds,
  capture,
  busyCapture,
  onToggleDevice,
  onToggleCapture,
  onLeave,
}) => {
  useLocale();
  const { openModal } = useModal();
  const { mic, camera, screen } = devices;
  const isSending = mic || camera || screen || capture.recording || capture.transcription;

  return (
    <div className={`room-dock-shell${isSending ? ' is-sending' : ''}`}>
      <nav className="room-dock" aria-label={t('voice.controlsGroupAria')}>
        <div className="room-dock-section">
          <Tooltip content={t(mic ? 'business.room.micOff' : 'business.room.micOn')}>
            <button
              type="button"
              id="btn-voice-mute"
              className={`room-dock-btn ${mic ? '' : 'is-muted'} ${isLocalSpeaking && mic ? 'is-speaking' : ''}`}
              aria-pressed={!mic}
              aria-label={t(mic ? 'business.room.micOff' : 'business.room.micOn')}
              onClick={() => onToggleDevice('mic', !mic)}
            >
              <AppIcon name={mic ? 'microphone' : 'microphone-off'} size={18} />
            </button>
          </Tooltip>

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
        </div>

        <div className="room-dock-section">
          <Tooltip content={t(screen ? 'business.room.stopShare' : 'business.room.share')}>
            <button
              type="button"
              id="btn-toggle-share-screen"
              className={`room-dock-btn ${screen ? 'is-active' : ''}`}
              aria-pressed={screen}
              aria-label={t(screen ? 'business.room.stopShare' : 'business.room.share')}
              onClick={() => onToggleDevice('screen', !screen)}
            >
              <AppIcon name="device-pc" size={18} />
              <span className={`stream-sharing-indicator ${screen ? 'active' : ''}`} />
            </button>
          </Tooltip>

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
