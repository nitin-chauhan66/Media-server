mod auth;
mod config;
mod db;
mod hardware;
mod media;
mod models;
mod routes;

use auth::hash_password_with_memory;
use clap::Parser;
use config::AppConfig;
use db::Database;
use hardware::DeviceProfile;
use media::MediaEngine;
use routes::{build_router, AppState};
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use tracing::{info, warn};
use tracing_subscriber::EnvFilter;

#[derive(Parser, Debug)]
#[command(name = "lumina-media", about = "Google Photos-like Rust media server")]
struct Cli {
    /// Path to YAML configuration file (defaults to ./config.yaml if present)
    #[arg(short, long, env = "LUMINA_CONFIG")]
    config: Option<PathBuf>,

    /// Host address to bind (overrides YAML server.host)
    #[arg(long, env = "LUMINA_HOST")]
    host: Option<String>,

    /// Port to listen on (overrides YAML server.port)
    #[arg(short, long, env = "LUMINA_PORT")]
    port: Option<u16>,

    /// Root directory for database, thumbnails, and temp uploads (overrides YAML storage.data_dir)
    #[arg(long, env = "LUMINA_DATA_DIR")]
    data_dir: Option<PathBuf>,

    /// Directory where original photos/videos are stored (overrides YAML storage.media_dir)
    #[arg(long, env = "LUMINA_MEDIA_DIR")]
    media_dir: Option<PathBuf>,
}

fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .init();

    let cli = Cli::parse();
    let (mut cfg, loaded_config_path) = AppConfig::load(cli.config.as_deref())?;

    if let Some(h) = cli.host {
        cfg.server.host = h;
    }
    if let Some(p) = cli.port {
        cfg.server.port = p;
    }
    if let Some(d) = cli.data_dir {
        cfg.storage.data_dir = d;
    }
    if let Some(m) = cli.media_dir {
        cfg.storage.media_dir = Some(m);
    }
    cfg.validate()?;

    if let Some(ref cp) = loaded_config_path {
        info!("Loaded configuration from {}", cp.display());
    } else {
        info!("Using built-in default configuration (no config.yaml specified/found)");
    }

    std::fs::create_dir_all(&cfg.storage.data_dir)?;
    let media_dir = cfg.storage.resolved_media_dir();
    let thumb_dir = cfg.storage.resolved_thumb_dir();
    let temp_dir = cfg.storage.resolved_temp_dir();
    let db_path = cfg.storage.data_dir.join("lumina.db");

    std::fs::create_dir_all(&media_dir)?;
    std::fs::create_dir_all(&thumb_dir)?;
    std::fs::create_dir_all(&temp_dir)?;

    // Probe current device specs (targeting media storage mount) and apply any YAML overrides
    let mut profile = DeviceProfile::detect(&media_dir);
    profile.tuning = cfg.apply_runtime_overrides(profile.tuning);

    info!(
        "Device: {} ({} cores, {} MiB RAM, {} GiB disk free at {:?}) | Tuning: {}",
        profile.cpu_brand,
        profile.cpu_cores,
        profile.total_ram_mb,
        profile.disk_available_gb,
        media_dir,
        profile.tuning.tier
    );
    info!(
        "Runtime limits: async_workers={}, blocking_workers={}, thumb_concurrency={}, sqlite_cache={}KiB, ffmpeg={}",
        profile.tuning.async_workers,
        profile.tuning.blocking_workers,
        profile.tuning.thumb_concurrency,
        profile.tuning.sqlite_cache_kb,
        profile.ffmpeg_available
    );

    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(profile.tuning.async_workers)
        .max_blocking_threads(profile.tuning.blocking_workers)
        .enable_all()
        .build()?;

    let thumb_jpeg_quality = cfg.runtime.thumb_jpeg_quality.unwrap_or(82);
    let session_ttl_secs = (cfg.auth.session_ttl_hours.max(1)) * 3600;
    let argon2_memory_kib = cfg.auth.argon2_memory_kib.max(4096);
    let max_upload_bytes = cfg.server.max_upload_mb.max(1) * 1024 * 1024;
    let scan_on_startup = cfg.storage.scan_on_startup;
    let bootstrap_users = cfg.auth.bootstrap_users.clone();
    let bind_host = cfg.server.host.clone();
    let bind_port = cfg.server.port;

    runtime.block_on(async move {
        let db = Database::open(&db_path, profile.tuning.sqlite_cache_kb)?;
        reconcile_bootstrap_users(&db, &bootstrap_users, argon2_memory_kib)?;

        let media = MediaEngine::new(
            db.clone(),
            media_dir.clone(),
            thumb_dir,
            profile.tuning.thumb_max_px,
            thumb_jpeg_quality,
            profile.tuning.thumb_concurrency,
            profile.ffmpeg_available,
        )?;

        if scan_on_startup {
            let scanner = media.clone();
            tokio::spawn(async move {
                let _ = scanner.scan_directory().await;
            });
        }

        let state = Arc::new(AppState {
            db,
            media,
            device_profile: profile,
            temp_dir,
            session_ttl_secs,
            argon2_memory_kib,
            max_upload_bytes,
            config_path: loaded_config_path,
        });

        let app = build_router(state);
        let addr: SocketAddr = format!("{}:{}", bind_host, bind_port).parse()?;
        info!("Lumina Media Server listening on http://{}", addr);

        let listener = tokio::net::TcpListener::bind(addr).await?;
        axum::serve(listener, app).await?;
        Ok::<(), anyhow::Error>(())
    })?;

    Ok(())
}

