/**
 * 便携版更新助手：旧 Luna 完全退出后，在新版本目录完成用户数据 / 缓存迁移，替换旧目录并启动新版本。
 *
 * 运行方式：更新器把当前 Luna.exe 与这个脚本复制到临时目录，再用
 * ELECTRON_RUN_AS_NODE=1 启动副本执行，因此不会继续占用旧安装目录里的文件。
 * 只依赖 Node 内置模块，可在纯 Node 或 Electron-as-Node 下运行。
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const VERSION_DIR_RE = /^Luna_v\d+\.\d+\.\d+$/i;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

/** target 严格位于 root 之下时返回相对路径，否则返回 null */
function relativeInside(root, target) {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  if (!rel || rel === '.' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  return rel;
}

/** 从任意一个 Luna_vX.Y.Z 安装目录的路径里拆出安装根与根内相对路径 */
function splitVersionedPath(target) {
  const abs = path.resolve(target);
  const { root } = path.parse(abs);
  const parts = abs.slice(root.length).split(path.sep).filter(Boolean);
  const index = parts.findIndex((part) => VERSION_DIR_RE.test(part));
  if (index < 0) return null;
  return {
    versionRoot: path.join(root, ...parts.slice(0, index + 1)),
    rel: parts.slice(index + 1).join(path.sep),
  };
}

/**
 * 计算旧配置里的缓存目录在新版本里应该变成什么。
 *
 * 需要处理两类路径：
 *   1. 缓存目录位于「当前旧安装目录」内（包括用户自定义的子目录）；
 *   2. 之前手工复制 data 留下的旧版本引用（路径里带更早的 Luna_vX.Y.Z 段）。
 * 外部独立缓存目录（例如 D:\LunaCache）不含任何安装版本路径，保持原样不动。
 */
function computeCacheMigration(config, oldRoot, newRoot) {
  const oldAbs = path.resolve(oldRoot);
  const newAbs = path.resolve(newRoot);
  const archive = config && typeof config === 'object' && config.archive && typeof config.archive === 'object'
    ? config.archive : {};
  const rawDir = typeof archive.cacheDir === 'string' ? archive.cacheDir.trim() : '';

  let oldCache;
  let rel = null;
  if (rawDir) {
    oldCache = path.isAbsolute(rawDir) ? path.resolve(rawDir) : path.resolve(oldAbs, rawDir);
    rel = relativeInside(oldAbs, oldCache);
    if (!rel) {
      const versioned = splitVersionedPath(oldCache);
      if (versioned?.rel) rel = versioned.rel;
    }
  } else {
    // 没显式保存过 cacheDir 时，服务端默认是 <程序目录>/resources/app/luna_cache
    oldCache = path.join(oldAbs, 'resources', 'app', 'luna_cache');
    rel = path.join('resources', 'app', 'luna_cache');
  }

  if (!rel) return null;
  const newCache = path.join(newAbs, rel);
  if (newCache.toLowerCase() === oldCache.toLowerCase()) return null;
  return { oldCache, newCache, rel };
}

function rewriteCacheDir(config, migration) {
  if (!config || typeof config !== 'object' || !migration) return config;
  if (!config.archive || typeof config.archive !== 'object') config.archive = {};
  config.archive.cacheDir = migration.newCache;
  return config;
}

async function retryOp(label, fn, { attempts = 40, delay = 250 } = {}) {
  let lastError;
  for (let i = 0; i < attempts; i += 1) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      if (!['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY'].includes(err?.code) || i === attempts - 1) break;
      await sleep(delay);
    }
  }
  const wrapped = new Error(`${label}失败：${lastError?.message ?? lastError}`);
  wrapped.cause = lastError;
  wrapped.code = lastError?.code;
  throw wrapped;
}

function isProcessAlive(pid) {
  if (!Number.isInteger(Number(pid)) || Number(pid) <= 0) return false;
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

async function waitForProcessExit(pid, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true;
    await sleep(200);
  }
  return !isProcessAlive(pid);
}

