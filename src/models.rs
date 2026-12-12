use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MediaKind {
    Photo,
    Video,
}

impl MediaKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            MediaKind::Photo => "photo",
            MediaKind::Video => "video",
        }
    }

    pub fn parse(s: &str) -> Self {
        if s.eq_ignore_ascii_case("video") {
            MediaKind::Video
        } else {
            MediaKind::Photo
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MediaItem {
    pub id: String,
    pub sha256: String,
    pub filename: String,
    pub relative_path: String,
    pub mime_type: String,
    pub kind: MediaKind,
    pub size_bytes: i64,
    pub width: Option<i32>,
    pub height: Option<i32>,
    pub duration_secs: Option<f64>,
    pub taken_at: String,
    pub created_at: String,
    #[serde(default)]
    pub updated_at: String,
    pub camera_make: Option<String>,
    pub camera_model: Option<String>,
    pub lens: Option<String>,
    pub iso: Option<i32>,
    pub aperture: Option<String>,
    pub shutter_speed: Option<String>,
    pub focal_length: Option<String>,
    pub gps_lat: Option<f64>,
    pub gps_lon: Option<f64>,
    pub has_thumb: bool,
    pub is_favorite: bool,
    pub is_trashed: bool,
    pub caption: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner_id: Option<String>,
}

/// Sanitized media metadata returned on unauthenticated public share links (omits `owner_id`, `relative_path`, sha256, and GPS coordinates).
#[derive(Debug, Clone, Serialize)]
pub struct PublicMediaItem {
    pub id: String,
    pub filename: String,
    pub mime_type: String,
    pub kind: MediaKind,
    pub size_bytes: i64,
    pub width: Option<i32>,
    pub height: Option<i32>,
    pub duration_secs: Option<f64>,
    pub taken_at: String,
    pub created_at: String,
    pub updated_at: String,
    pub camera_make: Option<String>,
    pub camera_model: Option<String>,
    pub lens: Option<String>,
    pub iso: Option<i32>,
    pub aperture: Option<String>,
    pub shutter_speed: Option<String>,
    pub focal_length: Option<String>,
    pub has_thumb: bool,
    pub caption: Option<String>,
}

impl From<MediaItem> for PublicMediaItem {
    fn from(m: MediaItem) -> Self {
        Self {
            id: m.id,
            filename: m.filename,
            mime_type: m.mime_type,
            kind: m.kind,
            size_bytes: m.size_bytes,
            width: m.width,
            height: m.height,
            duration_secs: m.duration_secs,
            taken_at: m.taken_at,
            created_at: m.created_at,
            updated_at: m.updated_at,
            camera_make: m.camera_make,
            camera_model: m.camera_model,
            lens: m.lens,
            iso: m.iso,
            aperture: m.aperture,
            shutter_speed: m.shutter_speed,
            focal_length: m.focal_length,
            has_thumb: m.has_thumb,
            caption: m.caption,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Album {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    pub cover_media_id: Option<String>,
    pub item_count: i64,
    pub created_at: String,
    #[serde(default)]
    pub is_shared: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner_username: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct MediaQuery {
    pub limit: Option<i64>,
    pub offset: Option<i64>,
    pub kind: Option<String>,
    pub q: Option<String>,
    pub favorite: Option<bool>,
    pub trashed: Option<bool>,
    pub album_id: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct PagedMediaResponse {
    pub items: Vec<MediaItem>,
    pub total: i64,
    pub limit: i64,
    pub offset: i64,
}

#[derive(Debug, Deserialize)]
pub struct UpdateMediaRequest {
    pub is_favorite: Option<bool>,
    pub is_trashed: Option<bool>,
    pub caption: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct BatchMediaRequest {
    pub media_ids: Vec<String>,
    pub is_favorite: Option<bool>,
    pub is_trashed: Option<bool>,
}

#[derive(Debug, Deserialize)]
pub struct CreateAlbumRequest {
    pub name: String,
    pub description: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct AlbumItemsRequest {
    pub media_ids: Vec<String>,
}

#[derive(Debug, Deserialize)]
pub struct UpdateAlbumRequest {
    pub name: Option<String>,
    pub description: Option<String>,
    pub cover_media_id: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct ThumbSizeQuery {
    pub size: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct CheckHashesRequest {
    pub hashes: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct CheckHashesResponse {
    pub existing: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct TimelineBucket {
    pub date: String,
    pub count: i64,
}

#[derive(Debug, Deserialize)]
pub struct MediaSyncQuery {
    pub updated_after: Option<String>,
    pub limit: Option<i64>,
    pub offset: Option<i64>,
    pub trashed: Option<bool>,
}

#[derive(Debug, Serialize)]
pub struct MediaSyncResponse {
    pub items: Vec<MediaItem>,
    pub deleted_ids: Vec<String>,
    pub server_time: String,
    pub total: i64,
    pub has_more: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct LibraryStats {
    pub total_items: i64,
    pub total_photos: i64,
    pub total_videos: i64,
    pub total_favorites: i64,
    pub total_trashed: i64,
    pub total_albums: i64,
    pub total_size_bytes: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UserInfo {
    pub id: String,
    pub username: String,
    pub display_name: Option<String>,
    pub is_admin: bool,
    pub created_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quota_bytes: Option<i64>,
}

#[derive(Debug, Deserialize)]
pub struct LoginRequest {
    pub username: String,
    pub password: String,
}

#[derive(Debug, Deserialize)]
pub struct SetupRequest {
    pub username: String,
    pub password: String,
    pub display_name: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct CreateUserRequest {
    pub username: String,
    pub password: String,
    pub display_name: Option<String>,
    pub is_admin: Option<bool>,
    pub quota_bytes: Option<i64>,
}

#[derive(Debug, Deserialize)]
pub struct ChangePasswordRequest {
    pub current_password: String,
    pub new_password: String,
}

#[derive(Debug, Deserialize)]
pub struct UpdateUserRequest {
    pub display_name: Option<String>,
    pub is_admin: Option<bool>,
    pub password: Option<String>,
    pub quota_bytes: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct InviteInfo {
    pub id: String,
    pub is_admin: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quota_bytes: Option<i64>,
    pub expires_at: String,
    pub created_at: String,
}

#[derive(Debug, Deserialize)]
pub struct CreateInviteRequest {
    pub is_admin: Option<bool>,
    pub quota_bytes: Option<i64>,
    pub expires_hours: Option<i64>,
}

#[derive(Debug, Deserialize)]
pub struct RegisterRequest {
    pub token: Option<String>,
    pub username: String,
    pub password: String,
    pub display_name: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct AuthSettingsRequest {
    pub allow_registration: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct AlbumShareInfo {
    pub user_id: String,
    pub username: String,
    pub display_name: Option<String>,
    pub role: String,
    pub created_at: String,
}

#[derive(Debug, Deserialize)]
pub struct ShareAlbumRequest {
    pub username: String,
    pub role: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ShareLinkInfo {
    pub id: String,
    pub token: String,
    pub expires_at: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Deserialize)]
pub struct CreateShareLinkRequest {
    pub expires_hours: Option<i64>,
}
