import React, { useRef, useState } from 'react';
import { isTauri } from '@tauri-apps/api/core';
import { t } from '../../../i18n';
import { useLocale } from '../../../hooks/useLocale';
import { useContentPresence } from '../../../hooks/presence/useContentPresence';
import { Select } from '../../common/inputs/Select';
import { PerformanceDiagnosticsPanel } from '../../common/diagnostics/PerformanceDiagnosticsPanel';
import { stateStore } from '../../../core/state_store';
import { formatFrameRate } from '../../../core/media/media_streams';
import { streamDrawingLimit, STREAM_DRAWING_MAX } from '../../../core/stream/stream_pointer';
import type {
  EncoderPreference,
  NativeEncoderSupport,
  VideoCodecPreference,
} from '../../../core/media/encoder_preferences';

interface StreamSettingsPaneProps {
  rememberTransmissionSettings: boolean;
  onRememberTransmissionSettingsChange: (enabled: boolean) => void;
  defaultRes: string;
  onDefaultResChange: (res: string) => void;
  defaultFps: string;
  onDefaultFpsChange: (fps: string) => void;
  defaultBitrate: string;
  onDefaultBitrateChange: (bitrate: string) => void;
  defaultQuality: string;
  onDefaultQualityChange: (quality: string) => void;
  defaultCursor: boolean;
  onDefaultCursorChange: (enabled: boolean) => void;
  participantCursors: boolean;
  onParticipantCursorsChange: (enabled: boolean) => void;
  participantDrawings: boolean;
  onParticipantDrawingsChange: (enabled: boolean) => void;
  participantPings: boolean;
  onParticipantPingsChange: (enabled: boolean) => void;
  drawingLimit: number;
  onDrawingLimitChange: (limit: number) => void;
  encoder: EncoderPreference;
  onEncoderChange: (encoder: EncoderPreference) => void;
  encoderSupport: NativeEncoderSupport | null;
  encoderProbeDone: boolean;
  videoCodec: VideoCodecPreference;
  onVideoCodecChange: (codec: VideoCodecPreference) => void;
  windowDxgiFallback: boolean;
  onWindowDxgiFallbackChange: (enabled: boolean) => void;
}

