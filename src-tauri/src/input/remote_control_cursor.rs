//! The host cursor as viewers see it: shape names, bitmap conversion and PNG capture.

use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CursorImagePayload {
    pub image_id: String,
    pub width: u32,
    pub height: u32,
    pub hot_x: u32,
    pub hot_y: u32,
    pub png_base64: String,
}

pub(super) const MAX_CURSOR_IMAGE_DIM: u32 = 128;
pub(super) const MAX_CURSOR_ANIM_FRAMES: u32 = 48;

pub(super) fn rgba_from_color_and_mask(
    width: u32,
    height: u32,
    color_bgra: &[u8],
    mask_bgra: Option<&[u8]>,
) -> Vec<u8> {
    let pixel_count = (width as usize).saturating_mul(height as usize);
    let mut rgba = vec![0u8; pixel_count * 4];
    if color_bgra.len() < pixel_count * 4 {
        return rgba;
    }
    let has_alpha = color_bgra[..pixel_count * 4]
        .chunks_exact(4)
        .any(|px| px[3] != 0);
    for idx in 0..pixel_count {
        let base = idx * 4;
        let b = color_bgra[base];
        let g = color_bgra[base + 1];
        let r = color_bgra[base + 2];
        let mut a = color_bgra[base + 3];
        if !has_alpha {
            let opaque = mask_bgra
                .and_then(|mask| mask.get(base..base + 3))
                .map(|m| m[0] == 0 && m[1] == 0 && m[2] == 0)
                .unwrap_or_else(|| r != 0 || g != 0 || b != 0);
            a = if opaque { 255 } else { 0 };
        }
        rgba[base] = r;
        rgba[base + 1] = g;
        rgba[base + 2] = b;
        rgba[base + 3] = a;
    }
    rgba
}

pub(super) fn rgba_from_monochrome_mask(width: u32, height: u32, mask_bgra: &[u8]) -> Vec<u8> {
    let w = width as usize;
    let h = height as usize;
    let pixel_count = w.saturating_mul(h);
    let mut rgba = vec![0u8; pixel_count * 4];
    let needed = pixel_count.saturating_mul(2).saturating_mul(4);
    if mask_bgra.len() < needed {
        return rgba;
    }
    let mut xor_mask = vec![false; pixel_count];
    for y in 0..h {
        for x in 0..w {
            let idx = y * w + x;
            let and_off = idx * 4;
            let xor_off = (pixel_count + idx) * 4;
            let and_white = mask_bgra[and_off] > 127;
            let xor_white = mask_bgra[xor_off] > 127;
            let out_off = idx * 4;
            match (and_white, xor_white) {
                (false, false) => {
                    rgba[out_off..out_off + 4].copy_from_slice(&[0, 0, 0, 255]);
                }
                (false, true) => {
                    rgba[out_off..out_off + 4].copy_from_slice(&[255, 255, 255, 255]);
                }
                (true, false) => {
                    rgba[out_off..out_off + 4].copy_from_slice(&[0, 0, 0, 0]);
                }
                (true, true) => {
                    // Inverted XOR pixels (e.g. monochrome I-beam): crisp dark core + halo added below.
                    rgba[out_off..out_off + 4].copy_from_slice(&[17, 24, 39, 255]);
                    xor_mask[idx] = true;
                }
            }
        }
    }
    for y in 0..h {
        for x in 0..w {
            let idx = y * w + x;
            if rgba[idx * 4 + 3] != 0 {
                continue;
            }
            let touches_xor = [
                (x > 0).then(|| idx - 1),
                (x + 1 < w).then(|| idx + 1),
                (y > 0).then(|| idx - w),
                (y + 1 < h).then(|| idx + w),
            ]
            .into_iter()
            .flatten()
            .any(|n| xor_mask[n]);
            if touches_xor {
                rgba[idx * 4..idx * 4 + 4].copy_from_slice(&[255, 255, 255, 215]);
            }
        }
    }
    rgba
}

