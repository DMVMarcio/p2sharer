import { useState } from 'react';
import { Check, Copy, Send } from 'lucide-react';
import { t } from '../../../i18n';
import { useLocale } from '../../../hooks/useLocale';
import { useClipboardFeedback } from '../../../hooks/ui/useClipboardFeedback';
import { MAX_REPORT_DESCRIPTION, type ReportFailure } from '../../../services/diagnostic_reports';
import { ModalDialog } from '../../common/overlays/ModalDialog';
import { useDiagnosticReport } from './useDiagnosticReport';

const FAILURE_MESSAGES: Record<ReportFailure, string> = {
  limited: 'diagnosticReport.limited',
  offline: 'diagnosticReport.offline',
  failed: 'diagnosticReport.failed',
};

/** Says what a report holds, takes a description, sends it, and shows the code that identifies it. */
export function SendReportDialog({ onClose }: { onClose: () => void }) {
  useLocale();
  const { state, send } = useDiagnosticReport();
  const [description, setDescription] = useState('');
  const code = state.phase === 'sent' ? state.code : '';
  const { copied, copy } = useClipboardFeedback(code);
  const sending = state.phase === 'sending';

  return (
    <ModalDialog
      title={t('diagnosticReport.title')}
      icon={<Send size={20} aria-hidden="true" />}
      busy={sending}
      onClose={onClose}
      footer={(close) =>
        code ? (
          <>
            <button type="button" className="btn btn-secondary" onClick={() => void copy()}>
              {copied ? <Check size={16} aria-hidden="true" /> : <Copy size={16} aria-hidden="true" />}
              <span>{t(copied ? 'diagnosticReport.copied' : 'diagnosticReport.copy')}</span>
            </button>
            <button type="button" className="btn btn-primary" onClick={close}>
              {t('diagnosticReport.close')}
            </button>
          </>
        ) : (
          <>
            <button type="button" className="btn btn-secondary" disabled={sending} onClick={close}>
              {t('diagnosticReport.cancel')}
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={sending}
              aria-busy={sending}
              onClick={() => void send(description)}
            >
              {sending && <span className="loading-spinner" aria-hidden="true" />}
              {t(sending ? 'diagnosticReport.sending' : 'diagnosticReport.send')}
            </button>
          </>
        )
      }
    >
      {code ? (
        <div className="diagnostic-report-result" role="status">
          <p>{t('diagnosticReport.sent')}</p>
          <code className="diagnostic-report-code">{code}</code>
        </div>
      ) : (
        <>
          <p className="settings-pane-desc">{t('diagnosticReport.explanation')}</p>
          <div className="settings-row">
            <label className="settings-label" htmlFor="diagnostic-report-description">
              {t('diagnosticReport.describe')}
            </label>
            <textarea
              autoComplete="off"
              id="diagnostic-report-description"
              className="text-input diagnostic-report-description"
              rows={4}
              maxLength={MAX_REPORT_DESCRIPTION}
              placeholder={t('diagnosticReport.placeholder')}
              aria-describedby="diagnostic-report-hint"
              value={description}
              disabled={sending}
              onChange={(event) => setDescription(event.target.value)}
            />
            <p className="settings-pane-desc" id="diagnostic-report-hint">
              {t('diagnosticReport.hint')}
            </p>
          </div>
          {state.phase === 'writing' && state.failure && (
            <div className="network-diagnostics-error" role="alert">
              {t(FAILURE_MESSAGES[state.failure])}
            </div>
          )}
        </>
      )}
    </ModalDialog>
  );
}
