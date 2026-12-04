import * as BackgroundTask from 'expo-background-task';
import { File } from 'expo-file-system';
import * as MediaLibrary from 'expo-media-library';
import * as Network from 'expo-network';
import * as TaskManager from 'expo-task-manager';
import { Platform } from 'react-native';
import { cancelHashingNative, computeSha256BatchNative } from '../../modules/lumina-backup/src';
import { LuminaClient } from '../api/client';
import {
  getFolderSyncState,
  getNextPendingBatch,
  getQueueStats,
  markRowDeferredIcloud,
  markRowDone,
  markRowPermanentFailure,
  markRowRetry,
  markRowsDoneBatch,
  markRowsHashedBatch,
  markRowUploading,
  pruneStaleAlbumAssets,
  resetStuckUploadingRows,
  upsertFolderSyncState,
  upsertScannedAssetsBatch,
  type BackupQueueRow,
} from '../storage/backupDb';
import {
  getAuthToken,
  getBackupSettings,
  getServerUrl,
  setBackupSettings,
} from '../storage/store';
import type { BackupProgress, MediaItem } from '../types/media';
import {
  getDefaultBackupFolderIds,
  isCameraRollFolder,
} from '../utils/backupFolders';
import {
  classifyBackupError,
  computeBackoffMs,
  getUploadConcurrency,
  guessMimeTypeFromFilename,
  isSupportedMediaFilename,
  type ScannedAssetMeta,
} from './backupCore';

export const LUMINA_BACKUP_TASK = 'lumina-camera-roll-backup-v1';

const SCAN_PAGE_SIZE = 250;
const META_CONCURRENCY = 25;
const LOOKAHEAD_BATCH_SIZE = 30;
const CHECK_HASHES_BATCH_SIZE = 100;
const PROGRESS_THROTTLE_MS = 250;
const FULL_RECONCILE_INTERVAL_MS = 6 * 60 * 60 * 1000;
const ICLOUD_RETRY_DELAY_MS = 6 * 60 * 60 * 1000;
const BG_TIME_BUDGET_MS = Platform.OS === 'ios' ? 20_000 : 180_000;

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

let backupInFlight: Promise<BackupProgress> | null = null;
let backupInFlightManual = false;
let backupAbortController: AbortController | null = null;

export async function cancelBackupCycle(): Promise<void> {
  backupAbortController?.abort();
  void cancelHashingNative().catch(() => {});
  await backupInFlight;
}

export async function computeFileSha256(localUri: string): Promise<string> {
  const file = new File(localUri);
  return file.digest('SHA-256');
}

export interface BackupRunOptions {
  forceManual?: boolean;
  drainRemaining?: boolean;
  quickScanOnly?: boolean;
  onProgress?: (progress: BackupProgress) => void;
  onItemUploaded?: (item: MediaItem) => void;
  signal?: AbortSignal;
}

interface PreparedCandidate {
  row: BackupQueueRow;
  localUri: string;
  filename: string;
  mimeType: string;
  sha256: string;
  isVideo: boolean;
}

async function extractScannedMeta(
  asset: MediaLibrary.Asset,
  albumId: string,
): Promise<ScannedAssetMeta> {
  const [filename, mediaType, creationTime, modificationTime] = await Promise.all([
    asset.getFilename().catch(() => null),
    asset.getMediaType().catch(() => MediaLibrary.MediaType.IMAGE),
    asset.getCreationTime().catch(() => null),
    asset.getModificationTime().catch(() => null),
  ]);
  const cTime = typeof creationTime === 'number' ? Math.round(creationTime) : 0;
  const mTime = typeof modificationTime === 'number' ? Math.round(modificationTime) : cTime;
  return {
    assetId: asset.id,
    albumId,
    filename,
    mediaType: String(mediaType),
    creationTime: cTime,
    modificationTime: mTime,
  };
}

