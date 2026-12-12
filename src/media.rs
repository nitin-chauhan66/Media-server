use crate::db::Database;
use crate::models::{MediaItem, MediaKind};
use anyhow::Result;
use exif::{In, Tag, Value};
use image::codecs::jpeg::JpegEncoder;
use image::imageops::FilterType;
use image::{ImageReader, Limits};
use jiff::{civil::DateTime as CivilDateTime, tz::TimeZone, Timestamp};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs::File;
use std::io::{BufReader, Read};
use std::path::{Component, Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use tokio::sync::Semaphore;
use tracing::{debug, info, warn};
use uuid::Uuid;
use walkdir::WalkDir;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ThumbSize {
    Sm,
    Md,
    Lg,
}

impl ThumbSize {
    pub fn parse(s: Option<&str>) -> Self {
        match s.map(|v| v.trim().to_ascii_lowercase()).as_deref() {
            Some("sm" | "small") => ThumbSize::Sm,
            Some("lg" | "large" | "preview") => ThumbSize::Lg,
            _ => ThumbSize::Md,
        }
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            ThumbSize::Sm => "sm",
            ThumbSize::Md => "md",
            ThumbSize::Lg => "lg",
        }
    }
}

#[derive(Clone)]
pub struct MediaEngine {
    pub db: Database,
    pub media_dir: PathBuf,
    pub thumb_dir: PathBuf,
    pub thumb_max_px: u32,
    pub thumb_jpeg_quality: u8,
    pub ffmpeg_available: bool,
    pub thumb_semaphore: Arc<Semaphore>,
    pub scan_lock: Arc<tokio::sync::Mutex<()>>,
    pub thumb_inflight: Arc<tokio::sync::Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>>,
}

#[derive(Default)]
struct ExifMeta {
    taken_at: Option<String>,
    camera_make: Option<String>,
    camera_model: Option<String>,
    lens: Option<String>,
    iso: Option<i32>,
    aperture: Option<String>,
    shutter_speed: Option<String>,
    focal_length: Option<String>,
    gps_lat: Option<f64>,
    gps_lon: Option<f64>,
    orientation: u32,
}

struct IndexFileArgs {
    full_path: PathBuf,
    rel_path: String,
    filename: String,
    sha256: String,
    kind: MediaKind,
    ext: String,
    owner_id: Option<String>,
    quota_bytes: Option<i64>,
    remove_on_error: bool,
}

impl MediaEngine {
    pub fn new(
        db: Database,
        media_dir: PathBuf,
        thumb_dir: PathBuf,
        thumb_max_px: u32,
        thumb_jpeg_quality: u8,
        thumb_concurrency: usize,
        ffmpeg_available: bool,
    ) -> Result<Self> {
        std::fs::create_dir_all(&media_dir)?;
        std::fs::create_dir_all(&thumb_dir)?;
        Ok(Self {
            db,
            media_dir,
            thumb_dir,
            thumb_max_px,
            thumb_jpeg_quality: thumb_jpeg_quality.clamp(10, 100),
            ffmpeg_available,
            thumb_semaphore: Arc::new(Semaphore::new(thumb_concurrency.max(1))),
            scan_lock: Arc::new(tokio::sync::Mutex::new(())),
            thumb_inflight: Arc::new(tokio::sync::Mutex::new(HashMap::new())),
        })
    }

    pub fn thumb_path(&self, sha256: &str) -> PathBuf {
        self.thumb_path_for_size(sha256, ThumbSize::Md)
    }

    pub fn thumb_path_for_size(&self, sha256: &str, size: ThumbSize) -> PathBuf {
        let prefix = &sha256[..2.min(sha256.len())];
        let filename = match size {
            ThumbSize::Md => format!("{sha256}.jpg"),
            ThumbSize::Sm => format!("{sha256}_sm.jpg"),
            ThumbSize::Lg => format!("{sha256}_lg.jpg"),
        };
        self.thumb_dir.join(prefix).join(filename)
    }

    pub async fn remove_all_thumbs(&self, sha256: &str) {
        for size in [ThumbSize::Sm, ThumbSize::Md, ThumbSize::Lg] {
            let _ = tokio::fs::remove_file(self.thumb_path_for_size(sha256, size)).await;
        }
    }

