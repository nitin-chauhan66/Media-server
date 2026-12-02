use crate::auth::{
    self, extract_token_from_headers, generate_session_token, hash_password_with_memory,
    hash_session_token, verify_password, AuthUser, SESSION_COOKIE_NAME,
};
use crate::db::Database;
use crate::hardware::DeviceProfile;
use crate::media::MediaEngine;
use crate::models::{
    AlbumItemsRequest, ChangePasswordRequest, CreateAlbumRequest, CreateUserRequest, LoginRequest,
    MediaQuery, SetupRequest, UpdateMediaRequest,
};
use axum::{
    body::Body,
    extract::{DefaultBodyLimit, Multipart, Path, Query, State},
    http::{header, HeaderMap, StatusCode},
    response::{Html, IntoResponse, Response},
    routing::{delete, get, post},
    Json, Router,
};
use chrono::{Duration, Utc};
use serde_json::json;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt, SeekFrom};
use tokio_util::io::ReaderStream;
use tower_http::cors::CorsLayer;
use uuid::Uuid;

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
}

pub fn build_router(state: Arc<AppState>) -> Router {
    let max_upload = state.max_upload_bytes;
    Router::new()
        .route("/", get(serve_ui))
        .route("/api/health", get(health_check))
        // Authentication routes
        .route("/api/auth/status", get(auth_status))
        .route("/api/auth/setup", post(auth_setup))
        .route("/api/auth/login", post(auth_login))
        .route("/api/auth/logout", post(auth_logout))
        .route("/api/auth/me", get(auth_me))
        .route("/api/auth/password", post(auth_change_password))
        .route("/api/auth/users", get(list_users).post(create_user))
        // Protected media & system routes
        .route("/api/system/specs", get(system_specs))
        .route("/api/media", get(list_media))
        .route(
            "/api/media/upload",
            post(upload_media).layer(DefaultBodyLimit::max(max_upload)),
        )
        .route("/api/media/scan", post(scan_media))
        .route(
            "/api/media/:id",
            get(get_media).patch(update_media).delete(delete_media),
        )
        .route("/api/media/:id/file", get(stream_media_file))
        .route("/api/media/:id/thumb", get(serve_thumbnail))
        .route("/api/albums", get(list_albums).post(create_album))
        .route("/api/albums/:id", delete(delete_album))
        .route("/api/albums/:id/items", post(add_album_items))
        .route("/api/albums/:id/items/:media_id", delete(remove_album_item))
        .layer(CorsLayer::permissive())
        .with_state(state)
}

async fn serve_ui() -> Html<&'static str> {
    Html(include_str!("ui/index.html"))
}

async fn health_check() -> impl IntoResponse {
    Json(json!({ "status": "ok", "service": "lumina-media" }))
}

fn build_session_cookie(raw_token: &str, max_age_secs: i64) -> String {
    format!(
        "{}={}; HttpOnly; Path=/; SameSite=Lax; Max-Age={}",
        SESSION_COOKIE_NAME, raw_token, max_age_secs
    )
}

async fn auth_status(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<impl IntoResponse, AppError> {
    let db = state.db.clone();
    let user_count = tokio::task::spawn_blocking(move || db.user_count()).await??;
    let needs_setup = user_count == 0;

    let mut current_user = None;
    if let Some(raw_token) = extract_token_from_headers(&headers) {
        let token_hash = hash_session_token(&raw_token);
        let db = state.db.clone();
        current_user = tokio::task::spawn_blocking(move || db.get_user_by_session(&token_hash)).await??;
    }

    Ok(Json(json!({
        "authenticated": current_user.is_some(),
        "needs_setup": needs_setup,
        "user": current_user,
    })))
}

async fn auth_setup(
    State(state): State<Arc<AppState>>,
    Json(req): Json<SetupRequest>,
) -> Result<Response, AppError> {
    let username = req.username.trim().to_string();
    if username.len() < 3 {
        return Ok((
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Username must be at least 3 characters" })),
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

    let db = state.db.clone();
    let count = tokio::task::spawn_blocking(move || db.user_count()).await??;
    if count > 0 {
        return Ok((
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "Initial setup already completed" })),
        )
            .into_response());
    }

    let password = req.password;
    let display_name = req
        .display_name
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let db = state.db.clone();
    let mem_kib = state.argon2_memory_kib;
    let ttl_secs = state.session_ttl_secs;
    let (user, raw_token) = tokio::task::spawn_blocking(move || -> anyhow::Result<_> {
        let hash = hash_password_with_memory(&password, mem_kib)?;
        let user = db.create_user(&username, display_name.as_deref(), &hash, true)?;
        let raw_token = generate_session_token();
        let token_hash = hash_session_token(&raw_token);
        let expires_at = (Utc::now() + Duration::seconds(ttl_secs)).to_rfc3339();
        db.create_session(&token_hash, &user.id, &expires_at)?;
        Ok((user, raw_token))
    })
    .await??;

    let cookie = build_session_cookie(&raw_token, ttl_secs);
    Ok(Response::builder()
        .status(StatusCode::CREATED)
        .header(header::SET_COOKIE, cookie)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({ "user": user, "token": raw_token }).to_string(),
        ))
        .unwrap())
}

