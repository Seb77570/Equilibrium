// Desktop integration: clipboard reads for paste, and the taskbar badge.

use serde::Serialize;

// ── Paste ───────────────────────────────────────────────────────────────────
// Read through the OS rather than the webview: `navigator.clipboard.read()`
// makes WebView2 ask "allow clipboard access?" on the first paste of every
// launch. Nothing asks when the app reads its own clipboard natively.

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum ClipboardPaste {
    /// A bitmap (Win+Shift+S, Snipping Tool…), saved as a PNG so an
    /// image-aware CLI like Claude Code can take its path as input.
    Image { path: String },
    Text { text: String },
    Empty,
}

#[tauri::command]
pub async fn read_clipboard_paste() -> Result<ClipboardPaste, String> {
    tauri::async_runtime::spawn_blocking(read_clipboard_blocking)
        .await
        .map_err(|e| e.to_string())?
}

fn read_clipboard_blocking() -> Result<ClipboardPaste, String> {
    let mut clipboard = arboard::Clipboard::new().map_err(|e| format!("clipboard unavailable: {e}"))?;
    // Image first: a screenshot also carries no text, and text copied from a
    // page never comes with a bitmap, so the order only matters for images.
    if let Ok(img) = clipboard.get_image() {
        let path = save_png(img.width as u32, img.height as u32, &img.bytes)?;
        return Ok(ClipboardPaste::Image { path });
    }
    match clipboard.get_text() {
        Ok(text) if !text.is_empty() => Ok(ClipboardPaste::Text { text }),
        _ => Ok(ClipboardPaste::Empty),
    }
}

/// Pasted screenshots are only needed while Claude reads them. Without this
/// the folder grew forever (one PNG per paste); run once at startup, it drops
/// anything older than `max_age_days`. Best-effort: errors are ignored.
pub fn clean_old_pastes(max_age_days: u64) {
    let dir = std::env::temp_dir().join("equilibrium-clipboard");
    let Ok(entries) = std::fs::read_dir(&dir) else { return };
    let max_age = std::time::Duration::from_secs(max_age_days * 24 * 3600);
    for entry in entries.flatten() {
        let path = entry.path();
        let is_paste = path
            .file_name()
            .and_then(|n| n.to_str())
            .map_or(false, |n| n.starts_with("paste-"));
        if !is_paste || !path.is_file() {
            continue;
        }
        let old = entry
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.elapsed().ok())
            .map_or(false, |age| age > max_age);
        if old {
            let _ = std::fs::remove_file(&path);
        }
    }
}

/// A file dropped on the compose bar. The webview only hands over its bytes —
/// native file drops are off so the tab strip can use HTML drag and drop — so
/// it is copied next to the pasted screenshots, under its own name, and that
/// copy's path is what gets typed for Claude. Same "paste-" prefix, so the
/// startup sweep clears it after a week like the rest.
#[tauri::command]
pub async fn save_dropped_file(name: String, bytes: Vec<u8>) -> Result<String, String> {
    let safe: String = name
        .chars()
        .map(|c| if c.is_alphanumeric() || matches!(c, '.' | '-' | '_' | ' ' | '(' | ')') { c } else { '_' })
        .collect::<String>()
        .trim()
        .trim_start_matches('.')
        .chars()
        .take(120)
        .collect();
    let safe = if safe.is_empty() { "file".to_string() } else { safe };
    let mut dir = std::env::temp_dir();
    dir.push("equilibrium-clipboard");
    std::fs::create_dir_all(&dir).map_err(|e| format!("create temp dir failed: {e}"))?;
    let short = uuid::Uuid::new_v4().simple().to_string();
    let full = dir.join(format!("paste-{}-{}", &short[..8], safe));
    std::fs::write(&full, &bytes).map_err(|e| format!("write file failed: {e}"))?;
    Ok(full.to_string_lossy().to_string())
}

// Same folder and naming as project::save_clipboard_image.
fn save_png(width: u32, height: u32, rgba: &[u8]) -> Result<String, String> {
    let mut dir = std::env::temp_dir();
    dir.push("equilibrium-clipboard");
    std::fs::create_dir_all(&dir).map_err(|e| format!("create temp dir failed: {e}"))?;
    let full = dir.join(format!("paste-{}.png", uuid::Uuid::new_v4()));
    let file = std::fs::File::create(&full).map_err(|e| format!("create image failed: {e}"))?;
    let mut encoder = png::Encoder::new(std::io::BufWriter::new(file), width, height);
    encoder.set_color(png::ColorType::Rgba);
    encoder.set_depth(png::BitDepth::Eight);
    let mut writer = encoder.write_header().map_err(|e| format!("png header failed: {e}"))?;
    writer.write_image_data(rgba).map_err(|e| format!("png write failed: {e}"))?;
    Ok(full.to_string_lossy().to_string())
}

