import React, { useState } from 'react';
import { Send } from 'lucide-react';
import { t } from '../../../i18n';
import { useLocale } from '../../../hooks/useLocale';
import { SendReportDialog } from './SendReportDialog';

interface DiagnosticsSettingsPaneProps {
  logPath: string;
  onOpenLatestLog: () => void;
  onOpenLogFolder: () => void;
  onClearLog: () => void;
  onOpenShortcut: (tab: 'network' | 'stream', elementId: string) => void;
}

export const DiagnosticsSettingsPane: React.FC<DiagnosticsSettingsPaneProps> = ({
  logPath,
  onOpenLatestLog,
  onOpenLogFolder,
  onClearLog,
  onOpenShortcut,
}) => {
  useLocale();
  const [reporting, setReporting] = useState(false);

  return (
    <div className="settings-tab-pane active" id="settings-pane-diagnostics">
      <div className="settings-pane-header">
        <h3 className="settings-pane-title">{t('message.b750226b7613')}</h3>
        <p className="settings-pane-desc">{t('message.d8f3f3836074')}</p>
      </div>

      <div className="log-path-box">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
          <polyline points="14 2 14 8 20 8" />
          <line x1="16" y1="13" x2="8" y2="13" />
          <line x1="16" y1="17" x2="8" y2="17" />
          <polyline points="10 9 9 9 8 9" />
        </svg>
        <span className="log-path-text" id="settings-log-path-text">
          {logPath}
        </span>
      </div>

      <div className="log-actions-row" style={{ marginTop: '10px', display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
        <button type="button" className="btn btn-sm btn-outline" onClick={onOpenLatestLog}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
            <polyline points="15 3 21 3 21 9" />
            <line x1="10" y1="14" x2="21" y2="3" />
          </svg>
          <span>{t('message.27d6c20d47a8')}</span>
        </button>

        <button type="button" className="btn btn-sm btn-outline" onClick={onOpenLogFolder}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
          </svg>
          <span>{t('message.39b7a909f8f5')}</span>
        </button>

        <button type="button" className="btn btn-sm btn-outline btn-outline-danger" onClick={onClearLog}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <polyline points="3 6 5 6 21 6" />
            <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
            <line x1="10" y1="11" x2="10" y2="17" />
            <line x1="14" y1="11" x2="14" y2="17" />
          </svg>
          <span>{t('message.64ac69ca075b')}</span>
        </button>
      </div>

      <div className="settings-pane-header rendezvous-header">
        <h3 className="settings-pane-title">{t('diagnosticReport.title')}</h3>
        <p className="settings-pane-desc">{t('diagnosticReport.paneDesc')}</p>
      </div>
      <div className="network-diagnostics-actions">
        <button type="button" className="btn btn-sm btn-primary" onClick={() => setReporting(true)}>
          <Send size={14} aria-hidden="true" />
          <span>{t('diagnosticReport.open')}</span>
        </button>
      </div>
      {reporting && <SendReportDialog onClose={() => setReporting(false)} />}

      <div className="settings-pane-header rendezvous-header">
        <h3 className="settings-pane-title">{t('diagnostics.shortcuts.title')}</h3>
        <p className="settings-pane-desc">{t('diagnostics.shortcuts.desc')}</p>
      </div>
      <div className="network-diagnostics-actions" style={{ flexWrap: 'wrap' }}>
        <button
          type="button"
          className="btn btn-sm btn-outline network-diagnostics-btn"
          onClick={() => onOpenShortcut('network', 'network-diagnostics-section')}
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <circle cx="12" cy="12" r="10" />
            <path d="M2 12h20" />
            <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
          </svg>
          <span>{t('diagnostics.shortcuts.network')}</span>
        </button>
        <button
          type="button"
          className="btn btn-sm btn-outline network-diagnostics-btn"
          onClick={() => onOpenShortcut('stream', 'performance-diagnostics-section')}
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <polyline points="22 12 18 12 15 21 9 3 6 12 2 12" />
          </svg>
          <span>{t('diagnostics.shortcuts.performance')}</span>
        </button>
      </div>
    </div>
  );
};
