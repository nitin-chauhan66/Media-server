use crate::auth::{
    extract_token_from_headers, generate_session_token, hash_password_with_memory,
    hash_session_token, verify_password, AuthUser, SESSION_COOKIE_NAME,
};
use crate::db::Database;
use crate::hardware::DeviceProfile;
use crate::media::{classify_extension, MediaEngine, ThumbSize};
use crate::models::{
    AlbumItemsRequest, AuthSettingsRequest, BatchMediaRequest, ChangePasswordRequest,
    CheckHashesRequest, CheckHashesResponse, CreateAlbumRequest, CreateInviteRequest,
    CreateShareLinkRequest, CreateUserRequest, LoginRequest, MediaItem, MediaQuery, MediaSyncQuery,
    RegisterRequest, SetupRequest, ShareAlbumRequest, ThumbSizeQuery, UpdateAlbumRequest,
    UpdateMediaRequest, UpdateUserRequest,
};
use axum::{
    body::Body,
    extract::{ConnectInfo, DefaultBodyLimit, Multipart, Path, Query, Request, State},
    http::{header, HeaderMap, HeaderValue, Method, StatusCode},
    middleware::{self, Next},
    response::{Html, IntoResponse, Response},
    routing::{delete, get, patch, post},
    Json, Router,
};
use image::codecs::png::PngEncoder;
use image::{ColorType, ImageEncoder, Rgba, RgbaImage};
use jiff::{SignedDuration, Timestamp};
use serde_json::json;
use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::path::{Path as StdPath, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration as StdDuration, Instant};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt, SeekFrom};
use tokio_util::io::ReaderStream;
use tower_http::cors::{AllowOrigin, CorsLayer};
use uuid::Uuid;

const MAX_LOGIN_FAILURES: usize = 10;
const MAX_IP_LOGIN_FAILURES: usize = 30;
const LOGIN_WINDOW: StdDuration = StdDuration::from_secs(300);

#[derive(Default)]
pub struct LoginRateLimiter {
    attempts: Mutex<HashMap<String, Vec<Instant>>>,
}

impl LoginRateLimiter {
    pub fn check_limited(&self, key: &str) -> Option<u64> {
        self.check_limited_with_max(key, MAX_LOGIN_FAILURES)
    }

    pub fn check_limited_with_max(&self, key: &str, max_failures: usize) -> Option<u64> {
        let now = Instant::now();
        let mut map = self.attempts.lock().ok()?;
        let entries = map.entry(key.to_string()).or_default();
        entries.retain(|t| now.duration_since(*t) < LOGIN_WINDOW);
        if entries.len() >= max_failures {
            let oldest = entries.first().copied().unwrap_or(now);
            let wait = LOGIN_WINDOW
                .saturating_sub(now.duration_since(oldest))
                .as_secs()
                .max(1);
            Some(wait)
        } else {
            None
        }
    }

    pub fn record_failure(&self, key: &str) {
        let now = Instant::now();
        if let Ok(mut map) = self.attempts.lock() {
            let entries = map.entry(key.to_string()).or_default();
            entries.retain(|t| now.duration_since(*t) < LOGIN_WINDOW);
            entries.push(now);
            if map.len() > 4096 {
                map.retain(|_, v| {
                    v.retain(|t| now.duration_since(*t) < LOGIN_WINDOW);
                    !v.is_empty()
                });
            }
        }
    }

    pub fn clear(&self, key: &str) {
        if let Ok(mut map) = self.attempts.lock() {
            map.remove(key);
        }
    }
}

#[derive(Clone)]
pub struct AppState {
    pub db: Database,
    pub media: MediaEngine,
    pub device_profile: DeviceProfile,
    pub temp_dir: PathBuf,
    pub session_ttl_secs: i64,
    pub argon2_memory_kib: u32,
    pub max_upload_bytes: usize,
    pub config_path: Option<PathBuf>,
    pub cors_allowed_origins: Vec<String>,
    pub trusted_proxies: Vec<IpAddr>,
    pub login_limiter: Arc<LoginRateLimiter>,
    pub auth_hash_semaphore: Arc<tokio::sync::Semaphore>,
}

pub fn build_router(state: Arc<AppState>) -> Router {
    let max_upload = state.max_upload_bytes;
    let allowed_origins: Vec<HeaderValue> = state
        .cors_allowed_origins
        .iter()
        .filter_map(|o| HeaderValue::from_str(o.trim()).ok())
        .collect();

    let router = Router::new()
        .route("/", get(serve_ui))
        .route("/manifest.webmanifest", get(serve_manifest))
        .route("/sw.js", get(serve_sw))
        .route("/icons/icon.svg", get(serve_icon_svg))
        .route("/icons/icon-192.png", get(serve_icon_192))
        .route("/icons/icon-512.png", get(serve_icon_512))
        .route("/api/health", get(health_check))
        // Authentication routes
        .route("/api/auth/status", get(auth_status))
        .route("/api/auth/settings", patch(update_auth_settings))
        .route("/api/auth/setup", post(auth_setup))
        .route("/api/auth/register", post(auth_register))
        .route("/api/auth/login", post(auth_login))
        .route("/api/auth/logout", post(auth_logout))
        .route("/api/auth/me", get(auth_me))
        .route("/api/auth/password", post(auth_change_password))
        .route("/api/auth/users", get(list_users).post(create_user))
        .route(
            "/api/auth/users/:id",
            patch(update_user).delete(delete_user),
        )
        .route("/api/auth/invites", get(list_invites).post(create_invite))
        .route("/api/auth/invites/:id", delete(delete_invite))
        // Public read-only share routes
        .route("/api/share/:token", get(get_public_share))
        .route(
            "/api/share/:token/media/:media_id/thumb",
            get(serve_public_share_thumb),
        )
        .route(
            "/api/share/:token/media/:media_id/file",
            get(stream_public_share_file),
        )
        // Protected media & system routes
        .route("/api/system/specs", get(system_specs))
        .route("/api/media", get(list_media))
        .route("/api/media/sync", get(sync_media))
        .route("/api/media/buckets", get(media_buckets))
        .route("/api/media/check-hashes", post(check_hashes))
        .route(
            "/api/media/upload",
            post(upload_media).layer(DefaultBodyLimit::max(max_upload)),
        )
        .route("/api/media/batch", post(batch_update_media))
        .route("/api/media/trash/empty", post(empty_trash))
        .route("/api/media/scan", post(scan_media))
        .route(
            "/api/media/:id",
            get(get_media).patch(update_media).delete(delete_media),
        )
        .route("/api/media/:id/file", get(stream_media_file))
        .route("/api/media/:id/thumb", get(serve_thumbnail))
        .route("/api/albums", get(list_albums).post(create_album))
        .route("/api/albums/:id", delete(delete_album).patch(update_album))
        .route("/api/albums/:id/items", post(add_album_items))
        .route("/api/albums/:id/items/:media_id", delete(remove_album_item))
        .route(
            "/api/albums/:id/shares",
            get(list_album_shares).post(add_album_share),
        )
        .route(
            "/api/albums/:id/shares/:user_id",
            delete(remove_album_share),
        )
        .route(
            "/api/albums/:id/share-links",
            get(list_share_links).post(create_share_link),
        )
        .route(
            "/api/albums/:id/share-links/:link_id",
            delete(delete_share_link),
        );

    let router = if allowed_origins.is_empty() {
        router
    } else {
        router.layer(
            CorsLayer::new()
                .allow_origin(AllowOrigin::list(allowed_origins))
                .allow_methods([Method::GET, Method::POST, Method::PATCH, Method::DELETE])
                .allow_headers([
                    header::AUTHORIZATION,
                    header::CONTENT_TYPE,
                    header::RANGE,
                    header::IF_NONE_MATCH,
                ])
                .expose_headers([header::ETAG, header::CONTENT_RANGE, header::ACCEPT_RANGES])
                .allow_credentials(true),
        )
    };

    router
        .layer(middleware::from_fn(security_headers))
        .with_state(state)
}

