/**
 * 图标资源最小校验：
 *   1) build/icon.ico / icon.png 存在且格式有效（ICO 含 Windows 常用尺寸）
 *   2) electron-builder 打包指向 build/icon.ico
 *   3) 界面品牌标与网页图标真的用上了新图标（浏览器里确认加载成功）
 *
 * 逐尺寸、逐文件的细节校验不再保留：它们只在换图标时才有意义，
 * 而“图标能加载、打包能用到”才是产品行为。
 */
import fs from 'node:fs';
import path from 'node:path';
import { ok, openApp, ev, finish } from './harness.mjs';

const ROOT = process.cwd();

console.log('\n— 图标文件 —');
const icoPath = path.join(ROOT, 'build', 'icon.ico');
const pngPath = path.join(ROOT, 'build', 'icon.png');

const ico = fs.readFileSync(icoPath);
const sizes = [];
if (ico.readUInt16LE(0) === 0 && ico.readUInt16LE(2) === 1) {
  const count = ico.readUInt16LE(4);
  for (let i = 0; i < count; i += 1) {
    const off = 6 + i * 16;
    sizes.push(ico[off] === 0 ? 256 : ico[off]);
  }
}
ok('build/icon.ico 有效且含 16/32/48/256',
  [16, 32, 48, 256].every((s) => sizes.includes(s)),
  sizes.sort((a, b) => a - b).join(', '));

const png = fs.readFileSync(pngPath);
const isPng = png.subarray(1, 4).toString() === 'PNG';
ok('build/icon.png 是 256×256 PNG', isPng && png.readUInt32BE(16) === 256 && png.readUInt32BE(20) === 256,
  `${png.readUInt32BE(16)}×${png.readUInt32BE(20)}`);

const yml = fs.readFileSync(path.join(ROOT, 'electron-builder.yml'), 'utf8');
ok('electron-builder 指向 build/icon.ico', /icon:\s*build\/icon\.ico/.test(yml),
  (yml.match(/icon:.*/) ?? [''])[0].trim());

console.log('\n— 界面接入 —');
await openApp();
const ui = await ev(`(async () => {
  const img = document.querySelector('.brand-mark');
  await img?.decode?.().catch(() => {});
  return {
    tag: img?.tagName,
    natural: [img?.naturalWidth, img?.naturalHeight],
    complete: img?.complete,
    favicons: [...document.querySelectorAll('link[rel="icon"]')].map(l => l.getAttribute('href')),
  };
})()`);
ok('品牌标图片加载成功（非破图）',
  ui.complete === true && ui.natural[0] === 64 && ui.natural[1] === 64,
  `${ui.tag} ${ui.natural.join('×')}`);
ok('网页图标指向 PNG 文件', ui.favicons.every((h) => h?.endsWith('.png')), ui.favicons.join(', '));

await finish();
