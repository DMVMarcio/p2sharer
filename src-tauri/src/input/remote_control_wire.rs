//! Remote control input as it arrives from viewers: event types, the binary frame decoder and
//! the sequence filter that drops stale input.

use serde::Deserialize;
use std::collections::HashMap;

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum RemoteInputEvent {
    MouseMove {
        x: f64,
        y: f64,
    },
    MouseDelta {
        dx: i32,
        dy: i32,
    },
    MouseButton {
        button: String,
        down: bool,
        x: Option<f64>,
        y: Option<f64>,
    },
    MouseWheel {
        #[serde(rename = "deltaX")]
        delta_x: f64,
        #[serde(rename = "deltaY")]
        delta_y: f64,
        x: Option<f64>,
        y: Option<f64>,
    },
    Key {
        code: String,
        key: String,
        down: bool,
        repeat: Option<bool>,
        vk: Option<u16>,
        #[serde(rename = "ctrlKey")]
        ctrl_key: Option<bool>,
        #[serde(rename = "altKey")]
        alt_key: Option<bool>,
        #[serde(rename = "metaKey")]
        meta_key: Option<bool>,
    },
    ReleaseAll,
    GamepadState {
        #[serde(rename = "padIndex")]
        pad_index: u8,
        buttons: u16,
        #[serde(rename = "leftTrigger")]
        left_trigger: u8,
        #[serde(rename = "rightTrigger")]
        right_trigger: u8,
        #[serde(rename = "thumbLx")]
        thumb_lx: i16,
        #[serde(rename = "thumbLy")]
        thumb_ly: i16,
        #[serde(rename = "thumbRx")]
        thumb_rx: i16,
        #[serde(rename = "thumbRy")]
        thumb_ry: i16,
    },
    GamepadDisconnect {
        #[serde(rename = "padIndex")]
        pad_index: u8,
    },
}

#[derive(Default)]
pub struct NativeInputSeqState {
    last_move_seq: u32,
    key_seqs: HashMap<String, u32>,
    button_seqs: HashMap<String, u32>,
    gamepad_seqs: HashMap<u8, u32>,
}

impl NativeInputSeqState {
    fn is_newer(prev: u32, next: u32) -> bool {
        (next.wrapping_sub(prev) as i32) > 0
    }

    pub fn accept(&mut self, lane_is_datagram: bool, seq: u32, event: &RemoteInputEvent) -> bool {
        if seq == 0 {
            return true;
        }
        if lane_is_datagram {
            match event {
                RemoteInputEvent::MouseMove { .. } => {
                    if self.last_move_seq != 0 && !Self::is_newer(self.last_move_seq, seq) {
                        return false;
                    }
                    self.last_move_seq = seq;
                }
                RemoteInputEvent::GamepadState { pad_index, .. } => {
                    if let Some(&prev) = self.gamepad_seqs.get(pad_index) {
                        if !Self::is_newer(prev, seq) {
                            return false;
                        }
                    }
                    self.gamepad_seqs.insert(*pad_index, seq);
                }
                _ => {}
            }
            return true;
        }
        match event {
            RemoteInputEvent::Key { code, .. } => {
                if let Some(&prev) = self.key_seqs.get(code) {
                    if !Self::is_newer(prev, seq) {
                        return false;
                    }
                }
                self.key_seqs.insert(code.clone(), seq);
            }
            RemoteInputEvent::MouseButton { button, .. } => {
                if let Some(&prev) = self.button_seqs.get(button) {
                    if !Self::is_newer(prev, seq) {
                        return false;
                    }
                }
                self.button_seqs.insert(button.clone(), seq);
            }
            RemoteInputEvent::GamepadState { pad_index, .. }
            | RemoteInputEvent::GamepadDisconnect { pad_index } => {
                if let Some(&prev) = self.gamepad_seqs.get(pad_index) {
                    if !Self::is_newer(prev, seq) {
                        return false;
                    }
                }
                self.gamepad_seqs.insert(*pad_index, seq);
            }
            _ => {}
        }
        true
    }
}