async fn security_headers(req: Request, next: Next) -> Response {
    let mut res = next.run(req).await;
    let headers = res.headers_mut();
    headers
        .entry(header::X_CONTENT_TYPE_OPTIONS)
        .or_insert_with(|| HeaderValue::from_static("nosniff"));
    headers
        .entry(header::X_FRAME_OPTIONS)
        .or_insert_with(|| HeaderValue::from_static("DENY"));
    headers
        .entry(header::REFERRER_POLICY)
        .or_insert_with(|| HeaderValue::from_static("same-origin"));
    headers
        .entry(header::CONTENT_SECURITY_POLICY)
        .or_insert_with(|| {
            HeaderValue::from_static(
                "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
            )
        });
    res
}

fn build_response(builder: axum::http::response::Builder, body: Body) -> Response {
    builder
        .body(body)
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

async fn serve_ui() -> Html<&'static str> {
    Html(include_str!("ui/index.html"))
}

async fn serve_manifest() -> Response {
    let manifest = json!({
        "id": "/",
        "name": "Lumina Photos",
        "short_name": "Lumina",
        "description": "Self-hosted Google Photos-like media server",
        "start_url": "/",
        "scope": "/",
        "display": "standalone",
        "theme_color": "#0b57d0",
        "background_color": "#f8fafd",
        "icons": [
            {
                "src": "/icons/icon-192.png",
                "sizes": "192x192",
                "type": "image/png",
                "purpose": "any maskable"
            },
            {
                "src": "/icons/icon-512.png",
                "sizes": "512x512",
                "type": "image/png",
                "purpose": "any maskable"
            },
            {
                "src": "/icons/icon.svg",
                "sizes": "any",
                "type": "image/svg+xml"
            }
        ]
    });
    build_response(
        Response::builder()
            .status(StatusCode::OK)
            .header(
                header::CONTENT_TYPE,
                "application/manifest+json; charset=utf-8",
            )
            .header(header::CACHE_CONTROL, "public, max-age=3600"),
        Body::from(manifest.to_string()),
    )
}

async fn serve_sw() -> Response {
    const SW_JS: &str = r#"const CACHE_NAME = "lumina-shell-v2";
const SHELL_URLS = ["/", "/manifest.webmanifest", "/icons/icon-192.png", "/icons/icon.svg"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_URLS)).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/")) return;

  event.respondWith(
    fetch(event.request)
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put(event.request, copy));
        }
        return res;
      })
      .catch(() => caches.match(event.request))
  );
});
"#;
    build_response(
        Response::builder()
            .status(StatusCode::OK)
            .header(
                header::CONTENT_TYPE,
                "application/javascript; charset=utf-8",
            )
            .header(header::CACHE_CONTROL, "no-cache"),
        Body::from(SW_JS),
    )
}

async fn serve_icon_svg() -> Response {
    const SVG: &str = r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none"><rect width="24" height="24" rx="6" fill="#ffffff"/><path d="M12 3a4.5 4.5 0 0 1 4.5 4.5V12H12V3z" fill="#EA4335"/><path d="M21 12a4.5 4.5 0 0 1-4.5 4.5H12V12h9z" fill="#FBBC04"/><path d="M12 21a4.5 4.5 0 0 1-4.5-4.5V12H12v9z" fill="#34A853"/><path d="M3 12a4.5 4.5 0 0 1 4.5-4.5H12V12H3z" fill="#4285F4"/></svg>"##;
    build_response(
        Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "image/svg+xml; charset=utf-8")
            .header(header::CACHE_CONTROL, "public, max-age=86400"),
        Body::from(SVG),
    )
}

async fn serve_icon_192() -> Response {
    static ICON: OnceLock<Vec<u8>> = OnceLock::new();
    let bytes = ICON.get_or_init(|| render_pinwheel_png(192));
    build_response(
        Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "image/png")
            .header(header::CACHE_CONTROL, "public, max-age=86400"),
        Body::from(bytes.clone()),
    )
}

async fn serve_icon_512() -> Response {
    static ICON: OnceLock<Vec<u8>> = OnceLock::new();
    let bytes = ICON.get_or_init(|| render_pinwheel_png(512));
    build_response(
        Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "image/png")
            .header(header::CACHE_CONTROL, "public, max-age=86400"),
        Body::from(bytes.clone()),
    )
}

fn render_pinwheel_png(size: u32) -> Vec<u8> {
    let mut img = RgbaImage::from_pixel(size, size, Rgba([248, 250, 253, 255]));
    let s = size as f32;
    let cx = s * 0.5;
    let cy = s * 0.5;
    let r = s * 0.19;

    type PetalSpec = (f32, f32, [u8; 4], fn(f32, f32) -> bool);
    let petals: [PetalSpec; 4] = [
        (cx, cy - r, [234, 67, 53, 255], |dx, _dy| dx >= 0.0),
        (cx + r, cy, [251, 188, 4, 255], |_dx, dy| dy >= 0.0),
        (cx, cy + r, [52, 168, 83, 255], |dx, _dy| dx <= 0.0),
        (cx - r, cy, [66, 133, 244, 255], |_dx, dy| dy <= 0.0),
    ];

    for y in 0..size {
        for x in 0..size {
            let px = x as f32 + 0.5;
            let py = y as f32 + 0.5;
            for &(pcx, pcy, col, half) in &petals {
                let dx = px - pcx;
                let dy = py - pcy;
                if half(dx, dy) && (dx * dx + dy * dy) <= r * r {
                    img.put_pixel(x, y, Rgba(col));
                }
            }
        }
    }

    let mut out = Vec::new();
    let encoder = PngEncoder::new(&mut out);
    let _ = encoder.write_image(img.as_raw(), size, size, ColorType::Rgba8.into());
    out
}

async fn health_check() -> impl IntoResponse {
    Json(json!({ "status": "ok", "service": "lumina-media" }))
}

fn is_trusted_proxy(peer: Option<SocketAddr>, trusted_proxies: &[IpAddr]) -> bool {
    let Some(addr) = peer else {
        return false;
    };
    trusted_proxies.contains(&addr.ip())
}

fn is_https_request(
    headers: &HeaderMap,
    peer: Option<SocketAddr>,
    trusted_proxies: &[IpAddr],
) -> bool {
    if !is_trusted_proxy(peer, trusted_proxies) {
        return false;
    }
    if let Some(proto) = headers
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
    {
        if proto.trim().eq_ignore_ascii_case("https") {
            return true;
        }
    }
    if let Some(fwd) = headers.get("forwarded").and_then(|v| v.to_str().ok()) {
        if fwd.to_ascii_lowercase().contains("proto=https") {
            return true;
        }
    }
    false
}

fn build_session_cookie(
    headers: &HeaderMap,
    peer: Option<SocketAddr>,
    trusted_proxies: &[IpAddr],
    raw_token: &str,
    max_age_secs: i64,
) -> String {
    let secure = if is_https_request(headers, peer, trusted_proxies) {
        "; Secure"
    } else {
        ""
    };
    format!(
        "{SESSION_COOKIE_NAME}={raw_token}; HttpOnly; Path=/; SameSite=Lax; Max-Age={max_age_secs}{secure}"
    )
}

async fn auth_status(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<impl IntoResponse, AppError> {
    let db = state.db.clone();
    let (user_count, allow_registration) = tokio::task::spawn_blocking(move || {
        Ok::<_, anyhow::Error>((db.user_count()?, db.get_allow_registration()?))
    })
    .await??;
    let needs_setup = user_count == 0;

    let mut current_user = None;
    if let Some(raw_token) = extract_token_from_headers(&headers) {
        let token_hash = hash_session_token(&raw_token);
        let db = state.db.clone();
        current_user =
            tokio::task::spawn_blocking(move || db.get_user_by_session(&token_hash)).await??;
    }

    Ok(Json(json!({
        "authenticated": current_user.is_some(),
        "needs_setup": needs_setup,
        "allow_registration": allow_registration,
        "user": current_user,
    })))
}

async fn update_auth_settings(
    State(state): State<Arc<AppState>>,
    AuthUser(user): AuthUser,
    Json(req): Json<AuthSettingsRequest>,
) -> Result<impl IntoResponse, AppError> {
    if !user.is_admin {
        return Ok((
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "Admin privileges required" })),
        )
            .into_response());
    }
    let db = state.db.clone();
    let allowed = req.allow_registration;
    tokio::task::spawn_blocking(move || db.set_allow_registration(allowed)).await??;
    Ok(Json(json!({ "allow_registration": allowed })).into_response())
}

