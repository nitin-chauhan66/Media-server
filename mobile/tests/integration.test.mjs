import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { ApiError, LuminaClient } from '../src/api/client.ts';
import {
  classifyBackupError,
  computeBackoffMs,
  mergeSortedMediaDesc,
  reconcileAssetBatch,
} from '../src/services/backupCore.ts';
import { getDefaultBackupFolderIds, isBackupFolderEnabled } from '../src/utils/backupFolders.ts';
import { buildTimelineLayout } from '../src/utils/timeline.ts';

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (chunks.length === 0) return resolve(null);
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

async function startMockServer() {
  let needsSetup = true;
  const validToken = 'tok-integration-123';
  const user = { id: 'u1', username: 'nitin', display_name: 'Nitin', is_admin: true };

  const media = new Map([
    [
      'm1',
      {
        id: 'm1',
        sha256: 'sha1',
        filename: 'IMG_001.jpg',
        mime_type: 'image/jpeg',
        kind: 'photo',
        size_bytes: 2048,
        width: 1200,
        height: 900,
        duration_secs: null,
        taken_at: '2026-12-12T10:00:00',
        created_at: '2026-12-12T10:00:00',
        caption: 'Beach',
        is_favorite: false,
        has_thumb: true,
      },
    ],
    [
      'm2',
      {
        id: 'm2',
        sha256: 'sha2',
        filename: 'IMG_002.jpg',
        mime_type: 'image/jpeg',
        kind: 'photo',
        size_bytes: 4096,
        width: 1200,
        height: 900,
        duration_secs: null,
        taken_at: '2026-11-15T15:30:00',
        created_at: '2026-11-15T15:30:00',
        caption: 'Mountain',
        is_favorite: true,
        has_thumb: true,
      },
    ],
  ]);

  const albums = new Map();
  const albumShares = new Map();

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const path = url.pathname;
    const method = req.method || 'GET';

    if (path === '/api/health' && method === 'GET') {
      return sendJson(res, 200, { status: 'ok', service: 'lumina-media' });
    }

    if (path === '/api/auth/status' && method === 'GET') {
      return sendJson(res, 200, { needs_setup: needsSetup, allow_registration: false });
    }

    if (path === '/api/auth/setup' && method === 'POST') {
      const body = await readJsonBody(req);
      needsSetup = false;
      return sendJson(res, 200, {
        token: validToken,
        user: { ...user, username: body.username, display_name: body.display_name || body.username },
      });
    }

    if (path === '/api/auth/login' && method === 'POST') {
      const body = await readJsonBody(req);
      if (body.password !== 'secret123') {
        return sendJson(res, 401, { error: 'Invalid credentials' });
      }
      return sendJson(res, 200, { token: validToken, user });
    }

    // Protected routes
    const auth = req.headers.authorization;
    if (auth !== `Bearer ${validToken}`) {
      return sendJson(res, 401, { error: 'Unauthorized' });
    }

    if (path === '/api/auth/me' && method === 'GET') {
      return sendJson(res, 200, user);
    }

    if (path === '/api/media/sync' && method === 'GET') {
      const updatedAfter = url.searchParams.get('updated_after');
      if (!updatedAfter) {
        return sendJson(res, 200, {
          items: Array.from(media.values()),
          deleted_ids: [],
          server_time: '2026-12-12T12:00:00Z',
          total: media.size,
        });
      }
      // Incremental update: add m3, update m1, delete m2
      const m3 = {
        id: 'm3',
        sha256: 'sha3',
        filename: 'IMG_003.jpg',
        mime_type: 'image/jpeg',
        kind: 'photo',
        size_bytes: 3000,
        width: 1200,
        height: 900,
        duration_secs: null,
        taken_at: '2026-12-12T14:00:00',
        created_at: '2026-12-12T14:00:00',
        caption: 'Sunset',
        is_favorite: false,
        has_thumb: true,
      };
      const updatedM1 = { ...media.get('m1'), is_favorite: true };
      media.set('m3', m3);
      media.set('m1', updatedM1);
      media.delete('m2');
      return sendJson(res, 200, {
        items: [m3, updatedM1],
        deleted_ids: ['m2'],
        server_time: '2026-12-12T14:05:00Z',
        total: 2,
      });
    }

    if (path === '/api/media/batch' && method === 'POST') {
      const body = await readJsonBody(req);
      for (const id of body.media_ids) {
        const item = media.get(id);
        if (item && body.is_favorite !== undefined) {
          media.set(id, { ...item, is_favorite: body.is_favorite });
        }
      }
      return sendJson(res, 200, { updated: body.media_ids.length });
    }

    if (path === '/api/albums' && method === 'GET') {
      return sendJson(res, 200, Array.from(albums.values()));
    }

    if (path === '/api/albums' && method === 'POST') {
      const body = await readJsonBody(req);
      const album = {
        id: 'alb-1',
        name: body.name,
        description: body.description || '',
        cover_media_id: null,
        media_count: 0,
        created_at: '2026-12-12T12:00:00Z',
        updated_at: '2026-12-12T12:00:00Z',
      };
      albums.set(album.id, album);
      albumShares.set(album.id, []);
      return sendJson(res, 200, album);
    }

    if (path === '/api/albums/500' && method === 'PATCH') {
      return sendJson(res, 500, { error: 'Database unavailable' });
    }

    if (path === '/api/albums/502' && method === 'PATCH') {
      res.writeHead(502, { 'Content-Type': 'text/plain' });
      res.end('Bad Gateway');
      return;
    }

    if (path === '/api/albums/alb-1' && method === 'PATCH') {
      const body = await readJsonBody(req);
      const alb = albums.get('alb-1');
      if (!alb) return sendJson(res, 404, { error: 'Not found' });
      const updated = { ...alb, name: body.name ?? alb.name };
      albums.set('alb-1', updated);
      return sendJson(res, 200, updated);
    }

    if (path === '/api/albums/alb-1/items' && method === 'POST') {
      const body = await readJsonBody(req);
      const alb = albums.get('alb-1');
      if (!alb) return sendJson(res, 404, { error: 'Not found' });
      const items = body.media_ids.map((id) => media.get(id)).filter(Boolean);
      const updated = {
        ...alb,
        media_count: items.length,
        cover_media_id: items[0]?.id ?? null,
      };
      albums.set('alb-1', updated);
      return sendJson(res, 200, { added: items.length });
    }

    if (path === '/api/albums/alb-1/shares' && method === 'GET') {
      return sendJson(res, 200, albumShares.get('alb-1') || []);
    }

    if (path === '/api/albums/alb-1/shares' && method === 'POST') {
      const body = await readJsonBody(req);
      const list = albumShares.get('alb-1') || [];
      const entry = { user_id: 'u2', username: body.username, display_name: body.username };
      list.push(entry);
      albumShares.set('alb-1', list);
      return sendJson(res, 200, entry);
    }

    if (path === '/api/albums/alb-1/shares/u2' && method === 'DELETE') {
      const list = (albumShares.get('alb-1') || []).filter((s) => s.user_id !== 'u2');
      albumShares.set('alb-1', list);
      return sendJson(res, 200, { removed: true });
    }

    if (path === '/api/albums/alb-1' && method === 'DELETE') {
      albums.delete('alb-1');
      return sendJson(res, 200, { deleted: true });
    }

    return sendJson(res, 404, { error: `Unhandled route: ${method} ${path}` });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('integration: auth lifecycle, error classification, and token session', async (t) => {
  const srv = await startMockServer();
  t.after(() => srv.close());

  const client = new LuminaClient(srv.baseUrl);
  const health = await client.health();
  assert.equal(health.status, 'ok');

  const status1 = await client.authStatus();
  assert.equal(status1.needs_setup, true);

  const setupRes = await client.setup('nitin', 'secret123', 'Nitin');
  assert.equal(setupRes.user.username, 'nitin');
  client.setToken(setupRes.token);

  const me = await client.me();
  assert.equal(me.id, 'u1');

  await assert.rejects(
    () => client.login('nitin', 'wrong-pw'),
    (err) => {
      assert.ok(err instanceof ApiError);
      assert.equal(err.status, 401);
      assert.equal(classifyBackupError(err).kind, 'auth');
      return true;
    },
  );
});

test('integration: incremental media sync merges into sorted timeline layout', async (t) => {
  const srv = await startMockServer();
  t.after(() => srv.close());

  const client = new LuminaClient(srv.baseUrl);
  const auth = await client.setup('nitin', 'secret123');
  client.setToken(auth.token);

  // 1. Initial sync
  const initial = await client.syncMedia();
  assert.equal(initial.server_time, '2026-12-12T12:00:00Z');
  let library = mergeSortedMediaDesc([], initial.items, initial.deleted_ids);
  let layout = buildTimelineLayout(library);
  assert.deepEqual(
    library.map((m) => m.id),
    ['m1', 'm2'],
  );
  assert.equal(layout.anchors.length, 2); // Dec & Nov

  // 2. Incremental sync (adds m3, updates m1.is_favorite, deletes m2)
  const delta = await client.syncMedia({ updatedAfter: initial.server_time });
  assert.equal(delta.server_time, '2026-12-12T14:05:00Z');
  library = mergeSortedMediaDesc(library, delta.items, delta.deleted_ids);
  layout = buildTimelineLayout(library);

  assert.deepEqual(
    library.map((m) => m.id),
    ['m3', 'm1'],
  );
  assert.equal(library[1].is_favorite, true);
  assert.equal(layout.anchors.length, 1); // Both in Dec 2026
  assert.deepEqual(layout.rows[0].itemIds, ['m3', 'm1']);

  // 3. Batch favorite round-trip
  const favRes = await client.batchUpdateMedia(['m3'], { is_favorite: true });
  assert.equal(favRes.updated, 1);
});

test('integration: album creation, media assignment, sharing, and deletion flow', async (t) => {
  const srv = await startMockServer();
  t.after(() => srv.close());

  const client = new LuminaClient(srv.baseUrl);
  const auth = await client.setup('nitin', 'secret123');
  client.setToken(auth.token);

  const created = await client.createAlbum('Vacation', '2026 trip');
  assert.equal(created.id, 'alb-1');

  const added = await client.addAlbumItems('alb-1', ['m1']);
  assert.equal(added.added, 1);

  const listed = await client.listAlbums();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].media_count, 1);
  assert.equal(listed[0].cover_media_id, 'm1');

  const renamed = await client.updateAlbum('alb-1', { name: 'Summer 2026' });
  assert.equal(renamed.name, 'Summer 2026');

  const shared = await client.addAlbumShare('alb-1', 'alice');
  assert.equal(shared.username, 'alice');
  const shares = await client.listAlbumShares('alb-1');
  assert.equal(shares.length, 1);

  await client.removeAlbumShare('alb-1', 'u2');
  const sharesAfter = await client.listAlbumShares('alb-1');
  assert.equal(sharesAfter.length, 0);

  await client.deleteAlbum('alb-1');
  const remaining = await client.listAlbums();
  assert.equal(remaining.length, 0);
});

