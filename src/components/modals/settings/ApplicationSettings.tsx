import { isTauri } from '@tauri-apps/api/core';
import { useEffect, useState } from 'react';
import { t } from '../../../i18n';
import { LANGUAGE_OPTIONS, isAppLanguage, type AppLanguage } from '../../../i18n/language';
import { useLocale } from '../../../hooks/useLocale';
import { useAppUpdates } from '../../../hooks/useAppUpdates';
import { appUpdates, storeManagedUpdates } from '../../../services/app_updates';
import { Select } from '../../common/inputs/Select';
import { AppVersion } from '../../common/AppVersion';
import { releaseNotes } from '../../../services/release_notes';

interface Props {
  language: AppLanguage;
  onLanguageChange: (language: AppLanguage) => void;
  automatic: boolean;
  includePrereleases: boolean;
  windowsNotifications: boolean;
  onWindowsNotificationsChange: (enabled: boolean) => void;
  onAutomaticChange: (enabled: boolean) => void;
  onPrereleasesChange: (enabled: boolean) => void;
}

export function ApplicationSettings({
  language,
  onLanguageChange,
  automatic,
  includePrereleases,
  windowsNotifications,
  onWindowsNotificationsChange,
  onAutomaticChange,
  onPrereleasesChange,
}: Props) {
  useLocale();
  const update = useAppUpdates();
  const busy = ['downloading', 'installing'].includes(update.status);
  const channelChanged = includePrereleases !== update.includePrereleases;
  const [storeManaged, setStoreManaged] = useState(false);
  useEffect(() => {
    let active = true;
    void storeManagedUpdates().then((managed) => {
      if (active) setStoreManaged(managed);
    });
    return () => {
      active = false;
    };
  }, []);
  return (
    <div className="settings-tab-pane active" id="settings-pane-application">
      <div className="settings-pane-header">
        <h3 className="settings-pane-title">{t('message.82929ebe1446')}</h3>
        <p className="settings-pane-desc">{t('message.b1ed22acfd16')}</p>
      </div>
      <div className="form-group">
        <label className="form-label" htmlFor="settings-language">
          {t('language.label')}
        </label>
        <Select
          id="settings-language"
          value={language}
          aria-label={t('language.label')}
          options={LANGUAGE_OPTIONS.map((option) => ({
            ...option,
            icon: <img src={`/flags/${option.flag}.svg`} alt="" width={20} height={15} draggable={false} />,
          }))}
          onValueChange={(value) => {
            if (isAppLanguage(value)) onLanguageChange(value);
          }}
        />
      </div>
      <p className="field-info-text">
        <AppVersion />
      </p>
      <button type="button" className="btn btn-secondary btn-sm" onClick={releaseNotes.open}>
        {t('releaseNotes.view')}
      </button>
      {isTauri() && (
        <label className="settings-switch-row" htmlFor="settings-windows-notifications">
          <div className="settings-switch-label-group">
            <span className="settings-switch-title">{t('notifications.windowsTitle')}</span>
            <span className="settings-switch-subtitle">{t('notifications.windowsDesc')}</span>
          </div>
          <div className="modern-switch">
            <input
              autoComplete="off"
              type="checkbox"
              id="settings-windows-notifications"
              checked={windowsNotifications}
              onChange={(event) => onWindowsNotificationsChange(event.target.checked)}
            />
            <span className="switch-slider" />
          </div>
        </label>
      )}
      {isTauri() && storeManaged && <p className="field-info-text">{t('updates.storeManaged')}</p>}
      {isTauri() && !storeManaged && (
        <>
          <label className="settings-switch-row" htmlFor="settings-auto-updates">
            <div className="settings-switch-label-group">
              <span className="settings-switch-title">{t('message.d8a908a0e8ab')}</span>
            </div>
            <div className="modern-switch">
              <input
                autoComplete="off"
                type="checkbox"
                id="settings-auto-updates"
                disabled={busy}
                checked={automatic}
                onChange={(event) => onAutomaticChange(event.target.checked)}
              />
              <span className="switch-slider" />
            </div>
          </label>
          <label className="settings-switch-row" htmlFor="settings-beta-updates">
            <div className="settings-switch-label-group">
              <span className="settings-switch-title">{t('message.b634126b8065')}</span>
              <span className="settings-switch-subtitle">{t('message.4832edeea766')}</span>
              <span className="settings-switch-subtitle">{t('message.521fa9607c3d')}</span>
            </div>
            <div className="modern-switch">
              <input
                autoComplete="off"
                type="checkbox"
                id="settings-beta-updates"
                disabled={busy}
                checked={includePrereleases}
                onChange={(event) => onPrereleasesChange(event.target.checked)}
              />
              <span className="switch-slider" />
            </div>
          </label>
          {channelChanged && <p className="field-info-text">{t('message.013d77e5aa5d')}</p>}
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={busy || channelChanged || update.status === 'checking'}
            onClick={() => void appUpdates.check(true)}
          >
            {t('message.5f59554ade76')}
          </button>
        </>
      )}
    </div>
  );
}