async fn auth_setup(
    State(state): State<Arc<AppState>>,
    peer: Option<ConnectInfo<SocketAddr>>,
    headers: HeaderMap,
    Json(req): Json<SetupRequest>,
) -> Result<Response, AppError> {
    let username = req.username.trim().to_string();
    if username.len() < 3 || username.chars().any(char::is_control) {
        return Ok((
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Username must be at least 3 valid characters" })),
        )
            .into_response());
    }
    if req.password.len() < 6 {
        return Ok((
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Password must be at least 6 characters" })),
        )
            .into_response());
    }

    let password = req.password;
    let display_name = req
        .display_name
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let _hash_permit = state
        .auth_hash_semaphore
        .acquire()
        .await
        .map_err(|e| AppError(e.into()))?;

    let db = state.db.clone();
    let mem_kib = state.argon2_memory_kib;
    let ttl_secs = state.session_ttl_secs;

    let _hash_permit = state
        .auth_hash_semaphore
        .acquire()
        .await
        .map_err(|e| AppError(e.into()))?;

    // Atomically enforce single initial admin inside BEGIN IMMEDIATE transaction
    let created = tokio::task::spawn_blocking(move || -> anyhow::Result<Option<_>> {
        let hash = hash_password_with_memory(&password, mem_kib)?;
        let Some(user) = db.create_initial_admin(&username, display_name.as_deref(), &hash)? else {
            return Ok(None);
        };
        let raw_token = generate_session_token();
        let token_hash = hash_session_token(&raw_token);
        let expires_at = (Timestamp::now() + SignedDuration::from_secs(ttl_secs)).to_string();
        db.create_session(&token_hash, &user.id, &expires_at)?;
        Ok(Some((user, raw_token)))
    })
    .await??;

    let Some((user, raw_token)) = created else {
        return Ok((
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "Initial setup already completed" })),
        )
            .into_response());
    };

    let cookie = build_session_cookie(
        &headers,
        peer.map(|ConnectInfo(a)| a),
        &state.trusted_proxies,
        &raw_token,
        ttl_secs,
    );
    Ok(build_response(
        Response::builder()
            .status(StatusCode::CREATED)
            .header(header::SET_COOKIE, cookie)
            .header(header::CONTENT_TYPE, "application/json"),
        Body::from(json!({ "user": user, "token": raw_token }).to_string()),
    ))
}

fn rate_limit_key(
    headers: &HeaderMap,
    peer: Option<SocketAddr>,
    trusted_proxies: &[IpAddr],
    username: &str,
) -> String {
    let client_ip = if is_trusted_proxy(peer, trusted_proxies) {
        headers
            .get("x-forwarded-for")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| {
                s.split(',')
                    .rev()
                    .map(str::trim)
                    .filter(|entry| !entry.is_empty())
                    .find(|entry| {
                        entry
                            .parse::<IpAddr>()
                            .map_or(true, |ip| !trusted_proxies.contains(&ip))
                    })
                    .or_else(|| {
                        s.split(',')
                            .rev()
                            .map(str::trim)
                            .find(|entry| !entry.is_empty())
                    })
            })
            .or_else(|| {
                headers
                    .get("x-real-ip")
                    .and_then(|v| v.to_str().ok())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            })
            .map(str::to_string)
            .unwrap_or_else(|| peer.map_or_else(|| "direct".to_string(), |a| a.ip().to_string()))
    } else {
        peer.map_or_else(|| "direct".to_string(), |a| a.ip().to_string())
    };
    format!("{}:{}", client_ip, username.to_lowercase())
}

async fn auth_login(
    State(state): State<Arc<AppState>>,
    peer: Option<ConnectInfo<SocketAddr>>,
    headers: HeaderMap,
    Json(req): Json<LoginRequest>,
) -> Result<Response, AppError> {
    let username = req.username.trim().to_string();
    let password = req.password;
    if username.is_empty() || password.is_empty() {
        return Ok((
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Username and password are required" })),
        )
            .into_response());
    }

    let peer_addr = peer.map(|ConnectInfo(a)| a);
    let key = rate_limit_key(&headers, peer_addr, &state.trusted_proxies, &username);
    let ip_key = rate_limit_key(&headers, peer_addr, &state.trusted_proxies, "__ip__");
    if let Some(wait_secs) = state.login_limiter.check_limited(&key).or_else(|| {
        state
            .login_limiter
            .check_limited_with_max(&ip_key, MAX_IP_LOGIN_FAILURES)
    }) {
        return Ok(build_response(
            Response::builder()
                .status(StatusCode::TOO_MANY_REQUESTS)
                .header(header::RETRY_AFTER, wait_secs.to_string())
                .header(header::CONTENT_TYPE, "application/json"),
            Body::from(
                json!({ "error": format!("Too many failed login attempts. Try again in {wait_secs}s.") })
                    .to_string(),
            ),
        ));
    }

    let _hash_permit = state
        .auth_hash_semaphore
        .acquire()
        .await
        .map_err(|e| AppError(e.into()))?;

    let db = state.db.clone();
    let ttl_secs = state.session_ttl_secs;
    let result = tokio::task::spawn_blocking(move || -> anyhow::Result<Option<_>> {
        let Some((user, stored_hash)) = db.get_user_with_hash_by_username(&username)? else {
            return Ok(None);
        };
        if !verify_password(&password, &stored_hash) {
            return Ok(None);
        }
        let raw_token = generate_session_token();
        let token_hash = hash_session_token(&raw_token);
        let expires_at = (Timestamp::now() + SignedDuration::from_secs(ttl_secs)).to_string();
        db.create_session(&token_hash, &user.id, &expires_at)?;
        Ok(Some((user, raw_token)))
    })
    .await??;

    let Some((user, raw_token)) = result else {
        state.login_limiter.record_failure(&key);
        state.login_limiter.record_failure(&ip_key);
        return Ok((
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "Invalid username or password" })),
        )
            .into_response());
    };

    state.login_limiter.clear(&key);
    let cookie = build_session_cookie(
        &headers,
        peer_addr,
        &state.trusted_proxies,
        &raw_token,
        ttl_secs,
    );
    Ok(build_response(
        Response::builder()
            .status(StatusCode::OK)
            .header(header::SET_COOKIE, cookie)
            .header(header::CONTENT_TYPE, "application/json"),
        Body::from(json!({ "user": user, "token": raw_token }).to_string()),
    ))
}

async fn auth_logout(
    State(state): State<Arc<AppState>>,
    peer: Option<ConnectInfo<SocketAddr>>,
    headers: HeaderMap,
) -> Result<Response, AppError> {
    if let Some(raw_token) = extract_token_from_headers(&headers) {
        let token_hash = hash_session_token(&raw_token);
        let db = state.db.clone();
        let _ = tokio::task::spawn_blocking(move || db.delete_session(&token_hash)).await;
    }

    let cookie = build_session_cookie(
        &headers,
        peer.map(|ConnectInfo(a)| a),
        &state.trusted_proxies,
        "",
        0,
    );
    Ok(build_response(
        Response::builder()
            .status(StatusCode::OK)
            .header(header::SET_COOKIE, cookie)
            .header(header::CONTENT_TYPE, "application/json"),
        Body::from(json!({ "logged_out": true }).to_string()),
    ))
}

async fn auth_me(AuthUser(user): AuthUser) -> impl IntoResponse {
    Json(user)
}

