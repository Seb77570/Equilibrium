// Local files (file:///C:/…/page.html) in the app's browser tab.
//
// The tab is an <iframe> on an http://localhost page, and a web page may not
// load file:// addresses. So the files are served over http by a tiny server
// on 127.0.0.1, at http://127.0.0.1:<port>/<key>/C:/Users/…/page.html: the
// page's relative links (its images, styles, scripts) resolve to the files
// next to it, through the same server.
//
// <key> is a random value made at each start and known only to the app: a
// web site open elsewhere on this PC can't guess it, so it can't read files
// through this server. Only GET of existing files; no folder listings.

use std::path::PathBuf;
use std::sync::OnceLock;

use axum::{
    body::Body,
    http::{header, HeaderValue, Method, Response, StatusCode, Uri},
    routing::any,
    Router,
};

struct Server {
    port: u16,
    key: String,
}

static SERVER: OnceLock<Server> = OnceLock::new();

fn server() -> Result<&'static Server, String> {
    if let Some(s) = SERVER.get() {
        return Ok(s);
    }
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).map_err(|e| e.to_string())?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    listener.set_nonblocking(true).map_err(|e| e.to_string())?;
    let key = uuid::Uuid::new_v4().simple().to_string();
    if SERVER.set(Server { port, key }).is_err() {
        // Another call won the race: use its server, drop this listener.
        return SERVER.get().ok_or_else(|| "local file server missing".to_string());
    }
    std::thread::spawn(move || {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("local_files: tokio runtime");
        rt.block_on(async move {
            let listener = tokio::net::TcpListener::from_std(listener).expect("local_files: listener");
            let router = Router::new().fallback(any(handle));
            if let Err(e) = axum::serve(listener, router).await {
                eprintln!("local_files: {e}");
            }
        });
    });
    SERVER.get().ok_or_else(|| "local file server missing".to_string())
}

/// The http address the browser tab loads for a file:/// address (or a plain
/// Windows path).
#[tauri::command]
pub fn local_file_url(url: String) -> Result<String, String> {
    let path = file_path_of(&url).ok_or("not a local file address")?;
    let s = server()?;
    // Forward slashes, each part percent-encoded, so relative links resolve.
    let encoded: Vec<String> = path
        .to_string_lossy()
        .replace('\\', "/")
        .split('/')
        .map(|part| encode(part))
        .collect();
    Ok(format!("http://127.0.0.1:{}/{}/{}", s.port, s.key, encoded.join("/")))
}

/// C:\x\y.html from file:///C:/x/y.html, file:///C:\x\y.html or C:\x\y.html.
fn file_path_of(url: &str) -> Option<PathBuf> {
    let rest = if url.len() >= 8 && url[..8].eq_ignore_ascii_case("file:///") {
        &url[8..]
    } else if url.len() >= 7 && url[..7].eq_ignore_ascii_case("file://") {
        &url[7..]
    } else {
        url
    };
    let rest = rest.split(['#', '?']).next().unwrap_or("");
    let decoded = decode(rest)?;
    let b = decoded.as_bytes();
    // A drive path only (C:/…): the server must never be asked for a share.
    if b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'/' || b[2] == b'\\') {
        Some(PathBuf::from(decoded.replace('/', "\\")))
    } else {
        None
    }
}

async fn handle(method: Method, uri: Uri) -> Response<Body> {
    if method != Method::GET && method != Method::HEAD {
        return status(StatusCode::METHOD_NOT_ALLOWED);
    }
    let Some(s) = SERVER.get() else { return status(StatusCode::SERVICE_UNAVAILABLE) };
    let path = uri.path().trim_start_matches('/');
    let Some((key, rest)) = path.split_once('/') else { return status(StatusCode::NOT_FOUND) };
    if key != s.key {
        return status(StatusCode::NOT_FOUND);
    }
    let Some(file) = file_path_of(rest) else { return status(StatusCode::NOT_FOUND) };
    if !file.is_file() {
        return status(StatusCode::NOT_FOUND);
    }
    match tokio::fs::read(&file).await {
        Ok(bytes) => {
            let mut r = Response::new(Body::from(bytes));
            let mime = mime_of(&file);
            if let Ok(v) = HeaderValue::from_str(mime) {
                r.headers_mut().insert(header::CONTENT_TYPE, v);
            }
            r.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
            r
        }
        Err(_) => status(StatusCode::NOT_FOUND),
    }
}

fn status(code: StatusCode) -> Response<Body> {
    Response::builder().status(code).body(Body::empty()).unwrap()
}

fn mime_of(path: &std::path::Path) -> &'static str {
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    match ext.as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "txt" | "md" | "log" | "csv" => "text/plain; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "ico" => "image/x-icon",
        "pdf" => "application/pdf",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "mp3" => "audio/mpeg",
        _ => "application/octet-stream",
    }
}

fn encode(part: &str) -> String {
    let mut out = String::new();
    for b in part.bytes() {
        if b.is_ascii_alphanumeric() || b"-._~:".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn decode(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            let hex = std::str::from_utf8(&b[i + 1..i + 3]).ok()?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_addresses_become_drive_paths() {
        assert_eq!(
            file_path_of("file:///C:/Users/me/Downloads/flow%20v2.html"),
            Some(PathBuf::from("C:\\Users\\me\\Downloads\\flow v2.html"))
        );
        assert_eq!(file_path_of("C:\\a\\b.html#top"), Some(PathBuf::from("C:\\a\\b.html")));
        assert_eq!(file_path_of("file://server/share/x.html"), None);
        assert_eq!(file_path_of("https://example.com/x.html"), None);
    }

    fn get(url: &str) -> String {
        use std::io::{Read, Write};
        let rest = url.trim_start_matches("http://");
        let (host, path) = rest.split_once('/').unwrap();
        let mut c = std::net::TcpStream::connect(host).unwrap();
        write!(c, "GET /{path} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n").unwrap();
        let mut out = String::new();
        c.read_to_string(&mut out).unwrap();
        out
    }

    #[test]
    fn serves_a_real_file_and_only_with_the_key() {
        let dir = std::env::temp_dir().join(format!("eq lf {}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("page é.html");
        std::fs::write(&file, "<h1>hello</h1>").unwrap();
        let url = local_file_url(format!("file:///{}", file.to_string_lossy().replace('\\', "/"))).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(300));
        let ok = get(&url);
        assert!(ok.starts_with("HTTP/1.1 200"), "{ok}");
        assert!(ok.contains("text/html") && ok.ends_with("<h1>hello</h1>"));
        let key = &SERVER.get().unwrap().key;
        let wrong = get(&url.replace(key.as_str(), "0123456789abcdef0123456789abcdef"));
        assert!(wrong.starts_with("HTTP/1.1 404"), "{wrong}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn served_address_round_trips() {
        let url = local_file_url("file:///C:/Users/me/My Files/é.html".into()).unwrap();
        let s = SERVER.get().unwrap();
        let rest = url.split_once(&format!("/{}/", s.key)).unwrap().1;
        assert!(!rest.contains(' '));
        assert_eq!(file_path_of(rest), Some(PathBuf::from("C:\\Users\\me\\My Files\\é.html")));
    }
}
