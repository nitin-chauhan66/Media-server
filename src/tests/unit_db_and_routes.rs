use axum::{
    body::Body,
    http::{header, Request, StatusCode},
};
use http_body_util::BodyExt;
use lumina_media::db::Database;
use lumina_media::hardware::DeviceProfile;
use lumina_media::media::MediaEngine;
use lumina_media::models::{MediaItem, MediaKind};
use lumina_media::routes::{build_router, AppState, LoginRateLimiter};
use std::sync::Arc;
use tower::ServiceExt;
use uuid::Uuid;

fn sample_item(id: &str, owner_id: &str, size_bytes: i64) -> MediaItem {
    MediaItem {
        id: id.into(),
        sha256: format!("sha_{id}"),
        filename: format!("{id}.jpg"),
        relative_path: format!("users/{owner_id}/2026/01/{id}.jpg"),
        mime_type: "image/jpeg".into(),
        kind: MediaKind::Photo,
        size_bytes,
        width: Some(100),
        height: Some(100),
        duration_secs: None,
        taken_at: "2026-01-01T00:00:00Z".into(),
        created_at: "2026-01-01T00:00:00Z".into(),
        updated_at: "2026-01-01T00:00:00Z".into(),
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
        owner_id: Some(owner_id.into()),
    }
}

