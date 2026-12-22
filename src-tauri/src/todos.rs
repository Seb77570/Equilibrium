// Per-project to-do lists. Stored as a flat list in <config_dir>/todos.json —
// i.e. %APPDATA%\com.equilibrium.dashboard on Windows, NOT the install
// directory and NOT the project folders themselves. That placement is the
// whole point:
//   * the installer never touches the app-data dir, so upgrading (or
//     reinstalling) a build keeps every task;
//   * the app-data dir is per Windows user, so two people running the same
//     build on the same machine — or sharing the same project folder over
//     git — each keep their own private list;
//   * uninstalling is non-destructive: the file simply stays behind.
//
// A task belongs to a project via `project_path`, matching the registry key
// used everywhere else (projects.json, time_tracking.json). An empty string
// means "not attached to any project" — the Inbox.
//
// Size: a task is ~200 bytes. Even a few thousand of them stay well under a
// megabyte, so the whole file is read and rewritten on every mutation rather
// than maintaining an index.

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use tauri::AppHandle;

/// Where a task sits in its life. Linear rather than a set of flags: the
/// states are sequential and mutually exclusive, and "reported" only means
/// anything once the work is finished.
///
///   Todo → Doing → Testing → Done → Reported
///   pending  working  testing  to report  announced
///
/// `Done` is "the work is over, nobody has been told yet" — the step the user
/// calls "to report". Testing sits before it because a thing that still has to
/// be tried out is not finished, however written it is.
#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Default, Debug)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    #[default]
    Todo,
    Doing,
    Testing,
    Done,
    Reported,
}

impl Status {
    /// True once the work itself is over, whether or not it's been announced.
    pub fn is_finished(self) -> bool {
        matches!(self, Status::Done | Status::Reported)
    }
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Todo {
    pub id: String,
    /// Registry path of the owning project; "" = Inbox (no project).
    pub project_path: String,
    pub text: String,
    /// Derived from `status`, never trusted from the caller — `todo_save`
    /// recomputes it on every write so the two cannot drift. Kept in the file
    /// so a build predating `status` can still read the list instead of
    /// treating it as corrupt and showing an empty To Do tab.
    pub done: bool,
    /// Source of truth for the task's state. Absent in files written before
    /// this field existed; `load_raw` recovers those from `done`.
    #[serde(default)]
    pub status: Status,
    /// true = flagged as important. Kept as a bool rather than an enum so the
    /// UI stays a single toggle; a richer scale can be added later without
    /// breaking the file (serde defaults absent fields).
    #[serde(default)]
    pub priority: bool,
    pub created_ms: u64,
    /// Last time the task itself was edited (text, done, priority, project).
    /// Manual drag-reordering deliberately does NOT bump it — that's a change
    /// to the view, not to the task. Defaults to 0 for files written before
    /// this field existed; `todos_get_all` backfills those from `created_ms`.
    #[serde(default)]
    pub updated_ms: u64,
    pub done_ms: Option<u64>,
    /// When the task was announced. None while it still needs reporting.
    #[serde(default)]
    pub reported_ms: Option<u64>,
    /// Manual sort position within its project. Lower comes first.
    #[serde(default)]
    pub order: i64,
    /// Colour label (a tab-palette name such as "green") used to group tasks.
    /// None = no colour. Absent from files written before it existed, hence
    /// the default — older lists load unchanged.
    #[serde(default)]
    pub color: Option<String>,
    /// "To push": the work is done but still waits to be pushed. Only shown
    /// (and set) in the To report step. Absent from older files = false.
    #[serde(default)]
    pub to_push: bool,
}

#[derive(Serialize, Deserialize, Default)]
struct Storage {
    todos: Vec<Todo>,
}

fn path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(crate::project::config_dir(app)?.join("todos.json"))
}

// A MISSING file is "no tasks yet": it is created lazily on the first save,
// so a fresh install never writes anything until the user adds a task.
//
// An UNREADABLE file is an error, never an empty list. The file is also
// edited from outside the app (Claude's /todoeq command), and every mutation
// below is read-modify-write: treating a damaged file as empty would make the
// next click save a one-task list over the whole history.
fn load_raw(app: &AppHandle) -> Result<Storage, String> {
    let p = path(app)?;
    let mut storage: Storage = match fs::read_to_string(&p) {
        Ok(s) => serde_json::from_str(s.trim_start_matches('\u{feff}'))
            .map_err(|e| format!("todos.json is unreadable, nothing was changed: {e}"))?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Storage::default(),
        Err(e) => return Err(format!("todos.json could not be read: {e}")),
    };
    migrate(&mut storage);
    Ok(storage)
}

