use lumina_media::hardware::DeviceProfile;
use lumina_media::models::{MediaItem, MediaKind, PublicMediaItem};
use std::path::Path;

#[test]
fn media_kind_round_trips_and_defaults_to_photo() {
    assert_eq!(MediaKind::Photo.as_str(), "photo");
    assert_eq!(MediaKind::Video.as_str(), "video");
    assert_eq!(MediaKind::parse("video"), MediaKind::Video);
    assert_eq!(MediaKind::parse("VIDEO"), MediaKind::Video);
    assert_eq!(MediaKind::parse("photo"), MediaKind::Photo);
    assert_eq!(MediaKind::parse("unknown"), MediaKind::Photo);
}

#[test]
fn public_media_item_redacts_sensitive_fields_in_json() {
    let item = MediaItem {
        id: "id-1".into(),
        sha256: "a".repeat(64),
        filename: "pic.jpg".into(),
        relative_path: "users/u1/2026/01/pic.jpg".into(),
        mime_type: "image/jpeg".into(),
        kind: MediaKind::Photo,
        size_bytes: 512,
        width: Some(800),
        height: Some(600),
        duration_secs: None,
        taken_at: "2026-01-01T00:00:00Z".into(),
        created_at: "2026-01-01T00:00:00Z".into(),
        updated_at: "2026-01-01T00:00:00Z".into(),
        camera_make: Some("Canon".into()),
        camera_model: Some("R5".into()),
        lens: None,
        iso: Some(100),
        aperture: Some("f/2.8".into()),
        shutter_speed: Some("1/100 s".into()),
        focal_length: Some("50 mm".into()),
        gps_lat: Some(37.7749),
        gps_lon: Some(-122.4194),
        has_thumb: true,
        is_favorite: true,
        is_trashed: false,
        caption: Some("Golden Gate".into()),
        owner_id: Some("user-123".into()),
    };

    let public = PublicMediaItem::from(item);
    let val = serde_json::to_value(&public).unwrap();
    assert_eq!(val["id"], "id-1");
    assert_eq!(val["camera_make"], "Canon");
    assert_eq!(val["caption"], "Golden Gate");
    assert!(val.get("gps_lat").is_none());
    assert!(val.get("gps_lon").is_none());
    assert!(val.get("relative_path").is_none());
    assert!(val.get("owner_id").is_none());
    assert!(val.get("sha256").is_none());
}

#[test]
fn device_profile_detect_populates_sane_tuning_bounds() {
    let profile = DeviceProfile::detect(Path::new("."));
    assert!(!profile.arch.is_empty());
    assert!(profile.cpu_cores >= 1);
    assert!(profile.total_ram_mb > 0);
    assert!(profile.tuning.async_workers >= 2);
    assert!(profile.tuning.blocking_workers >= 2);
    assert!(profile.tuning.thumb_concurrency >= 2);
    assert!(profile.tuning.sqlite_cache_kb >= 16_384);
    assert!(profile.tuning.stream_chunk_bytes >= 64 * 1024);
    assert!(profile.tuning.thumb_max_px >= 400);
}
