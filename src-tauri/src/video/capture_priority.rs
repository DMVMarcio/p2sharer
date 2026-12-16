//! Keeps a live capture scheduled while another application saturates the machine.
//!
//! A focused game receives the foreground boost, and Windows 11 ignores the 1 ms timer request of
//! a process whose windows are fully covered. Both starve frame pacing. Raised priorities last
//! only while a capture session runs. MMCSS is avoided because its tasks enable the system-wide
//! network throttle, which limits fast peer transfers.

use std::collections::HashMap;
use std::sync::{Condvar, Mutex};
use std::time::Duration;
use windows::Win32::Foundation::{CloseHandle, HANDLE};
use windows::Win32::System::Threading::{
    GetCurrentProcess, GetCurrentThread, GetPriorityClass, OpenProcess, ProcessPowerThrottling,
    SetPriorityClass, SetProcessInformation, SetThreadPriority, ABOVE_NORMAL_PRIORITY_CLASS,
    BELOW_NORMAL_PRIORITY_CLASS, NORMAL_PRIORITY_CLASS, PROCESS_CREATION_FLAGS,
    PROCESS_POWER_THROTTLING_CURRENT_VERSION, PROCESS_POWER_THROTTLING_EXECUTION_SPEED,
    PROCESS_POWER_THROTTLING_IGNORE_TIMER_RESOLUTION, PROCESS_POWER_THROTTLING_STATE,
    PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SET_INFORMATION, THREAD_PRIORITY_HIGHEST,
};

/// WebView2 processes can restart or lower their own class, so the boost is renewed.
const RENEW_INTERVAL: Duration = Duration::from_secs(5);
const GPU_THREAD_PRIORITY: i32 = 7;
const GPU_CLASS_NORMAL: i32 = 2;
const GPU_CLASS_ABOVE_NORMAL: i32 = 3;

#[derive(Default)]
struct Sessions {
    active: usize,
    keeper_running: bool,
}

static SESSIONS: Mutex<Sessions> = Mutex::new(Sessions {
    active: 0,
    keeper_running: false,
});
static CHANGED: Condvar = Condvar::new();

/// Raises the calling thread above the normal work of a focused application.
/// Capture threads end with their session, so nothing restores it.
pub fn raise_media_thread() {
    unsafe {
        let _ = SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_HIGHEST);
    }
}

/// Lets capture conversion and encoding run ahead of a game that fills the GPU queue.
pub fn raise_gpu_thread(device: &windows_capture_api::Win32::Graphics::Direct3D11::ID3D11Device) {
    use windows_capture_api::core::Interface;
    use windows_capture_api::Win32::Graphics::Dxgi::{IDXGIDevice, IDXGIDevice1};
    if let Ok(dxgi) = device.cast::<IDXGIDevice>() {
        let _ = unsafe { dxgi.SetGPUThreadPriority(GPU_THREAD_PRIORITY) };
    }
    if let Ok(dxgi) = device.cast::<IDXGIDevice1>() {
        let _ = unsafe { dxgi.SetMaximumFrameLatency(1) };
    }
}

/// Holds the process boost for one capture session.
pub struct CapturePriority(());

impl CapturePriority {
    pub fn begin() -> Self {
        let mut sessions = SESSIONS.lock().unwrap_or_else(|lock| lock.into_inner());
        sessions.active += 1;
        if !sessions.keeper_running {
            sessions.keeper_running = true;
            std::thread::spawn(keep_boosted);
        }
        Self(())
    }
}

impl Drop for CapturePriority {
    fn drop(&mut self) {
        let mut sessions = SESSIONS.lock().unwrap_or_else(|lock| lock.into_inner());
        sessions.active = sessions.active.saturating_sub(1);
        CHANGED.notify_all();
    }
}

fn keep_boosted() {
    let mut original = HashMap::new();
    let gpu_class = set_gpu_class(GPU_CLASS_ABOVE_NORMAL);
    boost_processes(&mut original);
    crate::logger::log_msg(
        "INFO",
        "capture.priority",
        &format!("raised processes={} gpu_class={gpu_class}", original.len()),
    );
    let mut sessions = SESSIONS.lock().unwrap_or_else(|lock| lock.into_inner());
    loop {
        if sessions.active == 0 {
            // Restored under the lock: a session starting now waits and boosts again afterwards.
            restore_processes(&original);
            set_gpu_class(GPU_CLASS_NORMAL);
            sessions.keeper_running = false;
            return;
        }
        let (guard, timeout) = CHANGED
            .wait_timeout(sessions, RENEW_INTERVAL)
            .unwrap_or_else(|lock| lock.into_inner());
        sessions = guard;
        if timeout.timed_out() && sessions.active > 0 {
            drop(sessions);
            boost_processes(&mut original);
            sessions = SESSIONS.lock().unwrap_or_else(|lock| lock.into_inner());
        }
    }
}

struct ProcessHandle(HANDLE);

impl ProcessHandle {
    fn open(pid: u32) -> Option<Self> {
        unsafe {
            OpenProcess(
                PROCESS_SET_INFORMATION | PROCESS_QUERY_LIMITED_INFORMATION,
                false,
                pid,
            )
        }
        .ok()
        .map(Self)
    }
}

impl Drop for ProcessHandle {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseHandle(self.0);
        }
    }
}

