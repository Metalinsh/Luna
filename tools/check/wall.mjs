/**
 * Luna 界面验证（Electron CDP）
 * 覆盖：Luna 品牌、角标位置、❤ 喜欢、喜欢的作品、唱歌快进/倒退、全部曲目只含 Album
 */
import { failCheck, ok, sleep, cdp, openApp, finish } from './harness.mjs';

/* 与 public/app.js 的 compareTagNames 同口径：数字 → 英文 → 假名 → 中文拼音。 */
const TAG_SORT_COLLATORS = {
  latin: new Intl.Collator('en', { numeric: true, sensitivity: 'base' }),
  kana: new Intl.Collator('ja', { numeric: true, sensitivity: 'base' }),
  han: new Intl.Collator('zh-Hans-CN', { numeric: true, sensitivity: 'base' }),
};
function tagSortKey(name) {
  return String(name ?? '').replace(/^[^\p{L}\p{N}]+/u, '');
}
function tagSortGroup(name) {
  const first = (tagSortKey(name).match(/[\p{L}\p{N}]/u) ?? [''])[0];
  if (!first) return 4;
  if (/\p{N}/u.test(first)) return 0;
  if (/[A-Za-z]/.test(first)) return 1;
  if (/[\u3040-\u30ff]/u.test(first)) return 2;
  if (/\p{Script=Han}/u.test(first)) return 3;
  return 4;
}
function compareTagNames(a, b) {
  const ga = tagSortGroup(a);
  const gb = tagSortGroup(b);
  if (ga !== gb) return ga - gb;
  const ka = tagSortKey(a);
  const kb = tagSortKey(b);
  const coll = ga === 1 ? TAG_SORT_COLLATORS.latin
    : ga === 2 ? TAG_SORT_COLLATORS.kana
      : TAG_SORT_COLLATORS.han;
  return coll.compare(ka, kb) || ka.localeCompare(kb) || String(a).localeCompare(String(b));
}