    pub async fn ensure_thumbnail_size(
        &self,
        item: &MediaItem,
        size: ThumbSize,
    ) -> Result<Option<PathBuf>> {
        if !item.has_thumb {
            return Ok(None);
        }
        let target_path = self.thumb_path_for_size(&item.sha256, size);
        if tokio::fs::try_exists(&target_path).await.unwrap_or(false) {
            return Ok(Some(target_path));
        }

        let md_path = self.thumb_path_for_size(&item.sha256, ThumbSize::Md);
        if size == ThumbSize::Md {
            return Ok(if tokio::fs::try_exists(&md_path).await.unwrap_or(false) {
                Some(md_path)
            } else {
                None
            });
        }

        let key = format!("{}_{}", item.sha256, size.as_str());
        let key_lock = {
            let mut map = self.thumb_inflight.lock().await;
            if map.len() > 2048 {
                map.retain(|_, v| Arc::strong_count(v) > 1);
            }
            map.entry(key)
                .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
                .clone()
        };
        let _inflight_guard = key_lock.lock().await;
        if tokio::fs::try_exists(&target_path).await.unwrap_or(false) {
            return Ok(Some(target_path));
        }

        let _permit = self.thumb_semaphore.acquire().await?;
        if tokio::fs::try_exists(&target_path).await.unwrap_or(false) {
            return Ok(Some(target_path));
        }

        let orig_path = self.original_path(&item.relative_path)?;
        let quality = self.thumb_jpeg_quality;
        let ffmpeg_available = self.ffmpeg_available;
        let kind = item.kind;

        let target_for_task = target_path.clone();
        let generated = tokio::task::spawn_blocking(move || -> bool {
            match size {
                ThumbSize::Sm => {
                    // Fast path: downscale already-oriented md thumbnail if available
                    if md_path.exists() {
                        return generate_photo_thumbnail(
                            &md_path,
                            &target_for_task,
                            180,
                            quality.min(80),
                            1,
                        )
                        .is_ok();
                    }
                    if kind == MediaKind::Photo && orig_path.exists() {
                        let exif_meta = read_exif(&orig_path);
                        return generate_photo_thumbnail(
                            &orig_path,
                            &target_for_task,
                            180,
                            quality.min(80),
                            exif_meta.orientation,
                        )
                        .is_ok();
                    }
                    false
                }
                ThumbSize::Lg => {
                    if kind == MediaKind::Photo && orig_path.exists() {
                        let exif_meta = read_exif(&orig_path);
                        return generate_photo_thumbnail(
                            &orig_path,
                            &target_for_task,
                            1200,
                            quality.max(85),
                            exif_meta.orientation,
                        )
                        .is_ok();
                    }
                    if kind == MediaKind::Video && ffmpeg_available && orig_path.exists() {
                        return generate_video_thumbnail(&orig_path, &target_for_task, 1200);
                    }
                    false
                }
                ThumbSize::Md => md_path.exists(),
            }
        })
        .await?;

        if generated && tokio::fs::try_exists(&target_path).await.unwrap_or(false) {
            Ok(Some(target_path))
        } else if tokio::fs::try_exists(&self.thumb_path(&item.sha256))
            .await
            .unwrap_or(false)
        {
            Ok(Some(self.thumb_path(&item.sha256)))
        } else {
            Ok(None)
        }
    }

    pub fn original_path(&self, relative_path: &str) -> Result<PathBuf> {
        let rel = Path::new(relative_path);
        if relative_path.is_empty() || rel.components().any(|c| !matches!(c, Component::Normal(_)))
        {
            anyhow::bail!("Invalid relative media path");
        }
        Ok(self.media_dir.join(rel))
    }

