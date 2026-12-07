import * as SQLite from 'expo-sqlite';
import {
  reconcileAssetBatch,
  type BackupQueueStatus,
  type ExistingQueueMeta,
  type ScannedAssetMeta,
} from '../services/backupCore';
import { getBackupLedger, type BackupLedgerEntry } from './store';

const DB_NAME = 'lumina_backup_v1.db';
const MIGRATION_KEY = 'migrated_async_ledger_v1';

export interface BackupQueueRow {
  asset_id: string;
  album_id: string;
  filename: string | null;
  local_uri: string | null;
  mime_type: string | null;
  media_type: string;
  size_bytes: number | null;
  creation_time: number;
  modification_time: number;
  sha256: string | null;
  server_media_id: string | null;
  status: BackupQueueStatus;
  retry_count: number;
  next_retry_at: number;
  last_error: string | null;
  backed_up_at: string | null;
  updated_at: number;
}

export interface FolderSyncState {
  album_id: string;
  last_full_scan_at: number;
  newest_mod_time: number;
  is_initial_scan_done: number;
}

export interface BackupQueueStats {
  pending: number;
  uploading: number;
  done: number;
  failedPermanent: number;
  deferredIcloud: number;
}

let dbPromise: Promise<SQLite.SQLiteDatabase> | null = null;