/** 同卷目录改名（原子）；跨卷时回退为复制后删源 */
async function moveDirectory(source, destination, label = '移动目录') {
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  if (fs.existsSync(destination)) throw new Error(`${label}目标已存在：${destination}`);
  try {
    await retryOp(label, () => fs.promises.rename(source, destination), { attempts: 8, delay: 250 });
  } catch (err) {
    if (err?.code !== 'EXDEV') throw err;
    await fs.promises.cp(source, destination, { recursive: true, force: true });
    await fs.promises.rm(source, { recursive: true, force: true });
  }
}

function launchDetached(exePath, cwd) {
  // 助手自己是用 ELECTRON_RUN_AS_NODE=1 启动的纯 Node 进程；绝不能把这个变量传给新/旧 Luna，
  // 否则 Luna.exe 会以 Node 模式启动，main.cjs 里的 Electron app 为 undefined 后立即退出。
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.LUNA_UPDATE_ALLOW_DEV_INSTALL;
  const child = spawn(exePath, [], { cwd, detached: true, stdio: 'ignore', windowsHide: false, env });
  child.on('error', () => { /* spawn 失败时 pid 为空，由调用方按「启动后退出」处理并回滚 */ });
  child.unref();
  return child;
}

/**
 * 执行安装计划。失败时尽量恢复旧目录 / 旧缓存 / 旧配置，并重新启动旧版本。
 * @returns {Promise<{status:'success'|'rolled-back'|'failed', backupRoot?:string|null, error?:string}>}
 */
