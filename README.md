# Lumina Photos (`lumina-media`)

A fast, lightweight, self-hosted **Google Photos-like media server** written in Rust. Designed to run efficiently on low-memory ARM64 SBCs/devices as well as full desktop and server hardware, with automatic CPU/RAM resource tuning, Argon2id authentication, a safe YAML configuration system, and a Material Design 3 web interface.

---

## Features

- **Google Photos-Style Web UI**:
  - Material Design 3 light & dark themes (automatic `prefers-color-scheme` + persistent override)
  - Date-grouped justified gallery with `content-visibility: auto`, `fetchpriority="high"` LCP optimization, and View Transitions lightbox morphing
  - Native `<dialog>` lightbox with EXIF inspector (camera, lens, ISO, aperture, shutter speed, focal length, GPS, SHA-256), keyboard navigation (`←`, `→`, `i`, `Esc`), and HTML5 video playback
  - Drag-and-drop & multi-file streaming uploads, Favorites, Albums, Trash, and live search
- **Hardware-Aware Auto-Tuning**:
  - Probes host CPU cores, RAM, and media storage disk at startup
  - Automatically sizes Tokio async/blocking thread pools, bounded thumbnail decode concurrency (`Semaphore`), SQLite WAL cache size, and HTTP Range stream chunk size
- **Media Pipeline**:
  - Streaming multipart uploads with incremental **SHA-256 deduplication**
  - Automatic EXIF orientation correction and JPEG thumbnail caching
  - `HTTP 206 Partial Content` byte-range streaming for instant video seeking
  - Optional `ffmpeg` / `ffprobe` integration for video duration, resolution, and poster thumbnails (works out of the box without FFmpeg installed)
- **Authentication & Security**:
  - **Argon2id** password hashing (memory cost configurable via YAML)
  - Cryptographically random session tokens stored as SHA-256 hashes in SQLite (`HttpOnly; SameSite=Lax` cookie + `Authorization: Bearer` support)
  - First-run admin setup wizard and in-app password/user management
- **Safe YAML Configuration**:
  - Pure-Rust YAML 1.2 parsing (`serde-yaml-rust2`, `#![forbid(unsafe_code)]`) with `deny_unknown_fields`, single-document enforcement, and strict bounds validation

---

## Quick Start (Prebuilt Release Binary)

Prebuilt binaries are published on the **GitHub Releases** page for:

| Platform | Target Triple | Archive |
| :--- | :--- | :--- |
| Linux (x86_64) | `x86_64-unknown-linux-gnu` | `lumina-media-x86_64-unknown-linux-gnu.tar.gz` |
| Linux (ARM64 / Raspberry Pi / SBC) | `aarch64-unknown-linux-gnu` | `lumina-media-aarch64-unknown-linux-gnu.tar.gz` |
| macOS (Intel) | `x86_64-apple-darwin` | `lumina-media-x86_64-apple-darwin.tar.gz` |
| macOS (Apple Silicon) | `aarch64-apple-darwin` | `lumina-media-aarch64-apple-darwin.tar.gz` |
| Windows (x86_64) | `x86_64-pc-windows-msvc` | `lumina-media-x86_64-pc-windows-msvc.zip` |

### 1. Download & Verify

Download the archive for your platform along with `SHA256SUMS.txt` from the [Releases](../../releases) page:

```bash
# Verify checksum (Linux/macOS)
sha256sum -c SHA256SUMS.txt --ignore-missing

# Extract
tar -xzf lumina-media-aarch64-unknown-linux-gnu.tar.gz
cd lumina-media-aarch64-unknown-linux-gnu
```

### 2. Configure & Run

Edit `config.yaml` (bundled in the release archive) to set your bind address, port, and storage paths:

```bash
./lumina-media --config ./config.yaml
```

If `./config.yaml` is in the current working directory, `./lumina-media` loads it automatically.

Open `http://127.0.0.1:8181` in your browser to create your first administrator account.

---

## Building from Source

### Prerequisites

