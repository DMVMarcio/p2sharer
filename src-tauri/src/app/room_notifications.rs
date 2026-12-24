//! Windows notifications about people and chat messages in the current room.
//!
//! The interface decides what to announce and groups bursts; a repeated `key` replaces the
//! notification already on screen. They are silent because the application plays its own cues.

const MAX_TITLE_CHARS: usize = 160;
const MAX_BODY_CHARS: usize = 300;
const MAX_AVATAR_BYTES: usize = 256 * 1024;
const PNG_SIGNATURE: &[u8] = b"\x89PNG\r\n\x1a\n";

/// Names and messages come from other people: keep them bounded and valid as XML text.
fn xml_text(value: &str, max_chars: usize) -> String {
    let mut escaped = String::with_capacity(value.len());
    for character in value.chars().take(max_chars) {
        match character {
            '&' => escaped.push_str("&amp;"),
            '<' => escaped.push_str("&lt;"),
            '>' => escaped.push_str("&gt;"),
            '"' => escaped.push_str("&quot;"),
            '\'' => escaped.push_str("&apos;"),
            '\t' | '\n' | '\r' => escaped.push(' '),
            '\u{0}'..='\u{1f}' | '\u{fffe}' | '\u{ffff}' => {}
            other => escaped.push(other),
        }
    }
    escaped
}

fn toast_xml(title: &str, body: &str, avatar_uri: Option<&str>) -> String {
    let mut content = format!("<text>{}</text>", xml_text(title, MAX_TITLE_CHARS));
    if !body.is_empty() {
        content.push_str(&format!("<text>{}</text>", xml_text(body, MAX_BODY_CHARS)));
    }
    if let Some(uri) = avatar_uri {
        content.push_str(&format!(
            r#"<image placement="appLogoOverride" hint-crop="circle" src="{}"/>"#,
            xml_text(uri, 2048)
        ));
    }
    format!(
        r#"<toast><visual><binding template="ToastGeneric">{content}</binding></visual><audio silent="true"/></toast>"#
    )
}

