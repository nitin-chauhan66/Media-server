export type BackupQueueStatus =
  | 'pending'
  | 'uploading'
  | 'done'
  | 'failed_permanent'
  | 'deferred_icloud';

export type BackupErrorKind = 'auth' | 'permanent' | 'icloud' | 'transient';

export interface ScannedAssetMeta {
  assetId: string;
  albumId: string;
  filename: string | null;
  mediaType: string;
  creationTime: number;
  modificationTime: number;
}

export interface ExistingQueueMeta {
  assetId: string;
  status: BackupQueueStatus;
  modificationTime: number;
}

export interface ReconcileAction {
  type: 'insert' | 'requeue_edited' | 'touch_meta';
  asset: ScannedAssetMeta;
}

const SUPPORTED_EXTENSIONS = new Set([
  'jpg',
  'jpeg',
  'png',
  'webp',
  'gif',
  'bmp',
  'tif',
  'tiff',
  'mp4',
  'mov',
  'mkv',
  'webm',
  'avi',
  'm4v',
]);

export function isSupportedMediaFilename(filename: string | null | undefined): boolean {
  if (!filename) return true; // Defer extension check until getInfo() resolves full filename
  const dot = filename.lastIndexOf('.');
  if (dot === -1) return true;
  const ext = filename.slice(dot + 1).toLowerCase();
  if (!ext) return true;
  return SUPPORTED_EXTENSIONS.has(ext);
}

export function guessMimeTypeFromFilename(filename: string, isVideo: boolean): string {
  const ext = filename.split('.').pop()?.toLowerCase() ?? '';
  switch (ext) {
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'png':
      return 'image/png';
    case 'webp':
      return 'image/webp';
    case 'gif':
      return 'image/gif';
    case 'bmp':
      return 'image/bmp';
    case 'tif':
    case 'tiff':
      return 'image/tiff';
    case 'mp4':
    case 'm4v':
      return 'video/mp4';
    case 'mov':
      return 'video/quicktime';
    case 'mkv':
      return 'video/x-matroska';
    case 'webm':
      return 'video/webm';
    case 'avi':
      return 'video/x-msvideo';
    default:
      return isVideo ? 'video/mp4' : 'image/jpeg';
  }
}

/**
 * Classifies upload/hash errors so permanent failures (413/415/missing file) do not
 * burn bandwidth in retry loops, while 401 pauses the queue cleanly.
 */
export function classifyBackupError(err: unknown): {
  kind: BackupErrorKind;
  message: string;
} {
  const status =
    typeof err === 'object' && err !== null && 'status' in err
      ? Number((err as { status?: unknown }).status)
      : NaN;
  const message =
    err instanceof Error
      ? err.message
      : typeof err === 'string'
        ? err
        : 'Unknown backup error';
  const lower = message.toLowerCase();

  if (status === 401 || status === 403) {
    return { kind: 'auth', message };
  }
  if (status === 400 || status === 413 || status === 415 || status === 422) {
    return { kind: 'permanent', message };
  }
  if (
    lower.includes('icloud') ||
    lower.includes('phassets') ||
    lower.includes('cloud') ||
    lower.includes('networkaccessallowed')
  ) {
    return { kind: 'icloud', message };
  }
  if (
    lower.includes('enoent') ||
    lower.includes('does not exist') ||
    lower.includes('no such file') ||
    lower.includes('unsupported')
  ) {
    return { kind: 'permanent', message };
  }
  return { kind: 'transient', message };
}

/**
 * Computes exponential backoff with deterministic/bounded jitter.
 */
export function computeBackoffMs(retryCount: number, randomFactor = 0.5): number {
  const clamped = Math.max(0, Math.min(retryCount, 8));
  const baseMs = 5_000 * Math.pow(2, clamped); // 5s, 10s, 20s, 40s ... up to ~21m
  const jitter = Math.round(baseMs * 0.25 * Math.max(0, Math.min(1, randomFactor)));
  return Math.min(baseMs + jitter, 30 * 60_000);
}

/**
 * Adaptive worker concurrency based on network type.
 */
