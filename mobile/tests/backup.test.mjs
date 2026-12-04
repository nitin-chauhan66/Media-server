import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyBackupError,
  computeBackoffMs,
  getFolderBackupBadgeState,
  getUploadConcurrency,
  guessMimeTypeFromFilename,
  isSupportedMediaFilename,
  mergeSortedMediaDesc,
  reconcileAssetBatch,
} from '../src/services/backupCore.ts';
import {
  BoundedLruCache,
  LifoThumbnailScheduler,
} from '../src/utils/thumbQueue.ts';

test('classifyBackupError distinguishes auth, permanent, icloud, and transient errors', () => {
  assert.equal(classifyBackupError({ status: 401, message: 'Unauthorized' }).kind, 'auth');
  assert.equal(classifyBackupError({ status: 403, message: 'Forbidden' }).kind, 'auth');
  assert.equal(classifyBackupError({ status: 413, message: 'Payload Too Large' }).kind, 'permanent');
  assert.equal(classifyBackupError({ status: 415, message: 'Unsupported Media Type' }).kind, 'permanent');
  assert.equal(classifyBackupError(new Error('ENOENT: no such file or directory')).kind, 'permanent');
  assert.equal(classifyBackupError(new Error('Asset is stored in iCloud')).kind, 'icloud');
  assert.equal(classifyBackupError({ status: 503, message: 'Service Unavailable' }).kind, 'transient');
  assert.equal(classifyBackupError(new Error('Network request failed')).kind, 'transient');
});

test('computeBackoffMs grows exponentially and caps at 30 minutes', () => {
  assert.equal(computeBackoffMs(0, 0), 5000);
  assert.equal(computeBackoffMs(1, 0), 10000);
  assert.equal(computeBackoffMs(2, 0), 20000);
  assert.ok(computeBackoffMs(0, 1) > 5000);
  assert.equal(computeBackoffMs(20, 1), 1_600_000);
  assert.ok(computeBackoffMs(20, 1) <= 30 * 60 * 1000);
});

test('getUploadConcurrency scales photo workers on Wi-Fi vs cellular', () => {
  assert.deepEqual(getUploadConcurrency({ isWifi: true }), { photoWorkers: 3, videoWorkers: 1 });
  assert.deepEqual(getUploadConcurrency({ isWifi: false }), { photoWorkers: 1, videoWorkers: 1 });
});

test('reconcileAssetBatch inserts new items, skips unchanged done, and requeues edited done items', () => {
  const existing = new Map([
    ['done-unchanged', { assetId: 'done-unchanged', status: 'done', modificationTime: 1000 }],
    ['done-edited', { assetId: 'done-edited', status: 'done', modificationTime: 1000 }],
    ['pending-updated', { assetId: 'pending-updated', status: 'pending', modificationTime: 1000 }],
  ]);

  const scanned = [
    { assetId: 'new-item', albumId: 'cam', filename: 'IMG_1.jpg', mediaType: 'photo', creationTime: 2000, modificationTime: 2000 },
    { assetId: 'done-unchanged', albumId: 'cam', filename: 'IMG_2.jpg', mediaType: 'photo', creationTime: 1000, modificationTime: 1000 },
    { assetId: 'done-edited', albumId: 'cam', filename: 'IMG_3.jpg', mediaType: 'photo', creationTime: 1000, modificationTime: 1500 },
    { assetId: 'pending-updated', albumId: 'cam', filename: 'IMG_4.jpg', mediaType: 'photo', creationTime: 1000, modificationTime: 1200 },
  ];

  const actions = reconcileAssetBatch(scanned, existing);
  assert.deepEqual(
    actions.map((a) => [a.type, a.asset.assetId]),
    [
      ['insert', 'new-item'],
      ['requeue_edited', 'done-edited'],
      ['touch_meta', 'pending-updated'],
    ],
  );
});

test('isSupportedMediaFilename and guessMimeTypeFromFilename handle common formats', () => {
  assert.equal(isSupportedMediaFilename('IMG_001.JPG'), true);
  assert.equal(isSupportedMediaFilename('clip.mp4'), true);
  assert.equal(isSupportedMediaFilename('archive.zip'), false);
  assert.equal(isSupportedMediaFilename(null), true);
  assert.equal(guessMimeTypeFromFilename('video.mov', true), 'video/quicktime');
  assert.equal(guessMimeTypeFromFilename('photo.webp', false), 'image/webp');
});

