import React from 'react';
import { t } from '../../../i18n';
import { useLocale } from '../../../hooks/useLocale';
import { RemoteControlPermissionBadges } from '../../common/RemoteControlPermissionBadges';
import { VigemDriverBanner } from '../../common/VigemDriverBanner';
import type { RemoteControlHostDefaults } from '../../../core/stream/remote_control';

interface RemoteControlSettingsPaneProps {
  rcDefaults: RemoteControlHostDefaults;
  onChange: React.Dispatch<React.SetStateAction<RemoteControlHostDefaults>>;
  driverAvailable: boolean;
  installStage: React.ComponentProps<typeof VigemDriverBanner>['installStage'];
  needsReboot: boolean;
  onInstall: () => Promise<void>;
  onRecheck: () => Promise<void>;
}

export const RemoteControlSettingsPane: React.FC<RemoteControlSettingsPaneProps> = ({
  rcDefaults,
  onChange,
  driverAvailable,
  installStage,
  needsReboot,
  onInstall,
  onRecheck,
}) => {
  useLocale();

  return (
    <div className="settings-tab-pane active" id="settings-pane-remote-control">
      <div className="settings-pane-header">
        <h3 className="settings-pane-title">{t('remoteControl.settingsTitle')}</h3>
        <p className="settings-pane-desc">{t('remoteControl.settingsDesc')}</p>
      </div>

      <label className="settings-switch-row" htmlFor="settings-rc-host-priority">
        <div className="settings-switch-label-group">
          <span className="settings-switch-title">{t('remoteControl.hostPriorityToggle')}</span>
          <span className="settings-switch-subtitle">{t('remoteControl.hostPriorityToggleHint')}</span>
        </div>
        <div className="modern-switch">
          <input
            autoComplete="off"
            type="checkbox"
            id="settings-rc-host-priority"
            checked={rcDefaults.hostPriorityEnabled}
            onChange={(event) => onChange((prev) => ({ ...prev, hostPriorityEnabled: event.target.checked }))}
          />
          <span className="switch-slider" />
        </div>
      </label>

      <div className="settings-row remote-control-settings-section">
        <label className="settings-label">{t('remoteControl.defaultPermissionsTitle')}</label>
        <RemoteControlPermissionBadges
          mouseEnabled={rcDefaults.defaultMouseEnabled}
          keyboardEnabled={rcDefaults.defaultKeyboardEnabled}
          gamepadEnabled={rcDefaults.defaultGamepadEnabled}
          onToggle={(key, nextVal) => {
            const field =
              key === 'mouseEnabled'
                ? 'defaultMouseEnabled'
                : key === 'keyboardEnabled'
                  ? 'defaultKeyboardEnabled'
                  : 'defaultGamepadEnabled';
            onChange((prev) => ({ ...prev, [field]: nextVal }));
          }}
        />
      </div>

      <div className="settings-row remote-control-settings-section">
        <label className="settings-label">{t('remoteControl.vigemSectionTitle')}</label>
        <VigemDriverBanner
          driverAvailable={driverAvailable}
          installStage={installStage}
          needsReboot={needsReboot}
          onInstall={onInstall}
          onRecheck={onRecheck}
          showReadyState
        />
      </div>
    </div>
  );
};