#[test]
fn db_insert_media_with_quota_is_atomic_and_enforces_limit() {
    let tmp = std::env::temp_dir().join(format!("lumina_db_q_{}", Uuid::new_v4()));
    let db = Database::open(&tmp.join("q.db"), 4096).unwrap();
    let user = db.create_user("alice", None, "hash", false).unwrap();

    let m1 = sample_item("m1", &user.id, 600);
    let m2 = sample_item("m2", &user.id, 400);
    let m3 = sample_item("m3", &user.id, 1);

    db.insert_media_with_quota(&m1, Some(1000)).unwrap();
    db.insert_media_with_quota(&m2, Some(1000)).unwrap();
    assert!(db.insert_media_with_quota(&m3, Some(1000)).is_err());
    assert_eq!(db.get_user_used_bytes(&user.id).unwrap(), 1000);

    // Reopening existing DB is idempotent
    drop(db);
    let reopened = Database::open(&tmp.join("q.db"), 4096).unwrap();
    assert_eq!(reopened.get_user_used_bytes(&user.id).unwrap(), 1000);

    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn db_invites_enforce_single_use_and_expiry() {
    let tmp = std::env::temp_dir().join(format!("lumina_db_inv_{}", Uuid::new_v4()));
    let db = Database::open(&tmp.join("inv.db"), 4096).unwrap();

    let inv = db
        .create_invite(
            "tok_hash_1",
            "admin",
            false,
            Some(2048),
            "2099-01-01T00:00:00Z",
        )
        .unwrap();
    assert_eq!(db.list_invites().unwrap().len(), 1);

    let redeemed = db
        .redeem_invite_and_create_user("tok_hash_1", "bob", Some("Bob"), "pw_hash")
        .unwrap();
    assert!(redeemed.is_some());
    assert_eq!(redeemed.unwrap().quota_bytes, Some(2048));

    // Second redemption fails (already used)
    assert!(db
        .redeem_invite_and_create_user("tok_hash_1", "bob2", None, "pw_hash")
        .unwrap()
        .is_none());

    // Expired invite fails
    db.create_invite("tok_hash_exp", "admin", false, None, "2000-01-01T00:00:00Z")
        .unwrap();
    assert!(db
        .redeem_invite_and_create_user("tok_hash_exp", "carol", None, "pw_hash")
        .unwrap()
        .is_none());

    assert!(db.delete_invite(&inv.id).unwrap());
    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn login_rate_limiter_blocks_after_threshold_and_resets_on_clear() {
    let limiter = LoginRateLimiter::default();
    let key = "192.0.2.10:alice";
    assert_eq!(limiter.check_limited(key), None);

    for _ in 0..10 {
        limiter.record_failure(key);
    }
    let wait = limiter.check_limited(key).expect("should be rate-limited");
    assert!(wait >= 1);

    limiter.clear(key);
    assert_eq!(limiter.check_limited(key), None);
}

#[tokio::test]
async fn static_pwa_routes_and_range_edge_cases_work() {
    let tmp = std::env::temp_dir().join(format!("lumina_pwa_{}", Uuid::new_v4()));
    let media_dir = tmp.join("media");
    let thumb_dir = tmp.join("thumbs");
    let temp_dir = tmp.join("tmp");
    std::fs::create_dir_all(&media_dir).unwrap();
    std::fs::create_dir_all(&thumb_dir).unwrap();
    std::fs::create_dir_all(&temp_dir).unwrap();

    let db = Database::open(&tmp.join("pwa.db"), 4096).unwrap();
    let media =
        MediaEngine::new(db.clone(), media_dir.clone(), thumb_dir, 200, 80, 2, false).unwrap();
    let profile = DeviceProfile::detect(&tmp);
    let state = Arc::new(AppState {
        db: db.clone(),
        media,
        device_profile: profile,
        temp_dir,
        session_ttl_secs: 3600,
        argon2_memory_kib: 4096,
        max_upload_bytes: 1024 * 1024,
        config_path: None,
        cors_allowed_origins: Vec::new(),
        trusted_proxies: Vec::new(),
        login_limiter: Arc::new(LoginRateLimiter::default()),
        auth_hash_semaphore: Arc::new(tokio::sync::Semaphore::new(2)),
    });
    let app = build_router(state);

    for (uri, expected_ct) in [
        ("/", "text/html"),
        ("/manifest.webmanifest", "application/manifest+json"),
        ("/sw.js", "application/javascript"),
        ("/icons/icon.svg", "image/svg+xml"),
        ("/icons/icon-192.png", "image/png"),
        ("/icons/icon-512.png", "image/png"),
        ("/api/health", "application/json"),
    ] {
        let res = app
            .clone()
            .oneshot(Request::builder().uri(uri).body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK, "GET {uri}");
        let ct = res
            .headers()
            .get(header::CONTENT_TYPE)
            .unwrap()
            .to_str()
            .unwrap();
        assert!(ct.contains(expected_ct), "GET {uri} content-type={ct}");
    }

    // Range edge cases on a media file
    let user = db
        .create_initial_admin("admin", None, "hash")
        .unwrap()
        .unwrap();
    db.create_session("tok_hash", &user.id, "2099-01-01T00:00:00Z")
        .unwrap();
    let raw_tok = {
        let mut h = String::new();
        // Use hash_session_token("raw") directly via auth module
        let _ = &mut h;
        "raw"
    };
    let tok_hash = lumina_media::auth::hash_session_token(raw_tok);
    db.create_session(&tok_hash, &user.id, "2099-01-01T00:00:00Z")
        .unwrap();

    let rel = format!("users/{}/2026/01/data.mp4", user.id);
    let full = media_dir.join(&rel);
    std::fs::create_dir_all(full.parent().unwrap()).unwrap();
    std::fs::write(&full, b"0123456789").unwrap();
    let mut item = sample_item("vid1", &user.id, 10);
    item.relative_path = rel;
    item.mime_type = "video/mp4".into();
    item.kind = MediaKind::Video;
    db.insert_media_with_quota(&item, None).unwrap();

    // Suffix range bytes=-4 -> "6789"
    let suffix_res = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/media/vid1/file")
                .header(header::AUTHORIZATION, "Bearer raw")
                .header(header::RANGE, "bytes=-4")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(suffix_res.status(), StatusCode::PARTIAL_CONTENT);
    let suffix_bytes = suffix_res.into_body().collect().await.unwrap().to_bytes();
    assert_eq!(&suffix_bytes[..], b"6789");

    // Open-ended range bytes=7- -> "789"
    let open_res = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/media/vid1/file")
                .header(header::AUTHORIZATION, "Bearer raw")
                .header(header::RANGE, "bytes=7-")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(open_res.status(), StatusCode::PARTIAL_CONTENT);
    let open_bytes = open_res.into_body().collect().await.unwrap().to_bytes();
    assert_eq!(&open_bytes[..], b"789");

    // Out-of-bounds range -> 416
    let oob_res = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/media/vid1/file")
                .header(header::AUTHORIZATION, "Bearer raw")
                .header(header::RANGE, "bytes=999-")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(oob_res.status(), StatusCode::RANGE_NOT_SATISFIABLE);

    let _ = std::fs::remove_dir_all(&tmp);
}