    /// Ingest an uploaded file from a temporary path, checking `quota_bytes` only after SHA-256 deduplication.
    pub async fn ingest_uploaded_file_with_quota(
        &self,
        temp_path: &Path,
        original_filename: &str,
        owner_id: &str,
        quota_bytes: Option<i64>,
    ) -> Result<MediaItem> {
        let ext = Path::new(original_filename)
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_lowercase();

        let kind = classify_extension(&ext)
            .ok_or_else(|| anyhow::anyhow!("Unsupported media file extension: .{ext}"))?;

        let sha256 = tokio::task::spawn_blocking({
            let p = temp_path.to_path_buf();
            move || compute_sha256(&p)
        })
        .await??;

        // Deduplicate by (owner_id, sha256) without blocking the Tokio async worker
        let existing = tokio::task::spawn_blocking({
            let db = self.db.clone();
            let h = sha256.clone();
            let owner = owner_id.to_string();
            move || db.get_by_sha256_for_user(&h, &owner)
        })
        .await??;
        if let Some(existing) = existing {
            let _ = tokio::fs::remove_file(temp_path).await;
            return Ok(existing);
        }

        if let Some(quota) = quota_bytes {
            let file_len = tokio::fs::metadata(temp_path)
                .await
                .map_or(0, |m| i64::try_from(m.len()).unwrap_or(i64::MAX));
            let used = tokio::task::spawn_blocking({
                let db = self.db.clone();
                let owner = owner_id.to_string();
                move || db.get_user_used_bytes(&owner)
            })
            .await??;
            if used.saturating_add(file_len) > quota {
                let _ = tokio::fs::remove_file(temp_path).await;
                return Err(anyhow::anyhow!("Storage quota exceeded"));
            }
        }

        let safe_name = sanitize_filename(original_filename);
        let now = TimeZone::UTC.to_datetime(Timestamp::now());
        let rel_dir = format!("users/{owner_id}/{:04}/{:02}", now.year(), now.month());
        let dest_dir = self.media_dir.join(&rel_dir);
        tokio::fs::create_dir_all(&dest_dir).await?;

        let mut dest_name = safe_name.clone();
        let mut dest_path = dest_dir.join(&dest_name);
        if tokio::fs::try_exists(&dest_path).await.unwrap_or(false) {
            dest_name = format!("{}_{}", &sha256[..8], safe_name);
            dest_path = dest_dir.join(&dest_name);
            if tokio::fs::try_exists(&dest_path).await.unwrap_or(false) {
                dest_name = format!("{}_{}", Uuid::new_v4().simple(), safe_name);
                dest_path = dest_dir.join(&dest_name);
            }
        }

        if tokio::fs::rename(temp_path, &dest_path).await.is_err() {
            // Cross-device move (e.g. internal tmp -> USB3): stage to hidden dotfile first, then atomic rename
            let staging_path = dest_dir.join(format!(".tmp_{}", Uuid::new_v4().simple()));
            if let Err(e) = tokio::fs::copy(temp_path, &staging_path).await {
                let _ = tokio::fs::remove_file(&staging_path).await;
                return Err(e.into());
            }
            if let Err(e) = tokio::fs::rename(&staging_path, &dest_path).await {
                let _ = tokio::fs::remove_file(&staging_path).await;
                return Err(e.into());
            }
            let _ = tokio::fs::remove_file(temp_path).await;
        }

        let rel_path = format!("{rel_dir}/{dest_name}");
        self.index_file_at(IndexFileArgs {
            full_path: dest_path,
            rel_path,
            filename: safe_name,
            sha256,
            kind,
            ext,
            owner_id: Some(owner_id.to_string()),
            quota_bytes,
            remove_on_error: true,
        })
        .await
    }

    /// Index a file that already resides inside `media_dir/users/<user_id>/...`.
    pub async fn index_existing_file(&self, full_path: PathBuf) -> Result<Option<MediaItem>> {
        let rel_path = full_path
            .strip_prefix(&self.media_dir)?
            .to_string_lossy()
            .replace('\\', "/");

        let mut parts = rel_path.splitn(3, '/');
        let (Some("users"), Some(user_id), Some(_rest)) =
            (parts.next(), parts.next(), parts.next())
        else {
            return Ok(None);
        };
        let owner_id = user_id.to_string();

        let valid_user = tokio::task::spawn_blocking({
            let db = self.db.clone();
            let uid = owner_id.clone();
            move || db.user_exists(&uid)
        })
        .await??;
        if !valid_user {
            return Ok(None);
        }

        let existing_rel = tokio::task::spawn_blocking({
            let db = self.db.clone();
            let rp = rel_path.clone();
            move || db.get_by_relative_path(&rp)
        })
        .await??;
        if let Some(existing) = existing_rel {
            return Ok(Some(existing));
        }

        let ext = full_path
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_lowercase();

        let Some(kind) = classify_extension(&ext) else {
            return Ok(None);
        };

        let sha256 = tokio::task::spawn_blocking({
            let p = full_path.clone();
            move || compute_sha256(&p)
        })
        .await??;

        let existing_sha = tokio::task::spawn_blocking({
            let db = self.db.clone();
            let h = sha256.clone();
            let uid = owner_id.clone();
            move || db.get_by_sha256_for_user(&h, &uid)
        })
        .await??;
        if let Some(existing) = existing_sha {
            return Ok(Some(existing));
        }

        let filename = full_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("media")
            .to_string();

        let item = self
            .index_file_at(IndexFileArgs {
                full_path,
                rel_path,
                filename,
                sha256,
                kind,
                ext,
                owner_id: Some(owner_id),
                quota_bytes: None,
                remove_on_error: false,
            })
            .await?;
        Ok(Some(item))
    }

