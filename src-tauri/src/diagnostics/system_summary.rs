//! Writes what the computer is to the session log, so a log can be read without asking for it.

use crate::logger::log_msg;
use crate::performance_diagnostic::probe_gpu_adapters;
use sysinfo::{CpuRefreshKind, MemoryRefreshKind, RefreshKind, System};

const TARGET: &str = "system";

pub fn windows_version() -> String {
    format!(
        "{} {}",
        System::name().unwrap_or_else(|| "Windows".into()),
        System::os_version().unwrap_or_else(|| "unknown".into())
    )
}

fn distribution() -> &'static str {
    if crate::app_distribution::is_store_package() {
        "store"
    } else if crate::portable_update::is_portable().unwrap_or(false) {
        "portable"
    } else {
        "installer"
    }
}

/// Runs on its own thread: asking the graphics driver can take a while and startup must not wait for it.
pub fn log_in_background() {
    std::thread::spawn(|| {
        let system = System::new_with_specifics(
            RefreshKind::new()
                .with_cpu(CpuRefreshKind::new().with_frequency())
                .with_memory(MemoryRefreshKind::new().with_ram()),
        );
        log_msg(
            "INFO",
            TARGET,
            &format!(
                "os={:?} webview2={} distribution={} cpu={:?} logical_cores={} ram_mb={} ram_available_mb={}",
                windows_version(),
                tauri::webview_version().unwrap_or_else(|_| "unknown".into()),
                distribution(),
                system.cpus().first().map_or("unknown", |cpu| cpu.brand().trim()),
                system.cpus().len(),
                system.total_memory() / (1024 * 1024),
                system.available_memory() / (1024 * 1024),
            ),
        );
        for adapter in probe_gpu_adapters() {
            log_msg(
                "INFO",
                TARGET,
                &format!(
                    "gpu={:?} vram_mb={} software={}",
                    adapter.description, adapter.dedicated_vram_mb, adapter.is_software
                ),
            );
        }
    });
}
