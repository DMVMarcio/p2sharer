import { useCallback, useState } from 'react';
import { sendDiagnosticReport, toReportFailure, type ReportFailure } from '../../../services/diagnostic_reports';

type ReportState =
  { phase: 'writing'; failure?: ReportFailure } | { phase: 'sending' } | { phase: 'sent'; code: string };

/** Sends the report and keeps the code the server names it with. */
export function useDiagnosticReport() {
  const [state, setState] = useState<ReportState>({ phase: 'writing' });

  const send = useCallback(async (description: string) => {
    setState({ phase: 'sending' });
    try {
      setState({ phase: 'sent', code: await sendDiagnosticReport(description) });
    } catch (reason) {
      setState({ phase: 'writing', failure: toReportFailure(reason) });
    }
  }, []);

  return { state, send };
}
