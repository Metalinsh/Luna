import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

import { parseFile, parseBuffer } from 'music-metadata';

import {
  AUDIO_EXTENSIONS, COVER_DIR, UNDO_DIR_NAME, albumKeyOf, normalizeText, looseText,
} from './config.mjs';
import * as store from './db.mjs';
import * as tagsApi from './tags.mjs';
import * as dlsite from './dlsite.mjs';
import { collectOrphanCovers, albumsWithMissingCoverFiles, detectImageMime, pruneEmptyAlbums } from './maintenance.mjs';
import { isWriting, cleanupTempFiles } from './write-jobs.mjs';
import { analyzeRelease, locateRelease, VIDEO_EXT, baseNameOf, extractTrackNo, displayTitleOf, pickCover } from './asmr.mjs';
import {
  isArchiveName, looksLikeZip, probeZip, summarizeArchive,
  virtualPath, splitVirtualPath, isVirtualPath, readEntryData, findEntry,
} from './zip-reader.mjs';

/** 扫描时一并收集视频（仅音声发行会用到它们） */
const SCAN_EXTENSIONS = new Set([...AUDIO_EXTENSIONS, ...VIDEO_EXT]);

/** 从压缩包成员读内嵌封面时用的 MIME（music-metadata 的 parseBuffer 需要） */
const ARCHIVE_AUDIO_MIME = {
  '.mp3': 'audio/mpeg', '.flac': 'audio/flac', '.m4a': 'audio/mp4', '.mp4': 'audio/mp4',
  '.aac': 'audio/aac', '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.opus': 'audio/ogg',
  '.wav': 'audio/wav', '.aiff': 'audio/aiff', '.aif': 'audio/aiff', '.aifc': 'audio/aiff',
  '.wma': 'audio/x-ms-wma', '.ape': 'audio/x-ape', '.wv': 'audio/x-wavpack',
};

/** 音声发行自动打上的标签名 */
const ASMR_TAG_NAME = 'ASMR';

/** 被认定为「ASMR 音乐库」的目录名（不区分大小写） */
const ASMR_FOLDER = 'asmr';

/**
 * 判断某个路径是否位于名为 ASMR 的目录之下。
 *
 * 规则（用户指定）：**音乐库文件夹名称为 ASMR 的，其中的专辑统一视为 ASMR；
 * 不在其中的专辑均非 ASMR。** 与是否带 RJ 号、是否压缩包都无关。
 *
 * 路径段一律按 `\`、`/` 以及压缩包虚拟路径分隔符切开
 * （现行分隔符 `PERSIST_SEP` = 0x01；0x00 是 v11 之前的旧值，一并容错），
 * 因此 E:\Music\ASMR\[RJ…]\x.mp3 与 D:\ASMR\专辑.zip␁曲.mp3 都能命中。
 */
export function isUnderAsmrFolder(p) {
  return String(p ?? '')
    .split(/[\\/\u0000\u0001]+/)
    .some((seg) => seg.toLowerCase() === ASMR_FOLDER);
}

/**
 * 音声库（ASMR 库）里某个文件的**发行根**（v1.2.6）。
 *
 * 规则：
 *   · 路径里有 RJ 号 → 沿用 `locateRelease()` 的发行根（与旧行为一致）；
 *   · 没有 RJ 号 → 取**库下的一级目录**作为一张发行（ASMR 作品通常一个作品一个文件夹，
 *     版本 / 特典是它的子目录，正好对应三层模型）；
 *   · 文件直接躺在库根目录 → 发行根就是库根，但必须 `explicit`（只取这一层的文件），
 *     否则 analyzeRelease 会递归把整库当成一张专辑。
 *
 * @returns {{root: string, explicit: boolean}}
 */
function voiceRootOf(file, libraryPath) {
  // 只看目录段：RJ 号写在**文件名**里不属于正式发行命名，不该决定发行根
  const located = locateRelease(path.dirname(file));
  if (located) return { root: located.releaseRoot, explicit: false };
  const rel = path.relative(libraryPath, path.dirname(file));
  const segs = rel.split(/[\\/]/).filter((s) => s && s !== '.' && s !== '..');
  if (segs.length) return { root: path.join(libraryPath, segs[0]), explicit: false };
  return { root: libraryPath, explicit: true };
}

/** 把磁盘文件转成 analyzeRelease 认识的文件记录（只在「显式文件清单」时用） */
function diskFileRecord(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const kind = AUDIO_EXTENSIONS.has(ext) ? 'audio'
    : VIDEO_EXT.has(ext) ? 'video'
      : 'other';
  let size = 0;
  try { size = fs.statSync(filePath).size; } catch { /* 文件消失时交给后续步骤报错 */ }
  return { path: filePath, name: path.basename(filePath), ext, kind, size };
}

/**
 * 自动维护「ASMR」标签。
 * * 非 ASMR 目录下的专辑会被**移除**该标签：否则用户把专辑移出 ASMR 目录后，
 * 旧标签会一直留着，而本功能的意义正是让标签跟随目录。
 */
function syncAsmrTag(albumId, samplePath) {
  if (!albumId) return;
  try {
    // 「ASMR」是音声发行专用的标记标签，落在 **voice 那一套**里（两套标签互不串）
    const asmrTag = tagsApi.ensureTag(ASMR_TAG_NAME, null, 'voice');
    if (!asmrTag?.id) return;
    const shouldTag = isUnderAsmrFolder(samplePath);
    tagsApi.applyAlbumTags([albumId], {
      add: shouldTag ? [asmrTag.id] : [],
      remove: shouldTag ? [] : [asmrTag.id],
    });
  } catch (err) {
    pushError(`自动维护 ASMR 标签失败：${err.message}`);
  }
}

/**
 * 按 RJ 号从 DLsite 索引补齐社团 / 声优，并打上同名标签（v1.2.5）。
 *
 * 输入是一条音声发行记录（`albums` 行，至少含 id / rj_code / circle / album_artist /
 * artist_suggested）。磁盘目录与压缩包都适用：RJ 号在入库时就已由 `locateRelease`
 * 解析进 `albums.rj_code`（虚拟路径同样支持）。
 *
 * 三条克制：
 *   1. 索引里查不到就**什么都不做** —— 不猜、不做名称模糊匹配，留给用户手工填写；
 *   2. 字段只填空位（见 db.fillAlbumCircleIfEmpty / fillAlbumArtistIfEmpty）；
 *   3. 索引里长度超过标签上限的名称跳过建标签，但字段照填。
 *
 * 标签**只补一次**：把「RJ + 该打哪些标签」算成一个签名存进 meta，签名没变就不再补。
 * 否则你在界面上删掉的社团 / CV 标签，下一轮扫描又会自己长回来。索引里社团或声优
 * 名单一旦变化，签名随之变化，会按新数据重新补一次。
 *
 * 失败不抛错：索引文件放错位置、被替换中、数据损坏，都只是「这一张没补上」，
 * 绝不能让整轮扫描挂掉。
 */
function applyDlsiteMetadata(album) {
  if (!album?.id) return null;
  const code = dlsite.normalizeRj(album.rj_code);
  if (!code) return null;

  const work = dlsite.lookupWork(code);
  if (!work) {
    scanState.dlsiteMissed += 1;
    if (!dlsite.indexInfo().available) scanState.dlsiteIndexMissing = true;
    return null;
  }
  scanState.dlsiteMatched += 1;

  const plan = dlsite.planDlsiteFill(work, album, { maxTagName: tagsApi.MAX_TAG_NAME });
  if (plan.circle.fill && store.fillAlbumCircleIfEmpty(album.id, plan.circle.value)) {
    scanState.dlsiteFilled += 1;
  }
  if (plan.artist.fill && store.fillAlbumArtistIfEmpty(album.id, plan.artist.value)) {
    scanState.dlsiteFilled += 1;
  }

  if (plan.skipped.length) scanState.dlsiteSkipped += plan.skipped.length;

  const appliedKey = `dlsite_tags:${album.id}`;
  const rawApplied = store.getMeta(appliedKey);
  const previous = parseDlsiteSignature(rawApplied);

  // 索引更新：把「当初按旧索引填进去、现在索引里已改掉」的值一并修正
  if (previous) correctDlsiteFields(album, work, previous);

  if (!plan.tags.length) return work;

  // 「这批标签已经补过、且索引数据没变」→ 不再碰关联，尊重用户在界面上的删改
  const signature = dlsiteTagSignature(code, plan.tags);
  if (previous && rawApplied === signature) return work;

  const tagIds = [];
  for (const item of plan.tags) {
    try {
      const tag = tagsApi.ensureTag(item.name, item.category, 'voice');
      if (tag?.id) tagIds.push(tag.id);
    } catch {
      scanState.dlsiteSkipped += 1;
    }
  }
  const keep = [...new Set(tagIds)];
  // 索引里已不存在的旧自动标签要撤掉，否则改名后会新旧两个社团标签并存
  if (previous) scanState.dlsiteRemoved += store.removeDlsiteTagLinksExcept(album.id, keep);
  if (keep.length) {
    const res = tagsApi.applyAlbumTags([album.id], { add: keep, source: 'dlsite' });
    if (res.added > 0) scanState.dlsiteTagged += 1;
  }
  // 名字超长被跳过的那些不进签名，免得每轮都重试
  store.setMeta(appliedKey, signature);
  return work;
}