fn decode_avatar(encoded: &str) -> Option<Vec<u8>> {
    use base64::Engine;
    if encoded.len() > MAX_AVATAR_BYTES * 4 / 3 + 4 {
        return None;
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .ok()?;
    bytes.starts_with(PNG_SIGNATURE).then_some(bytes)
}

fn digest(value: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(value)
        .iter()
        .take(16)
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

#[cfg(windows)]
mod desktop {
    use super::*;
    use std::{
        collections::HashMap,
        fs,
        path::{Path, PathBuf},
        sync::{Mutex, OnceLock},
        time::Duration,
    };
    use tauri::{Emitter, Manager};
    use windows::{
        core::{IInspectable, HSTRING, PCWSTR},
        Data::Xml::Dom::XmlDocument,
        Foundation::TypedEventHandler,
        Win32::System::Registry::{RegSetKeyValueW, HKEY_CURRENT_USER, REG_SZ},
        UI::Notifications::{ToastNotification, ToastNotificationManager, ToastNotifier},
    };

    /// Same identifier the installers write to the Start menu shortcut.
    const APP_ID: &str = "com.p2sharer.desktop";
    const ICON: &[u8] = include_bytes!("../../icons/128x128.png");
    const STALE_AVATAR: Duration = Duration::from_secs(24 * 60 * 60);

    /// Notifications on screen, by tag. Windows only reports clicks while they are alive.
    static SHOWN: Mutex<Option<HashMap<String, ToastNotification>>> = Mutex::new(None);
    static AVATARS: OnceLock<PathBuf> = OnceLock::new();

    fn shown() -> std::sync::MutexGuard<'static, Option<HashMap<String, ToastNotification>>> {
        SHOWN
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Several instances may run at once; each one only withdraws its own notifications.
    fn group() -> HSTRING {
        HSTRING::from(format!("room-{}", std::process::id()))
    }

    fn avatar_prefix() -> String {
        format!("{}-", std::process::id())
    }

    fn set_identity_value(name: &str, value: &str) {
        let key = HSTRING::from(format!(r"Software\Classes\AppUserModelId\{APP_ID}"));
        let name = HSTRING::from(name);
        let data: Vec<u16> = value.encode_utf16().chain(Some(0)).collect();
        let status = unsafe {
            RegSetKeyValueW(
                HKEY_CURRENT_USER,
                PCWSTR(key.as_ptr()),
                PCWSTR(name.as_ptr()),
                REG_SZ.0,
                Some(data.as_ptr().cast()),
                (data.len() * 2) as u32,
            )
        };
        if status.is_err() {
            crate::logger::log_msg(
                "WARN",
                "notifications",
                &format!("Could not register {name}: {status:?}"),
            );
        }
    }

    /// Prepares the avatar folder and, outside the Store package, the name and icon Windows
    /// shows; the portable version has no Start menu shortcut to provide them.
    fn prepare(app: &tauri::AppHandle) -> Result<&'static Path, String> {
        if let Some(directory) = AVATARS.get() {
            return Ok(directory);
        }
        let data = app
            .path()
            .app_local_data_dir()
            .map_err(|error| error.to_string())?;
        let directory = data.join("notification-avatars");
        fs::create_dir_all(&directory).map_err(|error| error.to_string())?;
        remove_avatars(&directory, |path| {
            fs::metadata(path)
                .and_then(|metadata| metadata.modified())
                .ok()
                .and_then(|modified| modified.elapsed().ok())
                .is_some_and(|age| age > STALE_AVATAR)
        });
        if !crate::app_distribution::is_store_package() {
            let icon = data.join("notification-icon.png");
            if fs::read(&icon).ok().as_deref() != Some(ICON) {
                fs::write(&icon, ICON).map_err(|error| error.to_string())?;
            }
            set_identity_value("DisplayName", "P2Sharer");
            set_identity_value("IconUri", &icon.to_string_lossy());
        }
        Ok(AVATARS.get_or_init(|| directory))
    }

    fn remove_avatars(directory: &Path, matches: impl Fn(&Path) -> bool) {
        for entry in fs::read_dir(directory).into_iter().flatten().flatten() {
            let path = entry.path();
            if path.extension().is_some_and(|extension| extension == "png") && matches(&path) {
                let _ = fs::remove_file(path);
            }
        }
    }

    /// Windows reads the image itself, so it needs the real location: Store packages redirect
    /// local data and only the resolved path exists outside the package.
    fn store_avatar(directory: &Path, bytes: &[u8]) -> Option<String> {
        let path = directory.join(format!("{}{}.png", avatar_prefix(), digest(bytes)));
        if !path.exists() {
            fs::write(&path, bytes).ok()?;
        }
        let resolved = fs::canonicalize(&path).ok()?;
        let resolved = resolved.to_string_lossy();
        let plain = resolved.strip_prefix(r"\\?\").unwrap_or(&resolved);
        Some(tauri::Url::from_file_path(plain).ok()?.to_string())
    }

    fn notifier() -> windows::core::Result<ToastNotifier> {
        if crate::app_distribution::is_store_package() {
            ToastNotificationManager::CreateToastNotifier()
        } else {
            ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(APP_ID))
        }
    }

    pub fn show(
        app: &tauri::AppHandle,
        key: &str,
        kind: String,
        title: &str,
        body: &str,
        avatar: Option<Vec<u8>>,
    ) -> Result<(), String> {
        let directory = prepare(app)?;
        let avatar = avatar.and_then(|bytes| store_avatar(directory, &bytes));
        let tag = digest(key.as_bytes());
        let present = || -> windows::core::Result<ToastNotification> {
            let document = XmlDocument::new()?;
            document.LoadXml(&HSTRING::from(toast_xml(title, body, avatar.as_deref())))?;
            let toast = ToastNotification::CreateToastNotification(&document)?;
            toast.SetTag(&HSTRING::from(&tag))?;
            toast.SetGroup(&group())?;
            let app = app.clone();
            toast.Activated(&TypedEventHandler::<ToastNotification, IInspectable>::new(
                move |_, _| {
                    if let Some(window) = app.get_webview_window("main") {
                        let _ = window.unminimize();
                        let _ = window.show();
                        let _ = window.set_focus();
                    }
                    let _ = app.emit_to("main", "room-notification-activated", &kind);
                    Ok(())
                },
            ))?;
            notifier()?.Show(&toast)?;
            Ok(toast)
        };
        let toast = present().map_err(|error| error.to_string())?;
        shown().get_or_insert_default().insert(tag, toast);
        Ok(())
    }

    pub fn remove(key: &str) -> Result<(), String> {
        let tag = digest(key.as_bytes());
        let known = shown().as_mut().and_then(|open| open.remove(&tag));
        if known.is_none() {
            return Ok(());
        }
        let withdraw = || -> windows::core::Result<()> {
            let history = ToastNotificationManager::History()?;
            let tag = HSTRING::from(&tag);
            if crate::app_distribution::is_store_package() {
                history.RemoveGroupedTag(&tag, &group())
            } else {
                history.RemoveGroupedTagWithId(&tag, &group(), &HSTRING::from(APP_ID))
            }
        };
        withdraw().map_err(|error| error.to_string())
    }

    pub fn clear() -> Result<(), String> {
        let Some(open) = shown().take() else {
            return Ok(());
        };
        let withdraw = || -> windows::core::Result<()> {
            let history = ToastNotificationManager::History()?;
            if crate::app_distribution::is_store_package() {
                history.RemoveGroup(&group())
            } else {
                history.RemoveGroupWithId(&group(), &HSTRING::from(APP_ID))
            }
        };
        let result = withdraw().map_err(|error| error.to_string());
        drop(open);
        if let Some(directory) = AVATARS.get() {
            let prefix = avatar_prefix();
            remove_avatars(directory, |path| {
                path.file_name()
                    .is_some_and(|name| name.to_string_lossy().starts_with(&prefix))
            });
        }
        result
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn windows_parses_notifications_with_hostile_names_and_messages() {
            let title = "Ana <script> & \"Beto\" 'x' \u{1}\u{ffff}😀";
            let xml = toast_xml(
                title,
                "]]></text></toast>\nlinha",
                Some("file:///C:/a%20b.png"),
            );
            let document = XmlDocument::new().unwrap();
            document.LoadXml(&HSTRING::from(xml)).unwrap();
            let texts = document
                .GetElementsByTagName(&HSTRING::from("text"))
                .unwrap();
            assert_eq!(texts.Length().unwrap(), 2);
            assert_eq!(
                texts.Item(0).unwrap().InnerText().unwrap().to_string(),
                "Ana <script> & \"Beto\" 'x' 😀"
            );
            assert_eq!(
                texts.Item(1).unwrap().InnerText().unwrap().to_string(),
                "]]></text></toast> linha"
            );
        }

        #[test]
        fn avatars_resolve_to_file_urls_and_only_matching_files_are_removed() {
            let directory =
                std::env::temp_dir().join(format!("p2sharer avatars {}", std::process::id()));
            fs::create_dir_all(&directory).unwrap();
            let other = directory.join("other.png");
            fs::write(&other, b"other").unwrap();
            let uri = store_avatar(&directory, PNG_SIGNATURE).unwrap();
            assert!(uri.starts_with("file:///") && !uri.contains(' '));
            let path = tauri::Url::parse(&uri).unwrap().to_file_path().unwrap();
            assert_eq!(fs::read(&path).unwrap(), PNG_SIGNATURE);
            remove_avatars(&directory, |candidate| candidate != other);
            assert!(!path.exists() && other.exists());
            fs::remove_dir_all(&directory).unwrap();
        }
    }
}

/// Shows a notification, or replaces the one already shown with the same key.
#[tauri::command]
pub async fn show_room_notification(
    window: tauri::Window,
    key: String,
    kind: String,
    title: String,
    body: String,
    avatar: Option<String>,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Only the main window sends notifications".into());
    }
    let avatar = avatar.as_deref().and_then(decode_avatar);
    #[cfg(windows)]
    {
        use tauri::Manager;
        desktop::show(window.app_handle(), &key, kind, &title, &body, avatar)
    }
    #[cfg(not(windows))]
    {
        let _ = (key, kind, title, body, avatar);
        Ok(())
    }
}