async fn auth_change_password(
    State(state): State<Arc<AppState>>,
    AuthUser(user): AuthUser,
    headers: HeaderMap,
    Json(req): Json<ChangePasswordRequest>,
) -> Result<impl IntoResponse, AppError> {
    if req.new_password.len() < 6 {
        return Ok((
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "New password must be at least 6 characters" })),
        )
            .into_response());
    }

    let _hash_permit = state
        .auth_hash_semaphore
        .acquire()
        .await
        .map_err(|e| AppError(e.into()))?;

    let db = state.db.clone();
    let uid = user.id.clone();
    let mem_kib = state.argon2_memory_kib;
    let keep_hash = extract_token_from_headers(&headers).map(|t| hash_session_token(&t));
    let ok = tokio::task::spawn_blocking(move || -> anyhow::Result<bool> {
        let Some((_, stored_hash)) = db.get_user_with_hash_by_id(&uid)? else {
            return Ok(false);
        };
        if !verify_password(&req.current_password, &stored_hash) {
            return Ok(false);
        }
        let new_hash = hash_password_with_memory(&req.new_password, mem_kib)?;
        let updated = db.update_user_password(&uid, &new_hash)?;
        if updated {
            if let Some(ref keep) = keep_hash {
                db.delete_sessions_for_user_except(&uid, keep)?;
            } else {
                db.delete_sessions_for_user(&uid)?;
            }
        }
        Ok(updated)
    })
    .await??;

    if !ok {
        return Ok((
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "Current password is incorrect" })),
        )
            .into_response());
    }
    Ok(Json(json!({ "updated": true })).into_response())
}

async fn list_users(
    State(state): State<Arc<AppState>>,
    AuthUser(user): AuthUser,
) -> Result<impl IntoResponse, AppError> {
    if !user.is_admin {
        return Ok((
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "Admin privileges required" })),
        )
            .into_response());
    }
    let db = state.db.clone();
    let users = tokio::task::spawn_blocking(move || db.list_users()).await??;
    Ok(Json(users).into_response())
}

async fn create_user(
    State(state): State<Arc<AppState>>,
    AuthUser(user): AuthUser,
    Json(req): Json<CreateUserRequest>,
) -> Result<impl IntoResponse, AppError> {
    if !user.is_admin {
        return Ok((
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "Admin privileges required" })),
        )
            .into_response());
    }
    let username = req.username.trim().to_string();
    if username.len() < 3 || username.chars().any(char::is_control) || req.password.len() < 6 {
        return Ok((
            StatusCode::BAD_REQUEST,
            Json(
                json!({ "error": "Username (>=3 valid chars) and password (>=6 chars) required" }),
            ),
        )
            .into_response());
    }
    let _hash_permit = state
        .auth_hash_semaphore
        .acquire()
        .await
        .map_err(|e| AppError(e.into()))?;

    let db = state.db.clone();
    let display_name = req
        .display_name
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let is_admin = req.is_admin.unwrap_or(false);
    let quota_bytes = req.quota_bytes.filter(|&q| q > 0);
    let mem_kib = state.argon2_memory_kib;
    let created = tokio::task::spawn_blocking(move || -> anyhow::Result<_> {
        let hash = hash_password_with_memory(&req.password, mem_kib)?;
        db.create_user_with_quota(
            &username,
            display_name.as_deref(),
            &hash,
            is_admin,
            quota_bytes,
        )
    })
    .await?;

    match created {
        Ok(u) => Ok((StatusCode::CREATED, Json(u)).into_response()),
        Err(e) => Ok((
            StatusCode::CONFLICT,
            Json(json!({ "error": e.to_string() })),
        )
            .into_response()),
    }
}

async fn update_user(
    State(state): State<Arc<AppState>>,
    AuthUser(user): AuthUser,
    Path(id): Path<String>,
    Json(req): Json<UpdateUserRequest>,
) -> Result<impl IntoResponse, AppError> {
    enum AdminOp<T> {
        Ok(T),
        NotFound,
        BadRequest(&'static str),
    }

    if !user.is_admin {
        return Ok((
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "Admin privileges required" })),
        )
            .into_response());
    }
    if let Some(ref pw) = req.password {
        if pw.len() < 6 {
            return Ok((
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "Password must be at least 6 characters" })),
            )
                .into_response());
        }
    }

    let _hash_permit = state
        .auth_hash_semaphore
        .acquire()
        .await
        .map_err(|e| AppError(e.into()))?;

    let db = state.db.clone();
    let mem_kib = state.argon2_memory_kib;
    let target_id = id.clone();
    let revoke_sessions = req.password.is_some() || req.is_admin.is_some();

    let res = tokio::task::spawn_blocking(
        move || -> anyhow::Result<AdminOp<crate::models::UserInfo>> {
            let Some((target, _)) = db.get_user_with_hash_by_id(&target_id)? else {
                return Ok(AdminOp::NotFound);
            };
            if req.is_admin == Some(false) && target.is_admin && db.admin_count()? <= 1 {
                return Ok(AdminOp::BadRequest("Cannot demote the last admin"));
            }
            let new_hash = match req.password {
                Some(ref pw) => Some(hash_password_with_memory(pw, mem_kib)?),
                None => None,
            };
            let dn_trimmed = req.display_name.map(|s| s.trim().to_string());
            let dn_opt = dn_trimmed
                .as_deref()
                .map(|s| if s.is_empty() { None } else { Some(s) });
            let quota_opt = req.quota_bytes.map(|q| if q > 0 { Some(q) } else { None });
            let Some(updated) = db.update_user_by_admin(
                &target_id,
                dn_opt,
                req.is_admin,
                new_hash.as_deref(),
                quota_opt,
            )?
            else {
                return Ok(AdminOp::NotFound);
            };
            if revoke_sessions {
                db.delete_sessions_for_user(&target_id)?;
            }
            Ok(AdminOp::Ok(updated))
        },
    )
    .await??;

    match res {
        AdminOp::BadRequest(msg) => {
            Ok((StatusCode::BAD_REQUEST, Json(json!({ "error": msg }))).into_response())
        }
        AdminOp::NotFound => Ok((
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "User not found" })),
        )
            .into_response()),
        AdminOp::Ok(u) => Ok(Json(u).into_response()),
    }
}

async fn delete_user(
    State(state): State<Arc<AppState>>,
    AuthUser(user): AuthUser,
    Path(id): Path<String>,
) -> Result<impl IntoResponse, AppError> {
    enum DeleteOp {
        Ok(Vec<String>),
        NotFound,
        BadRequest(&'static str),
    }

    if !user.is_admin {
        return Ok((
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "Admin privileges required" })),
        )
            .into_response());
    }
    if id == user.id {
        return Ok((
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Cannot delete your own account" })),
        )
            .into_response());
    }

    let db = state.db.clone();
    let target_id = id.clone();
    let res = tokio::task::spawn_blocking(move || -> anyhow::Result<DeleteOp> {
        let Some((target, _)) = db.get_user_with_hash_by_id(&target_id)? else {
            return Ok(DeleteOp::NotFound);
        };
        if target.is_admin && db.admin_count()? <= 1 {
            return Ok(DeleteOp::BadRequest("Cannot delete the last admin"));
        }
        match db.delete_user_and_data(&target_id)? {
            Some(list) => Ok(DeleteOp::Ok(list)),
            None => Ok(DeleteOp::NotFound),
        }
    })
    .await??;

    let sha256s = match res {
        DeleteOp::BadRequest(msg) => {
            return Ok((StatusCode::BAD_REQUEST, Json(json!({ "error": msg }))).into_response())
        }
        DeleteOp::NotFound => {
            return Ok((
                StatusCode::NOT_FOUND,
                Json(json!({ "error": "User not found" })),
            )
                .into_response())
        }
        DeleteOp::Ok(list) => list,
    };

    state.media.remove_user_media_dir(&id).await;
    for sha in sha256s {
        let db = state.db.clone();
        let remaining = tokio::task::spawn_blocking({
            let s = sha.clone();
            move || db.count_media_by_sha256(&s)
        })
        .await??;
        if remaining == 0 {
            state.media.remove_all_thumbs(&sha).await;
        }
    }

    Ok(Json(json!({ "deleted": true })).into_response())
}

