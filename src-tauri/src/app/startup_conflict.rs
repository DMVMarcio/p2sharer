//! Explains startup failures the user can fix instead of closing without a word.

/// WebView2 only shares a user data folder between processes started with the same browser
/// arguments. While another P2Sharer version runs with different ones, creating the window fails
/// with HRESULT_FROM_WIN32(ERROR_INVALID_STATE).
const DATA_FOLDER_IN_USE: &str = "0x8007139F";

pub fn is_other_version_running(panic_payload: &str) -> bool {
    panic_payload.contains("WebView2") && panic_payload.contains(DATA_FOLDER_IN_USE)
}

/// Called from the panic hook: shows a native message when the panic is a version conflict.
pub fn explain(panic_payload: &str) {
    if !is_other_version_running(panic_payload) {
        return;
    }
    #[cfg(windows)]
    {
        use windows::core::HSTRING;
        use windows::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONWARNING, MB_OK};
        let locale = crate::localization::get_system_locale().unwrap_or_default();
        let copy =
            crate::localization::startup_conflict_copy(crate::localization::app_language(&locale));
        unsafe {
            MessageBoxW(
                None,
                &HSTRING::from(copy.body),
                &HSTRING::from(copy.title),
                MB_OK | MB_ICONWARNING,
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::localization::app_language;

    #[test]
    fn only_the_webview_data_folder_conflict_is_explained() {
        let payload =
            "Failed to setup app: runtime error: failed to create webview: WebView2 error: \
            WindowsError(Error { code: HRESULT(0x8007139F), message: \"...\" })";
        assert!(is_other_version_running(payload));
        assert!(!is_other_version_running(
            "WebView2 error: HRESULT(0x80070005)"
        ));
        assert!(!is_other_version_running("index out of bounds"));
    }

    #[test]
    fn windows_locales_map_like_the_frontend() {
        assert_eq!(app_language("pt-PT"), "pt-BR");
        assert_eq!(app_language("zh-Hant-HK"), "zh-TW");
        assert_eq!(app_language("zh-SG"), "zh-CN");
        assert_eq!(app_language("de-AT"), "de");
        assert_eq!(app_language("nl-NL"), "en");
    }
}
