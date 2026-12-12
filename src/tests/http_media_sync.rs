use super::super::*;

#[tokio::test]
async fn test_http_auth_security_upload_range_and_isolation() {
    use axum::body::Body;
    use axum::http::{header, Request, StatusCode};
    use http_body_util::BodyExt;
    use tower::ServiceExt;

    let tmp = std::env::temp_dir().join(format!("lumina_http_{}", uuid::Uuid::new_v4()));
    let media_dir = tmp.join("library");
    let thumb_dir = tmp.join("thumbs");
    let temp_dir = tmp.join("tmp");
    std::fs::create_dir_all(&media_dir).unwrap();
    std::fs::create_dir_all(&thumb_dir).unwrap();
    std::fs::create_dir_all(&temp_dir).unwrap();

    let db = Database::open(&tmp.join("http.db"), 8192).unwrap();
    let media = MediaEngine::new(db.clone(), media_dir, thumb_dir, 200, 80, 2, false).unwrap();
    let profile = DeviceProfile::detect(&tmp);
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
        login_limiter: Arc::new(LoginRateLimiter::default()),
        trusted_proxies: Vec::new(),
        auth_hash_semaphore: Arc::new(tokio::sync::Semaphore::new(2)),
    });
    let app = build_router(state);

    // 1. Setup admin succeeds once, second setup returns 403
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
    assert_eq!(setup_res.status(), StatusCode::CREATED);
    assert!(setup_res
        .headers()
        .get("access-control-allow-origin")
        .is_none());
    let setup_body = setup_res.into_body().collect().await.unwrap().to_bytes();
    let setup_json: serde_json::Value = serde_json::from_slice(&setup_body).unwrap();
    let admin_token = setup_json["token"].as_str().unwrap().to_string();

    let setup_dup = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/auth/setup")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    r#"{"username":"admin2","password":"password123"}"#,
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(setup_dup.status(), StatusCode::FORBIDDEN);

    // 2. Upload PNG with spoofed text/html Content-Type -> must be stored as image/png + nosniff
    let mut png_bytes = Vec::new();
    {
        let img = image::RgbaImage::from_pixel(4, 4, image::Rgba([255, 0, 0, 255]));
        let enc = image::codecs::png::PngEncoder::new(&mut png_bytes);
        use image::ImageEncoder;
        enc.write_image(img.as_raw(), 4, 4, image::ColorType::Rgba8.into())
            .unwrap();
    }
    let boundary = "----LuminaTestBoundary";
    let mut mp_body = Vec::new();
    mp_body.extend_from_slice(
            format!(
                "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"photo.png\"\r\nContent-Type: text/html\r\n\r\n"
            )
            .as_bytes(),
        );
    mp_body.extend_from_slice(&png_bytes);
    mp_body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());

    let up_res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/media/upload")
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .header(
                    header::CONTENT_TYPE,
                    format!("multipart/form-data; boundary={boundary}"),
                )
                .body(Body::from(mp_body))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(up_res.status(), StatusCode::CREATED);
    let up_json: serde_json::Value =
        serde_json::from_slice(&up_res.into_body().collect().await.unwrap().to_bytes()).unwrap();
    let media_id = up_json["uploaded"][0]["id"].as_str().unwrap().to_string();
    assert_eq!(up_json["uploaded"][0]["mime_type"], "image/png");

    // 3. Range request returns 206 Partial Content with image/png + nosniff
    let file_res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri(format!("/api/media/{media_id}/file"))
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .header(header::RANGE, "bytes=0-7")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(file_res.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(
        file_res.headers().get(header::CONTENT_TYPE).unwrap(),
        "image/png"
    );
    assert_eq!(
        file_res
            .headers()
            .get(header::X_CONTENT_TYPE_OPTIONS)
            .unwrap(),
        "nosniff"
    );

    // 4. Create non-admin user -> isolated from admin's media and blocked from scan
    let create_member = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/auth/users")
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    r#"{"username":"member1","password":"memberpass","is_admin":false}"#,
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(create_member.status(), StatusCode::CREATED);

    let login_member = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/auth/login")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    r#"{"username":"member1","password":"memberpass"}"#,
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(login_member.status(), StatusCode::OK);
    let member_json: serde_json::Value =
        serde_json::from_slice(&login_member.into_body().collect().await.unwrap().to_bytes())
            .unwrap();
    let member_token = member_json["token"].as_str().unwrap().to_string();

    let member_get = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri(format!("/api/media/{media_id}"))
                .header(header::AUTHORIZATION, format!("Bearer {member_token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(member_get.status(), StatusCode::NOT_FOUND);

    let member_scan = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/media/scan")
                .header(header::AUTHORIZATION, format!("Bearer {member_token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(member_scan.status(), StatusCode::FORBIDDEN);

    // 5. Batch trash + empty trash
    let batch_res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/media/batch")
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(format!(
                    r#"{{"media_ids":["{media_id}"],"is_trashed":true}}"#
                )))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(batch_res.status(), StatusCode::OK);

    let empty_res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/media/trash/empty")
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(empty_res.status(), StatusCode::OK);
    let empty_json: serde_json::Value =
        serde_json::from_slice(&empty_res.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(empty_json["deleted_count"], 1);

    // 6. Rate limiting after 10 bad logins
    for _ in 0..10 {
        let bad = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/auth/login")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(
                        r#"{"username":"admin","password":"wrong-password"}"#,
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(bad.status(), StatusCode::UNAUTHORIZED);
    }
    let limited = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/auth/login")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    r#"{"username":"admin","password":"wrong-password"}"#,
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(limited.status(), StatusCode::TOO_MANY_REQUESTS);

    let _ = std::fs::remove_dir_all(&tmp);
}

#[tokio::test]
async fn test_mobile_sync_thumbs_hashes_and_album_patch() {
    use axum::body::Body;
    use axum::http::{header, Request, StatusCode};
    use http_body_util::BodyExt;
    use tower::ServiceExt;

    let tmp = std::env::temp_dir().join(format!("lumina_mobile_{}", uuid::Uuid::new_v4()));
    let media_dir = tmp.join("library");
    let thumb_dir = tmp.join("thumbs");
    let temp_dir = tmp.join("tmp");
    std::fs::create_dir_all(&media_dir).unwrap();
    std::fs::create_dir_all(&thumb_dir).unwrap();
    std::fs::create_dir_all(&temp_dir).unwrap();

    let db = Database::open(&tmp.join("mobile.db"), 8192).unwrap();
    let media = MediaEngine::new(db.clone(), media_dir, thumb_dir, 200, 80, 2, false).unwrap();
    let profile = DeviceProfile::detect(&tmp);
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
        login_limiter: Arc::new(LoginRateLimiter::default()),
        trusted_proxies: Vec::new(),
        auth_hash_semaphore: Arc::new(tokio::sync::Semaphore::new(2)),
    });
    let app = build_router(state);

    // Setup admin + member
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

    let _ = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/auth/users")
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    r#"{"username":"member1","password":"memberpass","is_admin":false}"#,
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    let login_member = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/auth/login")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    r#"{"username":"member1","password":"memberpass"}"#,
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    let member_json: serde_json::Value =
        serde_json::from_slice(&login_member.into_body().collect().await.unwrap().to_bytes())
            .unwrap();
    let member_token = member_json["token"].as_str().unwrap().to_string();

    // Upload a 64x64 PNG as admin
    let mut png_bytes = Vec::new();
    {
        let img = image::RgbaImage::from_pixel(64, 64, image::Rgba([16, 120, 240, 255]));
        let enc = image::codecs::png::PngEncoder::new(&mut png_bytes);
        use image::ImageEncoder;
        enc.write_image(img.as_raw(), 64, 64, image::ColorType::Rgba8.into())
            .unwrap();
    }
    let boundary = "----LuminaMobileBoundary";
    let mut mp_body = Vec::new();
    mp_body.extend_from_slice(
            format!(
                "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"mob.png\"\r\nContent-Type: image/png\r\n\r\n"
            )
            .as_bytes(),
        );
    mp_body.extend_from_slice(&png_bytes);
    mp_body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());

    let up_res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/media/upload")
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .header(
                    header::CONTENT_TYPE,
                    format!("multipart/form-data; boundary={boundary}"),
                )
                .body(Body::from(mp_body))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(up_res.status(), StatusCode::CREATED);
    let up_json: serde_json::Value =
        serde_json::from_slice(&up_res.into_body().collect().await.unwrap().to_bytes()).unwrap();
    let media_id = up_json["uploaded"][0]["id"].as_str().unwrap().to_string();
    let sha256 = up_json["uploaded"][0]["sha256"]
        .as_str()
        .unwrap()
        .to_string();

    // Multi-size thumb (?size=sm) + ETag + 304 Not Modified
    let thumb_res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri(format!("/api/media/{media_id}/thumb?size=sm"))
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(thumb_res.status(), StatusCode::OK);
    let etag = thumb_res
        .headers()
        .get(header::ETAG)
        .unwrap()
        .to_str()
        .unwrap()
        .to_string();
    assert!(etag.contains("-sm"));

    let not_mod = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri(format!("/api/media/{media_id}/thumb?size=sm"))
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .header(header::IF_NONE_MATCH, &etag)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(not_mod.status(), StatusCode::NOT_MODIFIED);

    // Pre-upload hash deduplication check (admin sees it, member does not)
    let admin_hash_res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/media/check-hashes")
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(format!(
                    r#"{{"hashes":["{}","{}"]}}"#,
                    sha256,
                    "0".repeat(64)
                )))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(admin_hash_res.status(), StatusCode::OK);
    let admin_hash_json: serde_json::Value = serde_json::from_slice(
        &admin_hash_res
            .into_body()
            .collect()
            .await
            .unwrap()
            .to_bytes(),
    )
    .unwrap();
    assert_eq!(admin_hash_json["existing"].as_array().unwrap().len(), 1);

    let member_hash_res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/media/check-hashes")
                .header(header::AUTHORIZATION, format!("Bearer {member_token}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(format!(r#"{{"hashes":["{sha256}"]}}"#)))
                .unwrap(),
        )
        .await
        .unwrap();
    let member_hash_json: serde_json::Value = serde_json::from_slice(
        &member_hash_res
            .into_body()
            .collect()
            .await
            .unwrap()
            .to_bytes(),
    )
    .unwrap();
    assert_eq!(member_hash_json["existing"].as_array().unwrap().len(), 0);

    // Timeline buckets & incremental sync
    let buckets_res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri("/api/media/buckets")
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(buckets_res.status(), StatusCode::OK);
    let buckets_json: serde_json::Value =
        serde_json::from_slice(&buckets_res.into_body().collect().await.unwrap().to_bytes())
            .unwrap();
    assert_eq!(buckets_json["buckets"][0]["count"], 1);

    let sync1_res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri("/api/media/sync")
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(sync1_res.status(), StatusCode::OK);
    let sync1_json: serde_json::Value =
        serde_json::from_slice(&sync1_res.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(sync1_json["items"].as_array().unwrap().len(), 1);
    let sync_cursor = sync1_json["server_time"].as_str().unwrap().to_string();

    // Album creation + PATCH rename
    let album_res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/albums")
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(r#"{"name":"Draft"}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    let album_json: serde_json::Value =
        serde_json::from_slice(&album_res.into_body().collect().await.unwrap().to_bytes()).unwrap();
    let album_id = album_json["id"].as_str().unwrap().to_string();

    let patch_album_res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("PATCH")
                .uri(format!("/api/albums/{album_id}"))
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(r#"{"name":"Vacation 2026"}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(patch_album_res.status(), StatusCode::OK);
    let patch_album_json: serde_json::Value = serde_json::from_slice(
        &patch_album_res
            .into_body()
            .collect()
            .await
            .unwrap()
            .to_bytes(),
    )
    .unwrap();
    assert_eq!(patch_album_json["name"], "Vacation 2026");

    // Delete media and verify incremental sync reports deleted_ids
    let del_res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("DELETE")
                .uri(format!("/api/media/{media_id}"))
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(del_res.status(), StatusCode::OK);

    let sync2_res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri(format!("/api/media/sync?updated_after={sync_cursor}"))
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(sync2_res.status(), StatusCode::OK);
    let sync2_json: serde_json::Value =
        serde_json::from_slice(&sync2_res.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(sync2_json["deleted_ids"][0], media_id);

    let _ = std::fs::remove_dir_all(&tmp);
}

#[tokio::test]
async fn test_strict_multiuser_isolation_and_duplicate_sha256() {
    use axum::{
        body::Body,
        http::{header, Request, StatusCode},
    };
    use http_body_util::BodyExt;
    use tower::ServiceExt;
    use uuid::Uuid;

    let tmp = std::env::temp_dir().join(format!("lumina_iso_test_{}", Uuid::new_v4()));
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
        media: media.clone(),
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
    let admin_id = setup_json["user"]["id"].as_str().unwrap().to_string();

    // Create member1
    let create_res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/auth/users")
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    r#"{"username":"member1","password":"memberpass","is_admin":false}"#,
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(create_res.status(), StatusCode::CREATED);
    let member_user: serde_json::Value =
        serde_json::from_slice(&create_res.into_body().collect().await.unwrap().to_bytes())
            .unwrap();
    let member_id = member_user["id"].as_str().unwrap().to_string();

    let login_res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/auth/login")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    r#"{"username":"member1","password":"memberpass"}"#,
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    let login_json: serde_json::Value =
        serde_json::from_slice(&login_res.into_body().collect().await.unwrap().to_bytes()).unwrap();
    let member_token = login_json["token"].as_str().unwrap().to_string();

    // Build 64x64 PNG
    let mut png_bytes = Vec::new();
    {
        let img = image::RgbaImage::from_pixel(64, 64, image::Rgba([20, 180, 90, 255]));
        let enc = image::codecs::png::PngEncoder::new(&mut png_bytes);
        use image::ImageEncoder;
        enc.write_image(img.as_raw(), 64, 64, image::ColorType::Rgba8.into())
            .unwrap();
    }
    let make_upload_body = |name: &str| {
        let boundary = "----LuminaIsoBoundary";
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

    // Member uploads PNG
    let (b1, mp1) = make_upload_body("member.png");
    let up1 = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/media/upload")
                .header(header::AUTHORIZATION, format!("Bearer {member_token}"))
                .header(
                    header::CONTENT_TYPE,
                    format!("multipart/form-data; boundary={b1}"),
                )
                .body(Body::from(mp1))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(up1.status(), StatusCode::CREATED);
    let up1_json: serde_json::Value =
        serde_json::from_slice(&up1.into_body().collect().await.unwrap().to_bytes()).unwrap();
    let m_media_id = up1_json["uploaded"][0]["id"].as_str().unwrap().to_string();
    let m_rel = up1_json["uploaded"][0]["relative_path"]
        .as_str()
        .unwrap()
        .to_string();
    let sha256 = up1_json["uploaded"][0]["sha256"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(m_rel.starts_with(&format!("users/{member_id}/")));

    // Admin MUST NOT see member's media
    let admin_list = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri("/api/media")
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let admin_list_json: serde_json::Value =
        serde_json::from_slice(&admin_list.into_body().collect().await.unwrap().to_bytes())
            .unwrap();
    assert_eq!(admin_list_json["total"], 0);

    let admin_get_member = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri(format!("/api/media/{m_media_id}"))
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(admin_get_member.status(), StatusCode::NOT_FOUND);

    // Admin uploads the exact same SHA-256 PNG -> gets own independent MediaItem
    let (b2, mp2) = make_upload_body("admin.png");
    let up2 = app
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
    assert_eq!(up2.status(), StatusCode::CREATED);
    let up2_json: serde_json::Value =
        serde_json::from_slice(&up2.into_body().collect().await.unwrap().to_bytes()).unwrap();
    let a_media_id = up2_json["uploaded"][0]["id"].as_str().unwrap().to_string();
    let a_rel = up2_json["uploaded"][0]["relative_path"]
        .as_str()
        .unwrap()
        .to_string();
    assert_ne!(a_media_id, m_media_id);
    assert!(a_rel.starts_with(&format!("users/{admin_id}/")));

    // Member deletes their copy -> shared thumbnail must remain for admin
    let del_m = app
        .clone()
        .oneshot(
            Request::builder()
                .method("DELETE")
                .uri(format!("/api/media/{m_media_id}"))
                .header(header::AUTHORIZATION, format!("Bearer {member_token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(del_m.status(), StatusCode::OK);
    assert!(!media_dir.join(&m_rel).exists());
    assert!(media_dir.join(&a_rel).exists());
    assert!(media.thumb_path(&sha256).exists());

    // Admin deletes last copy -> now thumbnail is removed
    let del_a = app
        .clone()
        .oneshot(
            Request::builder()
                .method("DELETE")
                .uri(format!("/api/media/{a_media_id}"))
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(del_a.status(), StatusCode::OK);
    assert!(!media.thumb_path(&sha256).exists());

    // User lifecycle: PATCH & DELETE
    let patch_u = app
        .clone()
        .oneshot(
            Request::builder()
                .method("PATCH")
                .uri(format!("/api/auth/users/{member_id}"))
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    r#"{"display_name":"Member One","is_admin":true}"#,
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(patch_u.status(), StatusCode::OK);
    let patch_u_json: serde_json::Value =
        serde_json::from_slice(&patch_u.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(patch_u_json["display_name"], "Member One");
    assert_eq!(patch_u_json["is_admin"], true);

    // Old member session token was revoked on role change
    let old_me = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri("/api/auth/me")
                .header(header::AUTHORIZATION, format!("Bearer {member_token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(old_me.status(), StatusCode::UNAUTHORIZED);

    // Admin cannot delete self
    let del_self = app
        .clone()
        .oneshot(
            Request::builder()
                .method("DELETE")
                .uri(format!("/api/auth/users/{admin_id}"))
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(del_self.status(), StatusCode::BAD_REQUEST);

    // Admin deletes member1
    let del_u = app
        .clone()
        .oneshot(
            Request::builder()
                .method("DELETE")
                .uri(format!("/api/auth/users/{member_id}"))
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(del_u.status(), StatusCode::OK);
    assert!(!media_dir.join("users").join(&member_id).exists());

    let _ = std::fs::remove_dir_all(&tmp);
}
