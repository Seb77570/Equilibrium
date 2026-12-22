// Recurring things to go and look at ("Supabase bill", "Claude usage"): a
// reminder the user writes, with an optional link and rhythm. Stored as a
// flat list in <config_dir>/checks.json, for the same reasons todos.json
// lives there (untouched by the installer and by an uninstall).
//
// The app never opens or reads the account itself: it only remembers when the
// user last said "checked". When the next one is due is worked out by the UI
// (src/app/store/checkStore.ts), which knows the user's calendar days.

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use tauri::AppHandle;

#[derive(Serialize, Deserialize, Clone)]
pub struct Check {
    pub id: String,
    /// Registry path of the owning project, or "" for a general one.
    #[serde(default)]
    pub project_path: String,
    pub text: String,
    /// Page to open to do the check, or "".
    #[serde(default)]
    pub url: String,
    /// day | week | 2weeks | month | quarter | none. Kept as text: the UI owns
    /// the meaning, and an unknown value must not make the file unreadable.
    pub every: String,
    pub created_ms: u64,
    /// None = never checked yet.
    #[serde(default)]
    pub last_checked_ms: Option<u64>,
    /// The date `last_checked_ms` replaced: unticking puts it back.
    #[serde(default)]
    pub prev_checked_ms: Option<u64>,
}

#[derive(Serialize, Deserialize, Default)]
struct Storage {
    checks: Vec<Check>,
}

fn path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(crate::project::config_dir(app)?.join("checks.json"))
}

fn parse(text: &str) -> Result<Storage, String> {
    serde_json::from_str(text.trim_start_matches('\u{feff}'))
        .map_err(|e| format!("checks.json is unreadable, nothing was changed: {e}"))
}

// A missing file means "nothing written yet". An unreadable one is an error:
// treating it as empty would let the next save erase the whole list.
fn load_raw(app: &AppHandle) -> Result<Storage, String> {
    match fs::read_to_string(path(app)?) {
        Ok(s) => parse(&s),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Storage::default()),
        Err(e) => Err(format!("checks.json could not be read: {e}")),
    }
}

// Side file then rename, retried for about a second: see todos.rs::save.
fn save(app: &AppHandle, storage: &Storage) -> Result<(), String> {
    let p = path(app)?;
    let json = serde_json::to_string_pretty(storage).map_err(|e| e.to_string())?;
    let tmp = p.with_extension("json.tmp");
    fs::write(&tmp, json).map_err(|e| e.to_string())?;
    let mut last = String::new();
    for attempt in 0..20 {
        match fs::rename(&tmp, &p) {
            Ok(()) => return Ok(()),
            Err(e) => last = e.to_string(),
        }
        if attempt < 19 {
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
    }
    Err(last)
}

#[tauri::command]
pub fn checks_get_all(app: AppHandle) -> Result<Vec<Check>, String> {
    Ok(load_raw(&app)?.checks)
}

/// Upsert by id.
#[tauri::command]
pub fn check_save(app: AppHandle, check: Check) -> Result<(), String> {
    let mut storage = load_raw(&app)?;
    if let Some(existing) = storage.checks.iter_mut().find(|c| c.id == check.id) {
        *existing = check;
    } else {
        storage.checks.push(check);
    }
    save(&app, &storage)
}

#[tauri::command]
pub fn check_delete(app: AppHandle, id: String) -> Result<(), String> {
    let mut storage = load_raw(&app)?;
    storage.checks.retain(|c| c.id != id);
    save(&app, &storage)
}

/// A removed project's checks become general ones rather than disappearing.
pub fn orphan_project_checks(app: &AppHandle, project_path: &str) {
    // Unreadable file: leave it alone rather than write over it.
    let Ok(mut storage) = load_raw(app) else { return };
    let mut changed = false;
    for c in &mut storage.checks {
        if !project_path.is_empty() && c.project_path == project_path {
            c.project_path = String::new();
            changed = true;
        }
    }
    if changed {
        let _ = save(app, &storage);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn optional_fields_may_be_missing() {
        let s = parse(r#"{"checks":[{"id":"1","text":"Bill","every":"month","created_ms":1}]}"#).unwrap();
        assert_eq!(s.checks[0].project_path, "");
        assert_eq!(s.checks[0].url, "");
        assert!(s.checks[0].last_checked_ms.is_none());
        assert!(s.checks[0].prev_checked_ms.is_none());
    }

    #[test]
    fn a_damaged_file_is_an_error_not_an_empty_list() {
        assert!(parse("").is_err());
        assert!(parse("{\"checks\":[").is_err());
    }
}