async function scanFoldersIntoQueue(params: {
  mediaTypes: MediaLibrary.MediaType[];
  includedAlbumIds: string[] | null;
  quickScanOnly: boolean;
  signal: AbortSignal;
  onScanPage?: (scannedCount: number) => void;
}): Promise<number> {
  const folders = await Promise.all(
    (await MediaLibrary.Album.getAll()).map(async (album) => ({
      album,
      id: album.id,
      title: await album.getTitle(),
    })),
  );
  const defaultIncludedIds = getDefaultBackupFolderIds(folders);
  const selectedIds = new Set(params.includedAlbumIds ?? defaultIncludedIds);
  const selectedFolders = folders
    .filter((folder) => isCameraRollFolder(folder.title) || selectedIds.has(folder.id))
    .sort((a, b) => Number(isCameraRollFolder(b.title)) - Number(isCameraRollFolder(a.title)));
  const scanTargets: (MediaLibrary.Album | null)[] =
    folders.length === 0 ? [null] : selectedFolders.map((folder) => folder.album);

  let totalEnqueued = 0;
  let scannedTotal = 0;
  const now = Date.now();

  for (const album of scanTargets) {
    if (params.signal.aborted) break;
    const scanKey = album?.id ?? '__all__';
    const syncState = await getFolderSyncState(scanKey);
    const needsFullReconcile =
      !params.quickScanOnly ||
      !syncState ||
      syncState.is_initial_scan_done === 0 ||
      now - syncState.last_full_scan_at >= FULL_RECONCILE_INTERVAL_MS;

    let offset = 0;
    let newestModTime = syncState?.newest_mod_time ?? 0;
    let reachedWatermark = false;
    let completedFullScan = true;
    const scanStartedAt = Date.now();

    while (!params.signal.aborted) {
      const sortField = needsFullReconcile
        ? MediaLibrary.AssetField.CREATION_TIME
        : MediaLibrary.AssetField.MODIFICATION_TIME;
      const query = new MediaLibrary.Query()
        .within(MediaLibrary.AssetField.MEDIA_TYPE, params.mediaTypes)
        .orderBy({ key: sortField, ascending: false })
        .offset(offset)
        .limit(SCAN_PAGE_SIZE);
      if (album) query.album(album);

      const page = await query.exe();
      if (page.length === 0) break;

      const metas: ScannedAssetMeta[] = [];
      for (let i = 0; i < page.length; i += META_CONCURRENCY) {
        if (params.signal.aborted) break;
        const slice = page.slice(i, i + META_CONCURRENCY);
        const chunk = await Promise.all(slice.map((asset) => extractScannedMeta(asset, scanKey)));
        metas.push(...chunk);
        await yieldToEventLoop();
      }
      if (params.signal.aborted) break;
      for (const m of metas) {
        if (m.modificationTime > newestModTime) {
          newestModTime = m.modificationTime;
        }
      }

      if (!needsFullReconcile && syncState && syncState.newest_mod_time > 0) {
        const freshMetas = metas.filter((m) => m.modificationTime > syncState.newest_mod_time);
        if (freshMetas.length > 0) {
          totalEnqueued += await upsertScannedAssetsBatch(freshMetas, scanStartedAt);
        }
        if (freshMetas.length < metas.length || offset + page.length >= SCAN_PAGE_SIZE * 2) {
          reachedWatermark = true;
        }
      } else {
        totalEnqueued += await upsertScannedAssetsBatch(metas, scanStartedAt);
      }

      scannedTotal += page.length;
      params.onScanPage?.(scannedTotal);

      if (reachedWatermark || page.length < SCAN_PAGE_SIZE) {
        break;
      }
      offset += page.length;
      await yieldToEventLoop();
    }

    if (params.signal.aborted) {
      completedFullScan = false;
    }

    if (needsFullReconcile && completedFullScan) {
      await pruneStaleAlbumAssets(scanKey, scanStartedAt);
      await upsertFolderSyncState({
        album_id: scanKey,
        last_full_scan_at: Date.now(),
        newest_mod_time: newestModTime,
        is_initial_scan_done: 1,
      });
    } else if (newestModTime > (syncState?.newest_mod_time ?? 0)) {
      await upsertFolderSyncState({
        album_id: scanKey,
        last_full_scan_at: syncState?.last_full_scan_at ?? 0,
        newest_mod_time: newestModTime,
        is_initial_scan_done: syncState?.is_initial_scan_done ?? 0,
      });
    }
  }

  return totalEnqueued;
}

