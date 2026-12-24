use std::fs;
use std::path::PathBuf;
use tauri::Manager;

#[cfg(windows)]
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
#[cfg(windows)]
use std::fs::{File, OpenOptions};
#[cfg(windows)]
use std::os::windows::fs::OpenOptionsExt;
#[cfg(windows)]
use std::path::Path;
#[cfg(windows)]
use std::time::Duration;

#[cfg(windows)]
use windows::core::PCWSTR;
#[cfg(windows)]
use windows::Win32::Foundation::{LocalFree, HLOCAL};
#[cfg(windows)]
use windows::Win32::Security::Cryptography::{
    CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
};

fn room_path(app: &tauri::AppHandle, room_id: &str) -> Result<PathBuf, String> {
    if room_id.len() != 32 || !room_id.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err("Invalid room identifier".into());
    }
    let dir = app
        .path()
        .app_local_data_dir()
        .map_err(|e| e.to_string())?
        .join("rooms");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join(format!("{}.vault", room_id.to_ascii_lowercase())))
}

#[cfg(windows)]
fn protect(bytes: &[u8]) -> Result<Vec<u8>, String> {
    let input = CRYPT_INTEGER_BLOB {
        cbData: bytes.len() as u32,
        pbData: bytes.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB::default();
    unsafe {
        CryptProtectData(
            &input,
            PCWSTR::null(),
            None,
            None,
            None,
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
        .map_err(|e| e.to_string())?;
        let result = std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec();
        LocalFree(HLOCAL(output.pbData as *mut _));
        Ok(result)
    }
}

#[cfg(windows)]
fn unprotect(bytes: &[u8]) -> Result<Vec<u8>, String> {
    if bytes.is_empty() {
        return Err("Ciphertext is empty".into());
    }
    let input = CRYPT_INTEGER_BLOB {
        cbData: bytes.len() as u32,
        pbData: bytes.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB::default();
    unsafe {
        CryptUnprotectData(
            &input,
            None,
            None,
            None,
            None,
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
        .map_err(|e| e.to_string())?;
        let result = std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec();
        LocalFree(HLOCAL(output.pbData as *mut _));
        Ok(result)
    }
}

#[cfg(windows)]
fn invite_version(record: &serde_json::Value) -> Result<(String, u64, u64), String> {
    let invite = record
        .get("invite")
        .and_then(|value| value.as_str())
        .ok_or("Missing room invitation")?;
    let (prefix, payload) = invite.split_once('.').ok_or("Invalid room invitation")?;
    if prefix != "p2s3" && prefix != "p2s4" && prefix != "p2s5" {
        return Err("Invalid room invitation version".into());
    }
    let decoded = URL_SAFE_NO_PAD.decode(payload).map_err(|e| e.to_string())?;
    let fields: serde_json::Value = serde_json::from_slice(&decoded).map_err(|e| e.to_string())?;
    let fields = fields.as_array().ok_or("Invalid room invitation payload")?;
    let root = fields
        .get(1)
        .and_then(|value| value.as_str())
        .ok_or("Missing creator key")?
        .to_owned();
    if prefix == "p2s3" {
        return Ok((root, 0, 0));
    }
    let epoch = fields
        .get(3)
        .and_then(|value| value.as_u64())
        .ok_or("Invalid authority epoch")?;
    let revision = fields
        .get(4)
        .and_then(|value| value.as_u64())
        .ok_or("Invalid invitation revision")?;
    Ok((root, epoch, revision))
}

#[cfg(windows)]
fn retain_newer_invite(
    incoming: &mut serde_json::Value,
    current: &serde_json::Value,
) -> Result<(), String> {
    let (incoming_key, incoming_epoch, incoming_revision) = invite_version(incoming)?;
    let (current_key, current_epoch, current_revision) = invite_version(current)?;
    if incoming_key != current_key {
        return Err("Room creator key changed".into());
    }
    let incoming_rank = (incoming_epoch, incoming_revision);
    let current_rank = (current_epoch, current_revision);
    if incoming_rank == current_rank && incoming.get("invite") != current.get("invite") {
        return Err("Conflicting room invitation revision".into());
    }
    if incoming_rank < current_rank {
        incoming["invite"] = current["invite"].clone();
        incoming["name"] = current["name"].clone();
        if incoming.get("customName").is_none() && current.get("customName").is_some() {
            incoming["customName"] = current["customName"].clone();
        }
    }
    Ok(())
}

#[cfg(windows)]
fn lock_room_file(path: &Path) -> Result<File, String> {
    let lock_path = path.with_extension("lock");
    for _ in 0..100 {
        match OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .share_mode(0)
            .open(&lock_path)
        {
            Ok(file) => return Ok(file),
            Err(error) if error.kind() == std::io::ErrorKind::PermissionDenied => {
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(error) => return Err(error.to_string()),
        }
    }
    Err("Room vault is busy".into())
}

pub const DEFAULT_MAX_DISPOSABLE_ROOMS: usize = 30;

#[cfg(windows)]
pub fn prune_disposable_vault_records(dir: &Path, max_disposable: usize) -> Result<usize, String> {
    if !dir.exists() {
        return Ok(0);
    }
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(e) => return Err(e.to_string()),
    };
    let mut lock_paths = Vec::new();
    let mut disposable_vaults: Vec<(PathBuf, std::time::SystemTime)> = Vec::new();

    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) == Some("lock") {
            lock_paths.push(path);
            continue;
        }
        if path.extension().and_then(|e| e.to_str()) != Some("vault") {
            continue;
        }
        let mtime = entry
            .metadata()
            .and_then(|m| m.modified())
            .unwrap_or(std::time::SystemTime::UNIX_EPOCH);
        if let Ok(ciphertext) = fs::read(&path) {
            if let Ok(plaintext) = unprotect(&ciphertext) {
                if let Ok(json) = serde_json::from_slice::<serde_json::Value>(&plaintext) {
                    let saved = json.get("saved").and_then(|v| v.as_bool()).unwrap_or(false);
                    let owned = json.get("owned").and_then(|v| v.as_bool()).unwrap_or(false);
                    if !saved && !owned {
                        disposable_vaults.push((path, mtime));
                    }
                }
            }
        }
    }

    // Clean up orphaned lock files that have no matching vault file
    for lock in lock_paths {
        let vault = lock.with_extension("vault");
        if !vault.exists() {
            let _ = fs::remove_file(lock);
        }
    }

    let mut removed = 0;
    if disposable_vaults.len() > max_disposable {
        // Sort descending: newest first, oldest last
        disposable_vaults.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| b.0.cmp(&a.0)));
        for (excess_path, _) in &disposable_vaults[max_disposable..] {
            if fs::remove_file(excess_path).is_ok() {
                removed += 1;
                let lock_file = excess_path.with_extension("lock");
                if lock_file.exists() {
                    let _ = fs::remove_file(lock_file);
                }
            }
        }
    }

    Ok(removed)
}