async function applyUpdate(plan, log = () => {}, hooks = {}) {
  // hooks 仅用于自动化验证时替换「启动进程 / 判断存活 / 等待秒数」，正常更新不传
  const launch = typeof hooks.launch === 'function' ? hooks.launch : launchDetached;
  const alive = typeof hooks.isAlive === 'function' ? hooks.isAlive : isProcessAlive;
  const settleMs = Number.isFinite(hooks.settleMs) ? hooks.settleMs : 3000;
  const oldRoot = path.resolve(plan.oldRoot);
  const newRoot = path.resolve(plan.newRoot);
  const extractedRoot = path.resolve(plan.extractedRoot);
  const updatesDir = path.resolve(plan.updatesDir);
  const resultPath = path.join(updatesDir, 'last-result.json');
  const oldExe = path.join(oldRoot, 'Luna.exe');
  const newExe = path.join(newRoot, 'Luna.exe');
  const backupRoot = path.join(path.dirname(oldRoot), `.${path.basename(oldRoot)}.luna-backup-${Date.now()}`);

  const writeResult = (status, extra = {}) => {
    try {
      writeJsonAtomic(resultPath, {
        status,
        fromVersion: plan.fromVersion,
        toVersion: plan.toVersion,
        at: new Date().toISOString(),
        oldRoot,
        newRoot,
        ...extra,
      });
    } catch (err) {
      log('写入更新结果失败：', err?.stack ?? err);
    }
  };

  let cacheMoved = false;
  let cacheSource = null;
  let cacheStagingDest = null;
  let cacheRel = null;
  let newRenamed = false;
  let oldRenamed = false;

  try {
    // 1) 等旧进程完全退出（主进程退出后渲染进程 / 文件句柄还需要一点时间）
    if (!(await waitForProcessExit(plan.oldPid))) {
      throw new Error('等待旧版本 Luna 退出超时，已取消更新');
    }
    await sleep(600);

    if (!fs.existsSync(oldExe)) throw new Error(`找不到旧版本程序：${oldExe}`);
    if (!fs.existsSync(path.join(extractedRoot, 'Luna.exe'))) {
      throw new Error(`找不到新版本程序：${path.join(extractedRoot, 'Luna.exe')}`);
    }
    if (newRoot.toLowerCase() === oldRoot.toLowerCase()) throw new Error('新旧安装目录相同，拒绝覆盖更新');
    if (fs.existsSync(newRoot)) throw new Error(`新版本目录已存在：${newRoot}。为避免覆盖已有文件，已取消自动更新`);

    // 2) 用旧 data 替换更新包里的全新空 data（旧目录保持原样，便于失败回滚）
    const oldData = path.join(oldRoot, 'data');
    const newData = path.join(extractedRoot, 'data');
    let rawConfig = null;
    let configExisted = false;
    if (fs.existsSync(oldData)) {
      await retryOp('复制用户数据', async () => {
        await fs.promises.rm(newData, { recursive: true, force: true });
        await fs.promises.cp(oldData, newData, { recursive: true, force: true });
      }, { attempts: 6, delay: 400 });
      const configPath = path.join(newData, 'config.json');
      if (fs.existsSync(configPath)) {
        try {
          rawConfig = JSON.parse(await fs.promises.readFile(configPath, 'utf8'));
          configExisted = true;
        } catch (err) {
          log('旧 config.json 解析失败，将保持原文件不变：', err.message);
        }
      }
    }

    // 3) 迁移缓存路径（只在 data 的新副本里重写 config，旧 data 不动）
    if (configExisted && rawConfig) {
      const migration = computeCacheMigration(rawConfig, oldRoot, newRoot);
      if (migration) {
        cacheSource = migration.oldCache;
        cacheRel = migration.rel;
        rewriteCacheDir(rawConfig, migration);
        await fs.promises.writeFile(
          path.join(newData, 'config.json'), JSON.stringify(rawConfig, null, 2), 'utf8',
        );
        log('缓存路径迁移：', migration.oldCache, '→', migration.newCache);
        // 缓存目录在旧安装目录内，或引用了更早的 Luna_vX.Y.Z 安装目录时，一并搬到新目录
        if (fs.existsSync(cacheSource)) {
          cacheStagingDest = path.join(extractedRoot, cacheRel);
          await moveDirectory(cacheSource, cacheStagingDest, '迁移缓存目录');
          cacheMoved = true;
          log('已迁移缓存目录：', cacheSource, '→', cacheStagingDest);
        } else {
          log('旧缓存目录不存在，只修正配置路径：', cacheSource);
        }
      }
    } else if (!configExisted) {
      // 没有 config.json 时新版本会按默认路径找新目录；把旧默认缓存搬过去即可
      const migration = computeCacheMigration({}, oldRoot, newRoot);
      if (migration && fs.existsSync(migration.oldCache)) {
        cacheSource = migration.oldCache;
        cacheRel = migration.rel;
        cacheStagingDest = path.join(extractedRoot, cacheRel);
        await moveDirectory(cacheSource, cacheStagingDest, '迁移默认缓存目录');
        cacheMoved = true;
      }
    }

    // 4) 暂存目录 → 新版本目录；旧版本目录改名为备份
    await retryOp('落位新版本目录', () => fs.promises.rename(extractedRoot, newRoot), { attempts: 10, delay: 250 });
    newRenamed = true;
    await retryOp('备份旧版本目录', () => fs.promises.rename(oldRoot, backupRoot), { attempts: 20, delay: 250 });
    oldRenamed = true;

    // 5) 启动新版本并确认没有立即退出
    const child = launch(newExe, newRoot);
    log('已启动新版本，PID=', child.pid);
    await sleep(settleMs);
    if (!alive(child.pid)) throw new Error('新版本启动后立即退出');

    writeResult('success', { backupRoot });
    // 成功后清理安装包 / 暂存容器 / 旧目录备份（失败不影响已完成的更新）
    for (const [label, target] of [
      ['安装包', plan.zipFile],
      ['暂存目录', plan.stagingContainer],
      ['旧版本备份', backupRoot],
    ]) {
      if (!target || !fs.existsSync(target)) continue;
      try {
        fs.rmSync(target, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 });
        log('已清理', label, target);
      } catch (err) {
        log(`清理${label}失败（下次启动可再清理）：`, err.message);
      }
    }
    return { status: 'success', backupRoot: null };
  } catch (err) {
    log('更新失败，开始回滚：', err?.stack ?? err);
    const rollbackErrors = [];
    // 先撤掉刚落位的新版本目录，再恢复旧目录名字
    if (newRenamed) {
      try {
        await retryOp('撤回新版本目录', () => fs.promises.rename(newRoot, extractedRoot), { attempts: 12, delay: 250 });
        newRenamed = false;
      } catch (rollbackErr) {
        rollbackErrors.push(`撤回新版本目录：${rollbackErr.message}`);
      }
    }
    if (oldRenamed) {
      try {
        await retryOp('恢复旧版本目录', () => fs.promises.rename(backupRoot, oldRoot), { attempts: 20, delay: 250 });
        oldRenamed = false;
      } catch (rollbackErr) {
        rollbackErrors.push(`恢复旧版本目录：${rollbackErr.message}`);
      }
    }
    if (cacheMoved && cacheSource && cacheRel) {
      const liveCache = newRenamed ? path.join(newRoot, cacheRel) : path.join(extractedRoot, cacheRel);
      try {
        if (fs.existsSync(liveCache)) {
          if (fs.existsSync(cacheSource)) throw new Error('旧缓存路径已存在，无法放回');
          await moveDirectory(liveCache, cacheSource, '恢复缓存目录');
        }
      } catch (rollbackErr) {
        rollbackErrors.push(`恢复缓存目录：${rollbackErr.message}`);
      }
    }
    try {
      if (fs.existsSync(oldExe)) launch(oldExe, oldRoot);
    } catch (launchErr) {
      rollbackErrors.push(`重新启动旧版本：${launchErr.message}`);
    }
    const status = rollbackErrors.length ? 'failed' : 'rolled-back';
    writeResult(status, { error: err?.message ?? String(err), rollbackErrors });
    if (rollbackErrors.length === 0 && plan.stagingContainer && !newRenamed) {
      try { fs.rmSync(plan.stagingContainer, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 }); } catch { /* 残留可由用户手动清理 */ }
    }
    return { status, error: err?.message ?? String(err), rollbackErrors };
  }
}