async fn system_specs(
    State(state): State<Arc<AppState>>,
    AuthUser(user): AuthUser,
) -> Result<impl IntoResponse, AppError> {
    let db = state.db.clone();
    let is_admin = user.is_admin;
    let library_stats = tokio::task::spawn_blocking(move || db.get_stats_for_user(&user)).await??;
    let (device, paths) = if is_admin {
        (
            serde_json::to_value(&state.device_profile).unwrap_or(serde_json::Value::Null),
            json!({
                "config_file": state.config_path,
                "media_dir": state.media.media_dir,
                "thumb_dir": state.media.thumb_dir,
                "temp_dir": state.temp_dir,
            }),
        )
    } else {
        (serde_json::Value::Null, serde_json::Value::Null)
    };
    Ok(Json(json!({
        "device": device,
        "library": library_stats,
        "paths": paths,
    })))
}

async fn list_media(
    State(state): State<Arc<AppState>>,
    AuthUser(user): AuthUser,
    Query(query): Query<MediaQuery>,
) -> Result<impl IntoResponse, AppError> {
    let db = state.db.clone();
    let res = tokio::task::spawn_blocking(move || db.list_media_for_user(&query, &user)).await??;
    Ok(Json(res))
}

async fn sync_media(
    State(state): State<Arc<AppState>>,
    AuthUser(user): AuthUser,
    Query(query): Query<MediaSyncQuery>,
) -> Result<impl IntoResponse, AppError> {
    let db = state.db.clone();
    let res = tokio::task::spawn_blocking(move || db.sync_media_for_user(&query, &user)).await??;
    Ok(Json(res))
}

#[derive(serde::Deserialize)]
struct BucketsQuery {
    trashed: Option<bool>,
    favorite: Option<bool>,
    kind: Option<String>,
}

async fn media_buckets(
    State(state): State<Arc<AppState>>,
    AuthUser(user): AuthUser,
    Query(query): Query<BucketsQuery>,
) -> Result<impl IntoResponse, AppError> {
    let db = state.db.clone();
    let trashed = query.trashed.unwrap_or(false);
    let favorite = query.favorite;
    let kind = query.kind;
    let buckets = tokio::task::spawn_blocking(move || {
        db.list_timeline_buckets_for_user(trashed, favorite, kind.as_deref(), &user)
    })
    .await??;
    Ok(Json(json!({ "buckets": buckets })))
}

async fn check_hashes(
    State(state): State<Arc<AppState>>,
    AuthUser(user): AuthUser,
    Json(req): Json<CheckHashesRequest>,
) -> Result<impl IntoResponse, AppError> {
    if req.hashes.len() > 500 {
        return Ok((
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Maximum 500 hashes per request" })),
        )
            .into_response());
    }
    let db = state.db.clone();
    let existing =
        tokio::task::spawn_blocking(move || db.check_existing_hashes_for_user(&req.hashes, &user))
            .await??;
    Ok(Json(CheckHashesResponse { existing }).into_response())
}

async fn get_media(
    State(state): State<Arc<AppState>>,
    AuthUser(user): AuthUser,
    Path(id): Path<String>,
) -> Result<impl IntoResponse, AppError> {
    let db = state.db.clone();
    let item = tokio::task::spawn_blocking(move || db.get_media_for_user(&id, &user)).await??;
    match item {
        Some(m) => Ok(Json(m).into_response()),
        None => Ok((StatusCode::NOT_FOUND, Json(json!({ "error": "Not found" }))).into_response()),
    }
}

async fn update_media(
    State(state): State<Arc<AppState>>,
    AuthUser(user): AuthUser,
    Path(id): Path<String>,
    Json(req): Json<UpdateMediaRequest>,
) -> Result<impl IntoResponse, AppError> {
    let db = state.db.clone();
    let item =
        tokio::task::spawn_blocking(move || db.update_media_for_user(&id, &req, &user)).await??;
    match item {
        Some(m) => Ok(Json(m).into_response()),
        None => Ok((StatusCode::NOT_FOUND, Json(json!({ "error": "Not found" }))).into_response()),
    }
}

async fn batch_update_media(
    State(state): State<Arc<AppState>>,
    AuthUser(user): AuthUser,
    Json(req): Json<BatchMediaRequest>,
) -> Result<impl IntoResponse, AppError> {
    let db = state.db.clone();
    let updated = tokio::task::spawn_blocking(move || {
        db.batch_update_media_for_user(&req.media_ids, req.is_favorite, req.is_trashed, &user)
    })
    .await??;
    Ok(Json(json!({ "updated": updated })))
}

async fn delete_media(
    State(state): State<Arc<AppState>>,
    AuthUser(user): AuthUser,
    Path(id): Path<String>,
) -> Result<impl IntoResponse, AppError> {
    let db = state.db.clone();
    let existing = tokio::task::spawn_blocking({
        let id = id.clone();
        let u = user.clone();
        move || db.get_media_for_user(&id, &u)
    })
    .await??;

    let Some(item) = existing else {
        return Ok((StatusCode::NOT_FOUND, Json(json!({ "error": "Not found" }))).into_response());
    };

    let orig_path = state.media.original_path(&item.relative_path)?;
    let sha256 = item.sha256.clone();

    let db = state.db.clone();
    let deleted =
        tokio::task::spawn_blocking(move || db.delete_media_for_user(&id, &user)).await??;
    if deleted {
        if let Err(e) = tokio::fs::remove_file(&orig_path).await {
            if e.kind() != std::io::ErrorKind::NotFound {
                tracing::warn!("Failed to remove media file {:?}: {}", orig_path, e);
            }
        }
        let db = state.db.clone();
        let s = sha256.clone();
        let remaining = tokio::task::spawn_blocking(move || db.count_media_by_sha256(&s)).await??;
        if remaining == 0 {
            state.media.remove_all_thumbs(&sha256).await;
        }
    }

    Ok(Json(json!({ "deleted": deleted })).into_response())
}

async fn empty_trash(
    State(state): State<Arc<AppState>>,
    AuthUser(user): AuthUser,
) -> Result<impl IntoResponse, AppError> {
    let db = state.db.clone();
    let removed = tokio::task::spawn_blocking(move || db.empty_trash_for_user(&user)).await??;
    let count = removed.len();
    for (rel_path, sha256) in removed {
        if let Ok(orig) = state.media.original_path(&rel_path) {
            if let Err(e) = tokio::fs::remove_file(&orig).await {
                if e.kind() != std::io::ErrorKind::NotFound {
                    tracing::warn!("Failed to remove trashed file {:?}: {}", orig, e);
                }
            }
        }
        let db = state.db.clone();
        let s = sha256.clone();
        let remaining = tokio::task::spawn_blocking(move || db.count_media_by_sha256(&s)).await??;
        if remaining == 0 {
            state.media.remove_all_thumbs(&sha256).await;
        }
    }
    Ok(Json(json!({ "deleted_count": count })))
}

async fn stream_multipart_field_to_temp(
    mut field: axum::extract::multipart::Field<'_>,
    temp_path: &StdPath,
    remaining_quota: Option<i64>,
) -> std::result::Result<(), String> {
    let mut file = tokio::fs::File::create(temp_path)
        .await
        .map_err(|e| e.to_string())?;
    let mut written_bytes: i64 = 0;

    loop {
        match field.chunk().await {
            Ok(Some(chunk)) => {
                let chunk_len = i64::try_from(chunk.len()).unwrap_or(i64::MAX);
                written_bytes = written_bytes.saturating_add(chunk_len);
                if let Some(rem) = remaining_quota {
                    if written_bytes > rem {
                        return Err("Storage quota exceeded".to_string());
                    }
                }
                if let Err(e) = file.write_all(&chunk).await {
                    return Err(e.to_string());
                }
            }
            Ok(None) => break,
            Err(e) => return Err(format!("Upload stream interrupted: {e}")),
        }
    }
    file.flush().await.map_err(|e| e.to_string())?;
    Ok(())
}

