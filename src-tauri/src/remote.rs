// Phone access: a small password-protected web page served by Equilibrium so
// the open Claude conversations can be read and answered from a phone.
//
// How it reaches the phone: the server only ever listens on 127.0.0.1.
// `tailscale serve` (run by us at startup) publishes that port to the user's
// private Tailscale network over HTTPS. Nothing is exposed to the LAN or the
// Internet, and Windows Firewall is never involved.
//
// Who knows what:
//  - The webview knows which conversations are open, their names and whether
//    Claude is working. It pushes that here once a second (`remote_sync`).
//  - This module reads the conversation text from Claude's transcript files
//    and writes the phone's messages into the conversation's terminal.
//
// Everything is off until the user sets a password in Settings.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime};

use axum::{
    extract::{Path as UrlPath, Query},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager};

const PREFERRED_PORT: u16 = 47615;
/// Port of the by-address door on the Tailscale network.
const IP_PORT: u16 = 8765;
const COOKIE: &str = "eq_session";
const COOKIE_DAYS: u64 = 90;
const MAX_TOKENS: usize = 10;
const MIN_PASSWORD: usize = 6;
const HASH_ROUNDS: u32 = 150_000;
const MAX_FAILS: u32 = 5;
const LOCK_SECS: u64 = 60;
// How much of a transcript's end we read, and how many items we send.
const TAIL_BYTES: u64 = 4 * 1024 * 1024;
const MAX_ITEMS: usize = 120;
const MAX_MESSAGE_BYTES: usize = 100_000;
const MAX_IMAGE_BYTES: usize = 25 * 1024 * 1024;

const APP_HTML: &str = include_str!("../remote_ui/app.html");
const LOGIN_HTML: &str = include_str!("../remote_ui/login.html");
const ICON_PNG: &[u8] = include_bytes!("../icons/128x128@2x.png");
// Chrome only offers "Install app" with a 192 px and a 512 px icon.
const ICON_192: &[u8] = include_bytes!("../icons/android/mipmap-xxxhdpi/ic_launcher.png");
const ICON_512: &[u8] = include_bytes!("../icons/icon.png");

// ── Stored configuration (remote.json) ──────────────────────────────────────

#[derive(Serialize, Deserialize, Default, Clone)]
struct Config {
    enabled: bool,
    salt: String,
    hash: String,
    /// SHA-256 of each logged-in phone's cookie, newest last.
    tokens: Vec<String>,
    /// Other computers running Equilibrium that the phone page can switch
    /// to (e.g. "Ordi" / "Serveur"), each with its by-address URL on the
    /// Tailscale network. Edited by hand in remote.json; empty = no switch.
    #[serde(default)]
    machines: Vec<Machine>,
}

#[derive(Serialize, Deserialize, Default, Clone)]
struct Machine {
    name: String,
    url: String,
}

// ── What the webview tells us about each open conversation ──────────────────

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Conv {
    tab_id: String,
    session_id: String,
    title: String,
    project: String,
    cwd: String,
    working: bool,
    unread: bool,
    /// Whether the terminal asked for bracketed paste (Claude does).
    bracketed: bool,
}

#[derive(Default)]
struct Runtime {
    convs: Vec<Conv>,
    last_sync: Option<Instant>,
    /// Tab whose screen the phone is looking at, and when it last asked.
    watch: Option<(String, Instant)>,
    /// Plain text, the same screen with colours (JSON, see RemoteBridge's
    /// screenRich), and when the app sent it.
    screens: HashMap<String, (String, Option<String>, Instant)>,
    /// Requests for the webview, handed over on its next sync.
    read: Vec<String>,
    open: Vec<String>,
    create: Vec<NewConv>,
    fails: u32,
    locked_until: Option<Instant>,
    port: Option<u16>,
    url: Option<String>,
    url_ip: Option<String>,
    error: Option<String>,
    paths: HashMap<String, PathBuf>,
}

static APP: OnceLock<AppHandle> = OnceLock::new();
static CONFIG: OnceLock<Mutex<Config>> = OnceLock::new();
static RUNTIME: OnceLock<Mutex<Runtime>> = OnceLock::new();

fn config() -> std::sync::MutexGuard<'static, Config> {
    CONFIG.get_or_init(|| Mutex::new(Config::default())).lock().unwrap_or_else(|e| e.into_inner())
}

fn runtime() -> std::sync::MutexGuard<'static, Runtime> {
    RUNTIME.get_or_init(|| Mutex::new(Runtime::default())).lock().unwrap_or_else(|e| e.into_inner())
}

fn config_path() -> Option<PathBuf> {
    crate::project::config_file(APP.get()?, "remote.json").ok()
}

fn save_config(cfg: &Config) -> Result<(), String> {
    let path = config_path().ok_or("no config dir")?;
    let json = serde_json::to_string_pretty(cfg).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, json).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &path).map_err(|e| e.to_string())
}

// ── Password and cookies ────────────────────────────────────────────────────

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{:02x}", b)).collect()
}

fn sha256_hex(s: &str) -> String {
    hex(&Sha256::digest(s.as_bytes()))
}

/// Deliberately slow, salted hash: a stolen remote.json should not give the
/// password away to a quick guess-and-check.
fn hash_password(salt: &str, password: &str) -> String {
    let mut h = Sha256::digest(format!("{}:{}", salt, password).as_bytes());
    for _ in 0..HASH_ROUNDS {
        let mut next = Sha256::new();
        next.update(h);
        next.update(salt.as_bytes());
        next.update(password.as_bytes());
        h = next.finalize();
    }
    hex(&h)
}

fn same(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

fn random_token() -> String {
    format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple())
}

fn cookie_token(headers: &HeaderMap) -> Option<String> {
    let raw = headers.get(header::COOKIE)?.to_str().ok()?;
    raw.split(';').find_map(|part| {
        let (k, v) = part.trim().split_once('=')?;
        (k == COOKIE).then(|| v.to_string())
    })
}

fn is_logged_in(headers: &HeaderMap) -> bool {
    let Some(token) = cookie_token(headers) else { return false };
    let hashed = sha256_hex(&token);
    config().tokens.iter().any(|t| same(t, &hashed))
}

