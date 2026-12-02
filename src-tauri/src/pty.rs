use portable_pty::{CommandBuilder, NativePtySystem, PtySize, PtySystem};

use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::{Arc, Mutex};
use std::thread;
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

pub struct PtySession {
    pub pty: Box<dyn portable_pty::MasterPty + Send>,
    pub writer: Box<dyn Write + Send>,
    pub child_pid: Option<u32>,
    // Capped copy of everything the reader thread has read from the PTY.
    // Tauri `emit`s from the reader thread can be dropped before the webview's
    // JS listener is live (WebView2 IPC is congested at startup — the first
    // prompt bytes are the usual victim). This buffer is the source of truth
    // so the frontend can replay output that never reached xterm. Shared with
    // the reader thread via Arc.
    pub output_log: Arc<Mutex<OutputLog>>,
}

/// The raw PTY bytes we keep for replay, plus where they sit in the full
/// stream. `start` is the absolute offset of `bytes[0]`: the log is trimmed
/// from the front as it grows, so without it we could not answer "give me
/// everything from offset N", which is how a dropped event gets repaired.
pub struct OutputLog {
    pub bytes: Vec<u8>,
    pub start: u64,
}

// Keep at most this many bytes of scrollback for replay. We only ever replay
// to recover the *initial* screen on a missed-event race, so the tail is all
// that matters; this caps memory at ~256 KB per live terminal.
const OUTPUT_LOG_CAP: usize = 256 * 1024;

/// Decode everything complete in `pending`, leaving a truncated trailing
/// character in place for the next read to finish.
///
/// The PTY hands out arbitrary byte slices, so a 2-4 byte character — é, the
/// box-drawing rules Claude's tables are made of, ✅, any emoji — straddles a
/// read boundary every few KB of output. Decoding each read on its own (what
/// `from_utf8_lossy` per chunk did) turned both halves into replacement
/// characters, which is where random wrong letters inside otherwise correct
/// lines came from. Bytes that are genuinely invalid, rather than merely
/// unfinished, still become U+FFFD so the stream can never stall on them.
/// Returns the decoded text AND the number of raw bytes it consumed. That byte
/// count is what lets the frontend detect a dropped event: every emitted chunk
/// carries its absolute position in the raw stream, and the same positions
/// address `output_log`, so a gap can be re-fetched exactly.
fn drain_utf8(pending: &mut Vec<u8>) -> (String, usize) {
    let mut out = String::new();
    let mut used = 0usize;
    loop {
        match std::str::from_utf8(pending) {
            Ok(s) => {
                out.push_str(s);
                used += pending.len();
                pending.clear();
                return (out, used);
            }
            Err(e) => {
                let valid = e.valid_up_to();
                if valid > 0 {
                    // Safe: from_utf8 just told us this prefix is valid.
                    out.push_str(std::str::from_utf8(&pending[..valid]).unwrap_or(""));
                }
                match e.error_len() {
                    // Real garbage: mark it and carry on decoding the rest.
                    Some(bad) => {
                        pending.drain(..valid + bad);
                        used += valid + bad;
                        out.push('\u{FFFD}');
                    }
                    // Truncated character: keep its bytes for the next read.
                    None => {
                        pending.drain(..valid);
                        used += valid;
                        return (out, used);
                    }
                }
            }
        }
    }
}

// Kill the child process and any descendants it spawned.
// Critical for dev workspaces where `npm run dev` forks `node`: killing only
// the shell leaves `node` orphaned with the dev port still bound.
fn kill_process_tree(pid: u32) {
    #[cfg(target_os = "windows")]
    {
        let _ = std::process::Command::new("taskkill")
            .args(["/F", "/T", "/PID", &pid.to_string()])
            .creation_flags(0x08000000) // CREATE_NO_WINDOW — don't flash a console
            .output();
    }
    #[cfg(not(target_os = "windows"))]
    {
        // Negative PID targets the process group, which catches children
        // started by the shell.
        let _ = std::process::Command::new("kill")
            .args(["-TERM", &format!("-{}", pid)])
            .output();
        // Give the group a moment, then SIGKILL anything still alive.
        std::thread::sleep(std::time::Duration::from_millis(150));
        let _ = std::process::Command::new("kill")
            .args(["-KILL", &format!("-{}", pid)])
            .output();
    }
}

