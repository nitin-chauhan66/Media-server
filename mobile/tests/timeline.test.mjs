import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiError, LuminaClient, parseUploadResponse } from '../src/api/client.ts';
import {
  extractLocalDateKey,
  formatFullDateTime,
  formatMonthBubble,
} from '../src/utils/format.ts';
import { buildTimelineLayout } from '../src/utils/timeline.ts';

function makeMedia(id, takenAt, overrides = {}) {
  return {
    id,
    sha256: `sha-${id}`,
    filename: `${id}.jpg`,
    mime_type: 'image/jpeg',
    kind: 'photo',
    size_bytes: 1024,
    width: 1000,
    height: 800,
    duration_secs: null,
    taken_at: takenAt,
    created_at: takenAt,
    caption: '',
    is_favorite: false,
    has_thumb: true,
    ...overrides,
  };
}

test('buildTimelineLayout returns empty structures for empty media list', () => {
  const layout = buildTimelineLayout([]);
  assert.deepEqual(layout.rows, []);
  assert.deepEqual(layout.anchors, []);
  assert.equal(layout.indexById.size, 0);
});

test('buildTimelineLayout groups items by day, tracks month anchors, and indexes items', () => {
  const items = [
    makeMedia('m1', '2026-12-12T12:00:00'),
    makeMedia('m2', '2026-12-12T09:30:00'),
    makeMedia('m3', '2026-12-10T18:00:00'),
    makeMedia('m4', '2026-11-28T14:00:00'),
  ];

  const layout = buildTimelineLayout(items);

  // Expected rows: hdr(12-12), m1, m2, hdr(12-10), m3, hdr(11-28), m4 => 7 rows
  assert.equal(layout.rows.length, 7);
  assert.equal(layout.rows[0].type, 'header');
  assert.deepEqual(layout.rows[0].itemIds, ['m1', 'm2']);
  assert.equal(layout.rows[1].type, 'media');
  assert.equal(layout.rows[1].mediaIndex, 0);
  assert.equal(layout.rows[2].mediaIndex, 1);

  assert.equal(layout.rows[3].type, 'header');
  assert.deepEqual(layout.rows[3].itemIds, ['m3']);

  assert.equal(layout.rows[5].type, 'header');
  assert.deepEqual(layout.rows[5].itemIds, ['m4']);

  // Month anchors: Dec 2026 at row 0, Nov 2026 at row 5
  assert.equal(layout.anchors.length, 2);
  assert.equal(layout.anchors[0].rowIndex, 0);
  assert.equal(layout.anchors[0].dateKey, '2026-12-12');
  assert.equal(layout.anchors[1].rowIndex, 5);
  assert.equal(layout.anchors[1].dateKey, '2026-11-28');

  // Index lookup
  assert.equal(layout.indexById.get('m1'), 0);
  assert.equal(layout.indexById.get('m3'), 2);
  assert.equal(layout.indexById.get('m4'), 3);
});

test('buildTimelineLayout falls back to created_at when taken_at is empty', () => {
  const items = [makeMedia('fallback', '', { created_at: '2026-08-15T10:00:00' })];
  const layout = buildTimelineLayout(items);
  assert.equal(layout.rows[0].type, 'header');
  assert.equal(layout.rows[0].dateKey, '2026-08-15');
});

test('format helpers handle invalid inputs gracefully', () => {
  assert.equal(extractLocalDateKey('not-a-date'), 'not-a-date');
  assert.equal(extractLocalDateKey(''), '1970-01-01');
  assert.equal(formatMonthBubble('bad'), 'bad');
  assert.equal(formatFullDateTime('invalid-iso'), 'invalid-iso');
});

test('LuminaClient builds normalized URLs, auth headers, and rejects unconfigured requests', async () => {
  const client = new LuminaClient('192.168.1.50:8181/', 'secret-tok');
  assert.equal(client.getBaseUrl(), 'http://192.168.1.50:8181');
  assert.deepEqual(client.getAuthHeaders(), { Authorization: 'Bearer secret-tok' });
  assert.equal(
    client.getThumbUrl('id with/slash', 'sm'),
    'http://192.168.1.50:8181/api/media/id%20with%2Fslash/thumb?size=sm',
  );
  assert.equal(
    client.getFileUrl('abc-123'),
    'http://192.168.1.50:8181/api/media/abc-123/file',
  );

  client.setBaseUrl('');
  client.setToken(null);
  assert.deepEqual(client.getAuthHeaders(), {});
  await assert.rejects(
    () => client.health(),
    (err) => err instanceof ApiError && err.status === 0 && /not configured/i.test(err.message),
  );
});

test('parseUploadResponse handles uploaded items and error payloads', () => {
  const item = makeMedia('up-1', '2026-12-12T10:00:00Z');
  assert.deepEqual(parseUploadResponse(200, JSON.stringify({ uploaded: [item] })), item);

  assert.throws(
    () => parseUploadResponse(200, JSON.stringify({ uploaded: [], errors: ['Duplicate'] })),
    (err) => err instanceof ApiError && err.status === 200 && err.message === 'Duplicate',
  );

  assert.throws(
    () => parseUploadResponse(413, JSON.stringify({ error: 'File too large' })),
    (err) => err instanceof ApiError && err.status === 413 && err.message === 'File too large',
  );

  assert.throws(
    () => parseUploadResponse(502, 'Bad Gateway'),
    (err) => err instanceof ApiError && err.status === 502 && err.message === 'Upload failed (502)',
  );
});
