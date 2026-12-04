import assert from 'node:assert/strict';
import test from 'node:test';
import { formatBytes, formatDayHeading, formatDuration } from '../src/utils/format.ts';
import { normalizeServerUrl } from '../src/utils/url.ts';
import {
  getDefaultBackupFolderIds,
  isBackupFolderEnabled,
} from '../src/utils/backupFolders.ts';

test('normalizeServerUrl normalizes valid URLs and rejects invalid ones', () => {
  assert.equal(normalizeServerUrl(''), '');
  assert.equal(normalizeServerUrl('   '), '');
  assert.equal(normalizeServerUrl('http://'), '');
  assert.equal(normalizeServerUrl('https://'), '');
  assert.equal(normalizeServerUrl('ftp://example.com'), '');
  assert.equal(normalizeServerUrl('not a valid url'), '');
  assert.equal(normalizeServerUrl('192.168.1.50:8181/'), 'http://192.168.1.50:8181');
  assert.equal(normalizeServerUrl('https://photos.example.com///'), 'https://photos.example.com');
  assert.equal(normalizeServerUrl('https://example.com/lumina/'), 'https://example.com/lumina');
});

test('formatDuration formats seconds into mm:ss and h:mm:ss', () => {
  assert.equal(formatDuration(null), '0:00');
  assert.equal(formatDuration(0), '0:00');
  assert.equal(formatDuration(9), '0:09');
  assert.equal(formatDuration(65), '1:05');
  assert.equal(formatDuration(3661), '1:01:01');
});

test('formatBytes formats byte sizes cleanly', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(15 * 1024 * 1024), '15 MB');
});

test('formatDayHeading resolves Today and Yesterday relative to reference date', () => {
  const todayRef = {
    todayMs: new Date(2026, 11, 2).getTime(),
    currentYear: 2026,
  };
  assert.equal(formatDayHeading('2026-12-02', todayRef), 'Today');
  assert.equal(formatDayHeading('2026-12-01', todayRef), 'Yesterday');
  assert.ok(formatDayHeading('2025-05-10', todayRef).includes('2025'));
});

test('backup folders default to Camera Roll and keep it included', () => {
  const folders = [
    { id: 'camera', title: 'Camera' },
    { id: 'downloads', title: 'Downloads' },
  ];

  assert.deepEqual(getDefaultBackupFolderIds(folders), ['camera']);
  assert.equal(isBackupFolderEnabled(folders[0], [], ['camera']), true);
  assert.equal(isBackupFolderEnabled(folders[1], [], ['camera']), false);
  assert.equal(isBackupFolderEnabled(folders[1], ['downloads'], ['camera']), true);
});

test('backup folder defaults fall back to all folders when Camera Roll is not identifiable', () => {
  const folders = [
    { id: 'one', title: 'Photos' },
    { id: 'two', title: 'Screenshots' },
  ];

  assert.deepEqual(getDefaultBackupFolderIds(folders), ['one', 'two']);
});