test('integration: backup folder selection, asset reconciliation, and transient backoff', () => {
  const deviceFolders = [
    { id: 'cam', title: 'Camera Roll' },
    { id: 'wa', title: 'WhatsApp Images' },
  ];
  const defaultIds = getDefaultBackupFolderIds(deviceFolders);
  assert.deepEqual(defaultIds, ['cam']);

  const scannedAssets = [
    { assetId: 'a1', albumId: 'cam', filename: 'P1.jpg', mediaType: 'photo', creationTime: 100, modificationTime: 100 },
    { assetId: 'a2', albumId: 'wa', filename: 'P2.jpg', mediaType: 'photo', creationTime: 200, modificationTime: 200 },
  ];
  const folderById = new Map(deviceFolders.map((f) => [f.id, f]));
  const enabledAssets = scannedAssets.filter((a) =>
    isBackupFolderEnabled(folderById.get(a.albumId), null, defaultIds),
  );
  assert.equal(enabledAssets.length, 1);
  assert.equal(enabledAssets[0].assetId, 'a1');

  const existing = new Map();
  const actions = reconcileAssetBatch(enabledAssets, existing);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].type, 'insert');

  const errInfo = classifyBackupError(new ApiError('Service Unavailable', 503));
  assert.equal(errInfo.kind, 'transient');
  const delay1 = computeBackoffMs(0, 0);
  const delay2 = computeBackoffMs(1, 0);
  assert.ok(delay2 > delay1);
});

test('integration: LuminaClient parses structured JSON errors and plain-text HTTP errors', async (t) => {
  const srv = await startMockServer();
  t.after(() => srv.close());

  const client = new LuminaClient(srv.baseUrl);
  const auth = await client.setup('nitin', 'secret123');
  client.setToken(auth.token);

  await assert.rejects(
    () => client.updateAlbum('500', { name: 'X' }),
    (err) => err instanceof ApiError && err.status === 500 && err.message === 'Database unavailable',
  );

  await assert.rejects(
    () => client.updateAlbum('502', { name: 'X' }),
    (err) => err instanceof ApiError && err.status === 502 && err.message === 'Request failed (502)',
  );
});