async fn upload_media(
    State(state): State<Arc<AppState>>,
    AuthUser(user): AuthUser,
    mut multipart: Multipart,
) -> Result<impl IntoResponse, AppError> {
    tokio::fs::create_dir_all(&state.temp_dir).await?;
    let mut uploaded = Vec::new();
    let mut errors = Vec::new();

    let mut remaining_quota: Option<i64> = if let Some(quota) = user.quota_bytes {
        let db = state.db.clone();
        let uid = user.id.clone();
        let used_bytes =
            tokio::task::spawn_blocking(move || db.get_user_used_bytes(&uid)).await??;
        Some(quota.saturating_sub(used_bytes).max(0))
    } else {
        None
    };

    while let Some(field) = multipart
        .next_field()
        .await
        .map_err(|e| AppError(anyhow::anyhow!("Multipart error: {e}")))?
    {
        let filename = field.file_name().map_or_else(
            || format!("upload_{}.bin", Uuid::new_v4()),
            std::string::ToString::to_string,
        );

        let ext = StdPath::new(&filename)
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_lowercase();
        if classify_extension(&ext).is_none() {
            errors.push(format!(
                "{filename}: Unsupported media file extension: .{ext}"
            ));
            continue;
        }

        let temp_path = state.temp_dir.join(format!("{}.part", Uuid::new_v4()));
        if let Err(err_msg) =
            stream_multipart_field_to_temp(field, &temp_path, remaining_quota).await
        {
            let _ = tokio::fs::remove_file(&temp_path).await;
            errors.push(format!("{filename}: {err_msg}"));
            continue;
        }

        match state
            .media
            .ingest_uploaded_file_with_quota(&temp_path, &filename, &user.id, user.quota_bytes)
            .await
        {
            Ok(item) => {
                if let Some(rem) = remaining_quota.as_mut() {
                    *rem = rem.saturating_sub(item.size_bytes).max(0);
                }
                uploaded.push(item);
            }
            Err(e) => {
                let _ = tokio::fs::remove_file(&temp_path).await;
                errors.push(format!("{filename}: {e}"));
            }
        }
    }

    let status = if uploaded.is_empty() && !errors.is_empty() {
        if errors.iter().all(|e| e.contains("Storage quota exceeded")) {
            StatusCode::PAYLOAD_TOO_LARGE
        } else {
            StatusCode::BAD_REQUEST
        }
    } else {
        StatusCode::CREATED
    };

    Ok((
        status,
        Json(json!({
            "uploaded": uploaded,
            "errors": errors,
        })),
    ))
}

async fn scan_media(
    State(state): State<Arc<AppState>>,
    AuthUser(user): AuthUser,
) -> Result<impl IntoResponse, AppError> {
    if !user.is_admin {
        return Ok((
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "Admin privileges required" })),
        )
            .into_response());
    }
    let media = state.media.clone();
    tokio::spawn(async move {
        let _ = media.scan_directory().await;
    });
    Ok(Json(json!({ "scanning": true })).into_response())
}

async fn serve_thumbnail(
    State(state): State<Arc<AppState>>,
    AuthUser(user): AuthUser,
    Path(id): Path<String>,
    Query(query): Query<ThumbSizeQuery>,
    headers: HeaderMap,
) -> Result<Response, AppError> {
    let db = state.db.clone();
    let item = tokio::task::spawn_blocking(move || db.get_media_for_user(&id, &user)).await??;
    let Some(item) = item else {
        return Ok(StatusCode::NOT_FOUND.into_response());
    };
    serve_thumbnail_for_item(state, item, query, headers).await
}

async fn serve_thumbnail_for_item(
    state: Arc<AppState>,
    item: MediaItem,
    query: ThumbSizeQuery,
    headers: HeaderMap,
) -> Result<Response, AppError> {
    if !item.has_thumb {
        return Ok(StatusCode::NOT_FOUND.into_response());
    }

    let size = ThumbSize::parse(query.size.as_deref());
    let etag = format!("\"{}-{}\"", item.sha256, size.as_str());
    if let Some(inm) = headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
    {
        let matches = inm
            .split(',')
            .any(|tag| tag.trim() == etag || tag.trim() == "*");
        if matches {
            return Ok(build_response(
                Response::builder()
                    .status(StatusCode::NOT_MODIFIED)
                    .header(header::ETAG, &etag)
                    .header(
                        header::CACHE_CONTROL,
                        "private, max-age=31536000, immutable",
                    ),
                Body::empty(),
            ));
        }
    }

    let Some(thumb_path) = state.media.ensure_thumbnail_size(&item, size).await? else {
        return Ok(StatusCode::NOT_FOUND.into_response());
    };
    let Ok(file) = tokio::fs::File::open(&thumb_path).await else {
        return Ok(StatusCode::NOT_FOUND.into_response());
    };

    let stream = ReaderStream::with_capacity(file, 32 * 1024);
    let body = Body::from_stream(stream);

    Ok(build_response(
        Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "image/jpeg")
            .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
            .header(header::ETAG, etag)
            .header(
                header::CACHE_CONTROL,
                "private, max-age=31536000, immutable",
            ),
        body,
    ))
}

async fn stream_media_file(
    State(state): State<Arc<AppState>>,
    AuthUser(user): AuthUser,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Response, AppError> {
    let db = state.db.clone();
    let item = tokio::task::spawn_blocking(move || db.get_media_for_user(&id, &user)).await??;
    let Some(item) = item else {
        return Ok(StatusCode::NOT_FOUND.into_response());
    };
    stream_media_for_item(state, item, headers).await
}

async fn stream_media_for_item(
    state: Arc<AppState>,
    item: MediaItem,
    headers: HeaderMap,
) -> Result<Response, AppError> {
    let Ok(file_path) = state.media.original_path(&item.relative_path) else {
        return Ok(StatusCode::NOT_FOUND.into_response());
    };
    let Ok(mut file) = tokio::fs::File::open(&file_path).await else {
        return Ok(StatusCode::NOT_FOUND.into_response());
    };

    let file_size = file.metadata().await?.len();
    let chunk_bytes = state.device_profile.tuning.stream_chunk_bytes;

    if let Some(range_hdr) = headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
        if let Some((start, end)) = parse_byte_range(range_hdr, file_size) {
            let length = end - start + 1;
            file.seek(SeekFrom::Start(start)).await?;
            let limited = file.take(length);
            let stream = ReaderStream::with_capacity(limited, chunk_bytes);
            let body = Body::from_stream(stream);

            return Ok(build_response(
                Response::builder()
                    .status(StatusCode::PARTIAL_CONTENT)
                    .header(header::CONTENT_TYPE, item.mime_type)
                    .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
                    .header(header::ACCEPT_RANGES, "bytes")
                    .header(header::CONTENT_LENGTH, length.to_string())
                    .header(
                        header::CONTENT_RANGE,
                        format!("bytes {start}-{end}/{file_size}"),
                    )
                    .header(header::CACHE_CONTROL, "private, max-age=86400"),
                body,
            ));
        }
        return Ok(build_response(
            Response::builder()
                .status(StatusCode::RANGE_NOT_SATISFIABLE)
                .header(header::CONTENT_RANGE, format!("bytes */{file_size}")),
            Body::empty(),
        ));
    }

    let stream = ReaderStream::with_capacity(file, chunk_bytes);
    let body = Body::from_stream(stream);

    Ok(build_response(
        Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, item.mime_type)
            .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
            .header(header::ACCEPT_RANGES, "bytes")
            .header(header::CONTENT_LENGTH, file_size.to_string())
            .header(header::CACHE_CONTROL, "private, max-age=86400"),
        body,
    ))
}

