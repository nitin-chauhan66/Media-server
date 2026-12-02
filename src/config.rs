use crate::hardware::RuntimeTuning;
use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::net::IpAddr;
use std::path::{Path, PathBuf};

const MAX_CONFIG_BYTES: u64 = 1024 * 1024; // 1 MiB safety limit for YAML config

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct AppConfig {
    pub server: ServerConfig,
    pub storage: StorageConfig,
    pub runtime: RuntimeOverrides,
    pub auth: AuthConfig,
}

impl Default for AppConfig {
    fn default() -> Self {
        Self {
            server: ServerConfig::default(),
            storage: StorageConfig::default(),
            runtime: RuntimeOverrides::default(),
            auth: AuthConfig::default(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct ServerConfig {
    pub host: String,
    pub port: u16,
    /// Maximum upload request body size in MiB (1..=65536)
    pub max_upload_mb: usize,
    /// Optional CORS allowed origins (empty = same-origin only, no wildcard CORS)
    pub cors_allowed_origins: Vec<String>,
}

impl Default for ServerConfig {
    fn default() -> Self {
        Self {
            host: "127.0.0.1".to_string(),
            port: 8181,
            max_upload_mb: 4096,
            cors_allowed_origins: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct StorageConfig {
    /// Directory for SQLite DB, thumbnails, and temporary upload staging
    pub data_dir: PathBuf,
    /// Optional separate directory for original photos/videos (e.g. /mnt/usb3/lumina-media)
    pub media_dir: Option<PathBuf>,
    /// Optional override for thumbnail cache directory
    pub thumb_dir: Option<PathBuf>,
    /// Optional override for temp upload directory
    pub temp_dir: Option<PathBuf>,
    /// Automatically scan media_dir for unindexed files when the server starts
    pub scan_on_startup: bool,
}

impl Default for StorageConfig {
    fn default() -> Self {
        Self {
            data_dir: PathBuf::from("./data"),
            media_dir: None,
            thumb_dir: None,
            temp_dir: None,
            scan_on_startup: true,
        }
    }
}

impl StorageConfig {
    pub fn resolved_media_dir(&self) -> PathBuf {
        self.media_dir
            .clone()
            .unwrap_or_else(|| self.data_dir.join("library"))
    }

    pub fn resolved_thumb_dir(&self) -> PathBuf {
        self.thumb_dir
            .clone()
            .unwrap_or_else(|| self.data_dir.join("thumbs"))
    }

    pub fn resolved_temp_dir(&self) -> PathBuf {
        self.temp_dir
            .clone()
            .unwrap_or_else(|| self.data_dir.join("tmp"))
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct RuntimeOverrides {
    /// Override auto-detected Tokio async worker threads (1..=64)
    pub async_workers: Option<usize>,
    /// Override auto-detected Tokio blocking pool cap (1..=64)
    pub blocking_workers: Option<usize>,
    /// Override max concurrent thumbnail/EXIF decode jobs (1..=32)
    pub thumb_concurrency: Option<usize>,
    /// Override SQLite page cache size in KiB (1024..=2097152)
    pub sqlite_cache_kb: Option<i64>,
    /// Override HTTP Range stream chunk size in bytes (4096..=16777216)
    pub stream_chunk_bytes: Option<usize>,
    /// Override max thumbnail edge size in pixels (64..=2048)
    pub thumb_max_px: Option<u32>,
    /// JPEG quality (10..=100) for generated thumbnails
    pub thumb_jpeg_quality: Option<u8>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct AuthConfig {
    /// Session cookie/token lifetime in hours (1..=8760)
    pub session_ttl_hours: i64,
    /// Argon2id memory cost in KiB (4096..=1048576, default 16384 = 16 MiB)
    pub argon2_memory_kib: u32,
    /// Optional declarative user profiles to ensure exist on startup
    pub bootstrap_users: Vec<BootstrapUser>,
}

impl Default for AuthConfig {
    fn default() -> Self {
        Self {
            session_ttl_hours: 7 * 24,
            argon2_memory_kib: 16 * 1024,
            bootstrap_users: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BootstrapUser {
    pub username: String,
    pub password: String,
    #[serde(default)]
    pub display_name: Option<String>,
    #[serde(default)]
    pub is_admin: bool,
    /// If true, updates the user's password/display_name when the username already exists
    #[serde(default)]
    pub sync_existing: bool,
}

impl AppConfig {
    /// Parse a single-document YAML string safely (pure-Rust parser, unknown fields denied) and validate.
    pub fn from_yaml_str(raw: &str) -> Result<Self> {
        if raw.len() as u64 > MAX_CONFIG_BYTES {
            bail!("YAML configuration exceeds {} bytes limit", MAX_CONFIG_BYTES);
        }

        let docs = serde_yaml_rust2::Deserializer::from_str_documents(raw)
            .map_err(|e| anyhow::anyhow!("Invalid YAML syntax: {}", e))?;

        if docs.len() > 1 {
            bail!(
                "Expected a single YAML document, found {} documents",
                docs.len()
            );
        }

        let cfg = match docs.into_iter().next() {
            Some(de) => AppConfig::deserialize(de)
                .map_err(|e| anyhow::anyhow!("YAML schema error: {}", e))?,
            None => AppConfig::default(),
        };

        cfg.validate()?;
        Ok(cfg)
    }

    /// Load config from explicit path, or `./config.yaml` / `./config.yml` if present, else defaults.
    pub fn load(explicit_path: Option<&Path>) -> Result<(Self, Option<PathBuf>)> {
        let candidate = match explicit_path {
            Some(p) => {
                if !p.exists() {
                    bail!("Config file not found: {}", p.display());
                }
                Some(p.to_path_buf())
            }
            None => {
                let yaml = PathBuf::from("config.yaml");
                let yml = PathBuf::from("config.yml");
                if yaml.exists() {
                    Some(yaml)
                } else if yml.exists() {
                    Some(yml)
                } else {
                    None
                }
            }
        };

        match candidate {
            Some(path) => {
                let meta = std::fs::metadata(&path)
                    .with_context(|| format!("Failed to stat config file {}", path.display()))?;
                if meta.len() > MAX_CONFIG_BYTES {
                    bail!(
                        "Config file {} ({} bytes) exceeds {} byte limit",
                        path.display(),
                        meta.len(),
                        MAX_CONFIG_BYTES
                    );
                }
                let raw = std::fs::read_to_string(&path)
                    .with_context(|| format!("Failed to read config file {}", path.display()))?;
                let cfg = Self::from_yaml_str(&raw)
                    .with_context(|| format!("Validation failed for {}", path.display()))?;
                Ok((cfg, Some(path)))
            }
            None => {
                let cfg = AppConfig::default();
                cfg.validate()?;
                Ok((cfg, None))
            }
        }
    }

    /// Validate all configuration values and constraints.
    pub fn validate(&self) -> Result<()> {
        // Server validation
        self.server
            .host
            .parse::<IpAddr>()
            .with_context(|| format!("server.host '{}' is not a valid IP address", self.server.host))?;
        if self.server.port == 0 {
            bail!("server.port must be between 1 and 65535");
        }
        if !(1..=65_536).contains(&self.server.max_upload_mb) {
            bail!("server.max_upload_mb must be between 1 and 65536");
        }
        for origin in &self.server.cors_allowed_origins {
            let trimmed = origin.trim();
            if !(trimmed.starts_with("http://") || trimmed.starts_with("https://")) {
                bail!(
                    "server.cors_allowed_origins entry '{}' must start with http:// or https://",
                    origin
                );
            }
        }

        // Storage path validation
        validate_path("storage.data_dir", &self.storage.data_dir)?;
        if let Some(ref p) = self.storage.media_dir {
            validate_path("storage.media_dir", p)?;
        }
        if let Some(ref p) = self.storage.thumb_dir {
            validate_path("storage.thumb_dir", p)?;
        }
        if let Some(ref p) = self.storage.temp_dir {
            validate_path("storage.temp_dir", p)?;
        }

        // Runtime tuning validation
        if let Some(v) = self.runtime.async_workers {
            if !(1..=64).contains(&v) {
                bail!("runtime.async_workers must be between 1 and 64");
            }
        }
        if let Some(v) = self.runtime.blocking_workers {
            if !(1..=64).contains(&v) {
                bail!("runtime.blocking_workers must be between 1 and 64");
            }
        }
        if let Some(v) = self.runtime.thumb_concurrency {
            if !(1..=32).contains(&v) {
                bail!("runtime.thumb_concurrency must be between 1 and 32");
            }
        }
        if let Some(v) = self.runtime.sqlite_cache_kb {
            if !(1024..=2_097_152).contains(&v) {
                bail!("runtime.sqlite_cache_kb must be between 1024 and 2097152");
            }
        }
        if let Some(v) = self.runtime.stream_chunk_bytes {
            if !(4096..=16_777_216).contains(&v) {
                bail!("runtime.stream_chunk_bytes must be between 4096 and 16777216");
            }
        }
        if let Some(v) = self.runtime.thumb_max_px {
            if !(64..=2048).contains(&v) {
                bail!("runtime.thumb_max_px must be between 64 and 2048");
            }
        }
        if let Some(v) = self.runtime.thumb_jpeg_quality {
            if !(10..=100).contains(&v) {
                bail!("runtime.thumb_jpeg_quality must be between 10 and 100");
            }
        }

        // Auth validation
        if !(1..=8760).contains(&self.auth.session_ttl_hours) {
            bail!("auth.session_ttl_hours must be between 1 and 8760");
        }
        if !(4096..=1_048_576).contains(&self.auth.argon2_memory_kib) {
            bail!("auth.argon2_memory_kib must be between 4096 and 1048576");
        }

        let mut seen_users = HashSet::new();
        for (idx, u) in self.auth.bootstrap_users.iter().enumerate() {
            let uname = u.username.trim();
            if uname.len() < 3 || uname.chars().any(|c| c.is_control()) {
                bail!(
                    "auth.bootstrap_users[{}].username '{}' must be at least 3 non-control characters",
                    idx,
                    u.username
                );
            }
            if !seen_users.insert(uname.to_lowercase()) {
                bail!(
                    "Duplicate username '{}' in auth.bootstrap_users",
                    uname
                );
            }
            if u.password.len() < 6 {
                bail!(
                    "auth.bootstrap_users[{}].password for '{}' must be at least 6 characters",
                    idx,
                    uname
                );
            }
        }

        Ok(())
    }

    pub fn apply_runtime_overrides(&self, mut tuning: RuntimeTuning) -> RuntimeTuning {
        let mut overridden = false;
        if let Some(v) = self.runtime.async_workers {
            tuning.async_workers = v;
            overridden = true;
        }
        if let Some(v) = self.runtime.blocking_workers {
            tuning.blocking_workers = v;
            overridden = true;
        }
        if let Some(v) = self.runtime.thumb_concurrency {
            tuning.thumb_concurrency = v;
            overridden = true;
        }
        if let Some(v) = self.runtime.sqlite_cache_kb {
            tuning.sqlite_cache_kb = v;
            overridden = true;
        }
        if let Some(v) = self.runtime.stream_chunk_bytes {
            tuning.stream_chunk_bytes = v;
            overridden = true;
        }
        if let Some(v) = self.runtime.thumb_max_px {
            tuning.thumb_max_px = v;
            overridden = true;
        }
        if overridden {
            tuning.tier = format!("{} + YAML overrides", tuning.tier);
        }
        tuning
    }
}

fn validate_path(field: &str, path: &Path) -> Result<()> {
    let s = path.to_string_lossy();
    if s.trim().is_empty() {
        bail!("{} cannot be empty", field);
    }
    if s.contains('\0') {
        bail!("{} contains invalid NUL byte", field);
    }
    Ok(())
}