#[cfg(windows)]
fn log_vault(message: &str) {
    crate::logger::log_msg("WARN", "rooms.vault", message);
}

#[cfg(windows)]
pub fn read_room_records_from_dir(dir: &Path) -> Result<Vec<String>, String> {
    if !dir.exists() {
        return Ok(Vec::new());
    }
    let _ = prune_disposable_vault_records(dir, DEFAULT_MAX_DISPOSABLE_ROOMS);
    let mut records = Vec::new();
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(error) => {
            log_vault(&format!(
                "Failed to read rooms directory {:?}: {}",
                dir, error
            ));
            return Ok(records);
        }
    };
    for entry in entries {
        let entry = match entry {
            Ok(entry) => entry,
            Err(error) => {
                log_vault(&format!("Failed to inspect entry in {:?}: {}", dir, error));
                continue;
            }
        };
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("vault") {
            continue;
        }
        let _lock = match lock_room_file(&path) {
            Ok(lock) => lock,
            Err(error) => {
                log_vault(&format!("Could not lock {:?}: {}", path, error));
                continue;
            }
        };
        let ciphertext = match fs::read(&path) {
            Ok(bytes) => bytes,
            Err(error) => {
                log_vault(&format!("Failed to read {:?}: {}", path, error));
                continue;
            }
        };
        if ciphertext.is_empty() {
            log_vault(&format!("Empty vault file quarantined: {:?}", path));
            let _ = fs::rename(&path, path.with_extension("vault.corrupt"));
            continue;
        }
        let plaintext = match unprotect(&ciphertext) {
            Ok(bytes) => bytes,
            Err(error) => {
                log_vault(&format!(
                    "Failed to decrypt {:?}: {}, quarantining",
                    path, error
                ));
                let _ = fs::rename(&path, path.with_extension("vault.corrupt"));
                continue;
            }
        };
        match String::from_utf8(plaintext) {
            Ok(content) => records.push(content),
            Err(error) => {
                log_vault(&format!(
                    "Failed to decode UTF-8 from {:?}: {}, quarantining",
                    path, error
                ));
                let _ = fs::rename(&path, path.with_extension("vault.corrupt"));
            }
        }
    }
    Ok(records)
}

