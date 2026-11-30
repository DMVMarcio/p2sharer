//! Disable WebView2 browser commands while retaining ordinary editing shortcuts.
#[tauri::command]
pub fn disable_browser_shortcuts(window: tauri::WebviewWindow) -> Result<(), String> {
    #[cfg(windows)]
    window
        .with_webview(|webview| unsafe {
            use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Settings3;
            use windows_capture_api::core::Interface;
            let result = (|| {
                let settings = webview.controller().CoreWebView2()?.Settings()?;
                settings
                    .cast::<ICoreWebView2Settings3>()?
                    .SetAreBrowserAcceleratorKeysEnabled(false)
            })();
            if let Err(error) = result {
                crate::logger::log_msg(
                    "ERROR",
                    "webview.shortcuts",
                    &format!("Browser shortcut configuration failed: {error:?}"),
                );
            }
        })
        .map_err(|error| error.to_string())?;
    Ok(())
}

/// Switches WebView2 between normal and low memory usage target levels so minimized/hidden
/// windows release decoded image/font caches and trigger idle GC without interrupting WebRTC.
#[tauri::command]
pub fn set_webview_memory_usage(window: tauri::WebviewWindow, low: bool) -> Result<(), String> {
    #[cfg(windows)]
    window
        .with_webview(move |webview| unsafe {
            use webview2_com::Microsoft::Web::WebView2::Win32::{
                ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
                COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
            };
            use windows_capture_api::core::Interface;
            let level = if low {
                COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
            } else {
                COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
            };
            let _ = (|| {
                let core = webview.controller().CoreWebView2()?;
                core.cast::<ICoreWebView2_19>()?
                    .SetMemoryUsageTargetLevel(level)
            })();
        })
        .map_err(|error| error.to_string())?;
    Ok(())
}

/// Last WebView2 visibility applied to the main window (0 unknown, 1 visible, 2 hidden).
#[cfg(windows)]
static MAIN_WEBVIEW_VISIBILITY: std::sync::atomic::AtomicU8 = std::sync::atomic::AtomicU8::new(0);

/// Wry keeps the WebView2 controller visible while its window is minimized, so the page
/// never reports `document.hidden`. Mirroring the minimized state lets the frontend lower
/// the memory target, pause decorative animations and stop background room polling.
/// WebRTC, audio and timers keep running because renderer backgrounding stays disabled.
pub fn sync_main_webview_visibility(window: &tauri::Window, event: &tauri::WindowEvent) {
    #[cfg(windows)]
    {
        use std::sync::atomic::Ordering;
        use tauri::Manager;
        if window.label() != "main" || !matches!(event, tauri::WindowEvent::Resized(_)) {
            return;
        }
        let visible = !window.is_minimized().unwrap_or(false);
        let state = if visible { 1 } else { 2 };
        if MAIN_WEBVIEW_VISIBILITY.swap(state, Ordering::SeqCst) == state {
            return;
        }
        let Some(webview) = window.app_handle().get_webview_window("main") else {
            return;
        };
        let _ = webview.with_webview(move |webview| unsafe {
            if let Err(error) = webview.controller().SetIsVisible(visible) {
                crate::logger::log_msg(
                    "WARN",
                    "webview.visibility",
                    &format!("Could not update WebView visibility: {error:?}"),
                );
            }
        });
    }
    #[cfg(not(windows))]
    let _ = (window, event);
}