fn reconcile_bootstrap_users(
    db: &Database,
    users: &[config::BootstrapUser],
    argon2_memory_kib: u32,
) -> anyhow::Result<()> {
    for bu in users {
        let username = bu.username.trim();
        if username.len() < 3 || bu.password.len() < 6 {
            warn!(
                "Skipping invalid bootstrap_user '{}' (username >= 3 and password >= 6 required)",
                username
            );
            continue;
        }
        match db.get_user_with_hash_by_username(username)? {
            None => {
                let hash = hash_password_with_memory(&bu.password, argon2_memory_kib)?;
                db.create_user(username, bu.display_name.as_deref(), &hash, bu.is_admin)?;
                info!("Created bootstrap user '{}' from YAML config", username);
            }
            Some((existing, _)) if bu.sync_existing => {
                let hash = hash_password_with_memory(&bu.password, argon2_memory_kib)?;
                db.update_user_profile(&existing.id, bu.display_name.as_deref(), &hash, bu.is_admin)?;
                info!("Synchronized existing user '{}' from YAML config", username);
            }
            Some(_) => {}
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{MediaItem, MediaKind, MediaQuery, UpdateMediaRequest};

    #[test]
    fn test_hardware_detection() {
        let profile = DeviceProfile::detect(std::path::Path::new("."));
        assert!(profile.cpu_cores >= 1);
        assert!(profile.total_ram_mb > 0);
        assert!(profile.tuning.async_workers >= 2);
        assert!(profile.tuning.thumb_concurrency >= 1);
    }

    #[test]
    fn test_db_crud_and_albums() {
        let tmp = std::env::temp_dir().join(format!("lumina_test_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp).unwrap();
        let db = Database::open(&tmp.join("test.db"), 8192).unwrap();

        let item = MediaItem {
            id: "m1".to_string(),
            sha256: "abc123".to_string(),
            filename: "sunset.jpg".to_string(),
            relative_path: "2026/12/sunset.jpg".to_string(),
            mime_type: "image/jpeg".to_string(),
            kind: MediaKind::Photo,
            size_bytes: 1024,
            width: Some(1920),
            height: Some(1080),
            duration_secs: None,
            taken_at: "2026-12-01T12:00:00Z".to_string(),
            created_at: "2026-12-01T12:00:00Z".to_string(),
            camera_make: Some("Google".to_string()),
            camera_model: Some("Pixel 9".to_string()),
            lens: None,
            iso: Some(100),
            aperture: Some("f/1.8".to_string()),
            shutter_speed: Some("1/250 s".to_string()),
            focal_length: Some("24 mm".to_string()),
            gps_lat: None,
            gps_lon: None,
            has_thumb: true,
            is_favorite: false,
            is_trashed: false,
            caption: None,
        };
        db.insert_media(&item).unwrap();

        let fetched = db.get_media("m1").unwrap().unwrap();
        assert_eq!(fetched.filename, "sunset.jpg");

        let updated = db
            .update_media(
                "m1",
                &UpdateMediaRequest {
                    is_favorite: Some(true),
                    is_trashed: None,
                    caption: Some("Golden hour".to_string()),
                },
            )
            .unwrap()
            .unwrap();
        assert!(updated.is_favorite);
        assert_eq!(updated.caption.as_deref(), Some("Golden hour"));

        let album = db.create_album("Vacation", Some("Best shots")).unwrap();
        assert_eq!(db.add_items_to_album(&album.id, &["m1".to_string()]).unwrap(), 1);

        let paged = db
            .list_media(&MediaQuery {
                limit: Some(50),
                offset: Some(0),
                kind: None,
                q: Some("Pixel".to_string()),
                favorite: Some(true),
                trashed: Some(false),
                album_id: Some(album.id.clone()),
            })
            .unwrap();
        assert_eq!(paged.total, 1);
        assert_eq!(paged.items[0].id, "m1");

        let stats = db.get_stats().unwrap();
        assert_eq!(stats.total_photos, 1);
        assert_eq!(stats.total_favorites, 1);
        assert_eq!(stats.total_albums, 1);

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_auth_hashing_and_sessions() {
        let tmp = std::env::temp_dir().join(format!("lumina_auth_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp).unwrap();
        let db = Database::open(&tmp.join("auth.db"), 8192).unwrap();

        assert_eq!(db.user_count().unwrap(), 0);
        let hash = auth::hash_password("super-secret-pass").unwrap();
        assert!(auth::verify_password("super-secret-pass", &hash));
        assert!(!auth::verify_password("wrong-pass", &hash));

        let user = db
            .create_user("alice", Some("Alice"), &hash, true)
            .unwrap();
        assert_eq!(db.user_count().unwrap(), 1);
        assert!(user.is_admin);

        let raw_token = auth::generate_session_token();
        let token_hash = auth::hash_session_token(&raw_token);
        let expires = (chrono::Utc::now() + chrono::Duration::hours(1)).to_rfc3339();
        db.create_session(&token_hash, &user.id, &expires).unwrap();

        let fetched = db.get_user_by_session(&token_hash).unwrap().unwrap();
        assert_eq!(fetched.username, "alice");

        db.delete_session(&token_hash).unwrap();
        assert!(db.get_user_by_session(&token_hash).unwrap().is_none());

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_yaml_config_and_bootstrap_users() {
        let tmp = std::env::temp_dir().join(format!("lumina_cfg_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp).unwrap();
        let cfg_path = tmp.join("config.yaml");
        std::fs::write(
            &cfg_path,
            r#"
server:
  host: "127.0.0.1"
  port: 9090
  max_upload_mb: 2048
storage:
  data_dir: "/tmp/lumina-data"
  media_dir: "/mnt/usb3/lumina-media"
  scan_on_startup: false
runtime:
  thumb_concurrency: 3
  thumb_jpeg_quality: 85
auth:
  session_ttl_hours: 48
  bootstrap_users:
    - username: "operator"
      password: "operator-pass"
      display_name: "Ops User"
      is_admin: true
      sync_existing: true
"#,
        )
        .unwrap();

        let (cfg, loaded_path) = AppConfig::load(Some(&cfg_path)).unwrap();
        assert_eq!(loaded_path.as_deref(), Some(cfg_path.as_path()));
        assert_eq!(cfg.server.port, 9090);
        assert_eq!(
            cfg.storage.resolved_media_dir(),
            PathBuf::from("/mnt/usb3/lumina-media")
        );
        assert!(!cfg.storage.scan_on_startup);

        let profile = DeviceProfile::detect(std::path::Path::new("."));
        let tuned = cfg.apply_runtime_overrides(profile.tuning);
        assert_eq!(tuned.thumb_concurrency, 3);

        let db = Database::open(&tmp.join("cfg.db"), 8192).unwrap();
        reconcile_bootstrap_users(&db, &cfg.auth.bootstrap_users, cfg.auth.argon2_memory_kib)
            .unwrap();
        let (u, hash) = db
            .get_user_with_hash_by_username("operator")
            .unwrap()
            .unwrap();
        assert_eq!(u.display_name.as_deref(), Some("Ops User"));
        assert!(u.is_admin);
        assert!(auth::verify_password("operator-pass", &hash));

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_yaml_config_validation_rejects_bad_inputs() {
        // Unknown field rejected by deny_unknown_fields
        assert!(AppConfig::from_yaml_str("server:\n  unknown_key: true\n").is_err());
        // Invalid IP rejected
        assert!(AppConfig::from_yaml_str("server:\n  host: \"not-an-ip\"\n").is_err());
        // Port 0 rejected
        assert!(AppConfig::from_yaml_str("server:\n  port: 0\n").is_err());
        // Multi-document YAML rejected
        assert!(AppConfig::from_yaml_str("---\nserver:\n  port: 8181\n---\nserver:\n  port: 8282\n").is_err());
        // Out-of-bounds runtime parameter rejected
        assert!(AppConfig::from_yaml_str("runtime:\n  thumb_jpeg_quality: 5\n").is_err());
        // Duplicate bootstrap users rejected
        assert!(AppConfig::from_yaml_str(
            "auth:\n  bootstrap_users:\n    - username: \"Admin\"\n      password: \"secret123\"\n    - username: \"admin\"\n      password: \"secret456\"\n"
        ).is_err());
    }
}
