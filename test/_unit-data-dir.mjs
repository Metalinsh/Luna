/**
 * 纯函数单测的隔离数据目录。
 *
 * `server/scanner.mjs` 会连带 import `server/db.mjs`；如果测试没设 LAM_DATA_DIR，
 * 它会打开真实的 data/library.db。发布流程里 Electron 正在运行，就会撞上
 * 「database is locked」。这个副作用模块必须在 scanner 之前 import。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

if (!process.env.LAM_DATA_DIR) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lam-unit-pure-'));
  process.env.LAM_DATA_DIR = dir;
  process.on('exit', () => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  });
}