/**
 * 索引更新后的字段修正（v1.2.5）。
 *
 * 只修正**当初由索引填进去的**值：
 *   · 社团：当前值等于上次补的社团名（说明是我们填的），才跟着新索引改；
 *     用户手工改过、或本来就是别的值（例如测试残留）一律不动 —— 那是用户资产。
 *   · 声优：只有 `album_artist_source='dlsite'` 才改，`manual` / `tag` 不动。
 */
function correctDlsiteFields(album, work, previous) {
  const newCircle = String(work.circle ?? '').trim() || null;
  const oldCircle = previous.tags.find((t) => t.category === 'circle')?.name ?? null;
  if (newCircle && oldCircle && newCircle !== oldCircle
      && String(album.circle ?? '').trim() === oldCircle) {
    store.setAlbumCircle(album.id, newCircle);
    scanState.dlsiteCorrected += 1;
  }

  const newActor = (work.voiceActors ?? [])[0] ?? null;
  if (newActor && album.album_artist_source === 'dlsite'
      && String(album.album_artist ?? '').trim() !== newActor
      && store.updateDlsiteArtist(album.id, newActor)) {
    scanState.dlsiteCorrected += 1;
  }
}

/** 标签补齐的幂等签名：RJ + 要补的标签清单（JSON，标签名里有分隔符也不会串） */
function dlsiteTagSignature(code, tags) {
  const list = tags
    .map((t) => [t.category, t.name])
    .sort((a, b) => `${a[0]}\u0001${a[1]}`.localeCompare(`${b[0]}\u0001${b[1]}`));
  return JSON.stringify({ rj: code, tags: list });
}

/**
 * 解析历史签名。新格式是 JSON；v1.2.5 开发期的旧格式是 `v1|RJ|circle:名|artist:名`，
 * 一并兼容（否则升级后的第一轮扫描识别不出「上次补了什么」，旧标签就撤不掉）。
 */
function parseDlsiteSignature(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  if (text.startsWith('{')) {
    try {
      const obj = JSON.parse(text);
      const tags = Array.isArray(obj.tags)
        ? obj.tags
          .filter((t) => Array.isArray(t) && t.length === 2)
          .map(([category, name]) => ({ category: String(category), name: String(name) }))
        : [];
      return { rj: obj.rj ?? null, tags };
    } catch {
      return null;
    }
  }
  const parts = text.split('|');
  if (parts[0] !== 'v1') return null;
  const tags = [];
  for (const seg of parts.slice(2)) {
    const i = seg.indexOf(':');
    if (i > 0) tags.push({ category: seg.slice(0, i), name: seg.slice(i + 1) });
  }
  return { rj: parts[1] ?? null, tags };
}

/**
 * 扫描末尾的**统一补齐**：遍历库里所有带 RJ 号的音声发行，逐张查索引。
 *
 * 为什么要单独一趟、而不是只写在 ingestRelease 里：
 *   压缩包自 v1.2.4 起按 `size + mtime` 增量跳过，**没变化的包根本不会走 ingestRelease**，
 *   挂在入库流程里的补齐逻辑就对存量库完全不生效（实测：库里 11 张音声专辑有 9 张是压缩包）。
 * 这一趟对已补过的专辑是幂等的（字段只填空白、标签按签名跳过），可以每次扫描都跑。
 */
export function applyDlsiteToVoiceAlbums() {
  let rows = [];
  try {
    rows = store.listVoiceAlbumsWithRj();
  } catch (err) {
    pushError(`读取音声发行失败：${err.message}`);
    return 0;
  }
  let matched = 0;
  for (const row of rows) {
    if (scanState.cancelRequested) break;
    try {
      if (applyDlsiteMetadata(row)) matched += 1;
    } catch (err) {
      pushError(`DLsite 元数据补齐失败：#${row.id}（${err.message}）`);
    }
  }
  return matched;
}

const SKIP_DIRS = new Set([
  'system volume information', '$recycle.bin', 'node_modules', '.git', '.svn',
  '__macosx', 'recycler', 'windows', '$windows.~ws', '$windows.~bt',
  UNDO_DIR_NAME.toLowerCase(),
]);

const COVER_FILE_CANDIDATES = [
  'cover.jpg', 'folder.jpg', 'front.jpg', 'album.jpg', 'albumart.jpg',
  'cover.jpeg', 'folder.jpeg', 'cover.png', 'folder.png', 'front.png',
  'cover.webp', 'folder.webp',
];

const MIME_EXT = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/bmp': '.bmp',
};

/* ------------------------------------------------------------ scan job state */

export const scanState = {
  running: false,
  cancelRequested: false,
  startedAt: null,
  finishedAt: null,
  phase: 'idle',
  currentLibrary: null,
  libraryIndex: 0,
  libraryTotal: 0,
  filesFound: 0,
  processed: 0,
  added: 0,
  updated: 0,
  skipped: 0,
  failed: 0,
  coverExtracted: 0,
  coversReclaimed: 0,
  coverBytesReclaimed: 0,
  brokenCovers: 0,
  removed: 0,
  albumsCreated: 0,
  albumsMerged: 0,
  // 压缩包（P1 只读挂载）：见 docs/压缩包支持设计.md §5.3
  archivesFound: 0,
  archivesParsed: 0,
  archivesFailed: 0,
  archivesUnsupported: 0,
  archivesEncrypted: 0,
  archivesRemoved: 0,
  /**
   * 被「已移除的专辑」排除清单拦下的发行/专辑数（用户主动移出音乐库的，
   * 后续扫描必须自动跳过，否则移除等于没生效）。
   */
  excludedSkipped: 0,
  archiveEntries: 0,
  archiveTracks: 0,
  archiveBytes: 0,
  archiveMs: 0,
  /**
   * DLsite 索引（v1.2.5）：扫到的音声发行里有 RJ 号、且索引里有这条的「命中」数；
   * 以及命中之后真正补上的字段数 / 打了标签的专辑数 / 因名称超长跳过的标签数。
   */
  dlsiteMatched: 0,
  dlsiteMissed: 0,
  dlsiteFilled: 0,
  dlsiteTagged: 0,
  dlsiteSkipped: 0,
  /** 索引更新后跟着修正的字段数 / 撤掉的过期自动标签数 */
  dlsiteCorrected: 0,
  dlsiteRemoved: 0,
  /** 有音声发行要查、但根本没找到索引文件（提示用户索引没放对位置） */
  dlsiteIndexMissing: false,
  errors: [],
};

function resetState() {
  Object.assign(scanState, {
    running: true,
    cancelRequested: false,
    startedAt: Date.now(),
    finishedAt: null,
    phase: '准备中',
    currentLibrary: null,
    libraryIndex: 0,
    libraryTotal: 0,
    filesFound: 0,
    processed: 0,
    added: 0,
    updated: 0,
    skipped: 0,
    failed: 0,
    coverExtracted: 0,
    coversReclaimed: 0,
    coverBytesReclaimed: 0,
    brokenCovers: 0,
    removed: 0,
    albumsCreated: 0,
    albumsMerged: 0,
    archivesFound: 0,
    archivesParsed: 0,
    /** 未变化、整包跳过未被重新解析的压缩包数量（增量扫描的关键指标） */
    archivesSkipped: 0,
    archivesFailed: 0,
    archivesUnsupported: 0,
    archivesEncrypted: 0,
    archivesRemoved: 0,
    excludedSkipped: 0,
    archiveEntries: 0,
    archiveTracks: 0,
    archiveBytes: 0,
    archiveMs: 0,
    dlsiteMatched: 0,
    dlsiteMissed: 0,
    dlsiteFilled: 0,
    dlsiteTagged: 0,
    dlsiteSkipped: 0,
    dlsiteCorrected: 0,
    dlsiteRemoved: 0,
    dlsiteIndexMissing: false,
    errors: [],
  });
}

function pushError(message) {
  scanState.failed += 1;
  if (scanState.errors.length < 30) scanState.errors.push(message);
}

