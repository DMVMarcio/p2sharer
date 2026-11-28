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