// Brings older files up to the current shape. Runs on every read rather than
// only in `todos_get_all` so that deletes and sweeps see the same state the
// UI does — a legacy task must not survive "clear reported" just because the
// command happened to read the file by a different path.
fn migrate(storage: &mut Storage) {
    for t in &mut storage.todos {
        // Tasks created before `updated_ms` existed, so sorting by "last
        // updated" never sees a 1970 timestamp.
        if t.updated_ms == 0 {
            t.updated_ms = t.created_ms;
        }
        // Written before `status` existed: serde defaulted it to Todo, so the
        // legacy `done` flag is the only record of the real state. Finished
        // tasks become Reported rather than Done — they predate report
        // tracking, and filing them as "still to announce" would invent a
        // backlog that never existed.
        if t.status == Status::Todo && t.done {
            t.status = Status::Reported;
            if t.reported_ms.is_none() {
                t.reported_ms = t.done_ms;
            }
        }
    }
}

// Written to a side file then renamed over the real one, so a reader (the
// app or /todoeq) never sees a half-written list.
fn save(app: &AppHandle, storage: &Storage) -> Result<(), String> {
    let p = path(app)?;
    let json = serde_json::to_string_pretty(storage).map_err(|e| e.to_string())?;
    let tmp = p.with_extension("json.tmp");
    fs::write(&tmp, json).map_err(|e| e.to_string())?;
    // Windows refuses to replace a file another process has open for a moment
    // (the PC <-> server sync hashes todos.json every 10 s, antivirus scans), so
    // a single rename failed now and then and the change was lost. Retry for
    // about a second before giving up.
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
pub fn todos_get_all(app: AppHandle) -> Result<Vec<Todo>, String> {
    Ok(load_raw(&app)?.todos)
}

/// When todos.json last changed, in ms since the epoch (0 = no file). The UI
/// polls this to pick up edits made outside the app, e.g. by /todoeq.
#[tauri::command]
pub fn todos_mtime(app: AppHandle) -> Result<u64, String> {
    let p = path(&app)?;
    Ok(fs::metadata(p)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0))
}

/// Upsert by id — covers create, rename, status change and priority toggle.
#[tauri::command]
pub fn todo_save(app: AppHandle, mut todo: Todo) -> Result<(), String> {
    // `done` is a mirror of `status`, recomputed here instead of trusted from
    // the front end, so no caller can leave the two disagreeing on disk.
    todo.done = todo.status.is_finished();
    let mut storage = load_raw(&app)?;
    if let Some(existing) = storage.todos.iter_mut().find(|t| t.id == todo.id) {
        *existing = todo;
    } else {
        storage.todos.push(todo);
    }
    save(&app, &storage)
}

#[tauri::command]
pub fn todo_delete(app: AppHandle, id: String) -> Result<(), String> {
    let mut storage = load_raw(&app)?;
    storage.todos.retain(|t| t.id != id);
    save(&app, &storage)
}

/// Rewrites `order` to match the given id sequence. Ids not present in the
/// file are ignored, and tasks not listed keep their current order — so a
/// drag inside one project can't disturb another's ordering.
#[tauri::command]
pub fn todos_reorder(app: AppHandle, ids: Vec<String>) -> Result<(), String> {
    let mut storage = load_raw(&app)?;
    for (index, id) in ids.iter().enumerate() {
        if let Some(t) = storage.todos.iter_mut().find(|t| &t.id == id) {
            t.order = index as i64;
        }
    }
    save(&app, &storage)
}

/// Drops every *reported* task, optionally scoped to one project.
/// `project_path = None` clears them everywhere.
///
/// Deliberately narrower than "everything finished": a task that is done but
/// not yet announced is exactly the thing the user still needs, and a sweep
/// must never be the reason it vanishes. To discard one, mark it reported
/// first — an explicit act rather than a side effect.
#[tauri::command]
pub fn todos_clear_done(app: AppHandle, project_path: Option<String>) -> Result<(), String> {
    let mut storage = load_raw(&app)?;
    let sweep = |t: &Todo| t.status == Status::Reported;
    match project_path {
        Some(p) => storage.todos.retain(|t| !(sweep(t) && t.project_path == p)),
        None => storage.todos.retain(|t| !sweep(t)),
    }
    save(&app, &storage)
}