fn boost_processes(original: &mut HashMap<u32, u32>) {
    for pid in media_processes() {
        let Some(process) = ProcessHandle::open(pid) else {
            continue;
        };
        let class = unsafe { GetPriorityClass(process.0) };
        // Chromium already runs its GPU process above normal.
        if class == NORMAL_PRIORITY_CLASS.0 || class == BELOW_NORMAL_PRIORITY_CLASS.0 {
            unsafe {
                if SetPriorityClass(process.0, ABOVE_NORMAL_PRIORITY_CLASS).is_ok() {
                    original.entry(pid).or_insert(class);
                }
            }
        }
        set_power_throttling(&process, true);
    }
}

fn restore_processes(original: &HashMap<u32, u32>) {
    for pid in media_processes() {
        let Some(process) = ProcessHandle::open(pid) else {
            continue;
        };
        if let Some(class) = original.get(&pid) {
            unsafe {
                if GetPriorityClass(process.0) == ABOVE_NORMAL_PRIORITY_CLASS.0 {
                    let _ = SetPriorityClass(process.0, PROCESS_CREATION_FLAGS(*class));
                }
            }
        }
        set_power_throttling(&process, false);
    }
}

/// `exempt` keeps full speed and the 1 ms timer while covered; otherwise Windows decides again.
fn set_power_throttling(process: &ProcessHandle, exempt: bool) {
    let state = PROCESS_POWER_THROTTLING_STATE {
        Version: PROCESS_POWER_THROTTLING_CURRENT_VERSION,
        ControlMask: if exempt {
            PROCESS_POWER_THROTTLING_EXECUTION_SPEED
                | PROCESS_POWER_THROTTLING_IGNORE_TIMER_RESOLUTION
        } else {
            0
        },
        StateMask: 0,
    };
    let size = std::mem::size_of::<PROCESS_POWER_THROTTLING_STATE>() as u32;
    unsafe {
        let applied = SetProcessInformation(
            process.0,
            ProcessPowerThrottling,
            (&state as *const PROCESS_POWER_THROTTLING_STATE).cast(),
            size,
        );
        if applied.is_err() && exempt {
            // Windows 10 only knows the execution speed flag.
            let state = PROCESS_POWER_THROTTLING_STATE {
                ControlMask: PROCESS_POWER_THROTTLING_EXECUTION_SPEED,
                ..state
            };
            let _ = SetProcessInformation(
                process.0,
                ProcessPowerThrottling,
                (&state as *const PROCESS_POWER_THROTTLING_STATE).cast(),
                size,
            );
        }
    }
}

/// This process and the WebView2 processes below it, which decode, encode and send the video.
fn media_processes() -> Vec<u32> {
    let own = std::process::id();
    let mut entries = Vec::new();
    unsafe {
        use windows::Win32::System::Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
            TH32CS_SNAPPROCESS,
        };
        let Ok(snapshot) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else {
            return vec![own];
        };
        let mut entry = PROCESSENTRY32W {
            dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        let mut found = Process32FirstW(snapshot, &mut entry).is_ok();
        while found {
            let end = entry.szExeFile.iter().position(|&unit| unit == 0);
            let name = String::from_utf16_lossy(&entry.szExeFile[..end.unwrap_or(0)]);
            if name.eq_ignore_ascii_case("msedgewebview2.exe") {
                entries.push((entry.th32ProcessID, entry.th32ParentProcessID));
            }
            found = Process32NextW(snapshot, &mut entry).is_ok();
        }
        let _ = CloseHandle(snapshot);
    }
    descendants(own, &entries)
}

fn descendants(root: u32, entries: &[(u32, u32)]) -> Vec<u32> {
    let mut found = vec![root];
    let mut next = 0;
    while next < found.len() {
        let parent = found[next];
        for &(pid, parent_pid) in entries {
            if parent_pid == parent && !found.contains(&pid) {
                found.push(pid);
            }
        }
        next += 1;
    }
    found
}

/// Returns whether Windows accepted the GPU scheduling class of this process.
fn set_gpu_class(class: i32) -> bool {
    use windows::core::{s, w};
    use windows::Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress};
    type SetClass = unsafe extern "system" fn(HANDLE, i32) -> i32;
    unsafe {
        let Ok(module) = GetModuleHandleW(w!("gdi32.dll")) else {
            return false;
        };
        let Some(address) = GetProcAddress(module, s!("D3DKMTSetProcessSchedulingPriorityClass"))
        else {
            return false;
        };
        let set_class: SetClass = std::mem::transmute(address);
        set_class(GetCurrentProcess(), class) >= 0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn capture_priority_covers_only_the_own_process_tree() {
        let entries = [(20, 10), (30, 20), (40, 99), (10, 30)];
        assert_eq!(descendants(10, &entries), vec![10, 20, 30]);
    }

    #[test]
    fn capture_priority_is_raised_while_sessions_run_and_restored_after() {
        let class = || unsafe { GetPriorityClass(GetCurrentProcess()) };
        let before = class();
        let wait_for = |expected: u32| {
            for _ in 0..200 {
                if class() == expected {
                    return true;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            false
        };
        if before != NORMAL_PRIORITY_CLASS.0 {
            return;
        }
        let first = CapturePriority::begin();
        let second = CapturePriority::begin();
        assert!(wait_for(ABOVE_NORMAL_PRIORITY_CLASS.0));
        drop(first);
        std::thread::sleep(Duration::from_millis(60));
        assert_eq!(class(), ABOVE_NORMAL_PRIORITY_CLASS.0);
        drop(second);
        assert!(wait_for(before));
    }
}