/** 把最后一次扫描结果落库（修复 D3：服务重启后仍可查看） */
function persistLastScan() {
  try {
    store.setMeta('last_scan', JSON.stringify({
      finishedAt: scanState.finishedAt,
      startedAt: scanState.startedAt,
      phase: scanState.phase,
      filesFound: scanState.filesFound,
      processed: scanState.processed,
      added: scanState.added,
      updated: scanState.updated,
      skipped: scanState.skipped,
      removed: scanState.removed,
      failed: scanState.failed,
      coverExtracted: scanState.coverExtracted,
      coversReclaimed: scanState.coversReclaimed,
      coverBytesReclaimed: scanState.coverBytesReclaimed,
      // 压缩包统计（P1）：让「为什么多了这些专辑」在扫描报告里可解释
      archivesFound: scanState.archivesFound,
      archivesParsed: scanState.archivesParsed,
      archivesSkipped: scanState.archivesSkipped,
      archivesFailed: scanState.archivesFailed,
      archivesUnsupported: scanState.archivesUnsupported,
      archivesEncrypted: scanState.archivesEncrypted,
      archivesRemoved: scanState.archivesRemoved,
      excludedSkipped: scanState.excludedSkipped,
      archiveEntries: scanState.archiveEntries,
      archiveTracks: scanState.archiveTracks,
      archiveBytes: scanState.archiveBytes,
      archiveMs: scanState.archiveMs,
      dlsiteMatched: scanState.dlsiteMatched,
      dlsiteMissed: scanState.dlsiteMissed,
      dlsiteFilled: scanState.dlsiteFilled,
      dlsiteTagged: scanState.dlsiteTagged,
      dlsiteSkipped: scanState.dlsiteSkipped,
      dlsiteCorrected: scanState.dlsiteCorrected,
      dlsiteRemoved: scanState.dlsiteRemoved,
      dlsiteIndexMissing: scanState.dlsiteIndexMissing,
      errors: scanState.errors.slice(0, 30),
    }));
  } catch {
    /* 落库失败不影响扫描结果 */
  }
}

