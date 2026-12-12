use axum::{
    body::Body,
    http::{header, Request, StatusCode},
    Router,
};
use http_body_util::BodyExt;
use image::{ColorType, ImageEncoder};
use lumina_media::{
    db::Database,
    hardware::DeviceProfile,
    media::MediaEngine,
    routes::{build_router, AppState, LoginRateLimiter},
};
use serde_json::{json, Value};
use std::net::{IpAddr, SocketAddr};
use std::path::PathBuf;
use std::sync::Arc;
use tower::ServiceExt;
use uuid::Uuid;

struct TestApp {
    app: Router,
    root: PathBuf,
}

impl TestApp {
    fn new(trusted_proxies: Vec<IpAddr>) -> Self {
        let root = std::env::temp_dir().join(format!("lumina_api_it_{}", Uuid::new_v4()));
        let media_dir = root.join("media");
        let thumb_dir = root.join("thumbs");
        let temp_dir = root.join("tmp");
        std::fs::create_dir_all(&media_dir).unwrap();
        std::fs::create_dir_all(&thumb_dir).unwrap();
        std::fs::create_dir_all(&temp_dir).unwrap();

        let db = Database::open(&root.join("it.db"), 8192).unwrap();
        let media = MediaEngine::new(db.clone(), media_dir, thumb_dir, 200, 80, 2, false).unwrap();
        let profile = DeviceProfile::detect(&root);
        let state = Arc::new(AppState {
            db,
            media,
            device_profile: profile,
            temp_dir,
            session_ttl_secs: 3600,
            argon2_memory_kib: 4096,
            max_upload_bytes: 10 * 1024 * 1024,
            config_path: None,
            cors_allowed_origins: Vec::new(),
            trusted_proxies,
            login_limiter: Arc::new(LoginRateLimiter::default()),
            auth_hash_semaphore: Arc::new(tokio::sync::Semaphore::new(2)),
        });

        Self {
            app: build_router(state),
            root,
        }
    }

    async fn send(&self, req: Request<Body>) -> (StatusCode, axum::http::HeaderMap, Value) {
        let res = self.app.clone().oneshot(req).await.unwrap();
        let status = res.status();
        let headers = res.headers().clone();
        let bytes = res.into_body().collect().await.unwrap().to_bytes();
        let body = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
        (status, headers, body)
    }

    async fn setup_admin(&self, username: &str, password: &str) -> (String, String) {
        let (status, _, body) = self
            .send(
                Request::builder()
                    .method("POST")
                    .uri("/api/auth/setup")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(
                        json!({ "username": username, "password": password }).to_string(),
                    ))
                    .unwrap(),
            )
            .await;
        assert_eq!(status, StatusCode::CREATED);
        (
            body["token"].as_str().unwrap().to_string(),
            body["user"]["id"].as_str().unwrap().to_string(),
        )
    }

    async fn create_user(
        &self,
        admin_token: &str,
        username: &str,
        password: &str,
        quota_bytes: Option<i64>,
    ) -> String {
        let payload = match quota_bytes {
            Some(q) => json!({ "username": username, "password": password, "quota_bytes": q }),
            None => json!({ "username": username, "password": password }),
        };
        let (status, _, body) = self
            .send(
                Request::builder()
                    .method("POST")
                    .uri("/api/auth/users")
                    .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(payload.to_string()))
                    .unwrap(),
            )
            .await;
        assert_eq!(status, StatusCode::CREATED);
        body["id"].as_str().unwrap().to_string()
    }

    async fn login(&self, username: &str, password: &str) -> String {
        let (status, _, body) = self
            .send(
                Request::builder()
                    .method("POST")
                    .uri("/api/auth/login")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(
                        json!({ "username": username, "password": password }).to_string(),
                    ))
                    .unwrap(),
            )
            .await;
        assert_eq!(status, StatusCode::OK);
        body["token"].as_str().unwrap().to_string()
    }
}

impl Drop for TestApp {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

fn tiny_png_bytes(r: u8, g: u8, b: u8) -> Vec<u8> {
    let img = image::RgbaImage::from_pixel(4, 4, image::Rgba([r, g, b, 255]));
    let mut out = Vec::new();
    image::codecs::png::PngEncoder::new(&mut out)
        .write_image(img.as_raw(), 4, 4, ColorType::Rgba8.into())
        .unwrap();
    out
}

fn multipart_body(boundary: &str, parts: &[(&str, &str, &[u8])]) -> Vec<u8> {
    let mut buf = Vec::new();
    for (name, filename, data) in parts {
        buf.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
        buf.extend_from_slice(
            format!("Content-Disposition: form-data; name=\"{name}\"; filename=\"{filename}\"\r\n")
                .as_bytes(),
        );
        buf.extend_from_slice(b"Content-Type: application/octet-stream\r\n\r\n");
        buf.extend_from_slice(data);
        buf.extend_from_slice(b"\r\n");
    }
    buf.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());
    buf
}

