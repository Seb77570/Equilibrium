use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::net::TcpStream;
use std::time::Duration;
use tauri::{AppHandle, Manager};
#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

// Where settings.json + dashboard.json live: the Tauri app data dir
// (%APPDATA%\com.equilibrium.dashboard on Windows). Stable across installs,
// independent of where the source repo lives, survives uninstall+reinstall.
pub fn config_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    if !dir.exists() {
        fs::create_dir_all(&dir).map_err(|e| format!("create config dir failed: {}", e))?;
    }
    Ok(dir)
}

pub fn config_file(app: &AppHandle, name: &str) -> Result<PathBuf, String> {
    Ok(config_dir(app)?.join(name))
}

// One reachable local address of a project: a name the user can rename, the
// port they prefer it on, and optionally the command that starts it (falls
// back to the project's dev_command when absent).
#[derive(Debug, Serialize, Deserialize, Clone, PartialEq)]
pub struct ProjectAddress {
    pub id: String,
    pub name: String,
    pub port: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    /// Folder this address is served from, relative to the project root and
    /// with forward slashes ("apps/console"). Empty/absent means the project
    /// root itself. Set when a running server is adopted, and it is what makes
    /// "Start" run the right app in a monorepo instead of all of them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folder: Option<String>,
    /// True while the port is Equilibrium's own guess (a framework default, or
    /// a number read out of a config file). A running server may then correct
    /// it; a port the user typed is final.
    #[serde(default)]
    pub auto_port: bool,
    /// True while the name is Equilibrium's own guess. A running server is
    /// allowed to replace such a name with the folder it runs from; a name the
    /// user typed is never touched. Absent in files written before this
    /// existed, which is the safe reading: don't overwrite.
    #[serde(default)]
    pub auto_name: bool,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ProjectLinks {
    pub github: Option<String>,
    pub vercel: Option<String>,
    pub aws: Option<String>,
    pub other: Option<Vec<String>>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct AppSettings {
    pub default_agent_command: Option<String>,
    /// Marks the one-off sweep of addresses invented by an earlier, too-eager
    /// auto-detection. Absent = not swept yet.
    #[serde(default)]
    pub addresses_swept: Option<bool>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Project {
    pub name: String,
    pub path: String,
    pub project_type: String,
    pub description: Option<String>,
    pub port: Option<u16>,
    pub instructions: Option<String>,
    pub dev_command: Option<String>,
    pub install_path: Option<String>,
    pub executable_path: Option<String>,
    pub links: Option<ProjectLinks>,
    /// User-curated list. `None` = never edited, so the UI shows what
    /// `detect_addresses` finds in the project's own files instead.
    #[serde(default)]
    pub addresses: Option<Vec<ProjectAddress>>,
    /// Named shortcuts to a folder or a file, shown on the dashboard card.
    /// The name is the user's own; the target on disk is never renamed.
    #[serde(default)]
    pub aliases: Vec<ProjectAlias>,
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq)]
pub struct ProjectAlias {
    pub id: String,
    pub name: String,
    /// Target on disk; empty for a command alias.
    pub path: String,
    /// Folder (opens in Explorer) or file (opens with its default program).
    /// Only drives the icon: Explorer does the right thing for either.
    pub is_dir: bool,
    /// Set for a command alias: run in a terminal at the project's root
    /// instead of opening a path.
    #[serde(default)]
    pub command: Option<String>,
}

// ── Alias storage ───────────────────────────────────────────────────────────
// Aliases live in their own file, project_aliases.json (project path → list),
// not in projects.json. An older Equilibrium still open next to a newer one
// (the installed app while `tauri dev` runs) rewrites projects.json with the
// fields it knows — and silently dropped the aliases. No older build knows
// this file, so none can touch it. `Project::aliases` is filled from here
// when projects are listed; a copy left in projects.json by a build from
// before the split is only read as a fallback for a project the file
// doesn't know yet.

fn aliases_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(config_dir(app)?.join("project_aliases.json"))
}

fn aliases_lock() -> &'static std::sync::Mutex<()> {
    static LOCK: std::sync::OnceLock<std::sync::Mutex<()>> = std::sync::OnceLock::new();
    LOCK.get_or_init(|| std::sync::Mutex::new(()))
}

type AliasStore = std::collections::HashMap<String, Vec<ProjectAlias>>;

fn read_alias_store(app: &AppHandle) -> AliasStore {
    aliases_path(app)
        .ok()
        .and_then(|p| fs::read_to_string(p).ok())
        .filter(|c| !c.trim().is_empty())
        .and_then(|c| serde_json::from_str(&c).ok())
        .unwrap_or_default()
}

