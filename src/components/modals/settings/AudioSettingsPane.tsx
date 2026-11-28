import React from 'react';
import { t } from '../../../i18n';
import { useLocale } from '../../../hooks/useLocale';
import { soundEffects, SOUND_EVENTS, type SoundEvent } from '../../../ui/sound_effects';

const SOUND_LABELS: Record<SoundEvent, string> = {
  get appStart() {
    return t('sound.appStart');
  },
  get appStop() {
    return t('sound.appStop');
  },
  get message() {
    return t('message.c53540ce0e08');
  },
  get userJoin() {
    return t('message.61593d3f4699');
  },
  get userLeave() {
    return t('message.49d982c54975');
  },
  get screenShareStart() {
    return t('message.ea5c1b034cf4');
  },
  get screenShareStop() {
    return t('message.89eca8829730');
  },
  get watchStreamStart() {
    return t('message.06e5a94f9aec');
  },
  get watchStreamStop() {
    return t('message.470b862fbd07');
  },
  get voiceMute() {
    return t('sound.voiceMute');
  },
  get voiceUnmute() {
    return t('sound.voiceUnmute');
  },
  get voiceDeafen() {
    return t('sound.voiceDeafen');
  },
  get voiceUndeafen() {
    return t('sound.voiceUndeafen');
  },
};

interface AudioSettingsPaneProps {
  sfxEnabled: boolean;
  onSfxEnabledChange: (enabled: boolean) => void;
  sfxVolume: number;
  onSfxVolumeChange: (volume: number) => void;
  soundEvents: Record<SoundEvent, boolean>;
  onSoundEventChange: (event: SoundEvent, enabled: boolean) => void;
}

export const AudioSettingsPane: React.FC<AudioSettingsPaneProps> = ({
  sfxEnabled,
  onSfxEnabledChange,
  sfxVolume,
  onSfxVolumeChange,
  soundEvents,
  onSoundEventChange,
}) => {
  useLocale();

  return (
    <div className="settings-tab-pane active" id="settings-pane-audio">
      <div className="settings-pane-header">
        <h3 className="settings-pane-title">{t('message.a11f1b879793')}</h3>
        <p className="settings-pane-desc">{t('message.280e594ece53')}</p>
      </div>

      <div className="settings-row">
        <label className="settings-switch-row" htmlFor="settings-check-sfx-enabled">
          <div className="settings-switch-label-group">
            <span className="settings-switch-title">{t('message.6df7357b9eee')}</span>
            <span className="settings-switch-subtitle">{t('message.b10e15979020')}</span>
          </div>
          <div className="modern-switch">
            <input
              autoComplete="off"
              type="checkbox"
              id="settings-check-sfx-enabled"
              checked={sfxEnabled}
              onChange={(e) => onSfxEnabledChange(e.target.checked)}
            />
            <span className="switch-slider"></span>
          </div>
        </label>
      </div>

      <div className="settings-row" id="settings-sfx-volume-row">
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            marginBottom: '6px',
          }}
        >
          <label className="settings-label" htmlFor="settings-slider-sfx-volume" style={{ marginBottom: 0 }}>
            {t('common.volumeLabel')}
          </label>
          <span
            id="settings-sfx-volume-label"
            style={{
              fontSize: '13px',
              fontWeight: 700,
              fontFamily: 'var(--font-mono)',
              color: 'var(--accent-color)',
            }}
          >
            {sfxVolume}%
          </span>
        </div>
        <div className="settings-slider-container">
          <input
            autoComplete="off"
            type="range"
            id="settings-slider-sfx-volume"
            min="0"
            max="100"
            value={sfxVolume}
            className="settings-slider-input"
            onChange={(e) => onSfxVolumeChange(parseInt(e.target.value, 10))}
          />
        </div>
      </div>

      <div className="settings-sound-events">
        {SOUND_EVENTS.map((event) => (
          <div className="settings-sound-event" key={event}>
            <label className="settings-switch-row" htmlFor={`settings-sound-${event}`}>
              <span className="settings-switch-title">{SOUND_LABELS[event]}</span>
              <div className="modern-switch">
                <input
                  autoComplete="off"
                  type="checkbox"
                  id={`settings-sound-${event}`}
                  checked={soundEvents[event]}
                  disabled={!sfxEnabled}
                  onChange={(e) => onSoundEventChange(event, e.target.checked)}
                />
                <span className="switch-slider" />
              </div>
            </label>
            <button
              type="button"
              className="btn btn-sm btn-outline"
              aria-label={t('message.a93982492cdc', { v0: SOUND_LABELS[event] })}
              onClick={() => soundEffects.preview(event, sfxVolume / 100)}
            >
              {t('message.76a30e43448f')}
            </button>
          </div>
        ))}
      </div>
    </div>
  );
};