interface PendingHashItem {
  row: BackupQueueRow;
  localUri: string;
  filename: string;
  mimeType: string;
  sizeBytes: number | null;
  isVideo: boolean;
}

async function resolveAssetForHashing(
  row: BackupQueueRow,
): Promise<{ cached?: PreparedCandidate; needsHash?: PendingHashItem }> {
  const isVideo =
    row.media_type === String(MediaLibrary.MediaType.VIDEO) ||
    row.media_type.toLowerCase() === 'video';

  if (row.sha256 && row.local_uri && row.mime_type) {
    return {
      cached: {
        row,
        localUri: row.local_uri,
        filename: row.filename || `media_${row.asset_id}`,
        mimeType: row.mime_type,
        sha256: row.sha256,
        isVideo,
      },
    };
  }

  try {
    const asset = new MediaLibrary.Asset(row.asset_id);
    const info = await asset.getInfo();
    const filename = info.filename || row.filename || `media_${row.asset_id}`;

    if (!isSupportedMediaFilename(filename)) {
      await markRowPermanentFailure(row.asset_id, `Unsupported media format: ${filename}`);
      return {};
    }

    const localUri = info.uri;
    if (!localUri || (!localUri.startsWith('file://') && !localUri.startsWith('content://'))) {
      await markRowDeferredIcloud(
        row.asset_id,
        Date.now() + ICLOUD_RETRY_DELAY_MS,
        'Asset not available locally (iCloud or offloaded)',
      );
      return {};
    }

    const mimeType = guessMimeTypeFromFilename(filename, isVideo);
    const rawFileSize = (info as unknown as { fileSize?: unknown }).fileSize;
    const sizeBytes = typeof rawFileSize === 'number' ? rawFileSize : null;
    if (sizeBytes === 0) {
      await markRowPermanentFailure(row.asset_id, 'Empty 0-byte media file');
      return {};
    }

    return {
      needsHash: {
        row,
        localUri,
        filename,
        mimeType,
        sizeBytes,
        isVideo,
      },
    };
  } catch (err) {
    const classified = classifyBackupError(err);
    if (classified.kind === 'icloud') {
      await markRowDeferredIcloud(
        row.asset_id,
        Date.now() + ICLOUD_RETRY_DELAY_MS,
        classified.message,
      );
    } else if (classified.kind === 'permanent') {
      await markRowPermanentFailure(row.asset_id, classified.message);
    } else {
      const nextRetry = Date.now() + computeBackoffMs(row.retry_count);
      await markRowRetry({
        assetId: row.asset_id,
        retryCount: row.retry_count + 1,
        nextRetryAt: nextRetry,
        error: classified.message,
      });
    }
    return {};
  }
}