/// Read-modify-write the alias file under its lock, written atomically.
fn update_alias_store(app: &AppHandle, change: impl FnOnce(&mut AliasStore)) -> Result<(), String> {
    let path = aliases_path(app)?;
    let _guard = aliases_lock().lock().map_err(|e| e.to_string())?;
    let mut store = read_alias_store(app);
    change(&mut store);
    let content = serde_json::to_string_pretty(&store).map_err(|e| e.to_string())?;
    let temp = path.with_extension("json.tmp");
    fs::write(&temp, content).map_err(|e| e.to_string())?;
    fs::rename(&temp, &path).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn get_settings(app: AppHandle) -> Result<AppSettings, String> {
    let settings_path = config_file(&app, "settings.json")?;
    if !settings_path.exists() {
        return Ok(AppSettings {
            default_agent_command: Some("claude --dangerously-skip-permissions".to_string()),
            addresses_swept: None,
        });
    }
    let content = fs::read_to_string(&settings_path).map_err(|e| e.to_string())?;
    let settings: AppSettings = serde_json::from_str(&content).map_err(|e| e.to_string())?;
    Ok(settings)
}

// First launch: no settings.json yet. The app then asks which command starts
// Claude, instead of silently defaulting to --dangerously-skip-permissions.
#[tauri::command]
pub async fn needs_agent_command_choice(app: AppHandle) -> Result<bool, String> {
    Ok(!config_file(&app, "settings.json")?.exists())
}

// Record the first-launch choice. Merges into whatever settings exist (none,
// normally) rather than replacing them, so no other flag is lost.
#[tauri::command]
pub async fn choose_agent_command(app: AppHandle, command: String) -> Result<(), String> {
    let mut settings = get_settings(app.clone()).await?;
    settings.default_agent_command = Some(command);
    save_settings(app, settings).await
}

#[tauri::command]
pub async fn save_settings(app: AppHandle, settings: AppSettings) -> Result<(), String> {
    let settings_path = config_dir(&app)?.join("settings.json");
    let content = serde_json::to_string_pretty(&settings).map_err(|e| e.to_string())?;
    fs::write(settings_path, content).map_err(|e| e.to_string())
}

// ── Workspace session persistence ───────────────────────────────────────────
// Backing store for the frontend's zustand `persist` (open workspaces, tab
// layout, Claude session ids…). It used to live in localStorage, but release
// builds serve the UI from http://localhost:<random port> — a DIFFERENT
// origin (hence an empty localStorage) on every launch, so restore silently
// never worked in installed builds. A file in the app-data dir is
// origin-independent and survives everything.
const SESSION_FILE: &str = if cfg!(debug_assertions) {
    "workspace_session.dev.json"
} else {
    "workspace_session.json"
};

#[tauri::command]
pub fn session_load(app: AppHandle) -> Result<Option<String>, String> {
    // One list for every window: extra windows (Ctrl+N) start from the main
    // window's, then follow it live (workspaceSync.ts). Only the main saves.
    let path = config_file(&app, SESSION_FILE)?;
    // A `tauri dev` build keeps its own list, starting empty: sharing one
    // file let a test run replace the real open tabs, and reopening the same
    // conversations would put two Claudes on each.
    //
    // A file a crash cut short (empty, or JSON broken off) falls back to the
    // previous good one, kept by session_save.
    let read_ok = |p: &Path| {
        fs::read_to_string(p)
            .ok()
            .filter(|s| !s.trim().is_empty() && serde_json::from_str::<serde_json::Value>(s).is_ok())
    };
    Ok(read_ok(&path).or_else(|| read_ok(&previous_of(&path))))
}

#[tauri::command]
pub fn session_save(app: AppHandle, value: String) -> Result<(), String> {
    let path = config_file(&app, SESSION_FILE)?;
    write_keeping_previous(&path, &value)
}

fn previous_of(path: &Path) -> PathBuf {
    path.with_extension("prev.json")
}

/// Writes a file so that a crash or power cut never leaves it half written:
/// the new content goes to a temporary file, is forced onto the disk, and
/// only then takes the file's place. The version it replaces is kept as
/// `<name>.prev.json`. (On 2026-12-04 a PC crash during a plain write left
/// the open-tabs list empty.)
pub(crate) fn write_keeping_previous(path: &Path, content: &str) -> Result<(), String> {
    use std::io::Write;
    let temp = path.with_extension("json.tmp");
    {
        let mut f = fs::File::create(&temp).map_err(|e| e.to_string())?;
        f.write_all(content.as_bytes()).map_err(|e| e.to_string())?;
        f.sync_all().map_err(|e| e.to_string())?;
    }
    // Keep the current file as the previous version, if it is a whole one.
    if fs::read_to_string(path)
        .ok()
        .map_or(false, |s| serde_json::from_str::<serde_json::Value>(&s).is_ok())
    {
        let _ = fs::copy(path, previous_of(path));
    }
    fs::rename(&temp, path).map_err(|e| e.to_string())
}

// The project registry lives in the app data dir alongside settings.json /
// dashboard.json. It is the single source of truth for which projects exist:
// folders are added explicitly (no more scanning), and all metadata is stored
// here rather than in a per-project equilibrium.json.
fn registry_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(config_dir(app)?.join("projects.json"))
}

fn read_registry(app: &AppHandle) -> Result<Vec<Project>, String> {
    let path = registry_path(app)?;
    if !path.exists() {
        return Ok(Vec::new());
    }
    let content = fs::read_to_string(&path).map_err(|e| e.to_string())?;
    match serde_json::from_str(&content) {
        Ok(projects) => Ok(projects),
        Err(strict) => {
            // A file left with a valid list followed by junk — how a torn
            // write used to end — still holds every project. Reading the first
            // value and dropping the rest recovers them instead of losing the
            // lot; the next write puts the file back in shape.
            let mut stream = serde_json::Deserializer::from_str(&content).into_iter::<Vec<Project>>();
            match stream.next() {
                Some(Ok(projects)) => {
                    eprintln!("[registry] recovered {} projects from a damaged file: {strict}", projects.len());
                    Ok(projects)
                }
                _ => Err(strict.to_string()),
            }
        }
    }
}

/// One writer at a time for the registry.
///
/// Several commands read it, change one project and write the whole file back,
/// and at startup the frontend asks about every project at once. Two of those
/// landing together is how `projects.json` ended up with a short write on top
/// of a long one — valid JSON followed by the tail of the previous content,
/// which then fails to parse and takes the whole project list with it.
fn registry_lock() -> &'static std::sync::Mutex<()> {
    static LOCK: std::sync::OnceLock<std::sync::Mutex<()>> = std::sync::OnceLock::new();
    LOCK.get_or_init(|| std::sync::Mutex::new(()))
}

/// Write the file whole or not at all: a temporary file next to it, then a
/// rename, which is atomic. A reader either sees the old file or the new one,
/// never half of each.
fn write_registry_atomic(path: &Path, projects: &[Project]) -> Result<(), String> {
    let content = serde_json::to_string_pretty(projects).map_err(|e| e.to_string())?;
    let temp = path.with_extension("json.tmp");
    fs::write(&temp, content).map_err(|e| e.to_string())?;
    fs::rename(&temp, path).map_err(|e| e.to_string())
}

fn write_registry(app: &AppHandle, projects: &[Project]) -> Result<(), String> {
    let path = registry_path(app)?;
    let _guard = registry_lock().lock().map_err(|e| e.to_string())?;
    write_registry_atomic(&path, projects)
}

/// Read-modify-write the registry under the lock, so a change made from one
/// command can't be overwritten by another command's stale copy.
fn update_registry<T>(
    app: &AppHandle,
    change: impl FnOnce(&mut Vec<Project>) -> Result<T, String>,
) -> Result<T, String> {
    let path = registry_path(app)?;
    let _guard = registry_lock().lock().map_err(|e| e.to_string())?;
    let mut projects = match fs::read_to_string(&path) {
        Ok(content) if !content.trim().is_empty() => {
            serde_json::from_str(&content).map_err(|e| e.to_string())?
        }
        _ => Vec::new(),
    };
    let outcome = change(&mut projects)?;
    write_registry_atomic(&path, &projects)?;
    Ok(outcome)
}

// Build a full Project from a folder path by auto-detecting its metadata
// (equilibrium.json if present, else package.json / tauri.conf.json heuristics).
fn project_from_path(path: &Path) -> Project {
    let name = path
        .file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .to_string();
    let (project_type, description, port, instructions, dev_command, install_path, executable_path, links) =
        detect_project_info(path);
    Project {
        name,
        path: path.to_string_lossy().to_string(),
        project_type,
        description,
        port,
        instructions,
        dev_command,
        install_path,
        executable_path,
        links,
        addresses: None,
        aliases: Vec::new(),
    }
}