- Rust toolchain (`rustc` / `cargo` stable via [rustup](https://rustup.rs/))
- C compiler (`gcc` / `clang` / MSVC) for bundled SQLite (`rusqlite`)
- *(Optional)* `ffmpeg` and `ffprobe` on `PATH` for video thumbnails and duration/resolution probing

### Build & Test

```bash
git clone git@github.com:nitin-chauhan66/Media-server.git
cd Media-server

# Run unit tests
cargo test

# Build optimized release binary
cargo build --release
```

> **Tip for low-memory ARM devices (<= 4 GiB RAM):** Limit parallel compiler jobs to avoid memory pressure:
> ```bash
> CARGO_BUILD_JOBS=2 cargo build --release
> ```

Copy `config.example.yaml` to `config.yaml`, edit as needed, and run:

```bash
cp config.example.yaml config.yaml
./target/release/lumina-media --config ./config.yaml
```

---

## Configuration Reference

Configuration precedence (highest to lowest):
1. **CLI flags / Environment variables** (`--config`, `--host`, `--port`, `--data-dir`, `--media-dir`)
2. **YAML configuration file** (`--config <path>`, or `./config.yaml` / `./config.yml`)
3. **Built-in defaults & hardware auto-tuning**

### Example `config.yaml`

```yaml
server:
  host: "127.0.0.1"
  port: 8181
  max_upload_mb: 4096

storage:
  data_dir: "./data"                  # SQLite DB, thumbnails, temp uploads
  media_dir: "/mnt/usb3/lumina-media" # Optional external drive for originals
  scan_on_startup: true

runtime:
  # Omit any field below to use hardware auto-tuning
  # async_workers: 4
  # blocking_workers: 4
  # thumb_concurrency: 2
  # sqlite_cache_kb: 16384
  # stream_chunk_bytes: 65536
  # thumb_max_px: 400
  thumb_jpeg_quality: 82

auth:
  session_ttl_hours: 168
  argon2_memory_kib: 16384
  # Optional declarative user provisioning:
  # bootstrap_users:
  #   - username: "admin"
  #     password: "change-me-please"
  #     display_name: "Administrator"
  #     is_admin: true
  #     sync_existing: false
```

### Validated Constraints

All YAML files are parsed with `deny_unknown_fields` (unknown keys are rejected) and checked against safe bounds at startup:

| Key | Valid Range / Rule | Default |
| :--- | :--- | :--- |
| `server.host` | Valid IPv4 or IPv6 address | `127.0.0.1` |
| `server.port` | `1..=65535` | `8181` |
| `server.max_upload_mb` | `1..=65536` | `4096` |
| `storage.data_dir` | Non-empty path | `./data` |
| `storage.media_dir` | Optional non-empty path (e.g. USB/NAS mount) | `<data_dir>/library` |
| `runtime.async_workers` | `1..=64` | Auto-tuned |
| `runtime.blocking_workers` | `1..=64` | Auto-tuned |
| `runtime.thumb_concurrency` | `1..=32` | Auto-tuned |
| `runtime.sqlite_cache_kb` | `1024..=2097152` | Auto-tuned |
| `runtime.stream_chunk_bytes` | `4096..=16777216` | Auto-tuned |
| `runtime.thumb_max_px` | `64..=2048` | Auto-tuned |
| `runtime.thumb_jpeg_quality` | `10..=100` | `82` |
| `auth.session_ttl_hours` | `1..=8760` | `168` |
| `auth.argon2_memory_kib` | `4096..=1048576` | `16384` |
| `auth.bootstrap_users` | Unique usernames (`>= 3` chars), password `>= 6` chars | `[]` |

### CLI Flags & Environment Variables

| Flag | Env Variable | Description |
| :--- | :--- | :--- |
| `-c, --config <PATH>` | `LUMINA_CONFIG` | Path to YAML configuration file |
| `--host <IP>` | `LUMINA_HOST` | Override `server.host` |
| `-p, --port <PORT>` | `LUMINA_PORT` | Override `server.port` |
| `--data-dir <PATH>` | `LUMINA_DATA_DIR` | Override `storage.data_dir` |
| `--media-dir <PATH>` | `LUMINA_MEDIA_DIR` | Override `storage.media_dir` |

---

## Running as a `systemd` Service (Linux)

Create `/etc/systemd/system/lumina-media.service`:

```ini
[Unit]
Description=Lumina Photos Media Server
After=network.target

[Service]
Type=simple
WorkingDirectory=/root/Media-server
ExecStart=/root/Media-server/target/release/lumina-media --config /root/Media-server/config.yaml
Restart=on-failure
RestartSec=3

[Install]
WantedBy=multi-user.target
```

Enable and start:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now lumina-media
```

---

## HTTP API Overview

| Method & Path | Auth | Description |
| :--- | :--- | :--- |
| `GET /api/health` | Public | Server health status |
| `GET /api/auth/status` | Public | Check session and first-run `needs_setup` state |
| `POST /api/auth/setup` | Public (first user only) | Create initial administrator account |
| `POST /api/auth/login` | Public | Sign in (sets `HttpOnly` cookie + returns Bearer token) |
| `POST /api/auth/logout` | Public | Revoke active session |
| `GET /api/auth/me` | Required | Current authenticated user profile |
| `POST /api/auth/password` | Required | Update current user's password |
| `GET, POST /api/auth/users` | Admin | List or create user accounts |
| `GET /api/system/specs` | Required | Hardware profile, runtime tuning, library stats, paths |
| `GET /api/media` | Required | Paginated timeline (`limit`, `offset`, `kind`, `q`, `favorite`, `trashed`, `album_id`) |
| `GET /api/media/sync` | Required | Incremental delta sync (`updated_after`, `limit`, `offset`, `trashed`) returning changed items & `deleted_ids` |
| `GET /api/media/buckets` | Required | Date bucket counts for scrubbable timeline scrollbar |
| `POST /api/media/check-hashes` | Required | Pre-upload SHA-256 deduplication check (`hashes[]`) |
| `POST /api/media/upload` | Required | Streaming multipart upload |
| `POST /api/media/batch` | Required | Batch favorite/trash updates for multiple media IDs |
| `POST /api/media/trash/empty` | Required | Permanently delete all trashed items accessible to user |
| `POST /api/media/scan` | Admin | Trigger background scan of `media_dir` |
| `GET, PATCH, DELETE /api/media/:id` | Required | Fetch metadata, favorite/trash/caption, or permanently delete |
| `GET /api/media/:id/file` | Required | Original file stream with `Accept-Ranges` / `206 Partial Content` |
| `GET /api/media/:id/thumb` | Required | Cached JPEG thumbnail (`?size=sm\|md\|lg`) with `ETag` / `304 Not Modified` |
| `GET, POST /api/albums` | Required | List or create albums |
| `PATCH, DELETE /api/albums/:id` | Required | Update album metadata/cover or delete album |
| `POST /api/albums/:id/items` | Required | Add media IDs to album |
| `DELETE /api/albums/:id/items/:media_id` | Required | Remove item from album |

---

## Publishing a GitHub Release

Push a version tag matching `v*` to trigger [`.github/workflows/release.yml`](.github/workflows/release.yml) and publish all platform binaries + `SHA256SUMS.txt` to GitHub Releases:

```bash
git add .
git commit -m "Initial release of Lumina Photos media server"
git tag v0.1.0
git push origin main --tags
```
