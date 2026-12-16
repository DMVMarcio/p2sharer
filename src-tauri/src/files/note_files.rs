const MAX_NOTE_BYTES: usize = 16_000_000;
const MAX_PNG_DATA_URL_BYTES: usize = 64_000_000;
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use std::{fs, io::{Read, Write}, path::{Path, PathBuf}, sync::Mutex};
use tauri::{Emitter, Manager};

static NOTE_LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedNote {
    id: String,
    name: String,
    content: String,
    updated_at: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteLibrary {
    directory: String,
    notes: Vec<SavedNote>,
}

fn valid_id(id: &str) -> bool {
    id.len() == 36 && id.bytes().enumerate().all(|(i, c)| {
        if [8, 13, 18, 23].contains(&i) { c == b'-' } else { c.is_ascii_hexdigit() }
    })
}

fn note_path(directory: &Path, id: &str) -> Result<PathBuf, String> {
    if !valid_id(id) { return Err("Invalid note identifier".into()); }
    Ok(directory.join(format!("{}.json", id.to_ascii_lowercase())))
}

fn library_folder(library: Option<&str>) -> Result<&'static str, String> {
    match library { None => Ok("Notes"), Some("whiteboard") => Ok("Whiteboards"), _ => Err("Invalid document library".into()) }
}

fn note_directory(app: &tauri::AppHandle, library: Option<&str>) -> Result<PathBuf, String> {
    let folder = library_folder(library)?;
    let directory = app.path().document_dir().map_err(|e| e.to_string())?.join("P2Sharer").join(folder);
    fs::create_dir_all(&directory).map_err(|e| e.to_string())?;
    Ok(directory)
}

fn read_note(path: &Path) -> Result<SavedNote, String> {
    let bytes = read_bounded(path, MAX_NOTE_BYTES + 4096)?;
    let note: SavedNote = serde_json::from_str(&bytes).map_err(|e| e.to_string())?;
    if !valid_id(&note.id) || note.name.trim().is_empty() || note.name.chars().count() > 80 || note.content.len() > MAX_NOTE_BYTES {
        return Err("Invalid saved note".into());
    }
    Ok(note)
}

fn read_bounded(path: &Path, limit: usize) -> Result<String, String> {
    let file = fs::File::open(path).map_err(|e| e.to_string())?;
    let mut bytes = Vec::new();
    file.take(limit as u64 + 1).read_to_end(&mut bytes).map_err(|e| e.to_string())?;
    if bytes.len() > limit { return Err("Note file is too large".into()); }
    String::from_utf8(bytes).map_err(|e| e.to_string())
}

fn persist_note(directory: &Path, mut note: SavedNote, expected_updated_at: Option<u64>) -> Result<SavedNote, String> {
    let path = note_path(directory, &note.id)?;
    note.id = note.id.to_ascii_lowercase();
    note.name = note.name.trim().to_owned();
    if note.name.is_empty() || note.name.chars().count() > 80 || note.content.len() > MAX_NOTE_BYTES {
        return Err("Invalid note name or size".into());
    }
    let current = match read_note(&path) {
        Ok(note) => Some(note),
        Err(_) if !path.exists() => None,
        Err(error) => return Err(error),
    };
    if current.as_ref().map(|note| note.updated_at) != expected_updated_at {
        return Err("This note changed on disk. Reopen it before saving.".into());
    }
    for entry in fs::read_dir(directory).map_err(|e| e.to_string())? {
        let other_path = entry.map_err(|e| e.to_string())?.path();
        if other_path == path || other_path.extension().and_then(|ext| ext.to_str()) != Some("json") { continue; }
        if let Ok(other) = read_note(&other_path) {
            if other.name.trim().to_lowercase() == note.name.to_lowercase() {
                return Err("documents.nameExists".into());
            }
        }
    }
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_err(|e| e.to_string())?.as_millis() as u64;
    note.updated_at = now.max(expected_updated_at.unwrap_or(0).saturating_add(1));
    let bytes = serde_json::to_vec(&note).map_err(|e| e.to_string())?;
    // JSON escaping can expand the content. Bound serialized records consistently with reads.
    if bytes.len() > MAX_NOTE_BYTES + 4096 { return Err("Note file is too large".into()); }
    let temporary = path.with_extension("tmp");
    let result = (|| {
        let mut file = fs::File::create(&temporary).map_err(|e| e.to_string())?;
        file.write_all(&bytes).map_err(|e| e.to_string())?;
        file.sync_all().map_err(|e| e.to_string())?;
        drop(file);
        fs::rename(&temporary, &path).map_err(|e| e.to_string())
    })();
    if result.is_err() { let _ = fs::remove_file(&temporary); }
    result?;
    Ok(note)
}