#[tauri::command]
pub async fn get_projects(app: AppHandle) -> Result<Vec<Project>, String> {
    let mut projects = read_registry(&app)?;
    let store = read_alias_store(&app);
    for p in projects.iter_mut() {
        if let Some(list) = store.get(&p.path) {
            p.aliases = list.clone();
        }
    }
    Ok(projects)
}

#[tauri::command]
pub async fn add_project(app: AppHandle, path: String) -> Result<Project, String> {
    let folder = Path::new(&path);
    if !folder.is_dir() {
        return Err(format!("Not a folder: {path}"));
    }
    let mut projects = read_registry(&app)?;

    let normalized = folder.to_string_lossy().to_string();
    if projects.iter().any(|p| p.path == normalized) {
        return Err("This project is already added.".to_string());
    }

    let project = project_from_path(folder);
    projects.push(project.clone());
    write_registry(&app, &projects)?;
    Ok(project)
}

#[tauri::command]
pub async fn remove_project(app: AppHandle, path: String) -> Result<(), String> {
    let mut projects = read_registry(&app).unwrap_or_default();
    projects.retain(|p| p.path != path);
    let _ = update_alias_store(&app, |store| {
        store.remove(&path);
    });
    // Forgetting a project must not silently destroy its to-do list: the
    // tasks are detached into the Inbox so they stay visible and recoverable.
    crate::todos::orphan_project_todos(&app, &path);
    crate::checks::orphan_project_checks(&app, &path);
    write_registry(&app, &projects)
}

fn detect_project_info(path: &Path) -> (String, Option<String>, Option<u16>, Option<String>, Option<String>, Option<String>, Option<String>, Option<ProjectLinks>) {
    let mut p_type = "Unknown".to_string();
    let mut description = None;
    let mut port = None;
    let mut dev_command = None;
    let mut install_path = None;
    let mut executable_path = None;
    let mut links = None;

    // Check for Equilibrium override first
    if let Ok(content) = fs::read_to_string(path.join("equilibrium.json")) {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&content) {
            if let Some(p) = v["dev"]["port"].as_u64() {
                port = Some(p as u16);
            }
            if let Some(cmd) = v["dev"]["command"].as_str() {
                dev_command = Some(cmd.to_string());
            }
            
            // New installer and executable paths
            if let Some(ip) = v["install_path"].as_str() {
                install_path = Some(ip.to_string());
            }
            if let Some(ep) = v["executable_path"].as_str() {
                executable_path = Some(ep.to_string());
            }

            if let Some(desc) = v["description"].as_str() {
                description = Some(desc.to_string());
            }

            let detected_type = v["type"].as_str().or(v["project_type"].as_str());
            
            if let Some(t) = detected_type {
                p_type = t.to_string();
                let inst = v["instructions"].as_str().map(|s| s.to_string());

                // Parse links
                if let Some(l_val) = v.get("links") {
                    if let Ok(l) = serde_json::from_value::<ProjectLinks>(l_val.clone()) {
                        links = Some(l);
                    }
                }

                return (p_type, description, port, inst, dev_command, install_path, executable_path, links);
            }
        }
    }

    if path.join("src-tauri").exists() {
        p_type = "Tauri".to_string();
        if dev_command.is_none() {
            dev_command = Some("npm run tauri dev".to_string());
        }
        // Try to parse tauri.conf.json for port
        let mut tauri_config_path = path.join("src-tauri/tauri.conf.json");
        if !tauri_config_path.exists() {
             tauri_config_path = path.join("tauri.conf.json"); 
        }
        
        if let Ok(content) = fs::read_to_string(tauri_config_path) {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&content) {
                // v2 schema
                if let Some(p) = v["build"]["devUrl"].as_str() {
                    if let Some(port_str) = p.split(':').last() {
                        port = port_str.parse::<u16>().ok();
                    }
                }
            }
        }
    } else if path.join("package.json").exists() {
        p_type = "Next.js/Node".to_string();
        if dev_command.is_none() {
            dev_command = Some("npm run dev".to_string());
        }
        if let Ok(content) = fs::read_to_string(path.join("package.json")) {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&content) {
                if let Some(dev_script) = v["scripts"]["dev"].as_str() {
                    if let Some(idx) = dev_script.find("-p ") {
                         let sub = &dev_script[idx+3..];
                         if let Some(p) = sub.split_whitespace().next() {
                             port = p.parse::<u16>().ok();
                         }
                    }
                }
            }
        }
    }

    (p_type, description, port, None, dev_command, install_path, executable_path, links)
}

// Opens the app-data dir (settings.json, projects.json, todos.json…) in the
// file manager. Surfaced from Settings so the user can back up or inspect
// their data without hunting for %APPDATA%.
#[tauri::command]
pub async fn open_config_dir(app: AppHandle) -> Result<(), String> {
    let dir = config_dir(&app)?;
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer")
            .arg(&dir)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(not(target_os = "windows"))]
    let _ = dir;
    Ok(())
}

#[tauri::command]
pub async fn open_in_explorer(path: String) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer")
            .arg(&path)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub async fn run_dev_command(path: String, command: String) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("cmd")
            .args(&["/c", "start", "cmd", "/k", &command])
            .current_dir(path)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub async fn open_url(url: String) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        // Web addresses go straight to the system's link handler. Through
        // `cmd /c start`, an `&` in the address (any URL with two parameters)
        // cut it short and ran the rest as a command.
        let lower = url.to_ascii_lowercase();
        // Local files (file:///) too: never through `cmd /c start`.
        if lower.starts_with("http://") || lower.starts_with("https://") || lower.starts_with("file:///") {
            if url.chars().any(|c| c.is_whitespace() || c.is_control() || c == '"') {
                return Err("invalid address".into());
            }
            std::process::Command::new("rundll32.exe")
                .args(&["url.dll,FileProtocolHandler", &url])
                .spawn()
                .map_err(|e| e.to_string())?;
            return Ok(());
        }
        std::process::Command::new("cmd")
            .args(&["/c", "start", &url])
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub async fn open_antigravity(path: String, _env: Option<String>) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        // Unified launcher: use the method that works for other projects
        // ignoring terminal-specific env for the agent launcher.
        std::process::Command::new("cmd")
            .args(&["/c", "start", "", "/b", "antigravity", "."])
            .current_dir(path)
            .creation_flags(0x08000000) // CREATE_NO_WINDOW
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub async fn is_port_open(port: u16) -> bool {
    let v4_addr = format!("127.0.0.1:{}", port).parse();
    if let Ok(addr) = v4_addr {
        if TcpStream::connect_timeout(&addr, Duration::from_millis(150)).is_ok() {
            return true;
        }
    }
    let v6_addr = format!("[::1]:{}", port).parse();
    if let Ok(addr) = v6_addr {
        if TcpStream::connect_timeout(&addr, Duration::from_millis(150)).is_ok() {
            return true;
        }
    }
    false
}

