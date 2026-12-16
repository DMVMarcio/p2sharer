//! Clipboard exchange with chat: pasted files, image snapshots, original GIFs and image copy.
use crate::chat_files::{discard_source, random_id, register_source, ChatFileState, FileInfo};
use base64::{engine::general_purpose::STANDARD, Engine};
use std::{
    fs,
    path::{Path, PathBuf},
};
use tauri::State;

const MAX_CLIPBOARD_GIF: usize = 16 * 1024 * 1024;

pub fn chat_clipboard_dir() -> Option<PathBuf> {
    dirs::data_local_dir().map(|dir| dir.join("P2Sharer").join("chat-clipboard"))
}

pub fn sweep_chat_clipboard_dir(dir: &Path) -> usize {
    if !dir.exists() {
        return 0;
    }
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(_) => return 0,
    };
    let mut removed = 0;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_file() {
            let file_name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
            if file_name.starts_with("clipboard-") {
                if fs::remove_file(&path).is_ok() {
                    removed += 1;
                }
            }
        }
    }
    removed
}

pub fn sweep_chat_clipboard() -> usize {
    if let Some(dir) = chat_clipboard_dir() {
        sweep_chat_clipboard_dir(&dir)
    } else {
        0
    }
}

fn clipboard_gif_bytes(bytes: Vec<u8>) -> Result<Vec<u8>, String> {
    if bytes.len() > MAX_CLIPBOARD_GIF
        || !(bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"))
    {
        return Err("Invalid clipboard GIF".into());
    }
    let dimensions =
        image::ImageReader::with_format(std::io::Cursor::new(&bytes), image::ImageFormat::Gif)
            .into_dimensions()
            .map_err(|_| "Invalid clipboard GIF")?;
    if dimensions.0 == 0 || dimensions.1 == 0 || dimensions.0 > 8192 || dimensions.1 > 8192 {
        return Err("Clipboard image too large".into());
    }
    Ok(bytes)
}

#[cfg(windows)]
fn native_clipboard_gif() -> Option<Vec<u8>> {
    use windows::{
        core::w,
        Win32::{
            Foundation::HGLOBAL,
            System::{
                DataExchange::{
                    CloseClipboard, GetClipboardData, OpenClipboard, RegisterClipboardFormatW,
                },
                Memory::{GlobalLock, GlobalSize, GlobalUnlock},
            },
        },
    };
    unsafe {
        OpenClipboard(None).ok()?;
        struct ClipboardGuard;
        impl Drop for ClipboardGuard {
            fn drop(&mut self) {
                unsafe {
                    let _ = CloseClipboard();
                }
            }
        }
        let _guard = ClipboardGuard;
        for format in [w!("GIF"), w!("image/gif")] {
            let format = RegisterClipboardFormatW(format);
            if format == 0 {
                continue;
            }
            let Ok(handle) = GetClipboardData(format) else {
                continue;
            };
            let handle = HGLOBAL(handle.0);
            let size = GlobalSize(handle);
            if size == 0 || size > MAX_CLIPBOARD_GIF {
                continue;
            }
            let pointer = GlobalLock(handle);
            if pointer.is_null() {
                continue;
            }
            let bytes = std::slice::from_raw_parts(pointer as *const u8, size).to_vec();
            let _ = GlobalUnlock(handle);
            if let Ok(bytes) = clipboard_gif_bytes(bytes) {
                return Some(bytes);
            }
        }
        None
    }
}

#[cfg(not(windows))]
fn native_clipboard_gif() -> Option<Vec<u8>> {
    None
}

#[cfg(windows)]
fn copy_clipboard_gif(bytes: &[u8]) -> Result<(), String> {
    use windows::{
        core::w,
        Win32::{
            Foundation::{GlobalFree, HANDLE},
            System::{
                DataExchange::{
                    CloseClipboard, OpenClipboard, RegisterClipboardFormatW, SetClipboardData,
                },
                Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE},
            },
        },
    };
    unsafe {
        OpenClipboard(None).map_err(|e| e.to_string())?;
        struct ClipboardGuard;
        impl Drop for ClipboardGuard {
            fn drop(&mut self) {
                unsafe {
                    let _ = CloseClipboard();
                }
            }
        }
        let _guard = ClipboardGuard;
        let format = RegisterClipboardFormatW(w!("GIF"));
        if format == 0 {
            return Err("Could not register clipboard GIF".into());
        }
        let handle = GlobalAlloc(GMEM_MOVEABLE, bytes.len()).map_err(|e| e.to_string())?;
        let pointer = GlobalLock(handle);
        if pointer.is_null() {
            let _ = GlobalFree(handle);
            return Err("Could not allocate clipboard GIF".into());
        }
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), pointer as *mut u8, bytes.len());
        let _ = GlobalUnlock(handle);
        if let Err(error) = SetClipboardData(format, HANDLE(handle.0)) {
            let _ = GlobalFree(handle);
            return Err(error.to_string());
        }
        // Windows owns the allocation after SetClipboardData succeeds.
        Ok(())
    }
}

