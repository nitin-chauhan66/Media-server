# Multi-User Isolation, Directory Layout & Client Sync Plan

This document captures the complete plan to enforce strict per-user data isolation across the **Server** (`src/`), **Web App** (`src/ui/index.html`), and **Mobile App** (`mobile/src/`), migrate existing single-user data, and resolve all identified multi-user bugs and gaps.

---

## Core Design Principles

1. **Strict Tenant Isolation:** Every user—including `is_admin` users—only sees and mutates their own `media_items`, `albums`, `deleted_media_log`, and `LibraryStats`. Admin privileges apply strictly to system/user administration.
2. **Per-User Originals (`media_dir/users/<user_id>/YYYY/MM/`):** Isolating originals per user enables targeted directory scans, smaller directory entries, safe per-user deletion, and straightforward disk accounting.
3. **Shared Content-Addressed Thumbnails (`thumb_dir/<2-hex>/<sha256>.jpg`):** Keep thumbnails content-addressed to avoid duplicate CPU/FFmpeg work, guarded by reference-counted deletion (`count_media_by_sha256 == 0`).
4. **Single SQLite Database with `owner_id`-Leading Indexes:** Avoids multiplying WAL/cache memory overhead on low-RAM hosts while keeping all user-scoped queries index-seekable.
5. **O(1) Legacy Migration:** Move existing top-level `media_dir` folders into `media_dir/users/<user_id>/` via `fs::rename` plus a single bulk SQL `UPDATE`.

---

## Phase 1: Core Isolation, Migration & Bug Fixes

### 1.1 Server Database & Schema (`src/db.rs`, `src/models.rs`)

- **Remove Admin Bypass on Personal Data:**
  - Remove `OR (? = 1)` (and `!user.is_admin` conditionals) from all personal `*_for_user` queries in `src/db.rs`:
    - Media: `get_media_for_user`, `list_media_for_user`, `update_media_for_user`, `batch_update_media_for_user`, `delete_media_for_user`, `empty_trash_for_user`, `check_existing_hashes_for_user`, `list_timeline_buckets_for_user`, `sync_media_for_user` (including `deleted_media_log`).
    - Albums & Stats: `list_albums_for_user`, `update_album_for_user`, `delete_album_for_user`, `add_items_to_album_for_user`, `remove_item_from_album_for_user`, `get_stats_for_user`.
- **Rebuild `media_items` for Per-User SHA-256 Deduplication:**
  - SQLite cannot `DROP CONSTRAINT` on the inline `sha256 TEXT NOT NULL UNIQUE` column.
  - Gate migration with `PRAGMA user_version` (bump to `2`).
  - Execute `PRAGMA foreign_keys = OFF` **outside/before** `BEGIN IMMEDIATE` (SQLite ignores `PRAGMA foreign_keys` changes inside a transaction) so `album_items` (`ON DELETE CASCADE`) is not wiped during the table swap.
  - Inside `BEGIN IMMEDIATE`:
    1. Backfill `owner_id` (see §1.2).
    2. Create `media_items_new` without global `UNIQUE` on `sha256`, copy rows, `DROP TABLE media_items`, `ALTER TABLE media_items_new RENAME TO media_items`.
    3. Create `owner_id`-leading indexes:
       - `CREATE UNIQUE INDEX idx_media_owner_sha256 ON media_items(owner_id, sha256);`
       - `CREATE INDEX idx_media_owner ON media_items(owner_id, is_trashed, taken_at DESC);`
       - `CREATE INDEX idx_media_owner_updated ON media_items(owner_id, updated_at);`
       - `CREATE INDEX idx_media_owner_fav ON media_items(owner_id, is_favorite, is_trashed, taken_at DESC);`
       - `CREATE INDEX idx_deleted_owner_at ON deleted_media_log(owner_id, deleted_at);`
    4. Run `PRAGMA foreign_key_check;` and set `PRAGMA user_version = 2;`.
  - Commit and re-enable `PRAGMA foreign_keys = ON`.
- **New DB Helpers:**
  - `get_by_sha256_for_user(&self, sha256: &str, owner_id: &str) -> Result<Option<MediaItem>>`
  - `count_media_by_sha256(&self, sha256: &str) -> Result<i64>`
  - User management helpers: `update_user_by_admin`, `delete_user`, `delete_sessions_for_user`.

### 1.2 Legacy Single-User Data Migration (`src/db.rs`, `src/media.rs`, `src/main.rs`)

Run **before** `axum::serve` binds (and before `scan_directory` starts) so no concurrent upload can race with the migration:

1. **Resolve Target User:**
   - If `users` has **1 user**, assign all `owner_id IS NULL` rows in `media_items`, `albums`, and `deleted_media_log` to that user's `id`.
   - If `users` has **>1 user**, only backfill `owner_id IS NULL` if a single distinct `owner_id` exists in `media_items` (or fall back to the earliest `is_admin = 1` user / explicit CLI flag).
2. **Rename Legacy `media_dir` Folders (`O(1)`):**
   - Create `media_dir/users/<user_id>/`.
   - For each top-level entry in `media_dir`:
     - **Skip** `users`, hidden dotfiles (`.tmp*`), and any canonical path matching `thumb_dir` or `temp_dir`.
     - Move `media_dir/<entry>` → `media_dir/users/<user_id>/<entry>` via `fs::rename`.
     - If the destination directory already exists (e.g., partial prior run), merge inner subdirectories/files rather than failing.