#[tauri::command]
pub async fn list_saved_notes(app: tauri::AppHandle, library: Option<String>) -> Result<NoteLibrary, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _lock = NOTE_LOCK.lock().map_err(|e| e.to_string())?;
        let directory = note_directory(&app, library.as_deref())?;
        let mut notes = Vec::new();
        for entry in fs::read_dir(&directory).map_err(|e| e.to_string())? {
            let path = entry.map_err(|e| e.to_string())?.path();
            if path.extension().and_then(|ext| ext.to_str()) != Some("json") { continue; }
            // One damaged record must not hide the rest of the library.
            if let Ok(mut note) = read_note(&path) {
                if note_path(&directory, &note.id)? != path { continue; }
                note.content.clear();
                notes.push(note);
            }
        }
        notes.sort_by(|a, b| b.updated_at.cmp(&a.updated_at).then(a.name.cmp(&b.name)));
        Ok(NoteLibrary { directory: directory.to_string_lossy().into_owned(), notes })
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn read_saved_note(app: tauri::AppHandle, id: String, library: Option<String>) -> Result<SavedNote, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _lock = NOTE_LOCK.lock().map_err(|e| e.to_string())?;
        let note = read_note(&note_path(&note_directory(&app, library.as_deref())?, &id)?)?;
        if !note.id.eq_ignore_ascii_case(&id) { return Err("Invalid saved note".into()); }
        Ok(note)
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn save_library_note(app: tauri::AppHandle, id: String, name: String, content: String, expected_updated_at: Option<u64>, library: Option<String>) -> Result<SavedNote, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _lock = NOTE_LOCK.lock().map_err(|e| e.to_string())?;
        persist_note(&note_directory(&app, library.as_deref())?, SavedNote { id, name, content, updated_at: 0 }, expected_updated_at)
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn rename_library_note(app: tauri::AppHandle, id: String, name: String, expected_updated_at: u64, library: Option<String>) -> Result<SavedNote, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _lock = NOTE_LOCK.lock().map_err(|e| e.to_string())?;
        let directory = note_directory(&app, library.as_deref())?;
        let mut note = read_note(&note_path(&directory, &id)?)?;
        note.name = name;
        persist_note(&directory, note, Some(expected_updated_at))
    }).await.map_err(|e| e.to_string())?
}

fn delete_note(directory: &Path, id: &str, expected_updated_at: u64) -> Result<(), String> {
    let path = note_path(directory, id)?;
    let note = read_note(&path)?;
    if !note.id.eq_ignore_ascii_case(id) { return Err("Invalid saved note".into()); }
    if note.updated_at != expected_updated_at {
        return Err("This note changed on disk. Reopen it before saving.".into());
    }
    fs::remove_file(path).map_err(|e| e.to_string())
}

#[derive(Clone, Serialize)]
struct DeletedDocument { id: String, library: String }