async function prepareBatchCandidates(
  batch: BackupQueueRow[],
  signal: AbortSignal,
): Promise<PreparedCandidate[]> {
  const prepared: PreparedCandidate[] = [];
  const needsHash: PendingHashItem[] = [];

  for (const row of batch) {
    if (signal.aborted) break;
    const resolved = await resolveAssetForHashing(row);
    if (resolved.cached) prepared.push(resolved.cached);
    else if (resolved.needsHash) needsHash.push(resolved.needsHash);
    await yieldToEventLoop();
  }

  if (signal.aborted || needsHash.length === 0) return prepared;

  const nativeHashes = await computeSha256BatchNative(
    needsHash.map((item) => item.localUri),
  ).catch(() => null);

  const hashedBatchToPersist: {
    assetId: string;
    sha256: string;
    localUri: string;
    filename: string;
    mimeType: string;
    sizeBytes: number | null;
  }[] = [];

  for (const item of needsHash) {
    if (signal.aborted) break;
    try {
      const sha256 =
        nativeHashes?.[item.localUri] ?? (await computeFileSha256(item.localUri));
      hashedBatchToPersist.push({
        assetId: item.row.asset_id,
        sha256,
        localUri: item.localUri,
        filename: item.filename,
        mimeType: item.mimeType,
        sizeBytes: item.sizeBytes,
      });
      prepared.push({
        row: item.row,
        localUri: item.localUri,
        filename: item.filename,
        mimeType: item.mimeType,
        sha256,
        isVideo: item.isVideo,
      });
    } catch (err) {
      const classified = classifyBackupError(err);
      if (classified.kind === 'permanent') {
        await markRowPermanentFailure(item.row.asset_id, classified.message);
      } else {
        await markRowRetry({
          assetId: item.row.asset_id,
          retryCount: item.row.retry_count + 1,
          nextRetryAt: Date.now() + computeBackoffMs(item.row.retry_count),
          error: classified.message,
        });
      }
    }
    await yieldToEventLoop();
  }

  if (hashedBatchToPersist.length > 0) {
    await markRowsHashedBatch(hashedBatchToPersist);
  }

  return prepared;
}

async function runWorkerPool<T>(
  items: T[],
  concurrency: number,
  signal: AbortSignal,
  workerFn: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0 || concurrency <= 0) return;
  let index = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (!signal.aborted) {
      const current = index;
      index += 1;
      if (current >= items.length) break;
      await workerFn(items[current]);
    }
  });
  await Promise.all(workers);
}

export async function runBackupCycle(options: BackupRunOptions = {}): Promise<BackupProgress> {
  if (backupInFlight) {
    if (options.forceManual && !backupInFlightManual) {
      await cancelBackupCycle();
    } else {
      return backupInFlight;
    }
  }

  const controller = new AbortController();
  const abort = () => controller.abort();
  if (options.signal?.aborted) {
    abort();
  } else {
    options.signal?.addEventListener('abort', abort, { once: true });
  }
  backupAbortController = controller;
  backupInFlightManual = Boolean(options.forceManual);

  const run = runBackupPipeline({
    ...options,
    signal: controller.signal,
  }).finally(() => {
    options.signal?.removeEventListener('abort', abort);
    if (backupAbortController === controller) backupAbortController = null;
    backupInFlight = null;
    backupInFlightManual = false;
  });

  backupInFlight = run;
  return run;
}

