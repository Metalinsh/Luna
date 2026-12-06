/**
 * 收藏与卡片署名验证（驱动 Electron 开发实例）
 *  1) 卡片名称下方显示「[社团] · 艺术家」
 *  2) 收藏拆分为 喜欢的ASMR / 喜欢的专辑 / 喜欢的音乐（含单曲喜欢，音声单曲不收录）
 *  3) 修复「标记喜欢后收藏里空白」
 *
 * 社团/艺术家自动套用已由 artist 区域与单测覆盖，这里只保留收藏与署名。
 */
import { failCheck, ok, j, ev, shot, openApp, finish } from './harness.mjs';

await openApp();

try {
  console.log('\n— 准备：清空历史收藏与社团，保证可重复 —');
  await ev(`(async () => {
    const r = await fetch('/api/albums?limit=100').then(x => x.json());
    for (const a of r.albums) {
      if (a.favorite) await fetch('/api/albums/' + a.id + '/favorite',
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ value: false }) });
    }
    const t = await fetch('/api/tracks?limit=500').then(x => x.json());
    for (const x of t.tracks) {
      if (x.favorite) await fetch('/api/tracks/' + x.id + '/favorite',
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ value: false }) });
    }
    return true;
  })()`);

  console.log('\n— 准备：写入社团与艺术家（供署名行断言） —');
  const voice = (await j('/api/albums?limit=100&kind=voice')).albums;
  const source = voice.find((a) => a.rj_code === 'RJ01128508');
  // 另一张：文件夹名里同样含「上海飯店」，但其标题来自内嵌标签、并不含社团名
  const other = voice.find((a) => a.id !== source?.id && a.rj_code === 'RJ01002989');
  if (!source || !other) throw new Error('缺少测试所需的音声发行');

  // 先清空两者的社团，再从 source 填一次
  await j(`/api/albums/${source.id}/circle`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ circle: '' }),
  });
  await j(`/api/albums/${other.id}/circle`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ circle: '' }),
  });
  const propRes = await j(`/api/albums/${source.id}/circle`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ circle: '上海飯店' }),
  });
  const otherAfter = await j(`/api/albums/${other.id}`);

  // 艺术家同理
  const artRes = await j(`/api/albums/${source.id}/voice-artist`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ artist: '小花衣こっこ' }),
  });

  console.log('\n— 需求2：卡片显示「[社团] · 艺术家」 —');
  const card = await ev(`(async () => {
    location.hash = '#/';
    await new Promise(z => setTimeout(z, 1200));
    /*
     * 专辑墙按音乐库过滤（v1.2.4）：先切到该音声发行所属的 ASMR 库，
     * 否则卡片不在墙上、断言会误判为「没有署名行」。
     */
    const libs = await fetch('/api/libraries').then(x => x.json());
    const lib = libs.libraries.find(l => l.kind === 'voice') ?? libs.libraries[0];
    document.querySelector('.library-item[data-id="' + lib.id + '"]')?.click();
    await new Promise(z => setTimeout(z, 2200));
    const cards = [...document.querySelectorAll('.album-card')];
    const hit = cards.find(c => (c.querySelector('.album-credit')?.textContent ?? '').includes('上海飯店'));
    return {
      hasCredit: Boolean(hit),
      credit: hit?.querySelector('.album-credit')?.textContent?.trim() ?? '',
      nameAbove: hit ? hit.querySelector('.album-name')?.textContent?.trim().slice(0, 10) : '',
    };
  })()`);
  ok('卡片出现署名行', card.hasCredit === true, card.credit);
  ok('格式为「[社团] · 艺术家」', /^\[上海飯店\] · .+/.test(card.credit), card.credit);
  await shot('v6-credit-line.png');

  console.log('\n— 需求3：收藏拆分为三处 —');
  // 「侧栏有三个收藏入口」「收藏视图不再空白」由 check/wall.mjs 负责，此处不重复验证
  // 标一张音声为喜欢 → 应进「喜欢的ASMR」
  await j(`/api/albums/${source.id}/favorite`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ value: true }),
  });
  // 标一张普通专辑为喜欢 → 应进「喜欢的专辑」
  const music = (await j('/api/albums?limit=100&kind=music')).albums[0];
  await j(`/api/albums/${music.id}/favorite`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ value: true }),
  });

  const sum = await j('/api/favorites/summary');
  ok('收藏统计接口正确', sum.asmr === 1 && sum.albums === 1 && sum.tracks === 0,
    `ASMR ${sum.asmr} / 专辑 ${sum.albums} / 音乐 ${sum.tracks}`);

  const views = await ev(`(async () => {
    const go = async (v) => {
      [...document.querySelectorAll('.nav-item')].find(b => b.dataset.view === v).click();
      await new Promise(z => setTimeout(z, 1700));
      return {
        cards: [...document.querySelectorAll('#albumGrid .album-card')].map(c => c.querySelector('.album-name')?.textContent?.trim().slice(0, 10)),
        rows: document.querySelectorAll('#trackTable .track-row:not(.is-head)').length,
        albumsVisible: !document.querySelector('#viewAlbums')?.hidden,
        tracksVisible: !document.querySelector('#viewTracks')?.hidden,
      };
    };
    return { asmr: await go('favasmr'), album: await go('favalbum') };
  })()`);
  ok('「喜欢的ASMR」只显示 1 张音声', views.asmr.cards.length === 1, views.asmr.cards.join(' | '));
  ok('「喜欢的专辑」只显示 1 张普通专辑', views.album.cards.length === 1, views.album.cards.join(' | '));
  await shot('v6-fav-asmr.png');

  console.log('\n— 需求3c：收藏页的标签筛选与专辑墙互相独立 —');
  /*
   * 回归（v1.2.4 实测缺陷）：点导航时曾**先 loadAlbums() 再 showView()**，而
   * activeTagFilter() 是靠 state.view 决定用哪一套筛选的 —— 首次进收藏页时视图
   * 还停在专辑墙，于是把专辑墙的标签筛选套了进去：
   * 「专辑墙筛了『已预读』，喜欢的ASMR 里没预读的那张就消失了」。
   */
  const isolate = await ev(`(async () => {
    [...document.querySelectorAll('.nav-item')].find(b => b.dataset.view === 'albums').click();
    await new Promise(z => setTimeout(z, 1600));
    const libs = await fetch('/api/libraries').then(r => r.json());
    const voiceLib = libs.libraries.find(l => l.kind === 'voice') ?? libs.libraries[0];
    document.querySelector('.library-item[data-id="' + voiceLib.id + '"]')?.click();
    await new Promise(z => setTimeout(z, 2000));

    const chip = [...document.querySelectorAll('#tagBar .tagbar-chip[data-tag]')]
      .find(c => c.textContent.includes('已预读'));
    if (!chip) return { noChip: true };
    chip.click();
    await new Promise(z => setTimeout(z, 1700));
    const wallFiltered = (document.querySelector('#resultCount')?.textContent ?? '').includes('标签筛选');

    [...document.querySelectorAll('.nav-item')].find(b => b.dataset.view === 'favasmr').click();
    await new Promise(z => setTimeout(z, 2000));
    return {
      noChip: false,
      wallFiltered,
      favCount: document.querySelectorAll('#albumGrid .album-card').length,
      favResult: document.querySelector('#resultCount')?.textContent ?? '',
      favActive: [...document.querySelectorAll('#tagBar .tagbar-chip[data-tag]')]
        .filter(c => c.classList.contains('is-active')).length,
    };
  })()`);
  const favApi = await j('/api/albums?limit=100&kind=voice&favorite=1');
  ok('专辑墙可按「已预读」筛选', isolate.noChip === true || isolate.wallFiltered === true,
    isolate.noChip ? '（该套标签里没有「已预读」，跳过）' : String(isolate.wallFiltered));
  ok('收藏页不受专辑墙筛选影响', isolate.noChip === true || (
    isolate.favCount === favApi.albums.length
    && !/标签筛选/.test(isolate.favResult)
    && isolate.favActive === 0
  ), `收藏页 ${isolate.favCount} 张 / 接口 ${favApi.albums.length} 张 · ${isolate.favResult}`);

  // 清掉专辑墙的筛选，避免影响后续断言
  await ev(`(async () => {
    [...document.querySelectorAll('.nav-item')].find(b => b.dataset.view === 'albums').click();
    await new Promise(z => setTimeout(z, 1500));
    document.querySelector('#tagBar [data-clear]')?.click();
    await new Promise(z => setTimeout(z, 1200));
    return true;
  })()`);

  console.log('\n— 需求3b：单曲喜欢 → 喜欢的音乐；音声单曲不收录 —');
  const trackFav = await ev(`(async () => {
    [...document.querySelectorAll('.nav-item')].find(b => b.dataset.view === 'tracks').click();
    await new Promise(z => setTimeout(z, 1700));
    const rows = [...document.querySelectorAll('#trackTable .track-row:not(.is-head)')];
    const withBtn = rows.filter(r => r.querySelector('[data-fav-track]'));
    const btn = withBtn[0]?.querySelector('[data-fav-track]');
    if (!btn) return { none: true, rows: rows.length };
    btn.click();
    await new Promise(z => setTimeout(z, 1300));
    return { none: false, rows: rows.length, withBtn: withBtn.length, isOn: btn.classList.contains('is-on') };
  })()`);
  ok('全部曲目每行都有心形按钮', trackFav.none !== true && trackFav.withBtn === trackFav.rows,
    `${trackFav.withBtn}/${trackFav.rows} 行`);
  ok('点击后点亮', trackFav.isOn === true);

  const favTracks = await ev(`(async () => {
    [...document.querySelectorAll('.nav-item')].find(b => b.dataset.view === 'favtracks').click();
    await new Promise(z => setTimeout(z, 1900));
    return {
      rows: [...document.querySelectorAll('#trackTable .track-row:not(.is-head)')].map(r => r.querySelector('.t-title span')?.textContent?.trim()),
      tracksVisible: !document.querySelector('#viewTracks')?.hidden,
    };
  })()`);
  ok('「喜欢的音乐」收录该单曲', favTracks.rows.length === 1, favTracks.rows.join(' | '));
  ok('「喜欢的音乐」视图可见', favTracks.tracksVisible === true);
  await shot('v6-fav-tracks.png');

  const voiceTrackBlocked = await j('/api/tracks?includeVoice=1&limit=500');
  const vt = voiceTrackBlocked.tracks.find((t) => t.album_kind === 'voice');
  const res = await j(`/api/tracks/${vt.id}/favorite`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ value: true }),
  });
  ok('音声单曲被拒绝收录', res.skipped === true && res.favorite === false, res.note ?? '');
  const sum2 = await j('/api/favorites/summary');
  ok('音声单曲未进入收藏计数', sum2.tracks === 1, `tracks=${sum2.tracks}`);

} catch (err) {
  console.error('验证异常：', err.message);
  failCheck('验证脚本异常', err.message);
}
await finish();
