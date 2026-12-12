use lumina_media::config::{AppConfig, StorageConfig};
use lumina_media::hardware::DeviceProfile;
use std::path::{Path, PathBuf};

#[test]
fn storage_config_resolves_defaults_and_overrides() {
    let default_cfg = StorageConfig {
        data_dir: PathBuf::from("/var/lib/lumina"),
        media_dir: None,
        thumb_dir: None,
        temp_dir: None,
        scan_on_startup: true,
    };
    assert_eq!(
        default_cfg.resolved_media_dir(),
        PathBuf::from("/var/lib/lumina/library")
    );
    assert_eq!(
        default_cfg.resolved_thumb_dir(),
        PathBuf::from("/var/lib/lumina/thumbs")
    );
    assert_eq!(
        default_cfg.resolved_temp_dir(),
        PathBuf::from("/var/lib/lumina/tmp")
    );

    let custom_cfg = StorageConfig {
        data_dir: PathBuf::from("/var/lib/lumina"),
        media_dir: Some(PathBuf::from("/mnt/usb/media")),
        thumb_dir: Some(PathBuf::from("/mnt/ssd/thumbs")),
        temp_dir: Some(PathBuf::from("/tmp/lumina")),
        scan_on_startup: false,
    };
    assert_eq!(
        custom_cfg.resolved_media_dir(),
        PathBuf::from("/mnt/usb/media")
    );
    assert_eq!(
        custom_cfg.resolved_thumb_dir(),
        PathBuf::from("/mnt/ssd/thumbs")
    );
    assert_eq!(custom_cfg.resolved_temp_dir(), PathBuf::from("/tmp/lumina"));
}

#[test]
fn yaml_parser_rejects_oversized_multidoc_and_unknown_fields() {
    let empty_cfg = AppConfig::from_yaml_str("").expect("empty YAML uses defaults");
    assert_eq!(empty_cfg.server.port, 8181);

    let oversized = "a".repeat(1024 * 1024 + 1);
    assert!(AppConfig::from_yaml_str(&oversized).is_err());

    let multidoc = "server:\n  port: 8181\n---\nserver:\n  port: 8282\n";
    assert!(AppConfig::from_yaml_str(multidoc).is_err());

    let unknown = "server:\n  unknown_key: true\n";
    assert!(AppConfig::from_yaml_str(unknown).is_err());
}

#[test]
fn config_validation_covers_all_runtime_cors_proxy_and_auth_bounds() {
    let bad_cases = [
        "server:\n  port: 0\n",
        "server:\n  max_upload_mb: 0\n",
        "server:\n  max_upload_mb: 70000\n",
        "server:\n  cors_allowed_origins:\n    - ftp://bad.example\n",
        "server:\n  trusted_proxies:\n    - not-an-ip\n",
        "storage:\n  data_dir: \"   \"\n",
        "runtime:\n  async_workers: 0\n",
        "runtime:\n  async_workers: 65\n",
        "runtime:\n  blocking_workers: 0\n",
        "runtime:\n  thumb_concurrency: 33\n",
        "runtime:\n  sqlite_cache_kb: 512\n",
        "runtime:\n  stream_chunk_bytes: 1024\n",
        "runtime:\n  thumb_max_px: 32\n",
        "auth:\n  session_ttl_hours: 0\n",
        "auth:\n  argon2_memory_kib: 1024\n",
        "auth:\n  bootstrap_users:\n    - username: \"ab\\n\"\n      password: \"secret123\"\n",
    ];
    for yaml in bad_cases {
        assert!(
            AppConfig::from_yaml_str(yaml).is_err(),
            "expected validation error for:\n{yaml}"
        );
    }

    let valid = AppConfig::from_yaml_str(
        "server:\n  cors_allowed_origins:\n    - https://photos.example.com\n  trusted_proxies:\n    - 127.0.0.1\nruntime:\n  async_workers: 4\n  blocking_workers: 4\n  thumb_concurrency: 2\n  sqlite_cache_kb: 8192\n  stream_chunk_bytes: 65536\n  thumb_max_px: 400\n  thumb_jpeg_quality: 85\n",
    )
    .expect("valid config should pass");
    assert_eq!(valid.server.trusted_proxies, vec!["127.0.0.1"]);
}

#[test]
fn apply_runtime_overrides_updates_fields_and_tier_label() {
    let base = DeviceProfile::detect(Path::new(".")).tuning;
    let default_cfg = AppConfig::default();
    let unchanged = default_cfg.apply_runtime_overrides(base.clone());
    assert_eq!(unchanged.tier, base.tier);

    let override_cfg = AppConfig::from_yaml_str(
        "runtime:\n  async_workers: 3\n  blocking_workers: 5\n  thumb_concurrency: 2\n  sqlite_cache_kb: 32768\n  stream_chunk_bytes: 131072\n  thumb_max_px: 512\n",
    )
    .unwrap();
    let applied = override_cfg.apply_runtime_overrides(base);
    assert_eq!(applied.async_workers, 3);
    assert_eq!(applied.blocking_workers, 5);
    assert_eq!(applied.thumb_concurrency, 2);
    assert_eq!(applied.sqlite_cache_kb, 32_768);
    assert_eq!(applied.stream_chunk_bytes, 131_072);
    assert_eq!(applied.thumb_max_px, 512);
    assert!(applied.tier.ends_with("+ YAML overrides"));
}

#[test]
fn config_load_missing_explicit_file_fails_and_valid_file_succeeds() {
    let missing = std::env::temp_dir().join("lumina_nonexistent_cfg_12345.yaml");
    assert!(AppConfig::load(Some(&missing)).is_err());

    let tmp_cfg = std::env::temp_dir().join(format!("lumina_cfg_{}.yaml", uuid::Uuid::new_v4()));
    std::fs::write(&tmp_cfg, "server:\n  port: 9090\n").unwrap();
    let (loaded, path) = AppConfig::load(Some(&tmp_cfg)).unwrap();
    assert_eq!(loaded.server.port, 9090);
    assert_eq!(path.as_deref(), Some(tmp_cfg.as_path()));
    let _ = std::fs::remove_file(&tmp_cfg);
}
