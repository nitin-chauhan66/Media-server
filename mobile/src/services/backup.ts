import * as BackgroundTask from 'expo-background-task';
import { File } from 'expo-file-system';
import * as MediaLibrary from 'expo-media-library';
import * as Network from 'expo-network';
import * as TaskManager from 'expo-task-manager';
import { LuminaClient } from '../api/client';
import {
  getAuthToken,
  getBackupLedger,
  getBackupSettings,
  getServerUrl,
  setBackupLedger,
  setBackupSettings,
} from '../storage/store';
import type { BackupProgress, MediaItem } from '../types/media';

export const LUMINA_BACKUP_TASK = 'lumina-camera-roll-backup-v1';

const BATCH_SCAN_LIMIT = 60;
const MAX_UPLOADS_PER_CYCLE = 25;

let backupInFlight: Promise<BackupProgress> | null = null;

function guessMimeType(filename: string, mediaType: MediaLibrary.MediaType): string {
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
    case 'mp4':
    case 'm4v':
      return 'video/mp4';
    case 'mov':
      return 'video/quicktime';
    case 'mkv':
      return 'video/x-matroska';
    case 'webm':
      return 'video/webm';
    default:
      return mediaType === MediaLibrary.MediaType.VIDEO ? 'video/mp4' : 'image/jpeg';
  }
}

export async function computeFileSha256(localUri: string): Promise<string> {
  const file = new File(localUri);
  return file.digest('SHA-256');
}

export interface BackupRunOptions {
  forceManual?: boolean;
  onProgress?: (progress: BackupProgress) => void;
  onItemUploaded?: (item: MediaItem) => void;
  signal?: AbortSignal;
}

export async function runBackupCycle(options: BackupRunOptions = {}): Promise<BackupProgress> {
  if (backupInFlight) {
    return backupInFlight;
  }
  const run = runBackupCycleInternal(options).finally(() => {
    backupInFlight = null;
  });
  backupInFlight = run;
  return run;
}

async function runBackupCycleInternal(options: BackupRunOptions = {}): Promise<BackupProgress> {
  const emit = (p: BackupProgress) => {
    options.onProgress?.(p);
    return p;
  };

  const settings = await getBackupSettings();
  if (!settings.enabled && !options.forceManual) {
    return emit({
      running: false,
      phase: 'idle',
      message: 'Auto-backup is disabled',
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

  if (settings.wifiOnly && !options.forceManual && net.type !== Network.NetworkStateType.WIFI) {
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

  emit({
    running: true,
    phase: 'scanning',
    message: 'Scanning camera roll...',
    processed: 0,
    total: 0,
    uploaded: 0,
    skipped: 0,
  });

  const mediaTypes: MediaLibrary.MediaType[] = settings.includeVideos
    ? [MediaLibrary.MediaType.IMAGE, MediaLibrary.MediaType.VIDEO]
    : [MediaLibrary.MediaType.IMAGE];

  const assets = await new MediaLibrary.Query()
    .within(MediaLibrary.AssetField.MEDIA_TYPE, mediaTypes)
    .orderBy({ key: MediaLibrary.AssetField.CREATION_TIME, ascending: false })
    .limit(BATCH_SCAN_LIMIT)
    .exe();

  const ledger = await getBackupLedger();
  const candidates = assets.filter((asset) => !ledger[asset.id]);
  if (candidates.length === 0) {
    const done = {
      ...settings,
      lastBackupAt: new Date().toISOString(),
      lastUploadedCount: 0,
      lastSkippedCount: assets.length,
    };
    await setBackupSettings(done);
    return emit({
      running: false,
      phase: 'done',
      message: 'Everything in recent camera roll is backed up',
      processed: 0,
      total: 0,
      uploaded: 0,
      skipped: assets.length,
    });
  }

  const client = new LuminaClient(serverUrl, token);
  const hashedCandidates: Array<{
    asset: MediaLibrary.Asset;
    filename: string;
    localUri: string;
    sha256: string;
    mimeType: string;
  }> = [];

  for (let i = 0; i < candidates.length && hashedCandidates.length < MAX_UPLOADS_PER_CYCLE; i++) {
    if (options.signal?.aborted) break;
    const asset = candidates[i];

    try {
      const info = await asset.getInfo();
      const filename = info.filename || `media_${i}`;
      emit({
        running: true,
        phase: 'hashing',
        message: `Checking ${filename}...`,
        processed: i,
        total: candidates.length,
        uploaded: 0,
        skipped: 0,
        currentFile: filename,
      });

      const localUri = info.uri;
      if (!localUri || (!localUri.startsWith('file://') && !localUri.startsWith('content://'))) {
        continue;
      }
      const ext = filename.split('.').pop()?.toLowerCase() ?? '';
      const supported = ['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'tif', 'tiff', 'mp4', 'mov', 'mkv', 'webm', 'avi', 'm4v'];
      if (!supported.includes(ext)) continue;

      const sha256 = await computeFileSha256(localUri);
      hashedCandidates.push({
        asset,
        filename,
        localUri,
        sha256,
        mimeType: guessMimeType(filename, info.mediaType),
      });
    } catch {
      // Skip unreadable/iCloud-offloaded asset without breaking cycle
    }
  }

  if (hashedCandidates.length === 0) {
    return emit({
      running: false,
      phase: 'done',
      message: 'No new compatible photos or videos to back up',
      processed: 0,
      total: 0,
      uploaded: 0,
      skipped: 0,
    });
  }

  const existingHashes = new Set(
    await client.checkHashes(hashedCandidates.map((c) => c.sha256)),
  );

  let uploaded = 0;
  let skipped = 0;
  const nowIso = new Date().toISOString();

  for (let i = 0; i < hashedCandidates.length; i++) {
    if (options.signal?.aborted) break;
    const entry = hashedCandidates[i];
    if (existingHashes.has(entry.sha256)) {
      ledger[entry.asset.id] = {
        sha256: entry.sha256,
        backedUpAt: nowIso,
      };
      skipped += 1;
      continue;
    }

    emit({
      running: true,
      phase: 'uploading',
      message: `Backing up ${entry.filename} (${i + 1}/${hashedCandidates.length})`,
      processed: i,
      total: hashedCandidates.length,
      uploaded,
      skipped,
      currentFile: entry.filename,
    });

    try {
      const item = await client.uploadFile(
        entry.localUri,
        entry.mimeType,
        undefined,
        options.signal,
      );
      ledger[entry.asset.id] = {
        sha256: item.sha256,
        serverMediaId: item.id,
        backedUpAt: nowIso,
      };
      uploaded += 1;
      options.onItemUploaded?.(item);
    } catch {
      // Leave unrecorded so next cycle retries automatically
    }
  }

  await setBackupLedger(ledger);
  await setBackupSettings({
    ...settings,
    lastBackupAt: nowIso,
    lastUploadedCount: uploaded,
    lastSkippedCount: skipped,
  });

  return emit({
    running: false,
    phase: 'done',
    message:
      uploaded > 0
        ? `Backed up ${uploaded} item${uploaded === 1 ? '' : 's'}${skipped > 0 ? ` (${skipped} already on server)` : ''}`
        : `All ${skipped} checked item${skipped === 1 ? '' : 's'} already backed up`,
    processed: hashedCandidates.length,
    total: hashedCandidates.length,
    uploaded,
    skipped,
  });
}

// Register background task at module top-level
try {
  if (!TaskManager.isTaskDefined(LUMINA_BACKUP_TASK)) {
    TaskManager.defineTask(LUMINA_BACKUP_TASK, async () => {
      try {
        const res = await runBackupCycle({ forceManual: false });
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
