/**
 * ASMR 压缩包预读的格式选择（纯函数）。
 *
 * 预读只为播放准备缓存：每个「同一版本 + 同一差分」的音频内容只选一份文件。
 * 优先用用户指定格式（默认 WAV）；该内容没有这个格式时逐首回退到原优先格式，
 * 保证整张专辑仍然完整可播。同一轨道的不同差分/版本是不同内容，各自都要选一份。
 */

const FORMAT_PRIORITY = ['wav', 'mp3', 'flac'];
const DISPLAY_ORDER = ['wav', 'flac', 'mp3', 'm4a', 'aac', 'ogg', 'oga', 'opus', 'wma', 'aiff', 'aif'];

export function normalizePrefetchFormat(value) {
  return String(value ?? '').replace(/^\./, '').trim().toLowerCase();
}

export function prefetchFormatOf(track) {
  return normalizePrefetchFormat(track?.ext);
}

/** 与专辑详情相同的「逻辑轨道行」键：正片与特典分开，轨道键相同的合并为一行 */
function rowKeyOf(track) {
  return `${track.is_bonus ? 'bonus:' : ''}${track.track_key ?? `id:${track.id}`}`;
}

/**
 * 同一份音频内容的键：版本 + 差分标记。
 * 格式包装目录已在识别阶段归并到同一个版本里，所以同名 WAV/MP3 会落在同一组。
 */
function contentKeyOf(track) {
  const version = track.version_id != null ? `v:${track.version_id}` : `t:${track.id}`;
  return `${version}\u0001${track.variant_label ?? ''}`;
}

function groupKeyOf(track) {
  return `${rowKeyOf(track)}\u0001${contentKeyOf(track)}`;
}

/** 只有包内音频参与预读；视频与磁盘文件不参与 */
export function prefetchAudioTracks(tracks) {
  return (tracks ?? []).filter((t) => t.source_kind === 'archive_member' && t.file_kind !== 'video');
}

function formatRank(format) {
  const i = DISPLAY_ORDER.indexOf(format);
  return i < 0 ? DISPLAY_ORDER.length : i;
}

function sortFormats(formats) {
  return [...new Set(formats)].filter(Boolean).sort((a, b) => formatRank(a) - formatRank(b) || a.localeCompare(b));
}

function lowestId(list) {
  return [...list].sort((a, b) => Number(a.id) - Number(b.id))[0];
}

/**
 * 在同一份音频内容的候选文件里选一份。
 * `prefer` 用于单曲：如果点击的文件本身就是目标格式（或回退时），优先继续用它。
 */
function chooseFromGroup(candidates, wanted, preferredFormat, prefer = null) {
  const byFormat = new Map();
  for (const t of candidates) {
    const f = prefetchFormatOf(t);
    if (!byFormat.has(f)) byFormat.set(f, []);
    byFormat.get(f).push(t);
  }
  const exact = byFormat.get(wanted);
  if (exact) return { track: prefer && exact.includes(prefer) ? prefer : lowestId(exact), fallback: false };

  const order = [prefer ? prefetchFormatOf(prefer) : null, normalizePrefetchFormat(preferredFormat), ...FORMAT_PRIORITY];
  for (const f of order) {
    const list = f ? byFormat.get(f) : null;
    if (list?.length) return { track: prefer && list.includes(prefer) ? prefer : lowestId(list), fallback: true };
  }
  const fallbackFormat = [...byFormat.keys()].sort((a, b) => formatRank(a) - formatRank(b))[0];
  return { track: lowestId(byFormat.get(fallbackFormat)), fallback: true };
}

function summarize(items, requestedFormat, groups) {
  const formatsUsed = {};
  for (const { track } of items) {
    const f = prefetchFormatOf(track);
    formatsUsed[f] = (formatsUsed[f] ?? 0) + 1;
  }
  return {
    requestedFormat,
    groups,
    fallbackCount: items.filter((i) => i.fallback).length,
    formatsUsed,
    bytes: items.reduce((n, i) => n + (Number(i.track.size) || 0), 0),
  };
}