pub(super) fn clamp_cursor_bitmap(
    width: u32,
    height: u32,
    hot_x: u32,
    hot_y: u32,
    rgba: Vec<u8>,
) -> (u32, u32, u32, u32, Vec<u8>) {
    if width <= MAX_CURSOR_IMAGE_DIM && height <= MAX_CURSOR_IMAGE_DIM {
        return (
            width,
            height,
            hot_x.min(width.saturating_sub(1)),
            hot_y.min(height.saturating_sub(1)),
            rgba,
        );
    }
    let scale = (MAX_CURSOR_IMAGE_DIM as f64 / width.max(height) as f64).min(1.0);
    let dst_w = ((width as f64 * scale).round() as u32).clamp(1, MAX_CURSOR_IMAGE_DIM);
    let dst_h = ((height as f64 * scale).round() as u32).clamp(1, MAX_CURSOR_IMAGE_DIM);
    let mut scaled = vec![0u8; (dst_w * dst_h * 4) as usize];
    for dy in 0..dst_h {
        let sy = ((dy as u64 * height as u64) / dst_h as u64).min(height.saturating_sub(1) as u64)
            as u32;
        for dx in 0..dst_w {
            let sx = ((dx as u64 * width as u64) / dst_w as u64).min(width.saturating_sub(1) as u64)
                as u32;
            let src_idx = ((sy * width + sx) * 4) as usize;
            let dst_idx = ((dy * dst_w + dx) * 4) as usize;
            scaled[dst_idx..dst_idx + 4].copy_from_slice(&rgba[src_idx..src_idx + 4]);
        }
    }
    let scaled_hx = ((hot_x as f64 * scale).round() as u32).min(dst_w.saturating_sub(1));
    let scaled_hy = ((hot_y as f64 * scale).round() as u32).min(dst_h.saturating_sub(1));
    (dst_w, dst_h, scaled_hx, scaled_hy, scaled)
}

pub(super) fn encode_cursor_png_with_hash(
    width: u32,
    height: u32,
    hot_x: u32,
    hot_y: u32,
    rgba: &[u8],
) -> Result<CursorImagePayload, String> {
    use base64::Engine as _;
    use sha2::{Digest, Sha256};

    if width == 0 || height == 0 || rgba.len() != (width as usize * height as usize * 4) {
        return Err("Invalid cursor RGBA dimensions".to_string());
    }
    let mut png_bytes = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut png_bytes, width, height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        encoder.set_compression(png::Compression::Fast);
        let mut writer = encoder.write_header().map_err(|e| e.to_string())?;
        writer.write_image_data(rgba).map_err(|e| e.to_string())?;
    }
    let mut hasher = Sha256::new();
    hasher.update(format!("{width}:{height}:{hot_x}:{hot_y}:").as_bytes());
    hasher.update(&png_bytes);
    let digest = hasher.finalize();
    let image_id = digest[..8]
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    let png_base64 = base64::engine::general_purpose::STANDARD.encode(&png_bytes);
    Ok(CursorImagePayload {
        image_id,
        width,
        height,
        hot_x,
        hot_y,
        png_base64,
    })
}

#[cfg(windows)]
pub(super) fn map_hcursor_to_shape(h: windows::Win32::UI::WindowsAndMessaging::HCURSOR) -> String {
    use windows::Win32::UI::WindowsAndMessaging::{
        LoadCursorW, IDC_APPSTARTING, IDC_ARROW, IDC_CROSS, IDC_HAND, IDC_IBEAM, IDC_NO,
        IDC_SIZEALL, IDC_SIZENESW, IDC_SIZENS, IDC_SIZENWSE, IDC_SIZEWE, IDC_WAIT,
    };
    let matches = |id| unsafe { LoadCursorW(None, id).map(|c| c == h).unwrap_or(false) };
    if matches(IDC_IBEAM) {
        "text".to_string()
    } else if matches(IDC_HAND) {
        "pointer".to_string()
    } else if matches(IDC_WAIT) {
        "wait".to_string()
    } else if matches(IDC_APPSTARTING) {
        "progress".to_string()
    } else if matches(IDC_CROSS) {
        "crosshair".to_string()
    } else if matches(IDC_SIZEWE) {
        "ew-resize".to_string()
    } else if matches(IDC_SIZENS) {
        "ns-resize".to_string()
    } else if matches(IDC_SIZENWSE) {
        "nwse-resize".to_string()
    } else if matches(IDC_SIZENESW) {
        "nesw-resize".to_string()
    } else if matches(IDC_SIZEALL) {
        "move".to_string()
    } else if matches(IDC_NO) {
        "not-allowed".to_string()
    } else if matches(IDC_ARROW) {
        "default".to_string()
    } else {
        "default".to_string()
    }
}