await openApp();
try {

  /*
   * v1.2.4 起专辑墙**必须挂在一个音乐库上**（两套标签据此区分），
   * 所以断言角标前先切到 ASMR 库 —— 只有音声发行才带「N 个版本」角标。
   */
  await cdp.eval(`(async () => {
    const r = await fetch('/api/libraries').then(x => x.json());
    const voice = r.libraries.find(l => l.kind === 'voice') ?? r.libraries[0];
    document.querySelector('.library-item[data-id="' + voice.id + '"]')?.click();
    await new Promise(z => setTimeout(z, 2200));
    return true;
  })()`);

  console.log('\n— 品牌更名 —');
  const brand = await cdp.eval(`({ title: document.title, brand: document.querySelector('.brand-title')?.textContent?.trim() })`);
  ok('标题已是 Luna', /Luna/.test(brand.title ?? ''), brand.title);
  ok('侧栏品牌显示 Luna', brand.brand === 'Luna', brand.brand);

  console.log('\n— 角标位置（右下角）—');
  const badge = await cdp.eval(`(() => {
    const card = document.querySelector('.album-card');
    const cover = card?.querySelector('.album-cover');
    const b = card?.querySelector('.badges');
    if (!b) return { none: true };
    const cr = cover.getBoundingClientRect(), br = b.getBoundingClientRect();
    const cs = getComputedStyle(b);
    return {
      flexWrap: cs.flexWrap, justify: cs.justifyContent, whiteSpace: getComputedStyle(b.querySelector('.badge')).whiteSpace,
      rightGap: Math.round(cr.right - br.right), bottomGap: Math.round(cr.bottom - br.bottom),
      topGap: Math.round(br.top - cr.top),
      labels: [...b.querySelectorAll('.badge')].map(x => x.textContent.trim()),
    };
  })()`);
  ok('角标容器位于封面右下角',
    badge.rightGap >= 0 && badge.rightGap < 20 && badge.bottomGap >= 0 && badge.bottomGap < 20 && badge.topGap > 20,
    `右 ${badge.rightGap}px / 下 ${badge.bottomGap}px / 上 ${badge.topGap}px`);
  ok('角标内容为版本数', (badge.labels ?? []).some((l) => /版本/.test(l)), (badge.labels ?? []).join(' | '));
  await cdp.shot('v4-luna-wall.png');

  console.log('\n— 喜欢 —');
  // 先重置状态：窗口会跨多次运行复用，避免上次运行留下的「已喜欢」干扰
  await cdp.eval(`(async () => {
    const r = await fetch('/api/albums?limit=100').then(x => x.json());
    for (const a of r.albums) {
      if (a.favorite) await fetch('/api/albums/' + a.id + '/favorite',
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ value: false }) });
    }
    return true;
  })()`);
  await cdp.send('Page.reload', { ignoreCache: true });
  await sleep(3000);

  const fav = await cdp.eval(`(async () => {
    const btn = document.querySelector('.fav-btn');
    if (!btn) return { none: true };
    const cover = btn.closest('.album-cover');
    const br = btn.getBoundingClientRect(), cr = cover.getBoundingClientRect();
    const wasOn = btn.classList.contains('is-on');
    btn.click();
    await new Promise(r => setTimeout(r, 900));
    const after = document.querySelector('.fav-btn[data-fav="' + btn.dataset.fav + '"]');
    return {
      top: Math.round(br.top - cr.top), right: Math.round(cr.right - br.right),
      wasOn, nowOn: after.classList.contains('is-on'),
      albumId: Number(btn.dataset.fav),
      badge: document.querySelector('#favoriteBadge')?.textContent?.trim(),
      badgeHidden: document.querySelector('#favoriteBadge')?.hidden,
    };
  })()`);
  ok('❤ 按钮在封面右上角', fav.top >= 0 && fav.top < 20 && fav.right >= 0 && fav.right < 20,
    `上 ${fav.top}px / 右 ${fav.right}px`);
  ok('点击可以点亮', fav.wasOn === false && fav.nowOn === true, `${fav.wasOn} → ${fav.nowOn}`);

  const favSum = await cdp.eval(`fetch('/api/favorites/summary').then(r => r.json())`);
  ok('收藏统计计入该专辑', (favSum.asmr + favSum.albums) >= 1,
    `ASMR ${favSum.asmr} / 专辑 ${favSum.albums} / 音乐 ${favSum.tracks}`);

  const badgeState = await cdp.eval(`(() => {
    const ids = { asmr: '#favAsmrBadge', album: '#favAlbumBadge', track: '#favTrackBadge' };
    const out = {};
    for (const [k, sel] of Object.entries(ids)) {
      const el = document.querySelector(sel);
      out[k] = el ? { hidden: el.hidden, text: el.textContent } : null;
    }
    return out;
  })()`);
  const anyBadgeShown = Object.values(badgeState).some((b) => b && !b.hidden);
  ok('左侧对应收藏入口显示计数', anyBadgeShown,
    Object.entries(badgeState).map(([k, v]) => `${k}=${v ? v.text : '缺失'}`).join(' '));
  await cdp.shot('v4-luna-favorite.png');

  console.log('\n— 收藏入口（已拆分为三处）—');
  const favView = await cdp.eval(`(async () => {
    const navs = [...document.querySelectorAll('.nav-item')].map(b => b.dataset.view);
    const target = ${favSum.asmr > 0 ? "'favasmr'" : "'favalbum'"};
    const nav = [...document.querySelectorAll('.nav-item')].find(b => b.dataset.view === target);
    if (!nav) return { none: true, navs };
    nav.click();
    await new Promise(r => setTimeout(r, 1800));
    const cards = [...document.querySelectorAll('#albumGrid .album-card')];
    return {
      navs,
      lbl: nav.textContent.trim().replace(/\\s+/g, ' '),
      count: cards.length,
      allOn: cards.every(c => c.querySelector('.fav-btn')?.classList.contains('is-on')),
      active: nav.classList.contains('is-active'),
      visible: !document.querySelector('#viewAlbums')?.hidden,
    };
  })()`);
  ok('侧栏存在三个收藏入口',
    ['favasmr', 'favalbum', 'favtracks'].every((v) => (favView.navs ?? []).includes(v)),
    (favView.navs ?? []).join(' / '));
  ok('进入收藏后视图可见（原先会整页空白）', favView.visible === true);
  ok('收藏视图只显示已喜欢的作品', favView.count >= 1 && favView.allOn === true,
    `${favView.count} 张，全部点亮=${favView.allOn}`);
  ok('该入口处于选中态', favView.active === true);
  await cdp.shot('v4-luna-favorites-view.png');

  console.log('\n— 全部曲目只含 Album —');
  const tracks = await cdp.eval(`(async () => {
    const nav = [...document.querySelectorAll('.nav-item')].find(b => b.dataset.view === 'tracks');
    nav.click();
    await new Promise(r => setTimeout(r, 1200));
    const rows = [...document.querySelectorAll('#viewTracks .track-row:not(.is-head)')];
    const r = await fetch('/api/tracks?limit=500').then(x => x.json());
    return {
      domRows: rows.length,
      apiTotal: r.total,
      albums: [...new Set(r.tracks.map(t => t.album_title))],
      anyVoice: r.tracks.some(t => (t.album_title || '').includes('即おち') || (t.album_title || '').includes('青夏')),
    };
  })()`);
  ok('全部曲目不含音声曲目', tracks.anyVoice === false, `总 ${tracks.apiTotal} 首`);
  ok('列表渲染与接口一致', tracks.domRows === tracks.apiTotal, `DOM ${tracks.domRows} / API ${tracks.apiTotal}`);

  console.log('\n— 快进 / 倒退 5 秒 —');
  const seek = await cdp.eval(`(async () => {
    const nav = [...document.querySelectorAll('.nav-item')].find(b => b.dataset.view === 'albums');
    nav.click();
    await new Promise(r => setTimeout(r, 1200));
    const btns = { back: document.querySelector('#back5Btn'), fwd: document.querySelector('#fwd5Btn') };
    if (!btns.back || !btns.fwd) return { none: true, back: !!btns.back, fwd: !!btns.fwd };
    const audio = document.querySelector('audio');
    // 直接给播放器一个可 seek 的时长，避免依赖真实解码
    Object.defineProperty(audio, 'duration', { value: 100, configurable: true });
    audio.currentTime = 50;
    btns.fwd.click();
    const afterFwd = audio.currentTime;
    btns.back.click();
    btns.back.click();
    const afterBack = audio.currentTime;
    audio.currentTime = 99.5;
    btns.fwd.click();
    const clampedTop = audio.currentTime;
    audio.currentTime = 0.5;
    btns.back.click();
    const clampedZero = audio.currentTime;
    return { afterFwd, afterBack, clampedTop, clampedZero, backTitle: btns.back.title, fwdTitle: btns.fwd.title };
  })()`);
  ok('存在快进/倒退按钮', !seek.none, `倒退 title="${seek.backTitle}" / 快进 title="${seek.fwdTitle}"`);
  ok('快进 +5 秒', seek.afterFwd === 55, `50 → ${seek.afterFwd}`);
  ok('倒退 5 秒（连按两次）', seek.afterBack === 45, `55 → ${seek.afterBack}`);
  ok('不会越过结尾', seek.clampedTop === 100, `99.5 → ${seek.clampedTop}`);
  ok('不会退到负数', seek.clampedZero === 0, `0.5 → ${seek.clampedZero}`);

  console.log('\n— 社团字段 —');
  const circle = await cdp.eval(`(async () => {
    const r = await fetch('/api/albums?limit=100').then(x => x.json());
    const v = r.albums.find(a => a.is_voice);
    const d = await fetch('/api/albums/' + v.id).then(x => x.json());
    await fetch('/api/albums/' + v.id + '/circle', { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ circle: '测试社团XYZ' }) }).then(x => x.json());
    const hit = await fetch('/api/albums?q=' + encodeURIComponent('测试社团XYZ')).then(x => x.json());
    return { before: d.album.circle, searchHit: hit.total, hasBtn: true };
  })()`);
  ok('社团可通过检索命中', circle.searchHit >= 1, `命中 ${circle.searchHit} 张`);
  ok('社团接口生效', circle.searchHit >= 1);

  console.log('\n— 标签栏：分类独立展开 + 高度上限 —');
  /**
   * v1.2.5 用户反馈的两处标签栏问题：
   *   ② 三大分类无法独立展开 —— 点任意一栏的「＋ 还有 N 个」会把三栏一起展开；
   *   ③ 展开后标签一多会把专辑墙挤出屏幕 —— 需要高度上限（窗口 1/3）并可在栏内滚动。
   */
  const tagbar = await cdp.eval(`(async () => {
    const nav = [...document.querySelectorAll('.nav-item')].find(b => b.dataset.view === 'albums');
    nav.click();
    await new Promise(r => setTimeout(r, 1500));
    // 专辑墙必须挂一个音乐库；没有选中就先选第一个
    if (!document.querySelector('.library-item.is-active')) {
      document.querySelector('.library-item')?.click();
      await new Promise(r => setTimeout(r, 1500));
    }
    const bar = document.querySelector('#tagBar');
    const rows = [...bar.querySelectorAll('.tagbar-row[data-cat-row]')];
    const hiddenIn = (row) => [...row.querySelectorAll('.tagbar-chip')].filter(c => c.hidden).length;
    const rowOf = (cat) => bar.querySelector('.tagbar-row[data-cat-row="' + cat + '"]');

    const overflowRows = rows.filter(r => r.querySelector('[data-more]:not([hidden])'));
    if (!overflowRows.length) return { skip: '当前标签数量不足以折叠，无法验证', rows: rows.length };

    const target = overflowRows[0];
    const targetCat = target.dataset.catRow;
    const otherCats = overflowRows.slice(1).map(r => r.dataset.catRow);
    const before = {
      targetHidden: hiddenIn(target),
      othersHidden: otherCats.map(c => hiddenIn(rowOf(c))),
    };

    target.querySelector('[data-more]').click();
    await new Promise(r => setTimeout(r, 400));

    const cs = getComputedStyle(bar);
    const expanded = {
      targetHidden: hiddenIn(rowOf(targetCat)),
      hasLess: !!rowOf(targetCat)?.querySelector('[data-less]'),
      otherHidden: otherCats.map(c => hiddenIn(rowOf(c))),
      otherStillMore: otherCats.map(c => !!rowOf(c)?.querySelector('[data-more]:not([hidden])')),
      isExpandedClass: bar.classList.contains('is-expanded'),
      overflowY: cs.overflowY,
      maxHeightPx: parseFloat(cs.maxHeight),
      heightPx: bar.getBoundingClientRect().height,
      third: window.innerHeight / 3,
    };

    rowOf(targetCat)?.querySelector('[data-less]')?.click();
    await new Promise(r => setTimeout(r, 400));
    const collapsed = {
      isExpandedClass: bar.classList.contains('is-expanded'),
      targetHasMore: !!rowOf(targetCat)?.querySelector('[data-more]:not([hidden])'),
    };
    return { targetCat, otherCats, before, expanded, collapsed };
  })()`);
  ok('标签栏有可展开的分类', !tagbar.skip, tagbar.skip ?? `展开「${tagbar.targetCat}」，另有 ${tagbar.otherCats?.length ?? 0} 栏也在溢出`);
  ok('点击「还有 N 个」只展开被点的分类', tagbar.expanded?.targetHidden === 0 && tagbar.expanded?.hasLess === true,
    `${tagbar.targetCat} 隐藏 chip ${tagbar.before?.targetHidden} → ${tagbar.expanded?.targetHidden}`);
  ok('展开后高度上限为窗口的 1/3',
    Math.abs((tagbar.expanded?.maxHeightPx ?? 0) - (tagbar.expanded?.third ?? 0)) <= 6,
    `max-height ${tagbar.expanded?.maxHeightPx}px vs 1/3 ${Math.round(tagbar.expanded?.third ?? 0)}px`);
  ok('收起后恢复折叠态',
    tagbar.collapsed?.isExpandedClass === false && tagbar.collapsed?.targetHasMore === true);

  console.log('\n— 标签栏首字母排序 —');
  const tagOrder = await cdp.eval(`(() => {
    const rows = [...document.querySelectorAll('#tagBar .tagbar-row[data-cat-row]')];
    return rows.map((row) => ({
      cat: row.dataset.catRow,
      chips: [...row.querySelectorAll('.tagbar-chip')]
        .filter((c) => !c.hasAttribute('data-more') && !c.classList.contains('is-more'))
        .map((c) => {
          const clone = c.cloneNode(true);
          clone.querySelectorAll('.tag-count, .tag-dot').forEach((el) => el.remove());
          return {
            name: clone.textContent.trim(),
            lead: c.hasAttribute('data-lead'),
            pinned: c.hasAttribute('data-pinned'),
            active: c.classList.contains('is-active'),
          };
        }),
    }));
  })()`);
  const sortProblems = [];
  for (const row of tagOrder) {
    if (row.chips[0] && row.chips.some((c) => c.lead) && !row.chips[0].lead) {
      sortProblems.push(`${row.cat}: 「已预读」未在最前`);
    }
    const seq = row.chips.filter((c) => !c.lead && !c.pinned && !c.active).map((c) => c.name);
    for (let i = 1; i < seq.length; i += 1) {
      if (compareTagNames(seq[i - 1], seq[i]) > 0) {
        sortProblems.push(`${row.cat}: ${seq[i - 1]} 应排在 ${seq[i]} 之后`);
      }
    }
  }
  const tagTotal = tagOrder.reduce((n, row) => n + row.chips.length, 0);
  ok('标签栏有足够样本验证首字母排序', tagTotal >= 6, `${tagTotal} 个 chip / ${tagOrder.length} 栏`);
  ok('每栏其余标签按首字母排列（已预读 / 置顶 / 选中除外）',
    sortProblems.length === 0, sortProblems.slice(0, 3).join('；') || `共 ${tagTotal} 个标签`);

  console.log('\n— 排序 —');
  const sortOptions = await cdp.eval(`(async () => {
    location.hash = '#/';
    await new Promise(z => setTimeout(z, 1200));
    const r = await fetch('/api/libraries').then(x => x.json());
    const voice = r.libraries.find(l => l.kind === 'voice') ?? r.libraries[0];
    document.querySelector('.library-item[data-id="' + voice.id + '"]')?.click();
    await new Promise(z => setTimeout(z, 2200));
    const sel = document.querySelector('#sortSelect');
    return { options: [...sel.options].map(o => o.textContent.trim()), value: sel.value, cards: document.querySelectorAll('#albumGrid .album-card').length };
  })()`);
  ok('排序下拉含 收藏时间 / 最近更新 / RJ号（升·降）',
    ['收藏时间', '最近更新', 'RJ号 小→大', 'RJ号 大→小'].every((t) => sortOptions.options.includes(t)),
    sortOptions.options.join(' | '));

  const rjOrders = await cdp.eval(`(async () => {
    const read = async (sort) => {
      const sel = document.querySelector('#sortSelect');
      sel.value = sort;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise(z => setTimeout(z, 2200));
      const libId = localStorage.getItem('libraryId');
      const api = await fetch('/api/albums?sort=' + sort + '&libraryId=' + libId + '&limit=24').then(x => x.json());
      const dom = [...document.querySelectorAll('#albumGrid .album-card .album-name')].map(e => e.textContent.trim());
      return {
        api: api.albums.map(a => a.album),
        dom,
        rjs: api.albums.map(a => a.rj_code ?? null),
        selected: sel.value,
      };
    };
    return { asc: await read('rj-asc'), desc: await read('rj-desc') };
  })()`);
  const orderMatches = (o) => o.dom.length > 0 && o.dom.every((name, i) => name === o.api[i]);
  ok('RJ号 小→大：卡片顺序与接口一致', rjOrders.asc.selected === 'rj-asc' && orderMatches(rjOrders.asc),
    `${rjOrders.asc.selected} · 卡片 ${rjOrders.asc.dom.length} 张 · 首个 RJ=${rjOrders.asc.rjs[0]}`);
  ok('RJ号 大→小：卡片顺序与接口一致', rjOrders.desc.selected === 'rj-desc' && orderMatches(rjOrders.desc),
    `${rjOrders.desc.selected} · 卡片 ${rjOrders.desc.dom.length} 张 · 首个 RJ=${rjOrders.desc.rjs[0]}`);

  const favSort = await cdp.eval(`(async () => {
    const orig = window.fetch;
    window.__sortReqs = [];
    window.fetch = (u, ...rest) => {
      const s = String(u);
      if (s.includes('/api/albums?')) window.__sortReqs.push(s);
      return orig(u, ...rest);
    };
    location.hash = '#/favasmr';
    await new Promise(z => setTimeout(z, 2200));
    window.__sortReqs = [];
    const sel = document.querySelector('#sortSelect');
    sel.value = 'album-desc';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise(z => setTimeout(z, 2000));
    const reqs = window.__sortReqs.slice();
    window.fetch = orig;
    return { hash: location.hash, reqs };
  })()`);
  ok('收藏视图里换排序会立即重载（不再要点一下别处才生效）',
    favSort.reqs.some((u) => /sort=album-desc/.test(u) && /favorite=1/.test(u)),
    `${favSort.hash} · 请求 ${favSort.reqs.length} 次`);

} catch (err) {
  console.error('验证脚本异常：', err.message);
  failCheck('验证脚本异常', err.message);
}
await finish();
