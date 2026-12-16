use crate::chat_file_sources::{
    cancel_hash, hex, validate_file_size, ChatSource, HASH_OPTIONAL_BYTES,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use ring::digest::{Context, SHA256};
use serde::Serialize;
use std::{
    collections::HashMap,
    fs::{self, File, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
    sync::{atomic::AtomicBool, Arc, Mutex},
};
use tauri::State;

const CHUNK: usize = 256 * 1024;
const MAX_IPC_BATCH: usize = 4 * 1024 * 1024;
#[derive(Default)]
pub struct ChatFileState {
    pub(crate) sources: Mutex<HashMap<String, ChatSource>>,
    pub(crate) hash_jobs: Mutex<HashMap<String, Arc<AtomicBool>>>,
    pub(crate) open_sources: Mutex<HashMap<String, (Arc<File>, u64)>>,
    downloads: Mutex<HashMap<String, Download>>,
    completed: Mutex<HashMap<String, PathBuf>>,
    pub(crate) clipboard_sources: Mutex<HashMap<String, PathBuf>>,
}

impl Drop for ChatFileState {
    fn drop(&mut self) {
        if let Ok(mut sources) = self.clipboard_sources.lock() {
            for (_, path) in sources.drain() {
                let _ = fs::remove_file(path);
            }
        }
    }
}

/// `check` hashes bytes as they arrive, so finishing never reads the whole file again.
/// It is absent for large offers whose author skipped the SHA-256.
struct Download {
    temp: PathBuf,
    destination: PathBuf,
    file: File,
    size: u64,
    written: u64,
    check: Option<(Context, String)>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileInfo {
    pub(crate) id: String,
    name: String,
    path: String,
    size: u64,
    hash: String,
    is_image: bool,
}

pub(crate) fn random_id() -> Result<String, String> {
    let mut bytes = [0u8; 16];
    getrandom::getrandom(&mut bytes).map_err(|e| e.to_string())?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

fn safe_name(name: &str) -> Result<&str, String> {
    if name.is_empty()
        || name.len() > 180
        || name == "."
        || name == ".."
        || name
            .chars()
            .any(|c| c.is_control() || "\\/:*?\"<>|".contains(c))
    {
        return Err("Invalid file name".into());
    }
    Ok(name)
}

impl FileInfo {
    pub(crate) fn new(id: String, path: &Path, size: u64, hash: String) -> Result<Self, String> {
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or("Invalid file name")?
            .to_owned();
        let extension = path
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        Ok(Self {
            id,
            name,
            path: path.to_string_lossy().into_owned(),
            size,
            hash,
            is_image: matches!(
                extension.as_str(),
                "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp"
            ),
        })
    }
}

#[tauri::command]
pub async fn pick_chat_file(state: State<'_, ChatFileState>) -> Result<Option<FileInfo>, String> {
    let path = tauri::async_runtime::spawn_blocking(|| {
        crate::file_dialog::run(|| rfd::FileDialog::new().pick_file())
    })
    .await
    .map_err(|e| e.to_string())?;
    let Some(path) = path else { return Ok(None) };
    let source = tauri::async_runtime::spawn_blocking(move || ChatSource::open(path))
        .await
        .map_err(|e| e.to_string())??;
    add_source(&state, source).map(Some)
}

#[tauri::command]
pub async fn read_chat_file_chunk(
    state: State<'_, ChatFileState>,
    id: String,
    offset: u64,
    length: Option<usize>,
) -> Result<String, String> {
    read_source_chunk(&state, &id, offset, length)
        .await
        .map(|bytes| STANDARD.encode(bytes))
}

#[tauri::command]
pub async fn read_chat_file_bytes(
    state: State<'_, ChatFileState>,
    id: String,
    offset: u64,
    length: Option<usize>,
) -> Result<tauri::ipc::Response, String> {
    read_source_bytes(&state, &id, offset, length, MAX_IPC_BATCH)
        .await
        .map(tauri::ipc::Response::new)
}

async fn read_source_chunk(
    state: &ChatFileState,
    id: &str,
    offset: u64,
    length: Option<usize>,
) -> Result<Vec<u8>, String> {
    read_source_bytes(state, id, offset, length, CHUNK).await
}

async fn read_source_bytes(
    state: &ChatFileState,
    id: &str,
    offset: u64,
    length: Option<usize>,
    max_chunk: usize,
) -> Result<Vec<u8>, String> {
    let length = length.unwrap_or(CHUNK);
    if length == 0 || length > max_chunk {
        return Err("Invalid chunk size".into());
    }
    let cached = state
        .open_sources
        .lock()
        .map_err(|e| e.to_string())?
        .get(id)
        .cloned();
    let (file, size) = if let Some(entry) = cached {
        entry
    } else {
        let path = state
            .sources
            .lock()
            .map_err(|e| e.to_string())?
            .get(id)
            .map(|source| source.path.clone())
            .ok_or("Source unavailable")?;
        let (file, size) =
            tauri::async_runtime::spawn_blocking(move || -> Result<(Arc<File>, u64), String> {
                let file = File::open(path).map_err(|e| e.to_string())?;
                let size = file.metadata().map_err(|e| e.to_string())?.len();
                validate_file_size(size)?;
                Ok((Arc::new(file), size))
            })
            .await
            .map_err(|e| e.to_string())??;
        let mut open = state.open_sources.lock().map_err(|e| e.to_string())?;
        if open.len() >= 32 {
            open.clear();
        }
        open.insert(id.to_owned(), (file.clone(), size));
        (file, size)
    };
    if offset > size {
        return Err("Invalid source offset".into());
    }
    let to_read = (length as u64).min(size - offset) as usize;
    tauri::async_runtime::spawn_blocking(move || {
        let mut buffer = vec![0u8; to_read];
        #[cfg(windows)]
        {
            use std::os::windows::fs::FileExt;
            let mut read = 0usize;
            while read < to_read {
                let n = file
                    .seek_read(&mut buffer[read..], offset + read as u64)
                    .map_err(|e| e.to_string())?;
                if n == 0 {
                    return Err("Unexpected end of source file".into());
                }
                read += n;
            }
        }
        #[cfg(not(windows))]
        {
            let mut handle = file.try_clone().map_err(|e| e.to_string())?;
            handle
                .seek(SeekFrom::Start(offset))
                .map_err(|e| e.to_string())?;
            handle.read_exact(&mut buffer).map_err(|e| e.to_string())?;
        }
        Ok(buffer)
    })
    .await
    .map_err(|e| e.to_string())?
}

pub(crate) fn open_direct_source(
    state: &ChatFileState,
    id: &str,
    size: u64,
) -> Result<File, String> {
    let path = state
        .sources
        .lock()
        .map_err(|e| e.to_string())?
        .get(id)
        .map(|source| source.path.clone())
        .ok_or("Source unavailable")?;
    let file = File::open(path).map_err(|e| e.to_string())?;
    let metadata = file.metadata().map_err(|e| e.to_string())?;
    validate_file_size(size)?;
    if !metadata.is_file() || metadata.len() != size {
        return Err("Source size changed".into());
    }
    Ok(file)
}

pub(crate) fn validate_direct_download(
    state: &ChatFileState,
    id: &str,
    size: u64,
) -> Result<(), String> {
    let downloads = state.downloads.lock().map_err(|e| e.to_string())?;
    let download = downloads.get(id).ok_or("Download unavailable")?;
    if download.written != 0 || download.size != size {
        return Err("Invalid direct download".into());
    }
    Ok(())
}

fn download_check(hash: &str, size: u64) -> Result<Option<(Context, String)>, String> {
    if hash.is_empty() && size >= HASH_OPTIONAL_BYTES {
        return Ok(None);
    }
    if hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("Invalid file metadata".into());
    }
    Ok(Some((Context::new(&SHA256), hash.to_owned())))
}

#[tauri::command]
pub async fn choose_chat_download(
    state: State<'_, ChatFileState>,
    id: String,
    name: String,
    size: u64,
    hash: String,
    save_as: bool,
) -> Result<bool, String> {
    safe_name(&name)?;
    validate_file_size(size)?;
    let check = download_check(&hash, size)?;
    let destination =
        tauri::async_runtime::spawn_blocking(move || -> Result<Option<PathBuf>, String> {
            if save_as {
                return Ok(crate::file_dialog::run(|| {
                    rfd::FileDialog::new().set_file_name(&name).save_file()
                }));
            }
            let dir = dirs::download_dir()
                .ok_or("Downloads folder unavailable")?
                .join("P2Sharer Downloads");
            fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            let source = Path::new(&name);
            let stem = source
                .file_stem()
                .and_then(|v| v.to_str())
                .unwrap_or("file");
            let ext = source.extension().and_then(|v| v.to_str()).unwrap_or("");
            for index in 0..10000 {
                let candidate = if index == 0 {
                    dir.join(&name)
                } else if ext.is_empty() {
                    dir.join(format!("{stem} ({index})"))
                } else {
                    dir.join(format!("{stem} ({index}).{ext}"))
                };
                if !candidate.exists() {
                    return Ok(Some(candidate));
                }
            }
            Err("No available download name".into())
        })
        .await
        .map_err(|e| e.to_string())??;
    let Some(destination) = destination else {
        return Ok(false);
    };
    let temp = destination.with_extension(format!("p2sharer-{}.part", random_id()?));
    let file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp)
        .map_err(|e| e.to_string())?;
    state.downloads.lock().map_err(|e| e.to_string())?.insert(
        id,
        Download {
            temp,
            destination,
            file,
            size,
            written: 0,
            check,
        },
    );
    Ok(true)
}

#[tauri::command]
pub async fn write_chat_download_chunk(
    state: State<'_, ChatFileState>,
    id: String,
    offset: u64,
    data: String,
) -> Result<u64, String> {
    let bytes = STANDARD.decode(data).map_err(|e| e.to_string())?;
    write_download_bytes(&state, &id, offset, &bytes)
}

fn download_headers(headers: &tauri::http::HeaderMap) -> Result<(&str, u64), String> {
    let id = headers
        .get("x-chat-download-id")
        .and_then(|value| value.to_str().ok())
        .ok_or("Missing download ID")?;
    if id.is_empty() || id.len() > 80 {
        return Err("Invalid download ID".into());
    }
    let offset = headers
        .get("x-chat-offset")
        .and_then(|value| value.to_str().ok())
        .ok_or("Missing download offset")?;
    if offset.is_empty() || !offset.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err("Invalid download offset".into());
    }
    Ok((id, offset.parse().map_err(|_| "Invalid download offset")?))
}

#[tauri::command]
pub async fn write_chat_download_bytes(
    state: State<'_, ChatFileState>,
    request: tauri::ipc::Request<'_>,
) -> Result<u64, String> {
    let (id, offset) = download_headers(request.headers())?;
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("Expected binary file bytes".into());
    };
    write_download_bytes_limit(&state, id, offset, bytes, MAX_IPC_BATCH)
}

