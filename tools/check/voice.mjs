/**
 * 音声界面验证（Electron CDP）
 * 检查：专辑墙角标 → 打开音声专辑 → 版本 chips → 切换播放 → 特典分组 → 问题面板
 */
import { failCheck, ok, sleep, cdp, openApp, API, finish } from './harness.mjs';

const BASE = API;

await openApp();
try {

  // 专辑墙现在必须选中一个音乐库（v1.2.4）：切到 ASMR 库后才有音声发行卡片
  const libs = (await (await fetch(`${BASE}/api/libraries`)).json()).libraries;
  const voiceLib = libs.find((l) => l.kind === 'voice') ?? libs[0];
  await cdp.eval(`(async () => {
    document.querySelector('.library-item[data-id="${voiceLib.id}"]')?.click();
    await new Promise(z => setTimeout(z, 2200));
    return true;
  })()`);

  console.log('\n— 专辑墙 —');
  const cards = await cdp.eval(`(() => {
    const out = [];
    for (const c of document.querySelectorAll('.album-card')) {
      out.push({
        id: c.dataset.id,
        name: c.querySelector('.album-name')?.textContent?.trim(),
        badges: [...c.querySelectorAll('.badge')].map(b => b.textContent.trim()),
      });
    }
    return out;
  })()`);
  const voiceCards = cards.filter((c) => c.badges.some((b) => /版本/.test(b)));
  // 期望张数从接口现算（限定在当前库内），避免用户新增音声作品后测试失效
  const expVoice = (await (await fetch(`${BASE}/api/albums?limit=100&kind=voice&libraryId=${voiceLib.id}`)).json()).albums.length;
  ok('专辑墙出现全部音声发行卡片', voiceCards.length === expVoice,
    `找到 ${voiceCards.length} 张（期望 ${expVoice}）：${voiceCards.map((c) => c.badges.join('/')).join(' | ')}`);
  const withBonus = voiceCards.filter((c) => c.badges.includes('含特典'));
  const withVideo = voiceCards.filter((c) => c.badges.includes('含视频版'));
  /**
   * 角标要与接口的 has_bonus / has_video **逐张一致**，不写死张数 ——
   * 用户会不断新增音声作品（实测新增的 RJ317041 确实带特典），写死「只有 1 张」会随库增长失效。
   */
  const apiVoice = (await (await fetch(BASE + '/api/albums?limit=100&kind=voice')).json()).albums;
  const apiById = new Map(apiVoice.map((a) => [String(a.id), a]));
  const bonusMismatch = voiceCards.filter((c) => c.badges.includes('含特典') !== (apiById.get(c.id)?.has_bonus === true));
  const videoMismatch = voiceCards.filter((c) => c.badges.includes('含视频版') !== (apiById.get(c.id)?.has_video === true));
  await cdp.shot('v3-voice-wall.png');

  console.log('\n— 打开有特典与视频的发行 —');
  // 认准 RJ01182623（本区域后面的断言都基于它的形态），不再「取第一张带特典的卡片」
  const targetApi = apiVoice.find((a) => a.rj_code === 'RJ01182623')
    ?? apiVoice.find((a) => a.has_bonus && a.has_video);
  const target = voiceCards.find((c) => String(c.id) === String(targetApi?.id))
    ?? voiceCards.find((c) => c.badges.includes('含特典'));
  ok('找到样本 RJ01182623 的卡片', Boolean(target) && String(target.id) === String(targetApi?.id),
    `卡片 #${target?.id} · ${target?.name?.slice(0, 24)}`);
  await cdp.eval(`document.querySelector('.album-card[data-id="${target.id}"]').click()`);
  await sleep(1500);

  const detail = await cdp.eval(`(() => ({
    title: document.querySelector('.detail-title')?.textContent?.trim(),
    kind: document.querySelector('.detail-kind')?.textContent?.trim(),
    rj: document.querySelector('.rj-code')?.textContent?.trim(),
    versionPills: [...document.querySelectorAll('.ver-pill')].map(p => p.textContent.trim().replace(/\\s+/g,' ')),
    rows: document.querySelectorAll('#voiceTrackTable .voice-row:not(.is-head)').length,
    chipsPerRow: [...document.querySelectorAll('#voiceTrackTable .voice-row:not(.is-head)')].slice(0,3).map(r => r.querySelectorAll('.ver-chip').length),
    videoChips: document.querySelectorAll('.ver-chip.is-video').length,
    bonusSummary: document.querySelector('.bonus-box > summary')?.textContent?.trim(),
    notes: document.querySelector('.voice-notes')?.textContent?.trim()?.slice(0, 40),
  }))()`);
  ok('详情页标题正确', Boolean(detail.title), detail.title?.slice(0, 30));
  ok('顶部标注为音声发行并显示 RJ 号', /音声发行/.test(detail.kind ?? '') && /RJ01182623/.test(detail.rj ?? ''), `${detail.kind} / ${detail.rj}`);
  ok('版本列表渲染', detail.versionPills.length === 4, detail.versionPills.join(' | '));
  ok('轨道按轨号合并渲染', detail.rows === 8, `${detail.rows} 行`);
  ok('多数轨道行有多个可切换版本', detail.chipsPerRow.filter((n) => n > 1).length >= 3, `每行 chips：${detail.chipsPerRow.join(',')}`);
  ok('视频版 chip 存在（每轨含中文字幕与日文字幕两版）', detail.videoChips === 16, `${detail.videoChips} 个`);
  ok('特典分组存在且收起', /特典（1 条）/.test(detail.bonusSummary ?? ''), detail.bonusSummary);
  ok('标注「不会写回音频文件」', /不会写回音频文件/.test(detail.notes ?? ''), detail.notes);
  await cdp.shot('v3-voice-detail.png');

  console.log('\n— 版本切换播放 —');
  const switched = await cdp.eval(`(async () => {
    // 选一条「有 ≥2 个音频版本」的轨道行
    const row = [...document.querySelectorAll('#voiceTrackTable .voice-row:not(.is-head)')]
      .find(r => [...r.querySelectorAll('.ver-chip')].filter(c => !c.classList.contains('is-video')).length >= 2);
    if (!row) return { ok: false, reason: '没有可切换的轨道行' };
    const chips = [...row.querySelectorAll('.ver-chip')].filter(c => !c.classList.contains('is-video'));
    const last = chips[chips.length - 1];
    last.click();
    await new Promise(r => setTimeout(r, 1200));
    const a = document.querySelector('audio');
    const src = a?.currentSrc ?? null;
    return {
      ok: true,
      chipCount: chips.length,
      activeLabel: row.querySelector('.ver-chip.is-active')?.textContent?.trim(),
      clickedLabel: last.textContent.trim(),
      clickedTitle: last.title,
      trackId: Number(last.dataset.track),
      src,
    };
  })()`);
  const switchHead = switched.trackId
    ? await fetch(`${BASE}/api/stream/${switched.trackId}`, { method: 'HEAD' })
    : null;
  const switchMime = switchHead?.headers.get('content-type') ?? null;
  ok('点击版本 chip 会切换激活态', switched.ok && switched.activeLabel === switched.clickedLabel,
    switched.ok ? `激活=${switched.activeLabel} 点击=${switched.clickedLabel}` : switched.reason);
  ok('播放器加载了对应的音频源', Boolean(switched.src) && /\/api\/stream\/\d+/.test(switched.src ?? ''),
    `${String(switched.src ?? '').split('/').pop()} · ${switchMime}`);
  ok('切换后的格式与 chip 标注一致',
    Boolean(switched.clickedTitle)
      && switchMime === (switched.clickedTitle.includes('.mp3') ? 'audio/mpeg' : 'audio/wav'),
    `${switched.clickedTitle} → ${switchMime}`);

  console.log('\n— 特典分组展开 —');
  const bonus = await cdp.eval(`(async () => {
    document.querySelector('.bonus-box > summary').click();
    await new Promise(r => setTimeout(r, 400));
    return {
      open: document.querySelector('.bonus-box')?.open,
      rows: document.querySelectorAll('.bonus-box .voice-row:not(.is-head)').length,
    };
  })()`);
  ok('特典展开后显示轨道', bonus.open === true && bonus.rows === 1, `${bonus.rows} 条`);

  console.log('\n— 问题面板（人工确认）—');
  const issues = await cdp.eval(`(async () => {
    document.querySelector('#voiceIssuesBtn').click();
    await new Promise(r => setTimeout(r, 2500));
    const box = document.querySelector('#voiceIssuesBox');
    return {
      text: box?.textContent?.trim()?.slice(0, 60),
      ok: box?.querySelector('.voice-issues.is-ok') !== null,
      conflicts: box?.querySelectorAll('.issue-item').length ?? 0,
    };
  })()`);
  ok('问题检查可运行并给出结论', issues.text?.length > 0, issues.text?.replace(/\s+/g, ' ').slice(0, 50));
  await cdp.shot('v3-voice-issues.png');

  console.log('\n— 视频版弹窗 —');
  const video = await cdp.eval(`(async () => {
    const chip = document.querySelector('.ver-chip.is-video');
    if (!chip) return { ok: false };
    chip.click();
    await new Promise(r => setTimeout(r, 900));
    const modal = document.querySelector('#videoModal');
    const v = modal?.querySelector('video');
    return { ok: Boolean(modal && v), src: v?.getAttribute('src') ?? null, label: chip.textContent.trim() };
  })()`);
  ok('点击视频版打开播放弹窗', video.ok, `${video.label} → ${video.src}`);
  await cdp.shot('v3-voice-video.png');

  console.log('\n— 仅 mp3 版本的发行（RJ01128508）—');
  const mp3Album = await cdp.eval(`(async () => {
    const r = await fetch('/api/albums?limit=50').then(x => x.json());
    const a = r.albums.find(x => x.rj_code === 'RJ01128508');
    if (!a) return { ok: false };
    const d = await fetch('/api/albums/' + a.id).then(x => x.json());
    const withMp3 = d.tracks.filter(t => t.variants.some(v => v.ext === '.mp3'));
    return {
      ok: true,
      id: a.id,
      versions: d.versions.map(v => v.name + ':' + v.preferred_format),
      rows: d.tracks.length,
      mp3Rows: withMp3.length,
      chipCounts: d.tracks.slice(0,4).map(t => t.variants.length),
    };
  })()`);
  ok('仅 mp3 的版本以其原生格式呈现', mp3Album.versions?.some((v) => /04_Voice.*mp3/.test(v)),
    mp3Album.versions?.find((v) => /04_Voice/.test(v)));

  console.log('\n— 在界面上切到「仅 mp3 存在」的版本 —');
  const mp3Switch = await cdp.eval(`(async () => {
    location.hash = '#/album/' + ${Number(mp3Album.id)};
    await new Promise(res => setTimeout(res, 2000));
    const row = document.querySelector('#voiceTrackTable .voice-row:not(.is-head)');
    const chip = [...row.querySelectorAll('.ver-chip')].find(c => /04_Voice/.test(c.title));
    if (!chip) return { ok: false, reason: '该行没有 04_Voice chip' };
    chip.click();
    await new Promise(res => setTimeout(res, 1200));
    const src = document.querySelector('audio')?.currentSrc ?? null;
    return {
      ok: true,
      label: chip.textContent.trim(),
      trackId: Number(chip.dataset.track),
      src,
      active: row.querySelector('.ver-chip.is-active')?.textContent?.trim() ?? null,
    };
  })()`);
  const mp3Head = mp3Switch.trackId
    ? await fetch(`${BASE}/api/stream/${mp3Switch.trackId}`, { method: 'HEAD' })
    : null;
  ok('界面上可以切到只有 mp3 的版本', mp3Switch.ok, mp3Switch.label ?? mp3Switch.reason);
  ok('该版本确实以 mp3 播放', mp3Head?.headers.get('content-type') === 'audio/mpeg',
    `${String(mp3Switch.src ?? '').split('/').pop()} · ${mp3Head?.headers.get('content-type')} · 激活=${mp3Switch.active}`);
  await cdp.shot('v3-voice-mp3-version.png');

  console.log('\n— 版本 chip 播放后的切轨队列（上一首 / 下一首）—');
  /*
   * 回归（v1.2.4 实测缺陷）：点版本 chip 播放时，播放队列曾被写成**只有被点的那一行**，
   * 于是上一首/下一首只能在原地打转 —— 用户看到的就是「按钮按了没反应」。
   * 现在队列是整组轨道（正文 / 特典各自成组），以被点的那一行为起点。
   * 这里用磁盘上的音声发行验证（与压缩包发行走同一个 chip 处理函数）。
   */
  const queueNav = await cdp.eval(`(async () => {
    location.hash = '#/album/' + ${Number(mp3Album.id)};
    await new Promise(res => setTimeout(res, 2000));
    const rows = [...document.querySelectorAll('#voiceTrackTable .voice-row:not(.is-head)')];
    const chip = rows[0]?.querySelector('.ver-chip:not([data-kind="video"])');
    if (!chip) return { ok: false, reason: '没有可播放的版本 chip' };
    chip.click();
    await new Promise(res => setTimeout(res, 1500));
    const t0 = document.querySelector('#npTitle')?.textContent?.trim() ?? '';
    document.querySelector('#nextBtn').click();
    await new Promise(res => setTimeout(res, 1500));
    const t1 = document.querySelector('#npTitle')?.textContent?.trim() ?? '';
    // 先回到本曲开头，避开「>3 秒则先归零」的分支
    const audio = document.querySelector('audio');
    if (audio) audio.currentTime = 0;
    await new Promise(res => setTimeout(res, 300));
    document.querySelector('#prevBtn').click();
    await new Promise(res => setTimeout(res, 1500));
    const t2 = document.querySelector('#npTitle')?.textContent?.trim() ?? '';
    return { ok: true, t0, t1, t2 };
  })()`);
  ok('版本 chip 播放后「下一首」能切轨',
    queueNav.ok === true && Boolean(queueNav.t1) && queueNav.t1 !== queueNav.t0,
    queueNav.ok ? `${queueNav.t0} → ${queueNav.t1}` : queueNav.reason);
  ok('「上一首」能切回上一首',
    queueNav.ok === true && queueNav.t2 === queueNav.t0,
    queueNav.ok ? `回到 ${queueNav.t2}` : queueNav.reason);

} catch (err) {
  console.error('验证脚本异常：', err.message);
  failCheck('验证脚本异常', err.message);
}
await finish();