pub struct PtyState {
    pub sessions: Arc<Mutex<HashMap<String, PtySession>>>,
}

impl Default for PtyState {
    fn default() -> Self {
        Self {
            sessions: Arc::new(Mutex::new(HashMap::new())),
        }
    }
}

#[derive(Clone, serde::Serialize)]
struct PtyOutputEvent {
    id: String,
    data: String,
    /// Absolute offset of this chunk's first raw byte in the PTY stream.
    offset: u64,
    /// Offset just past this chunk. The frontend expects the NEXT event's
    /// `offset` to equal this; anything else means WebView2 dropped events,
    /// and the missing range is re-fetched with `get_terminal_range`.
    next: u64,
}

#[tauri::command]
pub fn spawn_terminal(
    app_handle: AppHandle,
    state: tauri::State<'_, PtyState>,
    id: String,
    shell: Option<String>,
    cwd: Option<String>,
    rows: Option<u16>,
    cols: Option<u16>,
) -> Result<bool, String> { // true = new session, false = reconnected
    eprintln!("[PTY:{}] spawn_terminal ENTER (shell={:?} cwd={:?} size={:?}x{:?})", id, shell, cwd, cols, rows);

    // If session already exists, tell the frontend to reconnect (no new command needed)
    {
        let sessions = match state.sessions.lock() {
            Ok(s) => s,
            Err(e) => {
                eprintln!("[PTY:{}] sessions lock POISONED at entry: {}", id, e);
                return Err(format!("PtyState lock poisoned: {}", e));
            }
        };
        if sessions.contains_key(&id) {
            eprintln!("[PTY:{}] Session already exists, reconnecting.", id);
            return Ok(false); // false = existing session
        }
    }

    let default_shell = if cfg!(windows) { "powershell.exe" } else { "bash" };
    let shell_cmd = shell.unwrap_or_else(|| default_shell.to_string());

    // Default to a sane minimum if the frontend hasn't measured xterm yet.
    // Getting the size right at PTY creation matters more than later resize
    // calls: a TUI reads it once at startup.
    let initial_rows = rows.unwrap_or(24).max(2);
    let initial_cols = cols.unwrap_or(80).max(20);

    eprintln!("[PTY:{}] Spawning '{}' in CWD: {:?} at {}x{}", id, shell_cmd, cwd, initial_cols, initial_rows);

    let pty_system = NativePtySystem::default();
    let pair = pty_system
        .openpty(PtySize {
            rows: initial_rows,
            cols: initial_cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| {
            eprintln!("[PTY:{}] openpty failed: {}", id, e);
            e.to_string()
        })?;
    eprintln!("[PTY:{}] openpty OK", id);

    let mut cmd = CommandBuilder::new(&shell_cmd);
    if let Some(ref dir) = cwd {
        cmd.cwd(dir);
    }
    // Set terminal capability env vars explicitly. Without TERM, Ink-based
    // TUIs (Claude Code, modern CLI apps) fall back to broken rendering —
    // boxes drawn with garbage chars, cursor positioning off, lines
    // overlapping. xterm.js advertises full xterm-256color support so
    // declaring it matches reality.
    cmd.env("TERM", "xterm-256color");
    // When Equilibrium itself was started from inside a Claude Code session
    // (`tauri dev` run by Claude), it inherits that session's markers. A
    // Claude started in our terminals would then believe it is a child
    // session and stop saving its transcript. These are never ours to pass on.
    for key in [
        "CLAUDECODE",
        "CLAUDE_PID",
        "CLAUDE_EFFORT",
        "CLAUDE_CODE_CHILD_SESSION",
        "CLAUDE_CODE_CHILD_NOTES_DIR",
        "CLAUDE_CODE_SESSION_ID",
        "CLAUDE_CODE_SESSION_ATTENDED",
        "CLAUDE_CODE_BRIDGE_SESSION_ID",
        "CLAUDE_CODE_MESSAGING_SOCKET",
        "CLAUDE_CODE_MESSAGING_TOKEN",
        "CLAUDE_CODE_ENTRYPOINT",
        "CLAUDE_CODE_EXECPATH",
    ] {
        cmd.env_remove(key);
    }
    cmd.env("COLORTERM", "truecolor");

    let child_pid = match pair.slave.spawn_command(cmd) {
        Ok(child) => {
            let pid = child.process_id();
            eprintln!("[PTY:{}] Process spawned successfully (pid: {:?}).", id, pid);
            pid
        }
        Err(e) => {
            eprintln!("[PTY:{}] spawn_command failed: {}", id, e);
            return Err(e.to_string());
        }
    };

    let mut reader = pair.master.try_clone_reader().map_err(|e| {
        eprintln!("[PTY:{}] try_clone_reader failed: {}", id, e);
        e.to_string()
    })?;

    let writer = pair.master.take_writer().map_err(|e| {
        eprintln!("[PTY:{}] take_writer failed: {}", id, e);
        e.to_string()
    })?;

    let output_log: Arc<Mutex<OutputLog>> = Arc::new(Mutex::new(OutputLog { bytes: Vec::new(), start: 0 }));

    match state.sessions.lock() {
        Ok(mut sessions) => {
            sessions.insert(id.clone(), PtySession {
                pty: pair.master,
                writer,
                child_pid,
                output_log: output_log.clone(),
            });
        }
        Err(e) => {
            eprintln!("[PTY:{}] sessions lock POISONED before insert: {}", id, e);
            return Err(format!("PtyState lock poisoned: {}", e));
        }
    }

    eprintln!("[PTY:{}] Session registered, starting reader thread.", id);

    let id_clone = id.clone();
    let log_clone = output_log.clone();

    // The reader used to `emit` once per read(). Claude streaming markdown
    // means dozens of small reads a second, and that message rate is what
    // congests the WebView2 IPC bridge into dropping events. The reader now
    // hands decoded chunks to this thread, which coalesces them into at most
    // one event per frame — an order of magnitude fewer messages, each
    // carrying more. `recv_timeout` guarantees a partial batch is still
    // flushed promptly when output goes quiet, so the prompt never stalls.
    let (tx, rx) = std::sync::mpsc::channel::<(String, u64, u64)>();
    let app_emit = app_handle.clone();
    let id_emit = id.clone();
    thread::spawn(move || { // emitter thread
        use std::sync::mpsc::RecvTimeoutError;
        const FLUSH_EVERY: std::time::Duration = std::time::Duration::from_millis(16);
        const MAX_BATCH: usize = 32 * 1024;
        let mut batch = String::new();
        let mut batch_start = 0u64;
        let mut batch_next = 0u64;
        let mut since = std::time::Instant::now();
        loop {
            let (should_flush, disconnected) = match rx.recv_timeout(FLUSH_EVERY) {
                Ok((data, start, next)) => {
                    if batch.is_empty() {
                        batch_start = start;
                        since = std::time::Instant::now();
                    }
                    batch.push_str(&data);
                    batch_next = next;
                    (batch.len() >= MAX_BATCH || since.elapsed() >= FLUSH_EVERY, false)
                }
                Err(RecvTimeoutError::Timeout) => (true, false),
                Err(RecvTimeoutError::Disconnected) => (true, true),
            };
            if should_flush && !batch.is_empty() {
                let _ = app_emit.emit(&format!("pty-output:{}", id_emit), PtyOutputEvent {
                    id: id_emit.clone(),
                    data: std::mem::take(&mut batch),
                    offset: batch_start,
                    next: batch_next,
                });
            }
            if disconnected {
                break;
            }
        }
    });

    thread::spawn(move || { // reader thread
        let mut buf = [0u8; 4096];
        // Bytes of a character that straddled the end of the last read. The
        // PTY hands us an arbitrary byte slice, so a 2-4 byte character (é,
        // the box-drawing rules Claude's tables are made of, ✅, any emoji)
        // lands astride the boundary roughly once every few KB of output.
        // Decoding each read on its own turned those halves into replacement
        // characters and shifted everything after them, which is where the
        // random wrong letters in otherwise correct lines came from. The tail
        // now waits here for the rest of its bytes.
        let mut pending: Vec<u8> = Vec::new();
        // Total raw bytes handed to the emitter so far. Doubles as the
        // absolute address of the next chunk in `output_log`.
        let mut emitted: u64 = 0;
        loop {
            match reader.read(&mut buf) {
                Ok(0) => {
                    eprintln!("[PTY:{}] Reader got EOF — process likely exited.", id_clone);
                    break;
                }
                Ok(n) => {
                    // Record raw bytes BEFORE emitting, so a dropped emit is
                    // still recoverable via get_terminal_buffer. Cap to the
                    // last OUTPUT_LOG_CAP bytes.
                    if let Ok(mut log) = log_clone.lock() {
                        log.bytes.extend_from_slice(&buf[..n]);
                        let overflow = log.bytes.len().saturating_sub(OUTPUT_LOG_CAP);
                        if overflow > 0 {
                            // Never cut mid-line: extend the trim to the next
                            // newline so a replayed buffer starts at a clean
                            // boundary instead of inside an escape sequence or
                            // a multi-byte character (which produced garbage
                            // glyphs and cursor offsets on reconnect replays).
                            let mut cut = overflow;
                            while cut < log.bytes.len() && log.bytes[cut] != b'\n' {
                                cut += 1;
                            }
                            if cut < log.bytes.len() {
                                cut += 1; // drop the newline itself too
                            }
                            log.bytes.drain(..cut);
                            log.start += cut as u64;
                        }
                    }
                    pending.extend_from_slice(&buf[..n]);
                    let (data, used) = drain_utf8(&mut pending);
                    if !data.is_empty() {
                        // Position this chunk in the raw stream before handing
                        // it off: `emitted` counts bytes actually decoded, so
                        // it stays aligned with the offsets that address
                        // `output_log` even when a character straddles a read.
                        let start = emitted;
                        emitted += used as u64;
                        if tx.send((data, start, emitted)).is_err() {
                            break; // emitter thread gone — nothing left to feed
                        }
                    }
                }
                Err(e) => {
                    eprintln!("[PTY:{}] Reader error: {}", id_clone, e);
                    break;
                }
            }
        }
    });

    eprintln!("[PTY:{}] spawn_terminal RETURN Ok(true)", id);
    Ok(true) // true = new session
}

#[tauri::command]
pub fn write_to_terminal(
    state: tauri::State<'_, PtyState>,
    id: String,
    data: String,
) -> Result<(), String> {
    let mut sessions = state.sessions.lock().unwrap();
    match sessions.get_mut(&id) {
        Some(session) => {
            session.writer.write_all(data.as_bytes()).map_err(|e| {
                eprintln!("[PTY:{}] write_all failed: {}", id, e);
                e.to_string()
            })?;
        }
        None => {
            eprintln!("[PTY:{}] write_to_terminal: session not found!", id);
            return Err(format!("Terminal session '{}' not found", id));
        }
    }
    Ok(())
}

// Returns everything the reader thread has captured so far (capped to the
// last OUTPUT_LOG_CAP bytes). The frontend calls this as a safety net when no
// PTY output reached xterm after spawn — recovering a prompt whose live
// `pty-output` event was dropped by a congested WebView2 IPC bridge.
#[tauri::command]
pub fn get_terminal_buffer(
    state: tauri::State<'_, PtyState>,
    id: String,
) -> Result<String, String> {
    let sessions = state.sessions.lock().map_err(|e| format!("PtyState lock poisoned: {}", e))?;
    match sessions.get(&id) {
        Some(session) => {
            let log = session.output_log.lock().map_err(|e| format!("output_log lock poisoned: {}", e))?;
            Ok(String::from_utf8_lossy(&log.bytes).to_string())
        }
        None => Ok(String::new()),
    }
}

/// Everything the log holds from absolute offset `from` onward, plus the
/// offset just past what we returned.
///
/// This is the repair path for a dropped event: the frontend notices the
/// incoming chunk does not start where the last one ended and asks for the
/// hole. When `from` predates the trimmed window the bytes are genuinely gone
/// — we return what we still have and report the real start, so the caller
/// resynchronises instead of staying permanently offset.
#[derive(serde::Serialize)]
pub struct TerminalRange {
    pub data: String,
    pub from: u64,
    pub next: u64,
}

#[tauri::command]
pub fn get_terminal_range(
    state: tauri::State<'_, PtyState>,
    id: String,
    from: u64,
    to: u64,
) -> Result<TerminalRange, String> {
    let sessions = state.sessions.lock().map_err(|e| format!("PtyState lock poisoned: {}", e))?;
    match sessions.get(&id) {
        Some(session) => {
            let log = session.output_log.lock().map_err(|e| format!("output_log lock poisoned: {}", e))?;
            let log_end = log.start + log.bytes.len() as u64;
            // The caller wants exactly the hole [from, to). Clamp it to what
            // the trimmed window still holds — never past `to`, or we would
            // hand back bytes the caller is about to write itself.
            let begin = from.max(log.start).min(log_end);
            let end = to.min(log_end).max(begin);
            let slice = &log.bytes[(begin - log.start) as usize..(end - log.start) as usize];
            Ok(TerminalRange {
                data: String::from_utf8_lossy(slice).to_string(),
                from: begin,
                next: end,
            })
        }
        None => Ok(TerminalRange { data: String::new(), from, next: from }),
    }
}

#[tauri::command]
pub fn resize_terminal(
    state: tauri::State<'_, PtyState>,
    id: String,
    rows: u16,
    cols: u16,
) -> Result<(), String> {
    if let Some(session) = state.sessions.lock().unwrap().get(&id) {
        session.pty
            .resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// tab id → pid of the shell that tab is running.
///
/// The workspace dashboard uses this to tell which listening ports came out of
/// which terminal: a dev server started in a tab is a descendant of that tab's
/// shell, so a port whose ancestor chain contains one of these pids belongs to
/// that tab (see ports.rs).
#[tauri::command]
pub fn terminal_pids(state: tauri::State<'_, PtyState>) -> Result<HashMap<String, u32>, String> {
    let sessions = state
        .sessions
        .lock()
        .map_err(|e| format!("PtyState lock poisoned: {}", e))?;
    Ok(sessions
        .iter()
        .filter_map(|(id, s)| s.child_pid.map(|pid| (id.clone(), pid)))
        .collect())
}

// Sanity check: lets the frontend confirm Rust IPC is responsive before
// blaming the rest of the stack. Returns the current sessions count and a
// caller-supplied tag echoed back, so a hung IPC bridge produces a clearly
// missing log line instead of a silent stall.
#[tauri::command]
pub fn pty_ping(state: tauri::State<'_, PtyState>, tag: String) -> Result<String, String> {
    let n = state.sessions.lock().map_err(|e| format!("PtyState lock poisoned: {}", e))?.len();
    Ok(format!("pong tag={} sessions={}", tag, n))
}

// ── Detached tab windows ────────────────────────────────────────────────
//
// Tab "tear-off": we open a fresh WebviewWindow that loads our static
// frontend. Detection of "am I a detached window?" happens client-side via
// the window label (anything that isn't "main"). Tab data is stashed in
// DetachedTabsState by label and fetched by the new window via
// get_detached_tab_data — passing it through the URL is fragile because
// Tauri's WebviewUrl::App URL-encodes the path and eats the query string.

#[derive(Clone, serde::Serialize, serde::Deserialize)]
pub struct DetachedTabData {
    pub workspace_id: String,
    pub pane_id: String,
    pub tab_json: String,
}

pub struct DetachedTabsState {
    pub tabs: Arc<Mutex<HashMap<String, DetachedTabData>>>,
}

impl Default for DetachedTabsState {
    fn default() -> Self {
        Self { tabs: Arc::new(Mutex::new(HashMap::new())) }
    }
}

#[tauri::command]
pub fn open_detached_window(
    app_handle: AppHandle,
    state: tauri::State<'_, DetachedTabsState>,
    label: String,
    title: String,
    workspace_id: String,
    pane_id: String,
    tab_json: String,
) -> Result<(), String> {
    eprintln!("[detach:{}] ENTER open_detached_window", label);

    if app_handle.get_webview_window(&label).is_some() {
        eprintln!("[detach:{}] label collision, aborting", label);
        return Err(format!("A detached window with label '{}' is already open", label));
    }
    eprintln!("[detach:{}] no label collision", label);

    // Stash data BEFORE opening the window so it's there when the new
    // window's React mounts and calls get_detached_tab_data.
    match state.tabs.lock() {
        Ok(mut tabs) => {
            tabs.insert(label.clone(), DetachedTabData { workspace_id, pane_id, tab_json });
            eprintln!("[detach:{}] state stashed", label);
        }
        Err(e) => {
            eprintln!("[detach:{}] DetachedTabsState lock POISONED: {}", label, e);
            return Err(format!("DetachedTabsState lock poisoned: {}", e));
        }
    }

    // In dev mode, create the URL via External pointing explicitly at the
    // Next dev server. WebviewUrl::App on a second window in Tauri 2 RC
    // has known crash modes on Windows/WebView2. External works around this
    // and IPC still functions because the URL origin matches the dev URL
    // configured in tauri.conf.json (Tauri injects __TAURI__ on matching
    // origins regardless of WebviewUrl kind).
    //
    // In prod, App() loads from the bundled assets (tauri://localhost/...)
    // which doesn't have the dev-mode race.
    let webview_url = if cfg!(debug_assertions) {
        match "http://localhost:4321/".parse() {
            Ok(u) => {
                eprintln!("[detach:{}] using External(http://localhost:4321/) [dev]", label);
                WebviewUrl::External(u)
            }
            Err(e) => {
                eprintln!("[detach:{}] dev URL parse failed: {:?}", label, e);
                let _ = state.tabs.lock().map(|mut t| t.remove(&label));
                return Err(format!("URL parse failed: {:?}", e));
            }
        }
    } else {
        eprintln!("[detach:{}] using App(\"\") [prod]", label);
        WebviewUrl::App(std::path::PathBuf::from(""))
    };

    eprintln!("[detach:{}] calling WebviewWindowBuilder.build()...", label);
    let result = WebviewWindowBuilder::new(&app_handle, &label, webview_url)
        .title(&title)
        .inner_size(900.0, 650.0)
        .min_inner_size(400.0, 300.0)
        .build();
    eprintln!("[detach:{}] WebviewWindowBuilder.build() returned", label);

    let window = match result {
        Ok(w) => w,
        Err(e) => {
            eprintln!("[detach:{}] WebviewWindowBuilder failed: {}", label, e);
            let _ = state.tabs.lock().map(|mut t| t.remove(&label));
            return Err(e.to_string());
        }
    };
    eprintln!("[detach:{}] window opened OK", label);

    // Defer devtools open to a background thread with a delay.
    // Calling open_devtools() synchronously right after build() races with
    // the webview's internal initialization on Windows and can crash the
    // whole Tauri process. The 800ms delay gives WebView2 time to settle.
    #[cfg(debug_assertions)]
    {
        let win = window.clone();
        let label_clone = label.clone();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(800));
            eprintln!("[detach:{}] opening devtools (delayed)", label_clone);
            win.open_devtools();
        });
    }
    let _ = window;

    eprintln!("[detach:{}] EXIT open_detached_window OK", label);
    Ok(())
}

