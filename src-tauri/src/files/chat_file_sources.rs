//! Local files offered in chat: what was selected, its SHA-256 and whether it changed since.
//!
//! Reading a whole file is expensive (minutes for tens of gigabytes), so it happens at most
//! once, in a cancellable job with progress. Later steps compare size and modification time
//! instead: a file edited without changing either still fails the recipient's SHA-256 check.
use crate::chat_files::{random_id, ChatFileState, FileInfo};
use ring::digest::{Context, SHA256};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    fs::{self, File},
    io::Read,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::sync_channel,
        Arc,
    },
    time::{Duration, Instant, UNIX_EPOCH},
};
use tauri::{ipc::Channel, State};

// File sizes and offsets cross JavaScript IPC as numbers; preserve exact integers.
pub(crate) const MAX_SAFE_FILE_SIZE: u64 = (1 << 53) - 1;
/// Files this small are hashed while they are registered, so they never show a waiting state.
const INLINE_HASH_BYTES: u64 = 16 * 1024 * 1024;
/// Offers from this size up may omit the SHA-256. Mirrors `CHAT_FILE_HASH_OPTIONAL_BYTES`.
pub(crate) const HASH_OPTIONAL_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const HASH_BLOCK: usize = 4 * 1024 * 1024;
const HASH_CANCELLED: &str = "File hash cancelled";

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub(crate) struct ChatSource {
    pub path: PathBuf,
    pub size: u64,
    /// Nanoseconds since the Unix epoch, or zero when the file system does not report it.
    modified: u64,
    /// Lowercase SHA-256, or empty while it was not computed.
    pub hash: String,
}

/// Entries written before 1.9.0 hold only the path.
#[derive(Serialize, Deserialize)]
#[serde(untagged)]
enum StoredSource {
    Source(ChatSource),
    Path(PathBuf),
}

impl ChatSource {
    /// Reads metadata only, except for files small enough to hash right away.
    pub fn open(path: PathBuf) -> Result<Self, String> {
        let (size, modified) = fingerprint(&path)?;
        let hash = if size <= INLINE_HASH_BYTES {
            digest(&path, &AtomicBool::new(false), |_| {})?
        } else {
            String::new()
        };
        Ok(Self {
            path,
            size,
            modified,
            hash,
        })
    }

    pub fn ensure_unchanged(&self) -> Result<(), String> {
        if fingerprint(&self.path)? != (self.size, self.modified) {
            return Err("Source file changed".into());
        }
        Ok(())
    }

    pub fn info(&self, id: String) -> Result<FileInfo, String> {
        FileInfo::new(id, &self.path, self.size, self.hash.clone())
    }
}

pub(crate) fn validate_file_size(size: u64) -> Result<(), String> {
    if size > MAX_SAFE_FILE_SIZE {
        return Err("File size cannot be represented exactly".into());
    }
    Ok(())
}

fn fingerprint(path: &Path) -> Result<(u64, u64), String> {
    let metadata = fs::metadata(path).map_err(|e| e.to_string())?;
    if !metadata.is_file() {
        return Err("Only regular files can be shared".into());
    }
    validate_file_size(metadata.len())?;
    let modified = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |elapsed| elapsed.as_nanos() as u64);
    Ok((metadata.len(), modified))
}

pub(crate) fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn open_sequential(path: &Path) -> std::io::Result<File> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_SEQUENTIAL_SCAN: u32 = 0x0800_0000;
        options.custom_flags(FILE_FLAG_SEQUENTIAL_SCAN);
    }
    options.open(path)
}

/// Hashes a file while a second thread reads ahead, so disk and CPU time overlap.
pub(crate) fn digest(
    path: &Path,
    cancelled: &AtomicBool,
    mut progress: impl FnMut(u64),
) -> Result<String, String> {
    let mut file = open_sequential(path).map_err(|e| e.to_string())?;
    std::thread::scope(|scope| {
        let (filled, blocks) = sync_channel::<std::io::Result<(Vec<u8>, usize)>>(2);
        let (recycle, empty) = sync_channel::<Vec<u8>>(4);
        scope.spawn(move || loop {
            let mut buffer = empty.try_recv().unwrap_or_else(|_| vec![0u8; HASH_BLOCK]);
            let block = file.read(&mut buffer).map(|count| (buffer, count));
            let last = !matches!(&block, Ok((_, count)) if *count > 0);
            // The receiver hangs up when the hash is cancelled.
            if filled.send(block).is_err() || last {
                break;
            }
        });
        let mut context = Context::new(&SHA256);
        let mut hashed = 0u64;
        for block in blocks {
            if cancelled.load(Ordering::Relaxed) {
                return Err(HASH_CANCELLED.into());
            }
            let (buffer, count) = block.map_err(|e| e.to_string())?;
            if count == 0 {
                break;
            }
            context.update(&buffer[..count]);
            hashed += count as u64;
            progress(hashed);
            let _ = recycle.try_send(buffer);
        }
        Ok(hex(context.finish().as_ref()))
    })
}

