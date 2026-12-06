/**
 * 音声相关界面检查（补充 voice.mjs 无法覆盖的两块交互）。
 *
 * 原 v1.2.4/v1.2.5 的「问题1–6」里，其余四组已被更合适的区域覆盖，这里只保留：
 *   · 标签对话框：点标签不关闭、可多选、再点取消、应用按钮显示数量
 *   · 输入新标签名回车 → 直接打上并自动关闭
 *   · 第 6 轨的 4 个版本 chip 互不重复
 *
 * 运行器会先起好 Electron 开发实例（主窗口 8799 / CDP 9360）。
 */
import { failCheck, ok, sleep, ev, openApp, finish } from './harness.mjs';

await openApp();
await ev(`location.hash = '#/'`);
// 等界面真正就绪：专辑墙有卡片、且应用已挂上事件
for (let i = 0; i < 30; i += 1) {
  const ready = await ev(`document.querySelectorAll('.album-card').length > 0
    && Boolean(document.querySelector('#selectModeBtn'))`).catch(() => false);
  if (ready) break;
  await sleep(500);
}
await sleep(800);

try {
  console.log('\n— 标签对话框：点标签不关闭、可多选 —');
  const tagDlg = await ev(`(async () => {
    location.hash = '#/';
    await new Promise(z => setTimeout(z, 1400));
    const r = await fetch('/api/albums?limit=100').then(x => x.json());
    const a = r.albums.find(x => !x.is_voice);
    location.hash = '#/album/' + a.id;
    await new Promise(z => setTimeout(z, 2000));
    document.querySelector('#tagAlbumBtn').click();
    await new Promise(z => setTimeout(z, 900));
    const d = document.querySelector('#tagDialog');
    const opened = d?.open === true;

    const onCount = () => [...d.querySelectorAll('[data-pick]')].filter(p => p.classList.contains('is-on')).length;
    const pills = () => [...d.querySelectorAll('[data-pick]')];
    const before = onCount();

    // ① 点一个未选中的标签 → 应选中且对话框不关
    const offPill = pills().find(p => !p.classList.contains('is-on'));
    let afterPick = before; let stillOpen = d.open;
    if (offPill) {
      offPill.click();
      await new Promise(z => setTimeout(z, 400));
      afterPick = onCount();
      stillOpen = d.open;
    }
    // ② 再点一次 → 应取消选中（切换语义）
    const samePill = pills().find(p => p.classList.contains('is-on'));
    let afterToggle = afterPick;
    if (samePill) {
      samePill.click();
      await new Promise(z => setTimeout(z, 400));
      afterToggle = onCount();
    }

    // ③ 选中一个 → 应用按钮应显示数量
    const pick2 = pills().find(p => !p.classList.contains('is-on'));
    if (pick2) { pick2.click(); await new Promise(z => setTimeout(z, 400)); }
    const applyWithSome = document.querySelector('#tagApplyBtn')?.textContent ?? '';

    document.querySelector('#tagCancelBtn').click();
    await new Promise(z => setTimeout(z, 300));
    return {
      opened, stillOpen, pillCount: pills().length, before, afterPick, afterToggle,
      hadUnselected: !!offPill, applyWithSome, closed: d?.open !== true,
    };
  })()`);
  ok('标签对话框能打开', tagDlg.opened === true);
  ok('点击标签后对话框不关闭（原先的 bug）', tagDlg.stillOpen === true);
  ok('能选中未选中的标签', !tagDlg.hadUnselected || tagDlg.afterPick === tagDlg.before + 1,
    `${tagDlg.before} → ${tagDlg.afterPick}（共 ${tagDlg.pillCount} 个标签）`);
  ok('再点一次可取消选中', !tagDlg.hadUnselected || tagDlg.afterToggle === tagDlg.before,
    `${tagDlg.afterPick} → ${tagDlg.afterToggle}`);
  ok('有选中时应用按钮显示数量', /已选/.test(tagDlg.applyWithSome), tagDlg.applyWithSome);
  ok('取消能关闭', tagDlg.closed === true);

  console.log('\n— 填新标签名回车 → 直接打上（端到端）—');
  const quickTag = await ev(`(async () => {
    const r = await fetch('/api/albums?limit=100').then(x => x.json());
    const a = r.albums.find(x => !x.is_voice);
    const before = (await fetch('/api/albums/' + a.id).then(x => x.json())).album.tags.map(t => t.name);
    location.hash = '#/album/' + a.id;
    await new Promise(z => setTimeout(z, 2000));
    document.querySelector('#tagAlbumBtn').click();
    await new Promise(z => setTimeout(z, 800));
    const input = document.querySelector('#tagInput');
    input.value = '界面自检标签';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await new Promise(z => setTimeout(z, 2500));
    const after = (await fetch('/api/albums/' + a.id).then(x => x.json())).album.tags;
    const dlgOpen = document.querySelector('#tagDialog')?.open === true;
    const testTag = after.find(t => t.name === '界面自检标签');
    // 还原：把本次检查新建的标签解除关联（标签本身保留，供下次复用）
    if (testTag) {
      await fetch('/api/albums/' + a.id + '/tags', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ add: [], remove: [testTag.id] }),
      });
    }
    return { names: after.map(t => t.name), dlgOpen };
  })()`);
  ok('回车后新标签直接生效（无需重开对话框）',
    quickTag.names?.includes('界面自检标签'), (quickTag.names ?? []).join(','));
  ok('完成后对话框自动关闭', quickTag.dlgOpen === false);

  console.log('\n— 第 6 轨版本 chip 不重复 —');
  const chips = await ev(`(async () => {
    const r = await fetch('/api/albums?limit=100').then(x => x.json());
    const a = r.albums.find(x => x.rj_code === 'RJ01113481');
    location.hash = '#/album/' + a.id;
    await new Promise(z => setTimeout(z, 2000));
    const rows = [...document.querySelectorAll('#voiceTrackTable .voice-row:not(.is-head)')];
    const row = rows.find(x => (x.querySelector('.t-title')?.textContent ?? '').includes('午休'));
    if (!row) return { none: true };
    const labels = [...row.querySelectorAll('.ver-chip')].map(c => c.textContent.trim());
    return { labels, unique: new Set(labels).size, count: labels.length };
  })()`);
  ok('第 6 轨存在', !chips.none);
  ok('4 个变体标签互不重复', chips.unique === chips.count && chips.count === 4,
    `${chips.count} 个，去重后 ${chips.unique} 个：${(chips.labels ?? []).join(' | ')}`);
  ok('包含「无音效 无饮尿」', (chips.labels ?? []).some((l) => l.includes('无音效 无饮尿')),
    (chips.labels ?? []).join(' | '));
} catch (err) {
  console.error('验证异常：', err.message);
  failCheck('验证脚本异常', err.message);
}

await finish();