async function openAndMigrateDb(): Promise<SQLite.SQLiteDatabase> {
  const db = await SQLite.openDatabaseAsync(DB_NAME);
  await db.execAsync(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS backup_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS folder_sync_state (
      album_id TEXT PRIMARY KEY,
      last_full_scan_at INTEGER NOT NULL DEFAULT 0,
      newest_mod_time INTEGER NOT NULL DEFAULT 0,
      is_initial_scan_done INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS backup_queue (
      asset_id TEXT PRIMARY KEY,
      album_id TEXT NOT NULL,
      filename TEXT,
      local_uri TEXT,
      mime_type TEXT,
      media_type TEXT NOT NULL,
      size_bytes INTEGER,
      creation_time INTEGER NOT NULL,
      modification_time INTEGER NOT NULL,
      sha256 TEXT,
      server_media_id TEXT,
      status TEXT NOT NULL,
      retry_count INTEGER NOT NULL DEFAULT 0,
      next_retry_at INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      backed_up_at TEXT,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS album_assets (
      album_id TEXT NOT NULL,
      asset_id TEXT NOT NULL,
      last_seen_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (album_id, asset_id)
    );

    CREATE INDEX IF NOT EXISTS idx_backup_queue_pending
      ON backup_queue (status, next_retry_at, creation_time DESC);

    CREATE INDEX IF NOT EXISTS idx_album_assets_album
      ON album_assets (album_id, last_seen_at);
  `);

  const migrated = await db.getFirstAsync<{ value: string }>(
    'SELECT value FROM backup_meta WHERE key = ?',
    [MIGRATION_KEY],
  );
  if (!migrated) {
    const legacy = await getBackupLedger();
    const entries = Object.entries(legacy);
    const now = Date.now();
    await db.withTransactionAsync(async () => {
      for (const [assetId, entry] of entries) {
        await db.runAsync(
          `INSERT OR IGNORE INTO backup_queue (
            asset_id, album_id, media_type, creation_time, modification_time,
            sha256, server_media_id, status, retry_count, next_retry_at,
            backed_up_at, updated_at
          ) VALUES (?, '__legacy__', 'unknown', 0, 0, ?, ?, 'done', 0, 0, ?, ?)`,
          [
            assetId,
            entry.sha256,
            entry.serverMediaId ?? null,
            entry.backedUpAt,
            now,
          ],
        );
      }
      await db.runAsync(
        'INSERT OR REPLACE INTO backup_meta (key, value) VALUES (?, ?)',
        [MIGRATION_KEY, String(entries.length)],
      );
    });
  }

  return db;
}

export function getBackupDb(): Promise<SQLite.SQLiteDatabase> {
  if (!dbPromise) {
    dbPromise = openAndMigrateDb().catch((err) => {
      dbPromise = null;
      throw err;
    });
  }
  return dbPromise;
}

export async function resetStuckUploadingRows(): Promise<void> {
  const db = await getBackupDb();
  await db.runAsync(
    `UPDATE backup_queue
     SET status = 'pending', updated_at = ?
     WHERE status = 'uploading'`,
    [Date.now()],
  );
}

export async function getFolderSyncState(albumId: string): Promise<FolderSyncState | null> {
  const db = await getBackupDb();
  return db.getFirstAsync<FolderSyncState>(
    'SELECT * FROM folder_sync_state WHERE album_id = ?',
    [albumId],
  );
}

export async function upsertFolderSyncState(state: FolderSyncState): Promise<void> {
  const db = await getBackupDb();
  await db.runAsync(
    `INSERT INTO folder_sync_state (album_id, last_full_scan_at, newest_mod_time, is_initial_scan_done)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(album_id) DO UPDATE SET
       last_full_scan_at = excluded.last_full_scan_at,
       newest_mod_time = MAX(folder_sync_state.newest_mod_time, excluded.newest_mod_time),
       is_initial_scan_done = MAX(folder_sync_state.is_initial_scan_done, excluded.is_initial_scan_done)`,
    [
      state.album_id,
      state.last_full_scan_at,
      state.newest_mod_time,
      state.is_initial_scan_done,
    ],
  );
}

export async function upsertScannedAssetsBatch(
  assets: ScannedAssetMeta[],
  seenAt = Date.now(),
): Promise<number> {
  if (assets.length === 0) return 0;
  const db = await getBackupDb();
  const existingMap = new Map<string, ExistingQueueMeta>();

  // Query in chunks of 200 to stay well below SQLite's max host parameter limit
  const chunkSize = 200;
  for (let i = 0; i < assets.length; i += chunkSize) {
    const chunk = assets.slice(i, i + chunkSize);
    const placeholders = chunk.map(() => '?').join(',');
    const rows = await db.getAllAsync<{
      asset_id: string;
      status: BackupQueueStatus;
      modification_time: number;
    }>(
      `SELECT asset_id, status, modification_time FROM backup_queue WHERE asset_id IN (${placeholders})`,
      chunk.map((a) => a.assetId),
    );
    for (const row of rows) {
      existingMap.set(row.asset_id, {
        assetId: row.asset_id,
        status: row.status,
        modificationTime: row.modification_time,
      });
    }
  }

  const actions = reconcileAssetBatch(assets, existingMap);
  const now = Date.now();
  let enqueued = 0;

  await db.withTransactionAsync(async () => {
    for (const a of assets) {
      await db.runAsync(
        `INSERT INTO album_assets (album_id, asset_id, last_seen_at)
         VALUES (?, ?, ?)
         ON CONFLICT(album_id, asset_id) DO UPDATE SET
           last_seen_at = excluded.last_seen_at`,
        [a.albumId, a.assetId, seenAt],
      );
    }

    for (const action of actions) {
      const a = action.asset;
      if (action.type === 'insert') {
        await db.runAsync(
          `INSERT OR IGNORE INTO backup_queue (
            asset_id, album_id, filename, media_type, creation_time,
            modification_time, status, retry_count, next_retry_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, 0, ?)`,
          [
            a.assetId,
            a.albumId,
            a.filename,
            a.mediaType,
            a.creationTime,
            a.modificationTime,
            now,
          ],
        );
        enqueued += 1;
      } else if (action.type === 'requeue_edited') {
        await db.runAsync(
          `UPDATE backup_queue
           SET album_id = ?, filename = COALESCE(?, filename), media_type = ?,
               creation_time = ?, modification_time = ?, sha256 = NULL,
               status = 'pending', retry_count = 0, next_retry_at = 0,
               last_error = NULL, updated_at = ?
           WHERE asset_id = ?`,
          [
            a.albumId,
            a.filename,
            a.mediaType,
            a.creationTime,
            a.modificationTime,
            now,
            a.assetId,
          ],
        );
        enqueued += 1;
      } else if (action.type === 'touch_meta') {
        await db.runAsync(
          `UPDATE backup_queue
           SET album_id = ?, filename = COALESCE(?, filename),
               modification_time = ?, updated_at = ?
           WHERE asset_id = ?`,
          [a.albumId, a.filename, a.modificationTime, now, a.assetId],
        );
      }
    }
  });

  return enqueued;
}

export async function pruneStaleAlbumAssets(
  albumId: string,
  minSeenAt: number,
): Promise<void> {
  const db = await getBackupDb();
  await db.runAsync(
    'DELETE FROM album_assets WHERE album_id = ? AND last_seen_at < ?',
    [albumId, minSeenAt],
  );
}

export async function getNextPendingBatch(
  limit: number,
  nowMs = Date.now(),
): Promise<BackupQueueRow[]> {
  const db = await getBackupDb();
  return db.getAllAsync<BackupQueueRow>(
    `SELECT * FROM backup_queue
     WHERE status IN ('pending', 'deferred_icloud')
       AND next_retry_at <= ?
     ORDER BY creation_time DESC
     LIMIT ?`,
    [nowMs, limit],
  );
}

export async function markRowHashed(params: {
  assetId: string;
  sha256: string;
  localUri: string;
  filename: string;
  mimeType: string;
  sizeBytes: number | null;
}): Promise<void> {
  const db = await getBackupDb();
  await db.runAsync(
    `UPDATE backup_queue
     SET sha256 = ?, local_uri = ?, filename = ?, mime_type = ?,
         size_bytes = ?, updated_at = ?
     WHERE asset_id = ?`,
    [
      params.sha256,
      params.localUri,
      params.filename,
      params.mimeType,
      params.sizeBytes,
      Date.now(),
      params.assetId,
    ],
  );
}

export async function markRowsHashedBatch(
  items: {
    assetId: string;
    sha256: string;
    localUri: string;
    filename: string;
    mimeType: string;
    sizeBytes: number | null;
  }[],
): Promise<void> {
  if (items.length === 0) return;
  const db = await getBackupDb();
  const now = Date.now();
  await db.withTransactionAsync(async () => {
    for (const params of items) {
      await db.runAsync(
        `UPDATE backup_queue
         SET sha256 = ?, local_uri = ?, filename = ?, mime_type = ?,
             size_bytes = ?, updated_at = ?
         WHERE asset_id = ?`,
        [
          params.sha256,
          params.localUri,
          params.filename,
          params.mimeType,
          params.sizeBytes,
          now,
          params.assetId,
        ],
      );
    }
  });
}

export async function markRowUploading(assetId: string): Promise<void> {
  const db = await getBackupDb();
  await db.runAsync(
    `UPDATE backup_queue SET status = 'uploading', updated_at = ? WHERE asset_id = ?`,
    [Date.now(), assetId],
  );
}

export async function markRowDone(params: {
  assetId: string;
  sha256: string;
  serverMediaId?: string;
  backedUpAt: string;
}): Promise<void> {
  const db = await getBackupDb();
  await db.runAsync(
    `UPDATE backup_queue
     SET sha256 = ?, server_media_id = COALESCE(?, server_media_id),
         status = 'done', retry_count = 0, next_retry_at = 0,
         last_error = NULL, backed_up_at = ?, updated_at = ?
     WHERE asset_id = ?`,
    [
      params.sha256,
      params.serverMediaId ?? null,
      params.backedUpAt,
      Date.now(),
      params.assetId,
    ],
  );
}

export async function markRowsDoneBatch(
  items: { assetId: string; sha256: string; backedUpAt: string }[],
): Promise<void> {
  if (items.length === 0) return;
  const db = await getBackupDb();
  const now = Date.now();
  await db.withTransactionAsync(async () => {
    for (const item of items) {
      await db.runAsync(
        `UPDATE backup_queue
         SET sha256 = ?, status = 'done', retry_count = 0, next_retry_at = 0,
             last_error = NULL, backed_up_at = ?, updated_at = ?
         WHERE asset_id = ?`,
        [item.sha256, item.backedUpAt, now, item.assetId],
      );
    }
  });
}

export async function markRowRetry(params: {
  assetId: string;
  retryCount: number;
  nextRetryAt: number;
  error: string;
}): Promise<void> {
  const db = await getBackupDb();
  await db.runAsync(
    `UPDATE backup_queue
     SET status = 'pending', retry_count = ?, next_retry_at = ?,
         last_error = ?, updated_at = ?
     WHERE asset_id = ?`,
    [params.retryCount, params.nextRetryAt, params.error, Date.now(), params.assetId],
  );
}

export async function markRowPermanentFailure(assetId: string, error: string): Promise<void> {
  const db = await getBackupDb();
  await db.runAsync(
    `UPDATE backup_queue
     SET status = 'failed_permanent', last_error = ?, updated_at = ?
     WHERE asset_id = ?`,
    [error, Date.now(), assetId],
  );
}

export async function markRowDeferredIcloud(
  assetId: string,
  nextRetryAt: number,
  error: string,
): Promise<void> {
  const db = await getBackupDb();
  await db.runAsync(
    `UPDATE backup_queue
     SET status = 'deferred_icloud', next_retry_at = ?, last_error = ?, updated_at = ?
     WHERE asset_id = ?`,
    [nextRetryAt, error, Date.now(), assetId],
  );
}

export async function markAssetDoneFromManualUpload(params: {
  assetId: string;
  sha256: string;
  serverMediaId: string;
}): Promise<void> {
  const db = await getBackupDb();
  const nowIso = new Date().toISOString();
  const now = Date.now();
  await db.runAsync(
    `INSERT INTO backup_queue (
      asset_id, album_id, media_type, creation_time, modification_time,
      sha256, server_media_id, status, retry_count, next_retry_at,
      backed_up_at, updated_at
    ) VALUES (?, '__manual__', 'unknown', ?, ?, ?, ?, 'done', 0, 0, ?, ?)
    ON CONFLICT(asset_id) DO UPDATE SET
      sha256 = excluded.sha256,
      server_media_id = excluded.server_media_id,
      status = 'done',
      retry_count = 0,
      next_retry_at = 0,
      last_error = NULL,
      backed_up_at = excluded.backed_up_at,
      updated_at = excluded.updated_at`,
    [params.assetId, now, now, params.sha256, params.serverMediaId, nowIso, now],
  );
}

export async function getQueueStats(): Promise<BackupQueueStats> {
  const db = await getBackupDb();
  const rows = await db.getAllAsync<{ status: BackupQueueStatus; cnt: number }>(
    'SELECT status, COUNT(*) as cnt FROM backup_queue GROUP BY status',
  );
  const stats: BackupQueueStats = {
    pending: 0,
    uploading: 0,
    done: 0,
    failedPermanent: 0,
    deferredIcloud: 0,
  };
  for (const row of rows) {
    if (row.status === 'pending') stats.pending = row.cnt;
    else if (row.status === 'uploading') stats.uploading = row.cnt;
    else if (row.status === 'done') stats.done = row.cnt;
    else if (row.status === 'failed_permanent') stats.failedPermanent = row.cnt;
    else if (row.status === 'deferred_icloud') stats.deferredIcloud = row.cnt;
  }
  return stats;
}

export async function getDoneLedgerMap(): Promise<Record<string, BackupLedgerEntry>> {
  const db = await getBackupDb();
  const rows = await db.getAllAsync<{
    asset_id: string;
    sha256: string | null;
    server_media_id: string | null;
    backed_up_at: string | null;
  }>(
    `SELECT asset_id, sha256, server_media_id, backed_up_at
     FROM backup_queue
     WHERE status = 'done'`,
  );
  const map: Record<string, BackupLedgerEntry> = {};
  for (const row of rows) {
    if (!row.sha256) continue;
    map[row.asset_id] = {
      sha256: row.sha256,
      serverMediaId: row.server_media_id ?? undefined,
      backedUpAt: row.backed_up_at ?? '',
    };
  }
  return map;
}

export async function getDoneLedgerForAssetIds(
  assetIds: string[],
): Promise<Record<string, BackupLedgerEntry>> {
  if (assetIds.length === 0) return {};
  const db = await getBackupDb();
  const map: Record<string, BackupLedgerEntry> = {};
  const chunkSize = 200;

  for (let i = 0; i < assetIds.length; i += chunkSize) {
    const chunk = assetIds.slice(i, i + chunkSize);
    const placeholders = chunk.map(() => '?').join(',');
    const rows = await db.getAllAsync<{
      asset_id: string;
      sha256: string | null;
      server_media_id: string | null;
      backed_up_at: string | null;
    }>(
      `SELECT asset_id, sha256, server_media_id, backed_up_at
       FROM backup_queue
       WHERE status = 'done' AND asset_id IN (${placeholders})`,
      chunk,
    );
    for (const row of rows) {
      if (!row.sha256) continue;
      map[row.asset_id] = {
        sha256: row.sha256,
        serverMediaId: row.server_media_id ?? undefined,
        backedUpAt: row.backed_up_at ?? '',
      };
    }
  }
  return map;
}

export async function getAssetStatusForIds(
  assetIds: string[],
): Promise<Record<string, BackupQueueStatus>> {
  if (assetIds.length === 0) return {};
  const db = await getBackupDb();
  const map: Record<string, BackupQueueStatus> = {};
  const chunkSize = 200;

  for (let i = 0; i < assetIds.length; i += chunkSize) {
    const chunk = assetIds.slice(i, i + chunkSize);
    const placeholders = chunk.map(() => '?').join(',');
    const rows = await db.getAllAsync<{
      asset_id: string;
      status: BackupQueueStatus;
    }>(
      `SELECT asset_id, status
       FROM backup_queue
       WHERE asset_id IN (${placeholders})`,
      chunk,
    );
    for (const row of rows) {
      map[row.asset_id] = row.status;
    }
  }
  return map;
}

export interface FolderBackupStats {
  total: number;
  done: number;
  pending: number;
  uploading: number;
  failed: number;
  initialScanDone: boolean;
}

export async function getFolderBackupStats(): Promise<Record<string, FolderBackupStats>> {
  const db = await getBackupDb();
  const [queueRows, syncRows] = await Promise.all([
    db.getAllAsync<{ album_id: string; status: BackupQueueStatus; cnt: number }>(
      `SELECT aa.album_id, bq.status, COUNT(*) as cnt
       FROM album_assets aa
       JOIN backup_queue bq ON aa.asset_id = bq.asset_id
       GROUP BY aa.album_id, bq.status`,
    ),
    db.getAllAsync<{ album_id: string; is_initial_scan_done: number }>(
      'SELECT album_id, is_initial_scan_done FROM folder_sync_state',
    ),
  ]);

  const map: Record<string, FolderBackupStats> = {};
  const ensure = (albumId: string): FolderBackupStats => {
    if (!map[albumId]) {
      map[albumId] = {
        total: 0,
        done: 0,
        pending: 0,
        uploading: 0,
        failed: 0,
        initialScanDone: false,
      };
    }
    return map[albumId];
  };

  for (const s of syncRows) {
    ensure(s.album_id).initialScanDone = s.is_initial_scan_done === 1;
  }

  for (const row of queueRows) {
    const entry = ensure(row.album_id);
    entry.total += row.cnt;
    if (row.status === 'done') entry.done += row.cnt;
    else if (row.status === 'uploading') entry.uploading += row.cnt;
    else if (row.status === 'failed_permanent') entry.failed += row.cnt;
    else entry.pending += row.cnt;
  }

  return map;
}

export async function clearBackupDb(): Promise<void> {
  const db = await getBackupDb();
  await db.execAsync(`
    DELETE FROM backup_queue;
    DELETE FROM folder_sync_state;
    DELETE FROM album_assets;
    DELETE FROM backup_meta;
  `);
}
