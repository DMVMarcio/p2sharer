//! Capture pipeline telemetry counters, diagnostic snapshots, and Windows timer guard.
use serde::Serialize;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering};

#[derive(Default)]
pub struct CaptureMetrics {
    pub(crate) capture_backend: AtomicU8,
    pub(crate) encoder_kind: AtomicU8,
    pub(crate) cursor_requested: AtomicBool,
    pub(crate) cursor_embedded: AtomicBool,
    pub(crate) jpeg_errors: AtomicU64,
    #[cfg(feature = "media-diagnostics")]
    pub(crate) last_callback_us: AtomicU64,
    #[cfg(feature = "media-diagnostics")]
    pub(crate) last_delivery_us: AtomicU64,
    #[cfg(feature = "media-diagnostics")]
    pub(crate) max_callback_gap_us: AtomicU64,
    #[cfg(feature = "media-diagnostics")]
    pub(crate) max_delivery_gap_us: AtomicU64,
    pub(crate) nvenc_images: AtomicU64,
    pub(crate) nvenc_us: AtomicU64,
    pub(crate) nvenc_fallbacks: AtomicU64,
    pub(crate) callbacks: AtomicU64,
    pub(crate) gated: AtomicU64,
    pub(crate) images: AtomicU64,
    pub(crate) readback_us: AtomicU64,
    pub(crate) jpeg_us: AtomicU64,
    pub(crate) processing_us: AtomicU64,
    pub(crate) staging_allocations: AtomicU64,
    pub(crate) readback_errors: AtomicU64,
    pub(crate) resize_us: AtomicU64,
    pub(crate) gpu_scaled_images: AtomicU64,
    pub(crate) paced_images: AtomicU64,
    pub(crate) repeat_ticks: AtomicU64,
    pub(crate) refresh_images: AtomicU64,
    pub(crate) queue_drops: AtomicU64,
    pub(crate) missed_deadlines: AtomicU64,
    pub(crate) queue_age_us: AtomicU64,
    pub(crate) max_queue_age_us: AtomicU64,
}

pub(crate) fn log_selected_encoder(
    metrics: &CaptureMetrics,
    session: &str,
    encoder: u8,
    width: u32,
    height: u32,
    fps: u32,
    elapsed_ms: u128,
) {
    if metrics.encoder_kind.swap(encoder, Ordering::Relaxed) != encoder {
        crate::logger::log_msg(
            "INFO",
            "capture.encoder",
            &format!(
                "session={session} encoder={} output={width}x{height} fps={fps} elapsed_ms={elapsed_ms} first_successful_frame=true",
                match encoder {
                    1 => "NVENC/H264",
                    3 => "MediaFoundation/H264",
                    _ => "libjpeg-turbo/JPEG",
                }
            ),
        );
    }
}

#[derive(Serialize)]
pub struct CaptureMetricsSnapshot {
    pub(crate) capture_backend: u8,
    pub(crate) nvenc_images: u64,
    pub(crate) nvenc_us: u64,
    pub(crate) nvenc_fallbacks: u64,
    pub(crate) callbacks: u64,
    pub(crate) gated: u64,
    pub(crate) images: u64,
    pub(crate) readback_us: u64,
    pub(crate) jpeg_us: u64,
    pub(crate) processing_us: u64,
    pub(crate) staging_allocations: u64,
    pub(crate) readback_errors: u64,
    pub(crate) resize_us: u64,
    pub(crate) gpu_scaled_images: u64,
    pub(crate) load: crate::video_load::LoadSnapshot,
    pub(crate) paced_images: u64,
    pub(crate) repeat_ticks: u64,
    pub(crate) refresh_images: u64,
    pub(crate) queue_drops: u64,
    pub(crate) missed_deadlines: u64,
    pub(crate) queue_age_us: u64,
    pub(crate) max_queue_age_us: u64,
}

#[derive(Clone, Debug, Serialize)]
pub(crate) struct ActiveCaptureDiagnosticSnapshot {
    pub session_index: usize,
    pub backend: &'static str,
    pub encoder: &'static str,
    pub callbacks: u64,
    pub gated: u64,
    pub images: u64,
    pub nvenc_images: u64,
    pub nvenc_us: u64,
    pub nvenc_fallbacks: u64,
    pub readback_us: u64,
    pub jpeg_us: u64,
    pub resize_us: u64,
    pub processing_us: u64,
    pub gpu_scaled_images: u64,
    pub staging_allocations: u64,
    pub readback_errors: u64,
    pub jpeg_errors: u64,
    pub paced_images: u64,
    pub repeat_ticks: u64,
    pub refresh_images: u64,
    pub queue_drops: u64,
    pub missed_deadlines: u64,
    pub max_queue_age_us: u64,
}

#[cfg(windows)]
pub struct MultimediaTimerGuard;

#[cfg(windows)]
impl MultimediaTimerGuard {
    pub fn new() -> Self {
        unsafe {
            let _ = windows::Win32::Media::timeBeginPeriod(1);
        }
        MultimediaTimerGuard
    }
}

#[cfg(windows)]
impl Default for MultimediaTimerGuard {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(windows)]
impl Drop for MultimediaTimerGuard {
    fn drop(&mut self) {
        unsafe {
            let _ = windows::Win32::Media::timeEndPeriod(1);
        }
    }
}

#[cfg(not(windows))]
pub struct MultimediaTimerGuard;

#[cfg(not(windows))]
impl MultimediaTimerGuard {
    pub fn new() -> Self {
        MultimediaTimerGuard
    }
}

#[cfg(not(windows))]
impl Default for MultimediaTimerGuard {
    fn default() -> Self {
        Self::new()
    }
}
