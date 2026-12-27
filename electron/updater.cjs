/**
 * Luna 便携版更新器（主进程）。
 *
 * 数据源：GitHub Releases 的最新正式版。
 * 只负责「启动时自动检查一次 / 手动检查 → 下载 → 校验 → 解压到暂存目录 → 交更新助手安装」，
 * 退出后的目录替换、data / 缓存迁移与失败回滚由 update-helper.cjs 完成。
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { once } = require('node:events');
const { Readable } = require('node:stream');
const { spawn, execFile } = require('node:child_process');

const RELEASES_API = 'https://api.github.com/repos/Metalinsh/Luna/releases/latest';
const RELEASES_PAGE = 'https://github.com/Metalinsh/Luna/releases/latest';
const CHECK_DELAY_MS = 2200;

function parseSemver(value) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/i.exec(String(value ?? '').trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function compareSemver(a, b) {
  const pa = Array.isArray(a) ? a : parseSemver(a);
  const pb = Array.isArray(b) ? b : parseSemver(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

function runTar(tarExe, args) {
  return new Promise((resolve, reject) => {
    execFile(tarExe, args, { windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(`${err.message}${stderr ? `：${String(stderr).trim()}` : ''}`));
      } else resolve({ stdout, stderr });
    });
  });
}

/**
 * @param {object} deps Electron 对象与主进程辅助函数
 */
