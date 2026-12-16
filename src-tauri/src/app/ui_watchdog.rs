//! Notices when the interface stops responding and gives the user a way out.
//!
//! The page owns every visible control, including the close button, so a stuck page leaves the
//! whole app stuck even though the native side is idle. The page sends a heartbeat each second;
//! when those stop, this module logs what the page was running and offers to restart.

use crate::logger::log_msg;
use crate::ui_watchdog_prompt::{self as prompt, Choice};
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::Manager;

const TARGET: &str = "ui.watchdog";
const TICK: Duration = Duration::from_secs(1);
/// Heartbeats are judged over this window, so a page that still runs now and then counts as stuck.
const WINDOW_MS: u64 = 10_000;
const STALLED_MAX_BEATS: usize = 3;
const RECOVERED_MIN_BEATS: usize = 7;
const PROMPT_AFTER_MS: u64 = 8_000;
const PROMPT_AGAIN_MS: u64 = 60_000;
/// A longer pause between ticks means the computer slept, not that the page froze.
const SLEEP_GAP_MS: u64 = 5_000;
/// The page must confirm a close request within this time, or the native side closes the app.
const CLOSE_CONFIRM: Duration = Duration::from_secs(5);
const SHUTDOWN_LIMIT: Duration = Duration::from_secs(3);

#[derive(Debug, PartialEq, Eq)]
enum Change {
    Stalled,
    AskUser,
    Recovered { stalled_ms: u64 },
}

/// Decides from heartbeat times alone, so it can be tested without a window or a clock.
#[derive(Default)]
struct Monitor {
    beats: VecDeque<u64>,
    watching_since: Option<u64>,
    last_tick: Option<u64>,
    stalled_at: Option<u64>,
    ask_at: u64,
}

impl Monitor {
    fn beat(&mut self, now: u64) {
        self.watching_since.get_or_insert(now);
        self.beats.push_back(now);
    }

    /// Starts over with the next heartbeat.
    fn pause(&mut self) {
        *self = Self::default();
    }

    fn tick(&mut self, now: u64) -> Option<Change> {
        if self
            .last_tick
            .is_some_and(|last| now.saturating_sub(last) > SLEEP_GAP_MS)
        {
            self.pause();
        }
        self.last_tick = Some(now);
        while self
            .beats
            .front()
            .is_some_and(|at| now.saturating_sub(*at) >= WINDOW_MS)
        {
            self.beats.pop_front();
        }
        if now.saturating_sub(self.watching_since?) < WINDOW_MS {
            return None;
        }
        match self.stalled_at {
            None if self.beats.len() <= STALLED_MAX_BEATS => {
                self.stalled_at = Some(now);
                self.ask_at = now + PROMPT_AFTER_MS;
                Some(Change::Stalled)
            }
            Some(since) if self.beats.len() >= RECOVERED_MIN_BEATS => {
                self.stalled_at = None;
                Some(Change::Recovered {
                    stalled_ms: now - since,
                })
            }
            Some(_) if now >= self.ask_at => {
                self.ask_at = now + PROMPT_AGAIN_MS;
                Some(Change::AskUser)
            }
            _ => None,
        }
    }
}

static MONITOR: Mutex<Option<Monitor>> = Mutex::new(None);
static LANGUAGE: Mutex<Option<String>> = Mutex::new(None);
static STALLED: AtomicBool = AtomicBool::new(false);
static ASKING: AtomicBool = AtomicBool::new(false);
static CLOSE_REQUESTED: AtomicU64 = AtomicU64::new(0);
static CLOSE_CONFIRMED: AtomicU64 = AtomicU64::new(0);

fn now_ms() -> u64 {
    static START: OnceLock<Instant> = OnceLock::new();
    START.get_or_init(Instant::now).elapsed().as_millis() as u64
}

fn with_monitor<T>(run: impl FnOnce(&mut Monitor) -> T) -> T {
    let mut monitor = MONITOR
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    run(monitor.get_or_insert_with(Monitor::default))
}

/// `rendering` is false when timers still run but no frame was drawn lately. Windows also stops
/// drawing for a locked or covered window, so that only counts while the user is using the app.
#[tauri::command]
pub fn ui_heartbeat(window: tauri::WebviewWindow, rendering: bool, language: String) {
    if window.label() != "main" || (!rendering && user_is_active(&window)) {
        return;
    }
    if let Ok(mut current) = LANGUAGE.lock() {
        *current = Some(language);
    }
    with_monitor(|monitor| monitor.beat(now_ms()));
}

#[tauri::command]
pub fn confirm_close_request(window: tauri::WebviewWindow) {
    if window.label() == "main" {
        CLOSE_CONFIRMED.store(CLOSE_REQUESTED.load(Ordering::SeqCst), Ordering::SeqCst);
    }
}

/// Closes the app natively if the page never answers a close request.
pub fn expect_close_confirmation() {
    let request = CLOSE_REQUESTED.fetch_add(1, Ordering::SeqCst) + 1;
    std::thread::spawn(move || {
        std::thread::sleep(CLOSE_CONFIRM);
        if CLOSE_CONFIRMED.load(Ordering::SeqCst) < request {
            log_msg(
                "WARN",
                TARGET,
                "The interface did not answer a close request; closing natively",
            );
            finish(None);
        }
    });
}