async function runBackupPipeline(
  options: BackupRunOptions & { signal: AbortSignal },
): Promise<BackupProgress> {
  let lastEmitAt = 0;
  const emit = (p: BackupProgress) => {
    const isTerminal =
      !p.running ||
      p.phase === 'done' ||
      p.phase === 'paused' ||
      p.phase === 'error' ||
      p.phase === 'idle';
    const now = Date.now();
    if (isTerminal || now - lastEmitAt >= PROGRESS_THROTTLE_MS) {
      lastEmitAt = now;
      options.onProgress?.(p);
    }
    return p;
  };

  const settings = await getBackupSettings();
  if (!settings.enabled) {
    return emit({
      running: false,
      phase: 'idle',
      message: 'Backup is disabled',
      processed: 0,
      total: 0,
      uploaded: 0,
      skipped: 0,
    });
  }

  const [serverUrl, token] = await Promise.all([getServerUrl(), getAuthToken()]);
  if (!serverUrl || !token) {
    return emit({
      running: false,
      phase: 'paused',
      message: 'Sign in to a server to back up media',
      processed: 0,
      total: 0,
      uploaded: 0,
      skipped: 0,
    });
  }

  const net = await Network.getNetworkStateAsync();
  if (!net.isConnected || net.isInternetReachable === false) {
    return emit({
      running: false,
      phase: 'paused',
      message: 'Waiting for network connection',
      processed: 0,
      total: 0,
      uploaded: 0,
      skipped: 0,
    });
  }

  const isWifi = net.type === Network.NetworkStateType.WIFI;
  if (settings.wifiOnly && !options.forceManual && !isWifi) {
    return emit({
      running: false,
      phase: 'paused',
      message: 'Waiting for Wi-Fi',
      processed: 0,
      total: 0,
      uploaded: 0,
      skipped: 0,
    });
  }

  const perm = await MediaLibrary.getPermissionsAsync();
  if (!perm.granted) {
    if (!options.forceManual) {
      return emit({
        running: false,
        phase: 'paused',
        message: 'Camera roll permission needed',
        processed: 0,
        total: 0,
        uploaded: 0,
        skipped: 0,
      });
    }
    const requested = await MediaLibrary.requestPermissionsAsync();
    if (!requested.granted) {
      return emit({
        running: false,
        phase: 'error',
        message: 'Camera roll permission denied',
        processed: 0,
        total: 0,
        uploaded: 0,
        skipped: 0,
      });
    }
  }

  await resetStuckUploadingRows();

  emit({
    running: true,
    phase: 'scanning',
    message: 'Scanning folders...',
    processed: 0,
    total: 0,
    uploaded: 0,
    skipped: 0,
  });

  const mediaTypes: MediaLibrary.MediaType[] = settings.includeVideos
    ? [MediaLibrary.MediaType.IMAGE, MediaLibrary.MediaType.VIDEO]
    : [MediaLibrary.MediaType.IMAGE];

  await scanFoldersIntoQueue({
    mediaTypes,
    includedAlbumIds: settings.includedAlbumIds,
    quickScanOnly: Boolean(options.quickScanOnly),
    signal: options.signal,
    onScanPage: (scannedCount) => {
      emit({
        running: true,
        phase: 'scanning',
        message: `Scanning folders (${scannedCount} checked)...`,
        processed: 0,
        total: 0,
        uploaded: 0,
        skipped: 0,
      });
    },
  });

  if (options.signal.aborted) {
    const stats = await getQueueStats();
    return emit({
      running: false,
      phase: 'paused',
      message: 'Backup paused',
      processed: 0,
      total: stats.pending,
      uploaded: 0,
      skipped: 0,
      pendingCount: stats.pending,
      failedCount: stats.failedPermanent,
      doneCount: stats.done,
    });
  }

  const client = new LuminaClient(serverUrl, token);
  const startedAt = Date.now();
  const drainAll = Boolean(options.drainRemaining);
  const { photoWorkers, videoWorkers } = getUploadConcurrency({ isWifi });

  let uploaded = 0;
  let skipped = 0;
  let processed = 0;
  let authErrorMessage: string | null = null;

  const initialStats = await getQueueStats();
  const initialPending = initialStats.pending;

  while (!options.signal.aborted) {
    if (!drainAll && Date.now() - startedAt >= BG_TIME_BUDGET_MS) {
      break;
    }

    const batch = await getNextPendingBatch(LOOKAHEAD_BATCH_SIZE);
    if (batch.length === 0) break;

    emit({
      running: true,
      phase: 'hashing',
      message: `Preparing ${batch.length} items...`,
      processed,
      total: Math.max(initialPending, processed + batch.length),
      uploaded,
      skipped,
      currentFile: batch[0]?.filename ?? undefined,
    });
    const prepared = await prepareBatchCandidates(batch, options.signal);

    if (options.signal.aborted || prepared.length === 0) continue;

    // Batch checkHashes against server (max 100 per request)
    const existingHashes = new Set<string>();
    try {
      for (let i = 0; i < prepared.length; i += CHECK_HASHES_BATCH_SIZE) {
        const chunk = prepared.slice(i, i + CHECK_HASHES_BATCH_SIZE).map((c) => c.sha256);
        const found = await client.checkHashes(chunk);
        for (const h of found) existingHashes.add(h);
      }
    } catch (err) {
      const classified = classifyBackupError(err);
      if (classified.kind === 'auth') {
        authErrorMessage = 'Session expired. Please sign in again.';
        break;
      }
      // Transient checkHashes failure: continue and let upload handle or retry next pass
    }

    const nowIso = new Date().toISOString();
    const alreadyOnServer: { assetId: string; sha256: string; backedUpAt: string }[] = [];
    const toUpload: PreparedCandidate[] = [];

    for (const candidate of prepared) {
      if (existingHashes.has(candidate.sha256)) {
        alreadyOnServer.push({
          assetId: candidate.row.asset_id,
          sha256: candidate.sha256,
          backedUpAt: nowIso,
        });
        skipped += 1;
        processed += 1;
      } else {
        toUpload.push(candidate);
      }
    }

    if (alreadyOnServer.length > 0) {
      await markRowsDoneBatch(alreadyOnServer);
    }

    const photoQueue = toUpload.filter((c) => !c.isVideo);
    const videoQueue = toUpload.filter((c) => c.isVideo);
    const uploadController = new AbortController();
    const forwardAbort = () => uploadController.abort();
    options.signal.addEventListener('abort', forwardAbort, { once: true });

    const uploadWorker = async (candidate: PreparedCandidate) => {
      if (uploadController.signal.aborted) return;
      await markRowUploading(candidate.row.asset_id);
      emit({
        running: true,
        phase: 'uploading',
        message: `Backing up ${candidate.filename}...`,
        processed,
        total: Math.max(initialPending, processed + toUpload.length),
        uploaded,
        skipped,
        currentFile: candidate.filename,
      });

      try {
        const item = await client.uploadFile(
          candidate.localUri,
          candidate.mimeType,
          undefined,
          uploadController.signal,
        );
        await markRowDone({
          assetId: candidate.row.asset_id,
          sha256: item.sha256,
          serverMediaId: item.id,
          backedUpAt: new Date().toISOString(),
        });
        uploaded += 1;
        processed += 1;
        options.onItemUploaded?.(item);
      } catch (err) {
        if (uploadController.signal.aborted) {
          await markRowRetry({
            assetId: candidate.row.asset_id,
            retryCount: candidate.row.retry_count,
            nextRetryAt: 0,
            error: 'Paused',
          });
          return;
        }
        const classified = classifyBackupError(err);
        if (classified.kind === 'auth') {
          authErrorMessage = 'Session expired. Please sign in again.';
          await markRowRetry({
            assetId: candidate.row.asset_id,
            retryCount: candidate.row.retry_count,
            nextRetryAt: 0,
            error: classified.message,
          });
          uploadController.abort();
        } else if (classified.kind === 'permanent') {
          await markRowPermanentFailure(candidate.row.asset_id, classified.message);
          processed += 1;
        } else if (classified.kind === 'icloud') {
          await markRowDeferredIcloud(
            candidate.row.asset_id,
            Date.now() + ICLOUD_RETRY_DELAY_MS,
            classified.message,
          );
          processed += 1;
        } else {
          await markRowRetry({
            assetId: candidate.row.asset_id,
            retryCount: candidate.row.retry_count + 1,
            nextRetryAt: Date.now() + computeBackoffMs(candidate.row.retry_count),
            error: classified.message,
          });
          processed += 1;
        }
      }
    };

    try {
      await Promise.all([
        runWorkerPool(photoQueue, photoWorkers, uploadController.signal, uploadWorker),
        runWorkerPool(videoQueue, videoWorkers, uploadController.signal, uploadWorker),
      ]);
    } finally {
      options.signal.removeEventListener('abort', forwardAbort);
    }

    if (authErrorMessage) break;
  }

  const finalStats = await getQueueStats();
  const remaining = finalStats.pending;
  const nowIso = new Date().toISOString();

  if (processed > 0 || uploaded > 0 || skipped > 0) {
    const latestSettings = await getBackupSettings();
    await setBackupSettings({
      ...latestSettings,
      lastBackupAt: nowIso,
      lastUploadedCount: uploaded,
      lastSkippedCount: skipped,
    });
  }

  if (authErrorMessage) {
    return emit({
      running: false,
      phase: 'paused',
      message: authErrorMessage,
      processed,
      total: processed + remaining,
      uploaded,
      skipped,
      hasMore: remaining > 0,
      pendingCount: remaining,
      failedCount: finalStats.failedPermanent,
      doneCount: finalStats.done,
    });
  }

  if (options.signal.aborted) {
    return emit({
      running: false,
      phase: 'paused',
      message: 'Backup paused',
      processed,
      total: processed + remaining,
      uploaded,
      skipped,
      hasMore: remaining > 0,
      pendingCount: remaining,
      failedCount: finalStats.failedPermanent,
      doneCount: finalStats.done,
    });
  }

  const hasMore = remaining > 0;
  let message = 'Everything is backed up';
  if (uploaded > 0) {
    message = `Backed up ${uploaded} item${uploaded === 1 ? '' : 's'}${
      skipped > 0 ? ` (${skipped} already on server)` : ''
    }${hasMore ? ` • ${remaining} remaining` : ''}`;
  } else if (skipped > 0) {
    message = `All ${skipped} checked item${skipped === 1 ? '' : 's'} already backed up`;
  } else if (hasMore) {
    message = `${remaining} item${remaining === 1 ? '' : 's'} queued for retry`;
  }

  return emit({
    running: false,
    phase: 'done',
    message,
    processed,
    total: processed + remaining,
    uploaded,
    skipped,
    hasMore,
    pendingCount: remaining,
    failedCount: finalStats.failedPermanent,
    doneCount: finalStats.done,
  });
}