// ── File explorer ───────────────────────────────────────────────────────────
// One level of a directory listing, for the retractable file-tree overlay.
// Lazy: the frontend calls this per folder as the user expands it, so we never
// walk huge trees (node_modules etc.) up front. Directories come before files,
// each group alphabetical (case-insensitive) — the familiar IDE order.

#[derive(Serialize)]
pub struct DirEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
}

// Folders hidden by default — noisy/huge and rarely opened by hand.
const HIDDEN_DIRS: &[&str] = &[
    "node_modules", ".git", ".next", "target", "dist", "out", ".venv",
    "__pycache__", ".turbo", ".cache",
];

#[tauri::command]
pub async fn list_dir(path: String, show_hidden: bool) -> Result<Vec<DirEntry>, String> {
    let rd = fs::read_dir(&path).map_err(|e| format!("read_dir failed: {}", e))?;
    let mut out: Vec<DirEntry> = Vec::new();
    for entry in rd.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
        if !show_hidden && is_dir && HIDDEN_DIRS.contains(&name.as_str()) {
            continue;
        }
        out.push(DirEntry {
            name,
            path: entry.path().to_string_lossy().to_string(),
            is_dir,
        });
    }
    out.sort_by(|a, b| match (a.is_dir, b.is_dir) {
        (true, false) => std::cmp::Ordering::Less,
        (false, true) => std::cmp::Ordering::Greater,
        _ => a.name.to_lowercase().cmp(&b.name.to_lowercase()),
    });
    Ok(out)
}

#[tauri::command]
pub async fn open_path(path: String) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("cmd")
            .args(&["/c", "start", "", &path])
            .creation_flags(0x08000000)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

// Write a UTF-8 text file to an arbitrary path the user already picked via the
// native save dialog. Used by the Time view's CSV export.
#[tauri::command]
pub async fn write_text_file(path: String, content: String) -> Result<(), String> {
    fs::write(&path, content).map_err(|e| format!("write failed: {}", e))
}

#[tauri::command]
pub async fn open_in_vscode(path: String) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("cmd")
            .args(&["/c", "code", &path])
            .creation_flags(0x08000000)
            .spawn()
            .map_err(|e| format!("VS Code not found in PATH. Make sure VS Code is installed and 'code' is in your PATH. Error: {}", e))?;
    }
    Ok(())
}

#[tauri::command]
pub async fn show_in_folder(path: String) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        // On Windows, 'explorer /select,PATH' opens the folder and highlights the file
        std::process::Command::new("explorer")
            .args(&["/select,", &path])
            .creation_flags(0x08000000)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

// Persist edits made in the card's edit form. The frontend still sends the
// historical "equilibrium.json" JSON shape; we parse it and update the matching
// entry (by path) in the internal registry instead of writing a file into the
// project folder.
#[tauri::command]
pub async fn save_project_config(
    app: AppHandle,
    path: String,
    config_json: String,
) -> Result<(), String> {
    let v: serde_json::Value =
        serde_json::from_str(&config_json).map_err(|e| e.to_string())?;

    let str_field = |key: &str| v[key].as_str().filter(|s| !s.is_empty()).map(|s| s.to_string());

    // The frontend may submit a new `path` when the user renamed/moved the
    // project folder. The `path` *argument* is the current registry key.
    let new_path = str_field("path");
    let relocating = new_path.as_deref().map_or(false, |np| np != path);

    let mut projects = read_registry(&app).unwrap_or_default();

    // Don't let a relocation collapse two projects onto the same key.
    if relocating {
        if let Some(np) = new_path.as_deref() {
            if projects.iter().any(|p| p.path == np) {
                return Err(format!("Another project already uses that path: {np}"));
            }
        }
    }

    let project = projects
        .iter_mut()
        .find(|p| p.path == path)
        .ok_or_else(|| format!("Project not found in registry: {path}"))?;

    if let Some(name) = str_field("name") {
        project.name = name;
    }
    if let Some(t) = v["type"].as_str().or(v["project_type"].as_str()) {
        project.project_type = t.to_string();
    }
    project.description = str_field("description");
    project.port = v["dev"]["port"].as_u64().map(|p| p as u16);
    project.dev_command = v["dev"]["command"].as_str().filter(|s| !s.is_empty()).map(|s| s.to_string());
    project.instructions = str_field("instructions");
    project.install_path = str_field("install_path");
    project.executable_path = str_field("executable_path");
    project.links = v
        .get("links")
        .and_then(|l| serde_json::from_value::<ProjectLinks>(l.clone()).ok());
    // Only when the form sent them, so a save that doesn't know about aliases
    // can't wipe the list. Stored in the alias file, not the registry.
    let sent_aliases = v
        .get("aliases")
        .map(|a| serde_json::from_value::<Vec<ProjectAlias>>(a.clone()).unwrap_or_default());
    if relocating {
        if let Some(ref np) = new_path {
            project.path = np.clone();
        }
    }
    let final_path = project.path.clone();

    write_registry(&app, &projects)?;

    if sent_aliases.is_some() || relocating {
        update_alias_store(&app, |store| {
            let previous = store.remove(&path);
            if let Some(list) = sent_aliases.or(previous) {
                store.insert(final_path, list);
            }
        })?;
    }

    // Keep dashboard section membership pointing at the project after a move.
    if relocating {
        if let Some(ref np) = new_path {
            migrate_dashboard_path(&app, &path, np);
        }
    }

    Ok(())
}

// Append one shortcut to a project, touching nothing else. The sidebar's "+"
// uses this: save_project_config rewrites every setting from the card's form,
// so calling it with only an alias would wipe the rest.
#[tauri::command]
pub async fn add_project_alias(app: AppHandle, path: String, alias: ProjectAlias) -> Result<(), String> {
    let projects = read_registry(&app)?;
    let project = projects
        .iter()
        .find(|p| p.path == path)
        .ok_or_else(|| format!("Project not found in registry: {path}"))?;
    // A project the alias file doesn't know yet starts from what an older
    // build left in the registry, so nothing already there is lost.
    let legacy = project.aliases.clone();
    update_alias_store(&app, |store| {
        store.entry(path.clone()).or_insert(legacy).push(alias);
    })
}

// Replace one shortcut, matched by id (the sidebar's pencil: a new target or
// command). Only the shortcut changes: what it pointed to is never touched.
#[tauri::command]
pub async fn update_project_alias(app: AppHandle, path: String, alias: ProjectAlias) -> Result<(), String> {
    let legacy = read_registry(&app)?
        .into_iter()
        .find(|p| p.path == path)
        .map(|p| p.aliases)
        .unwrap_or_default();
    update_alias_store(&app, |store| {
        let list = store.entry(path.clone()).or_insert(legacy);
        if let Some(slot) = list.iter_mut().find(|a| a.id == alias.id) {
            *slot = alias;
        }
    })
}

