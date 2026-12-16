//! Records what a stuck interface is running, using the DevTools protocol built into WebView2.

use crate::logger::log_msg;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;
use tauri::WebviewWindow;

const TARGET: &str = "ui.watchdog.profile";
const SAMPLE_FOR: Duration = Duration::from_secs(3);
/// A page that freezes over and over would otherwise fill the log with the same answer.
const MAX_PER_SESSION: usize = 5;
const TOP_FUNCTIONS: usize = 12;
const MAX_STACK: usize = 25;

pub async fn record(window: WebviewWindow) {
    static RECORDED: AtomicUsize = AtomicUsize::new(0);
    if RECORDED.fetch_add(1, Ordering::SeqCst) >= MAX_PER_SESSION {
        return;
    }
    match sample(&window).await {
        Ok(lines) => lines.iter().for_each(|line| log_msg("WARN", TARGET, line)),
        // A page inside one endless function never answers, which is a finding by itself.
        Err(error) => log_msg(
            "WARN",
            TARGET,
            &format!("No answer from the page ({error}); it is likely inside one endless function"),
        ),
    }
}

#[cfg(windows)]
async fn sample(window: &WebviewWindow) -> Result<Vec<String>, String> {
    use crate::shared_browser::cdp;
    cdp(window, "Performance.enable", json!({})).await?;
    let before = cdp(window, "Performance.getMetrics", json!({})).await?;
    cdp(window, "Profiler.enable", json!({})).await?;
    cdp(window, "Profiler.start", json!({})).await?;
    tokio::time::sleep(SAMPLE_FOR).await;
    let profile = cdp(window, "Profiler.stop", json!({})).await?;
    let after = cdp(window, "Performance.getMetrics", json!({})).await?;
    let _ = cdp(window, "Profiler.disable", json!({})).await;
    let _ = cdp(window, "Performance.disable", json!({})).await;
    let mut lines = vec![work_summary(&before, &after)];
    lines.extend(profile_summary(&profile["profile"]));
    Ok(lines)
}

#[cfg(not(windows))]
async fn sample(_window: &WebviewWindow) -> Result<Vec<String>, String> {
    Err("unsupported platform".into())
}

/// Separates JavaScript from layout and style work, which a JavaScript profile cannot show.
fn work_summary(before: &Value, after: &Value) -> String {
    let read = |metrics: &Value, name: &str| {
        metrics["metrics"]
            .as_array()
            .and_then(|list| list.iter().find(|metric| metric["name"] == name))
            .and_then(|metric| metric["value"].as_f64())
            .unwrap_or(0.0)
    };
    let delta = |name: &str| read(after, name) - read(before, name);
    format!(
        "work over {:.1}s: tasks={:.2}s script={:.2}s layout={:.2}s ({}x) style={:.2}s ({}x); now: nodes={} listeners={} heap={:.0}MB",
        delta("Timestamp"),
        delta("TaskDuration"),
        delta("ScriptDuration"),
        delta("LayoutDuration"),
        delta("LayoutCount"),
        delta("RecalcStyleDuration"),
        delta("RecalcStyleCount"),
        read(after, "Nodes"),
        read(after, "JSEventListeners"),
        read(after, "JSHeapUsedSize") / 1_048_576.0,
    )
}

/// Lists the functions with most time of their own and the stack leading to the busiest one.
fn profile_summary(profile: &Value) -> Vec<String> {
    let empty = Vec::new();
    let nodes = profile["nodes"].as_array().unwrap_or(&empty);
    let hits = |node: &Value| node["hitCount"].as_u64().unwrap_or(0);
    let total: u64 = nodes.iter().map(hits).sum();
    if total == 0 {
        return vec!["the profiler returned no samples".into()];
    }
    let mut own: HashMap<String, u64> = HashMap::new();
    let mut parents = HashMap::new();
    let mut by_id = HashMap::new();
    for node in nodes {
        *own.entry(frame(node)).or_default() += hits(node);
        let id = node["id"].as_u64().unwrap_or(0);
        by_id.insert(id, node);
        for child in node["children"].as_array().unwrap_or(&empty) {
            parents.insert(child.as_u64().unwrap_or(0), id);
        }
    }
    let mut top: Vec<_> = own.into_iter().filter(|(_, count)| *count > 0).collect();
    top.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    let mut lines: Vec<String> = top
        .iter()
        .take(TOP_FUNCTIONS)
        .map(|(name, count)| format!("{:>3}% {name}", count * 100 / total))
        .collect();
    let busiest = nodes
        .iter()
        .filter(|node| !is_internal(node))
        .max_by_key(|node| hits(node));
    if let Some(node) = busiest {
        let mut stack = vec![frame(node)];
        let mut id = node["id"].as_u64().unwrap_or(0);
        while let Some(parent) = parents.get(&id).filter(|_| stack.len() < MAX_STACK) {
            id = *parent;
            match by_id.get(&id) {
                Some(node) if !is_internal(node) => stack.push(frame(node)),
                _ => break,
            }
        }
        lines.push(format!("busiest stack: {}", stack.join(" < ")));
    }
    lines
}

/// Names such as `(idle)` and `(root)` are the profiler's own.
fn is_internal(node: &Value) -> bool {
    node["callFrame"]["functionName"]
        .as_str()
        .is_some_and(|name| name.starts_with('('))
}

/// Keeps only the script's file name: an address can carry room data.
fn frame(node: &Value) -> String {
    let call = &node["callFrame"];
    let name = call["functionName"]
        .as_str()
        .filter(|name| !name.is_empty())
        .unwrap_or("(anonymous)");
    let script = call["url"].as_str().unwrap_or_default();
    let script = script.split(['?', '#']).next().unwrap_or_default();
    let file = script.rsplit('/').next().unwrap_or_default();
    if file.is_empty() {
        return name.to_string();
    }
    format!(
        "{name} {file}:{}:{}",
        call["lineNumber"].as_i64().unwrap_or(0) + 1,
        call["columnNumber"].as_i64().unwrap_or(0) + 1
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn node(id: u64, name: &str, hits: u64, children: &[u64]) -> Value {
        json!({
            "id": id, "hitCount": hits, "children": children,
            "callFrame": { "functionName": name, "lineNumber": 0, "columnNumber": id,
                "url": "http://tauri.localhost/assets/index.js?room=secret" },
        })
    }

    #[test]
    fn profile_names_the_busiest_function_and_how_it_was_reached() {
        let lines = profile_summary(&json!({ "nodes": [
            node(1, "(root)", 0, &[2, 4]), node(2, "notify", 10, &[3]),
            node(3, "render", 70, &[]), node(4, "(idle)", 20, &[]),
        ]}));
        assert_eq!(lines[0], " 70% render index.js:1:4");
        assert_eq!(
            lines.last().unwrap(),
            "busiest stack: render index.js:1:4 < notify index.js:1:3"
        );
        assert!(!lines.join("\n").contains("secret"));
    }

    #[test]
    fn empty_profile_is_reported_instead_of_hidden() {
        assert_eq!(
            profile_summary(&Value::Null),
            ["the profiler returned no samples"]
        );
    }

    #[test]
    fn work_summary_reports_what_happened_between_both_readings() {
        let metrics = |layout: f64, count: u64| {
            json!({ "metrics": [
            { "name": "LayoutDuration", "value": layout }, { "name": "LayoutCount", "value": count }] })
        };
        let line = work_summary(&metrics(1.0, 10), &metrics(3.5, 40));
        assert!(line.contains("layout=2.50s (30x)"), "{line}");
    }
}
