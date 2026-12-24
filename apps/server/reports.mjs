// Reads the diagnostic reports people sent: on the server from its folder, or from another computer with
// --remote and DIAGNOSTIC_ADMIN_TOKEN.
import { parseArgs } from 'node:util';
import { deploymentSettings, loadWorkspaceEnvironment } from '../../tools/environment.mjs';
import { createDiagnosticReports, defaultReportsDir } from './diagnostic_reports.mjs';

const USAGE = `pnpm run reports                       list the reports, newest first
pnpm run reports PS-XXXXXXXX           show one report
pnpm run reports PS-XXXXXXXX --delete  delete one report

--remote <address>   ask a server instead of reading this machine's folder,
                     for example --remote https://api.p2sharer.com`;

/** The same operations over the administrator API. */
function remoteReports(address, token) {
  const base = new URL(address);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname);
  if (base.protocol !== 'https:' && !local) throw new Error('Refusing to send the token without HTTPS');
  if (!token) throw new Error('Set DIAGNOSTIC_ADMIN_TOKEN in .env.local to the token configured on the server');
  const call = async (method, path = '') => {
    const response = await fetch(new URL(`/api/admin/diagnostics${path}`, base.origin), {
      method,
      headers: { Authorization: `Bearer ${token}` },
      redirect: 'error',
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error ?? `The server answered ${response.status}`);
    return body;
  };
  return {
    list: async () => (await call('GET')).reports,
    read: (code) => call('GET', `/${encodeURIComponent(code)}`),
    remove: (code) => call('DELETE', `/${encodeURIComponent(code)}`),
  };
}

// Reports come from anyone: control characters stay out of the terminal.
const safe = (value) => String(value).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');

async function main() {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2).filter((argument) => argument !== '--'),
    allowPositionals: true,
    options: { remote: { type: 'string' }, delete: { type: 'boolean' }, help: { type: 'boolean' } },
  });
  if (values.help) return console.log(USAGE);
  const settings = deploymentSettings(loadWorkspaceEnvironment('production'), 'production');
  const reports = values.remote
    ? remoteReports(values.remote, settings.reportsAdminToken)
    : createDiagnosticReports(settings.reportsDir || defaultReportsDir());
  const code = positionals[0]?.toUpperCase();
  if (!code) {
    if (values.delete) throw new Error('Name the report to delete');
    const list = await reports.list();
    const line = (report) =>
      `${report.code}  ${report.receivedAt}  ${report.app}  ${report.mode}  ${JSON.stringify(report.description.slice(0, 80))}`;
    return console.log(list.length ? safe(list.map(line).join('\n')) : 'No diagnostic reports.');
  }
  if (values.delete) {
    await reports.remove(code);
    return console.log(`Deleted ${safe(code)}.`);
  }
  const report = await reports.read(code);
  console.log(safe(`${report.code}  ${report.receivedAt}\nP2Sharer ${report.app} (${report.mode}), ${report.windows}`));
  console.log(safe(`\n${report.description || '(no description)'}`));
  for (const file of report.files) console.log(safe(`\n===== ${file.name} =====\n${file.text}`));
}

main().catch((error) => {
  console.error(safe(error.message));
  process.exitCode = 1;
});
