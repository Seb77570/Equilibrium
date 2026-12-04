// Extra app windows (Ctrl+N): the same app in a second window, typically one
// per screen to work on two conversations at once.
//
// All windows show the same projects and tabs (the main window keeps and
// saves that list; the others mirror it, see workspaceSync.ts). A terminal
// tab is LIVE in one window only, its "owner"; the other windows show it
// hatched. Taking it over moves the view only: the terminal (and the Claude
// in it) keeps running in this process the whole time. A tab nobody claimed
// belongs to the main window, so when an extra window closes, its tabs
// simply come back to the main one. Closing the main window closes the app.
//
// The extra windows open at quit time come back at the next start, where
// they were, with their own tabs live in them (windows.json). The file is
// kept up to date as windows move and tabs change hands, not only at quit:
// an update's installer ends the app without a clean quit.
//
// The earlier "detach a tab" windows failed with a blank zombie window. Two
// WebView2 rules explain it, both followed here: a window must be created
// from an async command (a sync one runs on the main thread and deadlocks
// on Windows), and every window must use the main window's browser
// arguments (WebView2 refuses a second set of arguments for the same data
// folder).

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindowBuilder};

pub const EXTRA_PREFIX: &str = "win-";

/// Must match tauri.conf.json's main window (see the note above).
const BROWSER_ARGS: &str = "--allow-running-insecure-content --disable-features=SameSiteByDefaultCookies,CookiesWithoutSameSiteMustBeSecure,PartitionedCookies,ThirdPartyStoragePartitioning,msSameSiteCookieBlock,AutoupgradeMixedContent,BlockInsecurePrivateNetworkRequests";

/// Where the UI is served in release builds (set once the static server runs).
pub static UI_URL: OnceLock<String> = OnceLock::new();

/// Sent to every window when a tab changes owner.
pub const TAB_OWNERS_CHANGED: &str = "eq-tab-owners";

/// Set while the app quits: the extra windows closing then must not be
/// forgotten (they are to come back next time).
static EXITING: AtomicBool = AtomicBool::new(false);

/// tab id → label of the window it is live in. Absent = the main window.
fn owners() -> &'static Mutex<HashMap<String, String>> {
    static R: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
    R.get_or_init(|| Mutex::new(HashMap::new()))
}

fn announce(app: &AppHandle) {
    let map = owners().lock().map(|r| r.clone()).unwrap_or_default();
    let _ = app.emit(TAB_OWNERS_CHANGED, map);
}

/// One extra window as it is remembered between runs (physical pixels).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct SavedWindow {
    pub label: String,
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub maximized: bool,
    /// Tabs live in this window.
    pub tabs: Vec<String>,
}

fn windows_file(app: &AppHandle) -> Option<std::path::PathBuf> {
    crate::project::config_file(app, if cfg!(debug_assertions) { "windows.dev.json" } else { "windows.json" }).ok()
}

fn ui_url(app: &AppHandle) -> Result<WebviewUrl, String> {
    // Same address as the main window: the dev server in `tauri dev`, the
    // local static server in an installed build.
    let main_url = app
        .get_webview_window("main")
        .and_then(|w| w.url().ok())
        .filter(|u| u.scheme().starts_with("http"));
    Ok(match (main_url, UI_URL.get()) {
        (Some(mut u), _) => {
            u.set_path("/");
            u.set_query(None);
            u.set_fragment(None);
            WebviewUrl::External(u)
        }
        (None, Some(u)) => WebviewUrl::External(u.parse().map_err(|e| format!("{e:?}"))?),
        (None, None) => WebviewUrl::App(std::path::PathBuf::from("")),
    })
}

/// True when the saved spot is still on a connected screen.
fn on_a_screen(app: &AppHandle, s: &SavedWindow) -> bool {
    let Ok(monitors) = app.available_monitors() else { return false };
    // The title bar's middle, a little below the top edge.
    let (px, py) = (s.x + s.width as i32 / 2, s.y + 20);
    monitors.iter().any(|m| {
        let p = m.position();
        let z = m.size();
        px >= p.x && px < p.x + z.width as i32 && py >= p.y && py < p.y + z.height as i32
    })
}

fn build_window(app: &AppHandle, label: &str, saved: Option<&SavedWindow>) -> Result<(), String> {
    let n = label.trim_start_matches(EXTRA_PREFIX);
    let window = WebviewWindowBuilder::new(app, label, ui_url(app)?)
        .title(format!("Equilibrium Dashboard ({n})"))
        .inner_size(1200.0, 800.0)
        .min_inner_size(600.0, 400.0)
        .resizable(true)
        .visible(saved.is_none())
        .disable_drag_drop_handler()
        .additional_browser_args(BROWSER_ARGS)
        .build()
        .map_err(|e| e.to_string())?;
    #[cfg(target_os = "windows")]
    crate::disable_webview2_browser_accelerators(&window);
    if let Some(s) = saved {
        if on_a_screen(app, s) {
            let _ = window.set_size(PhysicalSize::new(s.width.max(600), s.height.max(400)));
            let _ = window.set_position(PhysicalPosition::new(s.x, s.y));
        }
        if s.maximized {
            let _ = window.maximize();
        }
        let _ = window.show();
    } else {
        let _ = window.set_focus();
    }
    Ok(())
}

#[tauri::command]
pub async fn open_new_window(app: AppHandle) -> Result<String, String> {
    let label = (2..100)
        .map(|n| format!("{EXTRA_PREFIX}{n}"))
        .find(|l| app.get_webview_window(l).is_none())
        .ok_or("Too many windows")?;
    build_window(&app, &label, None)?;
    schedule_save(&app);
    Ok(label)
}