export function subscribeToMediaLibraryChanges(onChange: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const sub = MediaLibrary.addListener(() => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      onChange();
    }, 2000);
  });
  return () => {
    if (timer) clearTimeout(timer);
    sub.remove();
  };
}

// Register background task at module top-level
try {
  if (!TaskManager.isTaskDefined(LUMINA_BACKUP_TASK)) {
    TaskManager.defineTask(LUMINA_BACKUP_TASK, async () => {
      try {
        const res = await runBackupCycle({
          forceManual: false,
          drainRemaining: false,
          quickScanOnly: false,
        });
        return res.phase === 'error'
          ? BackgroundTask.BackgroundTaskResult.Failed
          : BackgroundTask.BackgroundTaskResult.Success;
      } catch {
        return BackgroundTask.BackgroundTaskResult.Failed;
      }
    });
  }
} catch {
  // Ignore if TaskManager is unavailable in the current runtime
}

export async function syncBackgroundBackupRegistration(enabled: boolean): Promise<void> {
  try {
    const status = await BackgroundTask.getStatusAsync();
    if (status === BackgroundTask.BackgroundTaskStatus.Restricted) return;

    const registered = await TaskManager.isTaskRegisteredAsync(LUMINA_BACKUP_TASK);
    if (enabled && !registered) {
      await BackgroundTask.registerTaskAsync(LUMINA_BACKUP_TASK, {
        minimumInterval: 15, // minutes
      });
    } else if (!enabled && registered) {
      await BackgroundTask.unregisterTaskAsync(LUMINA_BACKUP_TASK);
    }
  } catch {
    // Simulator / Expo Go may restrict background task registration
  }
}
