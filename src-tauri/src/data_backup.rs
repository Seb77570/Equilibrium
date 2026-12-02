// A daily copy of the app's data (to-dos, notes, time records, open tabs,
// projects, settings): Documents\Equilibrium backups\<date>\, the last 30
// days kept. Outside the app's data folder on purpose, so that whatever
// erases that folder (an uninstall, a bug, a bad write) leaves the copies.
//
// Taken once a day: at start, then checked every hour while the app runs.
// Only the main data files (*.json at the top of the data folder) — they are
// small (a few hundred KB together).

use std::fs;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

const KEEP_DAYS: usize = 30;
const FOLDER: &str = "Equilibrium backups";

pub fn start(app: &AppHandle) {
    // A `tauri dev` build writes next to the installed app's data: one set
    // of copies (the installed app's) is enough.
    if cfg!(debug_assertions) {
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || loop {
        if let Err(e) = backup_today(&app) {
            eprintln!("[backup] {e}");
        }
        std::thread::sleep(std::time::Duration::from_secs(3600));
    });
}

fn backup_root(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().document_dir().map_err(|e| e.to_string())?.join(FOLDER))
}

fn backup_today(app: &AppHandle) -> Result<(), String> {
    let data = crate::project::config_dir(app)?;
    let root = backup_root(app)?;
    let today = chrono_today();
    let dest = root.join(&today);
    if dest.exists() {
        return Ok(());
    }
    copy_data(&data, &dest)?;
    prune(&root, KEEP_DAYS);
    Ok(())
}

/// Copies the top-level *.json files of `data` into `dest` (through a
/// temporary folder, so a half-done copy never looks like a finished one).
fn copy_data(data: &Path, dest: &Path) -> Result<usize, String> {
    let tmp = dest.with_extension("partial");
    let _ = fs::remove_dir_all(&tmp);
    fs::create_dir_all(&tmp).map_err(|e| e.to_string())?;
    let mut n = 0;
    for entry in fs::read_dir(data).map_err(|e| e.to_string())?.flatten() {
        let path = entry.path();
        let is_json = path.extension().map_or(false, |x| x == "json");
        if path.is_file() && is_json {
            if let Some(name) = path.file_name() {
                fs::copy(&path, tmp.join(name)).map_err(|e| e.to_string())?;
                n += 1;
            }
        }
    }
    fs::rename(&tmp, dest).map_err(|e| e.to_string())?;
    Ok(n)
}

/// Keeps the `keep` most recent dated folders (names sort by date).
fn prune(root: &Path, keep: usize) {
    let Ok(rd) = fs::read_dir(root) else { return };
    let mut days: Vec<PathBuf> = rd
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.is_dir() && p.file_name().and_then(|n| n.to_str()).map_or(false, is_day))
        .collect();
    days.sort();
    if days.len() > keep {
        for old in &days[..days.len() - keep] {
            let _ = fs::remove_dir_all(old);
        }
    }
}

fn is_day(name: &str) -> bool {
    let b = name.as_bytes();
    name.len() == 10 && b[4] == b'-' && b[7] == b'-' && name.chars().filter(|c| c.is_ascii_digit()).count() == 8
}

/// Today's local date as YYYY-MM-DD, without an extra dependency.
fn chrono_today() -> String {
    #[cfg(target_os = "windows")]
    {
        #[repr(C)]
        struct SystemTime {
            year: u16,
            month: u16,
            day_of_week: u16,
            day: u16,
            hour: u16,
            minute: u16,
            second: u16,
            ms: u16,
        }
        extern "system" {
            fn GetLocalTime(t: *mut SystemTime);
        }
        let mut t = SystemTime { year: 0, month: 0, day_of_week: 0, day: 0, hour: 0, minute: 0, second: 0, ms: 0 };
        unsafe { GetLocalTime(&mut t) };
        format!("{:04}-{:02}-{:02}", t.year, t.month, t.day)
    }
    #[cfg(not(target_os = "windows"))]
    {
        let out = std::process::Command::new("date").arg("+%Y-%m-%d").output();
        out.ok()
            .and_then(|o| String::from_utf8(o.stdout).ok())
            .map(|s| s.trim().to_string())
            .unwrap_or_else(|| "unknown-date".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn copies_the_data_files_and_keeps_thirty_days() {
        let base = std::env::temp_dir().join(format!("eq-backup-{}", uuid::Uuid::new_v4()));
        let data = base.join("data");
        let root = base.join("backups");
        fs::create_dir_all(data.join("todo-backups")).unwrap();
        fs::write(data.join("todos.json"), "[1]").unwrap();
        fs::write(data.join("notes.json"), "[2]").unwrap();
        fs::write(data.join("readme.txt"), "not data").unwrap();

        assert_eq!(copy_data(&data, &root.join("2026-12-02")).unwrap(), 2);
        assert_eq!(fs::read_to_string(root.join("2026-12-02/todos.json")).unwrap(), "[1]");
        assert!(!root.join("2026-12-02/readme.txt").exists());
        assert!(!root.join("2026-12-02.partial").exists());

        for d in 1..=31 {
            fs::create_dir_all(root.join(format!("2026-10-{d:02}"))).unwrap();
        }
        fs::create_dir_all(root.join("my notes")).unwrap(); // not ours: untouched
        prune(&root, 30);
        let left: Vec<String> = fs::read_dir(&root)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().to_string())
            .filter(|n| is_day(n))
            .collect();
        assert_eq!(left.len(), 30);
        assert!(!root.join("2026-10-01").exists() && !root.join("2026-10-02").exists());
        assert!(root.join("2026-12-02").exists() && root.join("my notes").exists());
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn today_looks_like_a_date() {
        assert!(is_day(&chrono_today()));
    }
}
