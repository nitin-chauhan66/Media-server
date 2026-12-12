use super::super::*;

#[tokio::test]
async fn test_quotas_invites_and_album_sharing() {
    use axum::{
        body::Body,
        http::{header, Request, StatusCode},
    };
    use http_body_util::BodyExt;
    use tower::ServiceExt;
    use uuid::Uuid;

    let tmp = std::env::temp_dir().join(format!("lumina_p2_test_{}", Uuid::new_v4()));
    let media_dir = tmp.join("media");
    let thumb_dir = tmp.join("thumbs");
    let temp_dir = tmp.join("tmp");
    std::fs::create_dir_all(&media_dir).unwrap();
    std::fs::create_dir_all(&thumb_dir).unwrap();
    std::fs::create_dir_all(&temp_dir).unwrap();

    let db = Database::open(&tmp.join("test.db"), 4096).unwrap();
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
    let profile = DeviceProfile::detect(&media_dir);
    let state = Arc::new(AppState {
        db: db.clone(),
        media,
        device_profile: profile,
        temp_dir,
        session_ttl_secs: 3600,
        argon2_memory_kib: 4096,
        max_upload_bytes: 16 * 1024 * 1024,
        config_path: None,
        cors_allowed_origins: vec![],
        login_limiter: Arc::new(LoginRateLimiter::default()),
        trusted_proxies: Vec::new(),
        auth_hash_semaphore: Arc::new(tokio::sync::Semaphore::new(2)),
    });
    let app = build_router(state);

    // 1. Setup admin
    let setup_res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/auth/setup")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    r#"{"username":"admin","password":"password123"}"#,
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    let setup_json: serde_json::Value =
        serde_json::from_slice(&setup_res.into_body().collect().await.unwrap().to_bytes()).unwrap();
    let admin_token = setup_json["token"].as_str().unwrap().to_string();

    // 2. Admin creates an invite with a tiny 10-byte quota
    let inv_res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/auth/invites")
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(r#"{"quota_bytes":10,"expires_hours":24}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(inv_res.status(), StatusCode::CREATED);
    let inv_json: serde_json::Value =
        serde_json::from_slice(&inv_res.into_body().collect().await.unwrap().to_bytes()).unwrap();
    let invite_token = inv_json["token"].as_str().unwrap().to_string();

    // 3. Invited user registers
    let reg_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/auth/register")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(format!(
                        r#"{{"token":"{invite_token}","username":"bob","password":"bobpassword","display_name":"Bob"}}"#
                    )))
                    .unwrap(),
            )
            .await
            .unwrap();
    assert_eq!(reg_res.status(), StatusCode::CREATED);
    let reg_json: serde_json::Value =
        serde_json::from_slice(&reg_res.into_body().collect().await.unwrap().to_bytes()).unwrap();
    let bob_token = reg_json["token"].as_str().unwrap().to_string();
    assert_eq!(reg_json["user"]["quota_bytes"], 10);

    // Reusing invite fails
    let reuse_res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/auth/register")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(format!(
                    r#"{{"token":"{invite_token}","username":"bob2","password":"bobpassword"}}"#
                )))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(reuse_res.status(), StatusCode::BAD_REQUEST);

    // 4. Bob's upload exceeds 10-byte quota -> 413 Payload Too Large
    let mut png_bytes = Vec::new();
    {
        let img = image::RgbaImage::from_pixel(32, 32, image::Rgba([255, 0, 0, 255]));
        let enc = image::codecs::png::PngEncoder::new(&mut png_bytes);
        use image::ImageEncoder;
        enc.write_image(img.as_raw(), 32, 32, image::ColorType::Rgba8.into())
            .unwrap();
    }
    let make_upload = |name: &str| {
        let boundary = "----LuminaP2Boundary";
        let mut mp = Vec::new();
        mp.extend_from_slice(
                format!(
                    "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{name}\"\r\nContent-Type: image/png\r\n\r\n"
                )
                .as_bytes(),
            );
        mp.extend_from_slice(&png_bytes);
        mp.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
        (boundary, mp)
    };
    let (b1, mp1) = make_upload("over_quota.png");
    let quota_res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/media/upload")
                .header(header::AUTHORIZATION, format!("Bearer {bob_token}"))
                .header(
                    header::CONTENT_TYPE,
                    format!("multipart/form-data; boundary={b1}"),
                )
                .body(Body::from(mp1))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(quota_res.status(), StatusCode::PAYLOAD_TOO_LARGE);

    // 5. Admin uploads a photo, creates an album, adds photo, shares with Bob + creates public link
    let (b2, mp2) = make_upload("shared.png");
    let up_res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/media/upload")
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .header(
                    header::CONTENT_TYPE,
                    format!("multipart/form-data; boundary={b2}"),
                )
                .body(Body::from(mp2))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(up_res.status(), StatusCode::CREATED);
    let up_json: serde_json::Value =
        serde_json::from_slice(&up_res.into_body().collect().await.unwrap().to_bytes()).unwrap();
    let media_id = up_json["uploaded"][0]["id"].as_str().unwrap().to_string();

    let alb_res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/albums")
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(r#"{"name":"Family Trip"}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    let alb_json: serde_json::Value =
        serde_json::from_slice(&alb_res.into_body().collect().await.unwrap().to_bytes()).unwrap();
    let album_id = alb_json["id"].as_str().unwrap().to_string();

    let _ = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(format!("/api/albums/{album_id}/items"))
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(format!(r#"{{"media_ids":["{media_id}"]}}"#)))
                .unwrap(),
        )
        .await
        .unwrap();

    let share_res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(format!("/api/albums/{album_id}/shares"))
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(r#"{"username":"bob"}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(share_res.status(), StatusCode::CREATED);

    // Bob sees the shared album and can stream its media, but cannot mutate it
    let bob_albums = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri("/api/albums")
                .header(header::AUTHORIZATION, format!("Bearer {bob_token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let bob_albums_json: serde_json::Value =
        serde_json::from_slice(&bob_albums.into_body().collect().await.unwrap().to_bytes())
            .unwrap();
    assert_eq!(bob_albums_json.as_array().unwrap().len(), 1);
    assert_eq!(bob_albums_json[0]["is_shared"], true);

    let bob_album_media = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri(format!("/api/media?album_id={album_id}"))
                .header(header::AUTHORIZATION, format!("Bearer {bob_token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(bob_album_media.status(), StatusCode::OK);
    let bob_am_json: serde_json::Value = serde_json::from_slice(
        &bob_album_media
            .into_body()
            .collect()
            .await
            .unwrap()
            .to_bytes(),
    )
    .unwrap();
    assert_eq!(bob_am_json["total"], 1);

    let bob_patch = app
        .clone()
        .oneshot(
            Request::builder()
                .method("PATCH")
                .uri(format!("/api/media/{media_id}"))
                .header(header::AUTHORIZATION, format!("Bearer {bob_token}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(r#"{"is_favorite":true}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(bob_patch.status(), StatusCode::NOT_FOUND);

    // Public share link works unauthenticated
    let link_res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(format!("/api/albums/{album_id}/share-links"))
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from("{}"))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(link_res.status(), StatusCode::CREATED);
    let link_json: serde_json::Value =
        serde_json::from_slice(&link_res.into_body().collect().await.unwrap().to_bytes()).unwrap();
    let share_token = link_json["token"].as_str().unwrap().to_string();

    let pub_res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri(format!("/api/share/{share_token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(pub_res.status(), StatusCode::OK);
    let pub_json: serde_json::Value =
        serde_json::from_slice(&pub_res.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(pub_json["items"].as_array().unwrap().len(), 1);

    let pub_thumb = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri(format!("/api/share/{share_token}/media/{media_id}/thumb"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(pub_thumb.status(), StatusCode::OK);

    // Shared user MUST NOT see owner's trashed items in shared album
    let _ = app
        .clone()
        .oneshot(
            Request::builder()
                .method("PATCH")
                .uri(format!("/api/media/{media_id}"))
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(r#"{"is_trashed":true}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    let bob_trashed_shared = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri(format!("/api/media?album_id={album_id}&trashed=true"))
                .header(header::AUTHORIZATION, format!("Bearer {bob_token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let bob_ts_json: serde_json::Value = serde_json::from_slice(
        &bob_trashed_shared
            .into_body()
            .collect()
            .await
            .unwrap()
            .to_bytes(),
    )
    .unwrap();
    assert_eq!(bob_ts_json["total"], 0);

    // Changing password revokes other sessions while keeping current session active
    let bob_login2 = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/auth/login")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(r#"{"username":"bob","password":"bobpassword"}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    let bob_login2_json: serde_json::Value =
        serde_json::from_slice(&bob_login2.into_body().collect().await.unwrap().to_bytes())
            .unwrap();
    let bob_token2 = bob_login2_json["token"].as_str().unwrap().to_string();

    let pw_res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/auth/password")
                .header(header::AUTHORIZATION, format!("Bearer {bob_token}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    r#"{"current_password":"bobpassword","new_password":"bobpassword2"}"#,
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(pw_res.status(), StatusCode::OK);

    let cur_me = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri("/api/auth/me")
                .header(header::AUTHORIZATION, format!("Bearer {bob_token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(cur_me.status(), StatusCode::OK);

    let other_me = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri("/api/auth/me")
                .header(header::AUTHORIZATION, format!("Bearer {bob_token2}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(other_me.status(), StatusCode::UNAUTHORIZED);

    let _ = std::fs::remove_dir_all(&tmp);
}

#[tokio::test]
async fn test_admin_controlled_open_registration() {
    use axum::{
        body::Body,
        http::{header, Request, StatusCode},
    };
    use http_body_util::BodyExt;
    use tower::ServiceExt;
    use uuid::Uuid;

    let tmp = std::env::temp_dir().join(format!("lumina_reg_test_{}", Uuid::new_v4()));
    let media_dir = tmp.join("media");
    let thumb_dir = tmp.join("thumbs");
    let temp_dir = tmp.join("tmp");
    std::fs::create_dir_all(&media_dir).unwrap();
    std::fs::create_dir_all(&thumb_dir).unwrap();
    std::fs::create_dir_all(&temp_dir).unwrap();

    let db = Database::open(&tmp.join("test.db"), 4096).unwrap();
    let media =
        MediaEngine::new(db.clone(), media_dir.clone(), thumb_dir, 400, 82, 2, false).unwrap();
    let profile = DeviceProfile::detect(&media_dir);
    let state = Arc::new(AppState {
        db,
        media,
        device_profile: profile,
        temp_dir,
        session_ttl_secs: 3600,
        argon2_memory_kib: 4096,
        max_upload_bytes: 16 * 1024 * 1024,
        config_path: None,
        cors_allowed_origins: vec![],
        login_limiter: Arc::new(LoginRateLimiter::default()),
        trusted_proxies: Vec::new(),
        auth_hash_semaphore: Arc::new(tokio::sync::Semaphore::new(2)),
    });
    let app = build_router(state);

    // Setup admin
    let setup_res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/auth/setup")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    r#"{"username":"admin","password":"password123"}"#,
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    let setup_json: serde_json::Value =
        serde_json::from_slice(&setup_res.into_body().collect().await.unwrap().to_bytes()).unwrap();
    let admin_token = setup_json["token"].as_str().unwrap().to_string();

    // Open registration without token is disabled by default -> 403
    let blocked_res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/auth/register")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    r#"{"username":"alice","password":"alicepassword"}"#,
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(blocked_res.status(), StatusCode::FORBIDDEN);

    // Admin enables open registration
    let enable_res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("PATCH")
                .uri("/api/auth/settings")
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(r#"{"allow_registration":true}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(enable_res.status(), StatusCode::OK);

    // Auth status reflects allow_registration: true
    let status_res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri("/api/auth/status")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let status_json: serde_json::Value =
        serde_json::from_slice(&status_res.into_body().collect().await.unwrap().to_bytes())
            .unwrap();
    assert_eq!(status_json["allow_registration"], true);

    // Open registration without token succeeds -> 201 Created (non-admin)
    let reg_res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/auth/register")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    r#"{"username":"alice","password":"alicepassword","display_name":"Alice"}"#,
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(reg_res.status(), StatusCode::CREATED);
    let reg_json: serde_json::Value =
        serde_json::from_slice(&reg_res.into_body().collect().await.unwrap().to_bytes()).unwrap();
    let alice_token = reg_json["token"].as_str().unwrap().to_string();
    assert_eq!(reg_json["user"]["is_admin"], false);
    assert_eq!(reg_json["user"]["username"], "alice");

    // Non-admin cannot change auth settings -> 403
    let member_toggle = app
        .clone()
        .oneshot(
            Request::builder()
                .method("PATCH")
                .uri("/api/auth/settings")
                .header(header::AUTHORIZATION, format!("Bearer {alice_token}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(r#"{"allow_registration":false}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(member_toggle.status(), StatusCode::FORBIDDEN);

    // Admin disables open registration -> subsequent open registration returns 403
    let disable_res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("PATCH")
                .uri("/api/auth/settings")
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(r#"{"allow_registration":false}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(disable_res.status(), StatusCode::OK);

    let blocked2 = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/auth/register")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    r#"{"username":"charlie","password":"charliepassword"}"#,
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(blocked2.status(), StatusCode::FORBIDDEN);

    let _ = std::fs::remove_dir_all(&tmp);
}

#[tokio::test]
async fn test_security_hardening_regressions() {
    use axum::body::Body;
    use axum::http::{header, Request, StatusCode};
    use http_body_util::BodyExt;
    use tower::ServiceExt;
    use uuid::Uuid;

    let tmp = std::env::temp_dir().join(format!("lumina_sec_{}", Uuid::new_v4()));
    let media_dir = tmp.join("media");
    let thumb_dir = tmp.join("thumbs");
    let temp_dir = tmp.join("tmp");

    let db = Database::open(&tmp.join("sec.db"), 8192).unwrap();
    let media =
        MediaEngine::new(db.clone(), media_dir.clone(), thumb_dir, 200, 80, 2, false).unwrap();

    // 1. Path traversal guard on MediaEngine::original_path
    assert!(media.original_path("../etc/passwd").is_err());
    assert!(media.original_path("/etc/passwd").is_err());
    assert!(media.original_path("").is_err());
    assert!(media.original_path("users/u1/2026/01/pic.jpg").is_ok());

    let profile = DeviceProfile::detect(&media_dir);
    let state = Arc::new(AppState {
        db: db.clone(),
        media: media.clone(),
        device_profile: profile,
        temp_dir,
        session_ttl_secs: 3600,
        argon2_memory_kib: 4096,
        max_upload_bytes: 10 * 1024 * 1024,
        config_path: None,
        cors_allowed_origins: Vec::new(),
        trusted_proxies: Vec::new(),
        login_limiter: Arc::new(LoginRateLimiter::default()),
        auth_hash_semaphore: Arc::new(tokio::sync::Semaphore::new(2)),
    });
    let app = build_router(state);

    // 2. Security headers on responses
    let health_res = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/health")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(health_res.status(), StatusCode::OK);
    assert_eq!(
        health_res.headers().get("x-content-type-options").unwrap(),
        "nosniff"
    );
    assert_eq!(health_res.headers().get("x-frame-options").unwrap(), "DENY");
    assert!(health_res
        .headers()
        .get("content-security-policy")
        .is_some());

    // 3. Setup admin + second user
    let setup_res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/auth/setup")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    r#"{"username":"admin","password":"adminpassword"}"#,
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(setup_res.status(), StatusCode::CREATED);
    let setup_json: serde_json::Value =
        serde_json::from_slice(&setup_res.into_body().collect().await.unwrap().to_bytes()).unwrap();
    let admin_token = setup_json["token"].as_str().unwrap().to_string();
    let admin_id = setup_json["user"]["id"].as_str().unwrap().to_string();

    let other_res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/auth/users")
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(r#"{"username":"bob","password":"bobpassword"}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(other_res.status(), StatusCode::CREATED);
    let other_json: serde_json::Value =
        serde_json::from_slice(&other_res.into_body().collect().await.unwrap().to_bytes()).unwrap();
    let bob_id = other_json["id"].as_str().unwrap().to_string();

    // 4. Rate-limiter cannot be bypassed via spoofed X-Forwarded-For
    for i in 0..10 {
        let res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/auth/login")
                    .header("x-forwarded-for", format!("203.0.113.{i}"))
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(r#"{"username":"admin","password":"wrong"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
    }
    let limited = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/auth/login")
                .header("x-forwarded-for", "198.51.100.99")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(r#"{"username":"admin","password":"wrong"}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(limited.status(), StatusCode::TOO_MANY_REQUESTS);

    // 5. Foreign cover_media_id rejected + public share redacts GPS/paths
    let make_sec_item = |id: &str, filename: &str, owner: String| lumina_media::models::MediaItem {
        id: id.to_string(),
        sha256: format!("{id}_sha"),
        filename: filename.to_string(),
        relative_path: format!("users/{owner}/2026/01/{filename}"),
        mime_type: "image/jpeg".to_string(),
        kind: lumina_media::models::MediaKind::Photo,
        size_bytes: 123,
        width: Some(100),
        height: Some(100),
        duration_secs: None,
        taken_at: "2026-01-01T00:00:00Z".to_string(),
        created_at: "2026-01-01T00:00:00Z".to_string(),
        updated_at: "2026-01-01T00:00:00Z".to_string(),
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
        owner_id: Some(owner),
    };
    let bob_item = make_sec_item("bob_m1", "bob.jpg", bob_id);
    db.insert_media_with_quota(&bob_item, None).unwrap();

    let mut admin_item = make_sec_item("adm_m1", "adm.jpg", admin_id);
    admin_item.gps_lat = Some(37.7749);
    admin_item.gps_lon = Some(-122.4194);
    db.insert_media_with_quota(&admin_item, None).unwrap();

    let album_res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/albums")
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(r#"{"name":"Trip"}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(album_res.status(), StatusCode::CREATED);
    let album_json: serde_json::Value =
        serde_json::from_slice(&album_res.into_body().collect().await.unwrap().to_bytes()).unwrap();
    let album_id = album_json["id"].as_str().unwrap().to_string();

    let bad_cover = app
        .clone()
        .oneshot(
            Request::builder()
                .method("PATCH")
                .uri(format!("/api/albums/{album_id}"))
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(r#"{"cover_media_id":"bob_m1"}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(bad_cover.status(), StatusCode::BAD_REQUEST);

    let add_res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(format!("/api/albums/{album_id}/items"))
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(r#"{"media_ids":["adm_m1"]}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(add_res.status(), StatusCode::OK);

    let link_res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(format!("/api/albums/{album_id}/share-links"))
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(r"{}"))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(link_res.status(), StatusCode::CREATED);
    let link_json: serde_json::Value =
        serde_json::from_slice(&link_res.into_body().collect().await.unwrap().to_bytes()).unwrap();
    let share_tok = link_json["token"].as_str().unwrap();

    let pub_res = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/api/share/{share_tok}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(pub_res.status(), StatusCode::OK);
    let pub_json: serde_json::Value =
        serde_json::from_slice(&pub_res.into_body().collect().await.unwrap().to_bytes()).unwrap();
    let shared_item = &pub_json["items"][0];
    assert!(shared_item.get("gps_lat").is_none());
    assert!(shared_item.get("gps_lon").is_none());
    assert!(shared_item.get("relative_path").is_none());
    assert!(shared_item.get("owner_id").is_none());

    assert!(shared_item.get("sha256").is_none());

    let _ = std::fs::remove_dir_all(&tmp);
}