#[tauri::command]
pub async fn save_room_record(
    app: tauri::AppHandle,
    room_id: String,
    data: String,
) -> Result<(), String> {
    if data.len() > 131_072 {
        return Err("Room record is too large".into());
    }
    let path = room_path(&app, &room_id)?;
    #[cfg(windows)]
    {
        tauri::async_runtime::spawn_blocking(move || {
            let _lock = lock_room_file(&path)?;
            let mut incoming: serde_json::Value =
                serde_json::from_str(&data).map_err(|e| e.to_string())?;
            if path.exists() {
                if let Ok(previous) = fs::read(&path) {
                    if !previous.is_empty() {
                        if let Ok(plaintext) = unprotect(&previous) {
                            if let Ok(current) = serde_json::from_slice(&plaintext) {
                                retain_newer_invite(&mut incoming, &current)?;
                            }
                        }
                    }
                }
            }
            let serialized = serde_json::to_vec(&incoming).map_err(|e| e.to_string())?;
            let ciphertext = protect(&serialized)?;
            fs::write(&path, ciphertext).map_err(|e| e.to_string())?;
            if let Some(parent) = path.parent() {
                let _ = prune_disposable_vault_records(parent, DEFAULT_MAX_DISPOSABLE_ROOMS);
            }
            Ok(())
        })
        .await
        .map_err(|e| e.to_string())?
    }
    #[cfg(not(windows))]
    {
        let _ = path;
        Err("Protected room storage requires Windows".into())
    }
}