// Remove one shortcut (the sidebar's ×). Only the shortcut goes: the folder
// or file it points to is never touched.
#[tauri::command]
pub async fn remove_project_alias(app: AppHandle, path: String, alias_id: String) -> Result<(), String> {
    let legacy = read_registry(&app)?
        .into_iter()
        .find(|p| p.path == path)
        .map(|p| p.aliases)
        .unwrap_or_default();
    update_alias_store(&app, |store| {
        store.entry(path.clone()).or_insert(legacy).retain(|a| a.id != alias_id);
    })
}

// Rewrite any dashboard section reference from `old_path` to `new_path` so a
// relocated project stays in the same group instead of falling out of every
// section. Best-effort: dashboard config is non-critical, so failures here are
// swallowed rather than aborting the (already-committed) registry update.
fn migrate_dashboard_path(app: &AppHandle, old_path: &str, new_path: &str) {
    let config_path = match config_file(app, "dashboard.json") {
        Ok(p) if p.exists() => p,
        _ => return,
    };
    let Ok(content) = fs::read_to_string(&config_path) else { return };
    let Ok(mut config) = serde_json::from_str::<crate::dashboard::DashboardConfig>(&content) else { return };

    let mut changed = false;
    for section in &mut config.sections {
        for p in &mut section.project_paths {
            if p == old_path {
                *p = new_path.to_string();
                changed = true;
            }
        }
    }
    if changed {
        if let Ok(out) = serde_json::to_string_pretty(&config) {
            let _ = fs::write(&config_path, out);
        }
    }
}

// Save a clipboard image (raw bytes) to the OS temp dir. Returns the absolute
// path so the frontend can paste it into a terminal where Claude Code (or any
// CLI) can read it as an image input. Files accumulate in
// `%TEMP%\equilibrium-clipboard\paste-<uuid>.<ext>` and are not auto-cleaned
// — the OS's tmp policy + reboots are good enough for this use case.
#[tauri::command]
pub async fn save_clipboard_image(bytes: Vec<u8>, ext: String) -> Result<String, String> {
    use std::fs;
    let safe_ext: String = ext
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(5)
        .collect();
    let extension = if safe_ext.is_empty() { "png".to_string() } else { safe_ext };
    let mut dir = std::env::temp_dir();
    dir.push("equilibrium-clipboard");
    fs::create_dir_all(&dir).map_err(|e| format!("create temp dir failed: {e}"))?;
    let filename = format!("paste-{}.{}", uuid::Uuid::new_v4(), extension);
    let full = dir.join(filename);
    fs::write(&full, &bytes).map_err(|e| format!("write image failed: {e}"))?;
    Ok(full.to_string_lossy().to_string())
}

/// A screenshot pasted into a to-do. Unlike terminal pastes (temp folder,
/// cleaned at startup), a task keeps its link for weeks, so the image goes to
/// Documents\Equilibrium captures\ and is never cleaned. Returns a
/// file:/// URL, which the to-do list shows as a link that opens the image.
#[tauri::command]
pub async fn save_todo_image(app: AppHandle, bytes: Vec<u8>, ext: String) -> Result<String, String> {
    let extension: String = ext.chars().filter(|c| c.is_ascii_alphanumeric()).take(5).collect();
    let extension = if extension.is_empty() { "png".to_string() } else { extension };
    let dir = app
        .path()
        .document_dir()
        .map_err(|e| e.to_string())?
        .join("Equilibrium captures");
    fs::create_dir_all(&dir).map_err(|e| format!("create captures folder failed: {e}"))?;
    let short = uuid::Uuid::new_v4().simple().to_string();
    let full = dir.join(format!("capture-{}.{}", &short[..8], extension));
    fs::write(&full, &bytes).map_err(|e| format!("write image failed: {e}"))?;
    Ok(file_url_of(&full))
}

/// `C:\Users\me\Documents\a b.png` → `file:///C:/Users/me/Documents/a%20b.png`.
fn file_url_of(path: &Path) -> String {
    let p = path.to_string_lossy().replace('\\', "/").replace(' ', "%20");
    format!("file:///{}", p.trim_start_matches('/'))
}

/// Current branch of the repo at `path`, read straight from `.git/HEAD`.
///
/// No subprocess: HEAD is a ~30 byte text file, so this is cheap enough to
/// poll on the sidebar's existing 10s tick. Returns None when the path isn't
/// a repo at all, so the UI can simply render nothing rather than a dash.
#[tauri::command]
pub fn git_branch(path: String) -> Option<String> {
    let root = std::path::Path::new(&path);
    let git = root.join(".git");

    // Worktrees and submodules use a `.git` FILE holding `gitdir: <path>`
    // instead of a directory. Follow the indirection before reading HEAD.
    let git_dir = if git.is_file() {
        let raw = fs::read_to_string(&git).ok()?;
        let target = raw.strip_prefix("gitdir:")?.trim();
        let p = std::path::PathBuf::from(target);
        if p.is_absolute() { p } else { root.join(p) }
    } else {
        git
    };

    let head = fs::read_to_string(git_dir.join("HEAD")).ok()?;
    let head = head.trim();

    match head.strip_prefix("ref: refs/heads/") {
        Some(branch) if !branch.is_empty() => Some(branch.to_string()),
        // Detached HEAD (rebase, bisect, checked-out tag): HEAD holds a raw
        // SHA. Show the short form rather than 40 characters of noise.
        _ if head.len() >= 7 && head.chars().all(|c| c.is_ascii_hexdigit()) => {
            Some(head[..7].to_string())
        }
        _ => None,
    }
}

/// Local branches of the repo at `path`. Empty when it isn't a repo, so the
/// UI can simply not offer the menu.
#[tauri::command]
pub fn git_branches(path: String) -> Result<Vec<String>, String> {
    let mut cmd = std::process::Command::new("git");
    cmd.args(["-C", &path, "branch", "--format=%(refname:short)"]);
    #[cfg(target_os = "windows")]
    cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    let out = cmd.output().map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Ok(Vec::new());
    }
    Ok(String::from_utf8_lossy(&out.stdout)
        .lines()
        .map(|l| l.trim().to_string())
        .filter(|l| !l.is_empty())
        .collect())
}

/// Switch branch. Deliberately a plain `checkout`: git refuses when the working
/// tree holds changes the switch would overwrite, and that refusal IS the
/// safety net. We surface git's own message instead of forcing anything, so a
/// user with unsaved work is told, never silently overwritten.
#[tauri::command]
pub fn git_checkout(path: String, branch: String) -> Result<(), String> {
    let mut cmd = std::process::Command::new("git");
    cmd.args(["-C", &path, "checkout", &branch]);
    #[cfg(target_os = "windows")]
    cmd.creation_flags(0x08000000);
    let out = cmd.output().map_err(|e| e.to_string())?;
    if out.status.success() {
        return Ok(());
    }
    let msg = String::from_utf8_lossy(&out.stderr).trim().to_string();
    Err(if msg.is_empty() { "git checkout failed".to_string() } else { msg })
}