test('mergeSortedMediaDesc inserts small batches in descending order and supports updates/deletes', () => {
  const initial = [
    { id: 'c', taken_at: '2026-12-03T10:00:00Z', created_at: '2026-12-03T10:00:00Z' },
    { id: 'a', taken_at: '2026-12-01T10:00:00Z', created_at: '2026-12-01T10:00:00Z' },
  ];

  const merged = mergeSortedMediaDesc(
    initial,
    [
      { id: 'd', taken_at: '2026-12-04T10:00:00Z', created_at: '2026-12-04T10:00:00Z' },
      { id: 'b', taken_at: '2026-12-02T10:00:00Z', created_at: '2026-12-02T10:00:00Z' },
    ],
    [],
  );
  assert.deepEqual(
    merged.map((m) => m.id),
    ['d', 'c', 'b', 'a'],
  );

  const afterDelete = mergeSortedMediaDesc(merged, [], ['b']);
  assert.deepEqual(
    afterDelete.map((m) => m.id),
    ['d', 'c', 'a'],
  );
});

test('getFolderBackupBadgeState only marks folder done when all items are backed up and folder is included', () => {
  assert.equal(
    getFolderBackupBadgeState({
      backupEnabled: false,
      deviceAssetCount: 10,
      initialScanDone: true,
      done: 10,
      pending: 0,
      uploading: 0,
      failed: 0,
    }),
    'excluded',
  );
  assert.equal(
    getFolderBackupBadgeState({
      backupEnabled: true,
      deviceAssetCount: 10,
      initialScanDone: false,
      done: 10,
      pending: 0,
      uploading: 0,
      failed: 0,
    }),
    'syncing',
  );
  assert.equal(
    getFolderBackupBadgeState({
      backupEnabled: true,
      deviceAssetCount: 10,
      initialScanDone: true,
      done: 8,
      pending: 2,
      uploading: 0,
      failed: 0,
    }),
    'syncing',
  );
  assert.equal(
    getFolderBackupBadgeState({
      backupEnabled: true,
      deviceAssetCount: 10,
      initialScanDone: true,
      done: 9,
      pending: 0,
      uploading: 0,
      failed: 1,
    }),
    'partial',
  );
  assert.equal(
    getFolderBackupBadgeState({
      backupEnabled: true,
      deviceAssetCount: 10,
      initialScanDone: true,
      done: 10,
      pending: 0,
      uploading: 0,
      failed: 0,
    }),
    'done',
  );
});

test('BoundedLruCache evicts oldest entry when capacity is reached', () => {
  const cache = new BoundedLruCache(2);
  cache.set('a', 1);
  cache.set('b', 2);
  assert.equal(cache.get('a'), 1); // refreshes 'a'
  cache.set('c', 3); // evicts 'b'
  assert.equal(cache.get('b'), undefined);
  assert.equal(cache.get('a'), 1);
  assert.equal(cache.get('c'), 3);
});

test('LifoThumbnailScheduler prioritizes newest items, bounds concurrency, and skips aborted tasks', async () => {
  const scheduler = new LifoThumbnailScheduler(1);
  const executed = [];
  let releaseFirst;
  const firstGate = new Promise((r) => {
    releaseFirst = r;
  });

  const p1 = scheduler.enqueue('first', async () => {
    executed.push('first');
    await firstGate;
    return 'thumb-1';
  });

  const abortedCtrl = new AbortController();
  const p2 = scheduler.enqueue(
    'aborted-middle',
    async () => {
      executed.push('aborted-middle');
      return 'thumb-2';
    },
    abortedCtrl.signal,
  );
  const p3 = scheduler.enqueue('newest-visible', async () => {
    executed.push('newest-visible');
    return 'thumb-3';
  });

  // Cancel middle item before slot frees up
  abortedCtrl.abort();
  assert.equal(await p2, null);

  releaseFirst();
  assert.equal(await p1, 'thumb-1');
  assert.equal(await p3, 'thumb-3');
  assert.deepEqual(executed, ['first', 'newest-visible']);
});
