import React from 'react';
import { t } from '../../../i18n';
import { useLocale } from '../../../hooks/useLocale';
import { NetworkDiagnosticsPanel } from '../../common/diagnostics/NetworkDiagnosticsPanel';
import { RendezvousServerEditor } from '../../common/diagnostics/RendezvousServerEditor';
import type { RendezvousPreferences } from '../../../p2p/relay_preferences.ts';

interface NetworkSettingsPaneProps {
  turnFallbackEnabled: boolean;
  onTurnFallbackEnabledChange: (enabled: boolean) => void;
  turnEnabled: boolean;
  onTurnEnabledChange: (enabled: boolean) => void;
  turnUrl: string;
  onTurnUrlChange: (url: string) => void;
  turnUser: string;
  onTurnUserChange: (user: string) => void;
  turnCred: string;
  onTurnCredChange: (cred: string) => void;
  turnForceRelay: boolean;
  onTurnForceRelayChange: (force: boolean) => void;
  rendezvousPreferences: RendezvousPreferences;
  onRendezvousPreferencesChange: (prefs: RendezvousPreferences) => void;
  disabled: boolean;
}

export const NetworkSettingsPane: React.FC<NetworkSettingsPaneProps> = ({
  turnFallbackEnabled,
  onTurnFallbackEnabledChange,
  turnEnabled,
  onTurnEnabledChange,
  turnUrl,
  onTurnUrlChange,
  turnUser,
  onTurnUserChange,
  turnCred,
  onTurnCredChange,
  turnForceRelay,
  onTurnForceRelayChange,
  rendezvousPreferences,
  onRendezvousPreferencesChange,
  disabled,
}) => {
  useLocale();

  return (
    <div className="settings-tab-pane active" id="settings-pane-network">
      <div className="settings-pane-header">
        <h3 className="settings-pane-title">{t('message.da60254327a5')}</h3>
        <p className="settings-pane-desc">{t('message.56c0bef18e07')}</p>
      </div>

      <div className="settings-row">
        <label className="settings-switch-row" htmlFor="settings-network-turn-fallback">
          <div className="settings-switch-label-group">
            <span className="settings-switch-title">{t('privacy.turnFallbackTitle')}</span>
            <span className="settings-switch-subtitle">{t('privacy.turnFallbackDesc')}</span>
          </div>
          <div className="modern-switch">
            <input
              autoComplete="off"
              type="checkbox"
              id="settings-network-turn-fallback"
              checked={turnFallbackEnabled}
              disabled={disabled}
              onChange={(event) => onTurnFallbackEnabledChange(event.target.checked)}
            />
            <span className="switch-slider" />
          </div>
        </label>
      </div>

      <div className="settings-row">
        <label className="settings-switch-row" htmlFor="settings-enable-turn">
          <div className="settings-switch-label-group">
            <span className="settings-switch-title">{t('message.4f24b84b085c')}</span>
            <span className="settings-switch-subtitle">{t('message.1f0bc36a803d')}</span>
          </div>
          <div className="modern-switch">
            <input
              autoComplete="off"
              type="checkbox"
              id="settings-enable-turn"
              checked={turnEnabled}
              onChange={(e) => onTurnEnabledChange(e.target.checked)}
            />
            <span className="switch-slider"></span>
          </div>
        </label>
      </div>

      {turnEnabled && (
        <div className="turn-config-box" id="turn-config-fields" style={{ display: 'flex' }}>
          <div className="settings-row">
            <label className="settings-label" htmlFor="settings-turn-url">
              {t('message.87949ccf803a')}
            </label>
            <textarea
              autoComplete="off"
              id="settings-turn-url"
              className="text-input-sm"
              rows={3}
              placeholder={t('message.4bfa478047d1')}
              value={turnUrl}
              onChange={(e) => onTurnUrlChange(e.target.value)}
            />
          </div>

          <div className="settings-row-grid settings-row-grid-2col">
            <div className="settings-col">
              <label className="settings-label" htmlFor="settings-turn-username">
                {t('message.e69e86de6c04')}
              </label>
              <input
                autoComplete="off"
                type="text"
                id="settings-turn-username"
                className="text-input-sm"
                placeholder={t('message.3ff4bbfe65d6')}
                value={turnUser}
                onChange={(e) => onTurnUserChange(e.target.value)}
              />
            </div>
            <div className="settings-col">
              <label className="settings-label" htmlFor="settings-turn-credential">
                {t('message.9c47a12d5703')}
              </label>
              <input
                autoComplete="off"
                type="password"
                id="settings-turn-credential"
                className="text-input-sm"
                placeholder="••••••••"
                value={turnCred}
                onChange={(e) => onTurnCredChange(e.target.value)}
              />
            </div>
          </div>

          <div className="settings-row">
            <label className="settings-switch-row" htmlFor="settings-turn-force-relay">
              <div className="settings-switch-label-group">
                <span className="settings-switch-title">{t('message.3fa5703adf75')}</span>
                <span className="settings-switch-subtitle">{t('message.09e50e8c3aeb')}</span>
              </div>
              <div className="modern-switch">
                <input
                  autoComplete="off"
                  type="checkbox"
                  id="settings-turn-force-relay"
                  checked={turnForceRelay}
                  onChange={(e) => onTurnForceRelayChange(e.target.checked)}
                />
                <span className="switch-slider"></span>
              </div>
            </label>
          </div>
        </div>
      )}
      <NetworkDiagnosticsPanel />
      <div className="settings-pane-header rendezvous-header">
        <h3 className="settings-pane-title">{t('message.59b7d7c38320')}</h3>
        <p className="settings-pane-desc">{t('message.2cbfd880ac6f')}</p>
      </div>
      <RendezvousServerEditor preferences={rendezvousPreferences} onChange={onRendezvousPreferencesChange} />
    </div>
  );
};