#[tauri::command]
pub async fn remove_room_notification(window: tauri::Window, key: String) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Only the main window removes notifications".into());
    }
    #[cfg(windows)]
    {
        desktop::remove(&key)
    }
    #[cfg(not(windows))]
    {
        let _ = key;
        Ok(())
    }
}

#[tauri::command]
pub async fn clear_room_notifications(window: tauri::Window) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Only the main window clears notifications".into());
    }
    clear()
}

/// Withdraws this instance's notifications; also runs on exit, when clicks can no longer be handled.
pub fn clear() -> Result<(), String> {
    #[cfg(windows)]
    {
        desktop::clear()
    }
    #[cfg(not(windows))]
    {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn notification_text_is_bounded_and_avatars_must_be_png() {
        use base64::Engine;
        let engine = base64::engine::general_purpose::STANDARD;
        assert_eq!(xml_text(&"é".repeat(500), 10), "é".repeat(10));
        assert!(!toast_xml("Ana", "", None).contains("image"));
        assert!(decode_avatar(&engine.encode(PNG_SIGNATURE)).is_some());
        assert!(decode_avatar(&engine.encode(b"GIF89a")).is_none());
        assert!(decode_avatar("not base64!").is_none());
        assert!(decode_avatar(&"A".repeat(MAX_AVATAR_BYTES * 2)).is_none());
    }
}