/// This window takes these tabs: they go live here and hatched elsewhere.
#[tauri::command]
pub fn claim_tabs(app: AppHandle, window: tauri::Window, ids: Vec<String>) {
    if let Ok(mut r) = owners().lock() {
        claim(&mut r, window.label(), ids);
    }
    announce(&app);
    schedule_save(&app);
}

fn claim(r: &mut HashMap<String, String>, label: &str, ids: Vec<String>) {
    for id in ids {
        if label == "main" {
            r.remove(&id);
        } else {
            r.insert(id, label.to_string());
        }
    }
}

#[tauri::command]
pub fn tab_owners() -> HashMap<String, String> {
    owners().lock().map(|r| r.clone()).unwrap_or_default()
}

/// Window gone: its tabs go back to the main window. The main window takes
/// the whole app with it (the extra windows stay remembered).
pub fn on_destroyed(app: &AppHandle, label: &str) {
    if label == "main" {
        save_now(app);
        EXITING.store(true, Ordering::SeqCst);
        app.exit(0);
        return;
    }
    if EXITING.load(Ordering::SeqCst) {
        return;
    }
    if let Ok(mut r) = owners().lock() {
        release(&mut r, label);
    }
    announce(app);
    schedule_save(app);
}

/// An extra window moved or changed size: remember it.
pub fn on_moved(app: &AppHandle, label: &str) {
    if label.starts_with(EXTRA_PREFIX) {
        schedule_save(app);
    }
}

fn release(r: &mut HashMap<String, String>, label: &str) {
    r.retain(|_, owner| owner != label);
}

fn snapshot(app: &AppHandle) -> Vec<SavedWindow> {
    let owners = owners().lock().map(|r| r.clone()).unwrap_or_default();
    let mut list: Vec<SavedWindow> = app
        .webview_windows()
        .into_iter()
        .filter(|(label, _)| label.starts_with(EXTRA_PREFIX))
        .filter_map(|(label, w)| {
            let maximized = w.is_maximized().unwrap_or(false);
            let pos = w.outer_position().ok()?;
            let size = w.outer_size().ok()?;
            let mut tabs: Vec<String> = owners
                .iter()
                .filter(|(_, o)| **o == label)
                .map(|(id, _)| id.clone())
                .collect();
            tabs.sort();
            Some(SavedWindow { label, x: pos.x, y: pos.y, width: size.width, height: size.height, maximized, tabs })
        })
        .collect();
    list.sort_by(|a, b| a.label.cmp(&b.label));
    list
}

fn save_now(app: &AppHandle) {
    if EXITING.load(Ordering::SeqCst) {
        return;
    }
    let Some(path) = windows_file(app) else { return };
    if let Ok(json) = serde_json::to_string_pretty(&snapshot(app)) {
        let _ = crate::project::write_keeping_previous(&path, &json);
    }
}

/// Saves half a second after the last change (a window drag sends many).
fn schedule_save(app: &AppHandle) {
    static GEN: AtomicU64 = AtomicU64::new(0);
    let gen = GEN.fetch_add(1, Ordering::SeqCst) + 1;
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(500));
        if GEN.load(Ordering::SeqCst) == gen {
            save_now(&app);
        }
    });
}

/// At start: the extra windows open at the last quit come back. Their tabs
/// are theirs from the first moment, so the main window never shows them live.
pub fn restore_windows(app: &AppHandle) {
    let saved: Vec<SavedWindow> = windows_file(app)
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    let saved: Vec<SavedWindow> = saved.into_iter().filter(|s| s.label.starts_with(EXTRA_PREFIX)).collect();
    if saved.is_empty() {
        return;
    }
    if let Ok(mut r) = owners().lock() {
        for s in &saved {
            claim(&mut r, &s.label, s.tabs.clone());
        }
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        // Let the main window find its address first (release: the local server).
        tokio::time::sleep(std::time::Duration::from_millis(800)).await;
        for s in saved {
            if app.get_webview_window(&s.label).is_some() {
                continue;
            }
            if let Err(e) = build_window(&app, &s.label, Some(&s)) {
                eprintln!("[windows] could not reopen {}: {e}", s.label);
                if let Ok(mut r) = owners().lock() {
                    release(&mut r, &s.label);
                }
            }
        }
        announce(&app);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claiming_moves_a_tab_and_main_is_the_default() {
        let mut r = HashMap::new();
        claim(&mut r, "win-2", vec!["a".into(), "b".into()]);
        assert_eq!(r.get("a").map(String::as_str), Some("win-2"));
        // The main window taking it back = no entry (main is the default).
        claim(&mut r, "main", vec!["a".into()]);
        assert!(r.get("a").is_none());
        assert_eq!(r.get("b").map(String::as_str), Some("win-2"));
    }

    #[test]
    fn closing_a_window_gives_its_tabs_back() {
        let mut r = HashMap::new();
        claim(&mut r, "win-2", vec!["a".into()]);
        claim(&mut r, "win-3", vec!["b".into()]);
        release(&mut r, "win-2");
        assert!(r.get("a").is_none());
        assert_eq!(r.get("b").map(String::as_str), Some("win-3"));
    }

    #[test]
    fn a_saved_window_reads_back() {
        let s = SavedWindow {
            label: "win-2".into(),
            x: -1920,
            y: 0,
            width: 1600,
            height: 900,
            maximized: true,
            tabs: vec!["t1".into()],
        };
        let json = serde_json::to_string(&vec![s.clone()]).unwrap();
        let back: Vec<SavedWindow> = serde_json::from_str(&json).unwrap();
        assert_eq!(back, vec![s]);
    }
}
