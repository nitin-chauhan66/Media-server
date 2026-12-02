use crate::models::{
    Album, LibraryStats, MediaItem, MediaKind, MediaQuery, MediaSyncQuery, MediaSyncResponse,
    PagedMediaResponse, TimelineBucket, UpdateAlbumRequest, UpdateMediaRequest, UserInfo,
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
}

impl Database {
    pub fn open(db_path: &Path, sqlite_cache_kb: i64) -> Result<Self> {
        if let Some(parent) = db_path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let conn = Connection::open(db_path)?;
        conn.execute_batch(&format!(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA foreign_keys = ON;
             PRAGMA temp_store = MEMORY;
             PRAGMA busy_timeout = 5000;
             PRAGMA cache_size = -{};",
            sqlite_cache_kb.max(4096)
        ))?;

        let db = Self {
            conn: Arc::new(Mutex::new(conn)),
        };
        db.init_schema()?;
        Ok(db)
    }

    fn lock_conn(&self) -> Result<MutexGuard<'_, Connection>> {
        self.conn
            .lock()
            .map_err(|_| anyhow!("Database connection mutex poisoned"))
    }

    fn init_schema(&self) -> Result<()> {
        let conn = self.lock_conn()?;
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS media_items (
                id TEXT PRIMARY KEY,
                sha256 TEXT NOT NULL UNIQUE,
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
                created_at TEXT NOT NULL
            );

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
            CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
            CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);",
        )?;

        ensure_column(&conn, "media_items", "owner_id", "TEXT")?;
        ensure_column(&conn, "media_items", "updated_at", "TEXT")?;
        ensure_column(&conn, "albums", "owner_id", "TEXT")?;
        conn.execute_batch(
            "UPDATE media_items SET updated_at = created_at WHERE updated_at IS NULL;
             CREATE INDEX IF NOT EXISTS idx_media_owner ON media_items(owner_id, is_trashed, taken_at DESC);
             CREATE INDEX IF NOT EXISTS idx_media_updated ON media_items(updated_at);
             CREATE INDEX IF NOT EXISTS idx_albums_owner ON albums(owner_id);",
        )?;
        Ok(())
    }

    pub fn get_by_sha256(&self, sha256: &str) -> Result<Option<MediaItem>> {
        let conn = self.lock_conn()?;
        let mut stmt = conn.prepare("SELECT * FROM media_items WHERE sha256 = ?1 LIMIT 1")?;
        let item = stmt.query_row(params![sha256], row_to_media_item).optional()?;
        Ok(item)
    }

    pub fn get_by_relative_path(&self, rel_path: &str) -> Result<Option<MediaItem>> {
        let conn = self.lock_conn()?;
        let mut stmt = conn.prepare("SELECT * FROM media_items WHERE relative_path = ?1 LIMIT 1")?;
        let item = stmt.query_row(params![rel_path], row_to_media_item).optional()?;
        Ok(item)
    }

    pub fn get_media_for_user(&self, id: &str, user: &UserInfo) -> Result<Option<MediaItem>> {
        let conn = self.lock_conn()?;
        let mut stmt = conn.prepare(
            "SELECT * FROM media_items
             WHERE id = ?1 AND (owner_id = ?2 OR (?3 = 1))
             LIMIT 1",
        )?;
        let item = stmt
            .query_row(params![id, user.id, user.is_admin as i32], row_to_media_item)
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

    pub fn insert_media(&self, item: &MediaItem) -> Result<()> {
        let updated_at = if item.updated_at.is_empty() {
            &item.created_at
        } else {
            &item.updated_at
        };
        let conn = self.lock_conn()?;
        conn.execute(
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
                item.has_thumb as i32,
                item.is_favorite as i32,
                item.is_trashed as i32,
                item.caption,
                item.owner_id,
                updated_at,
            ],
        )?;
        Ok(())
    }

    pub fn list_media_for_user(
        &self,
        query: &MediaQuery,
        user: &UserInfo,
    ) -> Result<PagedMediaResponse> {
        let conn = self.lock_conn()?;
        let limit = query.limit.unwrap_or(100).clamp(1, 500);
        let offset = query.offset.unwrap_or(0).max(0);
        let trashed = query.trashed.unwrap_or(false);

        let mut where_clauses = vec!["m.is_trashed = ?".to_string()];
        let mut bind_values: Vec<Value> = vec![Value::Integer(if trashed { 1 } else { 0 })];

        if !user.is_admin {
            where_clauses.push("m.owner_id = ?".to_string());
            bind_values.push(Value::Text(user.id.clone()));
        }

        if let Some(ref kind) = query.kind {
            if kind == "photo" || kind == "video" {
                where_clauses.push("m.kind = ?".to_string());
                bind_values.push(Value::Text(kind.clone()));
            }
        }

        if let Some(fav) = query.favorite {
            where_clauses.push("m.is_favorite = ?".to_string());
            bind_values.push(Value::Integer(if fav { 1 } else { 0 }));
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

        let join_clause = if let Some(ref album_id) = query.album_id {
            where_clauses.push("ai.album_id = ?".to_string());
            bind_values.push(Value::Text(album_id.clone()));
            "INNER JOIN album_items ai ON ai.media_id = m.id"
        } else {
            ""
        };

        let where_sql = where_clauses.join(" AND ");
        let count_sql = format!(
            "SELECT COUNT(*) FROM media_items m {} WHERE {}",
            join_clause, where_sql
        );
        let total: i64 = conn.query_row(
            &count_sql,
            rusqlite::params_from_iter(bind_values.iter()),
            |row| row.get(0),
        )?;

        let data_sql = format!(
            "SELECT m.* FROM media_items m {} WHERE {} ORDER BY m.taken_at DESC, m.created_at DESC LIMIT ? OFFSET ?",
            join_clause, where_sql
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
                    "SELECT id FROM media_items WHERE id = ?1 AND (owner_id = ?2 OR (?3 = 1))",
                    params![id, user.id, user.is_admin as i32],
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
                    params![fav as i32, now, id],
                )?;
                touched = true;
            }
            if let Some(trashed) = req.is_trashed {
                conn.execute(
                    "UPDATE media_items SET is_trashed = ?1, updated_at = ?2 WHERE id = ?3",
                    params![trashed as i32, now, id],
                )?;
                touched = true;
            }
            if let Some(ref caption) = req.caption {
                let trimmed = caption.trim();
                let val: Option<&str> = if trimmed.is_empty() { None } else { Some(trimmed) };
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
                     WHERE id = ?3 AND (owner_id = ?4 OR (?5 = 1))",
                    params![fav as i32, now, id, user.id, user.is_admin as i32],
                )?;
                if n > 0 {
                    changed = true;
                }
            }
            if let Some(trashed) = is_trashed {
                let n = tx.execute(
                    "UPDATE media_items SET is_trashed = ?1, updated_at = ?2
                     WHERE id = ?3 AND (owner_id = ?4 OR (?5 = 1))",
                    params![trashed as i32, now, id, user.id, user.is_admin as i32],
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
                "SELECT owner_id FROM media_items WHERE id = ?1 AND (owner_id = ?2 OR (?3 = 1))",
                params![id, user.id, user.is_admin as i32],
                |r| r.get(0),
            )
            .optional()?;
        let affected = tx.execute(
            "DELETE FROM media_items WHERE id = ?1 AND (owner_id = ?2 OR (?3 = 1))",
            params![id, user.id, user.is_admin as i32],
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
                 WHERE is_trashed = 1 AND (owner_id = ?1 OR (?2 = 1))",
            )?;
            let mapped = stmt.query_map(params![user.id, user.is_admin as i32], |r| {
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
            "DELETE FROM media_items WHERE is_trashed = 1 AND (owner_id = ?1 OR (?2 = 1))",
            params![user.id, user.is_admin as i32],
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
            "SELECT sha256 FROM media_items WHERE sha256 = ?1 AND (owner_id = ?2 OR (?3 = 1)) LIMIT 1",
        )?;
        let mut existing = Vec::new();
        for h in hashes {
            let clean = h.trim().to_ascii_lowercase();
            if clean.len() != 64 || !clean.bytes().all(|b| b.is_ascii_hexdigit()) {
                continue;
            }
            if stmt
                .query_row(params![clean, user.id, user.is_admin as i32], |r| {
                    r.get::<_, String>(0)
                })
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
        let mut where_clauses = vec!["is_trashed = ?".to_string()];
        let mut bind_values: Vec<Value> = vec![Value::Integer(if trashed { 1 } else { 0 })];

        if !user.is_admin {
            where_clauses.push("owner_id = ?".to_string());
            bind_values.push(Value::Text(user.id.clone()));
        }
        if let Some(fav) = favorite {
            where_clauses.push("is_favorite = ?".to_string());
            bind_values.push(Value::Integer(if fav { 1 } else { 0 }));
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
        let conn = self.lock_conn()?;
        let server_time = Timestamp::now().to_string();
        let limit = query.limit.unwrap_or(200).clamp(1, 500);
        let offset = query.offset.unwrap_or(0).max(0);

        let mut where_clauses = Vec::new();
        let mut bind_values: Vec<Value> = Vec::new();

        if !user.is_admin {
            where_clauses.push("m.owner_id = ?".to_string());
            bind_values.push(Value::Text(user.id.clone()));
        }

        if let Some(trashed) = query.trashed {
            where_clauses.push("m.is_trashed = ?".to_string());
            bind_values.push(Value::Integer(if trashed { 1 } else { 0 }));
        }

        let mut deleted_ids = Vec::new();
        let order_sql = if let Some(ref since) = query.updated_after {
            let trimmed = since.trim();
            where_clauses.push("COALESCE(m.updated_at, m.created_at) > ?".to_string());
            bind_values.push(Value::Text(trimmed.to_string()));

            if offset == 0 {
                let mut del_stmt = conn.prepare(
                    "SELECT id FROM deleted_media_log
                     WHERE deleted_at > ?1 AND (owner_id = ?2 OR (?3 = 1))
                     ORDER BY deleted_at ASC",
                )?;
                let del_rows = del_stmt.query_map(
                    params![trimmed, user.id, user.is_admin as i32],
                    |r| r.get::<_, String>(0),
                )?;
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

        let count_sql = format!("SELECT COUNT(*) FROM media_items m WHERE {}", where_sql);
        let total: i64 = conn.query_row(
            &count_sql,
            rusqlite::params_from_iter(bind_values.iter()),
            |row| row.get(0),
        )?;

        let data_sql = format!(
            "SELECT m.* FROM media_items m WHERE {} ORDER BY {} LIMIT ? OFFSET ?",
            where_sql, order_sql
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
        let has_more = offset + (items.len() as i64) < total;

        Ok(MediaSyncResponse {
            items,
            deleted_ids,
            server_time,
            total,
            has_more,
        })
    }

    pub fn list_albums_for_user(&self, user: &UserInfo) -> Result<Vec<Album>> {
        let conn = self.lock_conn()?;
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
                    a.created_at
             FROM albums a
             WHERE (a.owner_id = ?1 OR (?2 = 1))
             ORDER BY a.created_at DESC",
        )?;
        let rows = stmt.query_map(params![user.id, user.is_admin as i32], |row| {
            Ok(Album {
                id: row.get(0)?,
                name: row.get(1)?,
                description: row.get(2)?,
                cover_media_id: row.get(3)?,
                item_count: row.get(4)?,
                created_at: row.get(5)?,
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
            description: description.map(|s| s.to_string()),
            cover_media_id: None,
            item_count: 0,
            created_at: now,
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
                "SELECT id FROM albums WHERE id = ?1 AND (owner_id = ?2 OR (?3 = 1))",
                params![id, user.id, user.is_admin as i32],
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
            let val: Option<&str> = if trimmed.is_empty() { None } else { Some(trimmed) };
            conn.execute(
                "UPDATE albums SET description = ?1 WHERE id = ?2",
                params![val, id],
            )?;
        }
        if let Some(ref cover) = req.cover_media_id {
            let trimmed = cover.trim();
            let val: Option<&str> = if trimmed.is_empty() { None } else { Some(trimmed) };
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
                    })
                },
            )
            .optional()?;
        Ok(album)
    }

    pub fn delete_album_for_user(&self, id: &str, user: &UserInfo) -> Result<bool> {
        let conn = self.lock_conn()?;
        let affected = conn.execute(
            "DELETE FROM albums WHERE id = ?1 AND (owner_id = ?2 OR (?3 = 1))",
            params![id, user.id, user.is_admin as i32],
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
                "SELECT id FROM albums WHERE id = ?1 AND (owner_id = ?2 OR (?3 = 1))",
                params![album_id, user.id, user.is_admin as i32],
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
                    "SELECT id FROM media_items WHERE id = ?1 AND (owner_id = ?2 OR (?3 = 1))",
                    params![media_id, user.id, user.is_admin as i32],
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
               AND EXISTS (SELECT 1 FROM albums a WHERE a.id = ?1 AND (a.owner_id = ?3 OR (?4 = 1)))",
            params![album_id, media_id, user.id, user.is_admin as i32],
        )?;
        Ok(affected > 0)
    }

    pub fn get_stats_for_user(&self, user: &UserInfo) -> Result<LibraryStats> {
        let conn = self.lock_conn()?;
        let scope = "(owner_id = ?1 OR (?2 = 1))";
        let uid = &user.id;
        let adm = user.is_admin as i32;

        let total_items: i64 = conn.query_row(
            &format!("SELECT COUNT(*) FROM media_items WHERE is_trashed = 0 AND {}", scope),
            params![uid, adm],
            |r| r.get(0),
        )?;
        let total_photos: i64 = conn.query_row(
            &format!("SELECT COUNT(*) FROM media_items WHERE is_trashed = 0 AND kind = 'photo' AND {}", scope),
            params![uid, adm],
            |r| r.get(0),
        )?;
        let total_videos: i64 = conn.query_row(
            &format!("SELECT COUNT(*) FROM media_items WHERE is_trashed = 0 AND kind = 'video' AND {}", scope),
            params![uid, adm],
            |r| r.get(0),
        )?;
        let total_favorites: i64 = conn.query_row(
            &format!("SELECT COUNT(*) FROM media_items WHERE is_trashed = 0 AND is_favorite = 1 AND {}", scope),
            params![uid, adm],
            |r| r.get(0),
        )?;
        let total_trashed: i64 = conn.query_row(
            &format!("SELECT COUNT(*) FROM media_items WHERE is_trashed = 1 AND {}", scope),
            params![uid, adm],
            |r| r.get(0),
        )?;
        let total_albums: i64 = conn.query_row(
            &format!("SELECT COUNT(*) FROM albums WHERE {}", scope),
            params![uid, adm],
            |r| r.get(0),
        )?;
        let total_size_bytes: i64 = conn.query_row(
            &format!("SELECT COALESCE(SUM(size_bytes), 0) FROM media_items WHERE {}", scope),
            params![uid, adm],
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
            display_name: display_name.map(|s| s.to_string()),
            is_admin: true,
            created_at: now,
        }))
    }

    pub fn create_user(
        &self,
        username: &str,
        display_name: Option<&str>,
        password_hash: &str,
        is_admin: bool,
    ) -> Result<UserInfo> {
        let id = Uuid::new_v4().to_string();
        let now = Timestamp::now().to_string();
        let conn = self.lock_conn()?;
        conn.execute(
            "INSERT INTO users (id, username, display_name, password_hash, is_admin, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                id,
                username,
                display_name,
                password_hash,
                is_admin as i32,
                now
            ],
        )?;
        Ok(UserInfo {
            id,
            username: username.to_string(),
            display_name: display_name.map(|s| s.to_string()),
            is_admin,
            created_at: now,
        })
    }

    pub fn get_user_with_hash_by_username(
        &self,
        username: &str,
    ) -> Result<Option<(UserInfo, String)>> {
        let conn = self.lock_conn()?;
        let mut stmt = conn.prepare(
            "SELECT id, username, display_name, password_hash, is_admin, created_at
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
                        created_at: row.get(5)?,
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
            "SELECT id, username, display_name, password_hash, is_admin, created_at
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
                        created_at: row.get(5)?,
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
            "SELECT id, username, display_name, is_admin, created_at FROM users ORDER BY created_at ASC",
        )?;
        let rows = stmt.query_map([], |row| {
            let is_admin_int: i32 = row.get(3)?;
            Ok(UserInfo {
                id: row.get(0)?,
                username: row.get(1)?,
                display_name: row.get(2)?,
                is_admin: is_admin_int != 0,
                created_at: row.get(4)?,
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
            params![display_name, new_hash, is_admin as i32, user_id],
        )?;
        Ok(affected > 0)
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
        let conn = self.lock_conn()?;
        let mut stmt = conn.prepare(
            "SELECT u.id, u.username, u.display_name, u.is_admin, u.created_at, s.expires_at
             FROM sessions s
             INNER JOIN users u ON u.id = s.user_id
             WHERE s.token_hash = ?1 LIMIT 1",
        )?;
        let res = stmt
            .query_row(params![token_hash], |row| {
                let is_admin_int: i32 = row.get(3)?;
                let expires_at: String = row.get(5)?;
                Ok((
                    UserInfo {
                        id: row.get(0)?,
                        username: row.get(1)?,
                        display_name: row.get(2)?,
                        is_admin: is_admin_int != 0,
                        created_at: row.get(4)?,
                    },
                    expires_at,
                ))
            })
            .optional()?;
        drop(stmt);

        if let Some((user, expires_at)) = res {
            if expires_at > now {
                return Ok(Some(user));
            }
            let _ = conn.execute(
                "DELETE FROM sessions WHERE token_hash = ?1",
                params![token_hash],
            );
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
}

fn ensure_column(conn: &Connection, table: &str, column: &str, col_def: &str) -> Result<()> {
    let mut stmt = conn.prepare(&format!("PRAGMA table_info({})", table))?;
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
            &format!("ALTER TABLE {} ADD COLUMN {} {}", table, column, col_def),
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
        kind: MediaKind::from_str(&kind_str),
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