async fn auth_login(
    State(state): State<Arc<AppState>>,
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
        let expires_at = (Utc::now() + Duration::seconds(ttl_secs)).to_rfc3339();
        db.create_session(&token_hash, &user.id, &expires_at)?;
        Ok(Some((user, raw_token)))
    })
    .await??;

    let Some((user, raw_token)) = result else {
        return Ok((
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "Invalid username or password" })),
        )
            .into_response());
    };

    let cookie = build_session_cookie(&raw_token, ttl_secs);
    Ok(Response::builder()
        .status(StatusCode::OK)
        .header(header::SET_COOKIE, cookie)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({ "user": user, "token": raw_token }).to_string(),
        ))
        .unwrap())
}

async fn auth_logout(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Response, AppError> {
    if let Some(raw_token) = extract_token_from_headers(&headers) {
        let token_hash = hash_session_token(&raw_token);
        let db = state.db.clone();
        let _ = tokio::task::spawn_blocking(move || db.delete_session(&token_hash)).await;
    }

    let expired_cookie = format!(
        "{}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0",
        auth::SESSION_COOKIE_NAME
    );
    Ok(Response::builder()
        .status(StatusCode::OK)
        .header(header::SET_COOKIE, expired_cookie)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(json!({ "logged_out": true }).to_string()))
        .unwrap())
}

async fn auth_me(AuthUser(user): AuthUser) -> impl IntoResponse {
    Json(user)
}