#[cfg(windows)]
pub(super) fn read_cursor_info_win32() -> Option<(bool, isize, String)> {
    use windows::Win32::UI::WindowsAndMessaging::{GetCursorInfo, CURSORINFO, CURSOR_SHOWING};
    let mut ci = CURSORINFO {
        cbSize: std::mem::size_of::<CURSORINFO>() as u32,
        ..Default::default()
    };
    unsafe {
        if GetCursorInfo(&mut ci).is_err() {
            return None;
        }
        let showing = (ci.flags.0 & CURSOR_SHOWING.0) != 0;
        let shape = if showing {
            map_hcursor_to_shape(ci.hCursor)
        } else {
            "default".to_string()
        };
        Some((showing, ci.hCursor.0 as isize, shape))
    }
}

#[cfg(windows)]
pub(super) fn read_cursor_shape() -> String {
    read_cursor_info_win32()
        .map(|(_, _, shape)| shape)
        .unwrap_or_else(|| "default".to_string())
}

/// Reconstructs straight RGBA from two 32bpp DIBs where `DrawIconEx` drew onto
/// all-black `(0,0,0)` vs all-white `(255,255,255)` backgrounds, recovering
/// exact partial alpha, opaque black mask pixels (where GDI leaves alpha=0),
/// and monochrome XOR inversion.
pub(super) fn rgba_from_dual_dib_bgra(
    width: u32,
    height: u32,
    black_bgra: &[u8],
    white_bgra: &[u8],
) -> Vec<u8> {
    let pixel_count = (width as usize).saturating_mul(height as usize);
    let mut rgba = vec![0u8; pixel_count * 4];
    if black_bgra.len() < pixel_count * 4 || white_bgra.len() < pixel_count * 4 {
        return rgba;
    }
    for i in 0..pixel_count {
        let idx = i * 4;
        let bb = black_bgra[idx];
        let bg = black_bgra[idx + 1];
        let br = black_bgra[idx + 2];
        let wb = white_bgra[idx];
        let wg = white_bgra[idx + 1];
        let wr = white_bgra[idx + 2];

        // On an inverted XOR pixel, white-bg output is darker than black-bg output.
        if wr < br && wg < bg && wb < bb && (br - wr) > 128 {
            rgba[idx] = 28;
            rgba[idx + 1] = 28;
            rgba[idx + 2] = 28;
            rgba[idx + 3] = 220;
            continue;
        }

        let diff_r = i32::from(wr) - i32::from(br);
        let diff_g = i32::from(wg) - i32::from(bg);
        let diff_b = i32::from(wb) - i32::from(bb);
        let alpha_i = (255 - ((diff_r + diff_g + diff_b) / 3)).clamp(0, 255);
        let a = alpha_i as u8;
        if a == 0 {
            continue;
        }
        let unpremul = |c: u8| -> u8 {
            if a == 255 {
                c
            } else {
                ((u16::from(c) * 255 + u16::from(a) / 2) / u16::from(a)).min(255) as u8
            }
        };
        rgba[idx] = unpremul(br);
        rgba[idx + 1] = unpremul(bg);
        rgba[idx + 2] = unpremul(bb);
        rgba[idx + 3] = a;
    }
    rgba
}