    async fn index_file_at(&self, args: IndexFileArgs) -> Result<MediaItem> {
        let IndexFileArgs {
            full_path,
            rel_path,
            filename,
            sha256,
            kind,
            ext,
            owner_id,
            quota_bytes,
            remove_on_error,
        } = args;
        let permit = self.thumb_semaphore.acquire().await?;

        let thumb_path = self.thumb_path(&sha256);
        let thumb_max_px = self.thumb_max_px;
        let thumb_jpeg_quality = self.thumb_jpeg_quality;
        let ffmpeg_available = self.ffmpeg_available;
        let full_path_for_task = full_path.clone();

        let item = tokio::task::spawn_blocking(move || -> Result<MediaItem> {
            let meta = std::fs::metadata(&full_path_for_task)?;
            let size_bytes = meta.len() as i64;
            let file_mtime = meta
                .modified()
                .ok()
                .and_then(|t| Timestamp::try_from(t).ok())
                .unwrap_or_else(Timestamp::now)
                .to_string();

            // Derive MIME strictly from validated media extension (prevents stored XSS via spoofed Content-Type)
            let mime_type = mime_for_extension(&ext).to_string();

            let mut width: Option<i32> = None;
            let mut height: Option<i32> = None;
            let mut duration_secs: Option<f64> = None;
            let mut has_thumb = false;
            let mut exif_meta = ExifMeta::default();

            match kind {
                MediaKind::Photo => {
                    exif_meta = read_exif(&full_path_for_task);
                    match generate_photo_thumbnail(
                        &full_path_for_task,
                        &thumb_path,
                        thumb_max_px,
                        thumb_jpeg_quality,
                        exif_meta.orientation,
                    ) {
                        Ok((w, h)) => {
                            width = Some(w as i32);
                            height = Some(h as i32);
                            has_thumb = true;
                        }
                        Err(e) => {
                            warn!(
                                "Thumbnail generation failed for {:?}: {}",
                                full_path_for_task, e
                            );
                        }
                    }
                }
                MediaKind::Video => {
                    if ffmpeg_available {
                        if let Some((w, h, dur)) = probe_video(&full_path_for_task) {
                            width = w;
                            height = h;
                            duration_secs = dur;
                        }
                        if generate_video_thumbnail(&full_path_for_task, &thumb_path, thumb_max_px)
                        {
                            has_thumb = true;
                        }
                    }
                }
            }

            let taken_at = exif_meta.taken_at.unwrap_or(file_mtime);
            let created_at = Timestamp::now().to_string();

            Ok(MediaItem {
                id: Uuid::new_v4().to_string(),
                sha256,
                filename,
                relative_path: rel_path,
                mime_type,
                kind,
                size_bytes,
                width,
                height,
                duration_secs,
                taken_at,
                created_at: created_at.clone(),
                updated_at: created_at,
                camera_make: exif_meta.camera_make,
                camera_model: exif_meta.camera_model,
                lens: exif_meta.lens,
                iso: exif_meta.iso,
                aperture: exif_meta.aperture,
                shutter_speed: exif_meta.shutter_speed,
                focal_length: exif_meta.focal_length,
                gps_lat: exif_meta.gps_lat,
                gps_lon: exif_meta.gps_lon,
                has_thumb,
                is_favorite: false,
                is_trashed: false,
                caption: None,
                owner_id,
            })
        })
        .await;
        drop(permit);

        let item = match item {
            Ok(Ok(it)) => it,
            Ok(Err(e)) => {
                if remove_on_error {
                    let _ = tokio::fs::remove_file(&full_path).await;
                }
                return Err(e);
            }
            Err(e) => {
                if remove_on_error {
                    let _ = tokio::fs::remove_file(&full_path).await;
                }
                return Err(e.into());
            }
        };

        let insert_res = tokio::task::spawn_blocking({
            let db = self.db.clone();
            let it = item.clone();
            move || db.insert_media_with_quota(&it, quota_bytes)
        })
        .await?;
        if let Err(e) = insert_res {
            if remove_on_error {
                let _ = tokio::fs::remove_file(&full_path).await;
            }
            let db = self.db.clone();
            let sha = item.sha256.clone();
            if matches!(
                tokio::task::spawn_blocking(move || db.count_media_by_sha256(&sha)).await,
                Ok(Ok(0))
            ) {
                self.remove_all_thumbs(&item.sha256).await;
            }
            return Err(e);
        }
        Ok(item)
    }