#[tauri::command]
pub async fn list_room_records(app: tauri::AppHandle) -> Result<Vec<String>, String> {
    let dir = app
        .path()
        .app_local_data_dir()
        .map_err(|e| e.to_string())?
        .join("rooms");
    if !dir.exists() {
        return Ok(Vec::new());
    }
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(windows)]
        {
            read_room_records_from_dir(&dir)
        }
        #[cfg(not(windows))]
        {
            Err("Protected room storage requires Windows".into())
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn delete_room_record(app: tauri::AppHandle, room_id: String) -> Result<(), String> {
    let path = room_path(&app, &room_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(windows)]
        let _lock = lock_room_file(&path)?;
        if path.exists() {
            fs::remove_file(&path).map_err(|e| e.to_string())?;
        }
        let corrupt_path = path.with_extension("vault.corrupt");
        if corrupt_path.exists() {
            let _ = fs::remove_file(corrupt_path);
        }
        let lock_path = path.with_extension("lock");
        if lock_path.exists() {
            let _ = fs::remove_file(lock_path);
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    fn record(revision: u64, name: &str) -> serde_json::Value {
        let payload =
            serde_json::json!(["room", "creator", name, 0, revision, [], [], "signature"]);
        serde_json::json!({
            "invite": format!("p2s4.{}", URL_SAFE_NO_PAD.encode(payload.to_string())),
            "name": name,
            "customName": "My local title",
        })
    }

    #[test]
    fn native_vault_keeps_newer_invitation_when_another_process_writes_old_state() {
        let current = record(12, "Current name");
        let mut stale = record(10, "Old name");
        stale.as_object_mut().unwrap().remove("customName");
        retain_newer_invite(&mut stale, &current).unwrap();
        assert_eq!(stale["invite"], current["invite"]);
        assert_eq!(stale["name"], "Current name");
        assert_eq!(stale["customName"], "My local title");
        let mut conflict = record(12, "Conflicting name");
        assert!(retain_newer_invite(&mut conflict, &current).is_err());
    }

    #[test]
    fn read_room_records_quarantines_corrupted_and_empty_vault_files() {
        let temp_dir = std::env::temp_dir().join(format!(
            "p2s_test_vault_{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&temp_dir).unwrap();

        let valid_data = br#"{"valid": true}"#;
        let valid_cipher = protect(valid_data).unwrap();
        let valid_file = temp_dir.join("0123456789abcdef0123456789abcdef.vault");
        fs::write(&valid_file, valid_cipher).unwrap();

        let empty_file = temp_dir.join("00000000000000000000000000000000.vault");
        fs::write(&empty_file, b"").unwrap();

        let corrupt_file = temp_dir.join("ffffffffffffffffffffffffffffffff.vault");
        fs::write(&corrupt_file, b"corrupted non-encrypted bytes").unwrap();

        let records = read_room_records_from_dir(&temp_dir).unwrap();

        assert_eq!(records.len(), 1);
        assert_eq!(records[0], r#"{"valid": true}"#);

        assert!(!empty_file.exists());
        assert!(temp_dir
            .join("00000000000000000000000000000000.vault.corrupt")
            .exists());

        assert!(!corrupt_file.exists());
        assert!(temp_dir
            .join("ffffffffffffffffffffffffffffffff.vault.corrupt")
            .exists());

        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn prune_disposable_vault_records_retains_recent_and_preserves_saved_and_owned() {
        let temp_dir = std::env::temp_dir().join(format!(
            "p2s_test_prune_{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&temp_dir).unwrap();

        // 1 saved room
        let saved_cipher =
            protect(br#"{"saved": true, "owned": false, "name": "Saved Room"}"#).unwrap();
        let saved_file = temp_dir.join("saved1.vault");
        fs::write(&saved_file, &saved_cipher).unwrap();

        // 1 owned room
        let owned_cipher =
            protect(br#"{"saved": false, "owned": true, "name": "Owned Room"}"#).unwrap();
        let owned_file = temp_dir.join("owned1.vault");
        fs::write(&owned_file, &owned_cipher).unwrap();

        // 4 disposable rooms written sequentially
        let mut disp_files = Vec::new();
        for i in 0..4 {
            let disp_cipher = protect(
                format!(
                    r#"{{"saved": false, "owned": false, "name": "Disp {}"}}"#,
                    i
                )
                .as_bytes(),
            )
            .unwrap();
            let disp_file = temp_dir.join(format!("disp_{}.vault", i));
            fs::write(&disp_file, &disp_cipher).unwrap();
            disp_files.push(disp_file);
            std::thread::sleep(std::time::Duration::from_millis(15));
        }

        // 1 orphaned lock file
        let orphan_lock = temp_dir.join("orphan.lock");
        fs::write(&orphan_lock, b"lock").unwrap();
        assert!(orphan_lock.exists());

        // Prune keeping at most 2 disposable rooms
        let removed = prune_disposable_vault_records(&temp_dir, 2).unwrap();
        assert_eq!(removed, 2);

        // Saved and owned must still exist
        assert!(saved_file.exists());
        assert!(owned_file.exists());

        // Oldest 2 disposable rooms (disp_0 and disp_1) should be removed
        assert!(!disp_files[0].exists());
        assert!(!disp_files[1].exists());

        // Newest 2 disposable rooms (disp_2 and disp_3) must still exist
        assert!(disp_files[2].exists());
        assert!(disp_files[3].exists());

        // Orphaned lock file should be cleaned up
        assert!(!orphan_lock.exists());

        let _ = fs::remove_dir_all(&temp_dir);
    }
}