// ── Project addresses (localhost ports) ─────────────────────────────────────
// A project can serve several local addresses (a web app on 3000, an API on
// 8000, a Storybook on 6006…). The dashboard needs a *candidate* list before
// the user has curated anything, so we read the project's own files for port
// numbers. Detection is a suggestion, never an override: as soon as the user
// edits the list it is stored in the registry and detection stops being
// consulted for that project.

/// Pull a port out of a command line: `-p 3000`, `--port 3000`,
/// `--port=3000`, `PORT=3000`. Returns the first one found.
fn port_in_command(cmd: &str) -> Option<u16> {
    let tokens: Vec<&str> = cmd.split_whitespace().collect();
    for (i, tok) in tokens.iter().enumerate() {
        let value = if *tok == "-p" || *tok == "--port" {
            tokens.get(i + 1).copied()
        } else if let Some(rest) = tok.strip_prefix("--port=") {
            Some(rest)
        } else if let Some(rest) = tok.strip_prefix("PORT=") {
            Some(rest)
        } else {
            None
        };
        if let Some(v) = value {
            if let Ok(p) = v.trim_matches(|c: char| !c.is_ascii_digit()).parse::<u16>() {
                if p >= 1024 {
                    return Some(p);
                }
            }
        }
    }
    None
}

/// Host-side ports from a docker-compose file. Only lines inside a `ports:`
/// block count, so an `expose:` or a stray number elsewhere is ignored.
/// Handles `- "8080:80"`, `- 8080:80` and `- 127.0.0.1:8080:80`.
fn compose_ports(text: &str) -> Vec<u16> {
    let mut out = Vec::new();
    let mut in_ports = false;
    let mut block_indent = 0usize;
    for line in text.lines() {
        let indent = line.len() - line.trim_start().len();
        let trimmed = line.trim();
        if trimmed.starts_with('#') || trimmed.is_empty() {
            continue;
        }
        if in_ports {
            if !trimmed.starts_with('-') || indent <= block_indent {
                in_ports = false;
            } else {
                let item = trimmed.trim_start_matches('-').trim().trim_matches(['"', '\''].as_ref());
                let parts: Vec<&str> = item.split(':').collect();
                let host = match parts.len() {
                    3 => parts[1],
                    2 => parts[0],
                    _ => continue,
                };
                if let Ok(p) = host.parse::<u16>() {
                    out.push(p);
                }
                continue;
            }
        }
        if trimmed == "ports:" {
            in_ports = true;
            block_indent = indent;
        }
    }
    out
}

/// Turn a package.json script name into an address label. "dev" / "start" /
/// "serve" carry no information, so the project's own name reads better;
/// "dev:api" is about the api, and says so.
fn script_label(script: &str, project_name: &str) -> String {
    let tail = script.rsplit(':').next().unwrap_or(script);
    if matches!(
        tail.to_ascii_lowercase().as_str(),
        "dev" | "start" | "serve" | "develop" | "watch"
    ) {
        return project_name.to_string();
    }
    let mut chars = tail.chars();
    match chars.next() {
        Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
        None => project_name.to_string(),
    }
}

/// The port a framework listens on when nothing says otherwise. Guessing is
/// fine here: the address carries `auto_port`, so the first time the server
/// actually runs, the real number replaces this one.
fn framework_default_port(package_json: &serde_json::Value) -> Option<u16> {
    let has = |name: &str| {
        package_json["dependencies"].get(name).is_some()
            || package_json["devDependencies"].get(name).is_some()
    };
    if has("expo") {
        Some(8081)
    } else if has("next")
        || has("nuxt")
        || has("@remix-run/dev")
        || has("@nestjs/core")
        || has("express")
        || has("fastify")
    {
        Some(3000)
    } else if has("@angular/cli") {
        Some(4200)
    } else if has("astro") {
        Some(4321)
    } else if has("vite") || has("@sveltejs/kit") {
        Some(5173)
    } else {
        None
    }
}

/// `PORT=` out of an env file, when it names a usable port.
fn env_port(path: &Path) -> Option<u16> {
    let content = fs::read_to_string(path).ok()?;
    content.lines().find_map(|line| {
        let line = line.trim();
        if line.starts_with('#') {
            return None;
        }
        let rest = line.strip_prefix("PORT=")?;
        rest.trim().trim_matches('"').parse::<u16>().ok().filter(|p| *p >= 1024)
    })
}

/// The apps of a workspace-style project: one level down in the usual folders.
/// Each becomes its own address, whether or not it is running — which is the
/// point of listing them: you can switch on an app that is currently off.
fn detect_workspace_apps(root: &Path) -> Vec<ProjectAddress> {
    let mut out = Vec::new();
    // A workspace repo drives its apps from the root: `pnpm dev:api`, not
    // `pnpm dev` inside apps/api. When such a script exists it is the command
    // the project's own people use, so it is the one to run.
    let root_scripts = fs::read_to_string(root.join("package.json"))
        .ok()
        .and_then(|c| serde_json::from_str::<serde_json::Value>(&c).ok());
    let manager = package_manager_for(root);
    for group in ["apps", "packages", "services", "sites"] {
        let Ok(entries) = fs::read_dir(root.join(group)) else {
            continue;
        };
        for entry in entries.flatten() {
            let dir = entry.path();
            if !dir.is_dir() {
                continue;
            }
            let Ok(content) = fs::read_to_string(dir.join("package.json")) else {
                continue;
            };
            let Ok(v) = serde_json::from_str::<serde_json::Value>(&content) else {
                continue;
            };
            // A library has no dev script; only something startable is an
            // address. Its own script wins, then its .env, then the framework.
            let Some(script) = v["scripts"]["dev"].as_str().or(v["scripts"]["start"].as_str()) else {
                continue;
            };
            let port = port_in_command(script)
                .or_else(|| {
                    [".env", ".env.local", ".env.development"]
                        .iter()
                        .find_map(|name| env_port(&dir.join(name)))
                })
                .or_else(|| framework_default_port(&v));
            let Some(port) = port else { continue };

            let folder_name = dir.file_name().unwrap_or_default().to_string_lossy().to_string();
            let mut chars = folder_name.chars();
            let Some(first) = chars.next() else { continue };
            // `dev:<app>` at the root, else `start:<app>`, else nothing and
            // the app's own dev script runs from its own folder.
            let root_script = ["dev", "start"].iter().find_map(|prefix| {
                let key = format!("{prefix}:{folder_name}");
                root_scripts
                    .as_ref()
                    .and_then(|v| v["scripts"][&key].as_str())
                    .map(|_| key)
            });

            out.push(ProjectAddress {
                id: format!("auto-{group}-{folder_name}"),
                name: first.to_uppercase().collect::<String>() + chars.as_str(),
                port,
                command: root_script.map(|key| {
                    if manager == "npm" {
                        format!("npm run {key}")
                    } else {
                        format!("{manager} {key}")
                    }
                }),
                folder: Some(format!("{group}/{folder_name}")),
                auto_name: true,
                auto_port: true,
            });
        }
    }
    out
}

