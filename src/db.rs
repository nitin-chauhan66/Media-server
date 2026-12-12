use crate::models::{
    Album, AlbumShareInfo, InviteInfo, LibraryStats, MediaItem, MediaKind, MediaQuery,
    MediaSyncQuery, MediaSyncResponse, PagedMediaResponse, PublicMediaItem, ShareLinkInfo,
    TimelineBucket, UpdateAlbumRequest, UpdateMediaRequest, UserInfo,
};
use anyhow::{anyhow, Result};
use jiff::Timestamp;
use rusqlite::{params, types::Value, Connection, OptionalExtension};
use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard};
use uuid::Uuid;

#[derive(Clone)]
pub struct Database {
    conn: Arc<Mutex<Connection>>,
    read_conn: Arc<Mutex<Connection>>,
}

impl Database {
    pub fn open(db_path: &Path, sqlite_cache_kb: i64) -> Result<Self> {
        if let Some(parent) = db_path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let cache_kb = sqlite_cache_kb.max(4096);
        let conn = Connection::open(db_path)?;
        conn.execute_batch(&format!(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA foreign_keys = ON;
             PRAGMA temp_store = MEMORY;
             PRAGMA busy_timeout = 5000;
             PRAGMA cache_size = -{cache_kb};",
        ))?;

        let conn_arc = Arc::new(Mutex::new(conn));
        let read_conn = if db_path == Path::new(":memory:") {
            Arc::clone(&conn_arc)
        } else {
            let rconn = Connection::open(db_path)?;
            rconn.execute_batch(&format!(
                "PRAGMA query_only = ON;
                 PRAGMA temp_store = MEMORY;
                 PRAGMA busy_timeout = 5000;
                 PRAGMA cache_size = -{cache_kb};",
            ))?;
            Arc::new(Mutex::new(rconn))
        };

        let db = Self {
            conn: conn_arc,
            read_conn,
        };
        db.init_schema()?;
        Ok(db)
    }