fn source(state: &ChatFileState, id: &str) -> Result<ChatSource, String> {
    state
        .sources
        .lock()
        .map_err(|e| e.to_string())?
        .get(id)
        .cloned()
        .ok_or_else(|| "Source unavailable".into())
}

/// Computes a selected file's SHA-256 once and keeps it with the source.
#[tauri::command]
pub async fn hash_chat_file(
    state: State<'_, ChatFileState>,
    id: String,
    progress: Channel<u64>,
) -> Result<String, String> {
    let selected = source(&state, &id)?;
    if !selected.hash.is_empty() {
        return Ok(selected.hash);
    }
    let cancelled = Arc::new(AtomicBool::new(false));
    {
        let mut jobs = state.hash_jobs.lock().map_err(|e| e.to_string())?;
        if let Some(previous) = jobs.insert(id.clone(), cancelled.clone()) {
            previous.store(true, Ordering::Relaxed);
        }
    }
    let job = cancelled.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let mut last = Instant::now();
        let hash = digest(&selected.path, &job, |bytes| {
            if last.elapsed() >= Duration::from_millis(150) {
                last = Instant::now();
                let _ = progress.send(bytes);
            }
        })?;
        // A file written while it was read has no single hash to offer.
        selected.ensure_unchanged()?;
        Ok::<_, String>(hash)
    })
    .await
    .map_err(|e| e.to_string())
    .and_then(|result| result);
    if let Ok(mut jobs) = state.hash_jobs.lock() {
        if jobs
            .get(&id)
            .is_some_and(|current| Arc::ptr_eq(current, &cancelled))
        {
            jobs.remove(&id);
        }
    }
    let hash = result?;
    if let Some(selected) = state
        .sources
        .lock()
        .map_err(|e| e.to_string())?
        .get_mut(&id)
    {
        selected.hash = hash.clone();
    }
    Ok(hash)
}

pub(crate) fn cancel_hash(state: &ChatFileState, id: &str) {
    if let Ok(mut jobs) = state.hash_jobs.lock() {
        if let Some(job) = jobs.remove(id) {
            job.store(true, Ordering::Relaxed);
        }
    }
}

#[tauri::command]
pub fn cancel_chat_file_hash(state: State<'_, ChatFileState>, id: String) {
    cancel_hash(&state, &id);
}