pub(crate) fn write_download_bytes(
    state: &ChatFileState,
    id: &str,
    offset: u64,
    bytes: &[u8],
) -> Result<u64, String> {
    write_download_bytes_limit(state, id, offset, bytes, CHUNK)
}

fn write_download_bytes_limit(
    state: &ChatFileState,
    id: &str,
    offset: u64,
    bytes: &[u8],
    max_chunk: usize,
) -> Result<u64, String> {
    if bytes.is_empty() || bytes.len() > max_chunk {
        return Err("Invalid chunk size".into());
    }
    let mut downloads = state.downloads.lock().map_err(|e| e.to_string())?;
    let download = downloads.get_mut(id).ok_or("Download unavailable")?;
    if offset != download.written
        || offset
            .checked_add(bytes.len() as u64)
            .is_none_or(|end| end > download.size)
    {
        return Err("Invalid chunk offset".into());
    }
    download.file.write_all(bytes).map_err(|e| e.to_string())?;
    if let Some((context, _)) = &mut download.check {
        context.update(bytes);
    }
    download.written += bytes.len() as u64;
    Ok(download.written)
}

/// Moves a fully written download to its destination once its bytes match the offer.
fn finish_download(download: Download) -> Result<PathBuf, String> {
    let Download {
        temp,
        destination,
        file,
        size,
        written,
        check,
    } = download;
    drop(file);
    let reject = |reason: &str| {
        let _ = fs::remove_file(&temp);
        Err(reason.to_owned())
    };
    if written != size {
        return reject("Incomplete download");
    }
    if check.is_some_and(|(context, expected)| hex(context.finish().as_ref()) != expected) {
        return reject("File signature mismatch");
    }
    if destination.exists() {
        return reject("Destination already exists");
    }
    fs::rename(&temp, &destination).map_err(|e| e.to_string())?;
    Ok(destination)
}

