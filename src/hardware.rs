use serde::Serialize;
use std::path::Path;
use sysinfo::{Disks, System};

/// Hardware profile and auto-tuned runtime parameters based on the host device.
#[derive(Debug, Clone, Serialize)]
pub struct DeviceProfile {
    pub arch: String,
    pub os_name: String,
    pub cpu_brand: String,
    pub cpu_cores: usize,
    pub total_ram_mb: u64,
    pub available_ram_mb: u64,
    pub total_swap_mb: u64,
    pub disk_total_gb: f64,
    pub disk_available_gb: f64,
    pub ffmpeg_available: bool,
    pub tuning: RuntimeTuning,
}

/// Resource limits derived from the host's CPU and memory capacity.
#[derive(Debug, Clone, Serialize)]
pub struct RuntimeTuning {
    /// Tokio async worker threads (kept conservative on low-RAM ARM devices)
    pub async_workers: usize,
    /// Tokio blocking pool cap for file/DB/image work
    pub blocking_workers: usize,
    /// Max concurrent thumbnail/EXIF decode jobs (prevents OOM on 3.5 GiB RAM)
    pub thumb_concurrency: usize,
    /// SQLite page cache size in KiB (negative value passed to PRAGMA `cache_size`)
    pub sqlite_cache_kb: i64,
    /// Chunk size in bytes for HTTP Range media streaming
    pub stream_chunk_bytes: usize,
    /// Thumbnail max edge in pixels
    pub thumb_max_px: u32,
    /// Profile tier label
    pub tier: String,
}

impl DeviceProfile {
    /// Probe the current device hardware and compute optimal server tuning.
    pub fn detect(data_dir: &Path) -> Self {
        let mut sys = System::new_all();
        sys.refresh_all();

        let cpu_cores = sys.cpus().len().max(1);
        let cpu_brand = sys
            .cpus()
            .first()
            .map(|c| c.brand().trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("{} CPU", std::env::consts::ARCH));

        let total_ram_mb = sys.total_memory() / (1024 * 1024);
        let available_ram_mb = sys.available_memory() / (1024 * 1024);
        let total_swap_mb = sys.total_swap() / (1024 * 1024);

        let disks = Disks::new_with_refreshed_list();
        let canonical_dir =
            std::fs::canonicalize(data_dir).unwrap_or_else(|_| data_dir.to_path_buf());
        let best_disk = disks
            .iter()
            .filter(|d| canonical_dir.starts_with(d.mount_point()))
            .max_by_key(|d| d.mount_point().as_os_str().len())
            .or_else(|| disks.first());

        let (disk_total_gb, disk_available_gb) = match best_disk {
            Some(d) => (
                d.total_space() as f64 / 1_073_741_824.0,
                d.available_space() as f64 / 1_073_741_824.0,
            ),
            None => (0.0, 0.0),
        };

        let ffmpeg_available = which_binary("ffmpeg") && which_binary("ffprobe");
        let tuning = compute_tuning(cpu_cores, total_ram_mb);

        Self {
            arch: std::env::consts::ARCH.to_string(),
            os_name: System::long_os_version().unwrap_or_else(|| std::env::consts::OS.to_string()),
            cpu_brand,
            cpu_cores,
            total_ram_mb,
            available_ram_mb,
            total_swap_mb,
            disk_total_gb: (disk_total_gb * 100.0).round() / 100.0,
            disk_available_gb: (disk_available_gb * 100.0).round() / 100.0,
            ffmpeg_available,
            tuning,
        }
    }
}

fn compute_tuning(cpu_cores: usize, total_ram_mb: u64) -> RuntimeTuning {
    if total_ram_mb <= 4096 {
        // Edge / SBC / mobile-class profile (e.g. 3.5 GiB RAM, 8-core ARM64 big.LITTLE)
        RuntimeTuning {
            async_workers: cpu_cores.clamp(2, 4),
            blocking_workers: cpu_cores.clamp(2, 4),
            thumb_concurrency: 2,
            sqlite_cache_kb: 16_384, // 16 MiB
            stream_chunk_bytes: 64 * 1024,
            thumb_max_px: 400,
            tier: "Edge / Low-Memory Tuned (<= 4 GiB RAM)".to_string(),
        }
    } else if total_ram_mb <= 16_384 {
        RuntimeTuning {
            async_workers: cpu_cores.clamp(2, 8),
            blocking_workers: cpu_cores.clamp(4, 8),
            thumb_concurrency: (cpu_cores / 2).clamp(2, 4),
            sqlite_cache_kb: 65_536, // 64 MiB
            stream_chunk_bytes: 128 * 1024,
            thumb_max_px: 480,
            tier: "Standard Server (4-16 GiB RAM)".to_string(),
        }
    } else {
        RuntimeTuning {
            async_workers: cpu_cores.clamp(4, 16),
            blocking_workers: cpu_cores.clamp(4, 16),
            thumb_concurrency: (cpu_cores / 2).clamp(4, 8),
            sqlite_cache_kb: 131_072, // 128 MiB
            stream_chunk_bytes: 256 * 1024,
            thumb_max_px: 512,
            tier: "High-Memory Server (> 16 GiB RAM)".to_string(),
        }
    }
}

fn which_binary(name: &str) -> bool {
    std::process::Command::new(name)
        .arg("-version")
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}
