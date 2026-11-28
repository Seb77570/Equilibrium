// One free-form note per project. Stored as a flat list in
// <config_dir>/notes.json, for the same reasons todos.json lives there: the
// installer never touches the app-data dir, it's per Windows user, and
// uninstalling leaves it behind rather than destroying work.
//
// Keyed by `project_path`, the registry key used everywhere else
// (projects.json, todos.json, time_tracking.json).
//
// Unlike to-dos, a note is not orphaned when its project leaves the
// dashboard: to-dos move to the Inbox, but notes have no such holding area,
// and two orphaned notes would collide on the same empty key. The entry is
// simply left alone — invisible while the project is gone, intact if it comes
// back. A note is a few kilobytes at most, so keeping it costs nothing.

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use tauri::AppHandle;

#[derive(Serialize, Deserialize, Clone)]
pub struct Note {
    /// Registry path of the owning project.
    pub project_path: String,
    /// Body as HTML. The editor is a `contentEditable`, and everything the
    /// user pastes is stripped to plain text before insertion, so the markup
    /// here only ever comes from our own toolbar commands.
    pub html: String,
    pub updated_ms: u64,
}

#[derive(Serialize, Deserialize, Default)]
struct Storage {
    notes: Vec<Note>,
}

fn path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(crate::project::config_dir(app)?.join("notes.json"))
}

// A missing or unreadable file means "nothing written yet" — the file is
// created lazily on the first save.
fn load_raw(app: &AppHandle) -> Storage {
    path(app)
        .ok()
        .and_then(|p| fs::read_to_string(p).ok())
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn save(app: &AppHandle, storage: &Storage) -> Result<(), String> {
    let p = path(app)?;
    let json = serde_json::to_string_pretty(storage).map_err(|e| e.to_string())?;
    fs::write(p, json).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn notes_get_all(app: AppHandle) -> Result<Vec<Note>, String> {
    Ok(load_raw(&app).notes)
}

/// Upsert by project path. An emptied note keeps its (empty) entry rather
/// than being deleted, so the file mirrors exactly what the editor shows.
#[tauri::command]
pub fn note_save(app: AppHandle, note: Note) -> Result<(), String> {
    let mut storage = load_raw(&app);
    if let Some(existing) = storage
        .notes
        .iter_mut()
        .find(|n| n.project_path == note.project_path)
    {
        *existing = note;
    } else {
        storage.notes.push(note);
    }
    save(&app, &storage)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_fields_are_not_expected_but_a_valid_file_round_trips() {
        let json = r#"{"notes":[{"project_path":"C:/p","html":"<b>hi</b>","updated_ms":42}]}"#;
        let storage: Storage = serde_json::from_str(json).unwrap();
        assert_eq!(storage.notes.len(), 1);
        assert_eq!(storage.notes[0].html, "<b>hi</b>");
        let back = serde_json::to_string(&storage).unwrap();
        assert!(back.contains("C:/p"));
    }

    #[test]
    fn an_absent_file_reads_as_no_notes() {
        let storage: Storage = serde_json::from_str("").unwrap_or_default();
        assert!(storage.notes.is_empty());
    }
}