#[tauri::command]
pub async fn finish_chat_download(
    state: State<'_, ChatFileState>,
    id: String,
) -> Result<String, String> {
    let download = state
        .downloads
        .lock()
        .map_err(|e| e.to_string())?
        .remove(&id)
        .ok_or("Download unavailable")?;
    let destination = tauri::async_runtime::spawn_blocking(move || finish_download(download))
        .await
        .map_err(|e| e.to_string())??;
    state
        .completed
        .lock()
        .map_err(|e| e.to_string())?
        .insert(id, destination.clone());
    Ok(destination.to_string_lossy().into_owned())
}

#[tauri::command]
pub fn cancel_chat_download(state: State<'_, ChatFileState>, id: String) {
    if let Ok(mut downloads) = state.downloads.lock() {
        if let Some(download) = downloads.remove(&id) {
            drop(download.file);
            let _ = fs::remove_file(download.temp);
        }
    }
}

#[tauri::command]
pub async fn read_chat_image_preview(
    state: State<'_, ChatFileState>,
    id: String,
) -> Result<String, String> {
    let path = state
        .completed
        .lock()
        .map_err(|e| e.to_string())?
        .get(&id)
        .cloned()
        .or_else(|| {
            state
                .sources
                .lock()
                .ok()?
                .get(&id)
                .map(|source| source.path.clone())
        })
        .ok_or("Image unavailable")?;
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = fs::read(path).map_err(|e| e.to_string())?;
        if bytes.len() > 16 * 1024 * 1024 || image::guess_format(&bytes).is_err() {
            return Err("Invalid image preview".into());
        }
        Ok(STANDARD.encode(bytes))
    })
    .await
    .map_err(|e| e.to_string())?
}