    /// Walk `media_dir/users` and index any new media files (coalesced via `scan_lock`).
    pub async fn scan_directory(&self) -> Result<usize> {
        let users_dir = self.media_dir.join("users");
        self.scan_root_path(users_dir).await
    }

    async fn scan_root_path(&self, dir: PathBuf) -> Result<usize> {
        let Ok(_guard) = self.scan_lock.try_lock() else {
            debug!("Directory scan already in progress, skipping duplicate trigger");
            return Ok(0);
        };

        if !tokio::fs::try_exists(&dir).await.unwrap_or(false) {
            return Ok(0);
        }

        let files: Vec<PathBuf> = tokio::task::spawn_blocking(move || {
            WalkDir::new(&dir)
                .follow_links(false)
                .into_iter()
                .filter_map(std::result::Result::ok)
                .filter(|e| e.file_type().is_file())
                .map(walkdir::DirEntry::into_path)
                .filter(|p| {
                    !p.file_name()
                        .and_then(|n| n.to_str())
                        .is_some_and(|n| n.starts_with('.'))
                })
                .collect()
        })
        .await?;

        let mut indexed = 0;
        for path in files {
            match self.index_existing_file(path.clone()).await {
                Ok(Some(_)) => {
                    indexed += 1;
                }
                Ok(None) => {}
                Err(e) => {
                    debug!("Skipped {:?}: {}", path, e);
                }
            }
        }
        info!("Directory scan complete ({} media files checked)", indexed);
        Ok(indexed)
    }

    /// Moves legacy root-level `media_dir` folders into `media_dir/users/<user_id>/`
    /// and updates `media_items.relative_path` in a single bulk SQL statement.
    pub fn migrate_legacy_media_dir(&self, thumb_dir: &Path, temp_dir: &Path) -> Result<usize> {
        let Some(owner_id) = self.db.resolve_legacy_owner_id()? else {
            return Ok(0);
        };
        self.db.backfill_null_owners(&owner_id)?;

        let user_root = self.media_dir.join("users").join(&owner_id);
        std::fs::create_dir_all(&user_root)?;

        let canon_thumb = std::fs::canonicalize(thumb_dir).ok();
        let canon_temp = std::fs::canonicalize(temp_dir).ok();

        for entry in std::fs::read_dir(&self.media_dir)? {
            let entry = entry?;
            let name = entry.file_name();
            let name_str = name.to_string_lossy();
            if name_str == "users" || name_str.starts_with('.') {
                continue;
            }
            let src = entry.path();
            if let Ok(canon_src) = std::fs::canonicalize(&src) {
                if canon_thumb.as_ref() == Some(&canon_src)
                    || canon_temp.as_ref() == Some(&canon_src)
                {
                    continue;
                }
            }
            let dst = user_root.join(&name);
            move_entry_into(&src, &dst)?;
        }

        let updated = self.db.rewrite_legacy_relative_paths(&owner_id)?;
        if updated > 0 {
            info!(
                "Migrated {} legacy media paths into users/{}",
                updated, owner_id
            );
        }
        Ok(updated)
    }

    pub async fn remove_user_media_dir(&self, user_id: &str) {
        let dir = self.media_dir.join("users").join(user_id);
        let _ = tokio::fs::remove_dir_all(dir).await;
    }
}