function initUpdater({ app, ipcMain, net, shell, log, getWindow, getDataDir, quitApp }) {
  const currentVersion = app.getVersion();
  const updatesDir = process.env.LUNA_UPDATE_DIR
    ? path.resolve(process.env.LUNA_UPDATE_DIR)
    : path.join(app.getPath('userData'), 'updates');
  const canInstall = Boolean(app.isPackaged || process.env.LUNA_UPDATE_ALLOW_DEV_INSTALL === '1');
  let releaseInfo = null;
  let active = false;
  let autoChecked = false;
  let checkedThisLaunch = false;
  let autoTimer = null;
  let state = {
    status: 'idle',
    currentVersion,
    canInstall,
    origin: null,
    error: null,
  };

  // 上一次退出更新后的结果（成功 / 已回滚 / 失败）。只把最近 10 分钟内的结果交给界面提示。
  try {
    const last = JSON.parse(fs.readFileSync(path.join(updatesDir, 'last-result.json'), 'utf8'));
    const age = Date.now() - Date.parse(last.at);
    if (Number.isFinite(age) && age >= 0 && age < 10 * 60 * 1000) state.lastResult = last;
  } catch { /* 没有更新历史 */ }

  function emit() {
    state.rev = (state.rev ?? 0) + 1;
    const win = getWindow();
    try {
      if (win && !win.isDestroyed()) win.webContents.send('update:state', { ...state });
    } catch { /* 窗口正在关闭 */ }
  }

  function patch(next) {
    state = { ...state, ...next };
    emit();
    return { ...state };
  }

  function readPrefs() {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(getDataDir(), 'config.json'), 'utf8'));
      return { checkOnStartup: raw?.update?.checkOnStartup !== false };
    } catch {
      return { checkOnStartup: true };
    }
  }

  async function checkForUpdate(origin = 'manual') {
    if (active || ['checking', 'downloading', 'verifying', 'extracting', 'installing'].includes(state.status)) {
      return { ...state };
    }
    active = true;
    checkedThisLaunch = true;
    patch({ status: 'checking', origin, error: null });
    try {
      const url = process.env.LUNA_UPDATE_URL || RELEASES_API;
      const res = await net.fetch(url, {
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': `Luna-Updater/${currentVersion}`,
          'X-GitHub-Api-Version': '2022-11-28',
        },
        signal: AbortSignal.timeout(25000),
      });
      if (!res.ok) throw new Error(`GitHub 返回 HTTP ${res.status}`);
      const release = await res.json();
      if (release?.draft || release?.prerelease) throw new Error('最新 Release 不是正式版本');
      const tag = String(release?.tag_name ?? '');
      const m = /^(?:Luna-)?v?(\d+\.\d+\.\d+)$/i.exec(tag);
      if (!m) throw new Error(`无法识别 Release 版本号：${tag || '(空)'}`);
      const latestVersion = m[1];
      if (compareSemver(latestVersion, currentVersion) <= 0) {
        releaseInfo = null;
        active = false;
        return patch({
          status: 'up-to-date', origin, latestVersion, releaseName: release.name ?? `Luna v${latestVersion}`,
          releaseUrl: release.html_url ?? RELEASES_PAGE, error: null,
        });
      }

      const assetName = `Luna_v${latestVersion}.zip`;
      const asset = (release.assets ?? []).find((a) => a?.name === assetName);
      if (!asset?.browser_download_url) throw new Error(`Release 中找不到更新包 ${assetName}`);
      const digestMatch = /^sha256:([0-9a-f]{64})$/i.exec(String(asset.digest ?? ''));
      if (!digestMatch) throw new Error('更新包缺少 SHA-256 校验信息，已拒绝自动更新');
      releaseInfo = {
        version: latestVersion,
        tag,
        name: release.name || `Luna v${latestVersion}`,
        notes: String(release.body ?? ''),
        url: release.html_url ?? `https://github.com/Metalinsh/Luna/releases/tag/${encodeURIComponent(tag)}`,
        publishedAt: release.published_at ?? null,
        asset: {
          name: assetName,
          url: asset.browser_download_url,
          size: Number(asset.size) || 0,
          sha256: digestMatch[1].toLowerCase(),
        },
      };
      active = false;
      return patch({
        status: 'available',
        origin,
        error: null,
        latestVersion,
        releaseName: releaseInfo.name,
        releaseNotes: releaseInfo.notes,
        releaseUrl: releaseInfo.url,
        publishedAt: releaseInfo.publishedAt,
        assetName,
        assetSize: releaseInfo.asset.size,
      });
    } catch (err) {
      releaseInfo = null;
      active = false;
      const message = err?.name === 'TimeoutError' || err?.name === 'AbortError'
        ? '连接 GitHub 超时，请检查网络或代理设置'
        : (err?.message ?? String(err));
      log('检查更新失败：', message);
      return patch({ status: 'error', origin, error: message });
    }
  }

  async function downloadAndInstall() {
    if (active || ['checking', 'downloading', 'verifying', 'extracting', 'installing'].includes(state.status)) {
      return { ...state };
    }
    if (!releaseInfo) {
      return patch({ status: 'error', origin: state.origin ?? 'manual', error: '没有可用的更新信息，请先检查更新' });
    }
    if (!canInstall) {
      return patch({
        status: 'error', origin: state.origin ?? 'manual',
        error: '当前是开发模式，不执行自动安装；请使用打包后的版本更新',
      });
    }

    active = true;
    const info = releaseInfo;
    const oldRoot = process.env.LUNA_UPDATE_INSTALL_ROOT
      ? path.resolve(process.env.LUNA_UPDATE_INSTALL_ROOT)
      : path.dirname(process.execPath);
    const installParent = path.dirname(oldRoot);
    const newRoot = path.join(installParent, `Luna_v${info.version}`);
    const stagingContainer = path.join(installParent, `.Luna_v${info.version}.luna-staging-${Date.now()}`);
    let partFile = null;
    let stagingCreated = false;

    patch({
      status: 'downloading', origin: state.origin ?? 'manual', error: null,
      latestVersion: info.version, releaseName: info.name, releaseNotes: info.notes, releaseUrl: info.url,
      assetName: info.asset.name, assetSize: info.asset.size, progress: 0, received: 0,
      installPath: newRoot,
    });

    try {
      if (fs.existsSync(newRoot)) {
        throw new Error(`目标目录已存在：${newRoot}。请先移走已有目录，或从 Release 页面手动更新`);
      }
      const tarExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
      if (!fs.existsSync(tarExe)) throw new Error('系统缺少 tar.exe，无法解压更新包，请手动更新');
      const downloadsDir = path.join(updatesDir, 'downloads');
      fs.mkdirSync(downloadsDir, { recursive: true });
      const zipFile = path.join(downloadsDir, info.asset.name);
      fs.rmSync(zipFile, { force: true });
      partFile = `${zipFile}.part`;
      fs.rmSync(partFile, { force: true });

      // 1) 下载并边下边算 SHA-256
      const res = await net.fetch(info.asset.url, {
        headers: { 'User-Agent': `Luna-Updater/${currentVersion}`, Accept: 'application/octet-stream' },
        signal: AbortSignal.timeout(20 * 60 * 1000),
      });
      if (!res.ok) throw new Error(`下载失败：GitHub 返回 HTTP ${res.status}`);
      if (!res.body) throw new Error('下载失败：响应没有内容');
      const ws = fs.createWriteStream(partFile, { flags: 'w' });
      const hash = crypto.createHash('sha256');
      let received = 0;
      let lastPercent = -1;
      let lastEmitAt = 0;
      try {
        for await (const chunk of Readable.fromWeb(res.body)) {
          const buf = Buffer.from(chunk);
          received += buf.length;
          hash.update(buf);
          if (!ws.write(buf)) await once(ws, 'drain');
          const now = Date.now();
          const percent = info.asset.size > 0
            ? Math.min(99, Math.floor((received / info.asset.size) * 100))
            : 0;
          if (percent !== lastPercent && (now - lastEmitAt >= 120 || percent === 99)) {
            lastPercent = percent;
            lastEmitAt = now;
            patch({ progress: percent, received });
          }
        }
        await new Promise((resolve, reject) => {
          ws.once('finish', resolve);
          ws.once('error', reject);
          ws.end();
        });
      } catch (err) {
        ws.destroy();
        throw err;
      }
      if (info.asset.size > 0 && received !== info.asset.size) {
        throw new Error(`下载大小不符（收到 ${received} 字节，应为 ${info.asset.size} 字节）`);
      }

      // 2) 校验摘要
      patch({ status: 'verifying', progress: 100, received });
      const actualHash = hash.digest('hex').toLowerCase();
      if (actualHash !== info.asset.sha256) {
        throw new Error('更新包 SHA-256 校验失败，文件可能损坏，已取消更新');
      }
      fs.renameSync(partFile, zipFile);
      partFile = null;

      // 3) 解出到安装目录同卷的暂存目录（保证最后可以原子改名）
      patch({ status: 'extracting' });
      fs.mkdirSync(stagingContainer);
      stagingCreated = true;
      await runTar(tarExe, ['-xf', zipFile, '-C', stagingContainer]);
      const extractedRoot = path.join(stagingContainer, `Luna_v${info.version}`);
      const extractedPkg = path.join(extractedRoot, 'resources', 'app', 'package.json');
      if (!fs.existsSync(path.join(extractedRoot, 'Luna.exe')) || !fs.existsSync(extractedPkg)) {
        throw new Error('更新包结构不正确，缺少 Luna.exe 或 resources/app/package.json');
      }
      let extractedVersion = '';
      try {
        extractedVersion = JSON.parse(fs.readFileSync(extractedPkg, 'utf8')).version;
      } catch { /* 下方统一报错 */ }
      if (extractedVersion !== info.version) {
        throw new Error(`更新包版本不符（包内为 ${extractedVersion || '未知'}，应为 ${info.version}）`);
      }

      // 4) 复制当前 exe 与更新助手到临时位置，让旧程序退出后由助手替换
      const helperDir = path.join(updatesDir, 'helpers', String(Date.now()));
      fs.mkdirSync(helperDir, { recursive: true });
      const helperExe = path.join(helperDir, 'luna-update-helper.exe');
      const helperScript = path.join(helperDir, 'update-helper.cjs');
      fs.copyFileSync(process.execPath, helperExe);
      fs.copyFileSync(path.join(__dirname, 'update-helper.cjs'), helperScript);
      // electron.exe 以 ELECTRON_RUN_AS_NODE 运行时仍需要同目录的 ICU 数据与 V8 启动快照；
      // 只复制 exe 会报 "Invalid file descriptor to ICU data" / "Error loading V8 startup snapshot file"。
      for (const name of ['icudtl.dat', 'v8_context_snapshot.bin', 'snapshot_blob.bin', 'resources.pak']) {
        const runtimeFile = path.join(path.dirname(process.execPath), name);
        if (fs.existsSync(runtimeFile)) fs.copyFileSync(runtimeFile, path.join(helperDir, name));
      }
      const logFile = path.join(updatesDir, 'logs', `install-${Date.now()}.log`);
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      const plan = {
        oldRoot,
        oldPid: process.pid,
        newRoot,
        stagingContainer,
        extractedRoot,
        updatesDir,
        fromVersion: currentVersion,
        toVersion: info.version,
        zipFile,
        helperDir,
        logFile,
      };
      const planFile = path.join(updatesDir, 'install-plan.json');
      writeJsonAtomic(planFile, plan);

      const child = spawn(helperExe, [helperScript, planFile], {
        cwd: helperDir,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      });
      child.on('error', (err) => log('启动更新助手失败：', err));
      child.unref();
      log('更新已下载并校验，准备退出安装：', info.version, '助手 PID=', child.pid);
      active = false;
      patch({ status: 'installing', progress: 100 });
      // 留一点时间把 installing 状态送到渲染进程
      setTimeout(() => { try { quitApp(); } catch (err) { log('退出以安装更新失败：', err); } }, 800);
      return { ...state };
    } catch (err) {
      active = false;
      if (partFile) { try { fs.rmSync(partFile, { force: true }); } catch { /* 忽略 */ } }
      if (stagingCreated) {
        try { fs.rmSync(stagingContainer, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* 忽略 */ }
      }
      const message = err?.name === 'TimeoutError' || err?.name === 'AbortError'
        ? '下载超时，请检查网络或代理设置后重试'
        : (err?.message ?? String(err));
      log('准备更新失败：', message);
      return patch({ status: 'error', error: message });
    }
  }

  function openReleasePage() {
    const url = releaseInfo?.url || state.releaseUrl || RELEASES_PAGE;
    if (!url.startsWith('https://github.com/Metalinsh/Luna/')) return;
    shell.openExternal(url).catch((err) => log('打开发布页失败：', err));
  }

  ipcMain.handle('update:get-state', () => ({ ...state }));
  ipcMain.handle('update:check', () => checkForUpdate('manual'));
  ipcMain.handle('update:download-and-install', () => downloadAndInstall());
  ipcMain.handle('update:open-release', () => { openReleasePage(); return { ok: true }; });

  /**
   * 页面加载完成通知：自动检查只在每次启动的第一次加载后安排一次。
   * 设置里关闭「启动时检查更新」后完全不发起网络请求；手动检查不受此开关影响。
   */
  function onWindowReady() {
    if (autoChecked) return;
    autoChecked = true;
    let prefs = { checkOnStartup: true };
    try { prefs = readPrefs(); } catch (err) { log('读取更新设置失败：', err); }
    if (!prefs.checkOnStartup) {
      log('启动时检查更新：已在设置中关闭');
      return;
    }
    autoTimer = setTimeout(() => {
      autoTimer = null;
      if (checkedThisLaunch) return;
      checkForUpdate('startup').catch((err) => log('自动检查更新异常：', err));
    }, CHECK_DELAY_MS);
    if (autoTimer.unref) autoTimer.unref();
  }

  // 启动后延迟清理历史临时助手（至少保留 10 分钟，避免影响正在运行的安装助手）
  setTimeout(() => {
    try {
      const helpersDir = path.join(updatesDir, 'helpers');
      if (!fs.existsSync(helpersDir)) return;
      for (const entry of fs.readdirSync(helpersDir)) {
        const full = path.join(helpersDir, entry);
        const st = fs.statSync(full);
        if (Date.now() - st.mtimeMs > 10 * 60 * 1000) {
          fs.rmSync(full, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
        }
      }
    } catch { /* 清理失败忽略 */ }
  }, 15000).unref?.();

  return { onWindowReady, checkForUpdate, downloadAndInstall, getState: () => ({ ...state }) };
}

module.exports = { initUpdater, parseSemver, compareSemver };
