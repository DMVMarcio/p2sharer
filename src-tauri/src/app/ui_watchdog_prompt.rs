//! Native recovery prompt, drawn by Windows because the interface itself is stuck.

use std::sync::atomic::{AtomicBool, Ordering};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Choice {
    Restart,
    Close,
    Wait,
}

#[cfg(windows)]
const RESTART_ID: i32 = 101;
#[cfg(windows)]
const CLOSE_ID: i32 = 102;
#[cfg(windows)]
const WAIT_ID: i32 = 103;

/// Blocks until the user chooses. Answers `Wait` by itself once `stalled` turns false.
#[cfg(windows)]
pub fn ask(language: &str, stalled: &AtomicBool) -> Choice {
    use windows::core::{HSTRING, PCWSTR};
    use windows::Win32::UI::Controls::{
        TaskDialogIndirect, TASKDIALOGCONFIG, TASKDIALOGCONFIG_0, TASKDIALOG_BUTTON,
        TDF_CALLBACK_TIMER, TD_WARNING_ICON,
    };
    let copy = crate::localization::ui_stall_copy(language);
    let text = [
        "P2Sharer",
        copy.title,
        copy.body,
        copy.restart,
        copy.close,
        copy.wait,
    ]
    .map(HSTRING::from);
    let [title, instruction, body, restart, close, wait] =
        text.each_ref().map(|value| PCWSTR(value.as_ptr()));
    let buttons = [(RESTART_ID, restart), (CLOSE_ID, close), (WAIT_ID, wait)].map(|(id, label)| {
        TASKDIALOG_BUTTON {
            nButtonID: id,
            pszButtonText: label,
        }
    });
    let config = TASKDIALOGCONFIG {
        cbSize: std::mem::size_of::<TASKDIALOGCONFIG>() as u32,
        dwFlags: TDF_CALLBACK_TIMER,
        pszWindowTitle: title,
        Anonymous1: TASKDIALOGCONFIG_0 {
            pszMainIcon: TD_WARNING_ICON,
        },
        pszMainInstruction: instruction,
        pszContent: body,
        cButtons: buttons.len() as u32,
        pButtons: buttons.as_ptr(),
        nDefaultButton: WAIT_ID,
        pfCallback: Some(close_when_recovered),
        lpCallbackData: stalled as *const AtomicBool as isize,
        ..Default::default()
    };
    let mut pressed = WAIT_ID;
    if let Err(error) = unsafe { TaskDialogIndirect(&config, Some(&mut pressed), None, None) } {
        crate::logger::log_msg(
            "WARN",
            "ui.watchdog",
            &format!("Could not show the recovery prompt: {error}"),
        );
    }
    match pressed {
        RESTART_ID => Choice::Restart,
        CLOSE_ID => Choice::Close,
        _ => Choice::Wait,
    }
}

#[cfg(windows)]
unsafe extern "system" fn close_when_recovered(
    dialog: windows::Win32::Foundation::HWND,
    message: windows::Win32::UI::Controls::TASKDIALOG_NOTIFICATIONS,
    _wparam: windows::Win32::Foundation::WPARAM,
    _lparam: windows::Win32::Foundation::LPARAM,
    stalled: isize,
) -> windows::core::HRESULT {
    use windows::Win32::Foundation::{LPARAM, S_OK, WPARAM};
    use windows::Win32::UI::Controls::{TDM_CLICK_BUTTON, TDN_CREATED, TDN_TIMER};
    use windows::Win32::UI::WindowsAndMessaging::{PostMessageW, SetForegroundWindow};
    if message == TDN_CREATED {
        let _ = SetForegroundWindow(dialog);
    } else if message == TDN_TIMER && !(*(stalled as *const AtomicBool)).load(Ordering::SeqCst) {
        let _ = PostMessageW(
            dialog,
            TDM_CLICK_BUTTON.0 as u32,
            WPARAM(WAIT_ID as usize),
            LPARAM(0),
        );
    }
    S_OK
}

#[cfg(not(windows))]
pub fn ask(_language: &str, _stalled: &AtomicBool) -> Choice {
    let _ = Ordering::SeqCst;
    Choice::Wait
}
