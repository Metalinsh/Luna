/**
 * ASMR 压缩包里「未被 R5 入库的其它格式」。
 *
 * tracks 表按 R5 只保存每个版本的优先格式（通常是 WAV），但预读允许用户改选 MP3/FLAC。
 * 这些备用格式仍然登记在 archive_members 里，因此按同一套 ASMR 解析规则重新对应到
 * 已入库的优先轨道上，作为虚拟候选参与预读与播放；不新增数据库行、不改变界面版本列表。
 */
import path from 'node:path';

import { PERSIST_SEP } from './config.mjs';
import { analyzeRelease } from './asmr.mjs';

const extOf = (value) => String(value ?? '').replace(/^\./, '').toLowerCase();

/**
 * @returns {Promise<Map<number, Array<{ext:string,size:number,archive_id:number,member_path:string}>>>}
 *   键为已入库优先轨道的 track id。
 */
export async function findVoiceFormatAlternates({ album, tracks, archive, members, decisions = null }) {
  const alternates = new Map();
  if (!album?.is_voice || !archive?.path) return alternates;

  const dbTracks = (tracks ?? []).filter((t) => t.source_kind === 'archive_member');
  if (!dbTracks.length) return alternates;
  const storedPaths = new Set(dbTracks.map((t) => t.path));
  const files = (members ?? [])
    .filter((m) => m.kind !== 'dir')
    .map((m) => ({
      path: `${archive.path}${PERSIST_SEP}${m.member_path}`,
      name: path.posix.basename(m.member_path),
      ext: path.posix.extname(m.member_path).toLowerCase(),
      kind: m.kind,
      size: m.size,
      mtime: m.mtime,
    }));

  let analysis;
  try {
    analysis = await analyzeRelease(archive.path, {
      readTags: false,
      decisions: decisions ?? { merge: [], separate: [] },
      files,
    });
  } catch {
    return alternates;
  }

  for (const row of [...analysis.tracks, ...analysis.bonusTracks]) {
    for (const entry of row.versions) {
      const file = entry.file;
      if (file.kind !== 'audio' || storedPaths.has(file.path)) continue;
      const anchor = dbTracks.find((t) => t.track_key === row.key
        && t.version_key === entry.versionKey
        && (t.variant_label ?? '') === (entry.variantLabel ?? ''));
      if (!anchor) continue;
      const sep = file.path.indexOf(PERSIST_SEP);
      const memberPath = sep >= 0 ? file.path.slice(sep + 1) : file.name;
      const list = alternates.get(anchor.id) ?? [];
      if (!list.some((a) => a.member_path === memberPath)) {
        list.push({
          ext: extOf(file.ext),
          size: Number(file.size) || 0,
          archive_id: anchor.archive_id,
          member_path: memberPath,
        });
      }
      alternates.set(anchor.id, list);
    }
  }
  return alternates;
}

/**
 * 把备用格式展开成与入库轨道同形的候选（共用优先轨道的 track id）。
 * 只供预读规划使用；详情接口仍把它们放在 variant.alternates 里，不增加版本 chip。
 */
export function expandVoiceFormatTracks(tracks, alternates) {
  const out = [...(tracks ?? [])];
  for (const t of tracks ?? []) {
    for (const alt of alternates?.get(t.id) ?? []) {
      out.push({
        ...t,
        ext: `.${extOf(alt.ext)}`,
        size: alt.size,
        member_path: alt.member_path,
        archive_id: alt.archive_id ?? t.archive_id,
        alternate: true,
      });
    }
  }
  return out;
}
