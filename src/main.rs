use lumina_media::{auth, config, db, hardware, media, routes};

use auth::hash_password_with_memory;
use clap::Parser;
use config::AppConfig;
use db::Database;
use hardware::DeviceProfile;
use media::MediaEngine;
use routes::{build_router, AppState, LoginRateLimiter};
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

    /// Root directory for database, thumbnails, and temp uploads (overrides YAML `storage.data_dir`)
    #[arg(long, env = "LUMINA_DATA_DIR")]
    data_dir: Option<PathBuf>,

    /// Directory where original photos/videos are stored (overrides YAML `storage.media_dir`)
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
    let cors_allowed_origins = cfg.server.cors_allowed_origins.clone();
    let trusted_proxies: Vec<std::net::IpAddr> = cfg
        .server
        .trusted_proxies
        .iter()
        .filter_map(|p| p.trim().parse().ok())
        .collect();
    let auth_hash_concurrency = (profile.tuning.blocking_workers / 2).max(1);

    runtime.block_on(async move {
        let db = Database::open(&db_path, profile.tuning.sqlite_cache_kb)?;
        reconcile_bootstrap_users(&db, &bootstrap_users, argon2_memory_kib)?;

        let media = MediaEngine::new(
            db.clone(),
            media_dir.clone(),
            thumb_dir.clone(),
            profile.tuning.thumb_max_px,
            thumb_jpeg_quality,
            profile.tuning.thumb_concurrency,
            profile.ffmpeg_available,
        )?;

        media.migrate_legacy_media_dir(&thumb_dir, &temp_dir)?;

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
            cors_allowed_origins,
            trusted_proxies,
            login_limiter: Arc::new(LoginRateLimiter::default()),
            auth_hash_semaphore: Arc::new(tokio::sync::Semaphore::new(auth_hash_concurrency)),
        });

        let app = build_router(state);
        let addr: SocketAddr = format!("{bind_host}:{bind_port}").parse()?;
        info!("Lumina Media Server listening on http://{}", addr);

        let listener = tokio::net::TcpListener::bind(addr).await?;
        axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .with_graceful_shutdown(shutdown_signal())
        .await?;
        Ok::<(), anyhow::Error>(())
    })?;

    Ok(())
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };

    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sig) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            sig.recv().await;
        }
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        () = ctrl_c => {},
        () = terminate => {},
    }
    info!("Shutdown signal received, draining connections...");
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
                db.update_user_profile(
                    &existing.id,
                    bu.display_name.as_deref(),
                    &hash,
                    bu.is_admin,
                )?;
                info!("Synchronized existing user '{}' from YAML config", username);
            }
            Some(_) => {}
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests;