async fn pasted_gif_source(source: &str) -> Result<Vec<u8>, String> {
    if let Some(encoded) = source.strip_prefix("data:image/gif;base64,") {
        if encoded.len() > MAX_CLIPBOARD_GIF * 4 / 3 + 4 {
            return Err("Clipboard image too large".into());
        }
        return clipboard_gif_bytes(
            STANDARD
                .decode(encoded)
                .map_err(|_| "Invalid clipboard GIF")?,
        );
    }
    let url = reqwest::Url::parse(source).map_err(|_| "Invalid clipboard GIF URL")?;
    if !matches!(url.scheme(), "https" | "http")
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("Invalid clipboard GIF URL".into());
    }
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(15))
        .redirect(reqwest::redirect::Policy::limited(3))
        .build()
        .map_err(|e| e.to_string())?;
    let mut response = client
        .get(url)
        .send()
        .await
        .map_err(|e| e.to_string())?
        .error_for_status()
        .map_err(|e| e.to_string())?;
    if response
        .content_length()
        .is_some_and(|length| length > MAX_CLIPBOARD_GIF as u64)
    {
        return Err("Clipboard image too large".into());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|e| e.to_string())? {
        if bytes.len() + chunk.len() > MAX_CLIPBOARD_GIF {
            return Err("Clipboard image too large".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    clipboard_gif_bytes(bytes)
}

#[tauri::command]
pub async fn paste_chat_files(
    state: State<'_, ChatFileState>,
    gif_source: Option<String>,
) -> Result<Vec<FileInfo>, String> {
    let gif = match gif_source {
        Some(source) => Some(pasted_gif_source(&source).await?),
        None => None,
    };
    let sources =
        tauri::async_runtime::spawn_blocking(move || -> Result<Vec<(PathBuf, bool)>, String> {
            let mut clipboard = arboard::Clipboard::new().map_err(|e| e.to_string())?;
            match clipboard.get().file_list() {
                Ok(paths) if !paths.is_empty() => {
                    if paths.len() > 32 {
                        return Err("Select at most 32 files".into());
                    }
                    return Ok(paths.into_iter().map(|path| (path, false)).collect());
                }
                Err(arboard::Error::ContentNotAvailable) | Ok(_) => {}
                Err(error) => return Err(error.to_string()),
            }
            if let Some(bytes) = gif.or_else(native_clipboard_gif) {
                let directory = chat_clipboard_dir().ok_or("Local data folder unavailable")?;
                fs::create_dir_all(&directory).map_err(|e| e.to_string())?;
                let path = directory.join(format!("clipboard-{}.gif", random_id()?));
                if let Err(error) = fs::write(&path, bytes) {
                    let _ = fs::remove_file(&path);
                    return Err(error.to_string());
                }
                return Ok(vec![(path, true)]);
            }
            let pixels = match clipboard.get_image() {
                Ok(pixels) => pixels,
                Err(arboard::Error::ContentNotAvailable) => return Ok(Vec::new()),
                Err(error) => return Err(error.to_string()),
            };
            let width = u32::try_from(pixels.width).map_err(|_| "Image too wide")?;
            let height = u32::try_from(pixels.height).map_err(|_| "Image too tall")?;
            if pixels.bytes.len() > 256 * 1024 * 1024 {
                return Err("Clipboard image too large".into());
            }
            let image = image::RgbaImage::from_raw(width, height, pixels.bytes.into_owned())
                .ok_or("Invalid clipboard image")?;
            let directory = chat_clipboard_dir().ok_or("Local data folder unavailable")?;
            fs::create_dir_all(&directory).map_err(|e| e.to_string())?;
            let path = directory.join(format!("clipboard-{}.png", random_id()?));
            if let Err(error) = image.save_with_format(&path, image::ImageFormat::Png) {
                let _ = fs::remove_file(&path);
                return Err(error.to_string());
            }
            Ok(vec![(path, true)])
        })
        .await
        .map_err(|e| e.to_string())??;
    let mut files = Vec::new();
    for (path, managed) in sources {
        match register_source(&state, path.clone()) {
            Ok(info) => {
                if managed {
                    state
                        .clipboard_sources
                        .lock()
                        .map_err(|e| e.to_string())?
                        .insert(info.id.clone(), path);
                }
                files.push(info);
            }
            Err(error) => {
                if managed {
                    let _ = fs::remove_file(path);
                }
                for info in files {
                    discard_source(&state, &info.id);
                }
                return Err(error);
            }
        }
    }
    Ok(files)
}

fn decode_image_bytes(data_base64: &str) -> Result<(usize, usize, Vec<u8>), String> {
    let base64_str = if let Some(idx) = data_base64.find(";base64,") {
        &data_base64[idx + 8..]
    } else {
        data_base64
    };
    let bytes = STANDARD
        .decode(base64_str.trim())
        .map_err(|e| e.to_string())?;
    if bytes.len() > 64 * 1024 * 1024 {
        return Err("Image too large".into());
    }
    let dynamic_image = image::load_from_memory(&bytes).map_err(|e| e.to_string())?;
    let rgba = dynamic_image.to_rgba8();
    let width = usize::try_from(rgba.width()).map_err(|_| "Image too wide")?;
    let height = usize::try_from(rgba.height()).map_err(|_| "Image too tall")?;
    Ok((width, height, rgba.into_raw()))
}

#[tauri::command]
pub async fn copy_chat_image(data_base64: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (width, height, raw) = decode_image_bytes(&data_base64)?;
        let image_data = arboard::ImageData {
            width,
            height,
            bytes: std::borrow::Cow::Borrowed(&raw),
        };
        let mut clipboard = arboard::Clipboard::new().map_err(|e| e.to_string())?;
        clipboard.set_image(image_data).map_err(|e| e.to_string())?;
        #[cfg(windows)]
        if let Some(encoded) = data_base64.strip_prefix("data:image/gif;base64,") {
            let bytes = clipboard_gif_bytes(STANDARD.decode(encoded).map_err(|e| e.to_string())?)?;
            copy_clipboard_gif(&bytes)?;
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clipboard_gif_keeps_original_encoded_bytes_and_rejects_other_formats() {
        let bytes = STANDARD
            .decode("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==")
            .unwrap();
        assert_eq!(clipboard_gif_bytes(bytes.clone()).unwrap(), bytes);
        assert!(clipboard_gif_bytes(b"not a GIF".to_vec()).is_err());
        assert!(clipboard_gif_bytes(vec![0; MAX_CLIPBOARD_GIF + 1]).is_err());
    }

    #[test]
    fn decodes_image_for_clipboard() {
        let img = image::RgbaImage::from_pixel(3, 4, image::Rgba([10, 20, 30, 255]));
        let mut png_bytes = Vec::new();
        img.write_to(
            &mut std::io::Cursor::new(&mut png_bytes),
            image::ImageFormat::Png,
        )
        .unwrap();
        let encoded = format!("data:image/png;base64,{}", STANDARD.encode(&png_bytes));
        let (w, h, raw) = decode_image_bytes(&encoded).unwrap();
        assert_eq!(w, 3);
        assert_eq!(h, 4);
        assert_eq!(raw.len(), 3 * 4 * 4);
        assert_eq!(&raw[0..4], &[10, 20, 30, 255]);
    }

    #[test]
    fn sweep_chat_clipboard_dir_removes_clipboard_files_and_preserves_others() {
        let temp_dir =
            std::env::temp_dir().join(format!("p2s_test_clip_sweep_{}", random_id().unwrap()));
        fs::create_dir_all(&temp_dir).unwrap();

        let clip1 = temp_dir.join("clipboard-12345.png");
        let clip2 = temp_dir.join("clipboard-67890.gif");
        let other = temp_dir.join("other-file.txt");

        fs::write(&clip1, b"png data").unwrap();
        fs::write(&clip2, b"gif data").unwrap();
        fs::write(&other, b"text data").unwrap();

        assert_eq!(sweep_chat_clipboard_dir(&temp_dir), 2);

        assert!(!clip1.exists());
        assert!(!clip2.exists());
        assert!(other.exists());

        let _ = fs::remove_dir_all(&temp_dir);
    }
}