fn move_entry_into(src: &Path, dst: &Path) -> Result<()> {
    if !dst.exists() {
        std::fs::rename(src, dst)?;
        return Ok(());
    }
    if src.is_dir() && dst.is_dir() {
        for child in std::fs::read_dir(src)? {
            let child = child?;
            move_entry_into(&child.path(), &dst.join(child.file_name()))?;
        }
        let _ = std::fs::remove_dir(src);
    }
    Ok(())
}

pub fn mime_for_extension(ext: &str) -> &'static str {
    match ext.to_lowercase().as_str() {
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "bmp" => "image/bmp",
        "tif" | "tiff" => "image/tiff",
        "mp4" | "m4v" => "video/mp4",
        "mov" => "video/quicktime",
        "mkv" => "video/x-matroska",
        "webm" => "video/webm",
        "avi" => "video/x-msvideo",
        _ => "application/octet-stream",
    }
}

pub fn classify_extension(ext: &str) -> Option<MediaKind> {
    match ext.to_lowercase().as_str() {
        "jpg" | "jpeg" | "png" | "webp" | "gif" | "bmp" | "tif" | "tiff" => Some(MediaKind::Photo),
        "mp4" | "mov" | "mkv" | "webm" | "avi" | "m4v" => Some(MediaKind::Video),
        _ => None,
    }
}

fn sanitize_filename(name: &str) -> String {
    let base = Path::new(name)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("upload");
    let cleaned: String = base
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .collect();
    if cleaned.is_empty() {
        "upload.bin".to_string()
    } else {
        cleaned
    }
}

fn compute_sha256(path: &Path) -> Result<String> {
    let file = File::open(path)?;
    let mut reader = BufReader::with_capacity(64 * 1024, file);
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = reader.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

fn read_exif(path: &Path) -> ExifMeta {
    let mut meta = ExifMeta {
        orientation: 1,
        ..Default::default()
    };

    let Ok(file) = File::open(path) else {
        return meta;
    };
    let mut bufreader = BufReader::new(&file);
    let Ok(exif) = exif::Reader::new().read_from_container(&mut bufreader) else {
        return meta;
    };

    if let Some(f) = exif.get_field(Tag::DateTimeOriginal, In::PRIMARY) {
        meta.taken_at = parse_exif_datetime(&f.display_value().to_string());
    } else if let Some(f) = exif.get_field(Tag::DateTime, In::PRIMARY) {
        meta.taken_at = parse_exif_datetime(&f.display_value().to_string());
    }

    if let Some(f) = exif.get_field(Tag::Make, In::PRIMARY) {
        meta.camera_make = Some(clean_exif_str(&f.display_value().to_string()));
    }
    if let Some(f) = exif.get_field(Tag::Model, In::PRIMARY) {
        meta.camera_model = Some(clean_exif_str(&f.display_value().to_string()));
    }
    if let Some(f) = exif.get_field(Tag::LensModel, In::PRIMARY) {
        meta.lens = Some(clean_exif_str(&f.display_value().to_string()));
    }
    if let Some(f) = exif.get_field(Tag::PhotographicSensitivity, In::PRIMARY) {
        if let Value::Short(ref v) = f.value {
            meta.iso = v.first().map(|&x| i32::from(x));
        }
    }
    if let Some(f) = exif.get_field(Tag::FNumber, In::PRIMARY) {
        meta.aperture = Some(format!("f/{}", f.display_value()));
    }
    if let Some(f) = exif.get_field(Tag::ExposureTime, In::PRIMARY) {
        meta.shutter_speed = Some(format!("{} s", f.display_value()));
    }
    if let Some(f) = exif.get_field(Tag::FocalLength, In::PRIMARY) {
        meta.focal_length = Some(format!("{} mm", f.display_value()));
    }
    if let Some(f) = exif.get_field(Tag::Orientation, In::PRIMARY) {
        if let Value::Short(ref v) = f.value {
            if let Some(&o) = v.first() {
                meta.orientation = u32::from(o);
            }
        }
    }

    meta.gps_lat = parse_gps_coord(
        exif.get_field(Tag::GPSLatitude, In::PRIMARY),
        exif.get_field(Tag::GPSLatitudeRef, In::PRIMARY),
    );
    meta.gps_lon = parse_gps_coord(
        exif.get_field(Tag::GPSLongitude, In::PRIMARY),
        exif.get_field(Tag::GPSLongitudeRef, In::PRIMARY),
    );

    meta
}

fn clean_exif_str(s: &str) -> String {
    s.trim().trim_matches('"').trim().to_string()
}

fn parse_exif_datetime(s: &str) -> Option<String> {
    let cleaned = clean_exif_str(s);
    CivilDateTime::strptime("%Y-%m-%d %H:%M:%S", &cleaned)
        .or_else(|_| CivilDateTime::strptime("%Y:%m:%d %H:%M:%S", &cleaned))
        .and_then(|dt| TimeZone::UTC.to_timestamp(dt))
        .ok()
        .map(|ts| ts.to_string())
}

fn parse_gps_coord(
    coord_field: Option<&exif::Field>,
    ref_field: Option<&exif::Field>,
) -> Option<f64> {
    let coord = coord_field?;
    if let Value::Rational(ref rationals) = coord.value {
        if rationals.len() >= 3 {
            let deg = rationals[0].to_f64();
            let min = rationals[1].to_f64();
            let sec = rationals[2].to_f64();
            let mut val = deg + min / 60.0 + sec / 3600.0;
            if let Some(r) = ref_field {
                let s = r.display_value().to_string();
                if s.contains('S') || s.contains('W') {
                    val = -val;
                }
            }
            if val.is_finite() {
                return Some(val);
            }
        }
    }
    None
}

fn generate_photo_thumbnail(
    src: &Path,
    dest: &Path,
    max_px: u32,
    jpeg_quality: u8,
    orientation: u32,
) -> Result<(u32, u32)> {
    let mut limits = Limits::default();
    limits.max_alloc = Some(128 * 1024 * 1024);
    limits.max_image_width = Some(24_000);
    limits.max_image_height = Some(24_000);

    let mut reader = ImageReader::open(src)?.with_guessed_format()?;
    reader.limits(limits);
    let img = reader.decode()?;
    let img = apply_exif_orientation(img, orientation);
    let orig_w = img.width();
    let orig_h = img.height();

    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent)?;
    }

    let thumb = if orig_w > max_px || orig_h > max_px {
        img.resize(max_px, max_px, FilterType::Triangle)
    } else {
        img
    };

    let rgb = thumb.to_rgb8();
    let out = File::create(dest)?;
    let mut encoder = JpegEncoder::new_with_quality(out, jpeg_quality);
    encoder.encode_image(&rgb)?;

    Ok((orig_w, orig_h))
}