/// Only answer requests addressed to this machine by a name we expect. A web
/// page elsewhere can point a made-up domain at 127.0.0.1 ("DNS rebinding");
/// its requests carry that domain in Host and stop here.
fn host_ok(headers: &HeaderMap) -> bool {
    let host = headers.get(header::HOST).and_then(|h| h.to_str().ok()).unwrap_or("");
    let name = host.rsplit_once(':').map(|(n, _)| n).unwrap_or(host).to_ascii_lowercase();
    name == "127.0.0.1" || name == "localhost" || name.ends_with(".ts.net") || is_tailscale_ip(&name)
}

/// Tailscale gives every device an address in 100.64.0.0/10. The phone may
/// use it directly when it cannot resolve the PC's Tailscale name.
fn is_tailscale_ip(name: &str) -> bool {
    match name.parse::<std::net::Ipv4Addr>() {
        Ok(ip) => ip.octets()[0] == 100 && (64..128).contains(&ip.octets()[1]),
        Err(_) => false,
    }
}

/// `Secure` makes the browser keep the cookie to HTTPS. By address the page
/// is plain HTTP (inside Tailscale's own encryption), so there it must go
/// or the phone would never stay logged in.
fn cookie_flags(headers: &HeaderMap) -> &'static str {
    let host = headers.get(header::HOST).and_then(|h| h.to_str().ok()).unwrap_or("");
    let name = host.rsplit_once(':').map(|(n, _)| n).unwrap_or(host);
    if is_tailscale_ip(name) { "HttpOnly; SameSite=Strict" } else { "HttpOnly; Secure; SameSite=Strict" }
}

fn plain(status: StatusCode, msg: &str) -> Response {
    (status, msg.to_string()).into_response()
}

/// Gate for every route. `api` routes need the login cookie; routes that
/// change something also need our custom header, which a foreign web page
/// cannot send without a CORS permission we never give.
fn guard(headers: &HeaderMap, api: bool, write: bool) -> Result<(), Response> {
    if !config().enabled || !host_ok(headers) {
        return Err(plain(StatusCode::NOT_FOUND, "Not found"));
    }
    if write && headers.get("x-equilibrium").is_none() {
        return Err(plain(StatusCode::FORBIDDEN, "Forbidden"));
    }
    if api && !is_logged_in(headers) {
        return Err(plain(StatusCode::UNAUTHORIZED, "Login required"));
    }
    Ok(())
}

fn html(body: &'static str) -> Response {
    (
        [
            (header::CONTENT_TYPE, HeaderValue::from_static("text/html; charset=utf-8")),
            (header::CACHE_CONTROL, HeaderValue::from_static("no-store")),
        ],
        body,
    )
        .into_response()
}

// ── Pages ───────────────────────────────────────────────────────────────────

async fn page(headers: HeaderMap) -> Response {
    if let Err(r) = guard(&headers, false, false) {
        return r;
    }
    html(if is_logged_in(&headers) { APP_HTML } else { LOGIN_HTML })
}

async fn icon(headers: HeaderMap) -> Response {
    if let Err(r) = guard(&headers, false, false) {
        return r;
    }
    ([(header::CONTENT_TYPE, HeaderValue::from_static("image/png"))], ICON_PNG).into_response()
}

async fn icon_sized(headers: HeaderMap, UrlPath(size): UrlPath<String>) -> Response {
    if let Err(r) = guard(&headers, false, false) {
        return r;
    }
    let png = if size == "512" { ICON_512 } else { ICON_192 };
    ([(header::CONTENT_TYPE, HeaderValue::from_static("image/png"))], png).into_response()
}

async fn manifest(headers: HeaderMap) -> Response {
    if let Err(r) = guard(&headers, false, false) {
        return r;
    }
    Json(json!({
        "name": "Equilibrium",
        "short_name": "Equilibrium",
        "start_url": "/",
        "display": "standalone",
        "background_color": "#0B0D10",
        "theme_color": "#0B0D10",
        "id": "/",
        "scope": "/",
        "icons": [
            { "src": "/icon/192", "sizes": "192x192", "type": "image/png", "purpose": "any" },
            { "src": "/icon/512", "sizes": "512x512", "type": "image/png", "purpose": "any" }
        ]
    }))
    .into_response()
}

#[derive(Deserialize)]
struct LoginBody {
    password: String,
}