export const StreamSettingsPane: React.FC<StreamSettingsPaneProps> = ({
  rememberTransmissionSettings,
  onRememberTransmissionSettingsChange,
  defaultRes,
  onDefaultResChange,
  defaultFps,
  onDefaultFpsChange,
  defaultBitrate,
  onDefaultBitrateChange,
  defaultQuality,
  onDefaultQualityChange,
  defaultCursor,
  onDefaultCursorChange,
  participantCursors,
  onParticipantCursorsChange,
  participantDrawings,
  onParticipantDrawingsChange,
  participantPings,
  onParticipantPingsChange,
  drawingLimit,
  onDrawingLimitChange,
  encoder,
  onEncoderChange,
  encoderSupport,
  encoderProbeDone,
  videoCodec,
  onVideoCodecChange,
  windowDxgiFallback,
  onWindowDxgiFallbackChange,
}) => {
  useLocale();
  const [streamOptionsTab, setStreamOptionsTab] = useState<'advanced' | 'pointing'>('advanced');
  const optionsPresence = useContentPresence(streamOptionsTab);
  const streamOptionRefs = useRef<Partial<Record<'advanced' | 'pointing', HTMLButtonElement>>>({});

  return (
    <div className="settings-tab-pane active" id="settings-pane-stream">
      <div className="settings-pane-header">
        <h3 className="settings-pane-title">{t('message.ff7b5832d9e8')}</h3>
        <p className="settings-pane-desc">{t('message.b1d138672f98')}</p>
      </div>

      {isTauri() && (
        <label className="settings-switch-row" htmlFor="settings-remember-transmission">
          <div className="settings-switch-label-group">
            <span className="settings-switch-title">{t('message.fc0ae2308590')}</span>
            <span className="settings-switch-subtitle">{t('message.90555aabe768')}</span>
          </div>
          <div className="modern-switch">
            <input
              autoComplete="off"
              type="checkbox"
              id="settings-remember-transmission"
              checked={rememberTransmissionSettings}
              onChange={(event) => onRememberTransmissionSettingsChange(event.target.checked)}
            />
            <span className="switch-slider" />
          </div>
        </label>
      )}

      <div className="settings-row-grid">
        <div className="settings-col">
          <label className="settings-label" htmlFor="settings-default-resolution">
            {t('message.89cda7dbc708')}
          </label>
          <Select
            id="settings-default-resolution"
            className="select-input-sm"
            value={defaultRes}
            onValueChange={(value) => {
              onDefaultResChange(value);
              onDefaultBitrateChange(String(stateStore.getDefaultBitrateForResolution(value)));
            }}
            options={[
              ...(!['4k', '1440p', '1080p', '720p', '480p', '360p'].includes(defaultRes)
                ? [
                    {
                      value: defaultRes,
                      get label() {
                        return t('message.d935ef3eb315', { v0: defaultRes });
                      },
                    },
                  ]
                : []),
              { value: '4k', label: '4K (3840x2160)' },
              { value: '1440p', label: '1440p 2K' },
              { value: '1080p', label: '1080p Full HD' },
              { value: '720p', label: '720p HD' },
              { value: '480p', label: '480p SD' },
              {
                value: '360p',
                get label() {
                  return t('message.7e20ddcbeb68');
                },
              },
            ]}
          />
        </div>

        <div className="settings-col">
          <label className="settings-label" htmlFor="settings-default-fps">
            {t('message.d4b20c1d2e76')}
          </label>
          <Select
            id="settings-default-fps"
            className="select-input-sm"
            value={defaultFps}
            onValueChange={onDefaultFpsChange}
            options={[
              ...(!['120', '60', '30', '15'].includes(defaultFps)
                ? [
                    {
                      value: defaultFps,
                      get label() {
                        return t('message.d6a871b4aca9', { v0: formatFrameRate(Number(defaultFps)) });
                      },
                    },
                  ]
                : []),
              { value: '120', label: '120 FPS' },
              { value: '60', label: '60 FPS' },
              { value: '30', label: '30 FPS' },
              { value: '15', label: '15 FPS' },
            ]}
          />
        </div>

        <div className="settings-col">
          <label className="settings-label" htmlFor="settings-default-bitrate">
            {t('message.1ab0b9ee51f6')}
          </label>
          <Select
            id="settings-default-bitrate"
            className="select-input-sm"
            value={defaultBitrate}
            onValueChange={onDefaultBitrateChange}
            options={[
              {
                value: '35000',
                get label() {
                  return t('message.f42ed6bc24b2');
                },
              },
              {
                value: '25000',
                get label() {
                  return t('message.cb779830263e');
                },
              },
              {
                value: '15000',
                get label() {
                  return t('message.f92750a3986c');
                },
              },
              {
                value: '8000',
                get label() {
                  return t('message.f1deac202d7a');
                },
              },
              { value: '3000', label: '3 Mbps' },
              { value: '1000', label: '1 Mbps' },
            ]}
          />
        </div>

        {isTauri() && (
          <div className="settings-col">
            <label className="settings-label" htmlFor="settings-default-quality">
              {t('message.c3d090c6e04f')}
            </label>
            <Select
              id="settings-default-quality"
              className="select-input-sm"
              value={defaultQuality}
              onValueChange={onDefaultQualityChange}
              options={[
                {
                  value: '95',
                  get label() {
                    return t('message.f11b8650575e');
                  },
                },
                {
                  value: '90',
                  get label() {
                    return t('message.41bd9b5558ed');
                  },
                },
                {
                  value: '85',
                  get label() {
                    return t('message.0254f0dbf2af');
                  },
                },
                {
                  value: '75',
                  get label() {
                    return t('message.9df00552db6a');
                  },
                },
              ]}
            />
          </div>
        )}
      </div>

      {isTauri() && (
        <div className="settings-row">
          <div className="sidebar-tabs settings-subtabs" role="tablist" aria-label={t('message.f45b43b042cf')}>
            {(['advanced', 'pointing'] as const).map((tab) => (
              <button
                key={tab}
                type="button"
                ref={(element) => {
                  if (element) streamOptionRefs.current[tab] = element;
                  else delete streamOptionRefs.current[tab];
                }}
                className={`tab-btn ${streamOptionsTab === tab ? 'active' : ''}`}
                role="tab"
                id={`stream-options-${tab}`}
                aria-selected={streamOptionsTab === tab}
                aria-controls={`stream-options-panel-${tab}`}
                tabIndex={streamOptionsTab === tab ? 0 : -1}
                onClick={() => setStreamOptionsTab(tab)}
                onKeyDown={(event) => {
                  if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) {
                    event.preventDefault();
                    const next =
                      event.key === 'Home'
                        ? 'advanced'
                        : event.key === 'End'
                          ? 'pointing'
                          : tab === 'pointing'
                            ? 'advanced'
                            : 'pointing';
                    setStreamOptionsTab(next);
                    streamOptionRefs.current[next]?.focus();
                  }
                }}
              >
                {tab === 'pointing' ? t('message.fc4d44253740') : t('message.5427a20ed7f7')}
              </button>
            ))}
          </div>
          {optionsPresence.value === 'pointing' && (
            <div
              key={optionsPresence.value}
              className={`settings-row settings-options-panel content-transition ${optionsPresence.closing ? 'content-exiting' : ''}`}
              inert={optionsPresence.closing || undefined}
              aria-hidden={optionsPresence.closing || undefined}
              role="tabpanel"
              id="stream-options-panel-pointing"
              aria-labelledby="stream-options-pointing"
            >
              {[
                {
                  id: 'participant-cursors',
                  get label() {
                    return t('message.0cdd1ad3fe1c');
                  },
                  description: t('message.6052f362cfdc'),
                  checked: participantCursors,
                  change: onParticipantCursorsChange,
                },
                {
                  id: 'participant-drawings',
                  get label() {
                    return t('message.cda3e4551d5a');
                  },
                  description: t('message.2254b260a6cc'),
                  checked: participantDrawings,
                  change: onParticipantDrawingsChange,
                },
                {
                  id: 'participant-pings',
                  get label() {
                    return t('message.ee4c7260df68');
                  },
                  description: t('message.865d9327256a'),
                  checked: participantPings,
                  change: onParticipantPingsChange,
                },
              ].map((option) => (
                <label className="settings-switch-row" htmlFor={option.id} key={option.id}>
                  <div className="settings-switch-label-group">
                    <span className="settings-switch-title">{option.label}</span>
                    <span className="settings-switch-subtitle">{option.description}</span>
                  </div>
                  <div className="modern-switch">
                    <input
                      autoComplete="off"
                      type="checkbox"
                      id={option.id}
                      checked={option.checked}
                      disabled={option.id !== 'participant-cursors' && !participantCursors}
                      onChange={(event) => option.change(event.target.checked)}
                    />
                    <span className="switch-slider" />
                  </div>
                </label>
              ))}
              <div className="settings-row">
                <label className="settings-label" htmlFor="settings-drawing-limit">
                  {t('message.0156c3e1a240')} <output>{drawingLimit}</output>
                </label>
                <div className="settings-slider-container">
                  <input
                    autoComplete="off"
                    type="range"
                    id="settings-drawing-limit"
                    min={1}
                    max={STREAM_DRAWING_MAX}
                    step={1}
                    className="settings-slider-input"
                    value={drawingLimit}
                    disabled={!participantCursors || !participantDrawings}
                    onChange={(event) => onDrawingLimitChange(streamDrawingLimit(Number(event.target.value)))}
                  />
                </div>
              </div>
            </div>
          )}
          {optionsPresence.value === 'advanced' && (
            <div
              key={optionsPresence.value}
              className={`settings-row settings-options-panel content-transition ${optionsPresence.closing ? 'content-exiting' : ''}`}
              inert={optionsPresence.closing || undefined}
              aria-hidden={optionsPresence.closing || undefined}
              role="tabpanel"
              id="stream-options-panel-advanced"
              aria-labelledby="stream-options-advanced"
            >
              <div className="settings-row">
                <label className="settings-label" htmlFor="settings-video-encoder">
                  {t('message.e13520183b92')}
                </label>
                <Select
                  id="settings-video-encoder"
                  className="select-input-sm"
                  value={encoder}
                  disabled={!isTauri() || !encoderProbeDone}
                  onValueChange={(value) => onEncoderChange(value as EncoderPreference)}
                  options={[
                    {
                      value: 'auto',
                      get label() {
                        return t('message.2e0fd9488d50');
                      },
                    },
                    {
                      value: 'generic',
                      get label() {
                        return t('message.f574fa78f3a3');
                      },
                    },
                    ...(encoderSupport?.driver_api_available ? [{ value: 'nvenc', label: 'NVIDIA NVENC' }] : []),
                  ]}
                />
              </div>
              {(encoderSupport?.supported_codecs?.includes('hevc') ||
                encoderSupport?.supported_codecs?.includes('av1')) && (
                <div className="settings-row">
                  <label className="settings-label" htmlFor="settings-video-codec">
                    {t('settings.videoCodecLabel')}
                  </label>
                  <Select
                    id="settings-video-codec"
                    className="select-input-sm"
                    value={videoCodec}
                    disabled={!isTauri() || !encoderProbeDone}
                    onValueChange={(value) => onVideoCodecChange(value as VideoCodecPreference)}
                    options={[
                      { value: 'auto', label: t('settings.videoCodecAuto') },
                      { value: 'h264', label: t('settings.videoCodecH264') },
                      ...(encoderSupport?.supported_codecs?.includes('hevc')
                        ? [{ value: 'hevc', label: 'H.265 / HEVC' }]
                        : []),
                      ...(encoderSupport?.supported_codecs?.includes('av1') ? [{ value: 'av1', label: 'AV1' }] : []),
                    ]}
                  />
                </div>
              )}
              <label className="settings-switch-row" htmlFor="settings-check-cursor">
                <div className="settings-switch-label-group">
                  <span className="settings-switch-title">{t('message.dc0fc785c2e0')}</span>
                  <span className="settings-switch-subtitle">{t('message.792b3073212b')}</span>
                </div>
                <div className="modern-switch">
                  <input
                    autoComplete="off"
                    type="checkbox"
                    id="settings-check-cursor"
                    checked={defaultCursor}
                    onChange={(e) => onDefaultCursorChange(e.target.checked)}
                  />
                  <span className="switch-slider"></span>
                </div>
              </label>
              {encoderSupport?.window_dxgi_fallback_eligible && (
                <label className="settings-switch-row" htmlFor="settings-window-dxgi-fallback">
                  <div className="settings-switch-label-group">
                    <span className="settings-switch-title">{t('settings.windowDxgiFallbackTitle')}</span>
                    <span className="settings-switch-subtitle">{t('settings.windowDxgiFallbackHint')}</span>
                  </div>
                  <div className="modern-switch">
                    <input
                      autoComplete="off"
                      type="checkbox"
                      id="settings-window-dxgi-fallback"
                      checked={windowDxgiFallback}
                      onChange={(e) => onWindowDxgiFallbackChange(e.target.checked)}
                    />
                    <span className="switch-slider"></span>
                  </div>
                </label>
              )}
            </div>
          )}
        </div>
      )}
      <PerformanceDiagnosticsPanel />
    </div>
  );
};