/// Detaches every task of a removed project instead of deleting them, so
/// forgetting a project from the dashboard never silently destroys work.
/// Called when a project is removed from the registry.
pub fn orphan_project_todos(app: &AppHandle, project_path: &str) {
    // Unreadable file: leave it alone rather than write over it.
    let Ok(mut storage) = load_raw(app) else { return };
    let mut changed = false;
    for t in &mut storage.todos {
        if t.project_path == project_path {
            t.project_path = String::new();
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

    /// Exactly the shape written by builds predating `status` — no `status`,
    /// no `reported_ms`. Reading this must not fail: a deserialize error is
    /// swallowed by `load_raw` and would surface as an empty To Do tab, which
    /// reads as "my tasks are gone".
    const LEGACY: &str = r#"{"todos":[
        {"id":"a","project_path":"","text":"open one","done":false,
         "created_ms":1000,"updated_ms":0,"done_ms":null,"order":0},
        {"id":"b","project_path":"p","text":"finished one","done":true,
         "created_ms":2000,"updated_ms":2500,"done_ms":3000,"order":1}
    ]}"#;

    #[test]
    fn legacy_file_still_parses() {
        let storage: Storage = serde_json::from_str(LEGACY).expect("legacy file must deserialize");
        assert_eq!(storage.todos.len(), 2);
    }

    #[test]
    fn migration_recovers_state_from_the_done_flag() {
        let mut storage: Storage = serde_json::from_str(LEGACY).unwrap();
        migrate(&mut storage);

        assert_eq!(storage.todos[0].status, Status::Todo);
        // Finished-before-tracking lands in Reported, never Done: filing it as
        // "still to announce" would invent a backlog that never existed.
        assert_eq!(storage.todos[1].status, Status::Reported);
        assert_eq!(storage.todos[1].reported_ms, Some(3000));
    }

    #[test]
    fn migration_backfills_missing_updated_ms() {
        let mut storage: Storage = serde_json::from_str(LEGACY).unwrap();
        migrate(&mut storage);
        // 0 would sort as 1970 under "most recently changed first".
        assert_eq!(storage.todos[0].updated_ms, 1000);
        assert_eq!(storage.todos[1].updated_ms, 2500, "an existing stamp is left alone");
    }

    #[test]
    fn migration_is_idempotent() {
        let mut storage: Storage = serde_json::from_str(LEGACY).unwrap();
        migrate(&mut storage);
        let snapshot: Vec<_> = storage.todos.iter().map(|t| (t.status, t.updated_ms)).collect();
        migrate(&mut storage);
        let after: Vec<_> = storage.todos.iter().map(|t| (t.status, t.updated_ms)).collect();
        assert_eq!(snapshot, after);
    }

    #[test]
    fn migration_leaves_a_genuine_open_task_alone() {
        // A task explicitly saved as Todo with done=false must not be touched,
        // and one saved as Doing must survive a reload as Doing.
        let json = r#"{"todos":[
            {"id":"c","project_path":"","text":"under way","done":false,"status":"doing",
             "created_ms":1,"updated_ms":2,"done_ms":null,"reported_ms":null,"order":0}
        ]}"#;
        let mut storage: Storage = serde_json::from_str(json).unwrap();
        migrate(&mut storage);
        assert_eq!(storage.todos[0].status, Status::Doing);
    }

    /// The TS side declares `'todo' | 'doing' | 'done' | 'reported'`. If these
    /// stop matching, the front end silently reads an unknown status.
    #[test]
    fn status_serializes_as_the_lowercase_names_the_ui_expects() {
        for (status, expected) in [
            (Status::Todo, "\"todo\""),
            (Status::Doing, "\"doing\""),
            (Status::Done, "\"done\""),
            (Status::Reported, "\"reported\""),
        ] {
            assert_eq!(serde_json::to_string(&status).unwrap(), expected);
        }
    }

    #[test]
    fn testing_is_still_work_in_progress() {
        // A task being tried out is not finished, however written it is —
        // otherwise it would disappear from the open lists mid-pipeline.
        assert!(!Status::Testing.is_finished());
        assert!(!Status::Doing.is_finished());
        assert!(Status::Done.is_finished());
    }

    #[test]
    fn testing_round_trips_through_the_file() {
        let json = r#"{"todos":[{"id":"1","project_path":"p","text":"t","done":false,"status":"testing","priority":false,"created_ms":1,"updated_ms":1,"done_ms":null,"reported_ms":null,"order":0,"color":null}]}"#;
        let storage: Storage = serde_json::from_str(json).expect("parses");
        assert_eq!(storage.todos[0].status, Status::Testing);
    }

    #[test]
    fn only_done_and_reported_count_as_finished() {
        assert!(!Status::Todo.is_finished());
        assert!(!Status::Doing.is_finished());
        assert!(Status::Done.is_finished());
        assert!(Status::Reported.is_finished());
    }
}
