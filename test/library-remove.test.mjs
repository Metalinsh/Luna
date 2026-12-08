/**
 * 删除音乐库的清理范围（v1.2.11 修复）。
 *
 * 背景：以前 removeLibrary() 只删 tracks / libraries，archives 与 archive_members 留着。
 * 用户删库后重新添加同一目录时，扫描器会把旧 archives 行当成「size+mtime 未变化」跳过，
 * 曲目又已经被删，导致压缩包专辑永远不会重建。
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lam-lib-remove-'));
process.env.LAM_DATA_DIR = dataDir;

let store;
let virtualPath;

before(async () => {
  store = await import('../server/db.mjs');
  ({ virtualPath } = await import('../server/zip-reader.mjs'));
});

after(() => {
  try { store.closeDb(); } catch { /* 忽略 */ }
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('删除音乐库：曲目、压缩包登记、成员清单与缓存一起清掉', () => {
  const lib = store.addLibrary('E:\\M\\Album');
  assert.ok(lib?.id);

  const archivePath = 'E:\\M\\Album\\专辑A.zip';
  const archiveId = store.upsertArchive({
    path: archivePath, libraryId: lib.id, format: 'zip', status: 'ready',
    fileSize: 123, fileMtime: 456,
  }, [{ name: '01.mp3', kind: 'audio', size: 1, packedSize: 1, method: 8, crc32: 0 }]);

  const vpath = virtualPath(archivePath, '01.mp3');
  const resolved = store.resolveAlbumForTrack({
    album: '专辑A', artist: null, albumArtist: null, dir: archivePath,
  });
  store.upsertTrack({
    path: vpath, dir: archivePath, libraryId: lib.id, filename: '01.mp3', ext: '.mp3',
    size: 1, mtime: 1, album: '专辑A', albumKey: resolved.albumKey, albumId: resolved.albumId,
    archiveId, memberPath: '01.mp3', sourceKind: 'archive_member',
  });
  store.upsertCacheEntry({
    archiveId, memberPath: '01.mp3', filePath: path.join(dataDir, 'cache', '01.mp3'), bytes: 1,
  });

  // 防御性分支：library_id 丢了、但路径仍在该库前缀下的孤儿包
  const orphanPath = 'E:\\M\\Album\\孤儿.zip';
  const orphanId = store.upsertArchive({
    path: orphanPath, libraryId: null, format: 'zip', status: 'ready',
    fileSize: 1, fileMtime: 1,
  }, [{ name: 'x.mp3', kind: 'audio', size: 1 }]);

  assert.equal(store.getArchiveByPath(archivePath).id, archiveId);
  assert.equal(store.getArchiveByPath(orphanPath).id, orphanId);
  assert.ok(store.listArchiveMembers(archiveId).length > 0);
  assert.ok(store.getCacheEntry(archiveId, '01.mp3'));

  assert.equal(store.removeLibrary(lib.id), true);

  assert.equal(store.listLibraries().length, 0);
  assert.equal(store.getArchiveByPath(archivePath), null);
  assert.equal(store.getArchiveByPath(orphanPath), null);
  assert.equal(store.listArchiveMembers(archiveId).length, 0);
  assert.equal(store.getCacheEntry(archiveId, '01.mp3'), null);
  assert.equal(store.findTrackByPath(vpath), null);
  assert.equal(store.getAlbumById(resolved.albumId), null);

  // 重新添加同一目录后不应再看到旧包（扫描器会按首次解析重新入库）
  const again = store.addLibrary('E:\\M\\Album');
  assert.equal(store.getArchiveByPath(archivePath), null);
  assert.equal(store.getArchiveByPath(orphanPath), null);
  assert.ok(again?.id);
});