export function lastScanReport() {
  try {
    const raw = store.getMeta('last_scan');
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------- walking */

async function walkAudioFiles(root) {
  const found = [];
  const archives = [];
  const stack = [root];
  while (stack.length) {
    if (scanState.cancelRequested) break;
    const dir = stack.pop();
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch (err) {
      pushError(`无法读取目录：${dir}（${err.code ?? err.message}）`);
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        const lower = entry.name.toLowerCase();
        if (SKIP_DIRS.has(lower) || entry.name.startsWith('.')) continue;
        stack.push(full);
      } else if (entry.isFile()) {
        if (entry.name.startsWith('.')) continue;
        if (entry.name.startsWith('.lam-tmp-')) continue; // 写任务残留（V2.2 使用）
        const ext = path.extname(entry.name).toLowerCase();
        // 压缩包单独收集：它本身不是音频，但它内部可能整包都是音频（P1 只读挂载）
        if (isArchiveName(entry.name)) { archives.push(full); continue; }
        if (!SCAN_EXTENSIONS.has(ext)) continue;
        found.push(full);
      }
    }
  }
  return { files: found, archives };
}

/* ------------------------------------------------------ 音声发行（三层模型） */

/**
 * 决定音声发行采用哪个艺术家。
 *
 * 规则（按用户要求）：
 *   1. **以曲目 artist 标签为准**（音声作品里它最贴近实际演出者）
 *   2. albumartist 标签与之明显不同时，不改用，只作为「建议」返回，界面上提示用户选择
 *   3. 若已有历史决定（adopted / kept），不再重复提示
 */
function decideArtist(analysis, previousDecision = null) {
  const trackArtist = String(analysis.artistFromTag ?? '').trim() || null;
  const albumArtistTag = String(analysis.albumArtistFromTag ?? '').trim() || null;

  // 二者一致（或互相包含）→ 没有分歧，直接用曲目艺术家
  if (!albumArtistTag || !trackArtist) {
    return { adopt: trackArtist ?? albumArtistTag, suggest: null };
  }
  const a = looseText(trackArtist);
  const b = looseText(albumArtistTag);
  const same = a === b || a.includes(b) || b.includes(a);
  if (same) return { adopt: trackArtist, suggest: null };

  // 有分歧：以 artist 为准；albumartist 作为建议
  return {
    adopt: trackArtist,
    suggest: previousDecision ? null : albumArtistTag,
  };
}

/** 压缩包虚拟路径下的曲目取信息：不做任何解压（P1 只读挂载） */
async function resolveVirtualTrack(file, known) {
  const split = splitVirtualPath(file.path);
  const archiveId = split ? known?.archives.get(split.archivePath)?.id ?? null : null;
  return {
    sourceKind: 'archive_member',
    archiveId,
    memberPath: split?.memberPath ?? null,
    materializedState: 'archived',
    size: file.size ?? null,
    mtime: file.mtime ?? null,
    tagged: {},
  };
}

/** 普通磁盘文件下的曲目取信息：解析标签（现状逻辑，一字未改） */
async function resolveDiskTrack(file) {
  const fstat = await fsp.stat(file.path);
  return {
    sourceKind: 'file',
    archiveId: null,
    memberPath: null,
    materializedState: 'ready',
    size: fstat.size,
    mtime: Math.round(fstat.mtimeMs),
    tagged: file.kind === 'video' ? {} : await readTags(file.path),
  };
}

/**
 * 解出包内某个成员（P1 只用于封面这类小文件）。
 * 找不到条目时抛错，由调用方决定是否降级。
 */
async function readVirtualMember(vpath, known) {
  const split = splitVirtualPath(vpath);
  if (!split) throw new Error(`不是虚拟路径：${vpath}`);
  const cached = known?.archives?.get(split.archivePath);
  const info = cached?.info ?? await probeZip(split.archivePath);
  const entry = findEntry(info.entries, split.memberPath);
  if (!entry) throw new Error(`包内不存在该成员：${split.memberPath}`);
  return readEntryData(split.archivePath, entry);
}

/**
 * 普通音乐压缩包：由虚拟路径**推导**元数据，不解压任何数据。
 *
 * 为什么必须推导而不是读包内标签：P1 的硬约束是「扫描阶段零解压」。
 * 一个几百 MB 的包里若装着一张专辑，逐条解压读标签会让扫描慢几个数量级。
 * 因此这里只根据文件/目录名给出发行信息 —— 这也是发行路径同一口径的做法。
 *
 * 目录名作专辑名（多数压缩包会把专辑放在同名子目录里，与磁盘专辑一致），
 * 根目录平铺时退化为压缩包文件名。
 */
function albumRootOfVirtual(vpath) {
  const split = splitVirtualPath(vpath);
  if (!split) return vpath;
  const segs = split.memberPath.split('/').filter(Boolean);
  segs.pop();
  return virtualPath(split.archivePath, segs.join('/'));
}

/** 压缩包显示名：去掉扩展名，保留 `[160914] …` 这类原始前缀 */
function archiveBaseName(archivePath) {
  return path.basename(String(archivePath ?? '')).replace(/\.(zip|7z|rar|tar|gz|iso)$/i, '');
}

/** 成员路径的「所在文件夹」= 文件名前一层 */
function memberFolderOf(memberPath) {
  const segs = String(memberPath ?? '').split('/').filter(Boolean);
  segs.pop();
  return segs[segs.length - 1] ?? '';
}

/** 成员文件名（去扩展名） */
function memberBaseName(memberPath) {
  return path.posix.basename(String(memberPath ?? '').replace(/\\/g, '/'))
    .replace(/\.[a-z0-9]{1,6}$/i, '');
}

/** 按第一个 ` - ` 拆成左右两侧（兼容 `Artist - Title` 与 `Title - Artist`） */
function splitDashName(name) {
  const m = String(name ?? '').match(/^(.+?)\s+-\s+(.+)$/);
  return m ? { left: m[1].trim(), right: m[2].trim() } : null;
}

/**
 * 判断压缩包内的命名是「标题 - 艺术家」还是默认的「艺术家 - 标题」。
 * 常见专辑里一侧固定（艺术家/作品名）、另一侧每首不同（曲名）；只在一侧
 * 明显固定时反转。判断不出时保持旧的「艺术家 - 标题」口径。
 */
function detectTitleFirst(members) {
  const pairs = [];
  for (const m of members ?? []) {
    const memberPath = m.member_path ?? splitVirtualPath(m.path)?.memberPath ?? m.name ?? '';
    const p = splitDashName(memberBaseName(memberPath));
    if (p) pairs.push(p);
  }
  if (pairs.length < 3) return false;
  const left = new Set(pairs.map((p) => p.left));
  const right = new Set(pairs.map((p) => p.right));
  if (right.size === 1 && left.size > 1) return true;   // 右侧固定 → 标题在左
  if (left.size === 1 && right.size > 1) return false;  // 左侧固定 → 艺术家在左
  if (right.size * 3 <= left.size) return true;
  if (left.size * 3 <= right.size) return false;
  return false;
}

/** 一组成员里出现过的文件夹名（虚拟文件或 archive_members 行都支持） */
function archiveFolderSet(members) {
  const set = new Set();
  for (const m of members ?? []) {
    const memberPath = m.member_path ?? splitVirtualPath(m.path)?.memberPath ?? '';
    const folder = memberFolderOf(memberPath);
    if (folder) set.add(folder);
  }
  return set;
}

/** 压缩包内某层文件夹对应的专辑名（多版本时带压缩包前缀） */
function archiveAlbumTitleFor(base, folder, prefixFolder) {
  if (!folder) return base;
  if (!prefixFolder || folder.startsWith(`${base} - `)) return folder;
  return `${base} - ${folder}`;
}

/** 无「唱片集」标签时按目录归组，虚拟路径同样适用（见 config.mjs albumKeyOf） */
function readArchiveTags(vpath, file, { prefixFolder = false, titleFirst = false } = {}) {
  const split = splitVirtualPath(vpath);
  // file.name 是压缩包内的完整成员路径（如 `专辑/01 曲目.mp3`），先取到真正的文件名
  const fileName = path.posix.basename(String(file.name ?? ''));
  const base = baseNameOf(fileName);
  const folder = (() => {
    const segs = (split?.memberPath ?? '').split('/').filter(Boolean);
    segs.pop();
    return segs[segs.length - 1] ?? '';
  })();
  /*
   * 普通音乐压缩包内有多层「版本文件夹」（如 通常盘 / 初回限定盘）时，
   * 只用文件夹名会让墙上出现两张「通常盘」「初回限定盘」，看不出属于哪张专辑。
   * 这种情况用「压缩包名 - 内层文件夹名」；单层包装仍保持原文件夹名。
   */
  const archiveAlbum = archiveBaseName(split?.archivePath ?? '');
  const album = archiveAlbumTitleFor(archiveAlbum, folder, prefixFolder);
  // `艺术家 - 标题` 是这类包最常见的命名；也兼容 `标题 - 艺术家`（见 detectTitleFirst）
  const dash = splitDashName(base);
  return {
    dir: albumRootOfVirtual(vpath),
    filename: fileName,
    ext: file.ext,
    title: dash ? (titleFirst ? dash.left : dash.right) : displayTitleOf(fileName),
    titleSource: 'filename',
    /** 曲目演唱者（来自文件名），仅用于显示 */
    artist: dash ? (titleFirst ? dash.right : dash.left) : null,
    /** 刻意留空：albumKeyOf 会因此按 dir 归组，避免多艺人原声被拆成多张专辑 */
    albumArtist: null,
    album: album || null,
    trackNo: extractTrackNo(fileName).no,
    discNo: null,
    year: null,
    genre: null,
    composer: null,
    duration: null,
    bitrate: null,
    sampleRate: null,
    channels: null,
    codec: null,
    container: null,
  };
}

/**
 * 已扫描过的普通音乐压缩包，是否需要按新规则重命名。
 * 只看 archive_members 与现有专辑标题，不解压；仅在多文件夹版本时返回 true。
 */
function archiveMusicFolderPrefixNeeded(archiveId) {
  if (!archiveId) return false;
  const folders = archiveFolderSet(store.listArchiveMembers(archiveId, 'audio'));
  if (folders.size <= 1) return false;
  /*
   * 只迁移「旧规则自动命名」的专辑：标题仍等于内层文件夹名。
   * 用户手工改过的标题不碰，避免重扫覆盖用户资产。
   */
  const titles = store.albumTitlesInArchive(archiveId);
  return titles.length === 0 || titles.some((row) => folders.has(String(row.title ?? '')));
}

/** 已入库的压缩包：文件名是「标题 - 艺术家」但曲名/艺术家存反了，需要重命名 */
function archiveMusicDashDirectionNeeded(archiveId) {
  if (!archiveId) return false;
  const members = store.listArchiveMembers(archiveId, 'audio');
  if (!detectTitleFirst(members)) return false;
  const tracks = store.trackMetadataInArchive(archiveId);
  if (!tracks.length) return true;
  const expected = new Map();
  for (const m of members) {
    const parts = splitDashName(memberBaseName(m.member_path));
    if (parts) expected.set(m.member_path, parts);
  }
  return tracks.some((t) => {
    const e = expected.get(t.member_path);
    return e && (String(t.title ?? '') !== e.left || String(t.artist ?? '') !== e.right);
  });
}

/**
 * 解析（或重新解析）一个压缩包发行，并把三层模型写入数据库。
 *
 * P1 关键约束：**全程零解压写入**
 *   - 清单来自中央目录（probeZip），不解压任何音频数据；
 *   - 不读包内标签（readTags=false），标题由文件名推导；
 *   - 唯一解压对象是包内封面图（通常 0.5–5 MB）。
 *
 * @returns {Promise<object>} { archiveId, albumId, entries, tracks, skippedReason? }
 */
async function ingestArchive({ archivePath, libraryId, seen, known, forceVoice = false }) {
  if (known.archives.has(archivePath)) return { skipped: 'already' };

  /*
   * 增量快路径：文件 size + mtime 都没变 → **整包跳过**。
   *
   * 以前每次扫描都无条件 probeZip + 重建 archive_members + 整包重新入库，
   * 成本只与「全库压缩包数量 × 成员数」有关，与本次新增了几个无关 ——
   * 用户只新丢进一个包，其它包也会被完整重扫一遍（实测 9 个包占一次扫描 90% 的时间）。
   *
   * ⚠ 跳过时必须把该包**已登记的曲目路径计入 seen**，
   *   否则后面「清理失效条目」会把它们当成消失的曲目删掉。
   * 只对之前解析成功过的包走快路径：失败/损坏的包每次都重试，便于自愈。
   */
  let needsRetitle = false;
  try {
    const st = await fsp.stat(archivePath);
    const prev = store.getArchiveByPath(archivePath);
    const settled = prev && ['ready', 'partial', 'no_audio'].includes(String(prev.status));
    /*
     * 判定规则变了（v1.2.6：ASMR 库里的包一律走音声模型）时不能走快路径，
     * 否则以前按普通专辑入过库的包永远改不过来 —— 那种包需要强制重建一次。
     */
    const needsReclassify = forceVoice
      && prev
      && store.archiveAlbumKinds(prev.id).some((k) => k !== 'voice');
    /*
     * v1.2.10 后补：普通音乐压缩包内多文件夹版本的专辑名规则改为
     * 「压缩包名 - 文件夹名」。已入过库的包要检测一次旧标题，命中就不走快路径，
     * 后面重新入库时按新名字改写；否则用户必须手动 touch 压缩包才能看到变化。
     */
    if (settled && !forceVoice && !needsReclassify
        && !store.archiveAlbumKinds(prev.id).some((k) => k === 'voice')) {
      needsRetitle = archiveMusicFolderPrefixNeeded(prev.id)
        || archiveMusicDashDirectionNeeded(prev.id);
    }
    if (settled && !needsReclassify && !needsRetitle
        && prev.file_size === st.size && prev.file_mtime === Math.round(st.mtimeMs)) {
      known.archives.set(archivePath, { id: prev.id, info: null, unchanged: true });
      for (const p of store.trackPathsInArchive(prev.id)) seen.add(p);
      scanState.archivesSkipped += 1;
      return { archiveId: prev.id, tracks: 0, skipped: 'unchanged' };
    }
  } catch {
    /* stat 失败就当未命中快路径，交给 probeZip 给出准确错误 */
  }

  let info;
  let summary;
  const t0 = Date.now();
  try {
    info = await probeZip(archivePath);
    summary = summarizeArchive(info);
  } catch (err) {
    // 结构损坏 / 不是真正的压缩包：如实登记，绝不静默跳过
    const status = err.code === 'NOT_ZIP' ? 'not_archive' : 'error';
    store.upsertArchive({
      path: archivePath, libraryId, format: 'zip', status, error: err.message,
    }, []);
    known.archives.set(archivePath, { id: store.getArchiveByPath(archivePath)?.id ?? null, info: null });
    scanState.archivesFailed += 1;
    pushError(`压缩包无法解析：${archivePath}（${err.message}）`);
    return { error: err.message };
  }

  const archiveId = store.upsertArchive({
    path: archivePath,
    libraryId,
    format: summary.format,
    entryCount: summary.entryCount,
    audioCount: summary.audioCount,
    imageCount: summary.imageCount,
    videoCount: summary.videoCount,
    packedBytes: summary.packedBytes,
    unpackedBytes: summary.unpackedBytes,
    encrypted: summary.encrypted,
    unsupported: summary.unsupported,
    nameEncoding: summary.nameEncoding,
    status: summary.unsupported ? 'partial' : 'ready',
    fileSize: summary.size,
    fileMtime: summary.mtime,
  }, info.entries);
  known.archives.set(archivePath, { id: archiveId, info });

  scanState.archivesParsed += 1;
  scanState.archiveEntries += summary.entryCount;
  scanState.archiveBytes += summary.unpackedBytes;
  scanState.archiveMs += Date.now() - t0;
  if (summary.unsupported) scanState.archivesUnsupported += 1;
  if (summary.encrypted) scanState.archivesEncrypted += 1;

  // 合成虚拟文件清单：压缩包文件本身充当一层虚拟目录（设计文档 §4.2）
  const virtualFiles = info.entries
    .filter((e) => e.kind !== 'dir')
    .map((e) => ({
      path: virtualPath(archivePath, e.name),
      name: path.posix.basename(e.name),
      ext: path.posix.extname(e.name).toLowerCase(),
      kind: e.kind,
      size: e.size,
      mtime: e.mtime,
    }));

  const audioFiles = virtualFiles.filter((f) => f.kind === 'audio');
  if (!audioFiles.length) {
    // 包里没有音频：登记但不出卡片（记录原因，便于排查）
    store.upsertArchive({ path: archivePath, libraryId, status: 'no_audio' }, info.entries);
    return { archiveId, tracks: 0, skippedReason: 'no_audio' };
  }

  /**
   * 关键分流：压缩包必须和磁盘文件走**同一条**判定规则。
   *
   * 历史：曾经无条件调用 ingestRelease()，于是任何放普通音乐（游戏原声、OST）的压缩包
   * 都会被误标为音声；之后改成「包内有 RJ 号的成员才进音声三层模型」。
   *
   * v1.2.6：再次修正为与磁盘同口径 —— **ASMR 库里的包整包按音声模型入库**
   * （没有 RJ 号也一样，例如 `[Comiket 91][かの仔] かのコレクション.zip`）；
   * 非 ASMR 库里的包仍按「有 RJ 才走音声」判定。
   */
  const useVoice = forceVoice || audioFiles.some((f) => locateRelease(f.path));
  const plainMembers = audioFiles.filter((f) => !locateRelease(f.path));

  const result = { tracks: 0 };
  if (useVoice) {
    const r = await ingestRelease({
      root: archivePath, libraryId, seen, files: virtualFiles, readTags: false, known,
    });
    result.tracks = (result.tracks ?? 0) + (r.tracks ?? 0);
  } else if (plainMembers.length) {
    result.tracks = (result.tracks ?? 0) + await ingestMusicArchiveMembers({
      archivePath, archiveId, members: plainMembers, libraryId, seen, retitle: needsRetitle,
    });
  }
  // 混编包：ASMR 库以外的包若既有 RJ 成员又有普通成员，普通成员仍按音乐专辑收录
  if (useVoice && !forceVoice && plainMembers.length) {
    result.tracks = (result.tracks ?? 0) + await ingestMusicArchiveMembers({
      archivePath, archiveId, members: plainMembers, libraryId, seen, retitle: needsRetitle,
    });
  }
  scanState.archiveTracks = (scanState.archiveTracks ?? 0) + (result.tracks ?? 0);
  return { archiveId, ...result };
}

/**
 * 把「不含 RJ 号」的包内成员按普通音乐专辑入库（零解压）。
 * 与磁盘音乐分支共用 resolveAlbumForTrack + upsertTrack 的落库口径。
 */
async function ingestMusicArchiveMembers({ archivePath, archiveId, members, libraryId, seen, retitle = false }) {
  // 同一包内出现多个文件夹 → 视为「多版本」，专辑名需要带压缩包前缀
  const prefixFolder = archiveFolderSet(members).size > 1;
  // 文件名可能是「标题 - 艺术家」，按整包统计结果决定是否反转
  const titleFirst = detectTitleFirst(members);
  let n = 0;
  for (const file of members) {
    const vpath = file.path;
    try {
      const existing = store.findTrackByPath(vpath);
      if (existing && existing.size === file.size && existing.mtime === file.mtime && !retitle) {
        seen.add(vpath);
        scanState.skipped += 1;
        continue;
      }
      const tags = readArchiveTags(vpath, file, { prefixFolder, titleFirst });
      // 已移除的专辑：包内成员同样跳过
      if (isExcludedAlbum({ album: tags.album, dir: tags.dir })) {
        scanState.excludedSkipped += 1;
        continue;
      }
      /**
       * albumArtist / artist 一律传 null：albumKeyOf 会退回「按 dir 归组」，
       * 于是同一目录下的包内曲目必然落进同一张专辑。
       * 曲目演唱者只用于显示（tags.artist），不参与分组。
       */
      const resolved = store.resolveAlbumForTrack({
        id: existing?.id,
        album: tags.album,
        albumArtist: null,
        artist: null,
        dir: tags.dir,
        year: tags.year,
        genre: tags.genre,
      });
      if (resolved.action === 'created') scanState.albumsCreated += 1;
      if (resolved.action === 'merged') scanState.albumsMerged += 1;

      // 按目录判定 ASMR 标签（压缩包成员同样看虚拟路径里的目录名）
      syncAsmrTag(resolved.albumId, vpath);

      store.upsertTrack({
        path: vpath,
        dir: tags.dir,
        libraryId,
        filename: tags.filename,
        ext: tags.ext,
        size: file.size,
        mtime: file.mtime,
        title: tags.title,
        artist: tags.artist,
        albumArtist: tags.albumArtist,
        album: tags.album,
        albumKey: resolved.albumKey,
        albumId: resolved.albumId,
        trackNo: tags.trackNo,
        discNo: tags.discNo,
        year: tags.year,
        genre: tags.genre,
        composer: tags.composer,
        duration: null,
        bitrate: null,
        sampleRate: null,
        channels: null,
        codec: null,
        container: null,
        titleSource: tags.titleSource,
        hasCover: false,
        parseError: null,
        addedAt: existing ? undefined : Date.now(),
        // 包内成员登记为「归档态」，播放时按需解码（P2）
        sourceKind: 'archive_member',
        archiveId: archiveId ?? null,
        memberPath: splitVirtualPath(vpath)?.memberPath ?? null,
        materializedState: 'archived',
      });
      seen.add(vpath);
      if (existing) scanState.updated += 1;
      else scanState.added += 1;
      n += 1;
    } catch (err) {
      pushError(`包内曲目入库失败：${vpath}（${err.code ?? err.message}）`);
    } finally {
      scanState.processed += 1;
    }
  }
  return n;
}

/**
 * 只重新解析一个音声发行（人工合并结论生效 / 手动刷新用），不触碰其它专辑。
 */
export async function rescanReleaseRoot({ releaseRoot, libraryId }) {
  if (isWriting()) throw new Error('正在写回文件，请稍后再试');
  if (!releaseRoot) throw new Error('缺少发行根路径');
  resetExclusionCache();
  const seen = new Set();
  const known = { archives: new Map() };
  // 发行根本身是压缩包时，走包内挂载；否则按目录重扫
  // ASMR 库里的发行（路径含 ASMR 目录段）一律按音声模型，压缩包不再要求 RJ 号
  const forceVoice = isUnderAsmrFolder(releaseRoot);
  const result = isArchiveName(releaseRoot) && looksLikeZip(releaseRoot)
    ? await ingestArchive({ archivePath: releaseRoot, libraryId, seen, known, forceVoice })
    : await ingestRelease({ root: releaseRoot, libraryId, seen });
  let removed = 0;
  for (const p of store.trackPathsUnder(releaseRoot)) {
    if (!seen.has(p)) { store.deleteTrackByPath(p); removed += 1; }
  }
  // 单张重新解析同样要补 DLsite 元数据（压缩包被增量跳过时也照补）
  try {
    const album = store.findVoiceAlbum(releaseRoot);
    if (album?.id) applyDlsiteMetadata(album);
  } catch (err) {
    pushError(`DLsite 元数据补齐失败：${releaseRoot}（${err.message}）`);
  }
  return { ...result, removed };
}

/**
 * 「已移除的专辑」排除缓存。
 *
 * 一次扫描里读一次排除表即可（扫描期间不会有移除动作），
 * 循环里只做 Set 命中判断，避免逐文件查库。
 * 移除/恢复之后与每次扫描开始前显式失效。
 */
let exclusionCache = null;
function exclusions() {
  if (!exclusionCache) exclusionCache = store.exclusionIndex();
  return exclusionCache;
}

export function resetExclusionCache() {
  exclusionCache = null;
}

/** 该发行是否已被用户移出音乐库（album_key 或发行根路径任一匹配） */
function isExcludedRelease(root) {
  const ex = exclusions();
  if (!ex.size) return false;
  return ex.byKey(store.voiceAlbumKey(root)) || ex.byPath(root);
}

/** 该普通专辑是否已被移出音乐库（album_key 或所在目录任一匹配） */
function isExcludedAlbum({ album, albumArtist = null, artist = null, dir = null }) {
  const ex = exclusions();
  if (!ex.size) return false;
  return ex.byKey(albumKeyOf({ album, albumArtist, artist, dir })) || ex.byPath(dir);
}

/**
 * 把一个音声发行解析并写入三层模型：
 *   专辑卡片（kind=voice）→ 版本（album_versions）→ 轨道（tracks）
 *
 * 收录范围遵循 R5「仅使用优先版本」：同一版本内只收 wav（或唯一存在的格式），
 * 视频文件作为所属轨道的「视频版」单独收录，以便一键播放。
 *
 * `files` 非空时表示成员清单由外部注入（压缩包），此时 root 是虚拟发行根，
 * 且 readTags 应传 false —— P1 不对压缩包做任何解压。
 */
async function ingestRelease({ root, libraryId, seen, files = null, readTags = true, known = null }) {
  // 已移除的发行：直接跳过（连解析都不做）。用户主动移出音乐库的，扫描不该把它捡回来。
  if (isExcludedRelease(root)) {
    scanState.excludedSkipped += 1;
    return { tracks: 0, skipped: true, skippedReason: 'excluded' };
  }

  const existingAlbum = store.findVoiceAlbum(root);
  const decisions = existingAlbum
    ? store.getMergeDecisions(existingAlbum.id)
    : { merge: [], separate: [] };

  const analysis = await analyzeRelease(root, { readTags, decisions, files });

  // 艺术家：以曲目 artist 标签为准；albumartist 与之冲突时只作「建议」，由用户选择
  const previousDecision = existingAlbum?.artist_decision ?? null;
  const { adopt: artistToAdopt, suggest: artistSuggestedOnly } = decideArtist(analysis, previousDecision);

  const albumId = store.upsertVoiceAlbum({
    releaseRoot: root,
    rjCode: analysis.rjCode,
    title: analysis.titleFromTag ?? analysis.titleFromFolder,
    titleSource: analysis.titleFromTag ? 'tag' : 'folder',
    artist: artistToAdopt,
    artistSuggested: artistSuggestedOnly,
    hasBonus: analysis.hasBonus,
    hasVideo: [...analysis.tracks, ...analysis.bonusTracks].some((t) => t.hasVideo),
  });

  // 版本
  const versionIds = new Map();
  const preferredByKey = new Map();
  for (const v of analysis.versions) {
    const id = store.upsertAlbumVersion(albumId, {
      name: v.name,
      nameKey: v.key,
      groupKind: v.group,
      preferredFormat: v.preferredFormat,
      dirPath: null,
      fileCount: v.fileCount,
      totalBytes: v.bytes,
    });
    versionIds.set(v.key, id);
    preferredByKey.set(v.key, v.preferredFormat);
  }
  store.pruneAlbumVersions(albumId, [...versionIds.values()]);

  // 轨道
  let trackCount = 0;
  for (const row of [...analysis.tracks, ...analysis.bonusTracks]) {
    for (const entry of row.versions) {
      const isVideo = entry.file.kind === 'video';
      const preferred = preferredByKey.get(entry.versionKey);
      const format = entry.file.ext.replace('.', '');
      // 视频版一律收录；音频只收该版本的优先格式
      if (!isVideo && format !== preferred) continue;

      const filePath = entry.file.path;
      seen.add(filePath);

      // 曲目信息来源：压缩包成员只登记清单，**不解压**（P1）；磁盘文件解析标签
      let src;
      try {
        src = isVirtualPath(filePath)
          ? await resolveVirtualTrack(entry.file, known)
          : await resolveDiskTrack(entry.file);
      } catch (err) {
        // 文件在解析与写入之间消失：如实记录，不静默丢弃
        pushError(`曲目跳过：${filePath}（${err.code ?? err.message}）`);
        continue;
      }
      const { tagged } = src;
      if (src.sourceKind === 'archive_member' && !src.archiveId) continue;

      // 音声标题以解析结果为准（标签回退出来的「文件名标题」带有序号前缀，不用）
      const title = (!isVideo && tagged.titleSource === 'tag' && tagged.title)
        ? tagged.title
        : row.title;

      // 增量口径与磁盘文件一致：已存在算「更新」，否则算「新增」
      // （以前这里不看 existing，扫描报告每次都虚报「新增 N」）
      const existed = Boolean(store.findTrackByPath(filePath));

      store.upsertTrack({
        path: filePath,
        dir: path.dirname(filePath),
        libraryId,
        filename: entry.file.name,
        ext: entry.file.ext,
        size: src.size,
        mtime: src.mtime,
        title,
        artist: tagged.artist ?? null,
        albumArtist: tagged.albumArtist ?? analysis.artistFromTag ?? null,
        album: analysis.titleFromTag ?? analysis.titleFromFolder,
        albumKey: store.voiceAlbumKey(root),
        albumId,
        trackNo: row.trackNo ?? null,
        discNo: null,
        year: tagged.year ?? null,
        genre: tagged.genre ?? null,
        composer: null,
        duration: tagged.duration ?? null,
        bitrate: tagged.bitrate ?? null,
        sampleRate: tagged.sampleRate ?? null,
        channels: tagged.channels ?? null,
        codec: tagged.codec ?? (isVideo ? 'video' : null),
        container: tagged.container ?? null,
        titleSource: (!isVideo && tagged.titleSource === 'tag' && tagged.title) ? 'tag' : 'filename',
        hasCover: false,
        parseError: null,
        versionId: versionIds.get(entry.versionKey) ?? null,
        trackKey: row.key,
        fileKind: isVideo ? 'video' : 'audio',
        isBonus: row.isBonus,
        variantLabel: entry.variantLabel ?? null,
        sourceKind: src.sourceKind,
        archiveId: src.archiveId,
        memberPath: src.memberPath,
        materializedState: src.materializedState,
      });
      trackCount += 1;
      if (existed) scanState.updated += 1; else scanState.added += 1;
    }
  }

  // 封面（R13）：只在尚未手工设置过封面时套用
  if (analysis.cover && !existingAlbum?.cover_file) {
    try {
      const buf = isVirtualPath(analysis.cover.path)
        ? await readVirtualMember(analysis.cover.path, known)
        : await fsp.readFile(analysis.cover.path);
      if (buf) {
        const cover = await persistCoverImage(buf, detectImageMime(buf), 'manual');
        store.applyCover(albumId, cover);
      }
    } catch { /* 封面失败不影响曲目入库 */ }
  }

  scanState.albumsCreated += existingAlbum ? 0 : 1;

  /**
   * 自动维护「ASMR」标签：**只按目录名判定**（见 isUnderAsmrFolder）。
   * 曾经这里无条件给每个音声发行打上 ASMR 标签，导致放在普通音乐目录里的
   * 游戏原声（带 RJ 号或压缩包）也被误标成 ASMR。
   */
  syncAsmrTag(albumId, root);

  return { albumId, versions: analysis.versions.length, tracks: trackCount };
}

/* -------------------------------------------------------------------- covers */

function pickFrontPicture(pictures) {
  if (!pictures?.length) return null;
  const front = pictures.find((p) => String(p.type ?? '').toLowerCase().includes('front'));
  return front ?? pictures[0];
}

async function persistCoverImage(buffer, mime, source) {
  const hash = crypto.createHash('sha1').update(buffer).digest('hex');
  const ext = MIME_EXT[mime] ?? '.jpg';
  const file = `${hash}${ext}`;
  const target = path.join(COVER_DIR, file);
  try {
    await fsp.access(target);
  } catch {
    await fsp.writeFile(target, buffer);
  }
  return { hash, file, mime, source };
}

async function coverFromDirectory(dir) {
  if (!dir) return null;
  for (const name of COVER_FILE_CANDIDATES) {
    const candidate = path.join(dir, name);
    try {
      const stat = await fsp.stat(candidate);
      if (!stat.isFile()) continue;
      const buffer = await fsp.readFile(candidate);
      const ext = path.extname(name).toLowerCase();
      const mime = ext === '.png' ? 'image/png'
        : ext === '.webp' ? 'image/webp'
          : ext === '.gif' ? 'image/gif' : 'image/jpeg';
      return await persistCoverImage(buffer, mime, 'folder');
    } catch {
      /* 尝试下一个候选文件名 */
    }
  }
  return null;
}

/**
 * 压缩包封面挑选（纯函数，便于单测）：在包内图片成员里为某张专辑挑一张。
 *
 * 与音声发行共用 `pickCover` 口径（先「封面」类目录 → 再 cover/package 类文件名
 * → 最后退回体积最大的一张），因此两类专辑的选图逻辑一致。
 *
 * 候选范围：**该专辑虚拟目录的子树**（含 `封面/` 这类子目录）；
 * 子树里一张图都没有时退回整包（根目录平铺的包，成员和图片都在包根）。
 *
 * @param {Array<{name:string,size:number,kind?:string}>} entries 压缩包条目清单
 * @param {string} virtualDir 专辑的虚拟目录（含 NUL 分隔符的虚拟路径）
 * @returns {object|null} 命中的条目
 */
export function pickArchiveCoverEntry(entries, virtualDir) {
  const images = (entries ?? []).filter((e) => e.kind === 'image'
    || /\.(jpe?g|png|webp)$/i.test(String(e.name ?? '')));
  if (!images.length) return null;

  const split = splitVirtualPath(virtualDir);
  const relDir = split
    ? String(split.memberPath).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    : '';
  const inAlbumDir = (name) => {
    const n = String(name).replace(/\\/g, '/');
    if (!relDir) return true;               // 专辑就在包根目录：整包都是它的候选
    return n.startsWith(`${relDir}/`);      // 含更深的子目录，如 `专辑/封面/01.jpg`
  };

  const scoped = images.filter((e) => inAlbumDir(e.name));
  const pool = scoped.length ? scoped : images;
  const picked = pickCover(pool.map((e) => ({
    name: path.posix.basename(String(e.name)),
    path: String(e.name),
    size: Number(e.size) || 0,
  })));
  if (!picked) return null;
  return pool.find((e) => String(e.name) === picked.path) ?? null;
}

/** 从压缩包里取该专辑的封面并落盘（解压的单张图片，不进缓存预算） */
async function coverFromArchiveDir(virtualDir, known = null) {
  const split = splitVirtualPath(virtualDir);
  if (!split) return null;
  let info = known?.archives?.get(split.archivePath)?.info;
  if (!info) {
    try { info = await probeZip(split.archivePath); } catch { return null; }
  }
  const entry = pickArchiveCoverEntry(info.entries, virtualDir);
  if (!entry?.size) return null;
  const buffer = await readEntryData(split.archivePath, entry);
  if (!buffer?.length) return null;
  return persistCoverImage(buffer, detectImageMime(buffer), 'folder');
}

/* ------------------------------------------------------------------- parsing */

function firstString(value) {
  if (Array.isArray(value)) return normalizeText(value.find((v) => normalizeText(v)) ?? '');
  return normalizeText(value);
}

async function readTags(file) {
  const ext = path.extname(file).toLowerCase();
  const base = { dir: path.dirname(file), filename: path.basename(file), ext };
  try {
    const { common, format } = await parseFile(file, { duration: true, skipCovers: false });
    const taggedTitle = normalizeText(common.title);
    const title = taggedTitle || path.basename(file, ext);
    const artist = firstString(common.artist) || normalizeText(common.artists?.[0]);
    const albumArtist = firstString(common.albumartist) || artist;
    const album = normalizeText(common.album);
    const year = Number.isFinite(common.year)
      ? common.year
      : (Number.parseInt(String(common.date ?? '').slice(0, 4), 10) || null);
    return {
      ...base,
      title,
      titleSource: taggedTitle ? 'tag' : 'filename',
      artist: artist || null,
      albumArtist: albumArtist || null,
      album: album || null,
      albumKey: albumKeyOf({ album, albumArtist, artist, dir: base.dir }),
      trackNo: Number.isFinite(common.track?.no) ? common.track.no : null,
      discNo: Number.isFinite(common.disk?.no) ? common.disk.no : null,
      year: year || null,
      genre: firstString(common.genre) || null,
      composer: firstString(common.composer) || null,
      duration: Number.isFinite(format.duration) ? format.duration : null,
      bitrate: Number.isFinite(format.bitrate) ? Math.round(format.bitrate) : null,
      sampleRate: Number.isFinite(format.sampleRate) ? format.sampleRate : null,
      channels: Number.isFinite(format.numberOfChannels) ? format.numberOfChannels : null,
      codec: normalizeText(format.codec) || null,
      container: normalizeText(format.container) || null,
      picture: pickFrontPicture(common.picture),
      parseError: null,
    };
  } catch (err) {
    return {
      ...base,
      title: path.basename(file, ext),
      titleSource: 'filename',
      artist: null,
      albumArtist: null,
      album: null,
      albumKey: albumKeyOf({ dir: base.dir }),
      trackNo: null,
      discNo: null,
      year: null,
      genre: null,
      composer: null,
      duration: null,
      bitrate: null,
      sampleRate: null,
      channels: null,
      codec: null,
      container: null,
      picture: null,
      parseError: `${err.code ?? err.name ?? 'Error'}: ${String(err.message ?? err).slice(0, 160)}`,
    };
  }
}

/* --------------------------------------------------------------- scan driver */

let runningPromise = null;

export function isScanning() {
  return scanState.running;
}

export function startScan({ libraryIds = null } = {}) {
  if (scanState.running) return { started: false, reason: 'already-running', state: scanState };
  if (isWriting()) return { started: false, reason: 'writing', state: scanState };
  runningPromise = runScan({ libraryIds }).finally(() => {
    scanState.running = false;
    scanState.finishedAt = Date.now();
    scanState.phase = scanState.cancelRequested ? '已取消' : '完成';
    scanState.currentLibrary = null;
    persistLastScan();
    runningPromise = null;
  });
  return { started: true, state: scanState };
}

export function cancelScan() {
  if (!scanState.running) return false;
  scanState.cancelRequested = true;
  scanState.phase = '正在取消…';
  return true;
}

export async function waitForScan() {
  if (runningPromise) await runningPromise;
}

async function runScan({ libraryIds }) {
  resetState();
  resetExclusionCache();   // 每次扫描重新读「已移除的专辑」清单

  let libraries = store.listLibraries();
  if (Array.isArray(libraryIds) && libraryIds.length) {
    const wanted = new Set(libraryIds.map(Number));
    libraries = libraries.filter((l) => wanted.has(l.id));
  }
  scanState.libraryTotal = libraries.length;

  for (const [index, lib] of libraries.entries()) {
    if (scanState.cancelRequested) break;
    scanState.libraryIndex = index + 1;
    scanState.currentLibrary = lib.path;
    scanState.phase = '扫描文件';

    let stat;
    try {
      stat = await fsp.stat(lib.path);
    } catch (err) {
      pushError(`音乐库不存在或不可访问：${lib.path}（${err.code ?? err.message}）`);
      continue;
    }
    if (!stat.isDirectory()) {
      pushError(`音乐库路径不是目录：${lib.path}`);
      continue;
    }

    // 清理上次写任务遗留的临时文件，避免被当成音频收录
    try {
      const cleaned = await cleanupTempFiles(lib.path);
      if (cleaned) scanState.tempsCleaned = (scanState.tempsCleaned ?? 0) + cleaned;
    } catch { /* 清理失败不阻塞扫描 */ }

    const walked = await walkAudioFiles(lib.path);
    const allFiles = walked.files;
    scanState.filesFound += allFiles.length;
    scanState.phase = '解析标签';

    // 分流：带 RJ 号的走音声三层模型，其余走普通音乐专辑模型
    const voiceGroups = new Map();   // root → { files: string[], explicit: boolean }
    const musicFiles = [];
    /*
     * v1.2.6：**ASMR 库里的内容一律按音声三层模型入库**，不再要求路径里带 RJ 号。
     *
     * 以前只按 `locateRelease()`（RJ 号）分流，于是丢进 ASMR 库、但文件名/目录名没有
     * RJ 号的作品（例如 `[Comiket 91][かの仔] かのコレクション.zip`）会被当成普通音乐专辑：
     * 详情页是普通样式、压缩包按普通专辑解析，只在目录名上挂着「ASMR」标签。
     * 现在库目录名含 ASMR → 整库都走音声模型；有 RJ 号的仍按 RJ 定发行根。
     */
    const voiceLibrary = isUnderAsmrFolder(lib.path);
    if (voiceLibrary) scanState.voiceLibraries = (scanState.voiceLibraries ?? 0) + 1;
    for (const file of allFiles) {
      if (voiceLibrary) {
        const { root, explicit } = voiceRootOf(file, lib.path);
        if (!voiceGroups.has(root)) voiceGroups.set(root, { files: [], explicit });
        const group = voiceGroups.get(root);
        group.files.push(file);
        // 直接躺在库根目录的文件：把清单限定在这一层，避免把整库当一张专辑
        group.explicit = group.explicit || explicit;
        continue;
      }
      const located = locateRelease(file);
      if (!located) {
        // 视频文件只属于音声发行，孤立视频不收录
        if (!AUDIO_EXTENSIONS.has(path.extname(file).toLowerCase())) continue;
        musicFiles.push(file);
        continue;
      }
      if (!voiceGroups.has(located.releaseRoot)) voiceGroups.set(located.releaseRoot, { files: [], explicit: false });
      voiceGroups.get(located.releaseRoot).files.push(file);
    }

    const seen = new Set();
    /** 本次扫描已登记的压缩包：{ path → { id, info } } */
    const known = { archives: new Map() };

    if (voiceGroups.size) {
      scanState.phase = '解析音声发行';
      for (const [root, group] of voiceGroups) {
        if (scanState.cancelRequested) break;
        scanState.currentRelease = path.basename(root);
        try {
          const r = await ingestRelease({
            root,
            libraryId: lib.id,
            seen,
            ...(group.explicit ? { files: group.files.map(diskFileRecord) } : {}),
          });
          scanState.releasesIngested = (scanState.releasesIngested ?? 0) + 1;
          scanState.releaseTracks = (scanState.releaseTracks ?? 0) + r.tracks;
        } catch (err) {
          pushError(`音声发行解析失败：${root}（${err.message}）`);
          // 失败时保守处理：这些文件不进入 seen，交由清理阶段决定，避免误删
          for (const f of group.files) seen.add(f);
        }
        scanState.processed += group.length;
      }
      scanState.phase = '解析标签';
    }

    let cursor = 0;

    // 压缩包（P1 只读挂载）：清单解析零解压，逐个登记并合成音声发行
    if (walked.archives.length && !scanState.cancelRequested) {
      scanState.phase = '解析压缩包';
      scanState.archivesFound += walked.archives.length;
      for (const archivePath of walked.archives) {
        if (scanState.cancelRequested) break;
        try {
          const r = await ingestArchive({
            archivePath, libraryId: lib.id, seen, known, forceVoice: voiceLibrary,
          });
          if (r?.tracks) scanState.releasesIngested = (scanState.releasesIngested ?? 0) + 1;
        } catch (err) {
          scanState.archivesFailed += 1;
          pushError(`压缩包处理失败：${archivePath}（${err.message}）`);
          // 保守处理：该包已登记的曲目一律视为已见，避免被清理阶段误删
          // （虚拟路径首段是 NUL，不能用 trackPathsUnder 前缀匹配）
          const archiveId = known.archives.get(archivePath)?.id ?? store.getArchiveByPath(archivePath)?.id;
          if (archiveId) {
            for (const p of store.trackPathsInArchive(archiveId)) seen.add(p);
          }
        }
      }
      scanState.phase = '解析标签';
    }

    const worker = async () => {
      while (!scanState.cancelRequested) {
        const i = cursor;
        cursor += 1;
        if (i >= musicFiles.length) return;
        const file = musicFiles[i];
        try {
          const fstat = await fsp.stat(file);
          const existing = store.findTrackByPath(file);

          /*
           * 已移除的专辑：先按**目录**做一次零成本拦截（移除时记的 root_path 就是专辑目录），
           * 命中的文件连标签都不解析；解析后再按 album_key 兜一次，
           * 覆盖「同一专辑跨多个目录」的情况。
           */
          if (exclusions().byPath(path.dirname(file))) {
            scanState.excludedSkipped += 1;
            if (existing) store.deleteTrackByPath(file); // 自愈：索引里若还留着就清掉
            continue;
          }

          if (existing && existing.size === fstat.size && existing.mtime === Math.round(fstat.mtimeMs)) {
            seen.add(file);
            scanState.skipped += 1;
            continue;
          }

          const tags = await readTags(file);
          if (isExcludedAlbum({ album: tags.album, albumArtist: tags.albumArtist, artist: tags.artist, dir: tags.dir })) {
            scanState.excludedSkipped += 1;
            if (existing) store.deleteTrackByPath(file);
            continue;
          }

          // 专辑实体化：决定归属（可能新建 / 改名延续 / 合并）
          const resolved = store.resolveAlbumForTrack({
            id: existing?.id,
            album: tags.album,
            albumArtist: tags.albumArtist,
            artist: tags.artist,
            dir: tags.dir,
            year: tags.year,
            genre: tags.genre,
          });
          if (resolved.action === 'created') scanState.albumsCreated += 1;
          if (resolved.action === 'merged') scanState.albumsMerged += 1;

          // 按目录判定 ASMR 标签（同一专辑会重复调用，但结果是幂等的）
          syncAsmrTag(resolved.albumId, file);

          store.upsertTrack({
            path: file,
            dir: tags.dir,
            libraryId: lib.id,
            filename: tags.filename,
            ext: tags.ext,
            size: fstat.size,
            mtime: Math.round(fstat.mtimeMs),
            title: tags.title,
            artist: tags.artist,
            albumArtist: tags.albumArtist,
            album: tags.album,
            albumKey: resolved.albumKey,
            albumId: resolved.albumId,
            trackNo: tags.trackNo,
            discNo: tags.discNo,
            year: tags.year,
            genre: tags.genre,
            composer: tags.composer,
            duration: tags.duration,
            bitrate: tags.bitrate,
            sampleRate: tags.sampleRate,
            channels: tags.channels,
            codec: tags.codec,
            container: tags.container,
            titleSource: tags.titleSource,
            hasCover: false,
            parseError: tags.parseError,
            addedAt: existing ? undefined : Date.now(),
          });

          if (tags.picture?.data) {
            const mime = normalizeText(tags.picture.format) || 'image/jpeg';
            const cover = await persistCoverImage(Buffer.from(tags.picture.data), mime, 'embedded');
            if (store.applyCover(resolved.albumId, cover)) scanState.coverExtracted += 1;
          }

          seen.add(file);
          if (existing) scanState.updated += 1;
          else scanState.added += 1;
          if (tags.parseError) pushError(`标签解析失败：${file}（${tags.parseError}）`);
        } catch (err) {
          pushError(`处理失败：${file}（${err.code ?? err.message}）`);
        } finally {
          scanState.processed += 1;
        }
      }
    };

    const concurrency = 4;
    await Promise.all(Array.from({ length: concurrency }, worker));

    if (!scanState.cancelRequested) {
      scanState.phase = '清理失效条目';
      const trackPaths = store.trackPathsInLibrary(lib.id);
      for (const p of trackPaths) {
        if (!seen.has(p)) {
          store.deleteTrackByPath(p);
          scanState.removed += 1;
        }
      }
      // 压缩包消失 → 连同登记与成员清单一并删除（曲目已在上一步清掉）
      for (const arch of store.listArchives({ libraryId: lib.id })) {
        if (!known.archives.has(arch.path)) {
          const r = store.deleteArchive(arch.id);
          scanState.archivesRemoved += 1;
          scanState.removed += r.tracks;
        }
      }
      store.touchLibrary(lib.id);
    }
  }

  if (!scanState.cancelRequested) {
    // 0) 按 RJ 号从 DLsite 索引补齐社团 / 声优并打标签（v1.2.5）
    scanState.phase = '补齐音声元数据';
    try {
      applyDlsiteToVoiceAlbums();
    } catch (err) {
      pushError(`DLsite 元数据补齐失败：${err.message}`);
    }

    // 1) 校验封面文件是否存在，丢失的清空引用以便重新提取（自愈）
    scanState.phase = '校验封面文件';
    try {
      const rows = store.albumsWithCoverFiles();
      const broken = albumsWithMissingCoverFiles(rows);
      for (const id of broken) store.clearCover(id);
      scanState.brokenCovers = broken.length;
    } catch (err) {
      pushError(`封面校验失败：${err.message}`);
    }

    // 2) 目录里找 cover.jpg / folder.jpg
    await backfillFolderCovers();

    // 3) 仍无封面的专辑，从一首曲目的内嵌图片恢复（增量扫描不会重解析未变化文件）
    await recoverEmbeddedCovers();

    scanState.phase = '同步封面标记';
    store.syncCoverFlags();

    // 4) 回收孤儿封面文件
    scanState.phase = '回收无用封面';
    try {
      const gc = collectOrphanCovers();
      scanState.coversReclaimed = gc.files;
      scanState.coverBytesReclaimed = gc.bytes;
    } catch (err) {
      pushError(`封面回收失败：${err.message}`);
    }

    // 5) 清理因轨道改属而变空的专辑卡片（音声三层模型重塑归属后会留下空卡）
    scanState.phase = '清理空专辑';
    try {
      const pruned = pruneEmptyAlbums();
      scanState.albumsPruned = pruned.removed;
    } catch (err) {
      pushError(`空专辑清理失败：${err.message}`);
    }
  }
}

/** 为仍无封面的专辑，从其中一首曲目读取内嵌封面 */
async function recoverEmbeddedCovers() {
  const pending = store.albumsMissingCover();
  if (!pending.length) return;
  scanState.phase = '恢复内嵌封面';
  for (const row of pending) {
    if (scanState.cancelRequested) return;
    const track = store.firstTrackOfAlbum(row.id);
    if (!track) continue;
    try {
      let common;
      if (isVirtualPath(track.path)) {
        /*
         * 压缩包专辑：曲目 path 是虚拟路径，parseFile 打不开。
         * 解出第一首音频成员后用 parseBuffer 读内嵌封面（只解压这一首）。
         */
        const split = splitVirtualPath(track.path);
        if (!split) continue;
        const info = await probeZip(split.archivePath);
        const entry = findEntry(info.entries, split.memberPath);
        if (!entry?.size) continue;
        const buffer = await readEntryData(split.archivePath, entry);
        if (!buffer?.length) continue;
        const mime = ARCHIVE_AUDIO_MIME[path.extname(entry.name).toLowerCase()] ?? 'application/octet-stream';
        ({ common } = await parseBuffer(buffer, {
          mimeType: mime, size: buffer.length, duration: false, skipCovers: false,
        }));
      } else {
        ({ common } = await parseFile(track.path, { duration: false, skipCovers: false }));
      }
      const picture = pickFrontPicture(common.picture);
      if (!picture?.data) continue;
      const mime = normalizeText(picture.format) || 'image/jpeg';
      const cover = await persistCoverImage(Buffer.from(picture.data), mime, 'embedded');
      if (store.applyCover(row.id, cover)) scanState.coverExtracted += 1;
    } catch {
      /* 单曲失败不影响其他专辑 */
    }
  }
}

/**
 * 为「没有封面」的专辑再找一次封面：
 *   · 磁盘专辑 → 同目录的 cover.jpg / folder.jpg 等（原有口径）
 *   · 压缩包专辑 → 包内图片成员，按音声发行的 pickCover 口径挑一张
 *
 * 放在扫描的补充阶段而不是 ingest 里，是为了**顺带治愈既有库**：
 * 增量扫描会跳过没变化的成员，只靠 ingest 的话，已经入库的压缩包专辑
 * 永远等不到补封面这一步。
 */
async function backfillFolderCovers() {
  scanState.phase = '补充封面';
  const pending = store.albumsMissingCover();
  for (const row of pending) {
    if (scanState.cancelRequested) return;
    try {
      const cover = isVirtualPath(row.dir)
        ? await coverFromArchiveDir(row.dir)
        : await coverFromDirectory(row.dir);
      if (!cover) continue;
      if (store.applyCover(row.id, cover)) scanState.coverExtracted += 1;
    } catch (err) {
      pushError(`封面读取失败：${row.dir}（${err.code ?? err.message}）`);
    }
  }
}