fn apply_exif_orientation(img: image::DynamicImage, orientation: u32) -> image::DynamicImage {
    match orientation {
        2 => img.fliph(),
        3 => img.rotate180(),
        4 => img.flipv(),
        5 => img.rotate90().fliph(),
        6 => img.rotate90(),
        7 => img.rotate270().fliph(),
        8 => img.rotate270(),
        _ => img,
    }
}

fn probe_video(src: &Path) -> Option<(Option<i32>, Option<i32>, Option<f64>)> {
    let out = Command::new("ffprobe")
        .args([
            "-v",
            "quiet",
            "-print_format",
            "json",
            "-show_streams",
            "-show_format",
        ])
        .arg(src)
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let val: serde_json::Value = serde_json::from_slice(&out.stdout).ok()?;
    let dur = val["format"]["duration"]
        .as_str()
        .and_then(|s| s.parse::<f64>().ok());
    let mut width = None;
    let mut height = None;
    if let Some(streams) = val["streams"].as_array() {
        for s in streams {
            if s["codec_type"] == "video" {
                width = s["width"].as_i64().map(|x| x as i32);
                height = s["height"].as_i64().map(|x| x as i32);
                break;
            }
        }
    }
    Some((width, height, dur))
}

fn generate_video_thumbnail(src: &Path, dest: &Path, max_px: u32) -> bool {
    if let Some(parent) = dest.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let scale = format!("scale='min({max_px},iw)':-2");
    Command::new("ffmpeg")
        .args(["-y", "-ss", "00:00:01", "-i"])
        .arg(src)
        .args(["-vframes", "1", "-vf", &scale, "-q:v", "4"])
        .arg(dest)
        .output()
        .is_ok_and(|o| o.status.success() && dest.exists())
}