/// Candidate addresses read from the project's own files. Ordered, deduped by
/// port, and capped so a sprawling monorepo can't flood the dashboard.
pub fn detect_addresses(path: &Path) -> Vec<ProjectAddress> {
    let mut found: Vec<(String, u16)> = Vec::new();

    // The project's own name is the label for anything that isn't clearly a
    // separate piece: a one-app project's dev server is just "the project".
    let project_name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "Dev server".to_string());

    // package.json scripts. A generic script name ("dev", "start") says
    // nothing, so those take the project's name; a qualified one ("dev:api")
    // names the piece it starts.
    if let Ok(content) = fs::read_to_string(path.join("package.json")) {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&content) {
            if let Some(scripts) = v["scripts"].as_object() {
                for (name, cmd) in scripts {
                    if let Some(port) = cmd.as_str().and_then(port_in_command) {
                        found.push((script_label(name, &project_name), port));
                    }
                }
            }
        }
    }

    // Tauri dev server.
    let mut tauri_conf = path.join("src-tauri/tauri.conf.json");
    if !tauri_conf.exists() {
        tauri_conf = path.join("tauri.conf.json");
    }
    if let Ok(content) = fs::read_to_string(tauri_conf) {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&content) {
            if let Some(url) = v["build"]["devUrl"].as_str() {
                if let Some(p) = url.rsplit(':').next().and_then(|s| {
                    s.trim_matches(|c: char| !c.is_ascii_digit()).parse::<u16>().ok()
                }) {
                    found.push((project_name.clone(), p));
                }
            }
        }
    }

    // Docker compose services.
    for file in ["docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml"] {
        if let Ok(content) = fs::read_to_string(path.join(file)) {
            for p in compose_ports(&content) {
                found.push((format!("Docker {p}"), p));
            }
        }
    }

    // .env files.
    for file in [".env", ".env.local", ".env.development"] {
        if let Ok(content) = fs::read_to_string(path.join(file)) {
            for line in content.lines() {
                let line = line.trim();
                if line.starts_with('#') {
                    continue;
                }
                if let Some(rest) = line.strip_prefix("PORT=") {
                    if let Ok(p) = rest.trim().trim_matches('"').parse::<u16>() {
                        if p >= 1024 {
                            found.push((project_name.clone(), p));
                        }
                    }
                }
            }
        }
    }

    let mut seen = std::collections::HashSet::new();
    found
        .into_iter()
        .filter(|(_, port)| seen.insert(*port))
        .take(12)
        .map(|(name, port)| ProjectAddress {
            auto_name: true,
            auto_port: true,
            folder: None,
            id: format!("auto-{port}"),
            name,
            port,
            command: None,
        })
        .collect()
}

/// Which package manager a project's scripts should be run with. A pnpm
/// workspace's `npm run dev` can miss workspace-linked binaries, so guessing
/// from the lockfile beats assuming npm.
pub fn package_manager_for(dir: &Path) -> &'static str {
    if dir.join("pnpm-lock.yaml").exists() {
        "pnpm"
    } else if dir.join("yarn.lock").exists() {
        "yarn"
    } else if dir.join("bun.lockb").exists() || dir.join("bun.lock").exists() {
        "bun"
    } else {
        "npm"
    }
}

#[tauri::command]
pub async fn project_package_manager(path: String) -> Result<String, String> {
    Ok(package_manager_for(Path::new(&path)).to_string())
}

/// One-off cleanup of addresses that were never real.
///
/// An earlier version adopted anything that listened from inside a project
/// folder — which included the editors, agents and language servers that run
/// there, each on a port of its own choosing. That left projects carrying
/// dozens of invented addresses, and no reasonable way to delete them one by
/// one.
///
/// Swept: an address Equilibrium named itself, with no folder and no command
/// of its own, on a port the project never declared AND that nobody would pick
/// by hand — 26650, 18980, 12172. A name the user typed, a folder, a command,
/// or an ordinary port like 3005 all spare the row; and a real server still
/// running is simply adopted again on the next scan.
#[tauri::command]
pub async fn sweep_invented_addresses(app: AppHandle) -> Result<usize, String> {
    let settings_path = config_dir(&app)?.join("settings.json");
    let mut settings: AppSettings = fs::read_to_string(&settings_path)
        .ok()
        .and_then(|c| serde_json::from_str(&c).ok())
        .unwrap_or(AppSettings {
            default_agent_command: None,
            addresses_swept: None,
        });
    if settings.addresses_swept == Some(true) {
        return Ok(0);
    }

    let removed = update_registry(&app, |projects| {
        let mut removed = 0usize;
        for project in projects.iter_mut() {
            let declared = project.port;
            if let Some(addresses) = project.addresses.as_mut() {
                let before = addresses.len();
                addresses.retain(|a| {
                    let invented = a.auto_name
                        && a.folder.is_none()
                        && a.command.is_none()
                        && Some(a.port) != declared
                        && !crate::ports::is_plain_dev_port(a.port);
                    !invented
                });
                removed += before - addresses.len();
            }
        }
        Ok(removed)
    })?;

    settings.addresses_swept = Some(true);
    let content = serde_json::to_string_pretty(&settings).map_err(|e| e.to_string())?;
    fs::write(&settings_path, content).map_err(|e| e.to_string())?;
    Ok(removed)
}

/// Two addresses must never share an id: the UI edits and deletes by id, so a
/// collision means editing one row edits the other and deleting one deletes
/// both. Ids used to be derived from the port ("auto-3001"), which collides as
/// soon as an address is moved off a port and a new server takes it. Duplicates
/// are rewritten to a fresh id, keeping the first occurrence as it was.
fn ensure_unique_ids(list: &mut [ProjectAddress]) -> bool {
    let mut seen = std::collections::HashSet::new();
    let mut changed = false;
    for address in list.iter_mut() {
        if address.id.trim().is_empty() || !seen.insert(address.id.clone()) {
            address.id = uuid::Uuid::new_v4().to_string();
            seen.insert(address.id.clone());
            changed = true;
        }
    }
    changed
}