#[cfg(windows)]
pub(super) fn capture_hcursor_frames_win32(hcursor_raw: isize) -> Option<Vec<CursorImagePayload>> {
    use std::ffi::c_void;
    use windows::Win32::Graphics::Gdi::{
        CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GetDC, GetDIBits, GetObjectW,
        ReleaseDC, SelectObject, BITMAP, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS,
        HBITMAP, HBRUSH, HDC, HGDIOBJ,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        CopyIcon, DestroyIcon, DrawIconEx, GetIconInfo, GetSystemMetrics, DI_NORMAL, HICON,
        ICONINFO, SM_CXCURSOR, SM_CYCURSOR,
    };

    if hcursor_raw == 0 {
        return None;
    }

    struct OwnedIcon(HICON);
    impl Drop for OwnedIcon {
        fn drop(&mut self) {
            if !self.0.is_invalid() {
                unsafe {
                    let _ = DestroyIcon(self.0);
                }
            }
        }
    }
    struct IconBitmaps(ICONINFO);
    impl Drop for IconBitmaps {
        fn drop(&mut self) {
            unsafe {
                if !self.0.hbmColor.is_invalid() {
                    let _ = DeleteObject(HGDIOBJ(self.0.hbmColor.0));
                }
                if !self.0.hbmMask.is_invalid() {
                    let _ = DeleteObject(HGDIOBJ(self.0.hbmMask.0));
                }
            }
        }
    }
    struct ScreenDc(HDC);
    impl Drop for ScreenDc {
        fn drop(&mut self) {
            if !self.0.is_invalid() {
                unsafe {
                    let _ = ReleaseDC(None, self.0);
                }
            }
        }
    }
    struct OwnedDc(HDC);
    impl Drop for OwnedDc {
        fn drop(&mut self) {
            if !self.0.is_invalid() {
                unsafe {
                    let _ = DeleteDC(self.0);
                }
            }
        }
    }
    struct OwnedBitmap(HBITMAP);
    impl Drop for OwnedBitmap {
        fn drop(&mut self) {
            if !self.0.is_invalid() {
                unsafe {
                    let _ = DeleteObject(HGDIOBJ(self.0 .0));
                }
            }
        }
    }

    unsafe {
        let orig = HICON(hcursor_raw as *mut c_void);
        let mut raw_info = ICONINFO::default();
        let copied = CopyIcon(orig).ok().map(OwnedIcon);
        let info_handle = if GetIconInfo(orig, &mut raw_info).is_ok() {
            Some(orig)
        } else if let Some(ref copy) = copied {
            if GetIconInfo(copy.0, &mut raw_info).is_ok() {
                Some(copy.0)
            } else {
                None
            }
        } else {
            None
        };
        let _ = info_handle?;
        let guard = IconBitmaps(raw_info);
        let has_color = !guard.0.hbmColor.is_invalid();
        let target_bm: HBITMAP = if has_color {
            guard.0.hbmColor
        } else {
            guard.0.hbmMask
        };
        let (raw_w, height) = if !target_bm.is_invalid() {
            let mut bm = BITMAP::default();
            if GetObjectW(
                HGDIOBJ(target_bm.0),
                std::mem::size_of::<BITMAP>() as i32,
                Some(&mut bm as *mut BITMAP as *mut c_void),
            ) != 0
            {
                let w = bm.bmWidth.max(0) as u32;
                let h = bm.bmHeight.unsigned_abs();
                let logical_h = if has_color { h } else { h / 2 };
                (w, logical_h)
            } else {
                (0, 0)
            }
        } else {
            (0, 0)
        };
        let (raw_w, height) = if raw_w == 0 || height == 0 || raw_w > 512 || height > 512 {
            let cw = GetSystemMetrics(SM_CXCURSOR).clamp(16, 128) as u32;
            let ch = GetSystemMetrics(SM_CYCURSOR).clamp(16, 128) as u32;
            (cw, ch)
        } else {
            (raw_w, height)
        };

        let screen_dc = ScreenDc(GetDC(None));
        if screen_dc.0.is_invalid() {
            return None;
        }
        let mem_dc = OwnedDc(CreateCompatibleDC(screen_dc.0));
        if mem_dc.0.is_invalid() {
            return None;
        }

        let create_dib = |bits_ptr: *mut *mut c_void| -> Option<OwnedBitmap> {
            let mut bmi = BITMAPINFO::default();
            bmi.bmiHeader = BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: raw_w as i32,
                biHeight: -(height as i32),
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            };
            let hbm =
                CreateDIBSection(screen_dc.0, &bmi, DIB_RGB_COLORS, bits_ptr, None, 0).ok()?;
            if hbm.is_invalid() || (*bits_ptr).is_null() {
                if !hbm.is_invalid() {
                    let _ = DeleteObject(HGDIOBJ(hbm.0));
                }
                return None;
            }
            Some(OwnedBitmap(hbm))
        };

        let byte_len = (raw_w as usize) * (height as usize) * 4;
        let mut black_ptr: *mut c_void = std::ptr::null_mut();
        let mut white_ptr: *mut c_void = std::ptr::null_mut();
        let dib_pair = create_dib(&mut black_ptr).zip(create_dib(&mut white_ptr));

        if let Some((black_bm, white_bm)) = dib_pair {
            let mut frames = Vec::new();
            let draw_step = |step: u32| -> Option<CursorImagePayload> {
                std::ptr::write_bytes(black_ptr.cast::<u8>(), 0x00, byte_len);
                let old_black = SelectObject(mem_dc.0, HGDIOBJ(black_bm.0 .0));
                let ok_black = DrawIconEx(
                    mem_dc.0,
                    0,
                    0,
                    orig,
                    raw_w as i32,
                    height as i32,
                    step,
                    HBRUSH::default(),
                    DI_NORMAL,
                )
                .is_ok();
                SelectObject(mem_dc.0, old_black);
                if !ok_black {
                    return None;
                }

                std::ptr::write_bytes(white_ptr.cast::<u8>(), 0xFF, byte_len);
                let old_white = SelectObject(mem_dc.0, HGDIOBJ(white_bm.0 .0));
                let ok_white = DrawIconEx(
                    mem_dc.0,
                    0,
                    0,
                    orig,
                    raw_w as i32,
                    height as i32,
                    step,
                    HBRUSH::default(),
                    DI_NORMAL,
                )
                .is_ok();
                SelectObject(mem_dc.0, old_white);
                if !ok_white {
                    return None;
                }

                let black_slice = std::slice::from_raw_parts(black_ptr.cast::<u8>(), byte_len);
                let white_slice = std::slice::from_raw_parts(white_ptr.cast::<u8>(), byte_len);
                let rgba = rgba_from_dual_dib_bgra(raw_w, height, black_slice, white_slice);
                let (final_w, final_h, hot_x, hot_y, final_rgba) =
                    clamp_cursor_bitmap(raw_w, height, guard.0.xHotspot, guard.0.yHotspot, rgba);
                encode_cursor_png_with_hash(final_w, final_h, hot_x, hot_y, &final_rgba).ok()
            };

            if let Some(frame0) = draw_step(0) {
                let first_id = frame0.image_id.clone();
                frames.push(frame0);
                let mut distinct_seen = false;
                for step in 1..MAX_CURSOR_ANIM_FRAMES {
                    let Some(frame) = draw_step(step) else {
                        break;
                    };
                    if frame.image_id != first_id {
                        distinct_seen = true;
                    } else if !distinct_seen && step >= 3 {
                        // Static cursors ignore `istepIfAniCur` in DrawIconEx and repeat frame 0 identically.
                        break;
                    }
                    frames.push(frame);
                }
                if !distinct_seen {
                    frames.truncate(1);
                }
                if !frames.is_empty() {
                    return Some(frames);
                }
            }
        }

        // Fallback to single static GetIconInfo DIB extraction if DrawIconEx fails.
        if target_bm.is_invalid() {
            return None;
        }
        let read_bgra = |hbm: HBITMAP, w: u32, h: u32| -> Option<Vec<u8>> {
            let mut bmi = BITMAPINFO::default();
            bmi.bmiHeader = BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: w as i32,
                biHeight: -(h as i32),
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            };
            let mut buf = vec![0u8; (w as usize) * (h as usize) * 4];
            let lines = GetDIBits(
                screen_dc.0,
                hbm,
                0,
                h,
                Some(buf.as_mut_ptr() as *mut c_void),
                &mut bmi,
                DIB_RGB_COLORS,
            );
            if lines <= 0 {
                None
            } else {
                Some(buf)
            }
        };

        let rgba = if has_color {
            let color = read_bgra(guard.0.hbmColor, raw_w, height)?;
            let mask = if !guard.0.hbmMask.is_invalid() {
                read_bgra(guard.0.hbmMask, raw_w, height)
            } else {
                None
            };
            rgba_from_color_and_mask(raw_w, height, &color, mask.as_deref())
        } else {
            let mask = read_bgra(guard.0.hbmMask, raw_w, height * 2)?;
            rgba_from_monochrome_mask(raw_w, height, &mask)
        };

        let (final_w, final_h, hot_x, hot_y, final_rgba) =
            clamp_cursor_bitmap(raw_w, height, guard.0.xHotspot, guard.0.yHotspot, rgba);
        encode_cursor_png_with_hash(final_w, final_h, hot_x, hot_y, &final_rgba)
            .ok()
            .map(|frame| vec![frame])
    }
}
