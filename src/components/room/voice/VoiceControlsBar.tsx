import React, { useCallback, useState } from 'react';
import { t } from '../../../i18n';
import { useLocale } from '../../../hooks/useLocale';
import { useRoom } from '../../../hooks/useRoom';
import { roomService } from '../../../services/room_service';
import { AppIcon } from '../../common/AppIcon';
import { Tooltip } from '../../common/overlays/Tooltip';
import { VoiceQuickPopover } from './VoiceQuickPopover';

export const VoiceControlsBar: React.FC = () => {
  useLocale();
  const { voiceMicMuted, voiceDeafened, isLocalSpeaking } = useRoom();
  const [popover, setPopover] = useState<{ panel: 'input' | 'output'; anchorEl: HTMLElement } | null>(null);

  const isMuted = voiceMicMuted ?? true;
  const isDeafened = Boolean(voiceDeafened);

  const closePopover = useCallback(() => {
    setPopover(null);
  }, []);

  const togglePopover = (panel: 'input' | 'output', target: HTMLElement) => {
    setPopover((current) => {
      if (current && current.panel === panel && current.anchorEl === target) {
        return null;
      }
      return { panel, anchorEl: target };
    });
  };

  return (
    <div className="voice-controls-bar" role="group" aria-label={t('voice.controlsGroupAria')}>
      <div className="voice-control-split">
        <Tooltip content={isMuted ? t('voice.unmuteMic') : t('voice.muteMic')}>
          <button
            type="button"
            id="btn-voice-mute"
            className={`room-dock-btn ${isMuted ? 'is-muted' : ''} ${isLocalSpeaking && !isMuted ? 'is-speaking' : ''}`}
            aria-pressed={isMuted}
            aria-label={isMuted ? t('voice.unmuteMic') : t('voice.muteMic')}
            onClick={() => void roomService.voice.toggleVoiceMute?.()}
          >
            <AppIcon name={isMuted ? 'microphone-off' : 'microphone'} size={18} />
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
        <Tooltip content={isDeafened ? t('voice.undeafen') : t('voice.deafen')}>
          <button
            type="button"
            id="btn-voice-deafen"
            className={`room-dock-btn ${isDeafened ? 'is-deafened' : ''}`}
            aria-pressed={isDeafened}
            aria-label={isDeafened ? t('voice.undeafen') : t('voice.deafen')}
            onClick={() => roomService.voice.toggleVoiceDeafen?.()}
          >
            <AppIcon name={isDeafened ? 'headset-off' : 'headset'} size={18} />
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

      <VoiceQuickPopover panel={popover?.panel ?? null} anchorEl={popover?.anchorEl ?? null} onClose={closePopover} />
    </div>
  );
};
