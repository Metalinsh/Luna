/**
 * 专辑详情「图片预览」与「图片不再被当成音频版本」的界面检查。
 *
 * 断言分两层：
 *   1) 解析层回归 —— 专辑的曲目里不得出现图片扩展名（历史缺陷：压缩包内图片成了特典版本）
 *   2) 界面层 —— 详情页渲染出图片预览栏目；点缩略图弹出原图浮层，ESC 可关闭
 *
 * 接口层（分组、原图、越权/不存在）由 test/gallery.test.mjs 覆盖，不再重复。
 *
 * 依赖开发实例（CDP 9360 / API 8799）。库里若没有「带图片的专辑」则整体跳过。
 */
import { failCheck, ok, j, ev, shot, openApp, finish, API } from './harness.mjs';

const IMAGE_RE = /\.(jpe?g|png|webp|gif|bmp)$/i;

await openApp();

try {
  console.log('\n— 找出一个「带图片」的专辑作为样本 —');
  const albums = (await j('/api/albums?limit=200')).albums;
  let sample = null; let gallery = null;
  for (const a of albums) {
    const g = await j(`/api/albums/${a.id}/images`).catch(() => null);
    if (g?.images?.length) { sample = a; gallery = g; break; }
  }
  if (!sample) {
    console.log('  库里没有带图片的专辑，跳过本区域检查');
    await finish();
  }
  console.log(`  样本：${sample.album}（#${sample.id}，来源 ${gallery.source}，${gallery.images.length} 张）`);

  console.log('\n— 需求1：图片不再被当成音频版本 —');
  const detail = await j(`/api/albums/${sample.id}`);
  const tracks = detail.tracks ?? [];
  ok('曲目列表里没有图片扩展名',
    !tracks.some((t) => IMAGE_RE.test(t.filename ?? t.path ?? t.ext ?? '')),
    `${tracks.length} 条曲目`);
  if (sample.kind === 'voice') {
    const bad = (detail.versions ?? []).filter((v) => IMAGE_RE.test(String(v.name ?? '')));
    ok('版本列表里没有图片形成的版本', bad.length === 0, (detail.versions ?? []).map((v) => v.name).join(' | '));
  }

  console.log('\n— 需求4：界面上的图片预览栏目与看原图浮层 —');
  const ui = await ev(`(async () => {
    location.hash = '#/';
    await new Promise(z => setTimeout(z, 900));
    location.hash = '#/album/${sample.id}';
    await new Promise(z => setTimeout(z, 2600));
    const box = document.querySelector('#albumDetail .image-gallery');
    const groups = [...document.querySelectorAll('#albumDetail .gallery-group')];
    const thumbs = [...document.querySelectorAll('#albumDetail .gallery-thumb')];
    return {
      hasBox: Boolean(box),
      open: box?.open === true,
      summary: box?.querySelector('summary')?.textContent?.replace(/\\s+/g,' ').trim() ?? '',
      groups: groups.map(g => g.querySelector('.gallery-group-head')?.textContent?.replace(/\\s+/g,' ').trim() ?? ''),
      thumbs: thumbs.length,
      afterTracks: Boolean(box) && (() => {
        const table = document.querySelector('#albumDetail .track-table');
        return table ? (table.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0 : false;
      })(),
    };
  })()`);
  ok('详情页渲染出图片预览栏目', ui.hasBox === true, ui.summary);
  ok('栏目默认展开', ui.open === true);
  ok('栏目位于曲目列表下方', ui.afterTracks === true);
  ok('分组标题渲染正确', ui.groups.length === gallery.groups.length, ui.groups.join(' | '));
  ok('缩略图数量与清单一致', ui.thumbs === gallery.images.length, `${ui.thumbs}/${gallery.images.length}`);
  await shot('v11-gallery.png');

  // 缩略图是浏览器侧生成的小图，等它换成 blob: 之后再点开原图
  await ev(`(async () => {
    for (let i = 0; i < 40; i += 1) {
      const img = document.querySelector('#albumDetail .gallery-thumb img');
      if (img && (img.currentSrc || img.src || '').startsWith('blob:')) return true;
      await new Promise(z => setTimeout(z, 250));
    }
    return false;
  })()`);

  const lb = await ev(`(async () => {
    document.querySelector('#albumDetail .gallery-thumb').click();
    await new Promise(z => setTimeout(z, 900));
    const box = document.querySelector('#lightbox');
    const img = document.querySelector('#lightboxImg');
    return {
      visible: box?.hidden === false,
      src: img?.getAttribute('src') ?? '',
      caption: document.querySelector('#lightboxCaption')?.textContent ?? '',
      hasNav: Boolean(document.querySelector('#lightboxPrev')) && Boolean(document.querySelector('#lightboxNext')),
    };
  })()`);
  ok('点缩略图弹出原图浮层', lb.visible === true);
  ok('浮层加载的是原图地址', /\/api\/albums\/\d+\/image\?p=/.test(lb.src), lb.src.slice(0, 70));
  ok('浮层显示序号与文件名', /\d+\s*\/\s*\d+/.test(lb.caption), lb.caption.slice(0, 60));
  ok('提供上一张/下一张', lb.hasNav === true);
  await shot('v11-lightbox.png');

  const closed = await ev(`(async () => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await new Promise(z => setTimeout(z, 500));
    return document.querySelector('#lightbox')?.hidden === true;
  })()`);
  ok('ESC 关闭浮层', closed === true);

} catch (err) {
  console.error('验证异常：', err.message);
  failCheck('验证脚本异常', err.message);
}
await finish();