async fn auth_change_password(
    State(state): State<Arc<AppState>>,
    AuthUser(user): AuthUser,
    Json(req): Json<ChangePasswordRequest>,
) -> Result<impl IntoResponse, AppError> {
    if req.new_password.len() < 6 {
        return Ok((
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "New password must be at least 6 characters" })),
        )
            .into_response());
    }

    let db = state.db.clone();
    let uid = user.id.clone();
    let mem_kib = state.argon2_memory_kib;
    let ok = tokio::task::spawn_blocking(move || -> anyhow::Result<bool> {
        let Some((_, stored_hash)) = db.get_user_with_hash_by_id(&uid)? else {
            return Ok(false);
        };
        if !verify_password(&req.current_password, &stored_hash) {
            return Ok(false);
        }
        let new_hash = hash_password_with_memory(&req.new_password, mem_kib)?;
        db.update_user_password(&uid, &new_hash)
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
    if username.len() < 3 || req.password.len() < 6 {
        return Ok((
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Username (>=3 chars) and password (>=6 chars) required" })),
        )
            .into_response());
    }
    let db = state.db.clone();
    let display_name = req
        .display_name
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let is_admin = req.is_admin.unwrap_or(false);
    let mem_kib = state.argon2_memory_kib;
    let created = tokio::task::spawn_blocking(move || -> anyhow::Result<_> {
        let hash = hash_password_with_memory(&req.password, mem_kib)?;
        db.create_user(&username, display_name.as_deref(), &hash, is_admin)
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

async fn system_specs(
    State(state): State<Arc<AppState>>,
    _auth: AuthUser,
) -> Result<impl IntoResponse, AppError> {
    let db = state.db.clone();
    let stats = tokio::task::spawn_blocking(move || db.get_stats()).await??;
    Ok(Json(json!({
        "device": state.device_profile,
        "library": stats,
        "paths": {
            "config_file": state.config_path,
            "media_dir": state.media.media_dir,
            "thumb_dir": state.media.thumb_dir,
            "temp_dir": state.temp_dir,
        }
    })))
}

async fn list_media(
    State(state): State<Arc<AppState>>,
    _auth: AuthUser,
    Query(query): Query<MediaQuery>,
) -> Result<impl IntoResponse, AppError> {
    let db = state.db.clone();
    let res = tokio::task::spawn_blocking(move || db.list_media(&query)).await??;
    Ok(Json(res))
}

async fn get_media(
    State(state): State<Arc<AppState>>,
    _auth: AuthUser,
    Path(id): Path<String>,
) -> Result<impl IntoResponse, AppError> {
    let db = state.db.clone();
    let item = tokio::task::spawn_blocking(move || db.get_media(&id)).await??;
    match item {
        Some(m) => Ok(Json(m).into_response()),
        None => Ok((StatusCode::NOT_FOUND, Json(json!({ "error": "Not found" }))).into_response()),
    }
}

async fn update_media(
    State(state): State<Arc<AppState>>,
    _auth: AuthUser,
    Path(id): Path<String>,
    Json(req): Json<UpdateMediaRequest>,
) -> Result<impl IntoResponse, AppError> {
    let db = state.db.clone();
    let item = tokio::task::spawn_blocking(move || db.update_media(&id, &req)).await??;
    match item {
        Some(m) => Ok(Json(m).into_response()),
        None => Ok((StatusCode::NOT_FOUND, Json(json!({ "error": "Not found" }))).into_response()),
    }
}

async fn delete_media(
    State(state): State<Arc<AppState>>,
    _auth: AuthUser,
    Path(id): Path<String>,
) -> Result<impl IntoResponse, AppError> {
    let db = state.db.clone();
    let existing = tokio::task::spawn_blocking({
        let id = id.clone();
        move || db.get_media(&id)
    })
    .await??;

    let Some(item) = existing else {
        return Ok((StatusCode::NOT_FOUND, Json(json!({ "error": "Not found" }))).into_response());
    };

    let orig_path = state.media.original_path(&item.relative_path);
    let thumb_path = state.media.thumb_path(&item.sha256);

    let db = state.db.clone();
    tokio::task::spawn_blocking(move || db.delete_media(&id)).await??;

    let _ = tokio::fs::remove_file(orig_path).await;
    let _ = tokio::fs::remove_file(thumb_path).await;

    Ok(Json(json!({ "deleted": true })).into_response())
}

async fn upload_media(
    State(state): State<Arc<AppState>>,
    _auth: AuthUser,
    mut multipart: Multipart,
) -> Result<impl IntoResponse, AppError> {
    tokio::fs::create_dir_all(&state.temp_dir).await?;
    let mut uploaded = Vec::new();
    let mut errors = Vec::new();

    while let Some(mut field) = multipart
        .next_field()
        .await
        .map_err(|e| AppError(anyhow::anyhow!("Multipart error: {}", e)))?
    {
        let filename = field
            .file_name()
            .map(|s| s.to_string())
            .unwrap_or_else(|| format!("upload_{}.bin", Uuid::new_v4()));
        let content_type = field.content_type().map(|s| s.to_string());

        let temp_path = state.temp_dir.join(format!("{}.part", Uuid::new_v4()));
        let mut file = tokio::fs::File::create(&temp_path).await?;
        let mut write_err = None;

        while let Ok(Some(chunk)) = field.chunk().await {
            if let Err(e) = file.write_all(&chunk).await {
                write_err = Some(e);
                break;
            }
        }
        file.flush().await?;
        drop(file);

        if let Some(e) = write_err {
            let _ = tokio::fs::remove_file(&temp_path).await;
            errors.push(format!("{}: {}", filename, e));
            continue;
        }

        match state
            .media
            .ingest_uploaded_file(temp_path.clone(), filename.clone(), content_type)
            .await
        {
            Ok(item) => uploaded.push(item),
            Err(e) => {
                let _ = tokio::fs::remove_file(&temp_path).await;
                errors.push(format!("{}: {}", filename, e));
            }
        }
    }

    Ok((
        StatusCode::CREATED,
        Json(json!({
            "uploaded": uploaded,
            "errors": errors,
        })),
    ))
}

async fn scan_media(
    State(state): State<Arc<AppState>>,
    _auth: AuthUser,
) -> Result<impl IntoResponse, AppError> {
    let media = state.media.clone();
    tokio::spawn(async move {
        let _ = media.scan_directory().await;
    });
    Ok(Json(json!({ "scanning": true })))
}

async fn serve_thumbnail(
    State(state): State<Arc<AppState>>,
    _auth: AuthUser,
    Path(id): Path<String>,
) -> Result<Response, AppError> {
    let db = state.db.clone();
    let item = tokio::task::spawn_blocking(move || db.get_media(&id)).await??;
    let Some(item) = item else {
        return Ok(StatusCode::NOT_FOUND.into_response());
    };
    if !item.has_thumb {
        return Ok(StatusCode::NOT_FOUND.into_response());
    }

    let thumb_path = state.media.thumb_path(&item.sha256);
    let Ok(file) = tokio::fs::File::open(&thumb_path).await else {
        return Ok(StatusCode::NOT_FOUND.into_response());
    };

    let stream = ReaderStream::with_capacity(file, 32 * 1024);
    let body = Body::from_stream(stream);

    Ok(Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "image/jpeg")
        .header(header::CACHE_CONTROL, "private, max-age=31536000, immutable")
        .body(body)
        .unwrap())
}

async fn stream_media_file(
    State(state): State<Arc<AppState>>,
    _auth: AuthUser,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Response, AppError> {
    let db = state.db.clone();
    let item = tokio::task::spawn_blocking(move || db.get_media(&id)).await??;
    let Some(item) = item else {
        return Ok(StatusCode::NOT_FOUND.into_response());
    };

    let file_path = state.media.original_path(&item.relative_path);
    let mut file = match tokio::fs::File::open(&file_path).await {
        Ok(f) => f,
        Err(_) => return Ok(StatusCode::NOT_FOUND.into_response()),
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

            return Ok(Response::builder()
                .status(StatusCode::PARTIAL_CONTENT)
                .header(header::CONTENT_TYPE, item.mime_type)
                .header(header::ACCEPT_RANGES, "bytes")
                .header(header::CONTENT_LENGTH, length.to_string())
                .header(
                    header::CONTENT_RANGE,
                    format!("bytes {}-{}/{}", start, end, file_size),
                )
                .header(header::CACHE_CONTROL, "private, max-age=86400")
                .body(body)
                .unwrap());
        } else {
            return Ok(Response::builder()
                .status(StatusCode::RANGE_NOT_SATISFIABLE)
                .header(header::CONTENT_RANGE, format!("bytes */{}", file_size))
                .body(Body::empty())
                .unwrap());
        }
    }

    let stream = ReaderStream::with_capacity(file, chunk_bytes);
    let body = Body::from_stream(stream);

    Ok(Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, item.mime_type)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_LENGTH, file_size.to_string())
        .header(header::CACHE_CONTROL, "private, max-age=86400")
        .body(body)
        .unwrap())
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
    _auth: AuthUser,
) -> Result<impl IntoResponse, AppError> {
    let db = state.db.clone();
    let albums = tokio::task::spawn_blocking(move || db.list_albums()).await??;
    Ok(Json(albums))
}

async fn create_album(
    State(state): State<Arc<AppState>>,
    _auth: AuthUser,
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
    let album =
        tokio::task::spawn_blocking(move || db.create_album(&name, req.description.as_deref()))
            .await??;
    Ok((StatusCode::CREATED, Json(album)).into_response())
}

async fn delete_album(
    State(state): State<Arc<AppState>>,
    _auth: AuthUser,
    Path(id): Path<String>,
) -> Result<impl IntoResponse, AppError> {
    let db = state.db.clone();
    let deleted = tokio::task::spawn_blocking(move || db.delete_album(&id)).await??;
    Ok(Json(json!({ "deleted": deleted })))
}

async fn add_album_items(
    State(state): State<Arc<AppState>>,
    _auth: AuthUser,
    Path(id): Path<String>,
    Json(req): Json<AlbumItemsRequest>,
) -> Result<impl IntoResponse, AppError> {
    let db = state.db.clone();
    let added =
        tokio::task::spawn_blocking(move || db.add_items_to_album(&id, &req.media_ids)).await??;
    Ok(Json(json!({ "added": added })))
}

async fn remove_album_item(
    State(state): State<Arc<AppState>>,
    _auth: AuthUser,
    Path((id, media_id)): Path<(String, String)>,
) -> Result<impl IntoResponse, AppError> {
    let db = state.db.clone();
    let removed =
        tokio::task::spawn_blocking(move || db.remove_item_from_album(&id, &media_id)).await??;
    Ok(Json(json!({ "removed": removed })))
}

struct AppError(anyhow::Error);

impl<E: Into<anyhow::Error>> From<E> for AppError {
    fn from(err: E) -> Self {
        Self(err.into())
    }
}

impl IntoResponse for AppError {
    fn into_response(self) -> Response {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": self.0.to_string() })),
        )
            .into_response()
    }
}
