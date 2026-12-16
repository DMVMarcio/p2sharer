//! Native file pickers isolated from the shared blocking pool.

/// Runs a file picker on a thread of its own and waits for it.
///
/// Windows pickers need a single-threaded COM apartment, while pool threads may already belong
/// to the multithreaded one, left by audio or WinRT work. `rfd` then gives up and reports the
/// failure as if the user had cancelled, so the click seems to do nothing.
pub fn run<T: Send>(picker: impl FnOnce() -> Option<T> + Send) -> Option<T> {
    std::thread::scope(|scope| {
        std::thread::Builder::new()
            .name("p2sharer-file-dialog".into())
            .spawn_scoped(scope, picker)
            .ok()?
            .join()
            .unwrap_or_else(|_| {
                crate::logger::log_msg("ERROR", "files.dialog", "Native file picker panicked");
                None
            })
    })
}

#[cfg(all(test, windows))]
mod tests {
    use windows::Win32::System::Com::{
        CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED, COINIT_MULTITHREADED,
    };

    fn picker_can_start() -> Option<()> {
        let result = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
        result.is_ok().then(|| unsafe { CoUninitialize() })
    }

    #[test]
    fn pickers_start_even_from_a_multithreaded_com_thread() {
        std::thread::spawn(|| {
            unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }
                .ok()
                .unwrap();
            assert!(picker_can_start().is_none());
            assert!(super::run(picker_can_start).is_some());
            unsafe { CoUninitialize() };
        })
        .join()
        .unwrap();
    }

    #[test]
    fn listing_audio_sessions_leaves_the_thread_without_a_com_apartment() {
        std::thread::spawn(|| {
            crate::process_manager::get_audio_session_pids();
            assert!(picker_can_start().is_some());
        })
        .join()
        .unwrap();
    }
}
