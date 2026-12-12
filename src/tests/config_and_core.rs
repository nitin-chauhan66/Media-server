use super::super::*;
use lumina_media::models::{MediaItem, MediaKind, MediaQuery, UpdateMediaRequest};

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

    let admin = db
        .create_initial_admin("admin", Some("Admin"), "hash1")
        .unwrap()
        .unwrap();
    let member = db.create_user("bob", Some("Bob"), "hash2", false).unwrap();

    let item = MediaItem {
        id: "m1".to_string(),
        sha256: "abc123".to_string(),
        filename: "sunset_100%.jpg".to_string(),
        relative_path: "2026/12/sunset.jpg".to_string(),
        mime_type: "image/jpeg".to_string(),
        kind: MediaKind::Photo,
        size_bytes: 1024,
        width: Some(1920),
        height: Some(1080),
        duration_secs: None,
        taken_at: "2026-12-01T12:00:00Z".to_string(),
        created_at: "2026-12-01T12:00:00Z".to_string(),
        updated_at: "2026-12-01T12:00:00Z".to_string(),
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
        owner_id: Some(admin.id.clone()),
    };
    db.insert_media_with_quota(&item, None).unwrap();

    let fetched = db.get_media_for_user("m1", &admin).unwrap().unwrap();
    assert_eq!(fetched.filename, "sunset_100%.jpg");

    // Non-admin member cannot read/modify admin's private item
    assert!(db.get_media_for_user("m1", &member).unwrap().is_none());
    assert!(!db.delete_media_for_user("m1", &member).unwrap());

    let updated = db
        .update_media_for_user(
            "m1",
            &UpdateMediaRequest {
                is_favorite: Some(true),
                is_trashed: None,
                caption: Some("Golden hour".to_string()),
            },
            &admin,
        )
        .unwrap()
        .unwrap();
    assert!(updated.is_favorite);
    assert_eq!(updated.caption.as_deref(), Some("Golden hour"));

    let album = db
        .create_album_for_user("Vacation", Some("Best shots"), &admin.id)
        .unwrap();
    assert_eq!(
        db.add_items_to_album_for_user(&album.id, &["m1".to_string()], &admin)
            .unwrap(),
        Some(1)
    );

    // Escaped LIKE query matches literal `%`
    let paged = db
        .list_media_for_user(
            &MediaQuery {
                limit: Some(50),
                offset: Some(0),
                kind: None,
                q: Some("100%".to_string()),
                favorite: Some(true),
                trashed: Some(false),
                album_id: Some(album.id),
            },
            &admin,
        )
        .unwrap();
    assert_eq!(paged.total, 1);
    assert_eq!(paged.items[0].id, "m1");

    // Literal `%` should not match arbitrary filenames
    let no_match = db
        .list_media_for_user(
            &MediaQuery {
                limit: Some(50),
                offset: Some(0),
                kind: None,
                q: Some("999%".to_string()),
                favorite: None,
                trashed: None,
                album_id: None,
            },
            &admin,
        )
        .unwrap();
    assert_eq!(no_match.total, 0);

    let stats = db.get_stats_for_user(&admin).unwrap();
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
    let hash = auth::hash_password_with_memory("super-secret-pass", 16 * 1024).unwrap();
    assert!(auth::verify_password("super-secret-pass", &hash));
    assert!(!auth::verify_password("wrong-pass", &hash));

    let user = db.create_user("alice", Some("Alice"), &hash, true).unwrap();
    assert_eq!(db.user_count().unwrap(), 1);
    assert!(user.is_admin);

    let raw_token = auth::generate_session_token();
    let token_hash = auth::hash_session_token(&raw_token);
    let expires = (jiff::Timestamp::now() + jiff::SignedDuration::from_hours(1)).to_string();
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
    reconcile_bootstrap_users(&db, &cfg.auth.bootstrap_users, cfg.auth.argon2_memory_kib).unwrap();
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
    assert!(
        AppConfig::from_yaml_str("---\nserver:\n  port: 8181\n---\nserver:\n  port: 8282\n")
            .is_err()
    );
    // Out-of-bounds runtime parameter rejected
    assert!(AppConfig::from_yaml_str("runtime:\n  thumb_jpeg_quality: 5\n").is_err());
    // Duplicate bootstrap users rejected
    assert!(AppConfig::from_yaml_str(
            "auth:\n  bootstrap_users:\n    - username: \"Admin\"\n      password: \"secret123\"\n    - username: \"admin\"\n      password: \"secret456\"\n"
        ).is_err());
}

#[test]
fn test_legacy_single_user_dir_migration() {
    use uuid::Uuid;

    let tmp = std::env::temp_dir().join(format!("lumina_mig_test_{}", Uuid::new_v4()));
    let media_dir = tmp.join("media");
    let thumb_dir = tmp.join("thumbs");
    let temp_dir = tmp.join("tmp");
    std::fs::create_dir_all(media_dir.join("2025/12")).unwrap();
    std::fs::create_dir_all(&thumb_dir).unwrap();
    std::fs::create_dir_all(&temp_dir).unwrap();
    std::fs::write(media_dir.join("2025/12/legacy.jpg"), b"fakejpg").unwrap();

    let db = Database::open(&tmp.join("test.db"), 4096).unwrap();
    let hash = auth::hash_password_with_memory("password123", 16 * 1024).unwrap();
    let admin = db
        .create_initial_admin("admin", Some("Admin"), &hash)
        .unwrap()
        .unwrap();

    db.insert_media_with_quota(
        &lumina_media::models::MediaItem {
            id: "legacy-1".into(),
            sha256: "b".repeat(64),
            filename: "legacy.jpg".into(),
            relative_path: "2025/12/legacy.jpg".into(),
            mime_type: "image/jpeg".into(),
            kind: lumina_media::models::MediaKind::Photo,
            size_bytes: 7,
            width: Some(10),
            height: Some(10),
            duration_secs: None,
            taken_at: "2025-12-01T00:00:00Z".into(),
            created_at: "2025-12-01T00:00:00Z".into(),
            updated_at: "2025-12-01T00:00:00Z".into(),
            camera_make: None,
            camera_model: None,
            lens: None,
            iso: None,
            aperture: None,
            shutter_speed: None,
            focal_length: None,
            gps_lat: None,
            gps_lon: None,
            has_thumb: false,
            is_favorite: false,
            is_trashed: false,
            caption: None,
            owner_id: None,
        },
        None,
    )
    .unwrap();

    let media = MediaEngine::new(
        db.clone(),
        media_dir.clone(),
        thumb_dir.clone(),
        400,
        82,
        2,
        false,
    )
    .unwrap();

    let moved1 = media
        .migrate_legacy_media_dir(&thumb_dir, &temp_dir)
        .unwrap();
    assert_eq!(moved1, 1);

    // Idempotent second run
    let moved2 = media
        .migrate_legacy_media_dir(&thumb_dir, &temp_dir)
        .unwrap();
    assert_eq!(moved2, 0);

    let expected_rel = format!("users/{}/2025/12/legacy.jpg", admin.id);
    assert!(!media_dir.join("2025").exists());
    assert!(media_dir.join(&expected_rel).exists());

    let item = db.get_media_for_user("legacy-1", &admin).unwrap().unwrap();
    assert_eq!(item.relative_path, expected_rel);
    assert_eq!(item.owner_id.as_deref(), Some(admin.id.as_str()));

    let _ = std::fs::remove_dir_all(&tmp);
}