3. **Bulk SQL Path Update:**
   ```sql
   UPDATE media_items
   SET relative_path = 'users/' || owner_id || '/' || relative_path
   WHERE owner_id = ?1
     AND relative_path NOT LIKE 'users/%';
   ```
4. **Thumbnails:** No migration needed; `thumb_dir` remains content-addressed by `sha256`.

### 1.3 Directory Isolation & Media Engine (`src/media.rs`, `src/routes.rs`)

- **Uploads (`ingest_uploaded_file`):**
  - Require `owner_id` (`Some(user.id)`).
  - Deduplicate via `db.get_by_sha256_for_user(&sha256, &owner_id)`.
  - Store new files at `media_dir/users/<user_id>/YYYY/MM/<filename>`.
- **Scanning (`scan_directory`, `index_existing_file`):**
  - Walk `media_dir/users/<user_id>/...`, validate `<user_id>` exists in `users`, pass `Some(user_id)` to `index_file_at`, and deduplicate via `get_by_sha256_for_user`.
  - Skip root-level files outside `users/` (never index with `owner_id = None`).
  - Optionally allow non-admin users to trigger `POST /api/media/scan` scoped strictly to their own `media_dir/users/<user_id>/`.
- **Safe Deletion (`delete_media`, `empty_trash`):**
  - Delete `orig_path` unconditionally (each user has a separate physical file path).
  - Only call `state.media.remove_all_thumbs(&sha256)` when `db.count_media_by_sha256(&sha256) == 0`.

### 1.4 User Lifecycle & Security Endpoints (`src/routes.rs`, `src/models.rs`)

- **`PATCH /api/auth/users/:id`** (admin-only):
  - Update `display_name`, `is_admin`, or reset `password`.
  - Prevent demoting the last remaining admin.
  - Revoke the target user's active `sessions` on password reset or role change.
- **`DELETE /api/auth/users/:id`** (admin-only):
  - Block deleting self or the last remaining admin.
  - Delete user's `sessions`, `albums`, `media_items`, `deleted_media_log`, and `media_dir/users/<id>` (cleaning up unreferenced thumbnails where `count_media_by_sha256 == 0`).
- **System Specs (`GET /api/system/specs`):**
  - Omit or `null` server filesystem `paths` (`config_file`, `media_dir`, `thumb_dir`, `temp_dir`) for non-admin users.

### 1.5 Web App (`src/ui/index.html`)

- **Create User Form (`submitCreateUser`):**
  - Add optional `display_name` input and `is_admin` checkbox to `#adminUsersSection`.
- **Manage Existing Users (`loadAdminUsers`):**
  - Add per-user actions in `#adminUsersList`: toggle Admin/Member role, reset password, and delete user (using `#confirmModal`).

### 1.6 Mobile App (`mobile/src/`)

- **Fix Backup State Leak Across User Switches (`store.ts`, `backupDb.ts`, `AppContext.tsx`):**
  - Currently `clearSessionCaches()` does not clear `BACKUP_SETTINGS`, `BACKUP_LEDGER`, or `lumina_backup_v1.db`, causing User B to inherit User A's `done` backup queue and skip uploading.
  - On `signOut()`, clear `BACKUP_SETTINGS`, `BACKUP_LEDGER`, and reset `lumina_backup_v1.db` tables (`backup_queue`, `folder_sync_state`, `album_assets`, `backup_meta`)—or scope all backup storage keys/tables by `(serverUrl, userId)`.
- **Clear Image Cache on Sign-Out (`AppContext.tsx`):**
  - Call `Image.clearDiskCache()` and `Image.clearMemoryCache()` inside `signOut()`.
- **Admin User Management UI (`client.ts`, `SettingsModal.tsx`):**
  - Add `listUsers`, `createUser`, `updateUser`, `deleteUser` to `LuminaClient`.
  - Add an admin-only Users management card in `SettingsModal.tsx` when `user?.is_admin`.

---

## Phase 2: Future Enhancements (Optional)

1. **Per-User Storage Quotas:** Add `quota_bytes` to `users`, enforce in `upload_media`, and display usage in Web/Mobile settings.
2. **Self-Registration / Invite Flow:** Admin-generated invite tokens (`POST /api/auth/invites`, `POST /api/auth/register`).
3. **Cross-User Album Sharing & Public Links:** `album_shares (album_id, user_id, role)` and read-only share tokens.
4. **Mobile Multi-Account Switcher:** Persist multiple `(serverUrl, user, token)` profiles so users can switch accounts without wiping local caches.

---

## Verification & Testing Plan

1. **Server Integration Tests (`src/main.rs`):**
   - Admin cannot read, update, trash, delete, or list a member's media, albums, stats, or `deleted_media_log`.
   - Two users can upload the exact same `sha256` file; each receives their own `MediaItem` under `users/<user_id>/...`.
   - Deleting one user's copy removes their original file while preserving the other user's file and shared thumbnail; deleting the last copy removes the thumbnail.
   - Startup migration assigns `owner_id IS NULL` rows to the single existing user, renames legacy `YYYY/` folders into `users/<user_id>/YYYY/`, updates `relative_path`, and is idempotent on restart.
   - `PATCH /api/auth/users/:id` and `DELETE /api/auth/users/:id` enforce admin-only access and protect the last admin.
2. **Mobile Tests (`mobile/tests/`):**
   - Verify `clearSessionCaches()` / `signOut()` clears backup ledger/settings/DB state so a subsequent user sign-in starts with a clean backup state.