fn parse_byte_range(header_val: &str, total_size: u64) -> Option<(u64, u64)> {
    if total_size == 0 {
        return None;
    }
    let spec = header_val.strip_prefix("bytes=")?;
    let first = spec.split(',').next()?.trim();
    let (start_str, end_str) = first.split_once('-')?;

    if start_str.is_empty() {
        let suffix_len: u64 = end_str.parse().ok()?;
        if suffix_len == 0 {
            return None;
        }
        let start = total_size.saturating_sub(suffix_len);
        return Some((start, total_size - 1));
    }

    let start: u64 = start_str.parse().ok()?;
    if start >= total_size {
        return None;
    }
    let end = if end_str.is_empty() {
        total_size - 1
    } else {
        end_str.parse::<u64>().ok()?.min(total_size - 1)
    };

    if start > end {
        return None;
    }
    Some((start, end))
}

async fn list_albums(
    State(state): State<Arc<AppState>>,
    AuthUser(user): AuthUser,
) -> Result<impl IntoResponse, AppError> {
    let db = state.db.clone();
    let albums = tokio::task::spawn_blocking(move || db.list_albums_for_user(&user)).await??;
    Ok(Json(albums))
}

async fn create_album(
    State(state): State<Arc<AppState>>,
    AuthUser(user): AuthUser,
    Json(req): Json<CreateAlbumRequest>,
) -> Result<impl IntoResponse, AppError> {
    let name = req.name.trim().to_string();
    if name.is_empty() {
        return Ok((
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Album name cannot be empty" })),
        )
            .into_response());
    }
    let db = state.db.clone();
    let album = tokio::task::spawn_blocking(move || {
        db.create_album_for_user(&name, req.description.as_deref(), &user.id)
    })
    .await??;
    Ok((StatusCode::CREATED, Json(album)).into_response())
}

async fn update_album(
    State(state): State<Arc<AppState>>,
    AuthUser(user): AuthUser,
    Path(id): Path<String>,
    Json(req): Json<UpdateAlbumRequest>,
) -> Result<impl IntoResponse, AppError> {
    if let Some(ref name) = req.name {
        if name.trim().is_empty() {
            return Ok((
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "Album name cannot be empty" })),
            )
                .into_response());
        }
    }
    let db = state.db.clone();
    let updated =
        tokio::task::spawn_blocking(move || db.update_album_for_user(&id, &req, &user)).await?;
    match updated {
        Ok(Some(album)) => Ok(Json(album).into_response()),
        Ok(None) => Ok((
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "Album not found" })),
        )
            .into_response()),
        Err(e) => {
            let msg = e.to_string();
            if msg.contains("Invalid cover_media_id") {
                Ok((
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "error": "Invalid cover_media_id" })),
                )
                    .into_response())
            } else {
                Err(AppError(e))
            }
        }
    }
}

async fn delete_album(
    State(state): State<Arc<AppState>>,
    AuthUser(user): AuthUser,
    Path(id): Path<String>,
) -> Result<impl IntoResponse, AppError> {
    let db = state.db.clone();
    let deleted =
        tokio::task::spawn_blocking(move || db.delete_album_for_user(&id, &user)).await??;
    Ok(Json(json!({ "deleted": deleted })))
}

async fn add_album_items(
    State(state): State<Arc<AppState>>,
    AuthUser(user): AuthUser,
    Path(id): Path<String>,
    Json(req): Json<AlbumItemsRequest>,
) -> Result<impl IntoResponse, AppError> {
    let db = state.db.clone();
    let res = tokio::task::spawn_blocking(move || {
        db.add_items_to_album_for_user(&id, &req.media_ids, &user)
    })
    .await??;
    match res {
        Some(added) => Ok(Json(json!({ "added": added })).into_response()),
        None => Ok((
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "Album not found" })),
        )
            .into_response()),
    }
}

async fn remove_album_item(
    State(state): State<Arc<AppState>>,
    AuthUser(user): AuthUser,
    Path((id, media_id)): Path<(String, String)>,
) -> Result<impl IntoResponse, AppError> {
    let db = state.db.clone();
    let removed = tokio::task::spawn_blocking(move || {
        db.remove_item_from_album_for_user(&id, &media_id, &user)
    })
    .await??;
    Ok(Json(json!({ "removed": removed })))
}

async fn list_invites(
    State(state): State<Arc<AppState>>,
    AuthUser(user): AuthUser,
) -> Result<impl IntoResponse, AppError> {
    if !user.is_admin {
        return Ok((
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "Admin privileges required" })),
        )
            .into_response());
    }
    let db = state.db.clone();
    let invites = tokio::task::spawn_blocking(move || db.list_invites()).await??;
    Ok(Json(invites).into_response())
}

async fn create_invite(
    State(state): State<Arc<AppState>>,
    AuthUser(user): AuthUser,
    Json(req): Json<CreateInviteRequest>,
) -> Result<impl IntoResponse, AppError> {
    if !user.is_admin {
        return Ok((
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "Admin privileges required" })),
        )
            .into_response());
    }
    let hours = req.expires_hours.unwrap_or(72).clamp(1, 24 * 30);
    let expires_at = (Timestamp::now() + SignedDuration::from_secs(hours * 3600)).to_string();
    let raw_token = generate_session_token();
    let token_hash = hash_session_token(&raw_token);
    let is_admin = req.is_admin.unwrap_or(false);
    let quota_bytes = req.quota_bytes.filter(|&q| q > 0);
    let _hash_permit = state
        .auth_hash_semaphore
        .acquire()
        .await
        .map_err(|e| AppError(e.into()))?;

    let db = state.db.clone();
    let uid = user.id.clone();

    let invite = tokio::task::spawn_blocking(move || {
        db.create_invite(&token_hash, &uid, is_admin, quota_bytes, &expires_at)
    })
    .await??;

    Ok((
        StatusCode::CREATED,
        Json(json!({
            "invite": invite,
            "token": raw_token,
        })),
    )
        .into_response())
}

async fn delete_invite(
    State(state): State<Arc<AppState>>,
    AuthUser(user): AuthUser,
    Path(id): Path<String>,
) -> Result<impl IntoResponse, AppError> {
    if !user.is_admin {
        return Ok((
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "Admin privileges required" })),
        )
            .into_response());
    }
    let db = state.db.clone();
    let deleted = tokio::task::spawn_blocking(move || db.delete_invite(&id)).await??;
    Ok(Json(json!({ "deleted": deleted })).into_response())
}

