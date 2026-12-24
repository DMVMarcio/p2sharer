//! Sends the logs to P2Sharer's server, only when the user presses Send. The report holds the latest session
//! logs of this workspace and recent opt-in diagnostics, with identifying values replaced
//! (`report_redaction.rs`), and what the user typed. See docs/diagnostic-reports.md.

use crate::logger::{self, log_msg};
use crate::report_redaction::Redactor;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

const TARGET: &str = "diagnostics.report";
const MAX_SESSIONS: usize = 6;
const MAX_CURRENT_SESSION_BYTES: usize = 320 * 1024;
const MAX_SESSION_BYTES: usize = 120 * 1024;
const MAX_EXTRA_BYTES: usize = 80 * 1024;
/// The start of a log says which version and hardware wrote it.
const HEAD_BYTES: usize = 6 * 1024;
/// The server takes 1 MiB and a reverse proxy in front of it usually no more than that.
const MAX_BODY_BYTES: usize = 960 * 1024;
const MAX_DESCRIPTION_CHARS: usize = 2000;
const MAX_PRIVATE_TERMS: usize = 500;
const EXTRA_MAX_AGE: Duration = Duration::from_secs(7 * 24 * 60 * 60);
const SEND_LIMIT: Duration = Duration::from_secs(60);

#[derive(Serialize)]
struct LogText {
    name: String,
    text: String,
}

#[derive(Serialize)]
struct Report {
    app: &'static str,
    mode: &'static str,
    windows: String,
    description: String,
    files: Vec<LogText>,
}

#[derive(Deserialize)]
struct Receipt {
    code: String,
}

/// The beginning and the end of a long log, each made of whole lines.
fn excerpt(text: &str, limit: usize) -> String {
    if text.len() <= limit {
        return text.to_owned();
    }
    let boundary = |mut index: usize| {
        while !text.is_char_boundary(index) {
            index -= 1;
        }
        index
    };
    let head = text[..boundary(HEAD_BYTES.min(limit / 4))]
        .rfind('\n')
        .map_or(0, |end| end + 1);
    let tail = boundary(text.len() - (limit - head));
    let tail = text[tail..].find('\n').map_or(tail, |end| tail + end + 1);
    format!(
        "{}[... {} KB left out ...]\n{}",
        &text[..head],
        (tail - head) / 1024,
        &text[tail..]
    )
}

fn read_text(path: &Path) -> Option<String> {
    let bytes = fs::read(path).ok()?;
    // A power loss can leave a block of zeros at the end of a log.
    Some(String::from_utf8_lossy(&bytes).replace(['\r', '\0'], ""))
}

/// Logs named `<prefix><started>-<pid><suffix>`, newest first.
fn timestamped(folder: &Path, prefix: &str, suffix: &str) -> Vec<PathBuf> {
    let mut found: Vec<(u128, PathBuf)> = fs::read_dir(folder)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            Some((
                logger::timestamped_log_started_at(&path, prefix, suffix)?,
                path,
            ))
        })
        .collect();
    found.sort_by(|left, right| right.0.cmp(&left.0));
    found.into_iter().map(|(_, path)| path).collect()
}

/// Whether a session log belongs to this workspace: every edition writes to the same folder, and a company's
/// logs must not travel in somebody else's report. Logs from before the label existed count as standard.
fn belongs_to(text: &str, workspace: &str) -> bool {
    let label = text
        .lines()
        .take(12)
        .find_map(|line| line.strip_prefix(logger::WORKSPACE_HEADER));
    label.map_or(workspace == logger::STANDARD_WORKSPACE, |label| {
        label.trim() == workspace
    })
}