// ── Taskbar badge ───────────────────────────────────────────────────────────
// Windows has no numeric badge for desktop apps; the WhatsApp-style dot is an
// overlay icon drawn over the corner of the taskbar button. Drawn here rather
// than shipped as a file: a green dot with a dark rim, readable on light and
// dark taskbars alike.

const BADGE_SIZE: u32 = 32;

fn badge_rgba() -> Vec<u8> {
    let size = BADGE_SIZE as f32;
    let center = size / 2.0;
    let outer = size / 2.0; // dark rim
    let inner = outer - 3.0; // green fill
    let mut px = Vec::with_capacity((BADGE_SIZE * BADGE_SIZE * 4) as usize);
    for y in 0..BADGE_SIZE {
        for x in 0..BADGE_SIZE {
            let d = ((x as f32 + 0.5 - center).powi(2) + (y as f32 + 0.5 - center).powi(2)).sqrt();
            // One pixel of antialiasing on each edge.
            let alpha = (outer - d + 0.5).clamp(0.0, 1.0);
            let fill = (inner - d + 0.5).clamp(0.0, 1.0);
            // Green #22C55E over rim #0B0D10.
            let mix = |g: f32, r: f32| (r + (g - r) * fill).round() as u8;
            px.extend_from_slice(&[
                mix(0x22 as f32, 0x0B as f32),
                mix(0xC5 as f32, 0x0D as f32),
                mix(0x5E as f32, 0x10 as f32),
                (alpha * 255.0).round() as u8,
            ]);
        }
    }
    px
}

/// Show (`on`) or clear the green dot on the app's taskbar button.
#[tauri::command]
pub fn set_attention_badge(window: tauri::WebviewWindow, on: bool) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        let icon = on.then(|| tauri::image::Image::new_owned(badge_rgba(), BADGE_SIZE, BADGE_SIZE));
        window.set_overlay_icon(icon).map_err(|e| e.to_string())?;
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (window, on);
    }
    Ok(())
}

// ── Keep awake ──────────────────────────────────────────────────────────────
// Sleep freezes every process, so a Claude left working would stop mid-task.
// While any agent is working the app asks Windows to stay awake (the screen
// may still turn off); once all are done it lets go and normal sleep resumes.
// Shows up in `powercfg /requests` with the reason below. Closing the lid
// still sleeps unless the lid setting says otherwise.

#[cfg(target_os = "windows")]
static POWER_REQUEST: std::sync::Mutex<Option<isize>> = std::sync::Mutex::new(None);

#[tauri::command]
pub fn set_keep_awake(on: bool) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        use windows::core::PWSTR;
        use windows::Win32::Foundation::HANDLE;
        use windows::Win32::System::Power::{PowerClearRequest, PowerCreateRequest, PowerSetRequest, PowerRequestSystemRequired};
        use windows::Win32::System::Threading::{POWER_REQUEST_CONTEXT_SIMPLE_STRING, REASON_CONTEXT, REASON_CONTEXT_0};

        let mut slot = POWER_REQUEST.lock().map_err(|e| e.to_string())?;
        let handle = match *slot {
            Some(h) => HANDLE(h as *mut _),
            None => {
                if !on {
                    return Ok(());
                }
                let mut reason: Vec<u16> = "Equilibrium: a Claude task is running".encode_utf16().chain(Some(0)).collect();
                let context = REASON_CONTEXT {
                    Version: 0, // POWER_REQUEST_CONTEXT_VERSION
                    Flags: POWER_REQUEST_CONTEXT_SIMPLE_STRING,
                    Reason: REASON_CONTEXT_0 { SimpleReasonString: PWSTR(reason.as_mut_ptr()) },
                };
                let h = unsafe { PowerCreateRequest(&context) }.map_err(|e| e.to_string())?;
                *slot = Some(h.0 as isize);
                h
            }
        };
        unsafe {
            if on {
                PowerSetRequest(handle, PowerRequestSystemRequired)
            } else {
                PowerClearRequest(handle, PowerRequestSystemRequired)
            }
        }
        .map_err(|e| e.to_string())?;
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = on;
    }
    Ok(())
}