/**
 * 整张预读：按「逻辑轨道行 + 版本 + 差分」分组，每组选一份。
 * 同轨道的不同差分/版本各自成组，全部保留；同组内的多格式只取所选格式一份。
 */
export function planVoiceAlbum(tracks, wantedFormat) {
  const wanted = normalizePrefetchFormat(wantedFormat) || 'wav';
  const groups = new Map();
  for (const t of prefetchAudioTracks(tracks)) {
    const key = groupKeyOf(t);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(t);
  }
  const items = [];
  for (const group of groups.values()) {
    const chosen = chooseFromGroup(group, wanted, group[0].preferred_format);
    if (chosen?.track) items.push({ track: chosen.track, fallback: chosen.fallback });
  }
  return {
    ...summarize(items, wanted, groups.size),
    items,
    tracks: items.map((i) => i.track),
  };
}

/**
 * 单曲预读：只处理点击的那一份音频内容（同一版本 + 同一差分）。
 * 用户可改选它的其它格式；没有所选格式时回退到点击的文件/原有优先格式。
 */
export function planVoiceSingle(tracks, clicked, wantedFormat) {
  const wanted = normalizePrefetchFormat(wantedFormat) || 'wav';
  const audio = prefetchAudioTracks(tracks);
  const target = audio.find((t) => t === clicked)
    ?? audio.find((t) => Number(t.id) === Number(clicked?.id)
      && prefetchFormatOf(t) === prefetchFormatOf(clicked)
      && t.member_path === clicked?.member_path);
  if (!target) return null;
  const peers = audio.filter((t) => groupKeyOf(t) === groupKeyOf(target));
  const chosen = chooseFromGroup(peers, wanted, target.preferred_format, target);
  const items = [{ track: chosen.track, fallback: chosen.fallback }];
  return {
    ...summarize(items, wanted, 1),
    items,
    tracks: [chosen.track],
    peers,
  };
}

/**
 * 给预读弹窗用的选项：只列**主要曲目**实际存在的格式 → 整张将读取的条数/体积/回退数。
 * 特典不参与「有哪些格式可选」的判断（否则只有 WAV 的特典会让只有 MP3 的正篇也显示出 WAV）；
 * 选定格式后，特典会自动跟随该格式，没有对应格式时再逐首回退，具体由 planVoiceAlbum 处理。
 * 传入 trackId 时另外给出这首内容在每种格式下实际会选到的文件，供弹窗说明回退。
 */
export function voicePrefetchOptions(tracks, { trackId = null } = {}) {
  const audio = prefetchAudioTracks(tracks);
  const mainAudio = audio.filter((t) => !t.is_bonus);
  const formats = sortFormats((mainAudio.length ? mainAudio : audio).map(prefetchFormatOf));
  const options = formats.map((format) => {
    const plan = planVoiceAlbum(tracks, format);
    return {
      format,
      label: format.toUpperCase(),
      count: plan.tracks.length,
      bytes: plan.bytes,
      fallbackCount: plan.fallbackCount,
      exactCount: plan.tracks.length - plan.fallbackCount,
    };
  });

  let track = null;
  const clicked = trackId != null ? audio.find((t) => Number(t.id) === Number(trackId)) : null;
  if (clicked) {
    const peers = audio.filter((t) => groupKeyOf(t) === groupKeyOf(clicked));
    const byFormat = {};
    for (const format of formats) {
      const chosen = chooseFromGroup(peers, format, clicked.preferred_format, clicked);
      byFormat[format] = {
        ext: prefetchFormatOf(chosen.track),
        trackId: chosen.track.id,
        bytes: Number(chosen.track.size) || 0,
        fallback: chosen.fallback,
      };
    }
    track = {
      trackId: clicked.id,
      formats: sortFormats(peers.map(prefetchFormatOf)),
      byFormat,
    };
  }

  return { options, track };
}
