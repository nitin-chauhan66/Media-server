use image::{ColorType, ImageEncoder};
use lumina_media::db::Database;
use lumina_media::media::{classify_extension, mime_for_extension, MediaEngine, ThumbSize};
use lumina_media::models::MediaKind;
use std::path::PathBuf;
use uuid::Uuid;

fn tiny_png() -> Vec<u8> {
    let img = image::RgbaImage::from_pixel(8, 6, image::Rgba([20, 140, 220, 255]));
    let mut out = Vec::new();
    image::codecs::png::PngEncoder::new(&mut out)
        .write_image(img.as_raw(), 8, 6, ColorType::Rgba8.into())
        .unwrap();
    out
}

#[test]
fn thumb_size_and_extension_helpers_cover_all_variants() {
    assert_eq!(ThumbSize::parse(Some("sm")), ThumbSize::Sm);
    assert_eq!(ThumbSize::parse(Some("SMALL")), ThumbSize::Sm);
    assert_eq!(ThumbSize::parse(Some("lg")), ThumbSize::Lg);
    assert_eq!(ThumbSize::parse(Some("large")), ThumbSize::Lg);
    assert_eq!(ThumbSize::parse(Some("preview")), ThumbSize::Lg);
    assert_eq!(ThumbSize::parse(Some("md")), ThumbSize::Md);
    assert_eq!(ThumbSize::parse(None), ThumbSize::Md);
    assert_eq!(ThumbSize::Sm.as_str(), "sm");
    assert_eq!(ThumbSize::Md.as_str(), "md");
    assert_eq!(ThumbSize::Lg.as_str(), "lg");

    for ext in ["jpg", "JPEG", "png", "webp", "gif", "bmp", "tif", "tiff"] {
        assert_eq!(classify_extension(ext), Some(MediaKind::Photo));
        assert!(mime_for_extension(ext).starts_with("image/"));
    }
    for ext in ["mp4", "m4v", "mov", "mkv", "webm", "avi"] {
        assert_eq!(classify_extension(ext), Some(MediaKind::Video));
        assert!(mime_for_extension(ext).starts_with("video/"));
    }
    assert_eq!(classify_extension("exe"), None);
    assert_eq!(mime_for_extension("exe"), "application/octet-stream");
}

#[test]
fn original_path_rejects_traversal_and_absolute_paths() {
    let tmp = std::env::temp_dir().join(format!("lumina_path_it_{}", Uuid::new_v4()));
    let db = Database::open(&tmp.join("p.db"), 4096).unwrap();
    let media =
        MediaEngine::new(db, tmp.join("media"), tmp.join("thumbs"), 200, 80, 2, false).unwrap();

    assert!(media.original_path("").is_err());
    assert!(media.original_path("../secret").is_err());
    assert!(media.original_path("users/../../secret").is_err());
    assert!(media.original_path("/etc/passwd").is_err());
    assert!(media.original_path("./users/u1/a.jpg").is_err());
    assert_eq!(
        media.original_path("users/u1/2026/01/a.jpg").unwrap(),
        tmp.join("media").join("users/u1/2026/01/a.jpg")
    );

    let sha = "ab".repeat(32);
    assert!(media
        .thumb_path_for_size(&sha, ThumbSize::Sm)
        .ends_with(PathBuf::from("ab").join(format!("{sha}_sm.jpg"))));
    assert!(media
        .thumb_path(&sha)
        .ends_with(PathBuf::from("ab").join(format!("{sha}.jpg"))));
    assert!(media
        .thumb_path_for_size(&sha, ThumbSize::Lg)
        .ends_with(PathBuf::from("ab").join(format!("{sha}_lg.jpg"))));

    let _ = std::fs::remove_dir_all(&tmp);
}

#[tokio::test]
async fn media_engine_ingest_dedup_thumbs_and_scan_work_end_to_end() {
    let tmp = std::env::temp_dir().join(format!("lumina_eng_it_{}", Uuid::new_v4()));
    let media_dir = tmp.join("media");
    let thumb_dir = tmp.join("thumbs");
    let temp_dir = tmp.join("tmp");
    std::fs::create_dir_all(&temp_dir).unwrap();

    let db = Database::open(&tmp.join("eng.db"), 4096).unwrap();
    let user = db.create_user("alice", None, "hash", false).unwrap();
    let engine =
        MediaEngine::new(db.clone(), media_dir.clone(), thumb_dir, 200, 80, 2, false).unwrap();

    // Unsupported extension rejected
    let bad_tmp = temp_dir.join("bad.exe");
    std::fs::write(&bad_tmp, b"MZ").unwrap();
    assert!(engine
        .ingest_uploaded_file_with_quota(&bad_tmp, "bad.exe", &user.id, None)
        .await
        .is_err());

    // Valid PNG ingested + thumbnails generated for Sm, Md, Lg
    let p1 = temp_dir.join("p1.png");
    std::fs::write(&p1, tiny_png()).unwrap();
    let item = engine
        .ingest_uploaded_file_with_quota(&p1, "hello world?.png", &user.id, Some(100_000))
        .await
        .unwrap();
    assert_eq!(item.filename, "hello_world_.png");
    assert_eq!(item.width, Some(8));
    assert_eq!(item.height, Some(6));
    assert!(item.has_thumb);

    // Concurrent Sm/Lg thumbnail generation hits in-flight dedup cleanly
    let (sm, lg) = tokio::join!(
        engine.ensure_thumbnail_size(&item, ThumbSize::Sm),
        engine.ensure_thumbnail_size(&item, ThumbSize::Lg),
    );
    assert!(sm.unwrap().is_some());
    assert!(lg.unwrap().is_some());

    // Duplicate upload deduplicates and cleans up temp file
    let p2 = temp_dir.join("p2.png");
    std::fs::write(&p2, tiny_png()).unwrap();
    let dup = engine
        .ingest_uploaded_file_with_quota(&p2, "dup.png", &user.id, Some(100_000))
        .await
        .unwrap();
    assert_eq!(dup.id, item.id);
    assert!(!p2.exists());

    // remove_all_thumbs removes all 3 sizes
    engine.remove_all_thumbs(&item.sha256).await;
    assert!(!engine
        .thumb_path_for_size(&item.sha256, ThumbSize::Sm)
        .exists());
    assert!(!engine
        .thumb_path_for_size(&item.sha256, ThumbSize::Md)
        .exists());
    assert!(!engine
        .thumb_path_for_size(&item.sha256, ThumbSize::Lg)
        .exists());

    // scan_directory indexes a new file placed in media_dir/users/<uid>/..., ignoring dotfiles
    let user_subdir = media_dir.join("users").join(&user.id).join("2026/02");
    std::fs::create_dir_all(&user_subdir).unwrap();
    std::fs::write(user_subdir.join(".hidden.png"), tiny_png()).unwrap();
    let mut scan_png = tiny_png();
    scan_png.push(0); // distinct sha256
    std::fs::write(user_subdir.join("scanned.png"), scan_png).unwrap();

    let checked = engine.scan_directory().await.unwrap();
    assert!(checked >= 2);

    let _ = std::fs::remove_dir_all(&tmp);
}