async function main() {
  const planPath = process.argv[2];
  if (!planPath) process.exit(2);
  const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
  const logFile = plan.logFile || path.join(plan.updatesDir, 'update-helper.log');
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const log = (...args) => {
    const line = `[${new Date().toISOString()}] ${args.map((a) => (a instanceof Error ? a.stack ?? a.message : typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}\n`;
    try { fs.appendFileSync(logFile, line, 'utf8'); } catch { /* 忽略日志失败 */ }
  };
  log('更新助手启动', plan);
  const result = await applyUpdate(plan, log);
  log('更新助手结束', result);
  // 成功后下一轮启动已经发生；助手退出后由其自身清理临时 exe / 脚本目录（不阻塞当前退出）
  try {
    const helperDir = plan.helperDir ? path.resolve(plan.helperDir) : null;
    const updatesRoot = path.resolve(plan.updatesDir);
    if (helperDir && helperDir.startsWith(`${updatesRoot}${path.sep}`) && fs.existsSync(helperDir)) {
      const cmdExe = process.env.ComSpec || 'cmd.exe';
      const cleanup = spawn(cmdExe, ['/d', '/s', '/c', `ping -n 5 127.0.0.1 >nul & rmdir /s /q "${helperDir}"`], {
        detached: true, stdio: 'ignore', windowsHide: true,
      });
      cleanup.on('error', () => {});
      cleanup.unref();
    }
  } catch { /* 下次启动时更新器还会清理过期的助手目录 */ }
  process.exitCode = result.status === 'success' ? 0 : 1;
}

if (require.main === module) {
  main().catch((err) => { process.exitCode = 1; });
}

module.exports = {
  computeCacheMigration,
  rewriteCacheDir,
  relativeInside,
  splitVersionedPath,
  applyUpdate,
  writeJsonAtomic,
};
