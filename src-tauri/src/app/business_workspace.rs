use serde::{Deserialize, Serialize};
use std::io::{Read, Seek, SeekFrom};
use std::path::PathBuf;
use tauri::image::Image;
use tauri::Window;

const TRAILER_BEGIN: &[u8] = b"<<P2SB_WORKSPACE_META_V1_BEGIN>>";
const TRAILER_END: &[u8] = b"<<P2SB_WORKSPACE_META_V1_END>>";
const MAX_TRAILER_SCAN_BYTES: u64 = 16_384;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BusinessWorkspaceConfig {
    #[serde(default = "default_version")]
    pub version: u32,
    pub org_id: Option<String>,
    pub org_slug: String,
    pub tenant_url: String,
    pub api_base_url: String,
    pub brand_name: Option<String>,
    pub accent_color: Option<String>,
    pub logo_url: Option<String>,
}

fn default_version() -> u32 {
    1
}

fn sanitize_slug_for_dir(slug: &str) -> String {
    let cleaned: String = slug
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    if cleaned.is_empty() {
        "workspace".to_string()
    } else {
        cleaned.to_ascii_lowercase()
    }
}

fn extract_trailer_json(tail: &[u8]) -> Option<BusinessWorkspaceConfig> {
    let end_pos = tail
        .windows(TRAILER_END.len())
        .rposition(|w| w == TRAILER_END)?;
    let prefix = &tail[..end_pos];
    let begin_pos = prefix
        .windows(TRAILER_BEGIN.len())
        .rposition(|w| w == TRAILER_BEGIN)?;
    let json_slice = &prefix[begin_pos + TRAILER_BEGIN.len()..];
    let parsed = serde_json::from_slice::<BusinessWorkspaceConfig>(json_slice).ok()?;
    if parsed.org_slug.trim().is_empty() || parsed.api_base_url.trim().is_empty() {
        return None;
    }
    Some(parsed)
}

fn read_embedded_exe_config() -> Option<BusinessWorkspaceConfig> {
    let exe_path = std::env::current_exe().ok()?;
    let mut file = std::fs::File::open(exe_path).ok()?;
    let len = file.metadata().ok()?.len();
    let scan = len.min(MAX_TRAILER_SCAN_BYTES);
    file.seek(SeekFrom::End(-(scan as i64))).ok()?;
    let mut buf = vec![0u8; scan as usize];
    file.read_exact(&mut buf).ok()?;
    extract_trailer_json(&buf)
}

fn candidate_config_paths() -> Vec<PathBuf> {
    let mut paths = Vec::new();
    if let Ok(exe_path) = std::env::current_exe() {
        if let Some(dir) = exe_path.parent() {
            paths.push(dir.join("workspace.json"));
        }
    }
    paths
}

pub fn load_workspace_config() -> Option<BusinessWorkspaceConfig> {
    if let Some(embedded) = read_embedded_exe_config() {
        return Some(embedded);
    }
    for path in candidate_config_paths() {
        if let Ok(raw) = std::fs::read_to_string(&path) {
            if let Ok(parsed) = serde_json::from_str::<BusinessWorkspaceConfig>(&raw) {
                if !parsed.org_slug.trim().is_empty() && !parsed.api_base_url.trim().is_empty() {
                    return Some(parsed);
                }
            }
        }
    }
    None
}

/// Ensures Business workspaces never share WebView2 storage, cookies, or cache with free P2Sharer
/// or with any other organization on the same machine.
pub fn configure_isolated_webview_data_dir() {
    let Some(cfg) = load_workspace_config() else {
        return;
    };
    let Some(local_data) = dirs::data_local_dir() else {
        return;
    };
    let slug = sanitize_slug_for_dir(&cfg.org_slug);
    let data_dir = local_data
        .join("CorporateWorkspaces")
        .join(slug)
        .join("WebView2");
    if std::fs::create_dir_all(&data_dir).is_ok() {
        std::env::set_var("WEBVIEW2_USER_DATA_FOLDER", &data_dir);
    }
}

#[tauri::command]
pub fn read_business_workspace_config() -> Option<BusinessWorkspaceConfig> {
    load_workspace_config()
}

#[tauri::command]
pub fn apply_window_brand_icon(window: Window, icon_bytes: Vec<u8>) -> Result<(), String> {
    let decoded = image::load_from_memory(&icon_bytes)
        .map_err(|e| format!("Invalid brand icon image: {e}"))?;
    let resized = decoded.resize_exact(64, 64, image::imageops::FilterType::Lanczos3);
    let rgba = resized.to_rgba8();
    let (width, height) = rgba.dimensions();
    let icon = Image::new_owned(rgba.into_raw(), width, height);
    window
        .set_icon(icon)
        .map_err(|e| format!("Failed to update native window icon: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_embedded_trailer_config() {
        let mut blob = b"MZ...fake-pe-bytes...".to_vec();
        blob.extend_from_slice(TRAILER_BEGIN);
        blob.extend_from_slice(
            br#"{"version":1,"orgSlug":"labnegro","tenantUrl":"https://labnegro-b.p2sharer.com","apiBaseUrl":"https://business.p2sharer.com","brandName":"LabNegro"}"#,
        );
        blob.extend_from_slice(TRAILER_END);

        let parsed = extract_trailer_json(&blob).expect("should parse trailer");
        assert_eq!(parsed.org_slug, "labnegro");
        assert_eq!(parsed.brand_name.as_deref(), Some("LabNegro"));
    }
}