/// Call from the main thread during setup.
pub fn start(app: &tauri::AppHandle) {
    let app = app.clone();
    // Tauri answers window questions on the main thread, which may be the one that is stuck, so
    // the loop below only asks Windows.
    let main = app
        .get_webview_window("main")
        .and_then(|window| window_handle(&window));
    std::thread::spawn(move || loop {
        std::thread::sleep(TICK);
        let Some(window) = app.get_webview_window("main") else {
            continue;
        };
        if main.is_some_and(is_minimized) {
            with_monitor(Monitor::pause);
            STALLED.store(false, Ordering::SeqCst);
            continue;
        }
        match with_monitor(|monitor| monitor.tick(now_ms())) {
            Some(Change::Stalled) => {
                STALLED.store(true, Ordering::SeqCst);
                log_msg(
                    "WARN",
                    TARGET,
                    "The interface stopped responding; recording what it is running",
                );
                tauri::async_runtime::spawn(crate::ui_watchdog_profile::record(window));
            }
            Some(Change::Recovered { stalled_ms }) => {
                STALLED.store(false, Ordering::SeqCst);
                log_msg(
                    "INFO",
                    TARGET,
                    &format!("The interface responds again after {stalled_ms} ms"),
                );
            }
            Some(Change::AskUser) => ask_user(&app),
            None => {}
        }
    });
}

fn ask_user(app: &tauri::AppHandle) {
    // A breakpoint also stops the page, so development builds only log.
    if cfg!(debug_assertions) || ASKING.swap(true, Ordering::SeqCst) {
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        let language = LANGUAGE
            .lock()
            .ok()
            .and_then(|value| value.clone())
            .unwrap_or_default();
        let choice = prompt::ask(crate::localization::app_language(&language), &STALLED);
        log_msg("INFO", TARGET, &format!("Recovery prompt: {choice:?}"));
        match choice {
            Choice::Restart => finish(Some(&app)),
            Choice::Close => finish(None),
            Choice::Wait => ASKING.store(false, Ordering::SeqCst),
        }
    });
}

/// Stops capture and input, then exits; with an app handle, opens P2Sharer again first.
fn finish(restart: Option<&tauri::AppHandle>) -> ! {
    let (done, finished) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        crate::shutdown_native_subsystems();
        let _ = done.send(());
    });
    let _ = finished.recv_timeout(SHUTDOWN_LIMIT);
    crate::logger::flush_log();
    if let Some(app) = restart {
        // Otherwise the new process belongs to this one's job and dies together with it.
        if let Err(error) = crate::process_manager::set_update_installer_breakaway(true) {
            log_msg("WARN", TARGET, &error);
        }
        // `AppHandle::restart` waits for the event loop, whose exit handler ends the process
        // before Tauri starts the new one.
        tauri::process::restart(&app.env());
    }
    std::process::exit(0)
}

#[cfg(windows)]
fn window_handle(window: &tauri::WebviewWindow) -> Option<isize> {
    window.hwnd().ok().map(|hwnd| hwnd.0 as isize)
}

#[cfg(not(windows))]
fn window_handle(_window: &tauri::WebviewWindow) -> Option<isize> {
    None
}

#[cfg(windows)]
fn is_minimized(window: isize) -> bool {
    use windows::Win32::{Foundation::HWND, UI::WindowsAndMessaging::IsIconic};
    unsafe { IsIconic(HWND(window as *mut std::ffi::c_void)).as_bool() }
}

#[cfg(not(windows))]
fn is_minimized(_window: isize) -> bool {
    false
}

#[cfg(windows)]
fn user_is_active(window: &tauri::WebviewWindow) -> bool {
    use windows::Win32::System::SystemInformation::GetTickCount;
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};
    use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
    let mut input = LASTINPUTINFO {
        cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32,
        dwTime: 0,
    };
    unsafe {
        window_handle(window) == Some(GetForegroundWindow().0 as isize)
            && GetLastInputInfo(&mut input).as_bool()
            && GetTickCount().wrapping_sub(input.dwTime) < WINDOW_MS as u32
    }
}

#[cfg(not(windows))]
fn user_is_active(_window: &tauri::WebviewWindow) -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Ticks every second and beats when `beats(second)` says so.
    fn run(
        monitor: &mut Monitor,
        seconds: std::ops::Range<u64>,
        beats: impl Fn(u64) -> bool,
    ) -> Vec<(u64, Change)> {
        let mut changes = Vec::new();
        for second in seconds {
            if beats(second) {
                monitor.beat(second * 1000);
            }
            if let Some(change) = monitor.tick(second * 1000) {
                changes.push((second, change));
            }
        }
        changes
    }

    #[test]
    fn healthy_interface_never_reports_a_stall() {
        assert!(run(&mut Monitor::default(), 0..600, |_| true).is_empty());
    }

    #[test]
    fn frozen_interface_is_logged_then_asks_then_recovers() {
        let mut monitor = Monitor::default();
        let changes = run(&mut monitor, 0..100, |second| second < 30 || second >= 60);
        assert_eq!(changes[0], (36, Change::Stalled));
        assert_eq!(changes[1], (44, Change::AskUser));
        assert!(matches!(changes[2], (66, Change::Recovered { .. })));
        assert_eq!(changes.len(), 3);
    }

    #[test]
    fn starving_interface_that_still_runs_now_and_then_is_a_stall() {
        let changes = run(&mut Monitor::default(), 0..60, |second| {
            second < 20 || second % 4 == 0
        });
        assert_eq!(changes[0].1, Change::Stalled);
        assert_eq!(changes[1].1, Change::AskUser);
    }

    #[test]
    fn startup_sleep_and_minimizing_are_not_stalls() {
        let mut monitor = Monitor::default();
        assert!(run(&mut monitor, 0..60, |_| false).is_empty());
        assert!(run(&mut monitor, 60..90, |_| true).is_empty());
        assert!(run(&mut monitor, 4000..4030, |_| true).is_empty());
        monitor.pause();
        assert!(run(&mut monitor, 4030..4060, |_| false).is_empty());
    }
}