async fn auth_register(
    State(state): State<Arc<AppState>>,
    peer: Option<ConnectInfo<SocketAddr>>,
    headers: HeaderMap,
    Json(req): Json<RegisterRequest>,
) -> Result<Response, AppError> {
    enum RegOutcome {
        Ok((crate::models::UserInfo, String)),
        InvalidInvite,
        RegistrationDisabled,
    }

    let username = req.username.trim().to_string();
    if username.len() < 3 || username.chars().any(char::is_control) {
        return Ok((
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Username must be at least 3 valid characters" })),
        )
            .into_response());
    }
    if req.password.len() < 6 {
        return Ok((
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Password must be at least 6 characters" })),
        )
            .into_response());
    }
    let invite_token = req
        .token
        .as_deref()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let peer_addr = peer.map(|ConnectInfo(a)| a);
    let limit_key = rate_limit_key(&headers, peer_addr, &state.trusted_proxies, "register");
    if let Some(wait_secs) = state.login_limiter.check_limited(&limit_key) {
        return Ok(build_response(
            Response::builder()
                .status(StatusCode::TOO_MANY_REQUESTS)
                .header(header::RETRY_AFTER, wait_secs.to_string())
                .header(header::CONTENT_TYPE, "application/json"),
            Body::from(
                json!({ "error": format!("Too many failed registration attempts. Try again in {wait_secs}s.") })
                    .to_string(),
            ),
        ));
    }

    let display_name = req
        .display_name
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let password = req.password;
    let mem_kib = state.argon2_memory_kib;
    let ttl_secs = state.session_ttl_secs;
    let db = state.db.clone();

    let _hash_permit = state
        .auth_hash_semaphore
        .acquire()
        .await
        .map_err(|e| AppError(e.into()))?;

    let created = tokio::task::spawn_blocking(move || -> anyhow::Result<RegOutcome> {
        let user = if let Some(ref tok) = invite_token {
            let invite_hash = hash_session_token(tok);
            let hash = hash_password_with_memory(&password, mem_kib)?;
            let Some(u) = db.redeem_invite_and_create_user(
                &invite_hash,
                &username,
                display_name.as_deref(),
                &hash,
            )?
            else {
                return Ok(RegOutcome::InvalidInvite);
            };
            u
        } else {
            if !db.get_allow_registration()? {
                return Ok(RegOutcome::RegistrationDisabled);
            }
            let hash = hash_password_with_memory(&password, mem_kib)?;
            db.create_user(&username, display_name.as_deref(), &hash, false)?
        };

        let raw_token = generate_session_token();
        let token_hash = hash_session_token(&raw_token);
        let expires_at = (Timestamp::now() + SignedDuration::from_secs(ttl_secs)).to_string();
        db.create_session(&token_hash, &user.id, &expires_at)?;
        Ok(RegOutcome::Ok((user, raw_token)))
    })
    .await;

    let (user, raw_token) = match created {
        Ok(Ok(RegOutcome::Ok(pair))) => {
            state.login_limiter.clear(&limit_key);
            pair
        }
        Ok(Ok(RegOutcome::InvalidInvite)) => {
            state.login_limiter.record_failure(&limit_key);
            return Ok((
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "Invalid, expired, or already used invite token" })),
            )
                .into_response());
        }
        Ok(Ok(RegOutcome::RegistrationDisabled)) => {
            state.login_limiter.record_failure(&limit_key);
            return Ok((
                StatusCode::FORBIDDEN,
                Json(json!({ "error": "Public registration is disabled; an invite code is required" })),
            )
                .into_response());
        }
        Ok(Err(e)) => {
            return Ok((
                StatusCode::CONFLICT,
                Json(json!({ "error": e.to_string() })),
            )
                .into_response());
        }
        Err(e) => return Err(AppError(e.into())),
    };

    let cookie = build_session_cookie(
        &headers,
        peer_addr,
        &state.trusted_proxies,
        &raw_token,
        ttl_secs,
    );
    Ok(build_response(
        Response::builder()
            .status(StatusCode::CREATED)
            .header(header::SET_COOKIE, cookie)
            .header(header::CONTENT_TYPE, "application/json"),
        Body::from(json!({ "user": user, "token": raw_token }).to_string()),
    ))
}

async fn list_album_shares(
    State(state): State<Arc<AppState>>,
    AuthUser(user): AuthUser,
    Path(id): Path<String>,
) -> Result<impl IntoResponse, AppError> {
    let db = state.db.clone();
    let res = tokio::task::spawn_blocking(move || db.list_album_shares(&id, &user)).await??;
    match res {
        Some(shares) => Ok(Json(shares).into_response()),
        None => Ok((
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "Album not found" })),
        )
            .into_response()),
    }
}

async fn add_album_share(
    State(state): State<Arc<AppState>>,
    AuthUser(user): AuthUser,
    Path(id): Path<String>,
    Json(req): Json<ShareAlbumRequest>,
) -> Result<impl IntoResponse, AppError> {
    let target = req.username.trim().to_string();
    if target.is_empty() {
        return Ok((
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Username is required" })),
        )
            .into_response());
    }
    let role = req
        .role
        .as_deref()
        .filter(|r| *r == "viewer")
        .unwrap_or("viewer")
        .to_string();
    let db = state.db.clone();
    let res = tokio::task::spawn_blocking(move || {
        db.add_album_share_by_username(&id, &target, &role, &user)
    })
    .await?;

    match res {
        Ok(Some(share)) => Ok((StatusCode::CREATED, Json(share)).into_response()),
        Ok(None) => Ok((
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "Album not found" })),
        )
            .into_response()),
        Err(e) => Ok((
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": e.to_string() })),
        )
            .into_response()),
    }
}

async fn remove_album_share(
    State(state): State<Arc<AppState>>,
    AuthUser(user): AuthUser,
    Path((id, target_user_id)): Path<(String, String)>,
) -> Result<impl IntoResponse, AppError> {
    let db = state.db.clone();
    let removed =
        tokio::task::spawn_blocking(move || db.remove_album_share(&id, &target_user_id, &user))
            .await??;
    Ok(Json(json!({ "removed": removed })))
}

async fn list_share_links(
    State(state): State<Arc<AppState>>,
    AuthUser(user): AuthUser,
    Path(id): Path<String>,
) -> Result<impl IntoResponse, AppError> {
    let db = state.db.clone();
    let res = tokio::task::spawn_blocking(move || db.list_share_links(&id, &user)).await??;
    match res {
        Some(links) => Ok(Json(links).into_response()),
        None => Ok((
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "Album not found" })),
        )
            .into_response()),
    }
}

async fn create_share_link(
    State(state): State<Arc<AppState>>,
    AuthUser(user): AuthUser,
    Path(id): Path<String>,
    Json(req): Json<CreateShareLinkRequest>,
) -> Result<impl IntoResponse, AppError> {
    let expires_at = req.expires_hours.filter(|&h| h > 0).map(|h| {
        let clamped = h.clamp(1, 24 * 365);
        (Timestamp::now() + SignedDuration::from_secs(clamped * 3600)).to_string()
    });
    let token = generate_session_token();
    let db = state.db.clone();
    let res = tokio::task::spawn_blocking(move || {
        db.create_share_link(&id, &token, expires_at.as_deref(), &user)
    })
    .await??;
    match res {
        Some(link) => Ok((StatusCode::CREATED, Json(link)).into_response()),
        None => Ok((
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "Album not found" })),
        )
            .into_response()),
    }
}

async fn delete_share_link(
    State(state): State<Arc<AppState>>,
    AuthUser(user): AuthUser,
    Path((id, link_id)): Path<(String, String)>,
) -> Result<impl IntoResponse, AppError> {
    let db = state.db.clone();
    let deleted =
        tokio::task::spawn_blocking(move || db.delete_share_link(&id, &link_id, &user)).await??;
    Ok(Json(json!({ "deleted": deleted })))
}

async fn get_public_share(
    State(state): State<Arc<AppState>>,
    Path(token): Path<String>,
) -> Result<impl IntoResponse, AppError> {
    let db = state.db.clone();
    let res = tokio::task::spawn_blocking(move || db.get_public_share_album(&token)).await??;
    match res {
        Some((album, items)) => Ok(Json(json!({ "album": album, "items": items })).into_response()),
        None => Ok((
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "Share link not found or expired" })),
        )
            .into_response()),
    }
}

async fn serve_public_share_thumb(
    State(state): State<Arc<AppState>>,
    Path((token, media_id)): Path<(String, String)>,
    Query(query): Query<ThumbSizeQuery>,
    headers: HeaderMap,
) -> Result<Response, AppError> {
    let db = state.db.clone();
    let item =
        tokio::task::spawn_blocking(move || db.get_public_share_media_item(&token, &media_id))
            .await??;
    let Some(item) = item else {
        return Ok(StatusCode::NOT_FOUND.into_response());
    };
    serve_thumbnail_for_item(state, item, query, headers).await
}

async fn stream_public_share_file(
    State(state): State<Arc<AppState>>,
    Path((token, media_id)): Path<(String, String)>,
    headers: HeaderMap,
) -> Result<Response, AppError> {
    let db = state.db.clone();
    let item =
        tokio::task::spawn_blocking(move || db.get_public_share_media_item(&token, &media_id))
            .await??;
    let Some(item) = item else {
        return Ok(StatusCode::NOT_FOUND.into_response());
    };
    stream_media_for_item(state, item, headers).await
}

struct AppError(anyhow::Error);

impl<E: Into<anyhow::Error>> From<E> for AppError {
    fn from(err: E) -> Self {
        Self(err.into())
    }
}

impl IntoResponse for AppError {
    fn into_response(self) -> Response {
        tracing::error!("Internal server error: {:?}", self.0);
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "Internal server error" })),
        )
            .into_response()
    }
}