#[tauri::command]
pub async fn delete_library_note(app: tauri::AppHandle, id: String, expected_updated_at: u64, library: Option<String>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _lock = NOTE_LOCK.lock().map_err(|e| e.to_string())?;
        delete_note(&note_directory(&app, library.as_deref())?, &id, expected_updated_at)?;
        // Deletion is device-local: invalidate saved bindings in other app views without replacing shared content.
        let _ = app.emit("document-library-deleted", DeletedDocument { id, library: library.unwrap_or_else(|| "notes".into()) });
        Ok(())
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn open_note_file(language: Option<String>, library: Option<String>) -> Result<Option<(String, String)>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let board = library.as_deref() == Some("whiteboard");
        if library.is_some() && !board { return Err("Invalid document library".into()); }
        let copy = if board { crate::localization::whiteboard_dialog_copy(language.as_deref()) }
            else { crate::localization::note_dialog_copy(language.as_deref()) };
        let Some(path) = crate::file_dialog::run(|| rfd::FileDialog::new()
            .set_title(copy.open_title)
            .add_filter(copy.open_filter, if board { &["p2board"][..] } else { &["html", "md", "txt"][..] })
            .pick_file()) else { return Ok(None); };
        let format = path.extension().and_then(|value| value.to_str()).unwrap_or("txt").to_ascii_lowercase();
        read_bounded(&path, MAX_NOTE_BYTES).map(|content| Some((content, format)))
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn save_note_file(content: String, format: String, language: Option<String>, library: Option<String>) -> Result<bool, String> {
    let png = library.as_deref() == Some("whiteboard") && format == "png";
    if content.len() > if png { MAX_PNG_DATA_URL_BYTES } else { MAX_NOTE_BYTES } { return Err("Note file is too large".into()); }
    if !(if library.as_deref() == Some("whiteboard") { &["p2board", "svg", "png"][..] } else { &["html", "md", "txt"][..] }).contains(&format.as_str()) { return Err("Invalid export format".into()); }
    tauri::async_runtime::spawn_blocking(move || {
        let board = library.as_deref() == Some("whiteboard");
        if library.is_some() && !board { return Err("Invalid document library".into()); }
        let copy = if board { crate::localization::whiteboard_dialog_copy(language.as_deref()) }
            else { crate::localization::note_dialog_copy(language.as_deref()) };
        let bytes = if png { decode_board_png(&content)? } else { content.into_bytes() };
        let Some(path) = crate::file_dialog::run(|| rfd::FileDialog::new()
            .set_title(copy.save_title)
            .add_filter(match format.as_str() { "png" => "PNG", "svg" => "SVG", "md" => "Markdown", "txt" => if language.as_deref() == Some("pt-BR") { "Texto puro" } else { "Plain text" }, _ => copy.save_filter }, &[&format])
            .set_file_name(format!("{}.{}", copy.file_name.trim_end_matches(".html").trim_end_matches(".p2board"), format))
            .save_file()) else { return Ok(false); };
        std::fs::write(path, bytes).map(|_| true).map_err(|e| e.to_string())
    }).await.map_err(|e| e.to_string())?
}

fn decode_board_png(content: &str) -> Result<Vec<u8>, String> {
    if content.len() > MAX_PNG_DATA_URL_BYTES { return Err("PNG image is too large".into()); }
    let encoded = content.strip_prefix("data:image/png;base64,").ok_or("Invalid PNG image")?;
    let bytes = STANDARD.decode(encoded).map_err(|_| "Invalid PNG image")?;
    let dimensions = image::ImageReader::with_format(std::io::Cursor::new(&bytes), image::ImageFormat::Png)
        .into_dimensions().map_err(|_| "Invalid PNG image")?;
    if dimensions.0 == 0 || dimensions.1 == 0 || dimensions.0 > 4096 || dimensions.1 > 4096 {
        return Err("PNG dimensions are too large".into());
    }
    image::load_from_memory_with_format(&bytes, image::ImageFormat::Png).map_err(|_| "Invalid PNG image")?;
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn whiteboard_png_export_preserves_binary_bytes_and_rejects_invalid_payloads() {
        let mut encoded = std::io::Cursor::new(Vec::new());
        image::DynamicImage::new_rgb8(2, 3).write_to(&mut encoded, image::ImageFormat::Png).unwrap();
        let bytes = encoded.into_inner();
        let data = format!("data:image/png;base64,{}", STANDARD.encode(&bytes));
        assert_eq!(decode_board_png(&data).unwrap(), bytes);
        assert!(decode_board_png("data:image/png;base64,broken").is_err());
        assert!(decode_board_png("data:image/svg+xml;base64,PHN2Zz4=").is_err());
        let mut oversized = std::io::Cursor::new(Vec::new());
        image::DynamicImage::new_rgb8(4097, 1).write_to(&mut oversized, image::ImageFormat::Png).unwrap();
        assert!(decode_board_png(&format!("data:image/png;base64,{}", STANDARD.encode(oversized.into_inner()))).is_err());
    }

    struct Fixture(PathBuf);
    impl Fixture {
        fn new() -> Self {
            let nonce = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
            let path = std::env::temp_dir().join(format!("p2sharer-note-test-{}-{nonce}", std::process::id()));
            fs::create_dir(&path).unwrap();
            Self(path)
        }
    }
    impl Drop for Fixture { fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); } }
    fn note() -> SavedNote {
        SavedNote { id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee".into(), name: "  Notes  ".into(),
            content: "<p>First &amp; second</p>".into(), updated_at: 0 }
    }

    #[test]
    fn whiteboards_use_a_separate_library_and_preserve_editable_scene_content() {
        assert_eq!(library_folder(None).unwrap(), "Notes");
        assert_eq!(library_folder(Some("whiteboard")).unwrap(), "Whiteboards");
        assert!(library_folder(Some("../outside")).is_err());
        let fixture = Fixture::new();
        let mut board = note();
        board.content = r##"{"version":1,"shapes":[{"color":"#3b82f6","points":[{"x":-30,"y":40}]}]}"##.into();
        let stored = persist_note(&fixture.0, board, None).unwrap();
        let restored = read_note(&note_path(&fixture.0, &stored.id).unwrap()).unwrap();
        assert_eq!(stored.content, restored.content);
        assert!(persist_note(&fixture.0, restored, None).is_err());
        for language in ["en", "pt-BR", "es", "fr", "de", "it", "zh-CN", "zh-TW", "ja", "ko", "hi", "fi", "ru"] {
            let copy = crate::localization::whiteboard_dialog_copy(Some(language));
            assert!(!copy.open_title.is_empty());
            assert!(!copy.save_title.is_empty());
            assert_eq!(copy.file_name, "whiteboard.p2board");
        }
    }

    #[test]
    fn note_library_reopens_and_updates_the_same_file_without_losing_a_conflicting_save() {
        let fixture = Fixture::new();
        let first = persist_note(&fixture.0, note(), None).unwrap();
        let path = note_path(&fixture.0, &first.id).unwrap();
        let restored = read_note(&path).unwrap();
        assert_eq!(restored.content, first.content);
        assert_eq!(restored.name, "Notes");
        let mut edited = restored.clone();
        edited.content = "<h1>Changed</h1>".into();
        let second = persist_note(&fixture.0, edited, Some(first.updated_at)).unwrap();
        assert!(second.updated_at > first.updated_at);
        assert!(persist_note(&fixture.0, restored.clone(), Some(first.updated_at)).is_err());
        assert!(persist_note(&fixture.0, restored, None).is_err());
        assert_eq!(read_note(&path).unwrap().content, second.content);
        assert_eq!(fs::read_dir(&fixture.0).unwrap().count(), 1);
    }

    #[test]
    fn deletion_checks_identity_and_revision_and_keeps_other_library_records() {
        let fixture = Fixture::new();
        let first = persist_note(&fixture.0, note(), None).unwrap();
        let other_library = fixture.0.join("other-library");
        fs::create_dir(&other_library).unwrap();
        persist_note(&other_library, note(), None).unwrap();
        assert!(delete_note(&fixture.0, "../outside", first.updated_at).is_err());
        assert!(delete_note(&fixture.0, &first.id, first.updated_at + 1).is_err());
        assert_eq!(read_note(&note_path(&fixture.0, &first.id).unwrap()).unwrap().content, first.content);
        delete_note(&fixture.0, &first.id, first.updated_at).unwrap();
        assert!(!note_path(&fixture.0, &first.id).unwrap().exists());
        assert!(note_path(&other_library, &first.id).unwrap().exists());
        assert!(delete_note(&fixture.0, &first.id, first.updated_at).is_err());
        let recreated = persist_note(&fixture.0, first, None).unwrap();
        assert_eq!(recreated.name, "Notes");
    }

    #[test]
    fn renaming_preserves_content_and_rejects_duplicate_names_and_stale_revisions() {
        let fixture = Fixture::new();
        let first = persist_note(&fixture.0, note(), None).unwrap();
        let mut second = first.clone();
        second.id = "11111111-2222-3333-4444-555555555555".into();
        second.name = "Other".into();
        let second = persist_note(&fixture.0, second, None).unwrap();
        let mut renamed = first.clone();
        renamed.name = "Updated name".into();
        let renamed = persist_note(&fixture.0, renamed, Some(first.updated_at)).unwrap();
        assert_eq!(renamed.content, first.content);
        assert_eq!(renamed.id, first.id);
        assert!(persist_note(&fixture.0, first.clone(), Some(first.updated_at)).is_err());
        let mut duplicate = renamed.clone();
        duplicate.name = " other ".into();
        assert_eq!(persist_note(&fixture.0, duplicate, Some(renamed.updated_at)).err().unwrap(), "documents.nameExists");
        assert_eq!(read_note(&note_path(&fixture.0, &second.id).unwrap()).unwrap().name, "Other");
    }

    #[test]
    fn note_library_rejects_invalid_paths_sizes_and_names_without_changing_saved_data() {
        let fixture = Fixture::new();
        for id in ["../outside", "", "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeee/"] {
            assert!(note_path(&fixture.0, id).is_err());
        }
        let first = persist_note(&fixture.0, note(), None).unwrap();
        let mut invalid = first.clone();
        invalid.name = " ".into();
        assert!(persist_note(&fixture.0, invalid, Some(first.updated_at)).is_err());
        let mut oversized = first.clone();
        oversized.content = "x".repeat(MAX_NOTE_BYTES + 1);
        assert!(persist_note(&fixture.0, oversized, Some(first.updated_at)).is_err());
        assert_eq!(read_note(&note_path(&fixture.0, &first.id).unwrap()).unwrap().content, first.content);
        let plain = fixture.0.join("import.txt");
        fs::write(&plain, "**literal**\n<text> á").unwrap();
        assert_eq!(read_bounded(&plain, MAX_NOTE_BYTES).unwrap(), "**literal**\n<text> á");
        assert!(read_bounded(&plain, 4).is_err());
    }
}
