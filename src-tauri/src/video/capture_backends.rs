//! Process-wide facts about the Windows capture backends that every capture session shares.

#[cfg(windows)]
use std::collections::HashMap;
#[cfg(windows)]
use std::sync::{LazyLock, Mutex, OnceLock};

/// Windows Graphics Capture features of this Windows build.
#[derive(Clone, Copy, Debug)]
pub struct WgcCapabilities {
    pub cursor_configurable: bool,
    pub border_configurable: bool,
    pub minimum_update_interval: bool,
}

/// Each `ApiInformation` probe reads WinRT metadata and takes tens of milliseconds, more when
/// capture threads keep the CPU busy. The answer cannot change while the process runs, so it is
/// probed once instead of on every capture start, restart and cursor toggle.
#[cfg(windows)]
pub fn wgc_capabilities() -> WgcCapabilities {
    use windows_capture::graphics_capture_api::GraphicsCaptureApi;
    static CAPABILITIES: OnceLock<WgcCapabilities> = OnceLock::new();
    *CAPABILITIES.get_or_init(|| WgcCapabilities {
        cursor_configurable: GraphicsCaptureApi::is_cursor_settings_supported().unwrap_or(false),
        border_configurable: GraphicsCaptureApi::is_border_settings_supported().unwrap_or(false),
        minimum_update_interval: GraphicsCaptureApi::is_minimum_update_interval_supported()
            .unwrap_or(false),
    })
}

#[cfg(not(windows))]
pub fn wgc_capabilities() -> WgcCapabilities {
    WgcCapabilities {
        cursor_configurable: false,
        border_configurable: false,
        minimum_update_interval: false,
    }
}

/// Probes off the capture path so the first share does not pay for it.
pub fn warm_up() {
    std::thread::spawn(|| {
        let _ = wgc_capabilities();
    });
}

/// Monitors this process currently duplicates through DXGI, with the number of holders.
#[cfg(windows)]
static DUPLICATED_MONITORS: LazyLock<Mutex<HashMap<usize, usize>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// Marks a monitor as duplicated for as long as a DXGI capture holds it.
///
/// Desktop Duplication allows one duplication of an output per process: a second session on
/// the same monitor, such as the preview opened while editing a live share, fails with
/// E_INVALIDARG. Sessions check this first so they can wait for the monitor instead of
/// giving up DXGI for good.
#[cfg(windows)]
pub struct DuplicatedMonitorClaim(usize);

#[cfg(windows)]
impl DuplicatedMonitorClaim {
    pub fn new(monitor: usize) -> Self {
        if let Ok(mut monitors) = DUPLICATED_MONITORS.lock() {
            *monitors.entry(monitor).or_default() += 1;
        }
        Self(monitor)
    }
}

#[cfg(windows)]
impl Drop for DuplicatedMonitorClaim {
    fn drop(&mut self) {
        if let Ok(mut monitors) = DUPLICATED_MONITORS.lock() {
            if let Some(count) = monitors.get_mut(&self.0) {
                *count = count.saturating_sub(1);
                if *count == 0 {
                    monitors.remove(&self.0);
                }
            }
        }
    }
}

#[cfg(windows)]
pub fn monitor_duplicated(monitor: usize) -> bool {
    DUPLICATED_MONITORS
        .lock()
        .map(|monitors| monitors.contains_key(&monitor))
        .unwrap_or(false)
}

/// A window that asked Windows to leave it out of every capture, with its title.
///
/// Some games, such as Valorant with its anti-cheat, set `WDA_EXCLUDEFROMCAPTURE` on their own
/// windows. DXGI, WGC and GDI then all show what lies behind them, so viewers see the desktop
/// instead of the game. Only the owning process can change this, so the broadcaster is told.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ExcludedWindow {
    pub hwnd: usize,
    pub title: String,
}

/// The captured window, or the foreground window over the captured monitor, when it hides
/// itself from capture. Windows of this process (the pointer overlay) are excluded on purpose.
#[cfg(windows)]
pub fn excluded_window(source: &str, monitor: Option<usize>) -> Option<ExcludedWindow> {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::Graphics::Gdi::{MonitorFromWindow, MONITOR_DEFAULTTONULL};
    use windows::Win32::UI::WindowsAndMessaging::{
        GetForegroundWindow, GetWindowDisplayAffinity, GetWindowTextW, GetWindowThreadProcessId,
        IsIconic, IsWindowVisible,
    };
    // WDA_MONITOR (1) paints it black, WDA_EXCLUDEFROMCAPTURE (0x11) removes it.
    const WDA_MONITOR_BIT: u32 = 0x1;
    let hwnd = if let Some(raw) = source.strip_prefix("window:") {
        HWND(raw.parse::<usize>().ok()? as *mut std::ffi::c_void)
    } else {
        let monitor = monitor?;
        let foreground = unsafe { GetForegroundWindow() };
        if foreground.0.is_null()
            || unsafe { MonitorFromWindow(foreground, MONITOR_DEFAULTTONULL) }.0 as usize != monitor
        {
            return None;
        }
        foreground
    };
    unsafe {
        if !IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool() {
            return None;
        }
        let mut pid = 0;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        if pid == std::process::id() {
            return None;
        }
        let mut affinity = 0u32;
        if GetWindowDisplayAffinity(hwnd, &mut affinity).is_err() || affinity & WDA_MONITOR_BIT == 0
        {
            return None;
        }
        let mut title = [0u16; 256];
        let length = GetWindowTextW(hwnd, &mut title).max(0) as usize;
        Some(ExcludedWindow {
            hwnd: hwnd.0 as usize,
            title: String::from_utf16_lossy(&title[..length])
                .trim()
                .to_string(),
        })
    }
}

#[cfg(not(windows))]
pub fn excluded_window(_source: &str, _monitor: Option<usize>) -> Option<ExcludedWindow> {
    None
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn a_monitor_stays_duplicated_until_its_last_claim_ends() {
        // A fake handle no real monitor uses keeps this independent of the test machine.
        let monitor = usize::MAX - 7;
        assert!(!monitor_duplicated(monitor));
        let first = DuplicatedMonitorClaim::new(monitor);
        let second = DuplicatedMonitorClaim::new(monitor);
        drop(first);
        assert!(monitor_duplicated(monitor));
        drop(second);
        assert!(!monitor_duplicated(monitor));
    }
}
