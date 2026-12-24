# Diagnostic reports

Settings > Diagnostics > Send report sends the logs of the Windows app to the P2Sharer server and answers with a code such as `PS-7KQ2M9XA`. The person passes the code along and the administrator opens the report. The same dialog serves standard rooms and business workspaces. Nothing is sent before the person presses Send, and the web version has no reports because it keeps no log files.

## What a report holds

- The application version, Windows version, mode (standard or business) and what the person typed, exactly as typed.
- The beginning and end of up to six session logs of the same workspace. Every edition writes to one log folder; the `Workspace:` header line keeps a company's logs out of somebody else's report.
- The newest performance capture and media diagnostics file, when less than seven days old.

A report is at most 960 KB. The oldest logs are left out first.

## What is replaced before sending

`src-tauri/src/diagnostics/report_redaction.rs` cleans the logs on the person's computer. The same value always gets the same label within a report, so it can still be followed.

| In the log | In the report |
| --- | --- |
| Nicknames, saved room names and passwords, meeting titles | `<private>` |
| Windows user, computer and company names | `<user>`, `<pc>`, `<org>` |
| Profile folder | `%USERPROFILE%` |
| Room codes | `<room-xxxxxx>`, equal for everyone reporting that room |
| IP addresses | `<ipv4-lan-1>`, `<ipv6-2>` and similar, keeping only the kind |
| Servers outside the public list in the source | `<host-1>` |
| Passwords, tokens, keys, topics and e-mail addresses | `<secret>`, `<key>`, `<topic>`, `<email>` |

Redaction works on known values and shapes; it cannot recognize every private detail inside a third-party error message. Treat reports as private: never copy one into the repository or a public issue. When a new log carries a name, address or identifier, leave it out of the log or extend the redaction and its tests. A surface that knows names nobody else does registers them with `setPrivateReportTerms` (`src/services/diagnostic_reports.ts`).

## Storage and retention

`POST /api/diagnostics` stores each report as one JSON file in `apps/server/reports-data/`, or in `DIAGNOSTIC_REPORTS_DIR`. The folder is ignored by Git and survives deployments. No database is involved.

- Reports are deleted after 30 days. The server checks when it starts, every hour, and whenever a report arrives.
- At most 300 reports are kept; the oldest leave first.
- Each address may send 3 reports an hour and 10 a day, and the server takes 200 a day in total. Addresses are never stored; the limiter keeps a keyed hash in memory.

## Reading reports

On the server, from the repository root:

```sh
pnpm run reports                       # list, newest first
pnpm run reports PS-XXXXXXXX           # show one
pnpm run reports PS-XXXXXXXX --delete  # delete one
```

To read from another computer, set the same `DIAGNOSTIC_ADMIN_TOKEN` (24 characters or more) in `.env.production` on the server and `.env.local` on that computer, restart the server, and add `--remote https://api.p2sharer.com`. Without a token on the server the administrator endpoints do not exist.

## Publishing

The endpoint is part of `apps/server`, so it goes live with the [automatic deployment from main](web.md#automatic-deployment-from-main). Deploy the server before releasing a desktop version that sends reports; until then the dialog says the report could not be sent.