/// Decodes the `RC\x01` binary remote-control frame emitted by `encodeRemoteControlBinaryInput`.
pub fn decode_binary_input_frame(frame: &[u8]) -> Option<(String, u32, RemoteInputEvent)> {
    if frame.len() < 9 || frame[0] != 0x52 || frame[1] != 0x43 || frame[2] != 0x01 {
        return None;
    }
    let op = frame[3];
    let media_len = usize::from(frame[4]);
    if media_len == 0 || media_len > 64 || 9 + media_len > frame.len() {
        return None;
    }
    let media_id = std::str::from_utf8(&frame[5..5 + media_len]).ok()?;
    if !media_id
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b':'))
    {
        return None;
    }
    let seq = u32::from_be_bytes(frame[5 + media_len..9 + media_len].try_into().ok()?);
    let rest = &frame[9 + media_len..];
    let read_f32 = |slice: &[u8]| -> Option<f64> {
        let value = f64::from(f32::from_be_bytes(slice.try_into().ok()?));
        value.is_finite().then_some(value)
    };
    let read_coord = |slice: &[u8]| -> Option<f64> { read_f32(slice).map(|v| v.clamp(0.0, 1.0)) };

    let event = match op {
        1 => {
            if rest.len() != 8 {
                return None;
            }
            RemoteInputEvent::MouseMove {
                x: read_coord(&rest[0..4])?,
                y: read_coord(&rest[4..8])?,
            }
        }
        7 => {
            if rest.len() != 8 {
                return None;
            }
            RemoteInputEvent::MouseDelta {
                dx: i32::from_be_bytes(rest[0..4].try_into().ok()?),
                dy: i32::from_be_bytes(rest[4..8].try_into().ok()?),
            }
        }
        2 => {
            if rest.len() < 2 {
                return None;
            }
            let button = match rest[0] {
                0 => "left",
                1 => "right",
                2 => "middle",
                3 => "x1",
                4 => "x2",
                _ => return None,
            }
            .to_string();
            let flags = rest[1];
            let down = (flags & 1) != 0;
            let has_coords = (flags & 2) != 0;
            let (x, y) = if has_coords {
                if rest.len() != 10 {
                    return None;
                }
                (
                    Some(read_coord(&rest[2..6])?),
                    Some(read_coord(&rest[6..10])?),
                )
            } else {
                if rest.len() != 2 {
                    return None;
                }
                (None, None)
            };
            RemoteInputEvent::MouseButton { button, down, x, y }
        }
        3 => {
            if rest.len() < 9 {
                return None;
            }
            let delta_x = read_f32(&rest[0..4])?;
            let delta_y = read_f32(&rest[4..8])?;
            let has_coords = rest[8] == 1;
            let (x, y) = if has_coords {
                if rest.len() != 17 {
                    return None;
                }
                (
                    Some(read_coord(&rest[9..13])?),
                    Some(read_coord(&rest[13..17])?),
                )
            } else {
                if rest.len() != 9 {
                    return None;
                }
                (None, None)
            };
            RemoteInputEvent::MouseWheel {
                delta_x,
                delta_y,
                x,
                y,
            }
        }
        4 => {
            if rest.len() < 4 {
                return None;
            }
            let flags = rest[0];
            let vk_byte = rest[1];
            let code_len = usize::from(rest[2]);
            let key_len = usize::from(rest[3]);
            if code_len > 64 || key_len > 64 || rest.len() != 4 + code_len + key_len {
                return None;
            }
            let code = std::str::from_utf8(&rest[4..4 + code_len])
                .ok()?
                .to_string();
            let key = std::str::from_utf8(&rest[4 + code_len..4 + code_len + key_len])
                .ok()?
                .to_string();
            RemoteInputEvent::Key {
                code,
                key,
                down: (flags & 1) != 0,
                repeat: Some((flags & 2) != 0),
                ctrl_key: Some((flags & 4) != 0),
                alt_key: Some((flags & 8) != 0),
                meta_key: Some((flags & 16) != 0),
                vk: ((flags & 32) != 0).then_some(u16::from(vk_byte)),
            }
        }
        5 => {
            if !rest.is_empty() {
                return None;
            }
            RemoteInputEvent::ReleaseAll
        }
        8 => {
            if rest.len() != 13 {
                return None;
            }
            RemoteInputEvent::GamepadState {
                pad_index: rest[0],
                buttons: u16::from_be_bytes(rest[1..3].try_into().ok()?),
                left_trigger: rest[3],
                right_trigger: rest[4],
                thumb_lx: i16::from_be_bytes(rest[5..7].try_into().ok()?),
                thumb_ly: i16::from_be_bytes(rest[7..9].try_into().ok()?),
                thumb_rx: i16::from_be_bytes(rest[9..11].try_into().ok()?),
                thumb_ry: i16::from_be_bytes(rest[11..13].try_into().ok()?),
            }
        }
        9 => {
            if rest.len() != 1 {
                return None;
            }
            RemoteInputEvent::GamepadDisconnect { pad_index: rest[0] }
        }
        _ => return None,
    };
    Some((media_id.to_string(), seq, event))
}