fn add_source(state: &ChatFileState, source: ChatSource) -> Result<FileInfo, String> {
    let id = random_id()?;
    let info = source.info(id.clone())?;
    state
        .sources
        .lock()
        .map_err(|e| e.to_string())?
        .insert(id, source);
    Ok(info)
}

pub(crate) fn register_source(state: &ChatFileState, path: PathBuf) -> Result<FileInfo, String> {
    add_source(state, ChatSource::open(path)?)
}

#[tauri::command]
pub async fn import_chat_files(
    state: State<'_, ChatFileState>,
    paths: Vec<String>,
) -> Result<Vec<FileInfo>, String> {
    if paths.is_empty() || paths.len() > 32 {
        return Err("Select between 1 and 32 files".into());
    }
    let sources = tauri::async_runtime::spawn_blocking(move || {
        paths
            .into_iter()
            .map(|path| ChatSource::open(PathBuf::from(path)))
            .collect::<Result<Vec<_>, String>>()
    })
    .await
    .map_err(|e| e.to_string())??;
    sources
        .into_iter()
        .map(|source| add_source(&state, source))
        .collect()
}

pub(crate) fn discard_source(state: &ChatFileState, id: &str) {
    cancel_hash(state, id);
    if let Ok(mut open) = state.open_sources.lock() {
        open.remove(id);
    }
    if let Ok(mut sources) = state.sources.lock() {
        sources.remove(id);
    }
    if let Ok(mut sources) = state.clipboard_sources.lock() {
        if let Some(path) = sources.remove(id) {
            let _ = fs::remove_file(path);
        }
    }
}