#[tokio::test]
async fn auth_lifecycle_and_session_invalidation() {
    let t = TestApp::new(Vec::new());

    // Initial auth status before setup
    let (status, _, body) = t
        .send(
            Request::builder()
                .uri("/api/auth/status")
                .body(Body::empty())
                .unwrap(),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["needs_setup"], true);
    assert_eq!(body["authenticated"], false);

    // Setup returns cookie + bearer token
    let (status, headers, setup_body) = t
        .send(
            Request::builder()
                .method("POST")
                .uri("/api/auth/setup")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    r#"{"username":"admin","password":"initialpassword"}"#,
                ))
                .unwrap(),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED);
    let set_cookie = headers
        .get(header::SET_COOKIE)
        .unwrap()
        .to_str()
        .unwrap()
        .to_string();
    assert!(set_cookie.contains("lumina_session="));
    assert!(set_cookie.contains("HttpOnly"));
    let cookie_pair = set_cookie.split(';').next().unwrap().to_string();
    let token1 = setup_body["token"].as_str().unwrap().to_string();

    // Second login creates another session
    let token2 = t.login("admin", "initialpassword").await;

    // Cookie auth works on /api/auth/me
    let (status, _, me_body) = t
        .send(
            Request::builder()
                .uri("/api/auth/me")
                .header(header::COOKIE, &cookie_pair)
                .body(Body::empty())
                .unwrap(),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(me_body["username"], "admin");

    // Password change with token1 keeps token1 valid and invalidates token2
    let (status, _, _) = t
        .send(
            Request::builder()
                .method("POST")
                .uri("/api/auth/password")
                .header(header::AUTHORIZATION, format!("Bearer {token1}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    r#"{"current_password":"initialpassword","new_password":"newpassword123"}"#,
                ))
                .unwrap(),
        )
        .await;
    assert_eq!(status, StatusCode::OK);

    let (status_t1, _, _) = t
        .send(
            Request::builder()
                .uri("/api/auth/me")
                .header(header::AUTHORIZATION, format!("Bearer {token1}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await;
    assert_eq!(status_t1, StatusCode::OK);

    let (status_t2, _, _) = t
        .send(
            Request::builder()
                .uri("/api/auth/me")
                .header(header::AUTHORIZATION, format!("Bearer {token2}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await;
    assert_eq!(status_t2, StatusCode::UNAUTHORIZED);

    // Logout revokes token1
    let (status, _, _) = t
        .send(
            Request::builder()
                .method("POST")
                .uri("/api/auth/logout")
                .header(header::AUTHORIZATION, format!("Bearer {token1}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await;
    assert_eq!(status, StatusCode::OK);

    let (status_after, _, _) = t
        .send(
            Request::builder()
                .uri("/api/auth/me")
                .header(header::AUTHORIZATION, format!("Bearer {token1}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await;
    assert_eq!(status_after, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn admin_user_management_and_specs_authorization() {
    let t = TestApp::new(Vec::new());
    let (admin_token, admin_id) = t.setup_admin("admin", "adminpass").await;
    let bob_id = t
        .create_user(&admin_token, "bob", "bobpassword", Some(1_048_576))
        .await;
    let bob_token = t.login("bob", "bobpassword").await;

    // Non-admin is forbidden from admin endpoints
    for (method, uri) in [
        ("GET", "/api/auth/users"),
        ("POST", "/api/media/scan"),
        ("GET", "/api/auth/invites"),
    ] {
        let (status, _, _) = t
            .send(
                Request::builder()
                    .method(method)
                    .uri(uri)
                    .header(header::AUTHORIZATION, format!("Bearer {bob_token}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await;
        assert_eq!(
            status,
            StatusCode::FORBIDDEN,
            "expected 403 for {method} {uri}"
        );
    }

    // /api/system/specs hides device & paths from non-admin, exposes them to admin
    let (status, _, bob_specs) = t
        .send(
            Request::builder()
                .uri("/api/system/specs")
                .header(header::AUTHORIZATION, format!("Bearer {bob_token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert!(bob_specs["device"].is_null());
    assert!(bob_specs["paths"].is_null());
    assert!(bob_specs["library"].is_object());

    let (status, _, admin_specs) = t
        .send(
            Request::builder()
                .uri("/api/system/specs")
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert!(admin_specs["device"].is_object());
    assert!(admin_specs["paths"].is_object());

    // Admin cannot demote last admin or delete self
    let (status, _, _) = t
        .send(
            Request::builder()
                .method("PATCH")
                .uri(format!("/api/auth/users/{admin_id}"))
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(r#"{"is_admin":false}"#))
                .unwrap(),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    let (status, _, _) = t
        .send(
            Request::builder()
                .method("DELETE")
                .uri(format!("/api/auth/users/{admin_id}"))
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // Admin updates and deletes Bob
    let (status, _, updated) = t
        .send(
            Request::builder()
                .method("PATCH")
                .uri(format!("/api/auth/users/{bob_id}"))
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    r#"{"display_name":"Robert","quota_bytes":2048}"#,
                ))
                .unwrap(),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(updated["display_name"], "Robert");
    assert_eq!(updated["quota_bytes"], 2048);

    let (status, _, del_body) = t
        .send(
            Request::builder()
                .method("DELETE")
                .uri(format!("/api/auth/users/{bob_id}"))
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(del_body["deleted"], true);
}

#[tokio::test]
async fn media_upload_buckets_batch_trash_and_quota() {
    let t = TestApp::new(Vec::new());
    let (admin_token, _) = t.setup_admin("admin", "adminpass").await;

    let png = tiny_png_bytes(10, 120, 220);
    let boundary = "lumina-it-boundary";
    let body_bytes = multipart_body(
        boundary,
        &[("file", "photo.png", &png), ("file", "malware.exe", b"MZ")],
    );

    let (status, _, upload_res) = t
        .send(
            Request::builder()
                .method("POST")
                .uri("/api/media/upload")
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .header(
                    header::CONTENT_TYPE,
                    format!("multipart/form-data; boundary={boundary}"),
                )
                .body(Body::from(body_bytes))
                .unwrap(),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(upload_res["uploaded"].as_array().unwrap().len(), 1);
    assert_eq!(upload_res["errors"].as_array().unwrap().len(), 1);
    let media_id = upload_res["uploaded"][0]["id"]
        .as_str()
        .unwrap()
        .to_string();

    // Buckets & patch & batch trash & empty trash
    let (status, _, buckets) = t
        .send(
            Request::builder()
                .uri("/api/media/buckets")
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(buckets["buckets"].as_array().unwrap().len(), 1);

    let (status, _, patched) = t
        .send(
            Request::builder()
                .method("PATCH")
                .uri(format!("/api/media/{media_id}"))
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(r#"{"is_favorite":true,"caption":"Beach"}"#))
                .unwrap(),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(patched["is_favorite"], true);
    assert_eq!(patched["caption"], "Beach");

    let (status, _, batch_res) = t
        .send(
            Request::builder()
                .method("POST")
                .uri("/api/media/batch")
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    json!({ "media_ids": [media_id], "is_trashed": true }).to_string(),
                ))
                .unwrap(),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(batch_res["updated"], 1);

    let (status, _, empty_res) = t
        .send(
            Request::builder()
                .method("POST")
                .uri("/api/media/trash/empty")
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(empty_res["deleted_count"], 1);

    // Quota enforcement on HTTP upload
    t.create_user(&admin_token, "tiny", "tinypassword", Some(10))
        .await;
    let tiny_token = t.login("tiny", "tinypassword").await;
    let quota_body = multipart_body(boundary, &[("file", "big.png", &png)]);
    let (status, _, quota_res) = t
        .send(
            Request::builder()
                .method("POST")
                .uri("/api/media/upload")
                .header(header::AUTHORIZATION, format!("Bearer {tiny_token}"))
                .header(
                    header::CONTENT_TYPE,
                    format!("multipart/form-data; boundary={boundary}"),
                )
                .body(Body::from(quota_body))
                .unwrap(),
        )
        .await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    assert!(quota_res["errors"][0]
        .as_str()
        .unwrap()
        .contains("Storage quota exceeded"));
}

#[tokio::test]
async fn albums_sharing_and_public_share_links() {
    let t = TestApp::new(Vec::new());
    let (admin_token, _) = t.setup_admin("admin", "adminpass").await;
    let bob_id = t
        .create_user(&admin_token, "bob", "bobpassword", None)
        .await;
    let bob_token = t.login("bob", "bobpassword").await;

    // Upload a photo as admin
    let png = tiny_png_bytes(200, 50, 50);
    let boundary = "lumina-album-it";
    let (status, _, up) = t
        .send(
            Request::builder()
                .method("POST")
                .uri("/api/media/upload")
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .header(
                    header::CONTENT_TYPE,
                    format!("multipart/form-data; boundary={boundary}"),
                )
                .body(Body::from(multipart_body(
                    boundary,
                    &[("file", "sunset.png", &png)],
                )))
                .unwrap(),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED);
    let media_id = up["uploaded"][0]["id"].as_str().unwrap().to_string();

    // Create album & add item
    let (status, _, album) = t
        .send(
            Request::builder()
                .method("POST")
                .uri("/api/albums")
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(r#"{"name":"Vacation"}"#))
                .unwrap(),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED);
    let album_id = album["id"].as_str().unwrap().to_string();

    let (status, _, _) = t
        .send(
            Request::builder()
                .method("POST")
                .uri(format!("/api/albums/{album_id}/items"))
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(json!({ "media_ids": [media_id] }).to_string()))
                .unwrap(),
        )
        .await;
    assert_eq!(status, StatusCode::OK);

    // Share with Bob, verify Bob sees it, then revoke
    let (status, _, _) = t
        .send(
            Request::builder()
                .method("POST")
                .uri(format!("/api/albums/{album_id}/shares"))
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(r#"{"username":"bob"}"#))
                .unwrap(),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED);

    let (status, _, bob_albums) = t
        .send(
            Request::builder()
                .uri("/api/albums")
                .header(header::AUTHORIZATION, format!("Bearer {bob_token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(bob_albums.as_array().unwrap().len(), 1);

    let (status, _, _) = t
        .send(
            Request::builder()
                .method("DELETE")
                .uri(format!("/api/albums/{album_id}/shares/{bob_id}"))
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await;
    assert_eq!(status, StatusCode::OK);

    // Public share link: album, thumb, file, then delete link -> 404
    let (status, _, link) = t
        .send(
            Request::builder()
                .method("POST")
                .uri(format!("/api/albums/{album_id}/share-links"))
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(r#"{"expires_hours":24}"#))
                .unwrap(),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED);
    let link_id = link["id"].as_str().unwrap().to_string();
    let share_token = link["token"].as_str().unwrap().to_string();

    let (status, _, _) = t
        .send(
            Request::builder()
                .uri(format!("/api/share/{share_token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await;
    assert_eq!(status, StatusCode::OK);

    let thumb_res = t
        .app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/api/share/{share_token}/media/{media_id}/thumb"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(thumb_res.status(), StatusCode::OK);

    let file_res = t
        .app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/api/share/{share_token}/media/{media_id}/file"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(file_res.status(), StatusCode::OK);

    let (status, _, _) = t
        .send(
            Request::builder()
                .method("DELETE")
                .uri(format!("/api/albums/{album_id}/share-links/{link_id}"))
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await;
    assert_eq!(status, StatusCode::OK);

    let (status, _, _) = t
        .send(
            Request::builder()
                .uri(format!("/api/share/{share_token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn trusted_proxy_rate_limit_uses_rightmost_untrusted_ip_over_tcp() {
    let t = TestApp::new(vec!["127.0.0.1".parse().unwrap()]);
    let _ = t.setup_admin("admin", "adminpass").await;

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server_app = t.app.clone();
    let server = tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            server_app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await;
    });

    // Connect over raw TCP so ConnectInfo<SocketAddr> is populated with 127.0.0.1 (trusted proxy).
    // Even if an attacker prepends different spoofed leftmost IPs, the rightmost untrusted IP
    // (198.51.100.77) is consistent and hits the 10-failure rate limit.
    for i in 0..10 {
        let status = send_raw_http_login(
            addr,
            &format!("203.0.113.{i}, 198.51.100.77"),
            "admin",
            "wrongpass",
        )
        .await;
        assert_eq!(status, 401);
    }
    let limited_status =
        send_raw_http_login(addr, "203.0.113.250, 198.51.100.77", "admin", "wrongpass").await;
    assert_eq!(limited_status, 429);

    server.abort();
}

async fn send_raw_http_login(addr: SocketAddr, xff: &str, username: &str, password: &str) -> u16 {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let body = json!({ "username": username, "password": password }).to_string();
    let req = format!(
        "POST /api/auth/login HTTP/1.1\r\nHost: {addr}\r\nContent-Type: application/json\r\nX-Forwarded-For: {xff}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
    stream.write_all(req.as_bytes()).await.unwrap();
    let mut resp = Vec::new();
    stream.read_to_end(&mut resp).await.unwrap();
    let head = String::from_utf8_lossy(&resp);
    head.lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|c| c.parse::<u16>().ok())
        .unwrap()
}
