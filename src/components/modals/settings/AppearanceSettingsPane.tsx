import React from 'react';
import { t } from '../../../i18n';
import { useLocale } from '../../../hooks/useLocale';
import { ACCENT_COLORS } from '../../../hooks/useAppTheme';
import { ColorPalette } from '../../common/inputs/ColorPalette';
import { BACKGROUND_PRESETS } from '../../../core/appearance/background_color';
import type { ThemeMode } from '../../../core/types';

interface AppearanceSettingsPaneProps {
  themeMode: ThemeMode;
  onThemeModeChange: (mode: ThemeMode) => void;
  backgroundColor: string;
  onBackgroundColorChange: (color: string) => void;
  accentColor: string;
  onAccentColorChange: (color: string) => void;
  animationsEnabled: boolean;
  onAnimationsEnabledChange: (enabled: boolean) => void;
  visualEffectsEnabled: boolean;
  onVisualEffectsEnabledChange: (enabled: boolean) => void;
  disabled: boolean;
}

export const AppearanceSettingsPane: React.FC<AppearanceSettingsPaneProps> = ({
  themeMode,
  onThemeModeChange,
  backgroundColor,
  onBackgroundColorChange,
  accentColor,
  onAccentColorChange,
  animationsEnabled,
  onAnimationsEnabledChange,
  visualEffectsEnabled,
  onVisualEffectsEnabledChange,
  disabled,
}) => {
  useLocale();

  return (
    <div className="settings-tab-pane active" id="settings-pane-appearance">
      <div className="settings-pane-header">
        <h3 className="settings-pane-title">{t('message.36ad11f3f98f')}</h3>
        <p className="settings-pane-desc">{t('message.024e4aad422c')}</p>
      </div>

      <div className="settings-row">
        <label className="settings-label">{t('message.fe873b85b31b')}</label>
        <div className="theme-mode-pills">
          {(['dark', 'light', 'system'] as ThemeMode[]).map((mode) => (
            <button
              key={mode}
              type="button"
              className={`pill-btn ${themeMode === mode ? 'active' : ''}`}
              onClick={() => onThemeModeChange(mode)}
            >
              {mode === 'dark' && (
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" />
                </svg>
              )}
              {mode === 'light' && (
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <circle cx="12" cy="12" r="4" />
                  <path d="M12 2v2" />
                  <path d="M12 20v2" />
                  <path d="m4.93 4.93 1.41 1.41" />
                  <path d="m17.66 17.66 1.41 1.41" />
                  <path d="M2 12h2" />
                  <path d="M20 12h2" />
                  <path d="m6.34 17.66-1.41 1.41" />
                  <path d="m19.07 4.93-1.41 1.41" />
                </svg>
              )}
              {mode === 'system' && (
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <rect width="20" height="14" x="2" y="3" rx="2" />
                  <line x1="8" x2="16" y1="21" y2="21" />
                  <line x1="12" x2="12" y1="17" y2="21" />
                </svg>
              )}
              <span>
                {mode === 'dark'
                  ? t('message.fde8bb83362a')
                  : mode === 'light'
                    ? t('message.2f3e8dcc2464')
                    : t('message.f150afd3c599')}
              </span>
            </button>
          ))}
        </div>
      </div>

      <div className="settings-row background-settings">
        <span className="settings-label">{t('appearance.background')}</span>
        <p className="settings-pane-desc">{t('appearance.backgroundDescription')}</p>
        <ColorPalette
          id="background-colors-palette"
          variant="tile"
          label={t('appearance.background')}
          value={backgroundColor}
          onChange={onBackgroundColorChange}
          presets={BACKGROUND_PRESETS.map((preset) => ({
            value: preset.id,
            label: t(`appearance.backgrounds.${preset.id}`),
            color:
              preset[
                themeMode === 'light' ||
                (themeMode === 'system' && window.matchMedia('(prefers-color-scheme: light)').matches)
                  ? 'light'
                  : 'dark'
              ],
          }))}
        />
      </div>

      <div className="settings-row">
        <label className="settings-label">{t('message.d0bc3fef4a6e')}</label>
        <ColorPalette
          id="accent-colors-palette"
          label={t('message.d0bc3fef4a6e')}
          value={accentColor}
          onChange={onAccentColorChange}
          presets={ACCENT_COLORS.map((item) => ({ value: item.id, color: item.color, label: item.label }))}
        />
      </div>

      <div className="settings-row">
        <label className="settings-switch-row" htmlFor="settings-animations-enabled">
          <div className="settings-switch-label-group">
            <span className="settings-switch-title">{t('appearance.animations.title')}</span>
            <span className="settings-switch-subtitle">{t('appearance.animations.description')}</span>
          </div>
          <div className="modern-switch">
            <input
              autoComplete="off"
              type="checkbox"
              id="settings-animations-enabled"
              checked={animationsEnabled}
              disabled={disabled}
              onChange={(event) => onAnimationsEnabledChange(event.target.checked)}
            />
            <span className="switch-slider" />
          </div>
        </label>
        <label className="settings-switch-row" htmlFor="settings-visual-effects-enabled">
          <div className="settings-switch-label-group">
            <span className="settings-switch-title">{t('appearance.visualEffects.title')}</span>
            <span className="settings-switch-subtitle">{t('appearance.visualEffects.description')}</span>
          </div>
          <div className="modern-switch">
            <input
              autoComplete="off"
              type="checkbox"
              id="settings-visual-effects-enabled"
              checked={visualEffectsEnabled}
              disabled={disabled}
              onChange={(event) => onVisualEffectsEnabledChange(event.target.checked)}
            />
            <span className="switch-slider" />
          </div>
        </label>
      </div>
    </div>
  );
};