fn collect(folder: &Path, workspace: &str, redactor: &mut Redactor) -> Vec<LogText> {
    let mut files = Vec::new();
    let mut add = |path: &Path, text: &str, limit: usize| {
        files.push(LogText {
            name: path
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned(),
            // Cut before cleaning: a day of logs can be large and most of it is left out.
            text: redactor.clean(&excerpt(text, limit)),
        });
    };
    let sessions = timestamped(folder, "session-", ".log")
        .into_iter()
        .filter_map(|path| Some((read_text(&path)?, path)))
        .filter(|(text, _)| belongs_to(text, workspace))
        .take(MAX_SESSIONS);
    for (index, (text, path)) in sessions.enumerate() {
        let limit = if index == 0 {
            MAX_CURRENT_SESSION_BYTES
        } else {
            MAX_SESSION_BYTES
        };
        add(&path, &text, limit);
    }
    for (prefix, suffix) in [("performance-", ".json"), ("media-diagnostics-", ".jsonl")] {
        let recent = timestamped(folder, prefix, suffix)
            .into_iter()
            .next()
            .filter(|path| {
                fs::metadata(path)
                    .and_then(|metadata| metadata.modified())
                    .ok()
                    .and_then(|modified| SystemTime::now().duration_since(modified).ok())
                    .is_none_or(|age| age < EXTRA_MAX_AGE)
            });
        if let Some((path, text)) = recent.and_then(|path| Some((path.clone(), read_text(&path)?)))
        {
            add(&path, &text, MAX_EXTRA_BYTES);
        }
    }
    files
}

/// JSON, without the oldest logs when escaping made it larger than the server takes.
fn serialize(mut report: Report) -> Result<Vec<u8>, String> {
    loop {
        let body = serde_json::to_vec(&report).map_err(|error| error.to_string())?;
        if body.len() <= MAX_BODY_BYTES {
            return Ok(body);
        }
        if report.files.len() > 1 {
            report.files.pop();
        } else {
            let file = report.files.first_mut().ok_or("the report is too large")?;
            file.text = excerpt(&file.text, file.text.len() / 2);
        }
    }
}

fn organization_terms() -> Vec<String> {
    let Some(config) = crate::business_workspace::load_workspace_config() else {
        return Vec::new();
    };
    [Some(config.org_slug), config.brand_name, config.org_id]
        .into_iter()
        .flatten()
        .collect()
}

fn build(folder: &Path, description: &str, private_terms: &[String]) -> Result<Vec<u8>, String> {
    logger::flush_log();
    let workspace = logger::workspace_label();
    let mut redactor = Redactor::from_environment(private_terms, &organization_terms());
    let files = collect(folder, &workspace, &mut redactor);
    let description: String = description.chars().take(MAX_DESCRIPTION_CHARS).collect();
    serialize(Report {
        app: env!("CARGO_PKG_VERSION"),
        mode: if workspace == logger::STANDARD_WORKSPACE {
            "standard"
        } else {
            "business"
        },
        windows: crate::system_summary::windows_version(),
        description: description.trim().to_owned(),
        files,
    })
}

fn valid_endpoint(endpoint: &str) -> Option<reqwest::Url> {
    let url = reqwest::Url::parse(endpoint).ok()?;
    let local = matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"));
    (url.scheme() == "https" || (url.scheme() == "http" && local)).then_some(url)
}

fn valid_code(code: &str) -> bool {
    code.strip_prefix("PS-").is_some_and(|rest| {
        rest.len() == 8
            && rest
                .bytes()
                .all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit())
    })
}

