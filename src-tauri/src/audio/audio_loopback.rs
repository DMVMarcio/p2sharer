use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use byteorder::{ByteOrder, LittleEndian};
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter};

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct AudioConfig {
    #[serde(default = "default_mode")]
    pub mode: String, // "full", "exclude", "include"
    #[serde(default)]
    pub target_pids: Vec<u32>,
    #[serde(default)]
    pub target_names: Vec<String>,
    #[serde(default)]
    pub target_sub_keys: Vec<String>,
    #[serde(default = "default_sample_rate")]
    pub sample_rate: u32,
}

fn default_mode() -> String {
    "exclude".to_string()
}

fn default_sample_rate() -> u32 {
    48000
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct AudioStreamPayload {
    pub pcm_base64: String,
    pub sample_rate: u32,
    pub channels: u16,
    pub rms_level: f32,
    #[serde(default)]
    pub timestamp_us: u64,
}

#[derive(Debug, Clone)]
pub struct AudioResampler {
    in_rate: u32,
    out_rate: u32,
    channels: usize,
    phase: f64,
    last_frame: Option<[f32; 2]>,
}

impl AudioResampler {
    pub fn new(in_rate: u32, out_rate: u32) -> Self {
        Self {
            in_rate,
            out_rate,
            channels: 2,
            phase: 0.0,
            last_frame: None,
        }
    }

    pub fn in_rate(&self) -> u32 {
        self.in_rate
    }

    pub fn out_rate(&self) -> u32 {
        self.out_rate
    }

    pub fn phase(&self) -> f64 {
        self.phase
    }

    pub fn last_frame(&self) -> Option<[f32; 2]> {
        self.last_frame
    }

    pub fn resample(&mut self, input: &[f32], output: &mut Vec<f32>) {
        if self.in_rate == self.out_rate {
            output.extend_from_slice(input);
            return;
        }

        let in_frames = input.len() / self.channels;
        if in_frames == 0 {
            return;
        }

        let ratio = self.in_rate as f64 / self.out_rate as f64;

        while self.phase + 1e-9 < in_frames as f64 {
            let in_idx = self.phase.floor() as usize;
            let frac = (self.phase - in_idx as f64) as f32;

            let (s1_l, s1_r) = (input[in_idx * 2], input[in_idx * 2 + 1]);

            // Causal interpolation uses the preceding frame, including across
            // packet boundaries. This avoids guessing the next frame at each
            // chunk edge and makes output independent of WASAPI packet size.
            let (s0_l, s0_r) = if in_idx > 0 {
                (input[(in_idx - 1) * 2], input[(in_idx - 1) * 2 + 1])
            } else {
                let previous = self.last_frame.unwrap_or([s1_l, s1_r]);
                (previous[0], previous[1])
            };

            let out_l = s0_l + frac * (s1_l - s0_l);
            let out_r = s0_r + frac * (s1_r - s0_r);

            output.push(out_l);
            output.push(out_r);

            self.phase += ratio;
        }

        self.phase -= in_frames as f64;
        self.last_frame = Some([input[(in_frames - 1) * 2], input[(in_frames - 1) * 2 + 1]]);
    }

    pub fn reset(&mut self) {
        self.phase = 0.0;
        self.last_frame = None;
    }
}

/// Drain every captured frame in device-clock order. Packet arrival time must
/// never add or remove PCM frames; the browser handles playout buffering.
pub fn drain_single_source_samples(
    fifo: &mut VecDeque<f32>,
    sample_rate: u32,
    resampler: &mut AudioResampler,
    scratch: &mut Vec<f32>,
    output: &mut Vec<f32>,
) {
    if fifo.is_empty() {
        return;
    }
    scratch.extend(fifo.drain(..));
    if sample_rate == 48000 {
        output.extend_from_slice(scratch);
    } else {
        resampler.resample(scratch, output);
    }
    scratch.clear();
}

pub fn mix_one_chunk(fifos: &mut [&mut VecDeque<f32>], frames: usize, output: &mut Vec<f32>) {
    for _ in 0..frames {
        let mut left = 0.0f32;
        let mut right = 0.0f32;
        let mut active_sources = 0usize;
        for fifo in fifos.iter_mut() {
            if fifo.len() >= 2 {
                let l = fifo.pop_front().unwrap_or(0.0);
                let r = fifo.pop_front().unwrap_or(0.0);
                left += l;
                right += r;
                if l.abs() > 0.0001 || r.abs() > 0.0001 {
                    active_sources += 1;
                }
            }
        }
        if active_sources > 1 {
            let headroom = 1.0 / (active_sources as f32).sqrt();
            left *= headroom;
            right *= headroom;
        }
        output.push(soft_clip_sample(left));
        output.push(soft_clip_sample(right));
    }
}

pub fn resample_interleaved_float(
    input: &[f32],
    channels: u16,
    in_sample_rate: u32,
    out_sample_rate: u32,
) -> Vec<f32> {
    if in_sample_rate == out_sample_rate || input.is_empty() {
        return input.to_vec();
    }

    let ch = channels as usize;
    if ch == 0 {
        return Vec::new();
    }
    let in_frames = input.len() / ch;
    if in_frames == 0 {
        return Vec::new();
    }
    let out_frames = ((in_frames as u64 * out_sample_rate as u64 + in_sample_rate as u64 / 2)
        / in_sample_rate as u64) as usize;
    if out_frames == 0 {
        return Vec::new();
    }

    let mut output = Vec::with_capacity(out_frames * ch);
    let ratio = if out_frames <= 1 {
        0.0
    } else {
        (in_frames - 1) as f64 / (out_frames - 1) as f64
    };

    for out_frame in 0..out_frames {
        let in_pos = out_frame as f64 * ratio;
        let in_frame0 = in_pos.floor() as usize;
        let in_frame1 = (in_frame0 + 1).min(in_frames.saturating_sub(1));
        let frac = (in_pos - in_frame0 as f64) as f32;

        for c in 0..ch {
            let s0 = input[in_frame0 * ch + c];
            let s1 = input[in_frame1 * ch + c];
            output.push(s0 + frac * (s1 - s0));
        }
    }

    output
}

/// Transparent broadcast soft-knee limiter.
/// Linearly transparent for normal signals (|x| <= 0.8 / -1.9 dBFS).
/// Smoothly saturates above 0.8 to prevent harsh digital clipping.
#[inline(always)]
pub fn soft_clip_sample(x: f32) -> f32 {
    let abs = x.abs();
    if abs <= 0.8 {
        x
    } else if abs <= 1.25 {
        let sign = x.signum();
        let norm = (abs - 0.8) / 0.45;
        let compressed = 0.8 + 0.2 * (norm - (norm * norm * norm) / 3.0);
        sign * compressed
    } else {
        let sign = x.signum();
        const JOIN_VALUE: f32 = 0.8 + 0.2 * (1.0 - 1.0 / 3.0);
        sign * (JOIN_VALUE + (1.0 - JOIN_VALUE) * (1.0 - (-1.8 * (abs - 1.25)).exp()))
    }
}

pub fn convert_and_downmix_to_stereo(
    data_ptr: *const u8,
    num_frames: usize,
    in_channels: u16,
    bits_per_sample: u16,
    is_silent: bool,
    out_stereo: &mut Vec<f32>,
) {
    if num_frames == 0 {
        return;
    }
    if is_silent || data_ptr.is_null() {
        out_stereo.extend(std::iter::repeat_n(0.0f32, num_frames * 2));
        return;
    }

    const INV_SQRT2: f32 = std::f32::consts::FRAC_1_SQRT_2;

    match (in_channels, bits_per_sample) {
        (2, 32) => {
            // Stereo 32-bit float: Fast copy
            let slice =
                unsafe { std::slice::from_raw_parts(data_ptr as *const f32, num_frames * 2) };
            out_stereo.extend_from_slice(slice);
        }
        (1, 32) => {
            // Mono 32-bit float: Duplicate to Left and Right
            let slice = unsafe { std::slice::from_raw_parts(data_ptr as *const f32, num_frames) };
            out_stereo.reserve(num_frames * 2);
            for &s in slice {
                let clamped = s.clamp(-1.0, 1.0);
                out_stereo.push(clamped);
                out_stereo.push(clamped);
            }
        }
        (2, 16) => {
            // Stereo 16-bit integer PCM: Normalize to [-1.0, 1.0]
            let slice =
                unsafe { std::slice::from_raw_parts(data_ptr as *const i16, num_frames * 2) };
            out_stereo.reserve(num_frames * 2);
            for &s in slice {
                out_stereo.push((s as f32 / 32768.0).clamp(-1.0, 1.0));
            }
        }
        (1, 16) => {
            // Mono 16-bit integer PCM: Normalize and duplicate
            let slice = unsafe { std::slice::from_raw_parts(data_ptr as *const i16, num_frames) };
            out_stereo.reserve(num_frames * 2);
            for &s in slice {
                let f = (s as f32 / 32768.0).clamp(-1.0, 1.0);
                out_stereo.push(f);
                out_stereo.push(f);
            }
        }
        (6, 32) => {
            // 5.1 Surround (FL, FR, FC, LFE, BL, BR) -> ITU-R BS.775
            // L = FL + 0.7071*FC + 0.7071*BL
            // R = FR + 0.7071*FC + 0.7071*BR
            let slice =
                unsafe { std::slice::from_raw_parts(data_ptr as *const f32, num_frames * 6) };
            out_stereo.reserve(num_frames * 2);
            for frame in slice.chunks_exact(6) {
                let fl = frame[0];
                let fr = frame[1];
                let fc = frame[2];
                let bl = frame[4];
                let br = frame[5];
                out_stereo.push((fl + fc * INV_SQRT2 + bl * INV_SQRT2).clamp(-1.0, 1.0));
                out_stereo.push((fr + fc * INV_SQRT2 + br * INV_SQRT2).clamp(-1.0, 1.0));
            }
        }
        (6, 16) => {
            let slice =
                unsafe { std::slice::from_raw_parts(data_ptr as *const i16, num_frames * 6) };
            out_stereo.reserve(num_frames * 2);
            for frame in slice.chunks_exact(6) {
                let fl = frame[0] as f32 / 32768.0;
                let fr = frame[1] as f32 / 32768.0;
                let fc = frame[2] as f32 / 32768.0;
                let bl = frame[4] as f32 / 32768.0;
                let br = frame[5] as f32 / 32768.0;
                out_stereo.push((fl + fc * INV_SQRT2 + bl * INV_SQRT2).clamp(-1.0, 1.0));
                out_stereo.push((fr + fc * INV_SQRT2 + br * INV_SQRT2).clamp(-1.0, 1.0));
            }
        }
        (8, 32) => {
            // 7.1 Surround (FL, FR, FC, LFE, BL, BR, SL, SR)
            let slice =
                unsafe { std::slice::from_raw_parts(data_ptr as *const f32, num_frames * 8) };
            out_stereo.reserve(num_frames * 2);
            for frame in slice.chunks_exact(8) {
                let fl = frame[0];
                let fr = frame[1];
                let fc = frame[2];
                let bl = frame[4];
                let br = frame[5];
                let sl = frame[6];
                let sr = frame[7];
                out_stereo.push((fl + fc * INV_SQRT2 + (bl + sl) * 0.5).clamp(-1.0, 1.0));
                out_stereo.push((fr + fc * INV_SQRT2 + (br + sr) * 0.5).clamp(-1.0, 1.0));
            }
        }
        (8, 16) => {
            let slice =
                unsafe { std::slice::from_raw_parts(data_ptr as *const i16, num_frames * 8) };
            out_stereo.reserve(num_frames * 2);
            for frame in slice.chunks_exact(8) {
                let fl = frame[0] as f32 / 32768.0;
                let fr = frame[1] as f32 / 32768.0;
                let fc = frame[2] as f32 / 32768.0;
                let bl = frame[4] as f32 / 32768.0;
                let br = frame[5] as f32 / 32768.0;
                let sl = frame[6] as f32 / 32768.0;
                let sr = frame[7] as f32 / 32768.0;
                out_stereo.push((fl + fc * INV_SQRT2 + (bl + sl) * 0.5).clamp(-1.0, 1.0));
                out_stereo.push((fr + fc * INV_SQRT2 + (br + sr) * 0.5).clamp(-1.0, 1.0));
            }
        }
        (ch, 32) => {
            // Generic multi-channel float
            let slice = unsafe {
                std::slice::from_raw_parts(data_ptr as *const f32, num_frames * ch as usize)
            };
            out_stereo.reserve(num_frames * 2);
            for frame in slice.chunks_exact(ch as usize) {
                let l = frame[0].clamp(-1.0, 1.0);
                let r = if ch > 1 { frame[1].clamp(-1.0, 1.0) } else { l };
                out_stereo.push(l);
                out_stereo.push(r);
            }
        }
        (ch, 16) => {
            // Generic multi-channel 16-bit
            let slice = unsafe {
                std::slice::from_raw_parts(data_ptr as *const i16, num_frames * ch as usize)
            };
            out_stereo.reserve(num_frames * 2);
            for frame in slice.chunks_exact(ch as usize) {
                let l = (frame[0] as f32 / 32768.0).clamp(-1.0, 1.0);
                let r = if ch > 1 {
                    (frame[1] as f32 / 32768.0).clamp(-1.0, 1.0)
                } else {
                    l
                };
                out_stereo.push(l);
                out_stereo.push(r);
            }
        }
        _ => {
            out_stereo.extend(std::iter::repeat_n(0.0f32, num_frames * 2));
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PcmEncoding {
    Float32,
    Integer,
}

pub fn convert_and_downmix_encoded(
    data_ptr: *const u8,
    num_frames: usize,
    channels: u16,
    bits_per_sample: u16,
    encoding: PcmEncoding,
    is_silent: bool,
    out_stereo: &mut Vec<f32>,
) {
    if is_silent || data_ptr.is_null() || num_frames == 0 {
        convert_and_downmix_to_stereo(
            data_ptr,
            num_frames,
            channels,
            bits_per_sample,
            true,
            out_stereo,
        );
        return;
    }
    if bits_per_sample == 32 && encoding == PcmEncoding::Integer {
        let samples = unsafe {
            std::slice::from_raw_parts(data_ptr as *const i32, num_frames * channels as usize)
        };
        let floats: Vec<f32> = samples
            .iter()
            .map(|&sample| sample as f32 / 2_147_483_648.0)
            .collect();
        convert_and_downmix_to_stereo(
            floats.as_ptr() as *const u8,
            num_frames,
            channels,
            32,
            false,
            out_stereo,
        );
    } else if bits_per_sample == 24 && encoding == PcmEncoding::Integer {
        let bytes =
            unsafe { std::slice::from_raw_parts(data_ptr, num_frames * channels as usize * 3) };
        let floats: Vec<f32> = bytes
            .chunks_exact(3)
            .map(|sample| {
                let packed =
                    (sample[0] as i32) | ((sample[1] as i32) << 8) | ((sample[2] as i32) << 16);
                ((packed << 8) >> 8) as f32 / 8_388_608.0
            })
            .collect();
        convert_and_downmix_to_stereo(
            floats.as_ptr() as *const u8,
            num_frames,
            channels,
            32,
            false,
            out_stereo,
        );
    } else {
        convert_and_downmix_to_stereo(
            data_ptr,
            num_frames,
            channels,
            bits_per_sample,
            false,
            out_stereo,
        );
    }
}

static CURRENT_STOP_FLAG: Mutex<Option<Arc<AtomicBool>>> = Mutex::new(None);

/// Independent process-tree capture owned by a browser session, never replacing screen audio.
#[cfg(windows)]
pub fn start_browser_audio(app: AppHandle, pid: u32, event_name: String) -> Arc<AtomicBool> {
    let running = Arc::new(AtomicBool::new(true));
    let flag = running.clone();
    std::thread::spawn(move || {
        win_audio::run_capture_loop(
            app,
            AudioConfig {
                mode: "include".into(),
                target_pids: vec![pid],
                target_names: vec![],
                target_sub_keys: vec![],
                sample_rate: 48000,
            },
            flag,
            event_name,
        )
    });
    running
}

#[cfg(windows)]
pub(crate) mod win_audio {
    use super::*;
    use crate::audio_routing::{
        default_output_id, playing_session_pids, AudioRouter, AudioTargets, CaptureRoute,
        ProcessTable,
    };
    use std::ptr::null_mut;
    use windows::core::{Interface, HRESULT, PCWSTR};
    use windows::Win32::Foundation::{CloseHandle, HANDLE, WAIT_OBJECT_0, WAIT_TIMEOUT};
    use windows::Win32::Media::Audio::*;
    use windows::Win32::System::Com::*;
    use windows::Win32::System::Threading::{CreateEventW, WaitForMultipleObjects};

    pub(crate) const AUDCLNT_STREAMFLAGS_EVENTCALLBACK: u32 = 0x00040000;
    pub(crate) const AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM: u32 = 0x80000000;
    pub(crate) const AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY: u32 = 0x08000000;

    pub(crate) struct EventHandleGuard(pub(crate) HANDLE);

    impl Drop for EventHandleGuard {
        fn drop(&mut self) {
            if !self.0.is_invalid() {
                unsafe {
                    let _ = CloseHandle(self.0);
                }
            }
        }
    }

    const AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK: u32 = 1;
    const PROCESS_LOOPBACK_MODE_INCLUDE_PROCESS_TREE: u32 = 0;
    const PROCESS_LOOPBACK_MODE_EXCLUDE_PROCESS_TREE: u32 = 1;

    #[repr(C)]
    #[allow(non_snake_case)]
    struct AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS {
        TargetProcessId: u32,
        ProcessLoopbackMode: u32,
    }

    #[repr(C)]
    #[allow(non_snake_case)]
    struct AUDIOCLIENT_ACTIVATION_PARAMS {
        ActivationType: u32,
        ProcessLoopbackParams: AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS,
    }

    #[repr(C)]
    struct RawBlob {
        cb_size: u32,
        p_blob_data: *mut u8,
    }

    #[repr(C)]
    struct RawPropVariant {
        vt: u16,
        w_reserved1: u16,
        w_reserved2: u16,
        w_reserved3: u16,
        blob: RawBlob,
    }

    #[windows::core::implement(IActivateAudioInterfaceCompletionHandler)]
    struct AudioActivationHandler {
        sender: std::sync::Mutex<Option<std::sync::mpsc::Sender<Result<IAudioClient, String>>>>,
    }

    impl IActivateAudioInterfaceCompletionHandler_Impl for AudioActivationHandler_Impl {
        fn ActivateCompleted(
            &self,
            operation: Option<&IActivateAudioInterfaceAsyncOperation>,
        ) -> windows::core::Result<()> {
            let Some(op) = operation else {
                if let Ok(mut guard) = self.sender.lock() {
                    if let Some(tx) = guard.take() {
                        let _ = tx.send(Err(
                            "ActivateCompleted called with None operation".to_string()
                        ));
                    }
                }
                return Ok(());
            };

            let mut hr = HRESULT(0);
            let mut unk = None;
            let res = unsafe { op.GetActivateResult(&mut hr, &mut unk) };
            if res.is_ok() && hr.is_ok() {
                if let Some(u) = unk {
                    if let Ok(client) = u.cast::<IAudioClient>() {
                        if let Ok(mut guard) = self.sender.lock() {
                            if let Some(tx) = guard.take() {
                                let _ = tx.send(Ok(client));
                            }
                        }
                        return Ok(());
                    }
                }
            }

            if let Ok(mut guard) = self.sender.lock() {
                if let Some(tx) = guard.take() {
                    let _ = tx.send(Err(format!(
                        "Audio activation failed: op.GetActivateResult={:?}, hr=0x{:08X}",
                        res, hr.0 as u32
                    )));
                }
            }
            Ok(())
        }
    }

    pub(crate) fn activate_process_loopback_client(
        pid: u32,
        exclude: bool,
    ) -> Result<IAudioClient, String> {
        unsafe {
            let (tx, rx) = std::sync::mpsc::channel();
            let handler_impl = AudioActivationHandler {
                sender: std::sync::Mutex::new(Some(tx)),
            };
            let handler: IActivateAudioInterfaceCompletionHandler = handler_impl.into();

            let mut params = Box::new(AUDIOCLIENT_ACTIVATION_PARAMS {
                ActivationType: AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK,
                ProcessLoopbackParams: AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS {
                    TargetProcessId: pid,
                    ProcessLoopbackMode: if exclude {
                        PROCESS_LOOPBACK_MODE_EXCLUDE_PROCESS_TREE
                    } else {
                        PROCESS_LOOPBACK_MODE_INCLUDE_PROCESS_TREE
                    },
                },
            });

            let prop_var = RawPropVariant {
                vt: 0x0041, // VT_BLOB
                w_reserved1: 0,
                w_reserved2: 0,
                w_reserved3: 0,
                blob: RawBlob {
                    cb_size: std::mem::size_of::<AUDIOCLIENT_ACTIVATION_PARAMS>() as u32,
                    p_blob_data: params.as_mut() as *mut _ as *mut u8,
                },
            };

            let virtual_device_path: Vec<u16> = "VAD\\Process_Loopback\0".encode_utf16().collect();

            let res = ActivateAudioInterfaceAsync(
                PCWSTR(virtual_device_path.as_ptr()),
                &IAudioClient::IID,
                Some(&prop_var as *const _ as *const _),
                &handler,
            );

            if let Err(e) = res {
                return Err(format!("ActivateAudioInterfaceAsync failed: {:?}", e));
            }

            match rx.recv_timeout(std::time::Duration::from_millis(3000)) {
                Ok(Ok(client)) => Ok(client),
                Ok(Err(e)) => Err(e),
                Err(e) => Err(format!("Audio activation timeout: {:?}", e)),
            }
        }
    }

    /// One recording a route needs. Sources are compared by key when the route changes.
    #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
    pub(crate) enum SourceKey {
        Master,
        Except(u32),
        Include(u32),
    }

    /// The sources the capture thread should hold, refreshed while the stream is live.
    #[derive(Debug, Default)]
    struct CapturePlan {
        output: Option<String>,
        sources: Vec<SourceKey>,
    }

    fn sources_for(route: CaptureRoute) -> Vec<SourceKey> {
        match route {
            CaptureRoute::Everything => vec![SourceKey::Master],
            CaptureRoute::Except(pid) => vec![SourceKey::Except(pid)],
            CaptureRoute::Only(pids) => pids.into_iter().map(SourceKey::Include).collect(),
        }
    }

    pub(crate) struct MultiCaptureSource {
        pub client: IAudioClient,
        pub capture: IAudioCaptureClient,
        pub event: HANDLE,
        pub _event_guard: EventHandleGuard,
        pub key: SourceKey,
        pub fifo: std::collections::VecDeque<f32>,
        pub last_packet_time: std::time::Instant,
    }

    impl Drop for MultiCaptureSource {
        fn drop(&mut self) {
            let _ = unsafe { self.client.Stop() };
        }
    }

    pub(crate) fn init_capture_source(
        client: IAudioClient,
        stream_flags: u32,
        buffer_duration: i64,
        mix_format_ptr: *const WAVEFORMATEX,
        key: SourceKey,
    ) -> Result<MultiCaptureSource, String> {
        unsafe {
            client
                .Initialize(
                    AUDCLNT_SHAREMODE_SHARED,
                    stream_flags,
                    buffer_duration,
                    0,
                    mix_format_ptr,
                    None,
                )
                .map_err(|e| format!("Initialize failed for {:?}: {:?}", key, e))?;

            let ev = CreateEventW(None, false, false, PCWSTR::null())
                .map_err(|e| format!("CreateEventW failed for {:?}: {:?}", key, e))?;

            if let Err(e) = client.SetEventHandle(ev) {
                let _ = CloseHandle(ev);
                return Err(format!("SetEventHandle failed for {:?}: {:?}", key, e));
            }

            let capture: IAudioCaptureClient = match client.GetService() {
                Ok(c) => c,
                Err(e) => {
                    let _ = CloseHandle(ev);
                    return Err(format!("GetService failed for {:?}: {:?}", key, e));
                }
            };

            if let Err(e) = client.Start() {
                let _ = CloseHandle(ev);
                return Err(format!("Start failed for {:?}: {:?}", key, e));
            }

            Ok(MultiCaptureSource {
                client,
                capture,
                event: ev,
                _event_guard: EventHandleGuard(ev),
                key,
                fifo: std::collections::VecDeque::with_capacity(4096),
                last_packet_time: std::time::Instant::now(),
            })
        }
    }

    /// Set once an exclusion opens, which proves this Windows build supports process loopback.
    static EXCLUSION_SUPPORTED: AtomicBool = AtomicBool::new(false);

    /// Opens one source. Windows builds without process loopback fall back to the whole output,
    /// because an unfiltered stream is preferable to a silent one. Where it is supported, a
    /// failure is temporary and must be retried instead of sharing the apps the user muted.
    fn open_source(
        key: SourceKey,
        format: *const WAVEFORMATEX,
    ) -> Result<MultiCaptureSource, String> {
        const STREAM_FLAGS: u32 = AUDCLNT_STREAMFLAGS_LOOPBACK
            | AUDCLNT_STREAMFLAGS_EVENTCALLBACK
            | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
            | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;
        const BUFFER_100NS: i64 = 10_000_000;
        let open = |client| init_capture_source(client, STREAM_FLAGS, BUFFER_100NS, format, key);
        let master = || {
            get_default_render_audio_client()
                .map_err(|error| format!("Default output unavailable: {error}"))
                .and_then(open)
        };
        match key {
            SourceKey::Master => master(),
            SourceKey::Include(pid) => activate_process_loopback_client(pid, false).and_then(open),
            SourceKey::Except(pid) => activate_process_loopback_client(pid, true)
                .and_then(open)
                .inspect(|_| EXCLUSION_SUPPORTED.store(true, Ordering::Relaxed))
                .or_else(|error| {
                    if EXCLUSION_SUPPORTED.load(Ordering::Relaxed) {
                        return Err(error);
                    }
                    crate::logger::log_msg("WARN", "audio.loopback",
                        &format!("Process exclusion capture failed; fallback=master loopback error={error}"));
                    master()
                }),
        }
    }

    /// Keeps the plan current on its own thread: process and session scans take too long for
    /// the capture loop.
    fn spawn_plan_worker(
        config: &AudioConfig,
        running: Arc<AtomicBool>,
    ) -> std::sync::mpsc::Receiver<CapturePlan> {
        let (sender, receiver) = std::sync::mpsc::sync_channel(1);
        let targets = AudioTargets::new(
            &config.target_names,
            &config.target_pids,
            &config.target_sub_keys,
        );
        let mut router = AudioRouter::new(&config.mode, targets, std::process::id());
        std::thread::spawn(move || {
            let initialized = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.is_ok();
            let mut sys = sysinfo::System::new();
            while running.load(Ordering::Relaxed) {
                let route = router.fixed_route().unwrap_or_else(|| {
                    router.resolve(&ProcessTable::refresh(&mut sys), &playing_session_pids())
                });
                let _ = sender.try_send(CapturePlan {
                    output: default_output_id(),
                    sources: sources_for(route),
                });
                std::thread::sleep(std::time::Duration::from_millis(500));
            }
            if initialized {
                unsafe { CoUninitialize() };
            }
        });
        receiver
    }

    /// Sample layout of a device mix, or `None` when it cannot be decoded.
    unsafe fn mix_encoding(format: *const WAVEFORMATEX) -> Option<PcmEncoding> {
        let extension =
            std::mem::size_of::<WAVEFORMATEXTENSIBLE>() - std::mem::size_of::<WAVEFORMATEX>();
        match (*format).wFormatTag {
            1 => Some(PcmEncoding::Integer),
            3 => Some(PcmEncoding::Float32),
            0xfffe if (*format).cbSize as usize >= extension => {
                let subtype =
                    std::ptr::addr_of!((*(format as *const WAVEFORMATEXTENSIBLE)).SubFormat)
                        .read_unaligned();
                if subtype == windows::core::GUID::from_u128(0x00000003_0000_0010_8000_00aa00389b71)
                {
                    Some(PcmEncoding::Float32)
                } else if subtype
                    == windows::core::GUID::from_u128(0x00000001_0000_0010_8000_00aa00389b71)
                {
                    Some(PcmEncoding::Integer)
                } else {
                    None
                }
            }
            _ => None,
        }
    }

    pub fn run_capture_loop(
        app: AppHandle,
        config: AudioConfig,
        stop_flag: Arc<AtomicBool>,
        event_name: String,
    ) {
        unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
            let _ = windows::Win32::Media::timeBeginPeriod(1);
            struct TimePeriodGuard;
            impl Drop for TimePeriodGuard {
                fn drop(&mut self) {
                    unsafe {
                        let _ = windows::Win32::Media::timeEndPeriod(1);
                    }
                }
            }
            let _time_guard = TimePeriodGuard;
            crate::capture_priority::raise_media_thread();

            let device_format = get_default_render_audio_client()
                .and_then(|client| client.GetMixFormat())
                .unwrap_or(null_mut());
            // WASAPI converts every source to this layout, so it stays valid across device changes.
            let fallback_format = WAVEFORMATEX {
                wFormatTag: 1, // WAVE_FORMAT_PCM
                nChannels: 2,
                nSamplesPerSec: 48000,
                nAvgBytesPerSec: 48000 * 2 * 2,
                nBlockAlign: 4,
                wBitsPerSample: 16,
                cbSize: 0,
            };
            let device_encoding = if device_format.is_null() {
                None
            } else {
                mix_encoding(device_format)
            };
            let (format_ptr, encoding) = match device_encoding {
                Some(encoding) => (device_format as *const WAVEFORMATEX, encoding),
                None => {
                    crate::logger::log_msg(
                        "WARN",
                        "audio.loopback",
                        "Device mix format unavailable or unsupported; fallback=48000Hz stereo",
                    );
                    (&fallback_format as *const _, PcmEncoding::Integer)
                }
            };
            let sample_rate = (*format_ptr).nSamplesPerSec;
            let channels = (*format_ptr).nChannels;
            let bits_per_sample = (*format_ptr).wBitsPerSample;

            const MAX_SOURCES: usize = 64; // WaitForMultipleObjects limit
            const REOPEN_DELAY: std::time::Duration = std::time::Duration::from_millis(500);
            const RETRY_DELAY: std::time::Duration = std::time::Duration::from_secs(2);
            let plans = spawn_plan_worker(&config, stop_flag.clone());
            let mut plan = CapturePlan::default();
            let mut multi_sources: Vec<MultiCaptureSource> = Vec::new();
            let mut retry_at: std::collections::HashMap<SourceKey, std::time::Instant> =
                std::collections::HashMap::new();

            let stream_start = std::time::Instant::now();
            let mut resampler = AudioResampler::new(sample_rate, 48000);
            let mut raw_stereo_buffer: Vec<f32> = Vec::with_capacity(4096);
            let mut standardized_buffer: Vec<f32> = Vec::with_capacity(4096);

            while stop_flag.load(Ordering::Relaxed) {
                if let Ok(mut next) = plans.try_recv() {
                    if next.output.is_none() {
                        next.output = plan.output.take();
                    } else if plan.output.is_some() && next.output != plan.output {
                        // Loopback stays bound to the output it was opened on and just goes quiet.
                        crate::logger::log_msg(
                            "INFO",
                            "audio.loopback",
                            "Default output changed; reopening capture",
                        );
                        multi_sources.clear();
                        retry_at.clear();
                    }
                    if next.sources != plan.sources {
                        crate::logger::log_msg(
                            "INFO",
                            "audio.loopback",
                            &format!(
                                "Capture route changed mode={} sources={:?}",
                                config.mode, next.sources
                            ),
                        );
                    }
                    plan = next;
                    multi_sources.retain(|source| plan.sources.contains(&source.key));
                    retry_at.retain(|key, _| plan.sources.contains(key));
                }
                for &key in &plan.sources {
                    if multi_sources.len() >= MAX_SOURCES
                        || multi_sources.iter().any(|source| source.key == key)
                        || retry_at
                            .get(&key)
                            .is_some_and(|at| std::time::Instant::now() < *at)
                    {
                        continue;
                    }
                    match open_source(key, format_ptr) {
                        Ok(source) => {
                            retry_at.remove(&key);
                            multi_sources.push(source);
                        }
                        Err(error) => {
                            if retry_at
                                .insert(key, std::time::Instant::now() + RETRY_DELAY)
                                .is_none()
                            {
                                crate::logger::log_msg("WARN", "audio.loopback",
                                    &format!("Capture source unavailable; retrying source={key:?} error={error}"));
                            }
                        }
                    }
                }

                if multi_sources.is_empty() {
                    std::thread::sleep(std::time::Duration::from_millis(20));
                    continue;
                }

                let events: Vec<HANDLE> = multi_sources.iter().map(|s| s.event).collect();
                let wait_len = events.len();
                let wait_res = WaitForMultipleObjects(&events, false, 5);

                if (wait_res.0 >= WAIT_OBJECT_0.0 && wait_res.0 < WAIT_OBJECT_0.0 + wait_len as u32)
                    || wait_res == WAIT_TIMEOUT
                {
                    let mut failed: Vec<(SourceKey, windows::core::Error)> = Vec::new();
                    for source in &mut multi_sources {
                        loop {
                            match source.capture.GetNextPacketSize() {
                                Ok(0) => break,
                                Ok(_) => {}
                                Err(error) => {
                                    failed.push((source.key, error));
                                    break;
                                }
                            }
                            let mut data_ptr: *mut u8 = null_mut();
                            let mut num_frames_read = 0u32;
                            let mut flags = 0u32;
                            let mut qpc_pos = 0u64;

                            if let Err(error) = source.capture.GetBuffer(
                                &mut data_ptr,
                                &mut num_frames_read,
                                &mut flags,
                                None,
                                Some(&mut qpc_pos),
                            ) {
                                failed.push((source.key, error));
                                break;
                            }
                            if num_frames_read == 0 {
                                break;
                            }
                            if !data_ptr.is_null() {
                                source.last_packet_time = std::time::Instant::now();
                                let is_silent = (flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32) != 0;
                                let mut packet_stereo = Vec::new();
                                convert_and_downmix_encoded(
                                    data_ptr,
                                    num_frames_read as usize,
                                    channels,
                                    bits_per_sample,
                                    encoding,
                                    is_silent,
                                    &mut packet_stereo,
                                );
                                source.fifo.extend(packet_stereo);
                            }
                            let _ = source.capture.ReleaseBuffer(num_frames_read);
                        }

                        // Allow a short OS scheduling pause without deleting valid samples.
                        const MAX_FIFO_SAMPLES: usize = 19200;
                        if source.fifo.len() > MAX_FIFO_SAMPLES {
                            let excess = source.fifo.len() - MAX_FIFO_SAMPLES;
                            let excess_even = (excess / 2) * 2;
                            source.fifo.drain(..excess_even);
                        }
                    }

                    // An unplugged or reset device invalidates its clients for good.
                    for (key, error) in failed {
                        crate::logger::log_msg(
                            "WARN",
                            "audio.loopback",
                            &format!("Capture source lost; reopening source={key:?} error={error}"),
                        );
                        multi_sources.retain(|source| source.key != key);
                        retry_at.insert(key, std::time::Instant::now() + REOPEN_DELAY);
                    }
                    if multi_sources.is_empty() {
                        continue;
                    }

                    if multi_sources.len() == 1 {
                        // WASAPI packets carry the device's sample clock. Re-timing them with
                        // a second wall clock periodically underflows and inserts hard zeros.
                        let source = &mut multi_sources[0];
                        drain_single_source_samples(
                            &mut source.fifo,
                            sample_rate,
                            &mut resampler,
                            &mut raw_stereo_buffer,
                            &mut standardized_buffer,
                        );
                    } else {
                        let tick_frames = ((sample_rate as u64 * 10) / 1000) as usize;
                        let tick_floats = tick_frames * 2;
                        let stale = multi_sources.iter().all(|s| {
                            s.last_packet_time.elapsed() >= std::time::Duration::from_millis(50)
                        });
                        // The fullest capture FIFO supplies the pacing clock. Keep one
                        // chunk in reserve while active so event order cannot create
                        // hard zero-filled underruns in the mixed PCM.
                        loop {
                            let available = multi_sources
                                .iter()
                                .map(|s| s.fifo.len())
                                .max()
                                .unwrap_or(0);
                            if available < tick_floats * 2 && !(stale && available > 0) {
                                break;
                            }
                            let mut fifos: Vec<_> =
                                multi_sources.iter_mut().map(|s| &mut s.fifo).collect();
                            mix_one_chunk(&mut fifos, tick_frames, &mut raw_stereo_buffer);
                            if stale && available < tick_floats {
                                let actual_frames = available / 2;
                                let fade_frames = actual_frames.min(240);
                                for frame in 0..fade_frames {
                                    let index = (actual_frames - fade_frames + frame) * 2;
                                    let gain = 0.5
                                        * (1.0
                                            + (std::f32::consts::PI * frame as f32
                                                / fade_frames as f32)
                                                .cos());
                                    raw_stereo_buffer[index] *= gain;
                                    raw_stereo_buffer[index + 1] *= gain;
                                }
                            }
                            if sample_rate != 48000 {
                                resampler.resample(&raw_stereo_buffer, &mut standardized_buffer);
                            } else {
                                standardized_buffer.extend_from_slice(&raw_stereo_buffer);
                            }
                            raw_stereo_buffer.clear();
                        }
                    }
                } else {
                    crate::logger::log_msg(
                        "WARN",
                        "audio.loopback",
                        "Capture wait failed; reopening sources",
                    );
                    for source in multi_sources.drain(..) {
                        retry_at.insert(source.key, std::time::Instant::now() + REOPEN_DELAY);
                    }
                    continue;
                }

                let min_samples = 960;
                while standardized_buffer.len() >= min_samples {
                    let chunk_samples = &standardized_buffer[..min_samples];

                    let mut sum_sq = 0.0f32;
                    for &s in chunk_samples {
                        sum_sq += s * s;
                    }
                    let rms = (sum_sq / chunk_samples.len() as f32).sqrt().min(1.0);

                    let mut byte_vec = vec![0u8; min_samples * 4];
                    LittleEndian::write_f32_into(chunk_samples, &mut byte_vec);

                    let timestamp_us = stream_start.elapsed().as_micros() as u64;

                    let payload = AudioStreamPayload {
                        pcm_base64: BASE64.encode(&byte_vec),
                        sample_rate: 48000,
                        channels: 2,
                        rms_level: rms,
                        timestamp_us,
                    };

                    let _ = app.emit_to("main", &event_name, payload);

                    standardized_buffer.drain(..min_samples);
                }

                // If all sources have been quiet for at least 50ms and residual samples (< 960) remain,
                // smoothly fade-out using a Hann half-cosine window (240 samples = 5ms) and flush to prevent tail-end clicks ("mini chiado").
                if !standardized_buffer.is_empty()
                    && multi_sources.iter().all(|s| {
                        s.last_packet_time.elapsed() >= std::time::Duration::from_millis(50)
                    })
                {
                    let rem = standardized_buffer.len();
                    let fade_len = rem.min(240);
                    let start_idx = rem - fade_len;
                    for i in 0..fade_len {
                        let phase = std::f32::consts::PI * (i as f32 / fade_len as f32);
                        let factor = 0.5 * (1.0 + phase.cos());
                        standardized_buffer[start_idx + i] *= factor;
                    }
                    standardized_buffer.resize(min_samples, 0.0f32);

                    let mut sum_sq = 0.0f32;
                    for &s in &standardized_buffer[..min_samples] {
                        sum_sq += s * s;
                    }
                    let rms = (sum_sq / min_samples as f32).sqrt().min(1.0);

                    let mut byte_vec = vec![0u8; min_samples * 4];
                    LittleEndian::write_f32_into(
                        &standardized_buffer[..min_samples],
                        &mut byte_vec,
                    );

                    let timestamp_us = stream_start.elapsed().as_micros() as u64;

                    let payload = AudioStreamPayload {
                        pcm_base64: BASE64.encode(&byte_vec),
                        sample_rate: 48000,
                        channels: 2,
                        rms_level: rms,
                        timestamp_us,
                    };

                    let _ = app.emit_to("main", &event_name, payload);

                    standardized_buffer.clear();
                }
            }

            drop(multi_sources);
            if !device_format.is_null() {
                CoTaskMemFree(Some(device_format as *const _));
            }
            CoUninitialize();
            println!("[Audio Loopback] Audio loopback stopped cleanly.");
        }
    }

    pub(crate) fn get_default_render_audio_client() -> Result<IAudioClient, windows::core::Error> {
        unsafe {
            let enumerator: IMMDeviceEnumerator =
                CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
            let device = enumerator.GetDefaultAudioEndpoint(eRender, eConsole)?;
            let audio_client: IAudioClient = device.Activate(CLSCTX_ALL, None)?;
            Ok(audio_client)
        }
    }
}

#[tauri::command]
pub fn start_audio_capture(app: AppHandle, config: Option<AudioConfig>) -> Result<bool, String> {
    // 1. Stop any currently running capture loop
    if let Ok(mut guard) = CURRENT_STOP_FLAG.lock() {
        if let Some(flag) = guard.take() {
            flag.store(false, Ordering::SeqCst);
        }
    }

    let cfg = config.unwrap_or(AudioConfig {
        mode: "exclude".to_string(),
        target_pids: vec![],
        target_names: vec![],
        target_sub_keys: vec![],
        sample_rate: 48000,
    });
    // Counts only: the names of open apps are nobody else's business.
    crate::logger::log_msg(
        "INFO",
        "audio.loopback",
        &format!(
            "Capture requested mode={} processes={} apps={} entries={}",
            cfg.mode,
            cfg.target_pids.len(),
            cfg.target_names.len(),
            cfg.target_sub_keys.len()
        ),
    );

    let stop_flag = Arc::new(AtomicBool::new(true));
    let stop_clone = stop_flag.clone();

    if let Ok(mut guard) = CURRENT_STOP_FLAG.lock() {
        *guard = Some(stop_flag);
    }

    std::thread::spawn(move || {
        #[cfg(windows)]
        win_audio::run_capture_loop(app, cfg, stop_clone, "p2sharer://audio-stream".into());
    });

    Ok(true)
}

#[tauri::command]
pub fn stop_audio_capture() -> Result<bool, String> {
    if let Ok(mut guard) = CURRENT_STOP_FLAG.lock() {
        if let Some(flag) = guard.take() {
            flag.store(false, Ordering::SeqCst);
            crate::logger::log_msg("INFO", "audio.loopback", "Capture stopped");
        }
    }
    Ok(true)
}

pub fn is_audio_capturing() -> bool {
    if let Ok(guard) = CURRENT_STOP_FLAG.lock() {
        if let Some(flag) = guard.as_ref() {
            return flag.load(Ordering::Relaxed);
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn production_event_guard_closes_on_scope_exit_and_unwind() {
        use windows::core::PCWSTR;
        use windows::Win32::Foundation::GetHandleInformation;
        use windows::Win32::System::Threading::CreateEventW;
        for unwind in [false, true] {
            let handle = unsafe { CreateEventW(None, false, false, PCWSTR::null()) }.unwrap();
            let mut flags = 0;
            assert!(unsafe { GetHandleInformation(handle, &mut flags) }.is_ok());
            let guard = win_audio::EventHandleGuard(handle);
            let result = std::panic::catch_unwind(move || {
                let _guard = guard;
                if unwind {
                    panic!("fixture unwind");
                }
            });
            assert_eq!(result.is_err(), unwind);
            assert!(unsafe { GetHandleInformation(handle, &mut flags) }.is_err());
        }
    }

    #[cfg(windows)]
    #[test]
    #[ignore = "requires a default Windows audio output device"]
    fn test_default_render_mix_format_is_decodable() {
        unsafe {
            use windows::Win32::Media::Audio::WAVEFORMATEXTENSIBLE;
            use windows::Win32::System::Com::{
                CoInitializeEx, CoTaskMemFree, CoUninitialize, COINIT_MULTITHREADED,
            };
            let initialized = CoInitializeEx(None, COINIT_MULTITHREADED).is_ok();
            let client =
                win_audio::get_default_render_audio_client().expect("default render device");
            let format_ptr = client.GetMixFormat().expect("device mix format");
            let format = &*format_ptr;
            let rate = format.nSamplesPerSec;
            let channels = format.nChannels;
            let bits = format.wBitsPerSample;
            let tag = format.wFormatTag;
            println!(
                "Default audio mix: {} Hz, {} channels, {} bits, tag 0x{:04x}",
                rate, channels, bits, tag
            );
            assert!(matches!(bits, 16 | 24 | 32));
            assert!(matches!(tag, 1 | 3 | 0xfffe));
            if tag == 0xfffe {
                let extended = &*(format_ptr as *const WAVEFORMATEXTENSIBLE);
                let subtype = std::ptr::addr_of!(extended.SubFormat).read_unaligned();
                assert!(
                    subtype
                        == windows::core::GUID::from_u128(0x00000003_0000_0010_8000_00aa00389b71)
                        || subtype
                            == windows::core::GUID::from_u128(
                                0x00000001_0000_0010_8000_00aa00389b71
                            )
                );
            }
            CoTaskMemFree(Some(format_ptr as *const _));
            if initialized {
                CoUninitialize();
            }
        }
    }

    #[cfg(windows)]
    #[test]
    #[ignore = "plays a quiet test tone through the default output device"]
    fn test_live_default_loopback_tone_continuity() {
        unsafe {
            use windows::Win32::Media::Audio::*;
            use windows::Win32::System::Com::{
                CoInitializeEx, CoTaskMemFree, CoUninitialize, COINIT_MULTITHREADED,
            };
            use windows::Win32::System::Threading::WaitForSingleObject;

            let initialized = CoInitializeEx(None, COINIT_MULTITHREADED).is_ok();
            let render =
                win_audio::get_default_render_audio_client().expect("default render client");
            let format_ptr = render.GetMixFormat().expect("mix format");
            let format = &*format_ptr;
            let rate = format.nSamplesPerSec;
            let channels = format.nChannels;
            let bits = format.wBitsPerSample;
            assert_eq!(bits, 32, "live fixture expects 32-bit device mix");
            let subtype = if format.wFormatTag == 0xfffe {
                let extended = &*(format_ptr as *const WAVEFORMATEXTENSIBLE);
                std::ptr::addr_of!(extended.SubFormat).read_unaligned()
            } else {
                windows::core::GUID::from_u128(0x00000003_0000_0010_8000_00aa00389b71)
            };
            assert_eq!(
                subtype,
                windows::core::GUID::from_u128(0x00000003_0000_0010_8000_00aa00389b71)
            );

            render
                .Initialize(AUDCLNT_SHAREMODE_SHARED, 0, 10_000_000, 0, format_ptr, None)
                .expect("render initialization");
            let render_service: IAudioRenderClient = render.GetService().expect("render service");
            let frame_count = render.GetBufferSize().expect("render buffer size");
            let capture_client =
                win_audio::get_default_render_audio_client().expect("default loopback");
            let flags = AUDCLNT_STREAMFLAGS_LOOPBACK
                | win_audio::AUDCLNT_STREAMFLAGS_EVENTCALLBACK
                | win_audio::AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
                | win_audio::AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;
            let source = win_audio::init_capture_source(
                capture_client,
                flags,
                10_000_000,
                format_ptr,
                win_audio::SourceKey::Master,
            )
            .expect("capture initialization");

            let samples = render_service
                .GetBuffer(frame_count)
                .expect("render buffer") as *mut f32;
            for frame in 0..frame_count as usize {
                let tone = (2.0 * std::f64::consts::PI * 997.0 * frame as f64 / rate as f64).sin()
                    as f32
                    * 0.02;
                for channel in 0..channels as usize {
                    *samples.add(frame * channels as usize + channel) = tone;
                }
            }
            render_service
                .ReleaseBuffer(frame_count, 0)
                .expect("release render buffer");
            render.Start().expect("start test tone");

            let start = std::time::Instant::now();
            let mut captured = Vec::new();
            while start.elapsed() < std::time::Duration::from_millis(850) {
                let _ = WaitForSingleObject(source.event, 20);
                let mut pending = source.capture.GetNextPacketSize().unwrap_or(0);
                while pending > 0 {
                    let mut data = std::ptr::null_mut();
                    let mut frames = 0;
                    let mut packet_flags = 0;
                    if source
                        .capture
                        .GetBuffer(&mut data, &mut frames, &mut packet_flags, None, None)
                        .is_ok()
                    {
                        convert_and_downmix_encoded(
                            data,
                            frames as usize,
                            channels,
                            32,
                            PcmEncoding::Float32,
                            packet_flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32 != 0,
                            &mut captured,
                        );
                        source
                            .capture
                            .ReleaseBuffer(frames)
                            .expect("release capture buffer");
                    }
                    pending = source.capture.GetNextPacketSize().unwrap_or(0);
                }
            }
            render.Stop().expect("stop tone");
            source.client.Stop().expect("stop capture");
            CoTaskMemFree(Some(format_ptr as *const _));
            if initialized {
                CoUninitialize();
            }

            let ten_ms = rate as usize / 100 * 2;
            let rms: Vec<f32> = captured
                .chunks_exact(ten_ms)
                .map(|block| {
                    (block.iter().map(|sample| sample * sample).sum::<f32>() / block.len() as f32)
                        .sqrt()
                })
                .collect();
            let good_blocks = rms
                .iter()
                .skip(3)
                .take(rms.len().saturating_sub(6))
                .filter(|&&level| level > 0.003)
                .count();
            println!(
                "Captured {} frames, {} / {} steady 10ms blocks contain tone",
                captured.len() / 2,
                good_blocks,
                rms.len()
            );
            assert!(rms.len() >= 70, "too few real WASAPI packets captured");
            assert!(
                good_blocks >= rms.len().saturating_sub(8),
                "real capture has silent dropouts"
            );
        }
    }

    #[cfg(windows)]
    #[test]
    #[ignore = "requires Windows process loopback support and an audio output device"]
    fn test_process_loopback_activation_and_init() {
        unsafe {
            use windows::core::PCWSTR;
            use windows::Win32::Foundation::CloseHandle;
            use windows::Win32::Media::Audio::*;
            use windows::Win32::System::Com::*;
            use windows::Win32::System::Threading::{CreateEventW, WaitForSingleObject};

            CoInitializeEx(None, COINIT_MULTITHREADED)
                .ok()
                .expect("test COM initialization");
            let my_pid = std::process::id();
            let client_res = win_audio::activate_process_loopback_client(my_pid, true);
            assert!(
                client_res.is_ok(),
                "Process loopback activation must succeed for valid PID"
            );

            if let Ok(client) = client_res {
                let master_client =
                    win_audio::get_default_render_audio_client().expect("default render device");
                {
                    let mix_format = master_client.GetMixFormat().unwrap();

                    // Regression test: Without AUDCLNT_STREAMFLAGS_LOOPBACK, WASAPI rejects with AUDCLNT_E_INVALID_STREAM_FLAG (0x88890021)
                    let flags_without = win_audio::AUDCLNT_STREAMFLAGS_EVENTCALLBACK
                        | win_audio::AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
                        | win_audio::AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;
                    let res_without = client.Initialize(
                        AUDCLNT_SHAREMODE_SHARED,
                        flags_without,
                        10_000_000,
                        0,
                        mix_format,
                        None,
                    );
                    assert!(
                        res_without.is_err(),
                        "Initialize without LOOPBACK must be rejected"
                    );

                    // With AUDCLNT_STREAMFLAGS_LOOPBACK, initialization and capture pipeline must succeed
                    let client2 = win_audio::activate_process_loopback_client(my_pid, true)
                        .expect("second process loopback client");
                    {
                        let flags_with = AUDCLNT_STREAMFLAGS_LOOPBACK
                            | win_audio::AUDCLNT_STREAMFLAGS_EVENTCALLBACK
                            | win_audio::AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
                            | win_audio::AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;
                        let res_with = client2.Initialize(
                            AUDCLNT_SHAREMODE_SHARED,
                            flags_with,
                            10_000_000,
                            0,
                            mix_format,
                            None,
                        );
                        assert!(res_with.is_ok(), "Initialize with LOOPBACK must succeed");

                        let event = CreateEventW(None, false, false, PCWSTR::null()).unwrap();
                        let set_ev_res = client2.SetEventHandle(event);
                        assert!(set_ev_res.is_ok(), "SetEventHandle must succeed");

                        let cap_res: windows::core::Result<IAudioCaptureClient> =
                            client2.GetService();
                        assert!(cap_res.is_ok(), "GetService must succeed");

                        let start_res = client2.Start();
                        assert!(start_res.is_ok(), "Start must succeed");

                        let _ = WaitForSingleObject(event, 20);

                        let stop_res = client2.Stop();
                        assert!(stop_res.is_ok(), "Stop must succeed");

                        let _ = CloseHandle(event);
                    }
                    CoTaskMemFree(Some(mix_format as *const _));
                }
            }
            CoUninitialize();
        }
    }

    #[test]
    fn test_soft_clip_sample_linearity_and_saturation() {
        // Linearity test for normal broadcast range (-0.8 to 0.8)
        assert_eq!(soft_clip_sample(0.0), 0.0);
        assert_eq!(soft_clip_sample(0.5), 0.5);
        assert_eq!(soft_clip_sample(-0.5), -0.5);
        assert_eq!(soft_clip_sample(0.8), 0.8);
        assert_eq!(soft_clip_sample(-0.8), -0.8);

        // Saturation test above 0.8: must be strictly < 1.0 and monotonic
        let s09 = soft_clip_sample(0.9);
        let s12 = soft_clip_sample(1.2);
        let s20 = soft_clip_sample(2.0);
        let s50 = soft_clip_sample(5.0);

        assert!(s09 > 0.8 && s09 < 1.0);
        assert!(s12 > s09 && s12 < 1.0);
        assert!(s20 > s12 && s20 < 1.0);
        assert!(s50 >= s20 && s50 < 1.0);

        // Negative symmetry
        assert_eq!(soft_clip_sample(-0.9), -s09);
        assert_eq!(soft_clip_sample(-2.0), -s20);
    }
}