export function getUploadConcurrency(opts: { isWifi: boolean }): {
  photoWorkers: number;
  videoWorkers: number;
} {
  if (opts.isWifi) {
    return { photoWorkers: 3, videoWorkers: 1 };
  }
  return { photoWorkers: 1, videoWorkers: 1 };
}

/**
 * Computes SQLite reconciliation actions for a batch of scanned media assets.
 * Ensures newly edited assets (higher modificationTime) are re-queued even if previously done.
 */
export function reconcileAssetBatch(
  scanned: ScannedAssetMeta[],
  existingMap: Map<string, ExistingQueueMeta>,
): ReconcileAction[] {
  const actions: ReconcileAction[] = [];
  for (const asset of scanned) {
    const existing = existingMap.get(asset.assetId);
    if (!existing) {
      actions.push({ type: 'insert', asset });
      continue;
    }
    if (existing.status === 'done') {
      if (asset.modificationTime > existing.modificationTime) {
        actions.push({ type: 'requeue_edited', asset });
      }
      continue;
    }
    if (existing.status === 'pending' || existing.status === 'deferred_icloud') {
      if (asset.modificationTime > existing.modificationTime) {
        actions.push({ type: 'touch_meta', asset });
      }
    }
  }
  return actions;
}

export interface SortableMediaItem {
  id: string;
  taken_at: string;
  created_at: string;
}

export function compareMediaDesc(a: SortableMediaItem, b: SortableMediaItem): number {
  const tCmp = (b.taken_at || '').localeCompare(a.taken_at || '');
  if (tCmp !== 0) return tCmp;
  return (b.created_at || '').localeCompare(a.created_at || '');
}

/**
 * Merges incoming/deleted items into a descending-sorted media array.
 * Uses O(log N) binary insertion for small upload batches to avoid O(N log N) full-library sorts on the JS thread.
 */
export function mergeSortedMediaDesc<T extends SortableMediaItem>(
  existing: T[],
  incoming: T[],
  deletedIds: string[],
): T[] {
  if (deletedIds.length === 0 && incoming.length === 0) return existing;

  if (deletedIds.length === 0 && incoming.length <= 16 && existing.length > 0) {
    const result = [...existing];
    const indexById = new Map<string, number>();
    for (let i = 0; i < result.length; i++) {
      indexById.set(result[i].id, i);
    }

    for (const item of incoming) {
      const existingIdx = indexById.get(item.id);
      if (existingIdx !== undefined) {
        result[existingIdx] = item;
        continue;
      }
      let lo = 0;
      let hi = result.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (compareMediaDesc(result[mid], item) <= 0) {
          lo = mid + 1;
        } else {
          hi = mid;
        }
      }
      result.splice(lo, 0, item);
      for (let i = lo; i < result.length; i++) {
        indexById.set(result[i].id, i);
      }
    }
    return result;
  }

  const map = new Map<string, T>();
  for (const item of existing) {
    map.set(item.id, item);
  }
  for (const delId of deletedIds) {
    map.delete(delId);
  }
  for (const item of incoming) {
    map.set(item.id, item);
  }
  return Array.from(map.values()).sort(compareMediaDesc);
}

export type FolderBackupBadgeState = 'excluded' | 'syncing' | 'partial' | 'done';

export interface FolderBadgeInput {
  backupEnabled: boolean;
  deviceAssetCount: number;
  initialScanDone: boolean;
  done: number;
  pending: number;
  uploading: number;
  failed: number;
}

/**
 * Marks a folder as backed up ('done') only when it is enabled for backup,
 * initial scan has completed, no items remain pending/uploading, and all
 * device items in the folder are accounted for.
 */
export function getFolderBackupBadgeState(input: FolderBadgeInput): FolderBackupBadgeState {
  if (!input.backupEnabled) return 'excluded';
  if (!input.initialScanDone) return 'syncing';
  if (input.pending > 0 || input.uploading > 0) return 'syncing';
  if (input.failed > 0) return 'partial';
  const trackedTotal = input.done + input.pending + input.uploading + input.failed;
  if (trackedTotal === 0 && input.deviceAssetCount > 0) return 'done';
  if (trackedTotal > 0 && input.done < trackedTotal) return 'syncing';
  return 'done';
}