/// Sends the report and answers the code that names it. Errors are the keys the interface translates:
/// "limited" (too many reports for now), "offline" or "failed".
#[tauri::command]
pub async fn send_diagnostic_report(
    window: tauri::WebviewWindow,
    endpoint: String,
    description: String,
    mut private_terms: Vec<String>,
) -> Result<String, String> {
    let fail = |reason: &str| {
        log_msg("WARN", TARGET, &format!("Report not sent: {reason}"));
    };
    if window.label() != "main" {
        return Err("failed".into());
    }
    let Some(url) = valid_endpoint(&endpoint) else {
        fail("invalid server address");
        return Err("failed".into());
    };
    private_terms.truncate(MAX_PRIVATE_TERMS);
    let body = tauri::async_runtime::spawn_blocking(move || {
        build(&logger::get_log_dir(), &description, &private_terms)
    })
    .await
    .map_err(|error| error.to_string())
    .and_then(|built| built)
    .map_err(|error| {
        fail(&error);
        "failed"
    })?;
    let size = body.len();
    let client = reqwest::Client::builder()
        .timeout(SEND_LIMIT)
        .user_agent("P2Sharer")
        .build()
        .map_err(|error| {
            fail(&error.to_string());
            "failed"
        })?;
    let response = client
        .post(url)
        .header("Content-Type", "application/json")
        .header("X-P2Sharer-Client", "1")
        .body(body)
        .send()
        .await
        .map_err(|error| {
            fail(&error.to_string());
            "offline"
        })?;
    let status = response.status();
    if !status.is_success() {
        fail(&format!("the server answered {status} to {size} bytes"));
        return Err(if status.as_u16() == 429 {
            "limited"
        } else {
            "failed"
        }
        .into());
    }
    let code = response
        .json::<Receipt>()
        .await
        .ok()
        .map(|receipt| receipt.code)
        .filter(|code| valid_code(code))
        .ok_or_else(|| {
            fail("the server's answer has no code");
            "failed"
        })?;
    log_msg(
        "INFO",
        TARGET,
        &format!("Report {code} sent ({size} bytes)"),
    );
    Ok(code)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder(name: &str) -> PathBuf {
        let unique = SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let folder = std::env::temp_dir().join(format!("p2sharer-report-{name}-{unique}"));
        fs::create_dir(&folder).unwrap();
        folder
    }
    fn redactor() -> Redactor {
        Redactor::new(None, None, None, &["Ana".into()], &[])
    }

    #[test]
    fn a_long_log_keeps_its_beginning_and_end_in_whole_lines() {
        assert_eq!(excerpt("a\nb\n", 100), "a\nb\n");
        let text: String = (0..5000)
            .map(|line| format!("linha número {line}\n"))
            .collect();
        let cut = excerpt(&text, 4000);
        assert!(cut.len() < 4100);
        assert!(cut.starts_with("linha número 0\n"));
        assert!(cut.ends_with("linha número 4999\n"));
        assert!(cut
            .lines()
            .all(|line| line.starts_with("linha número ") || line.ends_with("KB left out ...]")));
    }

    #[test]
    fn a_report_holds_only_the_logs_of_its_own_workspace_newest_first_and_cleaned() {
        let folder = folder("workspace");
        let header = logger::WORKSPACE_HEADER;
        for (name, text) in [
            ("session-1-7.log", "before labels, Ana joined".to_owned()),
            (
                "session-2-7.log",
                format!("title\r\n{header}standard\r\n\r\nAna at 203.0.113.9"),
            ),
            (
                "session-3-7.log",
                format!("title\r\n{header}business-aa\r\ncompany"),
            ),
            ("notes.txt", "unrelated".to_owned()),
            ("performance-5-7.json", "{}".to_owned()),
        ] {
            fs::write(folder.join(name), text).unwrap();
        }
        let names = |files: &[LogText]| {
            files
                .iter()
                .map(|file| file.name.clone())
                .collect::<Vec<_>>()
        };
        let standard = collect(&folder, logger::STANDARD_WORKSPACE, &mut redactor());
        assert_eq!(
            names(&standard),
            ["session-2-7.log", "session-1-7.log", "performance-5-7.json"]
        );
        assert!(standard[0].text.ends_with("<private> at <ipv4-1>"));
        let business = collect(&folder, "business-aa", &mut redactor());
        assert_eq!(
            names(&business),
            ["session-3-7.log", "performance-5-7.json"]
        );
        fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn a_report_that_grew_past_the_server_limit_drops_its_oldest_logs() {
        let file = |name: &str, size: usize| LogText {
            name: name.into(),
            text: "\"\n".repeat(size / 2),
        };
        let report = |files| Report {
            app: "1.0.0",
            mode: "standard",
            windows: String::new(),
            description: String::new(),
            files,
        };
        let body = serialize(report(vec![
            file("new.log", 300 * 1024),
            file("old.log", 300 * 1024),
        ]))
        .unwrap();
        assert!(body.len() <= MAX_BODY_BYTES);
        let text = String::from_utf8(body).unwrap();
        assert!(text.contains("new.log") && !text.contains("old.log"));
        let single = serialize(report(vec![file("only.log", 900 * 1024)])).unwrap();
        assert!(single.len() <= MAX_BODY_BYTES);
    }

    #[test]
    fn reports_only_go_to_secure_servers_and_accept_only_real_codes() {
        assert!(valid_endpoint("https://api.example.com/api/diagnostics").is_some());
        assert!(valid_endpoint("http://127.0.0.1:3000/api/diagnostics").is_some());
        assert!(valid_endpoint("http://api.example.com/api/diagnostics").is_none());
        assert!(valid_endpoint("file:///c:/x").is_none());
        assert!(valid_code("PS-ABCD2345"));
        assert!(!valid_code("PS-abcd2345") && !valid_code("SR-ABCD2345") && !valid_code("PS-1"));
    }
}