/// The addresses to show for a project: the user's curated list, plus any app
/// of the project that isn't in it yet.
///
/// The merge matters in a workspace-style repo. The saved list only ever knew
/// about servers that had run at least once, so an app you hadn't started was
/// invisible — and there is no switching on something you can't see. Apps are
/// matched by folder, so a row you renamed or re-pointed is never duplicated.
#[tauri::command]
pub async fn project_addresses_get(app: AppHandle, path: String) -> Result<Vec<ProjectAddress>, String> {
    let projects = read_registry(&app).unwrap_or_default();
    let project = projects.iter().find(|p| p.path == path);
    let root = Path::new(&path);

    // An empty saved list is not a decision, it's an empty list: the user
    // deleted the rows, or an older version saved nothing. Falling back to
    // detection means a project can't end up with no addresses at all and no
    // way back short of adding one by hand.
    let mut list = match project.and_then(|p| p.addresses.clone()).filter(|l| !l.is_empty()) {
        Some(saved) => saved,
        None => {
            let mut detected = detect_addresses(root);
            if let Some(port) = project.and_then(|p| p.port) {
                if !detected.iter().any(|a| a.port == port) {
                    detected.insert(
                        0,
                        ProjectAddress {
                            id: format!("auto-{port}"),
                            name: root
                                .file_name()
                                .map(|n| n.to_string_lossy().to_string())
                                .unwrap_or_else(|| "Dev server".to_string()),
                            port,
                            command: None,
                            folder: None,
                            auto_name: true,
                            auto_port: true,
                        },
                    );
                }
            }
            detected
        }
    };

    for app_address in detect_workspace_apps(root) {
        if list.iter().any(|a| a.folder == app_address.folder) {
            continue;
        }
        list.push(app_address);
    }

    // Repair lists written before ids were guaranteed unique, and persist both
    // that and the newly-found apps so this settles after one read.
    let dirty = ensure_unique_ids(&mut list);
    let changed = dirty || project.map_or(true, |p| p.addresses.as_ref() != Some(&list));
    if changed {
        let saved = list.clone();
        let _ = update_registry(&app, move |projects| {
            if let Some(p) = projects.iter_mut().find(|p| p.path == path) {
                p.addresses = Some(saved);
            }
            Ok(())
        });
    }

    Ok(list)
}

#[tauri::command]
pub async fn project_addresses_save(
    app: AppHandle,
    path: String,
    mut addresses: Vec<ProjectAddress>,
) -> Result<(), String> {
    ensure_unique_ids(&mut addresses);
    update_registry(&app, move |projects| {
        let project = projects
            .iter_mut()
            .find(|p| p.path == path)
            .ok_or_else(|| format!("Project not found in registry: {path}"))?;
        project.addresses = Some(addresses);
        Ok(())
    })
}

#[cfg(test)]
mod address_tests {
    use super::*;

    #[test]
    fn reads_the_port_out_of_a_dev_script() {
        assert_eq!(port_in_command("next dev -p 5173"), Some(5173));
        assert_eq!(port_in_command("vite --port 4000"), Some(4000));
        assert_eq!(port_in_command("vite --port=4001"), Some(4001));
        assert_eq!(port_in_command("PORT=8000 node server.js"), Some(8000));
        assert_eq!(port_in_command("next build"), None);
        // Reserved ports are never a candidate: the switch could not work.
        assert_eq!(port_in_command("serve -p 80"), None);
    }

    #[test]
    fn finds_the_apps_of_a_workspace_project() {
        // thcenter's own layout: apps/* with their own package.json. Detection
        // must list them whether or not anything is running.
        let root = Path::new(r"C:\dev\Git Perso\thcenter");
        if !root.join("apps").exists() {
            return; // not on this machine; the rest of the suite still holds
        }
        let apps = detect_workspace_apps(root);
        let names: Vec<&str> = apps.iter().map(|a| a.name.as_str()).collect();
        for expected in ["Api", "Console", "Traveller", "Business"] {
            assert!(names.contains(&expected), "expected {expected} among {names:?}");
        }
        for app in &apps {
            assert!(app.folder.is_some(), "an app address must carry its folder: {app:?}");
            assert!(app.auto_port, "a detected port is a guess: {app:?}");
        }
    }

    #[test]
    fn labels_generic_scripts_with_the_project_name() {
        assert_eq!(script_label("dev", "Equilibrium"), "Equilibrium");
        assert_eq!(script_label("start", "Equilibrium"), "Equilibrium");
        assert_eq!(script_label("dev:api", "thcenter"), "Api");
        assert_eq!(script_label("storybook", "thcenter"), "Storybook");
    }

    #[test]
    fn reads_host_ports_from_a_compose_file() {
        let yaml = r#"
services:
  web:
    image: nginx
    ports:
      - "8080:80"
      - 9090:9090
      - 127.0.0.1:7000:7000
    expose:
      - 5555
  db:
    image: postgres
    environment:
      POSTGRES_PORT: 1234
"#;
        assert_eq!(compose_ports(yaml), vec![8080, 9090, 7000]);
    }

    #[test]
    fn detects_this_projects_own_dev_server() {
        // Equilibrium's package.json has `"dev": "next dev -p 5173"`, and its
        // tauri.conf.json points at the same port — one address, not two.
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
        let found = detect_addresses(root);
        assert!(
            found.iter().any(|a| a.port == 5173),
            "expected port 5173 among {found:?}"
        );
        // A single-app project's dev server is named after the project, not
        // after the script that happens to start it.
        assert!(
            found.iter().any(|a| a.port == 5173 && a.name == "Equilibrium" && a.auto_name),
            "expected the 5173 address to be named after the project: {found:?}"
        );
        let mut ports: Vec<u16> = found.iter().map(|a| a.port).collect();
        let before = ports.len();
        ports.dedup();
        assert_eq!(before, ports.len(), "duplicate ports in {found:?}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_pasted_capture_becomes_a_file_link() {
        let path = Path::new(r"C:\Users\me\Documents\Equilibrium captures\capture-1a2b3c4d.png");
        assert_eq!(
            file_url_of(path),
            "file:///C:/Users/me/Documents/Equilibrium%20captures/capture-1a2b3c4d.png"
        );
    }

    #[test]
    fn a_save_keeps_the_previous_whole_version() {
        let dir = std::env::temp_dir().join(format!("eq-session-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("workspace_session.json");
        write_keeping_previous(&path, r#"{"v":1}"#).unwrap();
        write_keeping_previous(&path, r#"{"v":2}"#).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), r#"{"v":2}"#);
        assert_eq!(fs::read_to_string(previous_of(&path)).unwrap(), r#"{"v":1}"#);
        // A file a crash cut short is not kept as "previous".
        fs::write(&path, r#"{"v":3"#).unwrap();
        write_keeping_previous(&path, r#"{"v":4}"#).unwrap();
        assert_eq!(fs::read_to_string(previous_of(&path)).unwrap(), r#"{"v":1}"#);
        assert!(!path.with_extension("json.tmp").exists());
        let _ = fs::remove_dir_all(&dir);
    }
}
