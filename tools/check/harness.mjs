/**
 * 界面检查共用工具（v1.2.11 测试瘦身）。
 *
 * 以前 15 个脚本各自复制一份 Cdp / ok / sleep / shot / 连接逻辑，其中 4 个还各自
 * 启动 headless Edge。现在统一：
 *   · 只连运行器启动的 Electron（CDP 9360），不依赖 Edge；
 *   · ok() 计数、need() 只做前置条件（失败即中止，不计入通过数）；
 *   · 自动收集页面 JS 异常，finish() 时作为失败项报出，不再每个脚本手写一遍；
 *   · 截图默认关闭，run.mjs 传 --shots 或本脚本带 --shots 才落盘。
 *
 * 用法：
 *   import { ok, need, sleep, j, post, ev, cdp, openApp, finish } from './harness.mjs';
 *   await openApp();          // 连接主窗口 + reload + 等待就绪
 *   ok('标题正确', (await ev('document.title')) === 'Luna');
 *   await finish();           // 打印结果并按失败数退出
 */
import fs from 'node:fs';
import path from 'node:path';

export const API = process.env.LUNA_API || 'http://127.0.0.1:8799';
export const CDP = process.env.LUNA_CDP || 'http://127.0.0.1:9360';
export const SHOTS = path.join(process.cwd(), 'screenshots');

const SHOTS_ON = process.argv.includes('--shots') || process.env.LUNA_SHOTS === '1';

let pass = 0;
let failCount = 0;
const pageErrors = [];

export function ok(name, cond, extra = '') {
  if (cond) {
    pass += 1;
    console.log(`  PASS  ${name}${extra ? `  (${extra})` : ''}`);
  } else {
    failCount += 1;
    console.log(`  FAIL  ${name}${extra ? `  (${extra})` : ''}`);
  }
}

/** 前置条件：不满足直接中止，避免把「样本不存在」当成一条通过的断言。 */
/** 记录一次失败（不参与“断言条数”统计，供 catch 兜底使用）。 */
export function failCheck(name, extra = '') {
  failCount += 1;
  console.log(`  FAIL  ${name}${extra ? `  (${extra})` : ''}`);
}

export function need(name, cond, extra = '') {
  if (cond) return;
  console.error(`  FAIL（前置条件）${name}${extra ? `  (${extra})` : ''}`);
  process.exit(1);
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 调 Luna API，自动补 JSON 头；body 传对象时自动序列化。 */
export async function j(p, o = {}) {
  const init = { ...o };
  if (init.body && typeof init.body === 'object') {
    init.headers = { 'Content-Type': 'application/json', ...(init.headers || {}) };
    init.body = JSON.stringify(init.body);
  }
  const r = await fetch(API + p, init);
  return r.json();
}

export const post = (p, body) => j(p, { method: 'POST', body });

/* ------------------------------------------------------------ CDP 连接 */

let ws = null;
let seq = 0;
const pending = new Map();

export async function send(method, params = {}) {
  if (!ws) throw new Error('尚未连接 CDP（先 await openApp()）');
  seq += 1;
  const id = seq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`CDP 超时：${method}`));
    }, 30000);
    pending.set(id, (msg) => {
      clearTimeout(timer);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
    });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

export async function ev(expr, ms = 30000) {
  const r = await Promise.race([
    send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }),
    new Promise((_, rej) => setTimeout(() => rej(new Error('求值超时')), ms)),
  ]);
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? 'eval 失败');
  return r.result.value;
}

export async function shot(file) {
  if (!SHOTS_ON) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  const r = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(SHOTS, file), Buffer.from(r.data, 'base64'));
}

/** 供沿用 cdp.send / cdp.eval / cdp.shot 写法的脚本使用。 */
export const cdp = { send, eval: ev, shot };

/** 等待表达式为真（轮询），超时抛错。 */
export async function waitFor(expr, timeoutMs = 15000, stepMs = 200) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      if (await ev(expr)) return true;
    } catch { /* 页面还在加载 */ }
    await sleep(stepMs);
  }
  throw new Error(`等待超时：${expr}`);
}

function pickPage(list) {
  const pages = list.filter((t) => t.type === 'page' && /^https?:/.test(t.url ?? ''));
  return pages.find((t) => !t.url.includes('desktop-lyrics')) ?? pages[0] ?? null;
}

async function listPages() {
  const r = await fetch(`${CDP}/json/list`);
  return r.json();
}

/**
 * 连接运行器已经启动的 Electron 主窗口。
 *   reload  连接后是否刷新页面（默认 true，保证各区域从干净状态开始）
 *   settle  reload 后等待应用重新加载的毫秒数
 */
export async function openApp({ reload = true, settle = 3200 } = {}) {
  let page = null;
  for (let i = 0; i < 80; i += 1) {
    try {
      page = pickPage(await listPages());
      if (page?.webSocketDebuggerUrl) break;
    } catch { /* 实例尚未就绪 */ }
    await sleep(250);
  }
  if (!page) throw new Error(`连接不到 Electron 调试端口 ${CDP}（请用 run.mjs 启动）`);

  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params?.exceptionDetails;
      pageErrors.push(d?.exception?.description ?? d?.text ?? '未知 JS 异常');
      return;
    }
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  };
  await send('Page.enable');
  await send('Runtime.enable');
  if (reload) {
    await send('Page.reload', { ignoreCache: true });
    await sleep(settle);
  }
}

/** 连接另一个窗口（如桌面歌词），返回 { eval, close }。 */
export async function connectPage(match, { timeoutMs = 20000 } = {}) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const page = (await listPages()).find((t) => t.type === 'page' && match(t.url ?? ''));
    if (page?.webSocketDebuggerUrl) {
      const sock = new WebSocket(page.webSocketDebuggerUrl);
      await new Promise((resolve, reject) => { sock.onopen = resolve; sock.onerror = reject; });
      let n = 0;
      const waiting = new Map();
      sock.onmessage = (e) => {
        const msg = JSON.parse(e.data);
        if (msg.id && waiting.has(msg.id)) { waiting.get(msg.id)(msg); waiting.delete(msg.id); }
      };
      return {
        eval: (expression) => new Promise((resolve, reject) => {
          n += 1;
          const id = n;
          const timer = setTimeout(() => { waiting.delete(id); reject(new Error('求值超时（窗口可能已关闭）')); }, 20000);
          waiting.set(id, (msg) => {
            clearTimeout(timer);
            if (msg.error) reject(new Error(msg.error.message));
            else resolve(msg.result?.result?.value);
          });
          sock.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
        }),
        close: () => sock.close(),
      };
    }
    await sleep(250);
  }
  throw new Error('找不到目标窗口');
}

/** 打印结果并按失败数退出；页面 JS 异常自动算一条失败。 */
export async function finish() {
  if (pageErrors.length) {
    failCount += 1;
    console.log(`  FAIL  页面无 JS 报错  (${pageErrors.slice(0, 2).join(' | ')})`);
  }
  console.log(`\n结果：${pass} 通过 / ${failCount} 失败`);
  try { ws?.close(); } catch { /* 忽略 */ }
  process.exit(failCount ? 1 : 0);
}