#[tauri::command]
pub fn discard_chat_file(state: State<'_, ChatFileState>, id: String) {
    discard_source(&state, &id);
}

#[tauri::command]
pub fn reveal_chat_download(state: State<'_, ChatFileState>, id: String) -> Result<(), String> {
    let path = state
        .completed
        .lock()
        .map_err(|e| e.to_string())?
        .get(&id)
        .cloned()
        .ok_or("Download unavailable")?;
    if !path.is_file() {
        return Err("Downloaded file is no longer available".into());
    }
    std::process::Command::new("explorer.exe")
        .arg("/select,")
        .arg(path)
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_sizes_above_two_gib_preserve_javascript_integer_precision() {
        for size in [
            0,
            2 * 1024 * 1024 * 1024 + 1,
            5 * 1024 * 1024 * 1024,
            crate::chat_file_sources::MAX_SAFE_FILE_SIZE,
        ] {
            assert!(validate_file_size(size).is_ok());
        }
        assert!(validate_file_size(crate::chat_file_sources::MAX_SAFE_FILE_SIZE + 1).is_err());
        assert!(validate_file_size(u64::MAX).is_err());
    }

    #[tokio::test]
    async fn binary_source_reads_are_bounded_and_preserve_exact_bytes() {
        let state = ChatFileState::default();
        let path = std::env::temp_dir().join(format!("p2sharer-binary-{}", random_id().unwrap()));
        let bytes: Vec<u8> = (0..CHUNK + 7).map(|index| (index % 251) as u8).collect();
        fs::write(&path, &bytes).unwrap();
        let info = register_source(&state, path.clone()).unwrap();
        assert_eq!(
            read_source_chunk(&state, &info.id, 0, Some(CHUNK))
                .await
                .unwrap(),
            bytes[..CHUNK]
        );
        assert_eq!(
            read_source_chunk(&state, &info.id, CHUNK as u64, Some(CHUNK))
                .await
                .unwrap(),
            bytes[CHUNK..]
        );
        assert!(read_source_chunk(&state, &info.id, 0, Some(CHUNK + 1))
            .await
            .is_err());
        assert!(read_source_chunk(&state, &info.id, 0, Some(0))
            .await
            .is_err());
        assert!(
            read_source_chunk(&state, &info.id, bytes.len() as u64 + 1, Some(1))
                .await
                .is_err()
        );
        assert!(read_source_chunk(&state, "unknown", 0, Some(1))
            .await
            .is_err());
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn binary_download_headers_require_a_bounded_id_and_unsigned_offset() {
        let mut headers = tauri::http::HeaderMap::new();
        assert!(download_headers(&headers).is_err());
        headers.insert("x-chat-download-id", "request".parse().unwrap());
        for offset in ["", "-1", "+1", "1.5", "18446744073709551616"] {
            headers.insert("x-chat-offset", offset.parse().unwrap());
            assert!(download_headers(&headers).is_err());
        }
        headers.insert("x-chat-offset", "0".parse().unwrap());
        assert_eq!(download_headers(&headers).unwrap(), ("request", 0));
        headers.insert("x-chat-download-id", "a".repeat(81).parse().unwrap());
        assert!(download_headers(&headers).is_err());
    }

    #[test]
    fn binary_download_writes_share_one_handle_and_reject_invalid_ranges() {
        let state = ChatFileState::default();
        let path = std::env::temp_dir().join(format!("p2sharer-write-{}", random_id().unwrap()));
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .unwrap();
        state.downloads.lock().unwrap().insert(
            "request".into(),
            Download {
                temp: path.clone(),
                destination: path.with_extension("complete"),
                file,
                size: (CHUNK + 3) as u64,
                written: 0,
                check: None,
            },
        );
        assert!(write_download_bytes(&state, "unknown", 0, &[1]).is_err());
        assert!(write_download_bytes(&state, "request", 0, &[]).is_err());
        assert!(write_download_bytes(&state, "request", 0, &vec![0; CHUNK + 1]).is_err());
        assert!(write_download_bytes(&state, "request", 1, &[1]).is_err());
        assert!(write_download_bytes(&state, "request", u64::MAX, &[1]).is_err());
        assert_eq!(
            write_download_bytes(&state, "request", 0, &vec![0x42; CHUNK]).unwrap(),
            CHUNK as u64
        );
        assert!(write_download_bytes(&state, "request", CHUNK as u64, &[1, 2, 3, 4]).is_err());
        assert_eq!(
            write_download_bytes(&state, "request", CHUNK as u64, &[1, 2, 3]).unwrap(),
            (CHUNK + 3) as u64
        );
        drop(state.downloads.lock().unwrap().remove("request").unwrap());
        let bytes = fs::read(&path).unwrap();
        assert_eq!(&bytes[..CHUNK], &vec![0x42; CHUNK]);
        assert_eq!(&bytes[CHUNK..], &[1, 2, 3]);
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn discarding_an_original_source_preserves_the_file() {
        let state = ChatFileState::default();
        let path = std::env::temp_dir().join(format!("p2sharer-original-{}", random_id().unwrap()));
        fs::write(&path, b"original").unwrap();
        let info = register_source(&state, path.clone()).unwrap();
        assert_eq!(info.size, 8);
        assert_eq!(
            state
                .sources
                .lock()
                .unwrap()
                .get(&info.id)
                .map(|source| &source.path),
            Some(&path)
        );
        discard_source(&state, &info.id);
        assert!(state.sources.lock().unwrap().is_empty());
        assert_eq!(fs::read(&path).unwrap(), b"original");
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn discarding_a_clipboard_source_removes_only_its_snapshot() {
        let state = ChatFileState::default();
        let path =
            std::env::temp_dir().join(format!("p2sharer-clipboard-{}.png", random_id().unwrap()));
        image::RgbaImage::from_pixel(2, 2, image::Rgba([255, 0, 0, 255]))
            .save(&path)
            .unwrap();
        let info = register_source(&state, path.clone()).unwrap();
        assert!(info.is_image);
        state
            .clipboard_sources
            .lock()
            .unwrap()
            .insert(info.id.clone(), path.clone());
        discard_source(&state, &info.id);
        discard_source(&state, &info.id);
        assert!(!path.exists());
        assert!(state.sources.lock().unwrap().is_empty());
        assert!(state.clipboard_sources.lock().unwrap().is_empty());
    }

    #[test]
    fn rejects_directory_sources() {
        assert!(register_source(&ChatFileState::default(), std::env::temp_dir()).is_err());
    }

    #[test]
    fn rejects_unsafe_download_names() {
        for name in ["../escape", "a/b", "a\\b", "NUL:txt", "", ".", ".."] {
            assert!(safe_name(name).is_err());
        }
        assert!(safe_name("photo (1).png").is_ok());
    }

    #[test]
    fn only_large_offers_may_omit_the_hash() {
        assert!(download_check(&"a".repeat(64), 1).unwrap().is_some());
        assert!(download_check("", HASH_OPTIONAL_BYTES).unwrap().is_none());
        assert!(download_check("", HASH_OPTIONAL_BYTES - 1).is_err());
        assert!(download_check(&"z".repeat(64), HASH_OPTIONAL_BYTES).is_err());
    }

    #[test]
    fn downloads_hash_the_bytes_as_they_are_written() {
        let state = ChatFileState::default();
        let path = std::env::temp_dir().join(format!("p2sharer-check-{}", random_id().unwrap()));
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .unwrap();
        let expected = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
        state.downloads.lock().unwrap().insert(
            "request".into(),
            Download {
                temp: path.clone(),
                destination: path.with_extension("complete"),
                file,
                size: 3,
                written: 0,
                check: download_check(expected, 3).unwrap(),
            },
        );
        write_download_bytes(&state, "request", 0, b"a").unwrap();
        write_download_bytes(&state, "request", 1, b"bc").unwrap();
        let download = state.downloads.lock().unwrap().remove("request").unwrap();
        assert!(finish_download(download).unwrap().exists());
        fs::remove_file(path.with_extension("complete")).unwrap();
    }
}