/// Confirms that a selected file is still the one that was offered, without reading it.
#[tauri::command]
pub async fn inspect_chat_file(
    state: State<'_, ChatFileState>,
    id: String,
) -> Result<FileInfo, String> {
    if let Ok(mut open) = state.open_sources.lock() {
        open.remove(&id);
    }
    let selected = source(&state, &id)?;
    tauri::async_runtime::spawn_blocking(move || {
        selected.ensure_unchanged()?;
        selected.info(id)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn source_index_path() -> Result<PathBuf, String> {
    let directory = dirs::data_local_dir()
        .ok_or("Local data folder unavailable")?
        .join("P2Sharer");
    fs::create_dir_all(&directory).map_err(|e| e.to_string())?;
    Ok(directory.join("chat-file-sources.json"))
}

fn read_source_index() -> Result<HashMap<String, StoredSource>, String> {
    let path = source_index_path()?;
    if !path.exists() {
        return Ok(HashMap::new());
    }
    let bytes = fs::read(path).map_err(|e| e.to_string())?;
    if bytes.len() > 2_000_000 {
        return Err("Source index is too large".into());
    }
    serde_json::from_slice(&bytes).map_err(|e| e.to_string())
}

fn restore_stored(stored: &StoredSource) -> Result<Option<ChatSource>, String> {
    match stored {
        StoredSource::Source(source) => {
            Ok(source.ensure_unchanged().is_ok().then(|| source.clone()))
        }
        StoredSource::Path(path) if path.exists() => {
            let mut source = ChatSource::open(path.clone())?;
            if source.hash.is_empty() {
                source.hash = digest(path, &AtomicBool::new(false), |_| {})?;
            }
            Ok(Some(source))
        }
        StoredSource::Path(_) => Ok(None),
    }
}

#[tauri::command]
pub async fn remember_chat_file_source(
    state: State<'_, ChatFileState>,
    room_id: String,
    message_id: String,
    source_id: String,
) -> Result<(), String> {
    if room_id.len() > 160 || message_id.len() > 80 {
        return Err("Invalid source reference".into());
    }
    let selected = source(&state, &source_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut index = read_source_index()?;
        index.insert(
            format!("{room_id}:{message_id}"),
            StoredSource::Source(selected),
        );
        let target = source_index_path()?;
        let temp = target.with_extension("tmp");
        fs::write(
            &temp,
            serde_json::to_vec(&index).map_err(|e| e.to_string())?,
        )
        .map_err(|e| e.to_string())?;
        fs::rename(temp, target).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn restore_chat_file_source(
    state: State<'_, ChatFileState>,
    room_id: String,
    message_id: String,
) -> Result<Option<FileInfo>, String> {
    if room_id.len() > 160 || message_id.len() > 80 {
        return Err("Invalid source reference".into());
    }
    let restored = tauri::async_runtime::spawn_blocking(move || {
        match read_source_index()?.get(&format!("{room_id}:{message_id}")) {
            Some(stored) => restore_stored(stored),
            None => Ok(None),
        }
    })
    .await
    .map_err(|e| e.to_string())??;
    let Some(source) = restored else {
        return Ok(None);
    };
    let id = random_id()?;
    let info = source.info(id.clone())?;
    state
        .sources
        .lock()
        .map_err(|e| e.to_string())?
        .insert(id, source);
    Ok(Some(info))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_file(bytes: &[u8]) -> PathBuf {
        let path = std::env::temp_dir().join(format!("p2sharer-source-{}", random_id().unwrap()));
        fs::write(&path, bytes).unwrap();
        path
    }

    #[test]
    fn digest_matches_known_vectors_across_block_boundaries() {
        let path = temp_file(b"abc");
        let hash = digest(&path, &AtomicBool::new(false), |_| {}).unwrap();
        assert_eq!(
            hash,
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        let bytes: Vec<u8> = (0..HASH_BLOCK * 3 + 11).map(|i| (i % 251) as u8).collect();
        fs::write(&path, &bytes).unwrap();
        let mut seen = Vec::new();
        let hash = digest(&path, &AtomicBool::new(false), |done| seen.push(done)).unwrap();
        assert_eq!(hash, hex(ring::digest::digest(&SHA256, &bytes).as_ref()));
        assert_eq!(seen.last(), Some(&(bytes.len() as u64)));
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn a_cancelled_digest_stops_without_a_result() {
        let path = temp_file(&vec![7u8; HASH_BLOCK * 8]);
        let cancelled = AtomicBool::new(false);
        let mut blocks = 0;
        let result = digest(&path, &cancelled, |_| {
            blocks += 1;
            cancelled.store(true, Ordering::Relaxed);
        });
        assert_eq!(result.unwrap_err(), HASH_CANCELLED);
        assert_eq!(blocks, 1);
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn large_files_register_without_being_read_and_notice_later_changes() {
        let path = temp_file(b"");
        let file = fs::OpenOptions::new().write(true).open(&path).unwrap();
        file.set_len(INLINE_HASH_BYTES + 1).unwrap();
        let source = ChatSource::open(path.clone()).unwrap();
        assert_eq!(source.size, INLINE_HASH_BYTES + 1);
        assert!(source.hash.is_empty());
        assert!(source.ensure_unchanged().is_ok());
        // Same size, new modification time.
        file.set_modified(UNIX_EPOCH + Duration::from_secs(1_000_000))
            .unwrap();
        assert!(source.ensure_unchanged().is_err());
        drop(file);
        fs::remove_file(path).unwrap();
        assert!(source.ensure_unchanged().is_err());
    }

    #[test]
    fn stored_sources_restore_only_unchanged_files_and_accept_old_entries() {
        let path = temp_file(b"kept");
        let source = ChatSource::open(path.clone()).unwrap();
        let json = serde_json::to_string(&StoredSource::Source(source.clone())).unwrap();
        let stored: StoredSource = serde_json::from_str(&json).unwrap();
        assert_eq!(restore_stored(&stored).unwrap(), Some(source.clone()));
        let old: StoredSource =
            serde_json::from_str(&serde_json::to_string(&path).unwrap()).unwrap();
        assert_eq!(restore_stored(&old).unwrap(), Some(source));
        fs::write(&path, b"another size").unwrap();
        assert_eq!(restore_stored(&stored).unwrap(), None);
        fs::remove_file(&path).unwrap();
        assert_eq!(restore_stored(&old).unwrap(), None);
    }
}