#[tauri::command]
pub fn get_detached_tab_data(
    window: tauri::Window,
    state: tauri::State<'_, DetachedTabsState>,
) -> Result<DetachedTabData, String> {
    let label = window.label().to_string();
    state.tabs.lock().unwrap()
        .get(&label)
        .cloned()
        .ok_or_else(|| format!("No detached data for window '{}'", label))
}

#[tauri::command]
pub fn reattach_tab(
    app_handle: AppHandle,
    window: tauri::Window,
    state: tauri::State<'_, DetachedTabsState>,
) -> Result<(), String> {
    let label = window.label().to_string();
    let data = state.tabs.lock().unwrap()
        .remove(&label)
        .ok_or_else(|| format!("No detached data for window '{}'", label))?;

    if let Some(main) = app_handle.get_webview_window("main") {
        main.emit("tab-reattached", data).map_err(|e| e.to_string())?;
    } else {
        return Err("Main window not found".to_string());
    }
    // Close ourselves. Don't kill the PTY — the main window is about to
    // reconnect to it.
    let _ = window.close();
    Ok(())
}

#[tauri::command]
pub fn kill_terminal(
    state: tauri::State<'_, PtyState>,
    id: String,
) -> Result<(), String> {
    // Take the session out of the map first so the lock is released before
    // we run taskkill (which can take 100+ms on Windows).
    let session = state.sessions.lock().unwrap().remove(&id);
    match session {
        Some(s) => {
            if let Some(pid) = s.child_pid {
                eprintln!("[PTY:{}] Killing process tree (pid {})…", id, pid);
                kill_process_tree(pid);
            } else {
                eprintln!("[PTY:{}] No PID recorded; dropping PTY only.", id);
            }
            // Dropping `s` releases the master PTY + writer.
            drop(s);
            eprintln!("[PTY:{}] Session killed.", id);
        }
        None => {
            eprintln!("[PTY:{}] kill_terminal: session not found (already dead?).", id);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::drain_utf8;

    /// The bug this file used to have: a character split across two reads.
    #[test]
    fn splits_across_reads_are_rejoined() {
        let text = "Adresse client, autre état — ✅ 31/07";
        let bytes = text.as_bytes();
        // Every possible cut point must round-trip identically.
        for cut in 0..bytes.len() {
            let mut pending = Vec::new();
            let mut out = String::new();
            pending.extend_from_slice(&bytes[..cut]);
            out.push_str(&drain_utf8(&mut pending).0);
            pending.extend_from_slice(&bytes[cut..]);
            out.push_str(&drain_utf8(&mut pending).0);
            assert_eq!(out, text, "cut at byte {cut}");
            assert!(pending.is_empty(), "leftover bytes for cut at {cut}");
        }
    }

    /// A truncated tail waits instead of becoming a replacement character.
    #[test]
    fn truncated_tail_is_held_back() {
        let mut pending = b"abc\xc3".to_vec(); // 'é' missing its second byte
        assert_eq!(drain_utf8(&mut pending).0, "abc");
        assert_eq!(pending, b"\xc3");
        pending.push(0xa9);
        assert_eq!(drain_utf8(&mut pending).0, "é");
        assert!(pending.is_empty());
    }

    /// Bytes that can never form a character must not stall the stream.
    #[test]
    fn invalid_bytes_do_not_stall() {
        let mut pending = b"a\xffb".to_vec();
        assert_eq!(drain_utf8(&mut pending).0, "a\u{FFFD}b");
        assert!(pending.is_empty());
    }
}