async fn login(headers: HeaderMap, Json(body): Json<LoginBody>) -> Response {
    if let Err(r) = guard(&headers, false, true) {
        return r;
    }
    {
        let mut rt = runtime();
        if let Some(until) = rt.locked_until {
            if Instant::now() < until {
                return plain(StatusCode::TOO_MANY_REQUESTS, "Too many attempts. Wait a minute.");
            }
            rt.locked_until = None;
        }
    }
    let (salt, hash) = {
        let cfg = config();
        (cfg.salt.clone(), cfg.hash.clone())
    };
    // Hashing takes ~100 ms: keep it off the async threads.
    let given = body.password;
    let ok = tokio::task::spawn_blocking(move || {
        !hash.is_empty() && same(&hash_password(&salt, &given), &hash)
    })
    .await
    .unwrap_or(false);

    if !ok {
        {
            let mut rt = runtime();
            rt.fails += 1;
            if rt.fails >= MAX_FAILS {
                rt.fails = 0;
                rt.locked_until = Some(Instant::now() + Duration::from_secs(LOCK_SECS));
            }
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
        return plain(StatusCode::UNAUTHORIZED, "Wrong password");
    }

    runtime().fails = 0;
    let token = random_token();
    {
        let mut cfg = config();
        cfg.tokens.push(sha256_hex(&token));
        let extra = cfg.tokens.len().saturating_sub(MAX_TOKENS);
        cfg.tokens.drain(..extra);
        let _ = save_config(&cfg);
    }
    let cookie = format!(
        "{}={}; Path=/; Max-Age={}; {}",
        COOKIE,
        token,
        COOKIE_DAYS * 24 * 3600,
        cookie_flags(&headers)
    );
    match HeaderValue::from_str(&cookie) {
        Ok(v) => ([(header::SET_COOKIE, v)], Json(json!({ "ok": true }))).into_response(),
        Err(_) => plain(StatusCode::INTERNAL_SERVER_ERROR, "cookie"),
    }
}

async fn logout(headers: HeaderMap) -> Response {
    if let Err(r) = guard(&headers, true, true) {
        return r;
    }
    if let Some(token) = cookie_token(&headers) {
        let hashed = sha256_hex(&token);
        let mut cfg = config();
        cfg.tokens.retain(|t| !same(t, &hashed));
        let _ = save_config(&cfg);
    }
    let gone = format!("{}=; Path=/; Max-Age=0; {}", COOKIE, cookie_flags(&headers));
    ([(header::SET_COOKIE, HeaderValue::from_str(&gone).unwrap())], Json(json!({ "ok": true }))).into_response()
}

// ── Conversations ───────────────────────────────────────────────────────────

fn find_conv(session_id: &str) -> Option<Conv> {
    runtime().convs.iter().find(|c| c.session_id == session_id).cloned()
}

fn transcript(conv: &Conv) -> Option<PathBuf> {
    if let Some(p) = runtime().paths.get(&conv.session_id) {
        if p.exists() {
            return Some(p.clone());
        }
    }
    let p = crate::claude_sessions::transcript_path(&conv.cwd, &conv.session_id)?;
    runtime().paths.insert(conv.session_id.clone(), p.clone());
    Some(p)
}

fn is_live(tab_id: &str) -> bool {
    let Some(app) = APP.get() else { return false };
    let state = app.state::<crate::pty::PtyState>();
    let live = state.sessions.lock().map(|s| s.contains_key(tab_id)).unwrap_or(false);
    live
}

async fn state(headers: HeaderMap) -> Response {
    if let Err(r) = guard(&headers, true, false) {
        return r;
    }
    let (convs, pc_seen) = {
        let rt = runtime();
        (rt.convs.clone(), rt.last_sync.map(|t| t.elapsed().as_secs()))
    };
    let now = SystemTime::now();
    let list: Vec<Value> = convs
        .iter()
        .map(|c| {
            let age = transcript(c)
                .and_then(|p| fs::metadata(p).ok())
                .and_then(|m| m.modified().ok())
                .and_then(|t| now.duration_since(t).ok())
                .map(|d| d.as_secs());
            json!({
                "id": c.session_id,
                "title": c.title,
                "project": c.project,
                "cwd": c.cwd,
                "working": c.working,
                "unread": c.unread,
                "live": is_live(&c.tab_id),
                "age": age,
            })
        })
        .collect();
    // The webview syncs every second; silence means the window is frozen.
    let machines = config().machines.clone();
    // The Dashboard's project groups (name, colour, member folders), so the
    // phone files its project cards the same way. Missing or unreadable: none.
    let sections = match APP.get() {
        Some(app) => crate::dashboard::get_dashboard_config(app.clone()).await.map(|c| c.sections).unwrap_or_default(),
        None => Vec::new(),
    };
    Json(json!({
        "convs": list,
        "pcOk": pc_seen.map(|s| s < 10).unwrap_or(false),
        "machines": machines,
        "sections": sections,
    }))
    .into_response()
}

fn text_of_user(content: &Value, answered: &mut HashSet<String>) -> Option<String> {
    if let Some(s) = content.as_str() {
        return Some(s.to_string());
    }
    let mut out = String::new();
    for block in content.as_array()? {
        match block["type"].as_str() {
            Some("text") => {
                if let Some(t) = block["text"].as_str() {
                    if !out.is_empty() {
                        out.push('\n');
                    }
                    out.push_str(t);
                }
            }
            Some("image") => out.push_str("[image]"),
            Some("tool_result") => {
                if let Some(id) = block["tool_use_id"].as_str() {
                    answered.insert(id.to_string());
                }
            }
            _ => {}
        }
    }
    (!out.is_empty()).then_some(out)
}

fn between<'a>(s: &'a str, open: &str, close: &str) -> Option<&'a str> {
    let start = s.find(open)? + open.len();
    let end = s[start..].find(close)? + start;
    Some(&s[start..end])
}

/// What the user actually typed, or None for the bookkeeping Claude Code
/// stores as "user" lines (reminders, command output, notifications).
fn clean_user_text(raw: &str) -> Option<String> {
    let t = raw.trim();
    if t.is_empty() {
        return None;
    }
    if let Some(name) = between(t, "<command-name>", "</command-name>") {
        let args = between(t, "<command-args>", "</command-args>").unwrap_or("").trim();
        return Some(format!("{} {}", name.trim(), args).trim().to_string());
    }
    if t.starts_with('<') {
        return None;
    }
    Some(t.to_string())
}

fn file_name(path: &str) -> String {
    Path::new(path).file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default()
}

fn tool_brief(name: &str, input: &Value) -> String {
    let field = |k: &str| input[k].as_str().unwrap_or("").to_string();
    let brief = match name {
        "Bash" | "PowerShell" | "Agent" => field("description"),
        "Read" | "Edit" | "Write" | "NotebookEdit" => file_name(&field("file_path")),
        "Grep" | "Glob" => field("pattern"),
        "WebSearch" => field("query"),
        "WebFetch" => field("url"),
        "Skill" => field("skill"),
        _ => String::new(),
    };
    brief.chars().take(90).collect()
}

