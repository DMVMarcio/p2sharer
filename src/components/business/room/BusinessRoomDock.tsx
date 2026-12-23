import { t } from '../../../i18n';
import { useLocale } from '../../../hooks/useLocale';
import {
  AppWindow,
  Captions,
  CircleDot,
  Mic,
  MicOff,
  MonitorUp,
  PhoneOff,
  Video,
  VideoOff,
  type LucideIcon,
} from 'lucide-react';
import React from 'react';
import { useModal } from '../../../hooks/useModal';
import type { BusinessCaptureState } from '../../../services/business_media_transport';
import type { BusinessCaptureKind } from '../../../services/business_workspace';
import { TooltipButton } from '../../common/overlays/TooltipButton';
import type { BusinessRoomDevice } from './useBusinessRoom';

interface BusinessRoomDockProps {
  devices: Record<BusinessRoomDevice, boolean>;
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

export const BusinessRoomDock: React.FC<BusinessRoomDockProps> = ({
  devices,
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

  return (
    <div className="room-dock-shell is-sending">
      <div className="room-dock" role="toolbar">
        <div className="room-dock-section">
          <TooltipButton
            tooltip={t(mic ? 'business.room.micOff' : 'business.room.micOn')}
            className={`room-dock-btn${mic ? ' is-active' : ' is-muted'}`}
            onClick={() => onToggleDevice('mic', !mic)}
          >
            {mic ? <Mic size={18} /> : <MicOff size={18} />}
          </TooltipButton>
          <TooltipButton
            tooltip={t(camera ? 'business.room.camOff' : 'business.room.camOn')}
            className={`room-dock-btn${camera ? ' is-active' : ''}`}
            onClick={() => onToggleDevice('camera', !camera)}
          >
            {camera ? <Video size={18} /> : <VideoOff size={18} />}
          </TooltipButton>
          <TooltipButton
            tooltip={t(screen ? 'business.room.stopShare' : 'business.room.share')}
            className={`room-dock-btn${screen ? ' is-active' : ''}`}
            onClick={() => onToggleDevice('screen', !screen)}
          >
            <MonitorUp size={18} />
          </TooltipButton>
        </div>

        {(appsAvailable || captureKinds.length > 0) && (
          <div className="room-dock-section">
            {appsAvailable && (
              <TooltipButton
                tooltip={t('message.791e1b0c7eaf')}
                className="room-dock-btn"
                onClick={() => openModal('apps')}
              >
                <AppWindow size={18} />
              </TooltipButton>
            )}
            {captureKinds.map((kind) => {
              const { start, stop, icon: Icon } = CAPTURE_LABELS[kind];
              const running = capture[kind];
              return (
                <TooltipButton
                  key={kind}
                  tooltip={t(running ? stop : start)}
                  aria-pressed={running}
                  disabled={busyCapture !== null}
                  className={`room-dock-btn${running ? ' is-active' : ''}`}
                  onClick={() => onToggleCapture(kind, running ? 'stop' : 'start')}
                >
                  <Icon size={18} />
                </TooltipButton>
              );
            })}
          </div>
        )}

        <div className="room-dock-section">
          <TooltipButton tooltip={t('business.room.leave')} className="room-dock-btn is-leave" onClick={onLeave}>
            <PhoneOff size={18} />
          </TooltipButton>
        </div>
      </div>
    </div>
  );
};