    fn lock_conn(&self) -> Result<MutexGuard<'_, Connection>> {
        self.conn
            .lock()
            .map_err(|_| anyhow!("Database connection mutex poisoned"))
    }

    fn lock_read_conn(&self) -> Result<MutexGuard<'_, Connection>> {
        self.read_conn
            .lock()
            .map_err(|_| anyhow!("Database read connection mutex poisoned"))
    }

    fn init_schema(&self) -> Result<()> {
        let mut conn = self.lock_conn()?;
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS media_items (
                id TEXT PRIMARY KEY,
                sha256 TEXT NOT NULL,
                filename TEXT NOT NULL,
                relative_path TEXT NOT NULL,
                mime_type TEXT NOT NULL,
                kind TEXT NOT NULL,
                size_bytes INTEGER NOT NULL,
                width INTEGER,
                height INTEGER,
                duration_secs REAL,
                taken_at TEXT NOT NULL,
                created_at TEXT NOT NULL,
                camera_make TEXT,
                camera_model TEXT,
                lens TEXT,
                iso INTEGER,
                aperture TEXT,
                shutter_speed TEXT,
                focal_length TEXT,
                gps_lat REAL,
                gps_lon REAL,
                has_thumb INTEGER NOT NULL DEFAULT 0,
                is_favorite INTEGER NOT NULL DEFAULT 0,
                is_trashed INTEGER NOT NULL DEFAULT 0,
                caption TEXT,
                owner_id TEXT,
                updated_at TEXT
            );

            CREATE INDEX IF NOT EXISTS idx_media_taken_at ON media_items(taken_at DESC);
            CREATE INDEX IF NOT EXISTS idx_media_trashed_taken ON media_items(is_trashed, taken_at DESC);
            CREATE INDEX IF NOT EXISTS idx_media_fav ON media_items(is_favorite, is_trashed);
            CREATE INDEX IF NOT EXISTS idx_media_kind ON media_items(kind, is_trashed);
            CREATE INDEX IF NOT EXISTS idx_media_sha256 ON media_items(sha256);

            CREATE TABLE IF NOT EXISTS albums (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                description TEXT,
                cover_media_id TEXT,
                created_at TEXT NOT NULL,
                owner_id TEXT
            );

            CREATE TABLE IF NOT EXISTS album_items (
                album_id TEXT NOT NULL,
                media_id TEXT NOT NULL,
                added_at TEXT NOT NULL,
                PRIMARY KEY (album_id, media_id),
                FOREIGN KEY (album_id) REFERENCES albums(id) ON DELETE CASCADE,
                FOREIGN KEY (media_id) REFERENCES media_items(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS users (
                id TEXT PRIMARY KEY,
                username TEXT NOT NULL UNIQUE COLLATE NOCASE,
                display_name TEXT,
                password_hash TEXT NOT NULL,
                is_admin INTEGER NOT NULL DEFAULT 0,
                quota_bytes INTEGER,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS invites (
                id TEXT PRIMARY KEY,
                token_hash TEXT NOT NULL UNIQUE,
                created_by TEXT NOT NULL,
                is_admin INTEGER NOT NULL DEFAULT 0,
                quota_bytes INTEGER,
                expires_at TEXT NOT NULL,
                used_at TEXT,
                used_by TEXT,
                created_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_invites_expires ON invites(expires_at);

            CREATE TABLE IF NOT EXISTS album_shares (
                album_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                role TEXT NOT NULL DEFAULT 'viewer',
                created_at TEXT NOT NULL,
                PRIMARY KEY (album_id, user_id),
                FOREIGN KEY (album_id) REFERENCES albums(id) ON DELETE CASCADE,
                FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
            );
            CREATE INDEX IF NOT EXISTS idx_album_shares_user ON album_shares(user_id);

            CREATE TABLE IF NOT EXISTS share_links (
                id TEXT PRIMARY KEY,
                token TEXT NOT NULL UNIQUE,
                album_id TEXT NOT NULL,
                created_by TEXT NOT NULL,
                expires_at TEXT,
                created_at TEXT NOT NULL,
                FOREIGN KEY (album_id) REFERENCES albums(id) ON DELETE CASCADE
            );
            CREATE INDEX IF NOT EXISTS idx_share_links_album ON share_links(album_id);
            CREATE INDEX IF NOT EXISTS idx_share_links_token ON share_links(token);

            CREATE TABLE IF NOT EXISTS deleted_media_log (
                id TEXT PRIMARY KEY,
                owner_id TEXT,
                deleted_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_deleted_media_at ON deleted_media_log(deleted_at);

            CREATE TABLE IF NOT EXISTS sessions (
                token_hash TEXT PRIMARY KEY,
                user_id TEXT NOT NULL,
                expires_at TEXT NOT NULL,
                created_at TEXT NOT NULL,
                FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
            );
            CREATE TABLE IF NOT EXISTS app_settings (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
            CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);",
        )?;

        ensure_column(&conn, "media_items", "owner_id", "TEXT")?;
        ensure_column(&conn, "media_items", "updated_at", "TEXT")?;
        ensure_column(&conn, "albums", "owner_id", "TEXT")?;
        ensure_column(&conn, "users", "quota_bytes", "INTEGER")?;
        conn.execute_batch(
            "UPDATE media_items SET updated_at = created_at WHERE updated_at IS NULL;
             CREATE INDEX IF NOT EXISTS idx_media_owner ON media_items(owner_id, is_trashed, taken_at DESC);
             CREATE INDEX IF NOT EXISTS idx_media_updated ON media_items(updated_at);
             CREATE INDEX IF NOT EXISTS idx_albums_owner ON albums(owner_id);",
        )?;

        let user_version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        if user_version < 2 {
            // PRAGMA foreign_keys cannot be toggled inside a transaction.
            conn.execute("PRAGMA foreign_keys = OFF", [])?;
            let migrate_res = (|| -> Result<()> {
                let tx =
                    conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
                tx.execute_batch(
                    "CREATE TABLE media_items_new (
                        id TEXT PRIMARY KEY,
                        sha256 TEXT NOT NULL,
                        filename TEXT NOT NULL,
                        relative_path TEXT NOT NULL,
                        mime_type TEXT NOT NULL,
                        kind TEXT NOT NULL,
                        size_bytes INTEGER NOT NULL,
                        width INTEGER,
                        height INTEGER,
                        duration_secs REAL,
                        taken_at TEXT NOT NULL,
                        created_at TEXT NOT NULL,
                        camera_make TEXT,
                        camera_model TEXT,
                        lens TEXT,
                        iso INTEGER,
                        aperture TEXT,
                        shutter_speed TEXT,
                        focal_length TEXT,
                        gps_lat REAL,
                        gps_lon REAL,
                        has_thumb INTEGER NOT NULL DEFAULT 0,
                        is_favorite INTEGER NOT NULL DEFAULT 0,
                        is_trashed INTEGER NOT NULL DEFAULT 0,
                        caption TEXT,
                        owner_id TEXT,
                        updated_at TEXT
                    );
                    INSERT INTO media_items_new (
                        id, sha256, filename, relative_path, mime_type, kind, size_bytes,
                        width, height, duration_secs, taken_at, created_at,
                        camera_make, camera_model, lens, iso, aperture, shutter_speed,
                        focal_length, gps_lat, gps_lon, has_thumb, is_favorite, is_trashed,
                        caption, owner_id, updated_at
                    )
                    SELECT
                        id, sha256, filename, relative_path, mime_type, kind, size_bytes,
                        width, height, duration_secs, taken_at, created_at,
                        camera_make, camera_model, lens, iso, aperture, shutter_speed,
                        focal_length, gps_lat, gps_lon, has_thumb, is_favorite, is_trashed,
                        caption, owner_id, updated_at
                    FROM media_items;
                    DROP TABLE media_items;
                    ALTER TABLE media_items_new RENAME TO media_items;
                    CREATE INDEX IF NOT EXISTS idx_media_taken_at ON media_items(taken_at DESC);
                    CREATE INDEX IF NOT EXISTS idx_media_trashed_taken ON media_items(is_trashed, taken_at DESC);
                    CREATE INDEX IF NOT EXISTS idx_media_fav ON media_items(is_favorite, is_trashed);
                    CREATE INDEX IF NOT EXISTS idx_media_kind ON media_items(kind, is_trashed);
                    CREATE INDEX IF NOT EXISTS idx_media_sha256 ON media_items(sha256);
                    CREATE INDEX IF NOT EXISTS idx_media_owner ON media_items(owner_id, is_trashed, taken_at DESC);
                    CREATE INDEX IF NOT EXISTS idx_media_updated ON media_items(updated_at);
                    CREATE UNIQUE INDEX IF NOT EXISTS idx_media_owner_sha256 ON media_items(owner_id, sha256);
                    CREATE INDEX IF NOT EXISTS idx_media_owner_updated ON media_items(owner_id, updated_at);
                    CREATE INDEX IF NOT EXISTS idx_media_owner_fav ON media_items(owner_id, is_favorite, is_trashed, taken_at DESC);
                    CREATE INDEX IF NOT EXISTS idx_deleted_owner_at ON deleted_media_log(owner_id, deleted_at);
                    PRAGMA user_version = 2;",
                )?;
                let fk_violations: i64 =
                    tx.query_row("SELECT COUNT(*) FROM pragma_foreign_key_check", [], |r| {
                        r.get(0)
                    })?;
                if fk_violations > 0 {
                    return Err(anyhow!("Foreign key check failed during schema migration"));
                }
                tx.commit()?;
                Ok(())
            })();
            let _ = conn.execute("PRAGMA foreign_keys = ON", []);
            migrate_res?;
        }
        Ok(())
    }

    pub fn get_by_sha256_for_user(
        &self,
        sha256: &str,
        owner_id: &str,
    ) -> Result<Option<MediaItem>> {
        let conn = self.lock_conn()?;
        let mut stmt =
            conn.prepare("SELECT * FROM media_items WHERE sha256 = ?1 AND owner_id = ?2 LIMIT 1")?;
        let item = stmt
            .query_row(params![sha256, owner_id], row_to_media_item)
            .optional()?;
        Ok(item)
    }

    pub fn count_media_by_sha256(&self, sha256: &str) -> Result<i64> {
        let conn = self.lock_conn()?;
        let count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM media_items WHERE sha256 = ?1",
            params![sha256],
            |r| r.get(0),
        )?;
        Ok(count)
    }

    pub fn get_by_relative_path(&self, rel_path: &str) -> Result<Option<MediaItem>> {
        let conn = self.lock_conn()?;
        let mut stmt =
            conn.prepare("SELECT * FROM media_items WHERE relative_path = ?1 LIMIT 1")?;
        let item = stmt
            .query_row(params![rel_path], row_to_media_item)
            .optional()?;
        Ok(item)
    }

    pub fn get_media_for_user(&self, id: &str, user: &UserInfo) -> Result<Option<MediaItem>> {
        let conn = self.lock_read_conn()?;
        let mut stmt = conn.prepare(
            "SELECT m.* FROM media_items m
             WHERE m.id = ?1
               AND (
                 m.owner_id = ?2
                 OR (
                   m.is_trashed = 0
                   AND EXISTS (
                     SELECT 1 FROM album_items ai
                     INNER JOIN album_shares s ON s.album_id = ai.album_id
                     WHERE ai.media_id = m.id AND s.user_id = ?2
                   )
                 )
               )
             LIMIT 1",
        )?;
        let item = stmt
            .query_row(params![id, user.id], row_to_media_item)
            .optional()?;
        Ok(item)
    }

    #[cfg(test)]
    pub fn get_media(&self, id: &str) -> Result<Option<MediaItem>> {
        let conn = self.lock_conn()?;
        let mut stmt = conn.prepare("SELECT * FROM media_items WHERE id = ?1 LIMIT 1")?;
        let item = stmt.query_row(params![id], row_to_media_item).optional()?;
        Ok(item)
    }

    #[cfg(test)]
    pub fn insert_media(&self, item: &MediaItem) -> Result<()> {
        self.insert_media_with_quota(item, None)
    }

    /// Atomically verifies `quota_bytes` (when `Some`) inside an IMMEDIATE transaction before inserting `item`.
    pub fn insert_media_with_quota(
        &self,
        item: &MediaItem,
        quota_bytes: Option<i64>,
    ) -> Result<()> {
        let updated_at = if item.updated_at.is_empty() {
            &item.created_at
        } else {
            &item.updated_at
        };
        let mut conn = self.lock_conn()?;
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        if let (Some(quota), Some(ref owner_id)) = (quota_bytes, &item.owner_id) {
            let used: i64 = tx.query_row(
                "SELECT COALESCE(SUM(size_bytes), 0) FROM media_items WHERE owner_id = ?1",
                params![owner_id],
                |r| r.get(0),
            )?;
            if used.saturating_add(item.size_bytes) > quota {
                return Err(anyhow!("Storage quota exceeded"));
            }
        }
        tx.execute(
            "INSERT INTO media_items (
                id, sha256, filename, relative_path, mime_type, kind, size_bytes,
                width, height, duration_secs, taken_at, created_at,
                camera_make, camera_model, lens, iso, aperture, shutter_speed,
                focal_length, gps_lat, gps_lon, has_thumb, is_favorite, is_trashed, caption, owner_id, updated_at
            ) VALUES (
                ?1, ?2, ?3, ?4, ?5, ?6, ?7,
                ?8, ?9, ?10, ?11, ?12,
                ?13, ?14, ?15, ?16, ?17, ?18,
                ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27
            )",
            params![
                item.id,
                item.sha256,
                item.filename,
                item.relative_path,
                item.mime_type,
                item.kind.as_str(),
                item.size_bytes,
                item.width,
                item.height,
                item.duration_secs,
                item.taken_at,
                item.created_at,
                item.camera_make,
                item.camera_model,
                item.lens,
                item.iso,
                item.aperture,
                item.shutter_speed,
                item.focal_length,
                item.gps_lat,
                item.gps_lon,
                i32::from(item.has_thumb),
                i32::from(item.is_favorite),
                i32::from(item.is_trashed),
                item.caption,
                item.owner_id,
                updated_at,
            ],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn list_media_for_user(
        &self,
        query: &MediaQuery,
        user: &UserInfo,
    ) -> Result<PagedMediaResponse> {
        let mut conn = self.lock_read_conn()?;
        let tx = conn.transaction()?;
        let limit = query.limit.unwrap_or(100).clamp(1, 500);
        let offset = query.offset.unwrap_or(0).max(0);
        let trashed = query.trashed.unwrap_or(false);

        let mut where_clauses = vec!["m.is_trashed = ?".to_string()];
        let mut bind_values: Vec<Value> = vec![Value::Integer(i64::from(trashed))];

        let join_clause = if let Some(ref album_id) = query.album_id {
            where_clauses.push("ai.album_id = ?".to_string());
            bind_values.push(Value::Text(album_id.clone()));
            if trashed {
                where_clauses.push("a.owner_id = ?".to_string());
                bind_values.push(Value::Text(user.id.clone()));
            } else {
                where_clauses.push(
                    "(a.owner_id = ? OR EXISTS (SELECT 1 FROM album_shares s WHERE s.album_id = a.id AND s.user_id = ?))"
                        .to_string(),
                );
                bind_values.push(Value::Text(user.id.clone()));
                bind_values.push(Value::Text(user.id.clone()));
            }
            "INNER JOIN album_items ai ON ai.media_id = m.id INNER JOIN albums a ON a.id = ai.album_id"
        } else {
            where_clauses.push("m.owner_id = ?".to_string());
            bind_values.push(Value::Text(user.id.clone()));
            ""
        };

        if let Some(ref kind) = query.kind {
            if kind == "photo" || kind == "video" {
                where_clauses.push("m.kind = ?".to_string());
                bind_values.push(Value::Text(kind.clone()));
            }
        }

        if let Some(fav) = query.favorite {
            where_clauses.push("m.is_favorite = ?".to_string());
            bind_values.push(Value::Integer(i64::from(fav)));
        }

        if let Some(ref q) = query.q {
            let trimmed = q.trim();
            if !trimmed.is_empty() {
                let pattern = format!("%{}%", escape_like(trimmed));
                where_clauses.push(
                    "(m.filename LIKE ? ESCAPE '\\' OR m.camera_make LIKE ? ESCAPE '\\' OR m.camera_model LIKE ? ESCAPE '\\' OR m.caption LIKE ? ESCAPE '\\' OR m.taken_at LIKE ? ESCAPE '\\')"
                        .to_string(),
                );
                for _ in 0..5 {
                    bind_values.push(Value::Text(pattern.clone()));
                }
            }
        }

        let where_sql = where_clauses.join(" AND ");
        let count_sql =
            format!("SELECT COUNT(*) FROM media_items m {join_clause} WHERE {where_sql}");
        let total: i64 = tx.query_row(
            &count_sql,
            rusqlite::params_from_iter(bind_values.iter()),
            |row| row.get(0),
        )?;

        let data_sql = format!(
            "SELECT m.* FROM media_items m {join_clause} WHERE {where_sql} ORDER BY m.taken_at DESC, m.created_at DESC LIMIT ? OFFSET ?"
        );
        bind_values.push(Value::Integer(limit));
        bind_values.push(Value::Integer(offset));

        let mut items = Vec::new();
        {
            let mut stmt = tx.prepare(&data_sql)?;
            let rows = stmt.query_map(
                rusqlite::params_from_iter(bind_values.iter()),
                row_to_media_item,
            )?;
            for row in rows {
                items.push(row?);
            }
        }
        tx.commit()?;

        Ok(PagedMediaResponse {
            items,
            total,
            limit,
            offset,
        })
    }

    pub fn update_media_for_user(
        &self,
        id: &str,
        req: &UpdateMediaRequest,
        user: &UserInfo,
    ) -> Result<Option<MediaItem>> {
        {
            let conn = self.lock_conn()?;
            let exists: Option<String> = conn
                .query_row(
                    "SELECT id FROM media_items WHERE id = ?1 AND owner_id = ?2",
                    params![id, user.id],
                    |r| r.get(0),
                )
                .optional()?;
            if exists.is_none() {
                return Ok(None);
            }

            let now = Timestamp::now().to_string();
            let mut touched = false;
            if let Some(fav) = req.is_favorite {
                conn.execute(
                    "UPDATE media_items SET is_favorite = ?1, updated_at = ?2 WHERE id = ?3",
                    params![i32::from(fav), now, id],
                )?;
                touched = true;
            }
            if let Some(trashed) = req.is_trashed {
                conn.execute(
                    "UPDATE media_items SET is_trashed = ?1, updated_at = ?2 WHERE id = ?3",
                    params![i32::from(trashed), now, id],
                )?;
                touched = true;
            }
            if let Some(ref caption) = req.caption {
                let trimmed = caption.trim();
                let val: Option<&str> = if trimmed.is_empty() {
                    None
                } else {
                    Some(trimmed)
                };
                conn.execute(
                    "UPDATE media_items SET caption = ?1, updated_at = ?2 WHERE id = ?3",
                    params![val, now, id],
                )?;
                touched = true;
            }
            let _ = touched;
        }
        self.get_media_for_user(id, user)
    }

    pub fn batch_update_media_for_user(
        &self,
        ids: &[String],
        is_favorite: Option<bool>,
        is_trashed: Option<bool>,
        user: &UserInfo,
    ) -> Result<usize> {
        let now = Timestamp::now().to_string();
        let mut conn = self.lock_conn()?;
        let tx = conn.transaction()?;
        let mut updated = 0usize;
        for id in ids {
            let mut changed = false;
            if let Some(fav) = is_favorite {
                let n = tx.execute(
                    "UPDATE media_items SET is_favorite = ?1, updated_at = ?2
                     WHERE id = ?3 AND owner_id = ?4",
                    params![i32::from(fav), now, id, user.id],
                )?;
                if n > 0 {
                    changed = true;
                }
            }
            if let Some(trashed) = is_trashed {
                let n = tx.execute(
                    "UPDATE media_items SET is_trashed = ?1, updated_at = ?2
                     WHERE id = ?3 AND owner_id = ?4",
                    params![i32::from(trashed), now, id, user.id],
                )?;
                if n > 0 {
                    changed = true;
                }
            }
            if changed {
                updated += 1;
            }
        }
        tx.commit()?;
        Ok(updated)
    }

    pub fn delete_media_for_user(&self, id: &str, user: &UserInfo) -> Result<bool> {
        let now = Timestamp::now().to_string();
        let mut conn = self.lock_conn()?;
        let tx = conn.transaction()?;
        let owner_id: Option<Option<String>> = tx
            .query_row(
                "SELECT owner_id FROM media_items WHERE id = ?1 AND owner_id = ?2",
                params![id, user.id],
                |r| r.get(0),
            )
            .optional()?;
        let affected = tx.execute(
            "DELETE FROM media_items WHERE id = ?1 AND owner_id = ?2",
            params![id, user.id],
        )?;
        if affected > 0 {
            let rec_owner = owner_id.flatten();
            tx.execute(
                "INSERT OR REPLACE INTO deleted_media_log (id, owner_id, deleted_at) VALUES (?1, ?2, ?3)",
                params![id, rec_owner, now],
            )?;
        }
        tx.commit()?;
        Ok(affected > 0)
    }

    pub fn empty_trash_for_user(&self, user: &UserInfo) -> Result<Vec<(String, String)>> {
        let now = Timestamp::now().to_string();
        let mut conn = self.lock_conn()?;
        let tx = conn.transaction()?;
        let mut rows_out = Vec::new();
        let mut deleted_meta: Vec<(String, Option<String>)> = Vec::new();
        {
            let mut stmt = tx.prepare(
                "SELECT id, owner_id, relative_path, sha256 FROM media_items
                 WHERE is_trashed = 1 AND owner_id = ?1",
            )?;
            let mapped = stmt.query_map(params![user.id], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, Option<String>>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                ))
            })?;
            for r in mapped {
                let (id, owner_id, rel, sha) = r?;
                deleted_meta.push((id, owner_id));
                rows_out.push((rel, sha));
            }
        }
        tx.execute(
            "DELETE FROM media_items WHERE is_trashed = 1 AND owner_id = ?1",
            params![user.id],
        )?;
        for (id, owner_id) in deleted_meta {
            tx.execute(
                "INSERT OR REPLACE INTO deleted_media_log (id, owner_id, deleted_at) VALUES (?1, ?2, ?3)",
                params![id, owner_id, now],
            )?;
        }
        tx.commit()?;
        Ok(rows_out)
    }

    pub fn check_existing_hashes_for_user(
        &self,
        hashes: &[String],
        user: &UserInfo,
    ) -> Result<Vec<String>> {
        let conn = self.lock_conn()?;
        let mut stmt = conn.prepare(
            "SELECT sha256 FROM media_items WHERE sha256 = ?1 AND owner_id = ?2 LIMIT 1",
        )?;
        let mut existing = Vec::new();
        for h in hashes {
            let clean = h.trim().to_ascii_lowercase();
            if clean.len() != 64 || !clean.bytes().all(|b| b.is_ascii_hexdigit()) {
                continue;
            }
            if stmt
                .query_row(params![clean, user.id], |r| r.get::<_, String>(0))
                .optional()?
                .is_some()
            {
                existing.push(clean);
            }
        }
        Ok(existing)
    }

    pub fn list_timeline_buckets_for_user(
        &self,
        trashed: bool,
        favorite: Option<bool>,
        kind: Option<&str>,
        user: &UserInfo,
    ) -> Result<Vec<TimelineBucket>> {
        let conn = self.lock_conn()?;
        let mut where_clauses = vec!["is_trashed = ?".to_string(), "owner_id = ?".to_string()];
        let mut bind_values: Vec<Value> = vec![
            Value::Integer(i64::from(trashed)),
            Value::Text(user.id.clone()),
        ];
        if let Some(fav) = favorite {
            where_clauses.push("is_favorite = ?".to_string());
            bind_values.push(Value::Integer(i64::from(fav)));
        }
        if let Some(k) = kind {
            if k == "photo" || k == "video" {
                where_clauses.push("kind = ?".to_string());
                bind_values.push(Value::Text(k.to_string()));
            }
        }

        let sql = format!(
            "SELECT substr(taken_at, 1, 10) AS day, COUNT(*) AS cnt
             FROM media_items
             WHERE {}
             GROUP BY day
             ORDER BY day DESC",
            where_clauses.join(" AND ")
        );
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(rusqlite::params_from_iter(bind_values.iter()), |row| {
            Ok(TimelineBucket {
                date: row.get(0)?,
                count: row.get(1)?,
            })
        })?;
        let mut buckets = Vec::new();
        for row in rows {
            buckets.push(row?);
        }
        Ok(buckets)
    }

    pub fn sync_media_for_user(
        &self,
        query: &MediaSyncQuery,
        user: &UserInfo,
    ) -> Result<MediaSyncResponse> {
        let conn = self.lock_read_conn()?;
        let server_time = Timestamp::now().to_string();
        let limit = query.limit.unwrap_or(200).clamp(1, 500);
        let offset = query.offset.unwrap_or(0).max(0);

        let mut where_clauses = vec!["m.owner_id = ?".to_string()];
        let mut bind_values: Vec<Value> = vec![Value::Text(user.id.clone())];

        if let Some(trashed) = query.trashed {
            where_clauses.push("m.is_trashed = ?".to_string());
            bind_values.push(Value::Integer(i64::from(trashed)));
        }

        let mut deleted_ids = Vec::new();
        let order_sql = if let Some(ref since) = query.updated_after {
            let trimmed = since.trim();
            where_clauses.push("COALESCE(m.updated_at, m.created_at) > ?".to_string());
            bind_values.push(Value::Text(trimmed.to_string()));

            if offset == 0 {
                let mut del_stmt = conn.prepare(
                    "SELECT id FROM deleted_media_log
                     WHERE deleted_at > ?1 AND owner_id = ?2
                     ORDER BY deleted_at ASC",
                )?;
                let del_rows =
                    del_stmt.query_map(params![trimmed, user.id], |r| r.get::<_, String>(0))?;
                for r in del_rows {
                    deleted_ids.push(r?);
                }
            }
            "COALESCE(m.updated_at, m.created_at) ASC, m.id ASC"
        } else {
            "m.taken_at DESC, m.created_at DESC"
        };

        let where_sql = if where_clauses.is_empty() {
            "1=1".to_string()
        } else {
            where_clauses.join(" AND ")
        };

        let count_sql = format!("SELECT COUNT(*) FROM media_items m WHERE {where_sql}");
        let total: i64 = conn.query_row(
            &count_sql,
            rusqlite::params_from_iter(bind_values.iter()),
            |row| row.get(0),
        )?;

        let data_sql = format!(
            "SELECT m.* FROM media_items m WHERE {where_sql} ORDER BY {order_sql} LIMIT ? OFFSET ?"
        );
        bind_values.push(Value::Integer(limit));
        bind_values.push(Value::Integer(offset));

        let mut stmt = conn.prepare(&data_sql)?;
        let rows = stmt.query_map(
            rusqlite::params_from_iter(bind_values.iter()),
            row_to_media_item,
        )?;
        let mut items = Vec::new();
        for row in rows {
            items.push(row?);
        }
        let has_more = offset + i64::try_from(items.len()).unwrap_or(i64::MAX) < total;

        Ok(MediaSyncResponse {
            items,
            deleted_ids,
            server_time,
            total,
            has_more,
        })
    }

    pub fn list_albums_for_user(&self, user: &UserInfo) -> Result<Vec<Album>> {
        let conn = self.lock_read_conn()?;
        let mut stmt = conn.prepare(
            "SELECT a.id, a.name, a.description,
                    COALESCE(a.cover_media_id, (
                        SELECT ai.media_id FROM album_items ai
                        INNER JOIN media_items m ON m.id = ai.media_id
                        WHERE ai.album_id = a.id AND m.is_trashed = 0
                        ORDER BY m.taken_at DESC LIMIT 1
                    )) AS cover_media_id,
                    (
                        SELECT COUNT(*) FROM album_items ai
                        INNER JOIN media_items m ON m.id = ai.media_id
                        WHERE ai.album_id = a.id AND m.is_trashed = 0
                    ) AS item_count,
                    a.created_at,
                    CASE WHEN a.owner_id != ?1 THEN 1 ELSE 0 END AS is_shared,
                    CASE WHEN a.owner_id != ?1 THEN u.username ELSE NULL END AS owner_username
             FROM albums a
             LEFT JOIN users u ON u.id = a.owner_id
             WHERE a.owner_id = ?1
                OR EXISTS (SELECT 1 FROM album_shares s WHERE s.album_id = a.id AND s.user_id = ?1)
             ORDER BY a.created_at DESC",
        )?;
        let rows = stmt.query_map(params![user.id], |row| {
            let shared_int: i32 = row.get(6)?;
            Ok(Album {
                id: row.get(0)?,
                name: row.get(1)?,
                description: row.get(2)?,
                cover_media_id: row.get(3)?,
                item_count: row.get(4)?,
                created_at: row.get(5)?,
                is_shared: shared_int != 0,
                owner_username: row.get(7)?,
            })
        })?;
        let mut albums = Vec::new();
        for r in rows {
            albums.push(r?);
        }
        Ok(albums)
    }

    pub fn create_album_for_user(
        &self,
        name: &str,
        description: Option<&str>,
        owner_id: &str,
    ) -> Result<Album> {
        let id = Uuid::new_v4().to_string();
        let now = Timestamp::now().to_string();
        let conn = self.lock_conn()?;
        conn.execute(
            "INSERT INTO albums (id, name, description, created_at, owner_id) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![id, name, description, now, owner_id],
        )?;
        Ok(Album {
            id,
            name: name.to_string(),
            description: description.map(std::string::ToString::to_string),
            cover_media_id: None,
            item_count: 0,
            created_at: now,
            is_shared: false,
            owner_username: None,
        })
    }

    pub fn update_album_for_user(
        &self,
        id: &str,
        req: &UpdateAlbumRequest,
        user: &UserInfo,
    ) -> Result<Option<Album>> {
        let conn = self.lock_conn()?;
        let exists: Option<String> = conn
            .query_row(
                "SELECT id FROM albums WHERE id = ?1 AND owner_id = ?2",
                params![id, user.id],
                |r| r.get(0),
            )
            .optional()?;
        if exists.is_none() {
            return Ok(None);
        }

        if let Some(ref name) = req.name {
            let trimmed = name.trim();
            if !trimmed.is_empty() {
                conn.execute(
                    "UPDATE albums SET name = ?1 WHERE id = ?2",
                    params![trimmed, id],
                )?;
            }
        }
        if let Some(ref desc) = req.description {
            let trimmed = desc.trim();
            let val: Option<&str> = if trimmed.is_empty() {
                None
            } else {
                Some(trimmed)
            };
            conn.execute(
                "UPDATE albums SET description = ?1 WHERE id = ?2",
                params![val, id],
            )?;
        }
        if let Some(ref cover) = req.cover_media_id {
            let trimmed = cover.trim();
            let val: Option<&str> = if trimmed.is_empty() {
                None
            } else {
                Some(trimmed)
            };
            if let Some(cover_id) = val {
                let owns_cover: Option<String> = conn
                    .query_row(
                        "SELECT id FROM media_items WHERE id = ?1 AND owner_id = ?2 LIMIT 1",
                        params![cover_id, user.id],
                        |r| r.get(0),
                    )
                    .optional()?;
                if owns_cover.is_none() {
                    return Err(anyhow!("Invalid cover_media_id"));
                }
            }
            conn.execute(
                "UPDATE albums SET cover_media_id = ?1 WHERE id = ?2",
                params![val, id],
            )?;
        }

        let album = conn
            .query_row(
                "SELECT a.id, a.name, a.description,
                        COALESCE(a.cover_media_id, (
                            SELECT ai.media_id FROM album_items ai
                            INNER JOIN media_items m ON m.id = ai.media_id
                            WHERE ai.album_id = a.id AND m.is_trashed = 0
                            ORDER BY m.taken_at DESC LIMIT 1
                        )) AS cover_media_id,
                        (
                            SELECT COUNT(*) FROM album_items ai
                            INNER JOIN media_items m ON m.id = ai.media_id
                            WHERE ai.album_id = a.id AND m.is_trashed = 0
                        ) AS item_count,
                        a.created_at
                 FROM albums a
                 WHERE a.id = ?1",
                params![id],
                |row| {
                    Ok(Album {
                        id: row.get(0)?,
                        name: row.get(1)?,
                        description: row.get(2)?,
                        cover_media_id: row.get(3)?,
                        item_count: row.get(4)?,
                        created_at: row.get(5)?,
                        is_shared: false,
                        owner_username: None,
                    })
                },
            )
            .optional()?;
        Ok(album)
    }

    pub fn delete_album_for_user(&self, id: &str, user: &UserInfo) -> Result<bool> {
        let conn = self.lock_conn()?;
        let affected = conn.execute(
            "DELETE FROM albums WHERE id = ?1 AND owner_id = ?2",
            params![id, user.id],
        )?;
        Ok(affected > 0)
    }

    pub fn add_items_to_album_for_user(
        &self,
        album_id: &str,
        media_ids: &[String],
        user: &UserInfo,
    ) -> Result<Option<usize>> {
        let mut conn = self.lock_conn()?;
        let owns_album: Option<String> = conn
            .query_row(
                "SELECT id FROM albums WHERE id = ?1 AND owner_id = ?2",
                params![album_id, user.id],
                |r| r.get(0),
            )
            .optional()?;
        if owns_album.is_none() {
            return Ok(None);
        }

        let now = Timestamp::now().to_string();
        let tx = conn.transaction()?;
        let mut added = 0;
        for media_id in media_ids {
            let allowed: Option<String> = tx
                .query_row(
                    "SELECT id FROM media_items WHERE id = ?1 AND owner_id = ?2",
                    params![media_id, user.id],
                    |r| r.get(0),
                )
                .optional()?;
            if allowed.is_some() {
                added += tx.execute(
                    "INSERT OR IGNORE INTO album_items (album_id, media_id, added_at) VALUES (?1, ?2, ?3)",
                    params![album_id, media_id, now],
                )?;
            }
        }
        tx.commit()?;
        Ok(Some(added))
    }

    pub fn remove_item_from_album_for_user(
        &self,
        album_id: &str,
        media_id: &str,
        user: &UserInfo,
    ) -> Result<bool> {
        let conn = self.lock_conn()?;
        let affected = conn.execute(
            "DELETE FROM album_items
             WHERE album_id = ?1 AND media_id = ?2
               AND EXISTS (SELECT 1 FROM albums a WHERE a.id = ?1 AND a.owner_id = ?3)",
            params![album_id, media_id, user.id],
        )?;
        Ok(affected > 0)
    }

    pub fn get_stats_for_user(&self, user: &UserInfo) -> Result<LibraryStats> {
        let conn = self.lock_read_conn()?;
        let scope = "owner_id = ?1";
        let uid = &user.id;

        let total_items: i64 = conn.query_row(
            &format!("SELECT COUNT(*) FROM media_items WHERE is_trashed = 0 AND {scope}"),
            params![uid],
            |r| r.get(0),
        )?;
        let total_photos: i64 = conn.query_row(
            &format!("SELECT COUNT(*) FROM media_items WHERE is_trashed = 0 AND kind = 'photo' AND {scope}"),
            params![uid],
            |r| r.get(0),
        )?;
        let total_videos: i64 = conn.query_row(
            &format!("SELECT COUNT(*) FROM media_items WHERE is_trashed = 0 AND kind = 'video' AND {scope}"),
            params![uid],
            |r| r.get(0),
        )?;
        let total_favorites: i64 = conn.query_row(
            &format!("SELECT COUNT(*) FROM media_items WHERE is_trashed = 0 AND is_favorite = 1 AND {scope}"),
            params![uid],
            |r| r.get(0),
        )?;
        let total_trashed: i64 = conn.query_row(
            &format!("SELECT COUNT(*) FROM media_items WHERE is_trashed = 1 AND {scope}"),
            params![uid],
            |r| r.get(0),
        )?;
        let total_albums: i64 = conn.query_row(
            &format!("SELECT COUNT(*) FROM albums WHERE {scope}"),
            params![uid],
            |r| r.get(0),
        )?;
        let total_size_bytes: i64 = conn.query_row(
            &format!("SELECT COALESCE(SUM(size_bytes), 0) FROM media_items WHERE {scope}"),
            params![uid],
            |r| r.get(0),
        )?;

        Ok(LibraryStats {
            total_items,
            total_photos,
            total_videos,
            total_favorites,
            total_trashed,
            total_albums,
            total_size_bytes,
        })
    }

    pub fn user_count(&self) -> Result<i64> {
        let conn = self.lock_conn()?;
        let count: i64 = conn.query_row("SELECT COUNT(*) FROM users", [], |r| r.get(0))?;
        Ok(count)
    }

    /// Atomically creates the first admin user only if zero users exist (prevents setup TOCTOU race).
    pub fn create_initial_admin(
        &self,
        username: &str,
        display_name: Option<&str>,
        password_hash: &str,
    ) -> Result<Option<UserInfo>> {
        let mut conn = self.lock_conn()?;
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let count: i64 = tx.query_row("SELECT COUNT(*) FROM users", [], |r| r.get(0))?;
        if count > 0 {
            return Ok(None);
        }
        let id = Uuid::new_v4().to_string();
        let now = Timestamp::now().to_string();
        tx.execute(
            "INSERT INTO users (id, username, display_name, password_hash, is_admin, created_at)
             VALUES (?1, ?2, ?3, ?4, 1, ?5)",
            params![id, username, display_name, password_hash, now],
        )?;
        tx.commit()?;
        Ok(Some(UserInfo {
            id,
            username: username.to_string(),
            display_name: display_name.map(std::string::ToString::to_string),
            is_admin: true,
            created_at: now,
            quota_bytes: None,
        }))
    }

    pub fn create_user(
        &self,
        username: &str,
        display_name: Option<&str>,
        password_hash: &str,
        is_admin: bool,
    ) -> Result<UserInfo> {
        self.create_user_with_quota(username, display_name, password_hash, is_admin, None)
    }

    pub fn create_user_with_quota(
        &self,
        username: &str,
        display_name: Option<&str>,
        password_hash: &str,
        is_admin: bool,
        quota_bytes: Option<i64>,
    ) -> Result<UserInfo> {
        let id = Uuid::new_v4().to_string();
        let now = Timestamp::now().to_string();
        let clean_quota = quota_bytes.filter(|&q| q > 0);
        let conn = self.lock_conn()?;
        conn.execute(
            "INSERT INTO users (id, username, display_name, password_hash, is_admin, quota_bytes, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                id,
                username,
                display_name,
                password_hash,
                i32::from(is_admin),
                clean_quota,
                now
            ],
        )?;
        Ok(UserInfo {
            id,
            username: username.to_string(),
            display_name: display_name.map(std::string::ToString::to_string),
            is_admin,
            created_at: now,
            quota_bytes: clean_quota,
        })
    }

    pub fn get_user_with_hash_by_username(
        &self,
        username: &str,
    ) -> Result<Option<(UserInfo, String)>> {
        let conn = self.lock_conn()?;
        let mut stmt = conn.prepare(
            "SELECT id, username, display_name, password_hash, is_admin, quota_bytes, created_at
             FROM users WHERE username = ?1 LIMIT 1",
        )?;
        let res = stmt
            .query_row(params![username], |row| {
                let is_admin_int: i32 = row.get(4)?;
                let hash: String = row.get(3)?;
                Ok((
                    UserInfo {
                        id: row.get(0)?,
                        username: row.get(1)?,
                        display_name: row.get(2)?,
                        is_admin: is_admin_int != 0,
                        quota_bytes: row.get(5)?,
                        created_at: row.get(6)?,
                    },
                    hash,
                ))
            })
            .optional()?;
        Ok(res)
    }

    pub fn get_user_with_hash_by_id(&self, id: &str) -> Result<Option<(UserInfo, String)>> {
        let conn = self.lock_conn()?;
        let mut stmt = conn.prepare(
            "SELECT id, username, display_name, password_hash, is_admin, quota_bytes, created_at
             FROM users WHERE id = ?1 LIMIT 1",
        )?;
        let res = stmt
            .query_row(params![id], |row| {
                let is_admin_int: i32 = row.get(4)?;
                let hash: String = row.get(3)?;
                Ok((
                    UserInfo {
                        id: row.get(0)?,
                        username: row.get(1)?,
                        display_name: row.get(2)?,
                        is_admin: is_admin_int != 0,
                        quota_bytes: row.get(5)?,
                        created_at: row.get(6)?,
                    },
                    hash,
                ))
            })
            .optional()?;
        Ok(res)
    }

    pub fn list_users(&self) -> Result<Vec<UserInfo>> {
        let conn = self.lock_conn()?;
        let mut stmt = conn.prepare(
            "SELECT id, username, display_name, is_admin, quota_bytes, created_at FROM users ORDER BY created_at ASC",
        )?;
        let rows = stmt.query_map([], |row| {
            let is_admin_int: i32 = row.get(3)?;
            Ok(UserInfo {
                id: row.get(0)?,
                username: row.get(1)?,
                display_name: row.get(2)?,
                is_admin: is_admin_int != 0,
                quota_bytes: row.get(4)?,
                created_at: row.get(5)?,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    pub fn update_user_password(&self, user_id: &str, new_hash: &str) -> Result<bool> {
        let conn = self.lock_conn()?;
        let affected = conn.execute(
            "UPDATE users SET password_hash = ?1 WHERE id = ?2",
            params![new_hash, user_id],
        )?;
        Ok(affected > 0)
    }

    pub fn update_user_profile(
        &self,
        user_id: &str,
        display_name: Option<&str>,
        new_hash: &str,
        is_admin: bool,
    ) -> Result<bool> {
        let conn = self.lock_conn()?;
        let affected = conn.execute(
            "UPDATE users SET display_name = ?1, password_hash = ?2, is_admin = ?3 WHERE id = ?4",
            params![display_name, new_hash, i32::from(is_admin), user_id],
        )?;
        Ok(affected > 0)
    }

    pub fn user_exists(&self, user_id: &str) -> Result<bool> {
        let conn = self.lock_conn()?;
        let exists: Option<String> = conn
            .query_row(
                "SELECT id FROM users WHERE id = ?1 LIMIT 1",
                params![user_id],
                |r| r.get(0),
            )
            .optional()?;
        Ok(exists.is_some())
    }

    pub fn admin_count(&self) -> Result<i64> {
        let conn = self.lock_conn()?;
        let count: i64 =
            conn.query_row("SELECT COUNT(*) FROM users WHERE is_admin = 1", [], |r| {
                r.get(0)
            })?;
        Ok(count)
    }

    pub fn delete_sessions_for_user(&self, user_id: &str) -> Result<()> {
        let conn = self.lock_conn()?;
        conn.execute("DELETE FROM sessions WHERE user_id = ?1", params![user_id])?;
        Ok(())
    }

    pub fn delete_sessions_for_user_except(
        &self,
        user_id: &str,
        keep_token_hash: &str,
    ) -> Result<()> {
        let conn = self.lock_conn()?;
        conn.execute(
            "DELETE FROM sessions WHERE user_id = ?1 AND token_hash != ?2",
            params![user_id, keep_token_hash],
        )?;
        Ok(())
    }

    pub fn update_user_by_admin(
        &self,
        user_id: &str,
        display_name: Option<Option<&str>>,
        is_admin: Option<bool>,
        new_hash: Option<&str>,
        quota_bytes: Option<Option<i64>>,
    ) -> Result<Option<UserInfo>> {
        let conn = self.lock_conn()?;
        let existing: Option<String> = conn
            .query_row(
                "SELECT id FROM users WHERE id = ?1 LIMIT 1",
                params![user_id],
                |r| r.get(0),
            )
            .optional()?;
        if existing.is_none() {
            return Ok(None);
        }

        if let Some(dn) = display_name {
            conn.execute(
                "UPDATE users SET display_name = ?1 WHERE id = ?2",
                params![dn, user_id],
            )?;
        }
        if let Some(admin) = is_admin {
            conn.execute(
                "UPDATE users SET is_admin = ?1 WHERE id = ?2",
                params![i32::from(admin), user_id],
            )?;
        }
        if let Some(hash) = new_hash {
            conn.execute(
                "UPDATE users SET password_hash = ?1 WHERE id = ?2",
                params![hash, user_id],
            )?;
        }
        if let Some(quota) = quota_bytes {
            conn.execute(
                "UPDATE users SET quota_bytes = ?1 WHERE id = ?2",
                params![quota, user_id],
            )?;
        }

        let updated = conn
            .query_row(
                "SELECT id, username, display_name, is_admin, quota_bytes, created_at FROM users WHERE id = ?1",
                params![user_id],
                |row| {
                    let is_admin_int: i32 = row.get(3)?;
                    Ok(UserInfo {
                        id: row.get(0)?,
                        username: row.get(1)?,
                        display_name: row.get(2)?,
                        is_admin: is_admin_int != 0,
                        quota_bytes: row.get(4)?,
                        created_at: row.get(5)?,
                    })
                },
            )
            .optional()?;
        Ok(updated)
    }

    pub fn delete_user_and_data(&self, user_id: &str) -> Result<Option<Vec<String>>> {
        let mut conn = self.lock_conn()?;
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let exists: Option<String> = tx
            .query_row(
                "SELECT id FROM users WHERE id = ?1 LIMIT 1",
                params![user_id],
                |r| r.get(0),
            )
            .optional()?;
        if exists.is_none() {
            return Ok(None);
        }

        let mut sha256s = Vec::new();
        {
            let mut stmt =
                tx.prepare("SELECT DISTINCT sha256 FROM media_items WHERE owner_id = ?1")?;
            let rows = stmt.query_map(params![user_id], |r| r.get::<_, String>(0))?;
            for r in rows {
                sha256s.push(r?);
            }
        }

        tx.execute("DELETE FROM sessions WHERE user_id = ?1", params![user_id])?;
        tx.execute("DELETE FROM albums WHERE owner_id = ?1", params![user_id])?;
        tx.execute(
            "DELETE FROM media_items WHERE owner_id = ?1",
            params![user_id],
        )?;
        tx.execute(
            "DELETE FROM deleted_media_log WHERE owner_id = ?1",
            params![user_id],
        )?;
        tx.execute("DELETE FROM users WHERE id = ?1", params![user_id])?;
        tx.commit()?;
        Ok(Some(sha256s))
    }

    /// Resolves the target user ID for migrating legacy unowned/flat-directory media.
    pub fn resolve_legacy_owner_id(&self) -> Result<Option<String>> {
        let conn = self.lock_conn()?;
        let user_count: i64 = conn.query_row("SELECT COUNT(*) FROM users", [], |r| r.get(0))?;
        if user_count == 0 {
            return Ok(None);
        }
        if user_count == 1 {
            return conn
                .query_row("SELECT id FROM users LIMIT 1", [], |r| r.get(0))
                .optional()
                .map_err(Into::into);
        }

        let mut stmt = conn.prepare(
            "SELECT DISTINCT owner_id FROM media_items WHERE owner_id IS NOT NULL LIMIT 2",
        )?;
        let owners: Vec<String> = stmt
            .query_map([], |r| r.get(0))?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        if owners.len() == 1 {
            return Ok(Some(owners[0].clone()));
        }

        conn.query_row(
            "SELECT id FROM users WHERE is_admin = 1 ORDER BY created_at ASC LIMIT 1",
            [],
            |r| r.get(0),
        )
        .optional()
        .map_err(Into::into)
    }

    pub fn backfill_null_owners(&self, owner_id: &str) -> Result<usize> {
        let mut conn = self.lock_conn()?;
        let tx = conn.transaction()?;
        let mut total = 0usize;
        total += tx.execute(
            "UPDATE media_items SET owner_id = ?1 WHERE owner_id IS NULL",
            params![owner_id],
        )?;
        total += tx.execute(
            "UPDATE albums SET owner_id = ?1 WHERE owner_id IS NULL",
            params![owner_id],
        )?;
        total += tx.execute(
            "UPDATE deleted_media_log SET owner_id = ?1 WHERE owner_id IS NULL",
            params![owner_id],
        )?;
        tx.commit()?;
        Ok(total)
    }

    pub fn rewrite_legacy_relative_paths(&self, owner_id: &str) -> Result<usize> {
        let conn = self.lock_conn()?;
        let affected = conn.execute(
            "UPDATE media_items
             SET relative_path = 'users/' || owner_id || '/' || relative_path
             WHERE owner_id = ?1 AND relative_path NOT LIKE 'users/%'",
            params![owner_id],
        )?;
        Ok(affected)
    }

    pub fn create_session(&self, token_hash: &str, user_id: &str, expires_at: &str) -> Result<()> {
        let now = Timestamp::now().to_string();
        let conn = self.lock_conn()?;
        let _ = conn.execute("DELETE FROM sessions WHERE expires_at <= ?1", params![now]);
        conn.execute(
            "INSERT INTO sessions (token_hash, user_id, expires_at, created_at)
             VALUES (?1, ?2, ?3, ?4)",
            params![token_hash, user_id, expires_at, now],
        )?;
        Ok(())
    }

    pub fn get_user_by_session(&self, token_hash: &str) -> Result<Option<UserInfo>> {
        let now = Timestamp::now().to_string();
        let res = {
            let conn = self.lock_read_conn()?;
            let mut stmt = conn.prepare(
                "SELECT u.id, u.username, u.display_name, u.is_admin, u.quota_bytes, u.created_at, s.expires_at
                 FROM sessions s
                 INNER JOIN users u ON u.id = s.user_id
                 WHERE s.token_hash = ?1 LIMIT 1",
            )?;
            stmt.query_row(params![token_hash], |row| {
                let is_admin_int: i32 = row.get(3)?;
                let expires_at: String = row.get(6)?;
                Ok((
                    UserInfo {
                        id: row.get(0)?,
                        username: row.get(1)?,
                        display_name: row.get(2)?,
                        is_admin: is_admin_int != 0,
                        quota_bytes: row.get(4)?,
                        created_at: row.get(5)?,
                    },
                    expires_at,
                ))
            })
            .optional()?
        };

        if let Some((user, expires_at)) = res {
            if expires_at > now {
                return Ok(Some(user));
            }
            if let Ok(wconn) = self.lock_conn() {
                let _ = wconn.execute(
                    "DELETE FROM sessions WHERE token_hash = ?1",
                    params![token_hash],
                );
            }
        }
        Ok(None)
    }

    pub fn delete_session(&self, token_hash: &str) -> Result<()> {
        let conn = self.lock_conn()?;
        conn.execute(
            "DELETE FROM sessions WHERE token_hash = ?1",
            params![token_hash],
        )?;
        Ok(())
    }

    pub fn get_user_used_bytes(&self, user_id: &str) -> Result<i64> {
        let conn = self.lock_conn()?;
        let used: i64 = conn.query_row(
            "SELECT COALESCE(SUM(size_bytes), 0) FROM media_items WHERE owner_id = ?1",
            params![user_id],
            |r| r.get(0),
        )?;
        Ok(used)
    }

    pub fn get_allow_registration(&self) -> Result<bool> {
        let conn = self.lock_conn()?;
        let val: Option<String> = conn
            .query_row(
                "SELECT value FROM app_settings WHERE key = 'allow_registration' LIMIT 1",
                [],
                |r| r.get(0),
            )
            .optional()?;
        Ok(matches!(val.as_deref(), Some("true" | "1")))
    }

    pub fn set_allow_registration(&self, allowed: bool) -> Result<()> {
        let conn = self.lock_conn()?;
        let val = if allowed { "true" } else { "false" };
        conn.execute(
            "INSERT OR REPLACE INTO app_settings (key, value) VALUES ('allow_registration', ?1)",
            params![val],
        )?;
        Ok(())
    }

    pub fn create_invite(
        &self,
        token_hash: &str,
        created_by: &str,
        is_admin: bool,
        quota_bytes: Option<i64>,
        expires_at: &str,
    ) -> Result<InviteInfo> {
        let id = Uuid::new_v4().to_string();
        let now = Timestamp::now().to_string();
        let clean_quota = quota_bytes.filter(|&q| q > 0);
        let conn = self.lock_conn()?;
        conn.execute(
            "INSERT INTO invites (id, token_hash, created_by, is_admin, quota_bytes, expires_at, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                id,
                token_hash,
                created_by,
                i32::from(is_admin),
                clean_quota,
                expires_at,
                now
            ],
        )?;
        Ok(InviteInfo {
            id,
            is_admin,
            quota_bytes: clean_quota,
            expires_at: expires_at.to_string(),
            created_at: now,
        })
    }

    pub fn list_invites(&self) -> Result<Vec<InviteInfo>> {
        let now = Timestamp::now().to_string();
        let conn = self.lock_conn()?;
        let mut stmt = conn.prepare(
            "SELECT id, is_admin, quota_bytes, expires_at, created_at
             FROM invites
             WHERE used_at IS NULL AND expires_at > ?1
             ORDER BY created_at DESC",
        )?;
        let rows = stmt.query_map(params![now], |row| {
            let is_admin_int: i32 = row.get(1)?;
            Ok(InviteInfo {
                id: row.get(0)?,
                is_admin: is_admin_int != 0,
                quota_bytes: row.get(2)?,
                expires_at: row.get(3)?,
                created_at: row.get(4)?,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    pub fn delete_invite(&self, id: &str) -> Result<bool> {
        let conn = self.lock_conn()?;
        let affected = conn.execute("DELETE FROM invites WHERE id = ?1", params![id])?;
        Ok(affected > 0)
    }

    pub fn redeem_invite_and_create_user(
        &self,
        token_hash: &str,
        username: &str,
        display_name: Option<&str>,
        password_hash: &str,
    ) -> Result<Option<UserInfo>> {
        struct InviteRow {
            id: String,
            is_admin_int: i32,
            quota_bytes: Option<i64>,
            expires_at: String,
            used_at: Option<String>,
        }

        let now = Timestamp::now().to_string();
        let mut conn = self.lock_conn()?;
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;

        let row: Option<InviteRow> = tx
            .query_row(
                "SELECT id, is_admin, quota_bytes, expires_at, used_at
                 FROM invites WHERE token_hash = ?1 LIMIT 1",
                params![token_hash],
                |r| {
                    Ok(InviteRow {
                        id: r.get(0)?,
                        is_admin_int: r.get(1)?,
                        quota_bytes: r.get(2)?,
                        expires_at: r.get(3)?,
                        used_at: r.get(4)?,
                    })
                },
            )
            .optional()?;

        let Some(inv) = row else {
            return Ok(None);
        };
        if inv.used_at.is_some() || inv.expires_at <= now {
            return Ok(None);
        }

        let user_id = Uuid::new_v4().to_string();
        let is_admin = inv.is_admin_int != 0;
        let is_admin_int = inv.is_admin_int;
        let quota_bytes = inv.quota_bytes;
        let invite_id = inv.id;
        tx.execute(
            "INSERT INTO users (id, username, display_name, password_hash, is_admin, quota_bytes, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                user_id,
                username,
                display_name,
                password_hash,
                is_admin_int,
                quota_bytes,
                now
            ],
        )?;
        tx.execute(
            "UPDATE invites SET used_at = ?1, used_by = ?2 WHERE id = ?3",
            params![now, user_id, invite_id],
        )?;
        tx.commit()?;

        Ok(Some(UserInfo {
            id: user_id,
            username: username.to_string(),
            display_name: display_name.map(std::string::ToString::to_string),
            is_admin,
            quota_bytes,
            created_at: now,
        }))
    }

    pub fn list_album_shares(
        &self,
        album_id: &str,
        owner: &UserInfo,
    ) -> Result<Option<Vec<AlbumShareInfo>>> {
        let conn = self.lock_conn()?;
        let owns: Option<String> = conn
            .query_row(
                "SELECT id FROM albums WHERE id = ?1 AND owner_id = ?2",
                params![album_id, owner.id],
                |r| r.get(0),
            )
            .optional()?;
        if owns.is_none() {
            return Ok(None);
        }

        let mut stmt = conn.prepare(
            "SELECT s.user_id, u.username, u.display_name, s.role, s.created_at
             FROM album_shares s
             INNER JOIN users u ON u.id = s.user_id
             WHERE s.album_id = ?1
             ORDER BY s.created_at ASC",
        )?;
        let rows = stmt.query_map(params![album_id], |r| {
            Ok(AlbumShareInfo {
                user_id: r.get(0)?,
                username: r.get(1)?,
                display_name: r.get(2)?,
                role: r.get(3)?,
                created_at: r.get(4)?,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(Some(out))
    }

    pub fn add_album_share_by_username(
        &self,
        album_id: &str,
        target_username: &str,
        role: &str,
        owner: &UserInfo,
    ) -> Result<Option<AlbumShareInfo>> {
        let conn = self.lock_conn()?;
        let owns: Option<String> = conn
            .query_row(
                "SELECT id FROM albums WHERE id = ?1 AND owner_id = ?2",
                params![album_id, owner.id],
                |r| r.get(0),
            )
            .optional()?;
        if owns.is_none() {
            return Ok(None);
        }

        let target: Option<(String, String, Option<String>)> = conn
            .query_row(
                "SELECT id, username, display_name FROM users WHERE username = ?1 LIMIT 1",
                params![target_username],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        let Some((target_id, uname, dname)) = target else {
            return Err(anyhow!("User '{target_username}' not found"));
        };
        if target_id == owner.id {
            return Err(anyhow!("Cannot share an album with yourself"));
        }

        let now = Timestamp::now().to_string();
        conn.execute(
            "INSERT OR REPLACE INTO album_shares (album_id, user_id, role, created_at)
             VALUES (?1, ?2, ?3, ?4)",
            params![album_id, target_id, role, now],
        )?;
        Ok(Some(AlbumShareInfo {
            user_id: target_id,
            username: uname,
            display_name: dname,
            role: role.to_string(),
            created_at: now,
        }))
    }

    pub fn remove_album_share(
        &self,
        album_id: &str,
        target_user_id: &str,
        owner: &UserInfo,
    ) -> Result<bool> {
        let conn = self.lock_conn()?;
        let affected = conn.execute(
            "DELETE FROM album_shares
             WHERE album_id = ?1 AND user_id = ?2
               AND EXISTS (SELECT 1 FROM albums a WHERE a.id = ?1 AND a.owner_id = ?3)",
            params![album_id, target_user_id, owner.id],
        )?;
        Ok(affected > 0)
    }

    pub fn list_share_links(
        &self,
        album_id: &str,
        owner: &UserInfo,
    ) -> Result<Option<Vec<ShareLinkInfo>>> {
        let conn = self.lock_conn()?;
        let owns: Option<String> = conn
            .query_row(
                "SELECT id FROM albums WHERE id = ?1 AND owner_id = ?2",
                params![album_id, owner.id],
                |r| r.get(0),
            )
            .optional()?;
        if owns.is_none() {
            return Ok(None);
        }

        let now = Timestamp::now().to_string();
        let mut stmt = conn.prepare(
            "SELECT id, token, expires_at, created_at
             FROM share_links
             WHERE album_id = ?1 AND (expires_at IS NULL OR expires_at > ?2)
             ORDER BY created_at DESC",
        )?;
        let rows = stmt.query_map(params![album_id, now], |r| {
            Ok(ShareLinkInfo {
                id: r.get(0)?,
                token: r.get(1)?,
                expires_at: r.get(2)?,
                created_at: r.get(3)?,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(Some(out))
    }

    pub fn create_share_link(
        &self,
        album_id: &str,
        token: &str,
        expires_at: Option<&str>,
        owner: &UserInfo,
    ) -> Result<Option<ShareLinkInfo>> {
        let conn = self.lock_conn()?;
        let owns: Option<String> = conn
            .query_row(
                "SELECT id FROM albums WHERE id = ?1 AND owner_id = ?2",
                params![album_id, owner.id],
                |r| r.get(0),
            )
            .optional()?;
        if owns.is_none() {
            return Ok(None);
        }

        let id = Uuid::new_v4().to_string();
        let now = Timestamp::now().to_string();
        conn.execute(
            "INSERT INTO share_links (id, token, album_id, created_by, expires_at, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![id, token, album_id, owner.id, expires_at, now],
        )?;
        Ok(Some(ShareLinkInfo {
            id,
            token: token.to_string(),
            expires_at: expires_at.map(std::string::ToString::to_string),
            created_at: now,
        }))
    }

    pub fn delete_share_link(
        &self,
        album_id: &str,
        link_id: &str,
        owner: &UserInfo,
    ) -> Result<bool> {
        let conn = self.lock_conn()?;
        let affected = conn.execute(
            "DELETE FROM share_links
             WHERE id = ?1 AND album_id = ?2
               AND EXISTS (SELECT 1 FROM albums a WHERE a.id = ?2 AND a.owner_id = ?3)",
            params![link_id, album_id, owner.id],
        )?;
        Ok(affected > 0)
    }

    pub fn get_public_share_album(
        &self,
        token: &str,
    ) -> Result<Option<(Album, Vec<PublicMediaItem>)>> {
        let now = Timestamp::now().to_string();
        let conn = self.lock_read_conn()?;
        let album: Option<Album> = conn
            .query_row(
                "SELECT a.id, a.name, a.description, a.cover_media_id,
                        (
                            SELECT COUNT(*) FROM album_items ai
                            INNER JOIN media_items m ON m.id = ai.media_id
                            WHERE ai.album_id = a.id AND m.is_trashed = 0
                        ) AS item_count,
                        a.created_at,
                        u.username
                 FROM share_links sl
                 INNER JOIN albums a ON a.id = sl.album_id
                 LEFT JOIN users u ON u.id = a.owner_id
                 WHERE sl.token = ?1 AND (sl.expires_at IS NULL OR sl.expires_at > ?2)
                 LIMIT 1",
                params![token, now],
                |row| {
                    Ok(Album {
                        id: row.get(0)?,
                        name: row.get(1)?,
                        description: row.get(2)?,
                        cover_media_id: row.get(3)?,
                        item_count: row.get(4)?,
                        created_at: row.get(5)?,
                        is_shared: true,
                        owner_username: row.get(6)?,
                    })
                },
            )
            .optional()?;

        let Some(album) = album else {
            return Ok(None);
        };

        let mut stmt = conn.prepare(
            "SELECT m.* FROM media_items m
             INNER JOIN album_items ai ON ai.media_id = m.id
             WHERE ai.album_id = ?1 AND m.is_trashed = 0
             ORDER BY m.taken_at DESC, m.created_at DESC",
        )?;
        let rows = stmt.query_map(params![album.id], row_to_media_item)?;
        let mut items = Vec::new();
        for r in rows {
            items.push(PublicMediaItem::from(r?));
        }
        Ok(Some((album, items)))
    }

    pub fn get_public_share_media_item(
        &self,
        token: &str,
        media_id: &str,
    ) -> Result<Option<MediaItem>> {
        let now = Timestamp::now().to_string();
        let conn = self.lock_read_conn()?;
        let item = conn
            .query_row(
                "SELECT m.* FROM media_items m
                 INNER JOIN album_items ai ON ai.media_id = m.id
                 INNER JOIN share_links sl ON sl.album_id = ai.album_id
                 WHERE sl.token = ?1
                   AND m.id = ?2
                   AND m.is_trashed = 0
                   AND (sl.expires_at IS NULL OR sl.expires_at > ?3)
                 LIMIT 1",
                params![token, media_id, now],
                row_to_media_item,
            )
            .optional()?;
        Ok(item)
    }
}

fn ensure_column(conn: &Connection, table: &str, column: &str, col_def: &str) -> Result<()> {
    let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})"))?;
    let mut rows = stmt.query([])?;
    let mut exists = false;
    while let Some(row) = rows.next()? {
        let name: String = row.get(1)?;
        if name == column {
            exists = true;
            break;
        }
    }
    drop(rows);
    drop(stmt);
    if !exists {
        conn.execute(
            &format!("ALTER TABLE {table} ADD COLUMN {column} {col_def}"),
            [],
        )?;
    }
    Ok(())
}

fn escape_like(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '%' => out.push_str("\\%"),
            '_' => out.push_str("\\_"),
            _ => out.push(ch),
        }
    }
    out
}

fn row_to_media_item(row: &rusqlite::Row<'_>) -> rusqlite::Result<MediaItem> {
    let kind_str: String = row.get("kind")?;
    let has_thumb_int: i32 = row.get("has_thumb")?;
    let is_fav_int: i32 = row.get("is_favorite")?;
    let is_trash_int: i32 = row.get("is_trashed")?;
    let created_at: String = row.get("created_at")?;
    let updated_at: String = row
        .get::<_, Option<String>>("updated_at")
        .ok()
        .flatten()
        .unwrap_or_else(|| created_at.clone());

    Ok(MediaItem {
        id: row.get("id")?,
        sha256: row.get("sha256")?,
        filename: row.get("filename")?,
        relative_path: row.get("relative_path")?,
        mime_type: row.get("mime_type")?,
        kind: MediaKind::parse(&kind_str),
        size_bytes: row.get("size_bytes")?,
        width: row.get("width")?,
        height: row.get("height")?,
        duration_secs: row.get("duration_secs")?,
        taken_at: row.get("taken_at")?,
        created_at,
        updated_at,
        camera_make: row.get("camera_make")?,
        camera_model: row.get("camera_model")?,
        lens: row.get("lens")?,
        iso: row.get("iso")?,
        aperture: row.get("aperture")?,
        shutter_speed: row.get("shutter_speed")?,
        focal_length: row.get("focal_length")?,
        gps_lat: row.get("gps_lat")?,
        gps_lon: row.get("gps_lon")?,
        has_thumb: has_thumb_int != 0,
        is_favorite: is_fav_int != 0,
        is_trashed: is_trash_int != 0,
        caption: row.get("caption")?,
        owner_id: row.get("owner_id")?,
    })
}