/// The end of a conversation as a flat list the phone can draw:
///   u = user message, a = Claude's text, t = one tool call, n = a note.
fn read_items(path: &Path) -> std::io::Result<(Vec<Value>, Option<String>)> {
    let mut f = fs::File::open(path)?;
    let len = f.metadata()?.len();
    let take = TAIL_BYTES.min(len);
    f.seek(SeekFrom::Start(len - take))?;
    let mut buf = vec![0u8; take as usize];
    f.read_exact(&mut buf)?;
    let mut text = String::from_utf8_lossy(&buf).into_owned();
    if len > take {
        if let Some(i) = text.find('\n') {
            text = text[i + 1..].to_string();
        }
    }

    let mut items: Vec<Value> = Vec::new();
    let mut answered: HashSet<String> = HashSet::new();
    let mut model: Option<String> = None;

    for line in text.lines() {
        // Most lines are bookkeeping, some of them huge: skip before parsing.
        if !line.contains("\"type\":\"user\"") && !line.contains("\"type\":\"assistant\"") {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(line) else { continue };
        if v["isSidechain"].as_bool() == Some(true) {
            continue;
        }
        let content = &v["message"]["content"];
        match v["type"].as_str() {
            Some("user") => {
                // Always walk the blocks: tool results mark calls as answered.
                let raw = text_of_user(content, &mut answered);
                if v["isMeta"].as_bool() == Some(true) {
                    continue;
                }
                if v["isCompactSummary"].as_bool() == Some(true) {
                    items.push(json!({ "r": "n", "text": "Conversation résumée ici pour gagner de la place." }));
                    continue;
                }
                if let Some(t) = raw.as_deref().and_then(clean_user_text) {
                    if t.starts_with("[Request interrupted") {
                        items.push(json!({ "r": "n", "text": "Interrompu." }));
                    } else {
                        items.push(json!({ "r": "u", "text": t }));
                    }
                }
            }
            Some("assistant") => {
                if let Some(m) = v["message"]["model"].as_str() {
                    if !m.starts_with('<') {
                        model = Some(m.to_string());
                    }
                }
                let Some(blocks) = content.as_array() else { continue };
                for b in blocks {
                    match b["type"].as_str() {
                        Some("text") => {
                            let t = b["text"].as_str().unwrap_or("").trim();
                            if !t.is_empty() {
                                items.push(json!({ "r": "a", "text": t }));
                            }
                        }
                        Some("tool_use") => {
                            let name = b["name"].as_str().unwrap_or("");
                            let mut item = json!({
                                "r": "t",
                                "id": b["id"],
                                "name": name,
                                "brief": tool_brief(name, &b["input"]),
                            });
                            if name == "AskUserQuestion" {
                                item["questions"] = b["input"]["questions"].clone();
                            }
                            items.push(item);
                        }
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }

    // A tool call with no result yet: Claude is running it, or waiting on the user.
    for item in items.iter_mut() {
        if item["r"] == "t" {
            let done = item["id"].as_str().map(|id| answered.contains(id)).unwrap_or(true);
            item["pending"] = json!(!done);
        }
    }
    let skip = items.len().saturating_sub(MAX_ITEMS);
    Ok((items.split_off(skip), model))
}

#[derive(Deserialize)]
struct ConvQuery {
    sig: Option<String>,
}

async fn conversation(headers: HeaderMap, UrlPath(sid): UrlPath<String>, Query(q): Query<ConvQuery>) -> Response {
    if let Err(r) = guard(&headers, true, false) {
        return r;
    }
    let Some(conv) = find_conv(&sid) else {
        return plain(StatusCode::NOT_FOUND, "This conversation is no longer open on the PC.");
    };
    // Looking at it on the phone counts as reading it.
    if conv.unread {
        let mut rt = runtime();
        if !rt.read.contains(&sid) {
            rt.read.push(sid.clone());
        }
    }
    let head = json!({
        "title": conv.title,
        "project": conv.project,
        // Project folder: the phone shows this project's tasks from here.
        "cwd": conv.cwd,
        "working": conv.working,
        "live": is_live(&conv.tab_id),
    });
    let Some(path) = transcript(&conv) else {
        // A brand-new conversation has no transcript until its first message.
        return Json(json!({ "head": head, "sig": "none", "items": [] })).into_response();
    };
    let sig = fs::metadata(&path)
        .map(|m| {
            let mtime = m.modified().ok().and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok());
            format!("{}-{}", m.len(), mtime.map(|d| d.as_millis()).unwrap_or(0))
        })
        .unwrap_or_default();
    if q.sig.as_deref() == Some(sig.as_str()) {
        return Json(json!({ "head": head, "sig": sig, "unchanged": true })).into_response();
    }
    let read = tokio::task::spawn_blocking(move || read_items(&path)).await;
    match read {
        Ok(Ok((items, model))) => {
            Json(json!({ "head": head, "sig": sig, "items": items, "model": model })).into_response()
        }
        _ => plain(StatusCode::INTERNAL_SERVER_ERROR, "Could not read the conversation."),
    }
}

async fn screen(headers: HeaderMap, UrlPath(sid): UrlPath<String>) -> Response {
    if let Err(r) = guard(&headers, true, false) {
        return r;
    }
    let Some(conv) = find_conv(&sid) else {
        return plain(StatusCode::NOT_FOUND, "Not open");
    };
    let mut rt = runtime();
    rt.watch = Some((conv.tab_id.clone(), Instant::now()));
    let fresh = rt.screens.get(&conv.tab_id).filter(|(_, _, at)| at.elapsed() < Duration::from_secs(5));
    let rich: Option<Value> = fresh.and_then(|(_, r, _)| r.as_deref()).and_then(|r| serde_json::from_str(r).ok());
    Json(json!({ "text": fresh.map(|(t, _, _)| t.clone()), "rich": rich })).into_response()
}

fn pty_write(tab_id: &str, data: &str) -> Result<(), String> {
    let app = APP.get().ok_or("not ready")?;
    let state = app.state::<crate::pty::PtyState>();
    let mut sessions = state.sessions.lock().map_err(|e| e.to_string())?;
    let session = sessions.get_mut(tab_id).ok_or("not running")?;
    session.writer.write_all(data.as_bytes()).map_err(|e| e.to_string())
}

fn not_running() -> Response {
    plain(StatusCode::CONFLICT, "This conversation is not started on the PC.")
}

// ── To-do list (same todos.json as the app's To Do view) ────────────────────

fn now_ms() -> u64 {
    SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// Every task except the "reported" (fully done) ones, newest order first
/// within each project; the page groups them.
#[derive(Deserialize)]
struct TodosQuery {
    /// Only this project's tasks.
    #[serde(default)]
    project: Option<String>,
    /// With `project`: send the finished ("Done") tasks instead of the open ones.
    #[serde(default)]
    done: Option<u8>,
}

/// Same folder written with / or \, any case, trailing slash or not.
fn same_folder(a: &str, b: &str) -> bool {
    let n = |s: &str| s.replace('\\', "/").trim_end_matches('/').to_lowercase();
    n(a) == n(b)
}

/// How many finished tasks the phone gets when it opens "Done".
const DONE_LIMIT: usize = 50;

async fn todos_list(headers: HeaderMap, Query(q): Query<TodosQuery>) -> Response {
    if let Err(r) = guard(&headers, true, false) {
        return r;
    }
    let Some(app) = APP.get() else { return plain(StatusCode::SERVICE_UNAVAILABLE, "Not ready") };
    if let Some(project) = q.project.as_deref() {
        // One project, light enough to poll every few seconds: the open tasks
        // plus a count of the finished ones, or the latest finished ones when
        // the phone unfolds "Done".
        let list = match crate::todos::todos_get_all(app.clone()) {
            Ok(l) => l,
            Err(e) => return plain(StatusCode::INTERNAL_SERVER_ERROR, &e),
        };
        let mine = list.into_iter().filter(|t| same_folder(&t.project_path, project));
        let (mut done, open): (Vec<_>, Vec<_>) =
            mine.partition(|t| t.status == crate::todos::Status::Reported);
        let done_count = done.len();
        if q.done == Some(1) {
            done.sort_by(|a, b| b.reported_ms.unwrap_or(b.updated_ms).cmp(&a.reported_ms.unwrap_or(a.updated_ms)));
            done.truncate(DONE_LIMIT);
            return Json(json!({ "todos": done, "done_count": done_count })).into_response();
        }
        return Json(json!({ "todos": open, "done_count": done_count })).into_response();
    }
    match crate::todos::todos_get_all(app.clone()) {
        Ok(mut list) => {
            // Reported tasks are the archive: the phone shows them folded
            // under "Done", so send them too (the page keeps the latest few).
            list.sort_by(|a, b| a.project_path.cmp(&b.project_path).then(b.priority.cmp(&a.priority)).then(a.order.cmp(&b.order)));
            Json(json!({ "todos": list })).into_response()
        }
        Err(e) => plain(StatusCode::INTERNAL_SERVER_ERROR, &e),
    }
}

#[derive(Deserialize)]
struct TodoStatusBody {
    id: String,
    /// New step, or None to leave it.
    #[serde(default)]
    status: Option<crate::todos::Status>,
    /// New flag ("important"), or None to leave it.
    #[serde(default)]
    priority: Option<bool>,
    /// New wording, or None to leave it.
    #[serde(default)]
    text: Option<String>,
}

async fn todo_status(headers: HeaderMap, Json(body): Json<TodoStatusBody>) -> Response {
    if let Err(r) = guard(&headers, true, true) {
        return r;
    }
    let Some(app) = APP.get() else { return plain(StatusCode::SERVICE_UNAVAILABLE, "Not ready") };
    let list = match crate::todos::todos_get_all(app.clone()) {
        Ok(l) => l,
        Err(e) => return plain(StatusCode::INTERNAL_SERVER_ERROR, &e),
    };
    let Some(mut t) = list.into_iter().find(|t| t.id == body.id) else {
        return plain(StatusCode::NOT_FOUND, "No such task");
    };
    let now = now_ms();
    t.updated_ms = now;
    if let Some(text) = &body.text {
        let text = text.trim();
        if text.is_empty() || text.len() > 5000 {
            return plain(StatusCode::BAD_REQUEST, "Empty or too long");
        }
        t.text = text.to_string();
    }
    if let Some(p) = body.priority {
        t.priority = p;
    }
    if let Some(status) = body.status {
        t.status = status;
        if status.is_finished() && t.done_ms.is_none() {
            t.done_ms = Some(now);
        }
        if !status.is_finished() {
            t.done_ms = None;
        }
        if status == crate::todos::Status::Reported {
            t.reported_ms = Some(now);
        }
    }
    match crate::todos::todo_save(app.clone(), t) {
        Ok(()) => Json(json!({ "ok": true })).into_response(),
        Err(e) => plain(StatusCode::INTERNAL_SERVER_ERROR, &e),
    }
}

#[derive(Deserialize)]
struct TodoDeleteBody {
    id: String,
}

async fn todo_delete(headers: HeaderMap, Json(body): Json<TodoDeleteBody>) -> Response {
    if let Err(r) = guard(&headers, true, true) {
        return r;
    }
    let Some(app) = APP.get() else { return plain(StatusCode::SERVICE_UNAVAILABLE, "Not ready") };
    match crate::todos::todo_delete(app.clone(), body.id) {
        Ok(()) => Json(json!({ "ok": true })).into_response(),
        Err(e) => plain(StatusCode::INTERNAL_SERVER_ERROR, &e),
    }
}

#[derive(Deserialize)]
struct TodoAddBody {
    project_path: String,
    text: String,
}

async fn todo_add(headers: HeaderMap, Json(body): Json<TodoAddBody>) -> Response {
    if let Err(r) = guard(&headers, true, true) {
        return r;
    }
    let Some(app) = APP.get() else { return plain(StatusCode::SERVICE_UNAVAILABLE, "Not ready") };
    let text = body.text.trim();
    if text.is_empty() || text.len() > 5000 {
        return plain(StatusCode::BAD_REQUEST, "Empty or too long");
    }
    let now = now_ms();
    let todo: crate::todos::Todo = match serde_json::from_value(json!({
        "id": format!("todo-{}-{}", now, &uuid::Uuid::new_v4().simple().to_string()[..6]),
        "project_path": body.project_path,
        "text": text,
        "done": false,
        "status": "todo",
        "priority": false,
        "created_ms": now,
        "updated_ms": now,
        "done_ms": null,
        // Before every existing task of the project, like a new task in the app.
        "order": -(now as i64 / 1000),
    })) {
        Ok(t) => t,
        Err(e) => return plain(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
    };
    match crate::todos::todo_save(app.clone(), todo) {
        Ok(()) => Json(json!({ "ok": true })).into_response(),
        Err(e) => plain(StatusCode::INTERNAL_SERVER_ERROR, &e),
    }
}

// ── New conversation in any project ─────────────────────────────────────────

/// The projects known to the app (its dashboard registry), for the phone's
/// "new conversation" picker.
async fn projects_list(headers: HeaderMap) -> Response {
    if let Err(r) = guard(&headers, true, false) {
        return r;
    }
    let Some(app) = APP.get() else { return plain(StatusCode::SERVICE_UNAVAILABLE, "Not ready") };
    match crate::project::get_projects(app.clone()).await {
        Ok(list) => {
            // Registry entries whose folder isn't on this machine are useless here.
            let mut out: Vec<Value> = list
                .iter()
                .filter(|p| Path::new(&p.path).is_dir())
                .map(|p| json!({ "name": p.name, "path": p.path }))
                .collect();
            out.sort_by(|a, b| a["name"].as_str().unwrap_or("").to_lowercase().cmp(&b["name"].as_str().unwrap_or("").to_lowercase()));
            Json(json!({ "projects": out })).into_response()
        }
        Err(e) => plain(StatusCode::INTERNAL_SERVER_ERROR, &e),
    }
}

#[derive(Deserialize)]
struct NewBody {
    path: String,
}

/// Queues a new Claude conversation in a registered project. The webview
/// opens the tab on its next sync (≤1 s); the phone gets the session id so it
/// can jump straight to the conversation once it shows up.
async fn new_conv(headers: HeaderMap, Json(body): Json<NewBody>) -> Response {
    if let Err(r) = guard(&headers, true, true) {
        return r;
    }
    let Some(app) = APP.get() else { return plain(StatusCode::SERVICE_UNAVAILABLE, "Not ready") };
    // Only registered projects: the phone must not be able to start Claude
    // in an arbitrary folder.
    let known = crate::project::get_projects(app.clone()).await.unwrap_or_default();
    let Some(project) = known.into_iter().find(|p| p.path == body.path && Path::new(&p.path).is_dir()) else {
        return plain(StatusCode::NOT_FOUND, "Unknown project");
    };
    let session_id = uuid::Uuid::new_v4().to_string();
    runtime().create.push(NewConv { path: project.path, session_id: session_id.clone() });
    Json(json!({ "sid": session_id })).into_response()
}

#[derive(Deserialize)]
struct SendBody {
    text: String,
}

async fn send(headers: HeaderMap, UrlPath(sid): UrlPath<String>, Json(body): Json<SendBody>) -> Response {
    if let Err(r) = guard(&headers, true, true) {
        return r;
    }
    let Some(conv) = find_conv(&sid) else {
        return plain(StatusCode::NOT_FOUND, "Not open");
    };
    let text = body.text.trim_end();
    if text.trim().is_empty() || text.len() > MAX_MESSAGE_BYTES {
        return plain(StatusCode::BAD_REQUEST, "Empty or too long");
    }
    // Same as the compose box on the PC: paste the text, then Enter once
    // Claude has taken the paste in. Escape bytes are dropped so a message
    // cannot close the paste early and type keys of its own.
    let body: String = text.replace("\r\n", "\n").replace('\n', "\r").replace('\x1b', "");
    let paste = if conv.bracketed { format!("\x1b[200~{}\x1b[201~", body) } else { body };
    if pty_write(&conv.tab_id, &paste).is_err() {
        return not_running();
    }
    tokio::time::sleep(Duration::from_millis(150)).await;
    if pty_write(&conv.tab_id, "\r").is_err() {
        return not_running();
    }
    Json(json!({ "ok": true })).into_response()
}

#[derive(Deserialize)]
struct KeyBody {
    key: String,
}

async fn key(headers: HeaderMap, UrlPath(sid): UrlPath<String>, Json(body): Json<KeyBody>) -> Response {
    if let Err(r) = guard(&headers, true, true) {
        return r;
    }
    let Some(conv) = find_conv(&sid) else {
        return plain(StatusCode::NOT_FOUND, "Not open");
    };
    let data = match body.key.as_str() {
        "esc" => "\x1b",
        "enter" => "\r",
        "up" => "\x1b[A",
        "down" => "\x1b[B",
        "tab" => "\t",
        "1" => "1",
        "2" => "2",
        "3" => "3",
        "4" => "4",
        "5" => "5",
        _ => return plain(StatusCode::BAD_REQUEST, "Unknown key"),
    };
    if pty_write(&conv.tab_id, data).is_err() {
        return not_running();
    }
    Json(json!({ "ok": true })).into_response()
}

/// The kind of picture `bytes` hold, judged by their first bytes (never by
/// what the phone claims): only real images are written to disk.
fn image_ext(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("png")
    } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some("jpg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("gif")
    } else if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("webp")
    } else {
        None
    }
}

/// A photo from the phone, saved where the PC keeps pasted screenshots. The
/// page then puts the returned path in the message, and Claude opens the
/// file the same way it does a screenshot pasted on the PC.
async fn image(headers: HeaderMap, bytes: axum::body::Bytes) -> Response {
    if let Err(r) = guard(&headers, true, true) {
        return r;
    }
    let Some(ext) = image_ext(&bytes) else {
        return plain(StatusCode::BAD_REQUEST, "Not an image");
    };
    let dir = std::env::temp_dir().join("equilibrium-clipboard");
    let path = dir.join(format!("phone-{}.{}", uuid::Uuid::new_v4(), ext));
    if fs::create_dir_all(&dir).and_then(|_| fs::write(&path, &bytes)).is_err() {
        return plain(StatusCode::INTERNAL_SERVER_ERROR, "Could not save the image");
    }
    Json(json!({ "path": path.to_string_lossy() })).into_response()
}

/// Ask the PC to bring a conversation up (it only starts when its tab is shown).
async fn wake(headers: HeaderMap, UrlPath(sid): UrlPath<String>) -> Response {
    if let Err(r) = guard(&headers, true, true) {
        return r;
    }
    let Some(conv) = find_conv(&sid) else {
        return plain(StatusCode::NOT_FOUND, "Not open");
    };
    let mut rt = runtime();
    if !rt.open.contains(&conv.tab_id) {
        rt.open.push(conv.tab_id);
    }
    Json(json!({ "ok": true })).into_response()
}

// ── Tailscale ───────────────────────────────────────────────────────────────

fn tailscale_cmd() -> std::process::Command {
    let installed = Path::new(r"C:\Program Files\Tailscale\tailscale.exe");
    let mut cmd = std::process::Command::new(if installed.exists() { installed.as_os_str() } else { "tailscale".as_ref() });
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    cmd
}

/// Publish our local port on the private Tailscale network, over HTTPS, and
/// learn the address to show in Settings.
fn expose(port: u16) {
    let target = format!("http://127.0.0.1:{}", port);
    let served = tailscale_cmd().args(["serve", "--bg", "--https=443", &target]).output();
    // Second door, by address: some phones cannot resolve Tailscale names
    // (Android "Private DNS", Chrome "secure DNS"), but an address always works.
    let by_ip = tailscale_cmd()
        .args(["serve", "--bg", &format!("--tcp={}", IP_PORT), &format!("tcp://127.0.0.1:{}", port)])
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false);
    let me = tailscale_cmd().args(["status", "--json"]).output().ok().and_then(|o| {
        let v: Value = serde_json::from_slice(&o.stdout).ok()?;
        let name = v["Self"]["DNSName"].as_str()?.trim_end_matches('.').to_string();
        let ip = v["Self"]["TailscaleIPs"]
            .as_array()
            .and_then(|ips| ips.iter().filter_map(|i| i.as_str()).find(|i| is_tailscale_ip(i)))
            .map(|s| s.to_string());
        Some((name, ip))
    });
    let mut rt = runtime();
    rt.url_ip = None;
    if let (true, Some((_, Some(ip)))) = (by_ip, &me) {
        rt.url_ip = Some(format!("http://{}:{}", ip, IP_PORT));
    }
    let name = me.map(|(name, _)| name);
    match (served, name) {
        (Ok(out), Some(name)) if out.status.success() && !name.is_empty() => {
            rt.url = Some(format!("https://{}", name));
            rt.error = None;
        }
        (Ok(out), _) if !out.status.success() => {
            rt.url = None;
            rt.error = Some(format!("Tailscale refused: {}", String::from_utf8_lossy(&out.stderr).trim()));
        }
        (Err(_), _) => {
            rt.url = None;
            rt.error = Some("Tailscale is not installed or not running on this PC.".into());
        }
        _ => {
            rt.url = None;
            rt.error = Some("Tailscale is not connected.".into());
        }
    }
}

fn router() -> Router {
    Router::new()
        .route("/", get(page))
        .route("/icon.png", get(icon))
        .route("/icon/:size", get(icon_sized))
        .route("/manifest.json", get(manifest))
        .route("/api/login", post(login))
        .route("/api/logout", post(logout))
        .route("/api/state", get(state))
        .route("/api/projects", get(projects_list))
        .route("/api/new", post(new_conv))
        .route("/api/todos", get(todos_list))
        .route("/api/todo/status", post(todo_status))
        .route("/api/todo/add", post(todo_add))
        .route("/api/todo/delete", post(todo_delete))
        .route("/api/conv/:sid", get(conversation))
        .route("/api/screen/:sid", get(screen))
        .route("/api/send/:sid", post(send))
        .route("/api/key/:sid", post(key))
        .route("/api/wake/:sid", post(wake))
        // Phone photos: the page shrinks them first, but a raw one can be big.
        .route("/api/image", post(image).layer(axum::extract::DefaultBodyLimit::max(MAX_IMAGE_BYTES)))
}

// ── Startup ─────────────────────────────────────────────────────────────────

pub fn init(app: &AppHandle) {
    if APP.set(app.clone()).is_err() {
        return;
    }
    if let Some(cfg) = config_path().and_then(|p| fs::read_to_string(p).ok()).and_then(|s| serde_json::from_str::<Config>(&s).ok()) {
        *config() = cfg;
    }

    // The port number rarely matters (Tailscale is pointed at whatever we
    // got), so a taken or reserved preferred port is not an error.
    let listener = std::net::TcpListener::bind(("127.0.0.1", PREFERRED_PORT))
        .or_else(|_| std::net::TcpListener::bind(("127.0.0.1", 0)));
    let listener = match listener {
        Ok(l) => l,
        Err(e) => {
            runtime().error = Some(format!("Could not open a local port: {}", e));
            return;
        }
    };
    let port = listener.local_addr().map(|a| a.port()).unwrap_or(0);
    let _ = listener.set_nonblocking(true);
    runtime().port = Some(port);

    if config().enabled {
        std::thread::spawn(move || expose(port));
    }

    std::thread::spawn(move || {
        let Ok(rt) = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build() else {
            runtime().error = Some("Could not start the phone server.".into());
            return;
        };
        rt.block_on(async move {
            let Ok(listener) = tokio::net::TcpListener::from_std(listener) else { return };
            let router = router();
            if let Err(e) = axum::serve(listener, router).await {
                eprintln!("remote: serve error: {e}");
            }
        });
    });
}

// ── Commands for the webview ────────────────────────────────────────────────

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncReply {
    enabled: bool,
    /// Tab whose screen text the phone wants right now.
    watch: Option<String>,
    /// Conversations the phone has read (clear their green ring).
    read: Vec<String>,
    /// Tabs the phone asked to bring up.
    open: Vec<String>,
    /// New conversations the phone asked for (project path + session id).
    create: Vec<NewConv>,
}

#[derive(Serialize, Clone)]
pub struct NewConv {
    path: String,
    session_id: String,
}

#[tauri::command]
pub fn remote_sync(convs: Vec<Conv>) -> SyncReply {
    let enabled = config().enabled;
    let mut rt = runtime();
    rt.convs = convs;
    rt.last_sync = Some(Instant::now());
    let watch = rt
        .watch
        .as_ref()
        .filter(|(_, at)| at.elapsed() < Duration::from_secs(4))
        .map(|(id, _)| id.clone());
    SyncReply {
        enabled,
        watch,
        read: std::mem::take(&mut rt.read),
        open: std::mem::take(&mut rt.open),
        create: std::mem::take(&mut rt.create),
    }
}

#[tauri::command]
pub fn remote_screen(tab_id: String, text: String, rich: Option<String>) {
    let mut rt = runtime();
    rt.screens.retain(|_, (_, _, at)| at.elapsed() < Duration::from_secs(60));
    rt.screens.insert(tab_id, (text, rich, Instant::now()));
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteStatus {
    enabled: bool,
    has_password: bool,
    url: Option<String>,
    url_ip: Option<String>,
    error: Option<String>,
    phones: usize,
}

fn status() -> RemoteStatus {
    let cfg = config();
    let rt = runtime();
    RemoteStatus {
        enabled: cfg.enabled,
        has_password: !cfg.hash.is_empty(),
        url: rt.url.clone(),
        url_ip: rt.url_ip.clone(),
        error: rt.error.clone(),
        phones: cfg.tokens.len(),
    }
}

#[tauri::command]
pub fn remote_status() -> RemoteStatus {
    status()
}

/// Turn phone access on or off and, when `password` is given, change the
/// password. A new password signs every phone out.
#[tauri::command]
pub async fn remote_configure(enabled: bool, password: Option<String>) -> Result<RemoteStatus, String> {
    let password = password.filter(|p| !p.is_empty());
    if let Some(p) = &password {
        if p.chars().count() < MIN_PASSWORD {
            return Err(format!("The password needs at least {} characters.", MIN_PASSWORD));
        }
    }
    let hashed = match password {
        Some(p) => {
            let salt = random_token();
            let for_hash = salt.clone();
            let hash = tokio::task::spawn_blocking(move || hash_password(&for_hash, &p))
                .await
                .map_err(|e| e.to_string())?;
            Some((salt, hash))
        }
        None => None,
    };
    {
        let mut cfg = config();
        if let Some((salt, hash)) = hashed {
            cfg.salt = salt;
            cfg.hash = hash;
            cfg.tokens.clear();
        }
        if enabled && cfg.hash.is_empty() {
            return Err("Choose a password first.".into());
        }
        cfg.enabled = enabled;
        save_config(&cfg)?;
    }
    let port = runtime().port;
    match (enabled, port) {
        (true, Some(port)) => {
            tokio::task::spawn_blocking(move || expose(port)).await.map_err(|e| e.to_string())?;
        }
        (true, None) => {}
        (false, _) => {
            // Stop publishing the page; ours answers 404 while disabled anyway.
            let _ = tokio::task::spawn_blocking(|| {
                let _ = tailscale_cmd().args(["serve", &format!("--tcp={}", IP_PORT), "off"]).output();
                tailscale_cmd().args(["serve", "--https=443", "off"]).output()
            })
            .await;
            let mut rt = runtime();
            rt.url = None;
            rt.url_ip = None;
        }
    }
    Ok(status())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn password_hash_is_salted_and_stable() {
        let a = hash_password("s1", "secret-pass");
        assert_eq!(a, hash_password("s1", "secret-pass"));
        assert_ne!(a, hash_password("s2", "secret-pass"));
        assert_ne!(a, hash_password("s1", "secret-pasS"));
        assert!(same(&a, &a.clone()));
        assert!(!same(&a, "short"));
    }

    #[test]
    fn user_text_drops_bookkeeping_and_keeps_commands() {
        assert_eq!(clean_user_text("  bonjour "), Some("bonjour".into()));
        assert_eq!(clean_user_text("<system-reminder>x</system-reminder>"), None);
        assert_eq!(
            clean_user_text("<command-message>todoeq</command-message>\n<command-name>/todoeq</command-name>\n<command-args>ajoute X</command-args>"),
            Some("/todoeq ajoute X".into())
        );
        assert_eq!(clean_user_text("   "), None);
    }

    #[test]
    fn host_check_rejects_foreign_names() {
        let mut h = HeaderMap::new();
        h.insert(header::HOST, HeaderValue::from_static("pc.tail1.ts.net"));
        assert!(host_ok(&h));
        h.insert(header::HOST, HeaderValue::from_static("127.0.0.1:47615"));
        assert!(host_ok(&h));
        h.insert(header::HOST, HeaderValue::from_static("evil.example.com"));
        assert!(!host_ok(&h));
        assert!(!host_ok(&HeaderMap::new()));
    }

    #[test]
    fn reads_a_transcript_tail() {
        let dir = std::env::temp_dir().join(format!("eq-remote-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("t.jsonl");
        let lines = [
            r#"{"type":"user","message":{"content":"Salut"}}"#,
            r#"{"type":"user","isMeta":true,"message":{"content":"hidden"}}"#,
            r#"{"type":"assistant","message":{"model":"claude-x","content":[{"type":"thinking","thinking":"..."},{"type":"text","text":"Bonjour"},{"type":"tool_use","id":"t1","name":"Bash","input":{"description":"List files"}}]}}"#,
            r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t1","content":"ok"}]}}"#,
            r#"{"type":"assistant","isSidechain":true,"message":{"content":[{"type":"text","text":"sub agent"}]}}"#,
            r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t2","name":"AskUserQuestion","input":{"questions":[{"question":"Q?","options":[{"label":"A"}]}]}}]}}"#,
            "not json",
        ];
        fs::write(&path, lines.join("\n")).unwrap();
        let (items, model) = read_items(&path).unwrap();
        let _ = fs::remove_dir_all(&dir);
        assert_eq!(model.as_deref(), Some("claude-x"));
        let kinds: Vec<&str> = items.iter().map(|i| i["r"].as_str().unwrap()).collect();
        assert_eq!(kinds, ["u", "a", "t", "t"]);
        assert_eq!(items[2]["pending"], json!(false));
        assert_eq!(items[2]["brief"], json!("List files"));
        assert_eq!(items[3]["pending"], json!(true));
        assert_eq!(items[3]["questions"][0]["question"], json!("Q?"));
    }

    include!("remote_http_test.rs");
}
