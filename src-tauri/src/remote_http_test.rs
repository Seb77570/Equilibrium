// Included inside `remote::tests` (see the end of remote.rs).

/// One raw HTTP/1.1 request; returns (status, headers, body).
async fn http(port: u16, method: &str, path: &str, extra: &str, body: &str) -> (u16, String, String) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let req = format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n{extra}\r\n{body}",
        body.len()
    );
    s.write_all(req.as_bytes()).await.unwrap();
    let mut raw = Vec::new();
    s.read_to_end(&mut raw).await.unwrap();
    let text = String::from_utf8_lossy(&raw).to_string();
    let status = text.split_whitespace().nth(1).and_then(|c| c.parse().ok()).unwrap_or(0);
    let (head, body) = text.split_once("\r\n\r\n").unwrap_or((&text, ""));
    (status, head.to_string(), body.to_string())
}

/// The whole gate, over real HTTP: off → nothing; on → login needed, wrong
/// password refused, right one opens the API, logout closes it.
#[tokio::test]
async fn server_only_opens_to_a_logged_in_phone() {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move { axum::serve(listener, router()).await.unwrap() });

    let dir = std::env::temp_dir().join(format!("eq-remote-http-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    let path = dir.join("t.jsonl");
    fs::write(&path, r#"{"type":"user","message":{"content":"Salut"}}"#).unwrap();
    {
        let mut rt = runtime();
        rt.convs = vec![Conv {
            tab_id: "tab1".into(),
            session_id: "sess-1".into(),
            title: "Ma conv".into(),
            project: "LCS".into(),
            cwd: String::new(),
            working: false,
            unread: true,
            bracketed: true,
        }];
        rt.paths.insert("sess-1".into(), path.clone());
    }
    let hdr = "X-Equilibrium: 1\r\n";

    // Off: every door answers "not found", even the login page.
    assert_eq!(http(port, "GET", "/", "", "").await.0, 404);
    assert_eq!(http(port, "POST", "/api/login", hdr, r#"{"password":"x"}"#).await.0, 404);

    {
        let mut cfg = config();
        cfg.enabled = true;
        cfg.salt = "salt".into();
        cfg.hash = hash_password("salt", "bon-mot-de-passe");
    }

    // On, not logged in: the login page, and no data.
    let (code, _, body) = http(port, "GET", "/", "", "").await;
    assert_eq!(code, 200);
    assert!(body.contains("password") && !body.contains("api/state"));
    assert_eq!(http(port, "GET", "/api/state", "", "").await.0, 401);
    assert_eq!(http(port, "GET", "/api/conv/sess-1", "", "").await.0, 401);
    assert_eq!(http(port, "POST", "/api/send/sess-1", hdr, r#"{"text":"hi"}"#).await.0, 401);
    assert_eq!(http(port, "GET", "/api/state", "Cookie: eq_session=made-up\r\n", "").await.0, 401);

    // A request to another name (DNS rebinding) is not ours to answer.
    {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        s.write_all(b"GET / HTTP/1.1\r\nHost: evil.example.com\r\nConnection: close\r\n\r\n").await.unwrap();
        let mut raw = String::new();
        s.read_to_string(&mut raw).await.unwrap();
        assert!(raw.starts_with("HTTP/1.1 404"));
    }

    // Login: needs our header, refuses a wrong password, accepts the right one.
    assert_eq!(http(port, "POST", "/api/login", "", r#"{"password":"bon-mot-de-passe"}"#).await.0, 403);
    assert_eq!(http(port, "POST", "/api/login", hdr, r#"{"password":"mauvais"}"#).await.0, 401);
    let (code, head, _) = http(port, "POST", "/api/login", hdr, r#"{"password":"bon-mot-de-passe"}"#).await;
    assert_eq!(code, 200);
    let cookie_line = head.lines().find(|l| l.to_ascii_lowercase().starts_with("set-cookie:")).unwrap();
    assert!(cookie_line.contains("HttpOnly") && cookie_line.contains("Secure") && cookie_line.contains("SameSite=Strict"));
    let token = between(cookie_line, "eq_session=", ";").unwrap().to_string();
    let auth = format!("Cookie: eq_session={}\r\n", token);
    let auth_w = format!("{}{}", auth, hdr);

    // Logged in: the app page and the data.
    assert!(http(port, "GET", "/", &auth, "").await.2.contains("api/state"));
    let (code, _, body) = http(port, "GET", "/api/state", &auth, "").await;
    assert_eq!(code, 200);
    assert!(body.contains("Ma conv") && body.contains("\"live\":false"));
    let (code, _, body) = http(port, "GET", "/api/conv/sess-1", &auth, "").await;
    assert_eq!(code, 200);
    assert!(body.contains("Salut"));
    assert_eq!(runtime().read, vec!["sess-1".to_string()]); // reading clears the ring
    assert_eq!(http(port, "GET", "/api/conv/unknown", &auth, "").await.0, 404);
    assert_eq!(http(port, "GET", "/api/conv/..%2F..%2Fsecret", &auth, "").await.0, 404);

    // Writing needs the header too, and a terminal that is running.
    assert_eq!(http(port, "POST", "/api/send/sess-1", &auth, r#"{"text":"hi"}"#).await.0, 403);
    assert_eq!(http(port, "POST", "/api/send/sess-1", &auth_w, r#"{"text":"hi"}"#).await.0, 409);
    assert_eq!(http(port, "POST", "/api/send/sess-1", &auth_w, r#"{"text":"  "}"#).await.0, 400);
    assert_eq!(http(port, "POST", "/api/key/sess-1", &auth_w, r#"{"key":"rm -rf"}"#).await.0, 400);
    assert_eq!(http(port, "POST", "/api/wake/sess-1", &auth_w, "{}").await.0, 200);
    assert_eq!(runtime().open, vec!["tab1".to_string()]);

    // Photos: only real images are saved, and only for a logged-in phone.
    assert_eq!(http(port, "POST", "/api/image", hdr, "\u{89}PNG").await.0, 401);
    assert_eq!(http(port, "POST", "/api/image", &auth, "x").await.0, 403);
    assert_eq!(http(port, "POST", "/api/image", &auth_w, "hello, not a picture").await.0, 400);
    {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let png: &[u8] = b"\x89PNG\r\n\x1a\nfake-pixels";
        let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let head = format!(
            "POST /api/image HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\nContent-Type: image/png\r\nContent-Length: {}\r\n{auth_w}\r\n",
            png.len()
        );
        s.write_all(head.as_bytes()).await.unwrap();
        s.write_all(png).await.unwrap();
        let mut raw = String::new();
        s.read_to_string(&mut raw).await.unwrap();
        assert!(raw.starts_with("HTTP/1.1 200"), "{raw}");
        let v: Value = serde_json::from_str(raw.split_once("\r\n\r\n").unwrap().1).unwrap();
        let saved = PathBuf::from(v["path"].as_str().unwrap());
        assert!(saved.file_name().unwrap().to_string_lossy().ends_with(".png"));
        assert_eq!(fs::read(&saved).unwrap(), png);
        let _ = fs::remove_file(saved);
    }

    // Logout: the cookie is dead.
    assert_eq!(http(port, "POST", "/api/logout", &auth_w, "{}").await.0, 200);
    assert_eq!(http(port, "GET", "/api/state", &auth, "").await.0, 401);

    // Five wrong passwords lock the door, even for the right one.
    for _ in 0..MAX_FAILS {
        http(port, "POST", "/api/login", hdr, r#"{"password":"mauvais"}"#).await;
    }
    assert_eq!(http(port, "POST", "/api/login", hdr, r#"{"password":"bon-mot-de-passe"}"#).await.0, 429);

    let _ = fs::remove_dir_all(&dir);
    *config() = Config::default();
}
