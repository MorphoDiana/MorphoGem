import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { app, utilityProcess, BaseWindow, WebContentsView, Menu, session, ipcMain, shell, clipboard, dialog, Notification } from 'electron';
import electronUpdaterPkg from 'electron-updater';
import { createProjectLibraries, projectSessionFile } from './project-storage.mjs';

const { autoUpdater } = electronUpdaterPkg;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
let piHost;
const isSmokeTest = process.argv.includes('--smoke-test');

import { loginTripoViaExternalBrowser } from './tripo-external-login.mjs';
import {
  computeViewLayout,
  boundsEqual,
  shouldSuspendTripo,
  buildSetTripoRafPausedScript,
} from './view-lifecycle.mjs';

if (process.platform === 'win32') {
  app.setAppUserModelId('ai.morphogem.desktop');
}
process.env.PYTHONUTF8 = '1';
process.env.PYTHONIOENCODING = 'utf-8';

function resolvePaths() {
  if (app.isPackaged) {
    const installRoot = process.env.MORPHOGEM_SUITE_ROOT
      ? path.resolve(process.env.MORPHOGEM_SUITE_ROOT)
      : path.dirname(process.execPath);

    const appCoreCandidates = [
      process.env.MORPHOGEM_APP_CORE,
      path.join(process.resourcesPath, 'app-core'),
      path.join(installRoot, 'app-core'),
    ].filter(Boolean);
    const appCoreDir = appCoreCandidates.find(d => fsSync.existsSync(path.join(d, 'server.mjs')))
      || path.join(process.resourcesPath, 'app-core');

    const userDataRoot = process.env.MORPHOGEM_WORKSPACE_DIR
      ? path.resolve(process.env.MORPHOGEM_WORKSPACE_DIR)
      : path.join(installRoot, 'userdata');

    const defaultDownloads = process.env.MORPHOGEM_DOWNLOADS_DIR
      ? path.resolve(process.env.MORPHOGEM_DOWNLOADS_DIR)
      : path.join(installRoot, 'Exports');

    return {
      installRoot,
      appCoreDir,
      toolsDir: process.env.MORPHOGEM_TOOLS_DIR || path.join(installRoot, 'tools'),
      userDataRoot,
      chromiumDir: path.join(userDataRoot, 'chromium'),
      projectsDir: path.join(installRoot, 'Projects'),
      modsDir: process.env.MORPHOGEM_MODS_DIR || path.join(installRoot, 'Mods'),
      localDir: path.join(userDataRoot, 'local'),
      tripoStagingDir: path.join(userDataRoot, 'tripo-staging'),
      defaultUserDownloadsDir: defaultDownloads,
      settingsFile: path.join(userDataRoot, 'desktop-settings.json'),
    };
  }

  // Source / dev mode (`MorphoGem/desktop`)
  const appCoreDir = path.resolve(__dirname, '..');
  const suiteRoot = path.resolve(appCoreDir, '..');
  const userDataRoot = process.env.MORPHOGEM_WORKSPACE_DIR
    ? path.resolve(process.env.MORPHOGEM_WORKSPACE_DIR)
    : path.join(suiteRoot, 'userdata');
  const existingProjects = path.join(appCoreDir, 'projects');
  const existingLocal = path.join(appCoreDir, 'local');
  const resolvedLocalDir = fsSync.existsSync(existingLocal) ? existingLocal : path.join(userDataRoot, 'local');

  return {
    installRoot: appCoreDir,
    appCoreDir,
    toolsDir: path.join(suiteRoot, 'tools'),
    userDataRoot,
    chromiumDir: path.join(userDataRoot, 'chromium'),
    projectsDir: fsSync.existsSync(existingProjects) ? existingProjects : path.join(appCoreDir, 'Projects'),
    modsDir: process.env.MORPHOGEM_MODS_DIR || path.join(appCoreDir, 'Mods'),
    localDir: resolvedLocalDir,
    tripoStagingDir: path.join(userDataRoot, 'tripo-staging'),
    defaultUserDownloadsDir: process.env.MORPHOGEM_DOWNLOADS_DIR
      ? path.resolve(process.env.MORPHOGEM_DOWNLOADS_DIR)
      : path.join(appCoreDir, 'Exports'),
    settingsFile: path.join(resolvedLocalDir, 'desktop-settings.json'),
  };
}

const paths = resolvePaths();
if (isSmokeTest) {
  const smokeTmp = path.join(paths.userDataRoot, '.smoke-' + process.pid);
  paths.chromiumDir = path.join(smokeTmp, 'chromium');
  paths.projectsDir = path.join(smokeTmp, 'Projects');
  paths.localDir = path.join(smokeTmp, 'local');
  paths.tripoStagingDir = path.join(smokeTmp, 'staging');
  paths.settingsFile = path.join(smokeTmp, 'desktop-settings.json');
}
for (const dir of [paths.userDataRoot, paths.chromiumDir, paths.modsDir, paths.localDir, paths.tripoStagingDir]) {
  fsSync.mkdirSync(dir, { recursive: true });
}

// Seed helpful README inside <InstallDir>/Mods
const modsReadmeFile = path.join(paths.modsDir, 'README-如何安装与制作Mod.txt');
if (!fsSync.existsSync(modsReadmeFile)) {
  try {
    fsSync.writeFileSync(
      modsReadmeFile,
      [
        'MorphoGem 社区节点与模板 Mod 目录',
        '===================================',
        '1. 安装他人分享的 Mod：',
        '   将 .mgmod 文件或包含 manifest.json 的 Mod 文件夹直接放入本目录，',
        '   然后在 MorphoGem 画布工具栏点击「🧩 Mod」->「热重载扫描」即可启用！',
        '',
        '2. 制作并分享自己的 Mod：',
        '   在 MorphoGem 画布工具栏点击「🧩 Mod」->「打包制作我的 Mod」，',
        '   即可将你的节点拓扑、专属分支与 AI 拆图心得一键导出为单个 .mgmod 文件分享给他人。',
        '',
        '3. 客户端升级与卸载保护：',
        '   通过 GitHub Release 升级或卸载客户端时，Projects、Exports、Mods 与 userdata 目录均会自动保留，不会丢失数据。',
      ].join('\r\n'),
      'utf8'
    );
  } catch {
    // ignore
  }
}

function loadDesktopSettingsSync() {
  try {
    return JSON.parse(fsSync.readFileSync(paths.settingsFile, 'utf8'));
  } catch {
    return {};
  }
}

async function saveDesktopSettings(patch) {
  // The workbench writes engine settings to this same file.
  desktopSettings = await jobsModRef.writeSystemSettings(patch);
  return desktopSettings;
}

let desktopSettings = loadDesktopSettingsSync();
let userDownloadsDir = desktopSettings.userDownloadsDir
  ? path.resolve(desktopSettings.userDownloadsDir)
  : paths.defaultUserDownloadsDir;
fsSync.mkdirSync(userDownloadsDir, { recursive: true });

// Acquire the instance lock before touching temporary files owned by a live instance.
app.setPath('userData', paths.chromiumDir);
if (!isSmokeTest && !app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

const projectsOverride = !isSmokeTest && process.env.MORPHOGEM_PROJECTS_ROOT;
const defaultProjectsDir = path.resolve(paths.projectsDir);
const protectedDirs = [paths.chromiumDir, paths.tripoStagingDir, paths.localDir];
if (app.isPackaged) protectedDirs.push(process.resourcesPath, path.join(paths.installRoot, 'locales'));
let libraries = createProjectLibraries({defaultDir:defaultProjectsDir, settings:desktopSettings, protectedDirs, override:projectsOverride});
const projectsError = libraries.error;
paths.projectsDir = libraries.directory;
const librarySession = library => projectSessionFile(paths.localDir, library.directory, defaultProjectsDir);
let changingLibrary = false;

// Clean up any leftover temp files in tripoStagingDir on startup
try {
  for (const name of fsSync.readdirSync(paths.tripoStagingDir)) {
    fsSync.rmSync(path.join(paths.tripoStagingDir, name), { recursive: true, force: true });
  }
} catch {
  // ignore
}

// Configure internal loopback CDP BEFORE app.whenReady()
app.commandLine.appendSwitch('remote-debugging-address', '127.0.0.1');
app.commandLine.appendSwitch('remote-debugging-port', process.env.MORPHOGEM_INTERNAL_CDP_PORT || '0');
app.commandLine.appendSwitch('disable-blink-features', 'AutomationControlled');
app.commandLine.appendSwitch('disable-features', 'FedCm,FedCmAutoSignin,FedCmIdpSigninStatus');

const TOOLBAR_HEIGHT = 34;
const TRIPO_START_URL = 'https://studio.tripo3d.ai/workspace/generate';
const GITHUB_RELEASES_API = 'https://api.github.com/repos/MorphoDiana/MorphoGem/releases/latest';
const GITHUB_LATEST_DOWNLOAD_BASE = 'https://github.com/MorphoDiana/MorphoGem/releases/latest/download';

const chromeFullVer = process.versions.chrome || '134.0.6998.89';
const chromeMajorVer = chromeFullVer.split('.')[0];
const CLEAN_CHROME_UA = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeFullVer} Safari/537.36`;

function isGoogleAuthPopupUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return ['accounts.google.com', 'oauth2.googleapis.com', 'accounts.youtube.com'].some(
      h => u.hostname === h || u.hostname.endsWith('.' + h)
    );
  } catch {
    return false;
  }
}

let win = null;
let toolbarView = null;
let workbenchView = null;
let tripoView = null;
let workbenchSrv = null;
let tripoDaemon = null;
let jobsModRef = null;
let agyModRef = null;
let statusPollTimer = null;
let updateRecheckTimer = null;
let savedNoticeTimer = null;
let googleHintTimer = null;

const uiState = {
  appVersion: app.getVersion(),
  activeTab: 'workbench', // 'workbench' | 'tripo'
  workbenchUrl: '',
  projectsDir: paths.projectsDir,
  projectLibraries: libraries.state,
  locale: desktopSettings.locale || '',
  modsDir: paths.modsDir,
  userDownloadsDir,
  blenderFound: false,
  blenderPath: null,
  agyFound: false,
  agyPath: null,
  tripoReady: false,
  tripoCredits: null,
  tripoBlocked: null, // null | 'AUTH_REQUIRED' | 'CAPTCHA_OR_CHALLENGE'
  // Set when a session previously existed but the server no longer accepts it.
  // Lets the UI say "session expired, sign in again" instead of showing the
  // same thing as a first-time sign-out.
  tripoSessionExpired: false,
  googleAuthHint: false,
  tripoActivity: { active: false, label: '' },
  download: { active: false, filename: '', received: 0, total: 0 },
  lastSavedDownload: null, // { filename, fullPath }
  update: { status: 'idle', version: null, percent: 0, message: '' },
};

let lastPushedUiStateJson = '';

function pushUiState({ force = false } = {}) {
  const serialized = JSON.stringify(uiState);
  if (!force && serialized === lastPushedUiStateJson) return;
  lastPushedUiStateJson = serialized;
  for (const v of [toolbarView, workbenchView]) {
    if (v && !v.webContents.isDestroyed()) {
      v.webContents.send('desktop:state', uiState);
    }
  }
}

const lastViewBounds = new WeakMap();
const lastViewVisible = new WeakMap();
const relayoutTimers = new Set();
let tabFocusImmediate = null;

function applyViewLayout(view, cfg) {
  if (!view || !cfg) return;
  const prevVisible = lastViewVisible.get(view);
  if (typeof view.setVisible === 'function' && prevVisible !== cfg.visible) {
    view.setVisible(cfg.visible);
    lastViewVisible.set(view, cfg.visible);
  }
  const prevBounds = lastViewBounds.get(view);
  if (!boundsEqual(prevBounds, cfg.bounds)) {
    view.setBounds(cfg.bounds);
    lastViewBounds.set(view, { ...cfg.bounds });
  }
}

function layoutViews() {
  if (!win || win.isDestroyed()) return;
  if (typeof win.isMinimized === 'function' && win.isMinimized()) return;

  const contentSize = typeof win.getContentSize === 'function' ? win.getContentSize() : [0, 0];
  const bounds = win.getContentBounds();
  const w = Math.max(contentSize[0] || 0, bounds.width || 0);
  const h = Math.max(contentSize[1] || 0, bounds.height || 0);

  // Ignore transient 0x0 or tiny bounds emitted during Windows taskbar minimize/restore DWM animations
  if (w < 400 || h < 300) return;

  const layout = computeViewLayout({
    width: w,
    height: h,
    toolbarHeight: TOOLBAR_HEIGHT,
    activeTab: uiState.activeTab,
  });
  applyViewLayout(toolbarView, layout.toolbar);
  applyViewLayout(workbenchView, layout.workbench);
  applyViewLayout(tripoView, layout.tripo);
}

function clearRelayoutTimers() {
  for (const t of relayoutTimers) clearTimeout(t);
  relayoutTimers.clear();
}

function scheduleRelayout() {
  clearRelayoutTimers();
  layoutViews();
  for (const delay of [60, 220]) {
    const t = setTimeout(() => {
      relayoutTimers.delete(t);
      layoutViews();
    }, delay);
    relayoutTimers.add(t);
  }
}

let tripoRpcBusy = false;
let tripoSuspendTimer = null;
let lastTripoThrottled = null;
let lastTripoRafPaused = null;

function syncTripoSuspensionState({ immediate = false } = {}) {
  if (!tripoView || tripoView.webContents.isDestroyed()) return;
  const wc = tripoView.webContents;
  const wantSuspend = shouldSuspendTripo({
    activeTab: uiState.activeTab,
    tripoRpcBusy,
    tripoActivityActive: Boolean(uiState.tripoActivity?.active),
    tripoLoading: wc.isLoading(),
  });

  if (!wantSuspend) {
    if (tripoSuspendTimer) {
      clearTimeout(tripoSuspendTimer);
      tripoSuspendTimer = null;
    }
    if (lastTripoThrottled !== false) {
      wc.setBackgroundThrottling?.(false);
      lastTripoThrottled = false;
    }
    if (lastTripoRafPaused !== false) {
      lastTripoRafPaused = false;
      void wc.executeJavaScript(buildSetTripoRafPausedScript(false), false).catch(() => {
        lastTripoRafPaused = null;
      });
    }
    return;
  }

  const applySuspendNow = () => {
    if (!tripoView || tripoView.webContents.isDestroyed()) return;
    if (
      !shouldSuspendTripo({
        activeTab: uiState.activeTab,
        tripoRpcBusy,
        tripoActivityActive: Boolean(uiState.tripoActivity?.active),
        tripoLoading: wc.isLoading(),
      })
    ) {
      return;
    }
    if (lastTripoThrottled !== true) {
      wc.setBackgroundThrottling?.(true);
      lastTripoThrottled = true;
    }
    if (lastTripoRafPaused !== true) {
      lastTripoRafPaused = true;
      void wc.executeJavaScript(buildSetTripoRafPausedScript(true), false).catch(() => {
        lastTripoRafPaused = null;
      });
    }
  };

  if (immediate) {
    if (tripoSuspendTimer) {
      clearTimeout(tripoSuspendTimer);
      tripoSuspendTimer = null;
    }
    applySuspendNow();
  } else if (!tripoSuspendTimer) {
    tripoSuspendTimer = setTimeout(() => {
      tripoSuspendTimer = null;
      applySuspendNow();
    }, 1500);
  }
}

function setActiveTab(tab) {
  if (tab !== 'workbench' && tab !== 'tripo') return;
  uiState.activeTab = tab;
  if (win && !win.isDestroyed() && workbenchView && tripoView && toolbarView) {
    if (tab === 'workbench') {
      syncTripoSuspensionState({ immediate: true });
      if (!workbenchView.webContents.isDestroyed()) {
        workbenchView.webContents.setBackgroundThrottling?.(false);
      }
    } else {
      syncTripoSuspensionState({ immediate: true });
      if (!workbenchView.webContents.isDestroyed()) {
        workbenchView.webContents.setBackgroundThrottling?.(true);
      }
    }

    // Keep child views permanently attached and toggle visibility/bounds without
    // tearing down DirectComposition child surfaces on Windows.
    layoutViews();

    if (tabFocusImmediate) {
      clearImmediate(tabFocusImmediate);
      tabFocusImmediate = null;
    }
    const targetTab = tab;
    tabFocusImmediate = setImmediate(() => {
      tabFocusImmediate = null;
      if (!win || win.isDestroyed() || uiState.activeTab !== targetTab) return;
      const activeView = targetTab === 'tripo' ? tripoView : workbenchView;
      if (activeView && !activeView.webContents.isDestroyed()) {
        activeView.webContents.focus();
      }
    });
  }
  pushUiState();
}

let pendingCliMgemPath = null;

async function handleCliFileArgs(argv = []) {
  for (const arg of argv.slice(1)) {
    if (!arg || arg.startsWith('-')) continue;
    if (/\.mgmod$/i.test(arg)) {
      try {
        const src = path.resolve(arg);
        if (fsSync.existsSync(src)) {
          const dest = path.join(paths.modsDir, path.basename(src));
          await fs.copyFile(src, dest);
          if (workbenchView && !workbenchView.webContents.isDestroyed()) {
            workbenchView.webContents.reload();
          }
        }
      } catch {
        // ignore
      }
    } else if (/\.mgem$/i.test(arg)) {
      try {
        const src = path.resolve(arg);
        if (fsSync.existsSync(src)) {
          if (workbenchSrv?.url) {
            const target = workbenchSrv;
            const buf = await fs.readFile(src);
            if (target !== workbenchSrv || changingLibrary) {
              await dialog.showMessageBox(win, {message: uiState.locale === 'en'
                ? 'The project folder changed. Open the file again.' : '工程目录正在切换，请稍后重新打开文件。'});
              continue;
            }
            const opened = await fetch(`${target.url}/api/session/open`, {
              method: 'POST',
              headers: { host: new URL(target.url).host },
              body: buf,
            });
            if (opened.ok && target === workbenchSrv && workbenchView && !workbenchView.webContents.isDestroyed()) {
              workbenchView.webContents.reload();
            }
          } else {
            pendingCliMgemPath = src;
          }
        }
      } catch {
        // ignore
      }
    }
  }
}

function compareSemver(a, b) {
  function parse(version) {
    const match = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\da-z-]+(?:\.[\da-z-]+)*))?(?:\+[\da-z-]+(?:\.[\da-z-]+)*)?$/i.exec(String(version).trim());
    const pre = match?.[4]?.split('.') || [];
    if (!match || pre.some(id => /^0\d+$/.test(id))) return null;
    return { core: match.slice(1, 4), pre };
  }
  function compareId(x, y) {
    if (x === y) return 0;
    const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
    if (nx !== ny) return nx ? -1 : 1;
    if (nx && x.length !== y.length) return x.length > y.length ? 1 : -1;
    return x > y ? 1 : -1;
  }
  const left = parse(a), right = parse(b);
  if (!left || !right) return NaN; // Invalid metadata must not trigger a download.
  for (let i = 0; i < 3; i++) {
    const order = compareId(left.core[i], right.core[i]);
    if (order) return order;
  }
  const x = left.pre, y = right.pre;
  if (!x.length || !y.length) return Math.sign(y.length - x.length);
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const order = compareId(x[i], y[i]);
    if (order) return order;
  }
  return Math.sign(x.length - y.length);
}

function hasPackagedUpdateConfig() {
  return app.isPackaged && fsSync.existsSync(path.join(process.resourcesPath, 'app-update.yml'));
}

let manualAutoDownloadPending = false;
let installPending = false;

async function downloadFreshUpdate(minimumVersion) {
  manualAutoDownloadPending = false;
  try {
    const fresh = await autoUpdater.checkForUpdates();
    if (!fresh?.isUpdateAvailable || (minimumVersion && !(compareSemver(fresh.updateInfo?.version, minimumVersion) >= 0))) {
      throw new Error('Update metadata changed');
    }
    await autoUpdater.downloadUpdate();
    return uiState.update.status === 'downloaded';
  } catch {
    uiState.update = { status: 'error', version: null, percent: 0, message: '更新检查或下载失败，请重试。当前服务未停止。' };
    pushUiState();
    return false;
  }
}

function setupAutoUpdater() {
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.disableWebInstaller = true;
  autoUpdater.requestHeaders = { 'Cache-Control': 'no-cache', 'Pragma': 'no-cache' };

  // Point directly at GitHub's `releases/latest/download` CDN feed instead of `api.github.com` / `releases.atom`
  // so shared office NAT IPs never hit the 60 req/hr GitHub REST API rate limit and always jump straight to latest!
  if (hasPackagedUpdateConfig()) {
    autoUpdater.setFeedURL({
      provider: 'generic',
      url: GITHUB_LATEST_DOWNLOAD_BASE,
    });
  }

  autoUpdater.on('checking-for-update', () => {
    uiState.update = { status: 'checking', version: null, percent: 0, message: '' };
    pushUiState();
  });

  autoUpdater.on('update-available', (info) => {
    const shouldAutoStart = manualAutoDownloadPending;
    manualAutoDownloadPending = false;
    uiState.update = { status: 'available', version: info?.version || '', percent: 0, message: '' };
    pushUiState();
    if (shouldAutoStart && hasPackagedUpdateConfig()) {
      void autoUpdater.downloadUpdate().catch(() => {});
    }
  });

  autoUpdater.on('update-not-available', () => {
    manualAutoDownloadPending = false;
    uiState.update = { status: 'up-to-date', version: app.getVersion(), percent: 100, message: '' };
    pushUiState();
  });

  autoUpdater.on('download-progress', (prog) => {
    uiState.update = {
      status: 'downloading',
      version: uiState.update.version,
      percent: prog?.percent || 0,
      message: '',
    };
    pushUiState();
  });

  autoUpdater.on('update-downloaded', (info) => {
    uiState.update = {
      status: 'downloaded',
      version: info?.version || uiState.update.version,
      percent: 100,
      message: '',
    };
    pushUiState();
  });

  autoUpdater.on('error', (err) => {
    manualAutoDownloadPending = false;
    const raw = err?.message || String(err);
    const noReleaseYet = /404|No published versions|Cannot find (latest\.yml|channel)/i.test(raw);
    uiState.update = noReleaseYet
      ? { status: 'up-to-date', version: app.getVersion(), percent: 100, message: '当前已是最新发行状态' }
      : { status: 'error', version: null, percent: 0, message: '连接 GitHub 更新源超时，可稍后重试或访问 Releases 页面下载' };
    pushUiState();
  });
}

async function fetchLatestVersionFromCdnYml(timeoutMs = 8000) {
  const ymlUrl = `${GITHUB_LATEST_DOWNLOAD_BASE}/latest.yml?noCache=${Date.now()}`;
  const res = await fetch(ymlUrl, {
    headers: { 'Cache-Control': 'no-cache', 'Pragma': 'no-cache', 'User-Agent': 'MorphoGem-Desktop' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (res.status === 404) return { notFound: true, version: null };
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const text = await res.text();
  const m = text.match(/^version:\s*['"]?([0-9]+\.[0-9]+\.[0-9]+[^\s'"]*)['"]?/m);
  return { notFound: false, version: m ? m[1].trim() : null };
}

async function triggerUpdateCheck({ manual = false } = {}) {
  if (installPending || uiState.update.status === 'checking' || uiState.update.status === 'downloading') {
    return uiState.update;
  }
  if (hasPackagedUpdateConfig()) {
    manualAutoDownloadPending = Boolean(manual);
    try {
      await autoUpdater.checkForUpdates();
      return uiState.update;
    } catch {
      manualAutoDownloadPending = false;
      return uiState.update;
    }
  }

  // Fallback check via rate-limit-free `releases/latest/download/latest.yml` first, then GitHub API
  uiState.update = { status: 'checking', version: null, percent: 0, message: '' };
  pushUiState();
  try {
    let remoteVer = null;
    let htmlUrl = 'https://github.com/MorphoDiana/MorphoGem/releases/latest';
    try {
      const cdnInfo = await fetchLatestVersionFromCdnYml();
      if (cdnInfo.notFound) {
        uiState.update = { status: 'up-to-date', version: app.getVersion(), percent: 100, message: '' };
        pushUiState();
        return uiState.update;
      }
      remoteVer = cdnInfo.version;
    } catch {
      const res = await fetch(GITHUB_RELEASES_API, {
        headers: { 'Accept': 'application/vnd.github+json', 'User-Agent': 'MorphoGem-Desktop' },
        signal: AbortSignal.timeout(8000),
      });
      if (res.status === 404) {
        uiState.update = { status: 'up-to-date', version: app.getVersion(), percent: 100, message: '' };
        pushUiState();
        return uiState.update;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      remoteVer = String(data.tag_name || '').replace(/^v/i, '');
      if (data.html_url) htmlUrl = data.html_url;
    }

    if (remoteVer && compareSemver(remoteVer, app.getVersion()) > 0) {
      uiState.update = { status: 'available', version: remoteVer, percent: 0, htmlUrl };
    } else {
      uiState.update = { status: 'up-to-date', version: app.getVersion(), percent: 100, message: '' };
    }
  } catch {
    uiState.update = { status: 'error', version: null, percent: 0, message: '无法连接 GitHub 更新源，请检查网络或直接访问 Releases 页面' };
  }
  pushUiState();
  return uiState.update;
}

async function readInternalCdpWsEndpoint(timeoutMs = 10000) {
  const portFile = path.join(paths.chromiumDir, 'DevToolsActivePort');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const raw = await fs.readFile(portFile, 'utf8');
      const lines = raw.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      if (lines.length >= 2) {
        const port = Number.parseInt(lines[0], 10);
        if (Number.isInteger(port) && port > 0) {
          const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1200) });
          if (res.ok) {
            const info = await res.json();
            if (info?.webSocketDebuggerUrl) return { port, wsEndpoint: info.webSocketDebuggerUrl };
          }
        }
      }
    } catch {
      // wait until DevTools server writes DevToolsActivePort
    }
    await new Promise(r => setTimeout(r, 150));
  }
  throw new Error('Failed to discover internal Electron CDP endpoint');
}

function configureWorkbenchDownloads() {
  const wbSes = session.defaultSession;
  wbSes.on('will-download', (_event, item) => {
    const rawName = item.getFilename() || `export-${Date.now()}`;
    const safeName = path.basename(rawName).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_');
    fsSync.mkdirSync(userDownloadsDir, { recursive: true });
    const finalPath = path.join(userDownloadsDir, safeName);
    item.setSavePath(finalPath);

    uiState.download = {
      active: true,
      filename: safeName,
      received: 0,
      total: item.getTotalBytes(),
    };
    pushUiState();

    item.on('updated', (_ev, state) => {
      if (state === 'progressing') {
        uiState.download = {
          active: true,
          filename: safeName,
          received: item.getReceivedBytes(),
          total: item.getTotalBytes(),
        };
        pushUiState();
      }
    });

    item.once('done', (_ev, state) => {
      uiState.download = { active: false, filename: '', received: 0, total: 0 };
      if (state === 'completed') {
        uiState.lastSavedDownload = { filename: safeName, fullPath: finalPath };
        if (savedNoticeTimer) clearTimeout(savedNoticeTimer);
        savedNoticeTimer = setTimeout(() => {
          uiState.lastSavedDownload = null;
          pushUiState();
        }, 9000);
      }
      pushUiState();
    });
  });
}

function configureTripoSession() {
  const tripoSes = session.fromPartition('persist:tripo');
  tripoSes.setUserAgent(CLEAN_CHROME_UA);

  tripoSes.webRequest.onBeforeSendHeaders((details, callback) => {
    const headers = { ...details.requestHeaders };
    headers['User-Agent'] = CLEAN_CHROME_UA;
    if (headers['sec-ch-ua']) {
      headers['sec-ch-ua'] = `"Chromium";v="${chromeMajorVer}", "Google Chrome";v="${chromeMajorVer}", "Not-A.Brand";v="99"`;
    }
    if (headers['sec-ch-ua-full-version-list']) {
      headers['sec-ch-ua-full-version-list'] = `"Chromium";v="${chromeFullVer}", "Google Chrome";v="${chromeFullVer}", "Not-A.Brand";v="99.0.0.0"`;
    }
    callback({ requestHeaders: headers });
  });

  tripoSes.on('will-download', (_event, item) => {
    const rawName = item.getFilename() || `tripo-export-${Date.now()}.zip`;
    const safeName = path.basename(rawName);
    fsSync.mkdirSync(paths.tripoStagingDir, { recursive: true });
    const finalPath = path.join(paths.tripoStagingDir, safeName);
    const tempPath = `${finalPath}.crdownload`;

    try { fsSync.rmSync(tempPath, { force: true }); } catch { /* ignore */ }
    item.setSavePath(tempPath);

    uiState.download = {
      active: true,
      filename: safeName,
      received: 0,
      total: item.getTotalBytes(),
    };
    pushUiState();

    item.on('updated', (_ev, state) => {
      if (state === 'progressing') {
        uiState.download = {
          active: true,
          filename: safeName,
          received: item.getReceivedBytes(),
          total: item.getTotalBytes(),
        };
        pushUiState();
      }
    });

    item.once('done', async (_ev, state) => {
      try {
        if (state === 'completed') {
          await fs.rm(finalPath, { force: true }).catch(() => {});
          await fs.rename(tempPath, finalPath);
        } else {
          await fs.rm(tempPath, { force: true }).catch(() => {});
        }
      } finally {
        uiState.download = { active: false, filename: '', received: 0, total: 0 };
        pushUiState();
      }
    });
  });

  return tripoSes;
}

async function showEmailLoginHintInTripoView() {
  if (!tripoView || tripoView.webContents.isDestroyed()) return;
  uiState.tripoBlocked = 'AUTH_REQUIRED';
  uiState.tripoReady = false;
  uiState.googleAuthHint = true;
  pushUiState();
  if (googleHintTimer) clearTimeout(googleHintTimer);
  googleHintTimer = setTimeout(() => {
    uiState.googleAuthHint = false;
    pushUiState();
  }, 9000);

  try {
    await tripoView.webContents.executeJavaScript(`(() => {
      const ID = '__morphogem_email_login_tip__';
      document.getElementById(ID)?.remove();
      const bar = document.createElement('div');
      bar.id = ID;
      bar.style.cssText = [
        'position:fixed',
        'top:14px',
        'left:50%',
        'transform:translateX(-50%)',
        'z-index:2147483647',
        'padding:10px 18px',
        'border-radius:999px',
        'background:rgba(15,23,42,0.96)',
        'border:1.5px solid #f59e0b',
        'box-shadow:0 8px 28px rgba(0,0,0,0.5)',
        'color:#fef3c7',
        'font-size:13px',
        'font-weight:700',
        'font-family:system-ui,"Microsoft YaHei UI",sans-serif',
        'pointer-events:none',
      ].join(';');
      bar.textContent = '💡 Google 官方策略限制桌面内嵌登录，请直接使用弹窗中的「邮箱 + 密码 / 验证码」登录 Tripo（登录一次永久免登）';
      (document.body || document.documentElement).appendChild(bar);
      setTimeout(() => bar.remove(), 7500);
    })()`, true);
  } catch {
    // ignore
  }
}

/**
 * Ask the server whether the current session is still valid.
 *
 * Tripo delegates identity to auth.tripo3d.ai, an Ory Kratos deployment. Its
 * canonical "am I signed in" endpoint is /sessions/whoami there: 200 with a
 * session body when the cookie is good, 401/403 when it expired or was revoked.
 *
 * Note the host. The same path on studio.tripo3d.ai returns 404 because that
 * origin only serves the SPA, and api.tripo3d.ai does not expose it either.
 *
 * This matters because the DOM cannot tell "never signed in" apart from
 * "signed in, session expired" -- both render an identical Sign in button. Only
 * the server knows. And a Kratos session has a fixed lifespan, so it does expire
 * on its own after roughly a day even while the cookie file stays on disk.
 *
 * The request is issued from tripoView, so it carries the persist:tripo cookies
 * without copying anything into the main process.
 *
 * Returns true / false, or null when it cannot be determined.
 */
async function probeTripoSession() {
  if (!tripoView || tripoView.webContents.isDestroyed()) return null;
  try {
    const ses = session.fromPartition('persist:tripo');
    const cookies = await ses.cookies.get({ name: 'ory_kratos_session' });
    // No session cookie at all: definitely signed out, nothing to ask about.
    if (!cookies.length) return false;

    const status = await tripoView.webContents.executeJavaScript(`(async () => {
      try {
        const r = await fetch('https://auth.tripo3d.ai/sessions/whoami', {
          method: 'GET',
          credentials: 'include',
          headers: { accept: 'application/json' },
        });
        return r.status;
      } catch {
        return -1;
      }
    })()`, false);

    if (status === 200) return true;
    if (status === 401 || status === 403) return false;
    // 404 / network errors: inconclusive, leave the caller's state alone.
    return null;
  } catch {
    return null;
  }
}

let refreshTripoInFlight = false;
let bgPollTick = 0;

async function refreshTripoQuickState({ background = false } = {}) {
  if (!tripoView || tripoView.webContents.isDestroyed()) return;
  if (refreshTripoInFlight) return;
  if (
    background &&
    uiState.activeTab !== 'tripo' &&
    uiState.tripoReady &&
    !uiState.tripoBlocked &&
    !uiState.tripoActivity?.active &&
    !tripoRpcBusy
  ) {
    bgPollTick = (bgPollTick + 1) % 3;
    if (bgPollTick !== 0) return;
  }
  refreshTripoInFlight = true;
  try {
    const info = await Promise.race([
      tripoView.webContents.executeJavaScript(`(() => {
        const url = location.href || '';
        const title = document.title || '';
        const bodyText = (document.body?.textContent || '').slice(0, 2500);
        const hasTurnstile = !!document.querySelector('iframe[src*="challenges.cloudflare.com"], .cf-turnstile, #challenge-running')
          || /verify you are human|just a moment|請稍候|请稍候|checking your browser/i.test(title);
        if (hasTurnstile && bodyText.length < 800) return { blocked: 'CAPTCHA_OR_CHALLENGE', credits: null, ready: false };
        // Visibility must not depend on layout geometry or forced reflow (innerText).
        // Pre-filter via cheap textContent checks before calling getComputedStyle().
        const isVisible = el => {
          if (!el) return false;
          const cs = getComputedStyle(el);
          return cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity || 1) > 0.05;
        };
        const controls = [...document.querySelectorAll('button, a')];
        // Tripo renders <main> and Generate buttons even when signed out, so any visible Sign in / 登录 button means signed out.
        const hasVisibleLogin = controls.some(el => {
          const txt = (el.textContent || '').trim();
          return /^(sign in|log in|登录|登入)$/i.test(txt) && isVisible(el);
        });
        if (hasVisibleLogin || url.startsWith('https://accounts.tripo3d.ai')) {
          return { blocked: 'AUTH_REQUIRED', credits: null, ready: false };
        }
        const hasWorkspace = !!document.querySelector('main') && controls.some(el => /generate|hd model|export/i.test((el.textContent || '').trim()));
        const headerEl = document.querySelector('header');
        const creditsEl = headerEl ? [...headerEl.querySelectorAll('*')].find(el => {
          if (el.children.length > 0 || el.closest('button, a')) return false;
          const txt = (el.textContent || '').trim();
          if (!/^\\d{1,7}$/.test(txt)) return false;
          return isVisible(el);
        }) : null;
        return {
          blocked: null,
          ready: hasWorkspace || url.includes('/workspace/'),
          credits: creditsEl ? Number.parseInt(creditsEl.textContent.trim(), 10) : null,
        };
      })()`, false),
      new Promise((_, reject) => setTimeout(() => reject(new Error('tripo_state_probe_timeout')), 4000)),
    ]);

    uiState.tripoBlocked = info.blocked;
    uiState.tripoReady = Boolean(info.ready && !info.blocked);
    if (info.blocked === 'AUTH_REQUIRED') {
      uiState.tripoCredits = null;

      // The page shows the same Sign in button whether the user never signed
      // in or the session expired. Ask the server so the UI can tell them
      // apart -- a Kratos session has a fixed lifespan and does expire on its
      // own after about a day. Only probe when a cookie still exists, and do
      // not overwrite the flag once set.
      if (!uiState.tripoSessionExpired) {
        try {
          const ses = session.fromPartition('persist:tripo');
          const hasCookie = (await ses.cookies.get({ name: 'ory_kratos_session' })).length > 0;
          if (hasCookie) {
            const valid = await probeTripoSession();
            // valid === false means the server rejected a cookie we still hold.
            if (valid === false) uiState.tripoSessionExpired = true;
          }
        } catch {
          // probe is best-effort; a failure leaves the flag untouched
        }
      }
    } else if (info.blocked === null) {
      // Signed in again: clear the expired marker.
      uiState.tripoSessionExpired = false;
      if (Number.isInteger(info.credits)) {
        uiState.tripoCredits = info.credits;
      }
    }
    pushUiState();
  } catch {
    // page still loading or probe timed out
  } finally {
    refreshTripoInFlight = false;
  }
}

function buildAgentMcpConfigJson() {
  const serverScript = path.join(paths.appCoreDir, 'tripo_mcp', 'server.mjs');
  const stateFile = path.join(paths.localDir, 'tripo-daemon-state.json');
  if (app.isPackaged) {
    return JSON.stringify({
      mcpServers: {
        'tripo-studio': {
          command: process.execPath,
          args: [serverScript],
          env: {
            ELECTRON_RUN_AS_NODE: '1',
            TRIPO_DAEMON_STATE_FILE: stateFile,
          },
        },
      },
    }, null, 2);
  }
  return JSON.stringify({
    mcpServers: {
      'tripo-studio': {
        command: 'node',
        args: [serverScript],
        env: {
          TRIPO_DAEMON_STATE_FILE: stateFile,
        },
      },
    },
  }, null, 2);
}

/**
 * Run the Google sign-in through a local browser and import the session.
 *
 * Google rejects OAuth requests coming from an Electron binary at the server
 * side (accounts.google.com/v3/signin/rejected, "This browser or app may not be
 * secure"), and that decision happens before any client-side code runs. The UA,
 * the UA-CH brands, navigator.webdriver and window.chrome are all already
 * spoofed and it still refuses.
 *
 * So instead of disguising the client, let a real browser do the authentication
 * the user already has, then copy the cookies Tripo sets back into the
 * persist:tripo partition. No credentials are fabricated.
 *
 * Tripo uses Ory Kratos; the cookie that actually represents a signed-in
 * session is the httpOnly ory_kratos_session token, which page JavaScript
 * cannot read by design and is only visible over CDP.
 */
let externalLoginInFlight = null;

async function beginExternalGoogleLogin() {
  if (externalLoginInFlight) return externalLoginInFlight;

  externalLoginInFlight = (async () => {
    try {
      const result = await loginTripoViaExternalBrowser({
        userDataDir: paths.localDir,
        onStatus: (s) => {
          const labels = {
            launching: '正在启动浏览器完成 Google 登录…',
            'waiting-login': '请在打开的浏览器里完成 Google 登录…',
            'logged-in': '登录成功，正在回填会话…',
          };
          if (labels[s.phase]) {
            uiState.tripoActivity = { active: true, label: labels[s.phase] };
          } else if (s.phase === 'harvested') {
            uiState.tripoActivity = { active: true, label: `已取得 ${s.count} 条 cookie，正在写入客户端…` };
          }
          pushUiState();
        },
      });

      const tripoSes = session.fromPartition('persist:tripo');
      const SESSION_COOKIE = 'ory_kratos_session';
      const isTripoDomain = (domain) => {
        const d = (domain || '').replace(/^\./, '');
        return d === 'tripo3d.ai' || d.endsWith('.tripo3d.ai')
          || d === 'tripo3d.com' || d.endsWith('.tripo3d.com')
          || d.endsWith('.msapi.tripo3d.ai');
      };

      const toDetails = (c) => {
        const domain = (c.domain || '').replace(/^\./, '');
        const sameSite = (() => {
          const v = String(c.sameSite || '').toLowerCase();
          if (v === 'strict') return 'strict';
          if (v === 'lax') return 'lax';
          if (v === 'none' || v === 'no_restriction') return 'no_restriction';
          return 'unspecified';
        })();
        const details = {
          url: `https://${domain}${c.path || '/'}`,
          name: c.name,
          value: c.value,
          path: c.path || '/',
          secure: Boolean(c.secure),
          httpOnly: Boolean(c.httpOnly),
          sameSite,
        };
        if (typeof c.expires === 'number' && c.expires > 0) details.expirationDate = c.expires;
        if (c.domain && c.domain.startsWith('.')) details.domain = c.domain;
        return details;
      };

      let written = 0;
      const failed = [];
      for (const c of result.cookies) {
        try {
          await tripoSes.cookies.set(toDetails(c));
          written += 1;
        } catch {
          failed.push(c);
        }
      }
      for (const c of failed) {
        try {
          await tripoSes.cookies.set(toDetails(c));
          written += 1;
        } catch {
          // reported by the verification below
        }
      }

      // The session cookie has to land in the app, otherwise the browser login
      // achieved nothing for us. Report it as a failure instead of pretending.
      const hasSession = async () => {
        const list = await tripoSes.cookies.get({ name: SESSION_COOKIE });
        return list.some(c => isTripoDomain(c.domain) && c.value);
      };
      let ok = await hasSession();
      if (!ok) {
        const sess = result.cookies.find(c => c.name === SESSION_COOKIE);
        if (sess) {
          try {
            await tripoSes.cookies.set(toDetails(sess));
            ok = await hasSession();
          } catch {
            // stays false
          }
        }
      }
      if (!ok) {
        uiState.tripoActivity = { active: false, label: '' };
        uiState.tripoBlocked = 'AUTH_REQUIRED';
        pushUiState();
        await showEmailLoginHintInTripoView();
        return;
      }

      if (tripoView && !tripoView.webContents.isDestroyed()) {
        await tripoView.webContents.loadURL(TRIPO_START_URL).catch(() => {});
        await new Promise(r => setTimeout(r, 6000));
      }
      await refreshTripoQuickState();

      let waited = 0;
      while (!uiState.tripoReady && waited < 20000) {
        await new Promise(r => setTimeout(r, 2000));
        waited += 2000;
        await refreshTripoQuickState();
      }

      uiState.tripoActivity = { active: false, label: '' };
      uiState.tripoBlocked = uiState.tripoReady ? null : 'AUTH_REQUIRED';
      pushUiState();
    } catch {
      uiState.tripoActivity = { active: false, label: '' };
      uiState.tripoBlocked = 'AUTH_REQUIRED';
      pushUiState();
      await showEmailLoginHintInTripoView();
    } finally {
      externalLoginInFlight = null;
    }
  })();

  return externalLoginInFlight;
}

async function startLibraryServer(library) {
  const srvMod = await import(pathToFileURL(path.join(paths.appCoreDir, 'server.mjs')).href);
  // Keep the usual browser origin stable for the default library. Custom
  // libraries get a repeatable local port, with the same busy-port fallback.
  const {activeId, items} = library.state;
  const preferred = items[0].id === activeId ? 8766 : 18000 + parseInt(activeId.slice(0, 6), 16) % 22000;
  const port = await findFreePort(Number(process.env.PORT || preferred));
  return srvMod.startMorphoGemServer({
    onTaskFinished: notifyTaskFinished,
    callTripo:async (action,params)=>{
      if (!tripoDaemon) throw Object.assign(Error('TRIPO_UNAVAILABLE'),{code:'TRIPO_UNAVAILABLE'});
      return tripoDaemon.dispatch(action,params);
    },
    port,
    host: '127.0.0.1',
    sessionOptions: {
      directory: library.directory,
      stateFile: librarySession(library),
      legacyStateFile: projectsOverride ? path.join(paths.localDir, 'session.json') : undefined,
    },
  });
}

function libraryUrl(recent = false) {
  const url = new URL(workbenchSrv.url);
  const {activeId, items, readOnly} = libraries.state;
  if (readOnly || activeId !== items[0].id) url.searchParams.set('library', activeId);
  if (uiState.locale) url.searchParams.set('lang', uiState.locale);
  if (recent) url.searchParams.set('recent', '1');
  return url.href;
}

function useLibrary(library, server) {
  libraries = library;
  workbenchSrv = server;
  process.env.MORPHOGEM_PROJECTS_ROOT = paths.projectsDir = uiState.projectsDir = library.directory;
  process.env.MORPHOGEM_SESSION_FILE = librarySession(library);
  uiState.workbenchUrl = server.url;
  uiState.projectLibraries = library.state;
  pushUiState();
}

function retireLibrary({server}) {
  server.close();
  server.closeAllConnections();
}

async function manageLibrary(action, id, recent) {
  let next = libraries;
  if (action === 'add' && !libraries.state.readOnly) {
    const picked = await dialog.showOpenDialog(win, {
      title: uiState.locale === 'en' ? 'Add project folders' : '添加工程目录',
      defaultPath: paths.projectsDir, properties: ['openDirectory', 'createDirectory', 'multiSelections'],
    });
    if (picked.canceled || !picked.filePaths.length) return {cancelled: true};
    for (const folder of picked.filePaths) next = await next.add(folder);
  } else if (action === 'remove') {
    next = libraries.remove(id);
  } else if (action === 'select') {
    next = await libraries.select(id);
  } else {
    throw Error('无法修改工程目录 / Cannot edit project folders');
  }
  if (next.directory === libraries.directory) {
    const added = next.state.items.length - libraries.state.items.length;
    await saveDesktopSettings(next.settings);
    useLibrary(next, workbenchSrv);
    return {state: next.state, added};
  }

  // Start a separate local server. Delayed saves and SSE from the old page
  // never address the new library, even when two archives share a project ID.
  const previous = libraries, oldServer = workbenchSrv;
  const release = oldServer.reserveDirectoryChange();
  let nextServer;
  try {
    nextServer = await startLibraryServer(next);
    await saveDesktopSettings({...next.settings, locale: uiState.locale});
    useLibrary(next, nextServer);
    await workbenchView.webContents.loadURL(libraryUrl(recent));
    retireLibrary(oldServer);
    return {switched: true};
  } catch (error) {
    if (nextServer) retireLibrary(nextServer);
    release();
    if (libraries !== previous) {
      useLibrary(previous, oldServer);
      await saveDesktopSettings(previous.settings);
      if (!cleanupStarted) await workbenchView.webContents.loadURL(libraryUrl());
    }
    throw error;
  }
}

// This exercises the real renderer, preload and main-process handlers in the
// private smoke workspace. Only the native folder picker's response is stubbed.
async function smokeProjectFolders() {
  const workbench = workbenchView.webContents;
  const evaluate = source => workbench.executeJavaScript(source);
  const waitFor = async condition => {
    for (let n = 0; n < 200; n++) {
      if (await evaluate(condition).catch(() => false)) return;
      await new Promise(resolve => setTimeout(resolve, 80));
    }
    const message = await evaluate('document.querySelector("#projectFoldersDialog [role=status]")?.textContent');
    throw Error('Project folder check failed: ' + condition + ' ' + message);
  };
  const original = paths.projectsDir;
  const second = path.join(path.dirname(original), '第二组', 'Projects');
  await fs.mkdir(second, {recursive:true});
  const active = workbenchSrv.sessionMgr.getState().active;
  await toolbarView.webContents.executeJavaScript("document.getElementById('btnChooseProjects').click()");
  await waitFor("document.querySelector('#projectFoldersDialog[open] #addProjectFolders')?.offsetWidth > 0");
  const picker = dialog.showOpenDialog;
  try {
    dialog.showOpenDialog = async () => ({canceled:false, filePaths:[original, second, second]});
    await evaluate("document.getElementById('addProjectFolders').click()");
    await waitFor("document.querySelectorAll('.project-folder-list .recent-proj-row').length === 2");
  } finally { dialog.showOpenDialog = picker; }
  const change = async dir => {
    await evaluate("document.querySelector('.project-folder-list .primary').click()");
    for (let n = 0; n < 200 && (changingLibrary || paths.projectsDir !== dir); n++) {
      await new Promise(resolve => setTimeout(resolve, 80));
    }
    if (paths.projectsDir !== dir || changingLibrary) {
      throw Error('Folder switch failed: ' + await evaluate('document.querySelector("#projectFoldersDialog [role=status]")?.textContent'));
    }
    const persisted = createProjectLibraries({defaultDir:original, settings:loadDesktopSettingsSync(), protectedDirs});
    if (persisted.directory !== dir || persisted.state.items.length !== 2) throw Error('Folder preference did not persist');
    await waitFor("!document.body.inert && !!document.querySelector('#newProjectBtn')?.onclick");
  };
  await change(await fs.realpath(second));
  const other = workbenchSrv.sessionMgr.getState().active;
  if (!other || other.id === active.id || path.relative(path.dirname(other.directory), second)) return false;
  await evaluate(`(() => {
    const input = document.querySelector('#projectNameInput');
    input.value = 'Library B';
    input.dispatchEvent(new Event('change'));
    document.querySelector('#recentProjectsBtn').click();
    document.querySelector('#recentProjectsDialog [data-project-folders]').click();
  })()`);
  await waitFor("!!document.querySelector('#projectFoldersDialog[open] .project-folder-list .primary')");
  await change(original);
  await waitFor("!!document.querySelector('#recentProjectsDialog[open] .recent-proj-row.current')");
  const restored = workbenchSrv.sessionMgr.getState().active;
  const state = JSON.parse(await fs.readFile(projectSessionFile(paths.localDir, second, original), 'utf8'));
  await evaluate(`(() => {
    document.getElementById('closeRecentBtn').click();
    document.getElementById('openSettingsBtn').click();
    document.querySelector('.settings-project [data-project-folders]').click();
  })()`);
  await waitFor("!!document.querySelector('#projectFoldersDialog[open] button.danger')");
  await evaluate(`(() => {
    const confirm = window.confirm;
    window.confirm = () => true;
    try { document.querySelector('#projectFoldersDialog button.danger').click(); }
    finally { window.confirm = confirm; }
  })()`);
  await waitFor("document.querySelectorAll('.project-folder-list .recent-proj-row').length === 1");
  return restored.path === active.path && restored.id === active.id && state.active.name === 'Library B' &&
    state.active.id === other.id && fsSync.existsSync(other.path) && loadDesktopSettingsSync().projectsDirs.length === 0;
}

function registerIpc() {
  ipcMain.handle('desktop:get-state', () => uiState);
  ipcMain.handle('desktop:switch-tab', (_e, tab) => {
    setActiveTab(tab);
    if (tab === 'tripo') void refreshTripoQuickState();
    return uiState;
  });
  ipcMain.handle('desktop:switch-workspace-mode', (_e, mode) => {
    const normalized = mode === 'viewport' || mode === 'viewport2d' ? mode : 'canvas';
    setActiveTab('workbench');
    if (workbenchView && !workbenchView.webContents.isDestroyed()) {
      workbenchView.webContents.send('desktop:workspace-mode', normalized);
    }
    return uiState;
  });
  ipcMain.handle('desktop:open-projects', async () => {
    const error = await shell.openPath(paths.projectsDir);
    if (error) await dialog.showMessageBox(win, {type:'warning', message:error});
    return !error;
  });
  ipcMain.handle('desktop:choose-projects', () => {
    setActiveTab('workbench');
    workbenchView.webContents.send('desktop:manage-projects');
  });
  ipcMain.handle('desktop:project-library', async (event, action, id, recent) => {
    const contents = workbenchView.webContents;
    if (event.sender !== contents || event.senderFrame !== contents.mainFrame ||
        new URL(contents.getURL()).origin !== workbenchSrv.url || changingLibrary || cleanupStarted) {
      throw Error('无法切换工程目录 / Cannot change project folder');
    }
    changingLibrary = true;
    try {
      return await manageLibrary(action, id, recent === true);
    } finally {
      changingLibrary = false;
    }
  });
  ipcMain.on('desktop:locale', (event, locale) => {
    if (event.sender !== workbenchView?.webContents || !['zh-CN','en'].includes(locale)) return;
    if (uiState.locale && locale !== uiState.locale) {
      void saveDesktopSettings({locale}).catch(() => {});
    }
    uiState.locale = locale;
    pushUiState();
  });
  ipcMain.handle('desktop:open-mods', async () => {
    await fs.mkdir(paths.modsDir, { recursive: true });
    await shell.openPath(paths.modsDir);
    return true;
  });
  ipcMain.handle('desktop:open-downloads', async () => {
    await fs.mkdir(userDownloadsDir, { recursive: true });
    await shell.openPath(userDownloadsDir);
    return true;
  });
  ipcMain.handle('desktop:choose-downloads', async () => {
    const res = await dialog.showOpenDialog(win, {
      title: '选择默认导出文件存放目录',
      defaultPath: userDownloadsDir,
      properties: ['openDirectory', 'createDirectory'],
    });
    if (!res.canceled && res.filePaths?.[0]) {
      userDownloadsDir = path.resolve(res.filePaths[0]);
      await fs.mkdir(userDownloadsDir, { recursive: true });
      await saveDesktopSettings({ userDownloadsDir });
      uiState.userDownloadsDir = userDownloadsDir;
      pushUiState();
      return userDownloadsDir;
    }
    return null;
  });
  ipcMain.handle('desktop:choose-blender', async () => {
    const res = await dialog.showOpenDialog(win, {
      title: '选择本机安装的 Blender 可执行文件 (blender.exe)',
      defaultPath: uiState.blenderPath ? path.dirname(uiState.blenderPath) : (process.env.ProgramFiles || 'C:\\Program Files'),
      filters: [
        { name: 'Blender 可执行程序 (blender.exe)', extensions: process.platform === 'win32' ? ['exe'] : ['*'] },
      ],
      properties: ['openFile'],
    });
    if (res.canceled || !res.filePaths?.[0]) return null;
    const valid = await jobsModRef?.validateBlenderExecutable?.(res.filePaths[0]);
    if (!valid) {
      await dialog.showMessageBox(win, {
        type: 'warning',
        title: '无效的 Blender 可执行文件',
        message: '请选择名为 blender.exe 的 Blender 主程序文件（推荐 Blender 4.2 ~ 5.2）。',
      });
      return null;
    }
    process.env.BLENDER = valid;
    await saveDesktopSettings({ blenderPath: valid });
    uiState.blenderFound = true;
    uiState.blenderPath = valid;
    pushUiState();
    return valid;
  });
  ipcMain.handle('desktop:notify-blender-updated', async (_e, newPath) => {
    desktopSettings = loadDesktopSettingsSync();
    if (newPath) {
      process.env.BLENDER = newPath;
      uiState.blenderFound = true;
      uiState.blenderPath = newPath;
    } else {
      delete process.env.BLENDER;
      uiState.blenderFound = false;
      uiState.blenderPath = null;
    }
    pushUiState();
    return true;
  });
  ipcMain.handle('desktop:choose-agy', async () => {
    const res = await dialog.showOpenDialog(win, {
      title: '选择本机 Antigravity CLI 可执行文件 (agy.exe / agy.cmd)',
      defaultPath: uiState.agyPath ? path.dirname(uiState.agyPath) : (process.env.LOCALAPPDATA || process.env.ProgramFiles || 'C:\\Program Files'),
      filters: [
        { name: 'Antigravity CLI (agy)', extensions: process.platform === 'win32' ? ['exe', 'cmd', 'bat', 'mjs'] : ['*'] },
      ],
      properties: ['openFile'],
    });
    if (res.canceled || !res.filePaths?.[0]) return null;
    const valid = await agyModRef?.validateAgyCliExecutable?.(res.filePaths[0]);
    if (!valid) {
      await dialog.showMessageBox(win, {
        type: 'warning',
        title: '无效的 agy CLI 文件',
        message: '请选择有效的 Antigravity CLI 可执行文件（agy.exe / agy.cmd / agy）。',
      });
      return null;
    }
    process.env.AGY_CLI = valid;
    await saveDesktopSettings({ agyCliPath: valid });
    uiState.agyFound = true;
    uiState.agyPath = valid;
    pushUiState();
    return valid;
  });
  ipcMain.handle('desktop:notify-agy-updated', async (_e, newPath) => {
    desktopSettings = loadDesktopSettingsSync();
    if (newPath) {
      process.env.AGY_CLI = newPath;
      uiState.agyFound = true;
      uiState.agyPath = newPath;
    } else {
      delete process.env.AGY_CLI;
      const detected = await agyModRef?.findAgyCliExecutable?.().catch(() => null);
      uiState.agyFound = Boolean(detected);
      uiState.agyPath = detected || null;
    }
    pushUiState();
    return true;
  });
  ipcMain.handle('desktop:check-updates', () => triggerUpdateCheck({ manual: true }));
  ipcMain.handle('desktop:download-update', async () => {
    if (hasPackagedUpdateConfig()) {
      // Always re-query latest.yml right before downloading so if a newer release was published AFTER
      // startup detection (`this.updateInfoAndProvider`), we jump straight to the newest version in one hop!
      if (installPending || uiState.update.status !== 'available') return false;
      return downloadFreshUpdate();
    }
    const targetUrl = uiState.update?.htmlUrl || 'https://github.com/MorphoDiana/MorphoGem/releases/latest';
    await shell.openExternal(targetUrl);
    return true;
  });
  ipcMain.handle('desktop:install-update', async () => {
    if (installPending || cleanupStarted || !hasPackagedUpdateConfig() || uiState.update.status !== 'downloaded') return false;
    const ready = uiState.update;
    installPending = true;
    try {
      // Only a failed CDN probe permits offline installation of the cached package.
      const latest = await fetchLatestVersionFromCdnYml(2500).catch(() => null);
      if (uiState.update !== ready || cleanupStarted) return false;
      if (latest?.version && compareSemver(latest.version, ready.version) > 0) {
        await downloadFreshUpdate(latest.version);
        return false; // Require a new click even after a successful replacement.
      }
      if (!autoUpdater.installerPath || !fsSync.existsSync(autoUpdater.installerPath)) {
        uiState.update = { status: 'error', version: null, percent: 0, message: '安装包已失效，请重新下载。' };
        pushUiState();
        return false;
      }
      // Electron's before-quit handler closes services only if the updater actually requests exit.
      autoUpdater.quitAndInstall(false, true);
      return uiState.update.status === 'downloaded';
    } finally {
      installPending = false;
    }
  });
  ipcMain.handle('desktop:reveal-last-download', () => {
    if (uiState.lastSavedDownload?.fullPath) {
      shell.showItemInFolder(uiState.lastSavedDownload.fullPath);
      return true;
    }
    void shell.openPath(userDownloadsDir);
    return true;
  });
  ipcMain.handle('desktop:copy-mcp-config', () => {
    clipboard.writeText(buildAgentMcpConfigJson());
    return true;
  });
  ipcMain.handle('desktop:reload-active', () => {
    scheduleRelayout();
    const target = uiState.activeTab === 'tripo' ? tripoView : workbenchView;
    target?.webContents.reload();
    return true;
  });
  ipcMain.handle('desktop:check-tripo', async () => {
    await refreshTripoQuickState();
    return uiState;
  });
}

async function findFreePort(preferredPort = 8766) {
  return new Promise((resolve, reject) => {
    const tester = net.createServer();
    tester.once('error', () => {
      const fallback = net.createServer();
      fallback.once('error', reject);
      fallback.listen(0, '127.0.0.1', () => {
        const p = fallback.address().port;
        fallback.close(() => resolve(p));
      });
    });
    tester.listen(preferredPort, '127.0.0.1', () => {
      const p = tester.address().port;
      tester.close(() => resolve(p));
    });
  });
}

app.on('second-instance', (_event, argv) => {
  void handleCliFileArgs(argv);
  if (win && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore();
    win.focus();
  }
});

function installClosePrompt(window) {
  let asking = false;
  window.on('close', async event => {
    if (cleanupStarted || isSmokeTest) return;
    event.preventDefault();
    if (asking) return;
    asking = true;
    try {
      const zh = app.getLocale().startsWith('zh');
      const {response} = await dialog.showMessageBox(window, {
        type: 'question', title: 'MorphoGem', defaultId: 1, cancelId: 2,
        message: zh ? '如何关闭 MorphoGem？' : 'Close MorphoGem?',
        detail: zh ? '最小化后任务会在后台继续运行，完成时会发送系统通知。完全退出会中断正在运行的任务。' : 'Minimize to keep tasks running and receive a desktop notification when done. Quitting interrupts active tasks.',
        buttons: zh ? ['最小化到任务栏', '完全退出', '取消'] : ['Minimize to taskbar', 'Quit', 'Cancel'],
      });
      if (cleanupStarted || window.isDestroyed()) return;
      if (response === 0) window.minimize();
      if (response === 1) app.quit();
    } catch (err) {
      console.error('Close prompt failed', err);
    } finally {
      asking = false;
    }
  });
}

function notifyTaskFinished(status, locale = app.getLocale()) {
  if (cleanupStarted || !win || win.isDestroyed() || (win.isFocused() && !win.isMinimized() && uiState.activeTab === 'workbench')) return;
  const zh = String(locale).startsWith('zh');
  const body = {
    completed: zh ? '任务已完成，点击查看结果。' : 'Task complete. Click to view the result.',
    single_turn: zh ? 'Agent 已回复，点击查看。' : 'Agent replied. Click to view.',
    waiting_user: zh ? 'Agent 正在等待你的确认。' : 'Agent needs your input.',
    stalled: zh ? '任务已暂停，请检查进度。' : 'Task paused. Check progress.',
    max_rounds: zh ? '已达到轮次上限，目标尚未完成。' : 'Round limit reached. Goal not yet met.',
  }[status];
  if (!body) return;
  const flash = () => { if (!cleanupStarted && !win.isDestroyed() && !win.isFocused()) win.flashFrame(true); };
  if (!Notification.isSupported()) return flash();
  const notice = new Notification({title: 'MorphoGem', body});
  notice.once('failed', flash);
  notice.once('click', () => {
    if (cleanupStarted || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    setActiveTab('workbench');
    win.focus();
  });
  notice.show();
}

app.whenReady().then(async () => {
  try {
    // Eliminate Chromium/Electron's default native "File | Edit | View | Window | Help" menu bar
    // so Row 1 is purely the OS window title bar and Row 2 is our Blender-style unified topbar.
    Menu.setApplicationMenu(null);

    process.env.MORPHOGEM_TOOLS_DIR = paths.toolsDir;
    process.env.MORPHOGEM_USERDATA_DIR = paths.localDir;
    process.env.MORPHOGEM_PROJECTS_ROOT = paths.projectsDir;
    process.env.MORPHOGEM_MODS_DIR = paths.modsDir;
    process.env.MORPHOGEM_SETTINGS_FILE = paths.settingsFile;
    process.env.MORPHOGEM_SESSION_FILE = librarySession(libraries);
    if (projectsError) {
      await dialog.showMessageBox({type: 'warning', message: app.getLocale().startsWith('zh')
        ? '工程目录不可用，本次使用默认目录。原设置已保留。'
        : 'Project folder unavailable. Using the default this time only.', detail: `${projectsError}\n${paths.projectsDir}`});
    }
    process.env.TRIPO_DOWNLOAD_DIR = paths.tripoStagingDir;
    process.env.TRIPO_AUTO_CLEAN_STAGING = '1';
    process.env.TRIPO_EMBEDDED = '1';

    await handleCliFileArgs(process.argv);

    const jobsMod = await import(pathToFileURL(path.join(paths.appCoreDir, 'server/server-blender.mjs')).href);
    jobsModRef = jobsMod;
    const blenderExe = await jobsMod.findBlender();
    if (blenderExe) {
      process.env.BLENDER = blenderExe;
      uiState.blenderFound = true;
      uiState.blenderPath = blenderExe;
    }
    const runtime = await import(pathToFileURL(path.join(paths.appCoreDir,'server/server-agent-runtime.mjs')).href);
    const resourceRoot = app.isPackaged ? process.resourcesPath : path.join(paths.appCoreDir,'resources');
    piHost = runtime.installPiHost(path.join(resourceRoot,'agent-runtime'),(entry,options)=>
      utilityProcess.fork(entry,[],{...options,stdio:'pipe',serviceName:'MorphoGem pi'}));
    // Leave CLI and project management available if the packaged runtime fails verification.
    await piHost.selfTest().catch(()=>{ console.warn('RUNTIME_INCOMPATIBLE'); });

    const agyMod = await import(pathToFileURL(path.join(paths.appCoreDir, 'server/server-agy-cli.mjs')).href);
    agyModRef = agyMod;
    const agyBin = await agyMod.findAgyCliExecutable().catch(() => null);
    if (agyBin) {
      process.env.AGY_CLI = agyBin;
      uiState.agyFound = true;
      uiState.agyPath = agyBin;
    }

    workbenchSrv = await startLibraryServer(libraries);
    uiState.workbenchUrl = workbenchSrv.url;
    if (pendingCliMgemPath && fsSync.existsSync(pendingCliMgemPath)) {
      try {
        const buf = await fs.readFile(pendingCliMgemPath);
        await fetch(`${workbenchSrv.url}/api/session/open`, {
          method: 'POST',
          headers: { host: new URL(workbenchSrv.url).host },
          body: buf,
        });
      } catch {
        // ignore
      }
      pendingCliMgemPath = null;
    }

    setupAutoUpdater();
    configureWorkbenchDownloads();
    const tripoSes = configureTripoSession();
    registerIpc();

    const iconFile = path.join(__dirname, 'build', 'icon.ico');
    win = new BaseWindow({
      width: 1480,
      height: 940,
      minWidth: 1024,
      minHeight: 680,
      title: 'MorphoGem — 节点式 3D 角色工坊',
      icon: fsSync.existsSync(iconFile) ? iconFile : undefined,
      backgroundColor: '#181818',
      autoHideMenuBar: true,
      show: !isSmokeTest,
    });
    installClosePrompt(win);
    win.on('focus', () => win.flashFrame(false));
    win.once('closed', () => {
      // BaseWindow does not own the lifetime of its WebContentsViews. A hidden
      // popup can also keep window-all-closed from ever firing.
      for (const view of [workbenchView, toolbarView, tripoView]) {
        const contents = view?.webContents;
        if (contents && !contents.isDestroyed()) contents.close();
      }
      if (!cleanupStarted) app.quit();
    });
    win.setMenuBarVisibility?.(false);

    toolbarView = new WebContentsView({
      webPreferences: {
        preload: path.join(__dirname, 'preload-toolbar.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });

    workbenchView = new WebContentsView({
      webPreferences: {
        preload: path.join(__dirname, 'preload-toolbar.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
      },
    });
    if (isSmokeTest) {
      workbenchView.webContents.on('console-message', (...cArgs) => {
        const lvl = typeof cArgs[1] === 'number' ? cArgs[1] : (cArgs[0]?.level === 'error' ? 3 : 0);
        const msg = typeof cArgs[2] === 'string' ? cArgs[2] : (cArgs[0]?.message || '');
        if (lvl >= 2 || /error|exception|uncaught/i.test(String(msg))) {
          console.error('[WB_CONSOLE]', msg);
        }
      });
    }

    tripoView = new WebContentsView({
      webPreferences: {
        session: tripoSes,
        preload: path.join(__dirname, 'preload-tripo.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: true,
      },
    });
    tripoView.webContents.setUserAgent(CLEAN_CHROME_UA);
    tripoView.webContents.setWindowOpenHandler(({ url }) => {
      if (isGoogleAuthPopupUrl(url)) {
        // Google refuses OAuth from an Electron binary server-side, so the
        // in-app popup can never complete. Hand the authentication step to a
        // local Chrome / Edge instead, then copy the resulting session back
        // into the persist:tripo partition.
        setActiveTab('tripo');
        void beginExternalGoogleLogin();
        return { action: 'deny' };
      }
      if (url.startsWith('https://accounts.tripo3d.ai')) {
        tripoView.webContents.loadURL(url);
        setActiveTab('tripo');
        return { action: 'deny' };
      }
      if (url.startsWith('https://studio.tripo3d.ai')) {
        tripoView.webContents.loadURL(url);
        return { action: 'deny' };
      }
      shell.openExternal(url);
      return { action: 'deny' };
    });

    workbenchView.webContents.setWindowOpenHandler(({ url }) => {
      if (url.startsWith('http://127.0.0.1:') || url.startsWith('http://localhost:')) {
        return { action: 'allow' };
      }
      shell.openExternal(url);
      return { action: 'deny' };
    });

    win.contentView.addChildView(tripoView);
    win.contentView.addChildView(toolbarView);
    win.contentView.addChildView(workbenchView);
    scheduleRelayout();
    win.on('resize', layoutViews);
    for (const evName of ['restore', 'maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen', 'show', 'focus']) {
      win.on(evName, scheduleRelayout);
    }

    await toolbarView.webContents.loadFile(path.join(__dirname, 'toolbar.html'));
    if (cleanupStarted) return;
    void workbenchView.webContents.loadURL(libraryUrl());
    if (!isSmokeTest) {
      void tripoView.webContents.loadURL(TRIPO_START_URL);
    } else {
      await tripoView.webContents.loadURL('data:text/html;charset=utf-8,<html><title>Tripo Smoke Stub</title><body><main><button>HD Model</button><button>Generate</button></main></body></html>');
    }

    tripoView.webContents.on('did-start-loading', () => {
      lastTripoRafPaused = null;
      syncTripoSuspensionState({ immediate: true });
    });
    tripoView.webContents.on('dom-ready', () => {
      lastTripoRafPaused = null;
      syncTripoSuspensionState({ immediate: true });
    });
    tripoView.webContents.on('did-finish-load', () => {
      lastTripoRafPaused = null;
      void refreshTripoQuickState();
      syncTripoSuspensionState({ immediate: false });
    });
    tripoView.webContents.on('did-navigate-in-page', () => { void refreshTripoQuickState(); });
    tripoView.webContents.on('render-process-gone', () => {
      lastTripoRafPaused = null;
      lastTripoThrottled = null;
      if (uiState.activeTab === 'tripo') setActiveTab('workbench');
    });
    workbenchView.webContents.on('unresponsive', () => {
      syncTripoSuspensionState({ immediate: true });
    });

    app.on('child-process-gone', (_ev, details) => {
      if (details?.type === 'GPU') {
        lastViewBounds.delete(workbenchView);
        lastViewBounds.delete(tripoView);
        lastViewBounds.delete(toolbarView);
        lastViewVisible.delete(workbenchView);
        lastViewVisible.delete(tripoView);
        lastViewVisible.delete(toolbarView);
        scheduleRelayout();
      }
    });

    const cdp = await readInternalCdpWsEndpoint();
    const daemonMod = await import(pathToFileURL(path.join(paths.appCoreDir, 'tripo_mcp', 'daemon.mjs')).href);
    const localStateFile = path.join(paths.localDir, 'tripo-daemon-state.json');
    const extraStates = [];
    if (!isSmokeTest && !app.isPackaged) {
      extraStates.push(path.join(paths.appCoreDir, 'tripo_mcp', '.daemon-state.json'));
    }

    if (cleanupStarted) return;
    tripoDaemon = await daemonMod.startTripoRpcDaemon({
      wsEndpoint: cdp.wsEndpoint,
      embedded: true,
      idleTimeoutMs: 0,
      stateFile: localStateFile,
      extraStateFiles: extraStates,
      onActivity: (act) => {
        uiState.tripoActivity = act || { active: false, label: '' };
        syncTripoSuspensionState({ immediate: true });
        pushUiState();
      },
      onRpcBusy: (busy) => {
        tripoRpcBusy = Boolean(busy);
        syncTripoSuspensionState({ immediate: true });
      },
      onBlocked: (check) => {
        uiState.tripoBlocked = check?.blocked || 'AUTH_REQUIRED';
        uiState.tripoReady = false;
        setActiveTab('tripo');
      },
      onUnblocked: () => {
        uiState.tripoBlocked = null;
        uiState.tripoReady = true;
        void refreshTripoQuickState();
      },
    });

    if (cleanupStarted) {
      await tripoDaemon.close();
      return;
    }
    pushUiState();
    syncTripoSuspensionState({ immediate: false });
    statusPollTimer = setInterval(() => { void refreshTripoQuickState({ background: true }); }, 8000);

    // Non-blocking silent update check 4 seconds after launch + periodic 30-min refresh so open clients
    // always reflect the latest published release during rapid release cycles
    if (!isSmokeTest && hasPackagedUpdateConfig()) {
      setTimeout(() => { void triggerUpdateCheck({ manual: false }); }, 4000);
      updateRecheckTimer = setInterval(async () => {
        const st = uiState.update?.status;
        if (st === 'checking' || st === 'downloading') return;
        if (st === 'downloaded' && uiState.update?.version) {
          try {
            const latestCdn = await fetchLatestVersionFromCdnYml(5000);
            if (!(compareSemver(latestCdn.version, uiState.update.version) > 0)) return;
          } catch {
            return;
          }
        }
        void triggerUpdateCheck({ manual: false });
      }, 30 * 60 * 1000);
    }

    if (isSmokeTest) {
      await new Promise((resolve) => {
        if (!workbenchView.webContents.isLoading()) resolve();
        else workbenchView.webContents.once('did-finish-load', resolve);
      });
      // Session restore and workshop drafts can finish after did-finish-load.
      // Synthetic clicks bypass the inert body, so wait for the editor first.
      await workbenchView.webContents.executeJavaScript(`(async () => {
        const deadline = Date.now() + 15000;
        while (document.body.inert || !document.querySelector('#ngNodesLayer .ng-node') ||
               !document.querySelector('#agyFollowupForm .agent-reference input')) {
          if (Date.now() >= deadline) throw Error('Workbench did not finish starting');
          await new Promise(resolve => setTimeout(resolve, 50));
        }
      })()`);
      const uaCheck = await tripoView.webContents.executeJavaScript('({ ua: navigator.userAgent, webdriver: navigator.webdriver, w: window.innerWidth, h: window.innerHeight })');
      const wbCheck = await workbenchView.webContents.executeJavaScript(`(() => {
        const ws = document.getElementById('nodeGraphWorkspace');
        const wsRect = ws ? ws.getBoundingClientRect() : { width: 0, height: 0 };
        const centerRect = document.getElementById('headerCenterSlot')?.getBoundingClientRect() || { left: 0, right: 0 };
        const actionsFirstBtn = document.querySelector('.header-actions')?.getBoundingClientRect() || { left: 9999 };
        const start=document.getElementById('ngRequestViews');
        start?.click();
        const auto=document.querySelector('#autoProductionDialog[open]');
        const autoProductionOk=!!auto && auto.querySelectorAll('input[type=file]').length===2 &&
          auto.querySelector('[name=confirmEachStage]')?.checked===false &&
          auto.querySelector('[name=jobs]')?.value==='256' && auto.querySelector('[name=usd]')?.value==='0' &&
          auto.querySelector('[name=tripo]')?.value==='0' && !!auto.querySelector('[type=submit]')?.disabled;
        auto?.close();
        const beforeCount = document.querySelectorAll('#ngNodesLayer .ng-node').length;
        document.getElementById('ngQuickAddBtn')?.click();
        const firstQuickItem = document.querySelector('#ngQuickList .ng-quick-item');
        firstQuickItem?.click();
        const afterCount = document.querySelectorAll('#ngNodesLayer .ng-node').length;
        return {
          title: document.title,
          brandName: document.querySelector('#studioBrandName')?.textContent?.trim() || '',
          hasLocaleSwitch: !!document.getElementById('localeSwitchBtn'),
          autoProductionOk,
          hasModsBtn: !!document.getElementById('ngModsBtn'),
          hasViewportSection: !!document.getElementById('viewport3DWorkspace'),
          nodeGraphActive: document.body.classList.contains('node-graph-active'),
          canvasVisibleHeight: Math.round(wsRect.height),
          headerNoOverlap: centerRect.right <= actionsFirstBtn.left || centerRect.top >= actionsFirstBtn.bottom,
          renderedNodeCardsBefore: beforeCount,
          renderedNodeCardsAfterAdd: afterCount,
        };
      })()`);
      wbCheck.modelSettings = await workbenchView.webContents.executeJavaScript(`(async () => {
        const flow = document.getElementById('ngAgentFlow');
        const toggle = () => document.getElementById('ngAgentFlowBtn').click();
        const drawer = document.getElementById('agySessionsDrawer');
        const settings = () => document.getElementById('ngModelSettings').click();
        const cards = () => document.querySelectorAll('#ngNodesLayer .ng-node[data-type="agent_settings"]');
        const field = name => flow.querySelector('[data-af=settingsPanel] [name="'+name+'"]');
        toggle();
        if (flow.hidden || !drawer?.hidden) throw Error('Agent mode sync');
        for (let i=0;i<80 && !flow.querySelector('[data-af=input]');i++) await new Promise(r=>setTimeout(r,50));
        const initialCards = cards().length;
        if (initialCards > 1) throw Error('Duplicate settings nodes before opening panel');
        settings();
        if (flow.hidden || !field('parts')?.offsetWidth || cards().length !== initialCards) throw Error('Expected inline, non-mutating settings');
        if (field('lowPoly').checked || field('automatic').checked || field('parts').value || field('concurrency').value !== '4') return false;
        for (const [name,value] of Object.entries({parts:8,faces:60000,concurrency:2})) {
          field(name).value = value;
          field(name).dispatchEvent(new Event('change',{bubbles:true}));
        }
        field('lowPoly').click();
        field('automatic').click();
        settings();
        settings();
        const ok = !flow.hidden && cards().length === 1 && field('lowPoly').checked && field('parts').value === '8' && field('faces').value === '60000' && field('concurrency').value === '2' &&
          field('automatic').checked && field('lowFaces').offsetWidth > 0 && flow.querySelector('[data-af=settingsPanel] select[data-high-select]').disabled;
        field('lowPoly').click();
        if (!ok || field('lowPoly').checked || field('automatic').checked || field('lowFaces').offsetWidth !== 0) return false;
        document.getElementById('ngAgySessionsBtn').click();
        const picker = document.querySelector('#agyFollowupForm .agent-reference');
        if (!picker?.offsetWidth) throw Error('Missing Agent composer reference picker');
        const upload = picker.querySelector('input');
        const transfer = new DataTransfer();
        const image = document.createElement('canvas');
        image.width = image.height = 64;
        transfer.items.add(new File([await new Promise(r=>image.toBlob(r))], 'test-reference.png', {type:'image/png'}));
        upload.onclick = e => e.preventDefault();
        picker.querySelector('[data-choose]').click();
        upload.files = transfer.files;
        upload.dispatchEvent(new Event('change'));
        for (let i=0;i<80 && !picker.querySelector('img').naturalWidth;i++) await new Promise(r=>setTimeout(r,50));
        const preview = picker.querySelector('img');
        if (flow.hidden || preview.naturalWidth !== 64 || preview.naturalHeight !== 64) {
          throw Error('Reference preview failed ' + JSON.stringify({
            hidden: flow.hidden, width: preview.naturalWidth, height: preview.naturalHeight,
            disabled: picker.querySelector('[data-choose]').disabled, toast: document.querySelector('#studioToast')?.textContent
          }));
        }
        document.getElementById('agyDrawerCloseBtn').click();
        toggle();
        return flow.hidden && drawer.hidden && cards().length === 1 && cards()[0].querySelector('[name=parts]').value === '8';
      })()`);
      if (!wbCheck.modelSettings) throw Error('Agent model settings controls failed');
      // Verify instant dropdown onchange template switching (deluxe_composite = 16 nodes, mask_custom_split = 11 nodes)
      await workbenchView.webContents.executeJavaScript(`(() => {
        const sel = document.getElementById('ngTemplateSelect');
        sel.value = 'deluxe_composite';
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await new Promise(r => setTimeout(r, 250));
      const deluxeCheck = await workbenchView.webContents.executeJavaScript(`(() => {
        const cards = [...document.querySelectorAll('#ngNodesLayer .ng-node')];
        const rects = cards.map(el => ({ id: el.dataset.nodeId, r: el.getBoundingClientRect() }));
        let domOverlaps = 0;
        for (let i = 0; i < rects.length; i++) {
          for (let j = i + 1; j < rects.length; j++) {
            const a = rects[i].r;
            const b = rects[j].r;
            const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left);
            const oy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
            if (ox > 2 && oy > 2) domOverlaps++;
          }
        }
        return { count: cards.length, domOverlaps };
      })()`);
      wbCheck.deluxeTemplateNodes = deluxeCheck.count;
      wbCheck.deluxeZeroOverlap = deluxeCheck.domOverlaps === 0;
      // Verify Smart Mesh UV/Retexture controls render when switching a tripo_mesh node to 'smart'
      const smartCheck = await workbenchView.webContents.executeJavaScript(`(() => {
        const meshCard = document.querySelector('#ngNodesLayer .ng-node[data-type="tripo_mesh"]');
        const modeSel = meshCard?.querySelector('select');
        if (modeSel) {
          modeSel.value = 'smart';
          modeSel.dispatchEvent(new Event('change', { bubbles: true }));
        }
        const updatedCard = document.querySelector('#ngNodesLayer .ng-node[data-type="tripo_mesh"]');
        const txt = updatedCard?.innerText || '';
        return txt.includes('Smart UV') && txt.includes('Retexture');
      })()`);
      wbCheck.smartUvRetexRendered = smartCheck;
      // Verify v2.2.1 Live Parametric Body Proportion Studio (10 sliders + live canvas), Mask template, & 4-Up Multi-View Lightbox
      const v22Check = await workbenchView.webContents.executeJavaScript(`(() => {
        const ratioSel = document.getElementById('ngGlobalRatioSelect');
        if (ratioSel) {
          ratioSel.value = 'blindbox_25';
          ratioSel.dispatchEvent(new Event('change', { bubbles: true }));
        }
        document.getElementById('ngEditProportionBtn')?.click();
        const propDlg = document.getElementById('ngProportionStudioDialog');
        const sliderRows = propDlg ? propDlg.querySelectorAll('#propSliderList .prop-slider-row') : [];
        // Adjust shoulderWidth (2nd slider row) live to 1.88x
        const shRange = sliderRows[1]?.querySelector('input[type="range"]');
        if (shRange) {
          shRange.value = '1.88';
          shRange.dispatchEvent(new Event('input', { bubbles: true }));
        }
        propDlg?.querySelector('#propApplyBtn')?.click();
        const editBtnTxt = document.getElementById('ngEditProportionBtn')?.textContent || '';
        const tplSel = document.getElementById('ngTemplateSelect');
        tplSel.value = 'split_refine_pipeline';
        tplSel.dispatchEvent(new Event('change', { bubbles: true }));
        return { propOk: sliderRows.length === 10 && editBtnTxt.includes('1.88') };
      })()`);
      await new Promise(r => setTimeout(r, 250));
      const splitRefineCheck = await workbenchView.webContents.executeJavaScript(`(() => {
        const cnt = document.querySelectorAll('#ngNodesLayer .ng-node[data-type="part_design"]').length;
        const firstPv = document.querySelector('#ngNodesLayer .ng-node[data-type="part_views"]');
        const sixViewCells = firstPv ? firstPv.querySelectorAll('.ng-views-grid .ng-view-cell').length : 0;
        const tplSel = document.getElementById('ngTemplateSelect');
        tplSel.value = 'blender_mcp_auto_pipeline';
        tplSel.dispatchEvent(new Event('change', { bubbles: true }));
        return { cnt, sixViewCells };
      })()`);
      wbCheck.splitRefineDesignNodes = splitRefineCheck.cnt;
      wbCheck.splitRefineSixViewCells = splitRefineCheck.sixViewCells;
      await new Promise(r => setTimeout(r, 250));
      const blenderMcpCheck = await workbenchView.webContents.executeJavaScript(`(() => {
        const hasAutoSplit = !!document.querySelector('#ngNodesLayer .ng-node[data-type="auto_split"]');
        const hasConfirmBtn = !!document.querySelector('#ngNodesLayer .ng-node[data-type="part_design"] .ng-confirm-design-btn');
        const hasBlenderModel = !!document.querySelector('#ngNodesLayer .ng-node[data-type="blender_model"]');
        const stageStepCount = document.querySelectorAll('#ngNodesLayer .ng-node[data-type="blender_model"] .ng-stage-stepper .ng-stage-step').length;
        const hasModelScorer = !!document.querySelector('#ngNodesLayer .ng-node[data-type="model_scorer"]');
        const hasThresholdInput = !!document.querySelector('#ngNodesLayer .ng-node[data-type="model_scorer"] .ng-scorer-threshold-input');
        const hasClayAssemblyNode = !!document.querySelector('#ngNodesLayer .ng-node[data-type="clay_assembly"]');
        const hasBlenderMcpToolbarBtn = !!document.getElementById('ngBlenderMcpBtn');

        // Verify v2.5.0-beta.4 Pre-Coloring Clay Assembly Stage (open 3D Clay Viewport -> Part-ID Tint -> Confirm -> Per-Part Coloring!)
        const openClayVpBtn = document.querySelector('#ngNodesLayer .ng-node[data-type="clay_assembly"] .ng-open-clay-assembly-vp-btn');
        openClayVpBtn?.click();
        const inViewportMode = !document.body.classList.contains('node-graph-active');
        const vpClayShadeActive = Boolean(
          document.getElementById('vpShadePartClayBtn')?.classList.contains('active') ||
          document.getElementById('vpShadeClayBtn')?.classList.contains('active')
        );
        const vpClayBannerVisible = !document.getElementById('vpClayAssemblyBanner')?.hidden;
        document.getElementById('vpConfirmClayAssemblyBtn')?.click();
        document.querySelector('.workspace-mode-btn[data-ws-mode="canvas"]')?.click();
        const backToCanvas = document.body.classList.contains('node-graph-active');
        const coloringActiveCount = document.querySelectorAll('#ngNodesLayer .ng-node[data-type="blender_model"] .ng-stage-step.active[data-stage="coloring"]').length;
        const clayAssemblyPipelineOk = Boolean(
          hasClayAssemblyNode &&
          stageStepCount === 8 &&
          inViewportMode &&
          vpClayShadeActive &&
          vpClayBannerVisible &&
          backToCanvas &&
          coloringActiveCount === 2
        );

        // Verify v2.5.0-beta.3 Pre-Assembly Single-Part Views x 3D Clay Preview (0 canvases on node cards!)
        const cardCanvasesBefore = document.querySelectorAll('#ngNodesLayer canvas').length;
        const openPreviewBtn = document.querySelector('#ngNodesLayer .ng-node[data-type="blender_model"] .ng-open-part-preview-btn');
        openPreviewBtn?.click();
        const pmpDlg = document.getElementById('ngPartModelPreviewDialog');
        const pmpOpened = Boolean(pmpDlg?.open);
        const clayBtn = document.getElementById('pmpClayBtn');
        const texBtn = document.getElementById('pmpTexBtn');
        const wireBtn = document.getElementById('pmpWireBtn');
        const pmpCanvas = document.querySelector('#pmpCanvasHost canvas.pmp-webgl-canvas');
        const clayDefaultActive = Boolean(clayBtn?.classList.contains('active'));
        texBtn?.click();
        const texSwitched = Boolean(texBtn?.classList.contains('active'));
        wireBtn?.click();
        const wireSwitched = Boolean(wireBtn?.classList.contains('active'));
        clayBtn?.click();
        const clayBack = Boolean(clayBtn?.classList.contains('active'));
        const frontCamBtn = document.querySelector('#pmpCamBar .pmp-cam-btn[data-cam="front"]');
        frontCamBtn?.click();
        const frontCamActive = Boolean(frontCamBtn?.classList.contains('active'));
        const lightingOk = ['pmpLight','vpLight'].every(id => {
          const elevation = document.getElementById(id+'Elevation');
          const azimuth = document.getElementById(id+'Slider');
          if (!elevation || !azimuth) return false;
          const initial = elevation.value;
          elevation.value = '-90';
          elevation.dispatchEvent(new Event('input'));
          const below = elevation.nextElementSibling.value === '-90°';
          document.querySelector('#'+id+' button').click();
          return below && elevation.value === initial && elevation.max === '90' && azimuth.max === '360';
        });
        document.getElementById('pmpCloseBtn')?.click();
        const pmpClosed = Boolean(pmpDlg && !pmpDlg.open);

        // Spawn a dedicated model_preview node via Shift+A quick palette and verify zero WebGL canvases on cards
        document.activeElement?.blur?.();
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'A', code: 'KeyA', shiftKey: true, bubbles: true }));
        const quickMenuVisible = !document.getElementById('ngQuickMenu')?.hidden;
        const quickSearch = document.getElementById('ngQuickSearch');
        if (quickSearch) {
          quickSearch.value = 'model_preview';
          quickSearch.dispatchEvent(new Event('input', { bubbles: true }));
        }
        const firstQuickItem = document.querySelector('#ngQuickList .ng-quick-item');
        firstQuickItem?.click();
        const hasModelPreviewNodeBtn = !!document.querySelector('#ngNodesLayer .ng-node[data-type="model_preview"] .ng-open-part-preview-btn');
        const cardCanvasesAfter = document.querySelectorAll('#ngNodesLayer canvas').length;
        const modelCardCanvases = document.querySelectorAll('#ngNodesLayer .ng-node[data-type="model_preview"] canvas, #ngNodesLayer .ng-node[data-type="blender_model"] canvas, #ngNodesLayer .ng-node[data-type="model_scorer"] canvas').length;

        const tplSel = document.getElementById('ngTemplateSelect');
        tplSel.value = 'mask_custom_split';
        tplSel.dispatchEvent(new Event('change', { bubbles: true }));
        const pmpDebug = {
          cardCanvasesBefore,
          cardCanvasesAfter,
          modelCardCanvases,
          pmpOpened,
          hasPmpCanvas: Boolean(pmpCanvas),
          lightingOk,
          clayDefaultActive,
          texSwitched,
          wireSwitched,
          clayBack,
          frontCamActive,
          pmpClosed,
          quickMenuVisible,
          hasModelPreviewNodeBtn,
        };
        return {
          hasAutoSplit,
          hasConfirmBtn,
          hasBlenderModel,
          stageStepCount,
          hasModelScorer,
          hasThresholdInput,
          hasBlenderMcpToolbarBtn,
          clayAssemblyPipelineOk,
          pmpDebug,
          preAssemblyClayPreviewOk: Boolean(
            modelCardCanvases === 0 &&
            cardCanvasesAfter === cardCanvasesBefore &&
            pmpOpened &&
            pmpCanvas &&
            lightingOk &&
            clayDefaultActive &&
            texSwitched &&
            wireSwitched &&
            clayBack &&
            frontCamActive &&
            pmpClosed &&
            hasModelPreviewNodeBtn
          ),
        };
      })()`);
      wbCheck.blenderMcpPipelineOk = Boolean(
        blenderMcpCheck.hasAutoSplit &&
        blenderMcpCheck.hasConfirmBtn &&
        blenderMcpCheck.hasBlenderModel &&
        blenderMcpCheck.stageStepCount >= 6 &&
        blenderMcpCheck.hasModelScorer &&
        blenderMcpCheck.hasThresholdInput &&
        blenderMcpCheck.hasBlenderMcpToolbarBtn
      );
      wbCheck.clayAssemblyPipelineOk = Boolean(blenderMcpCheck.clayAssemblyPipelineOk);
      wbCheck.preAssemblyClayPreviewOk = Boolean(blenderMcpCheck.preAssemblyClayPreviewOk);
      if (!wbCheck.preAssemblyClayPreviewOk) wbCheck.pmpDebug = blenderMcpCheck.pmpDebug;
      await new Promise(r => setTimeout(r, 550));
      // Test real end-to-end lock -> per-node buttons stay enabled -> single-node unlock clears lock!
      const curBytes = await (await fetch(`${workbenchSrv.url}/api/session/file`, { headers: { host: new URL(workbenchSrv.url).host } })).arrayBuffer();
      const lockReqRes = await fetch(`${workbenchSrv.url}/api/session/request`, {
        method: 'POST',
        headers: { host: new URL(workbenchSrv.url).host, 'Content-Type': 'application/octet-stream' },
        body: new Uint8Array(curBytes),
      });
      const lockReqData = await lockReqRes.json();
      await fetch(`${workbenchSrv.url}/api/session/begin`, {
        method: 'POST',
        headers: { host: new URL(workbenchSrv.url).host, 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: lockReqData.request.id }),
      });
      await workbenchView.webContents.executeJavaScript(`window.dispatchEvent(new Event('focus'))`);
      await new Promise(r => setTimeout(r, 180));

      const inspectorCheck = await workbenchView.webContents.executeJavaScript(`(async () => {
        const hasMaskNode = !!document.querySelector('#ngNodesLayer .ng-node[data-type="mask_ref"]');
        const hasImportTripoBtn = !!document.querySelector('#ngNodesLayer .ng-node[data-type="tripo_mesh"] .ng-import-tripo-btn');
        const hasVpRigBtn = !!document.getElementById('vpExportRiggedBtn');
        const hasExportViewsBtn = !!document.getElementById('ngExportViewsBtn');
        const lockedPartCard = document.querySelector('#ngNodesLayer .ng-node.locked[data-type="part_views"]');
        const singleReqBtn = lockedPartCard?.querySelector('.ng-single-req-btn');
        const nodeExportBtn = lockedPartCard?.querySelector('.ng-export-node-views-btn');
        const unlockNodeBtn = lockedPartCard?.querySelector('.ng-unlock-node-btn');
        const topReqBtn = document.getElementById('ngRequestViews');
        const lockedControlsOk = Boolean(
          lockedPartCard &&
          singleReqBtn && !singleReqBtn.disabled &&
          unlockNodeBtn && !unlockNodeBtn.disabled &&
          topReqBtn && !topReqBtn.disabled &&
          nodeExportBtn
        );
        // Click single-node unlock on the locked part_views card and verify it unlocks!
        const unlockedTargetId = lockedPartCard?.dataset?.nodeId || '';
        unlockNodeBtn?.click();
        await new Promise(r => setTimeout(r, 160));
        const afterUnlockCard = unlockedTargetId
          ? document.querySelector(\`#ngNodesLayer .ng-node[data-node-id="\${unlockedTargetId}"]\`)
          : null;
        const singleUnlockWorked = Boolean(afterUnlockCard && !afterUnlockCard.classList.contains('locked'));

        // Open & close Batch/Selective Views Export modal
        document.getElementById('ngExportViewsBtn')?.click();
        const expDlg = document.getElementById('ngExportViewsDialog');
        const expRowsCount = expDlg ? expDlg.querySelectorAll('#expViewsNodeList input[type="checkbox"]').length : 0;
        if (expDlg?.open) expDlg.close();

        const expandBtn = document.querySelector('#ngNodesLayer .ng-node[data-type="part_views"] .ng-btn.cyan');
        expandBtn?.click();
        const dlg = document.getElementById('ngImagePreviewDialog');
        const slotCount = dlg ? dlg.querySelectorAll('#mvSheetGrid .mv-slot-card').length : 0;
        // Also test N x 4 All-Parts Matrix Overview button
        document.getElementById('ngInspectAllViewsBtn')?.click();
        const matrixRows = dlg ? dlg.querySelectorAll('#mvMatrixStack .mv-matrix-row-block').length : 0;
        if (dlg?.open) dlg.close();
        return {
          hasMaskNode,
          hasImportTripoBtn,
          hasVpRigBtn,
          hasExportViewsBtn,
          hasNodeExportViewsBtn: Boolean(nodeExportBtn),
          lockedControlsOk,
          singleUnlockWorked,
          expViewsModalRows: expRowsCount,
          multiViewSlotCount: slotCount,
          matrixRowCount: matrixRows,
        };
      })()`);
      wbCheck.parametricRatioReady = v22Check.propOk;
      wbCheck.hasMaskNode = inspectorCheck.hasMaskNode;
      wbCheck.hasImportTripoBtn = inspectorCheck.hasImportTripoBtn;
      wbCheck.hasVpRigBtn = inspectorCheck.hasVpRigBtn;
      wbCheck.hasExportViewsBtn = inspectorCheck.hasExportViewsBtn;
      wbCheck.hasNodeExportViewsBtn = inspectorCheck.hasNodeExportViewsBtn;
      wbCheck.lockedControlsOk = inspectorCheck.lockedControlsOk;
      wbCheck.singleUnlockWorked = inspectorCheck.singleUnlockWorked;
      wbCheck.expViewsModalRows = inspectorCheck.expViewsModalRows;
      wbCheck.multiViewSlotCount = inspectorCheck.multiViewSlotCount;
      wbCheck.matrixRowCount = inspectorCheck.matrixRowCount;

      // Verify v2.5.0-beta.2 Blender-style UI shell, unified single topbar, left-drag box selection, and right-click context menu!
      wbCheck.nativeAppMenuRemoved = Menu.getApplicationMenu() === null;
      wbCheck.singleTopbarNoSeam = workbenchView.getBounds().y === 0;
      const blenderUiCheck = await workbenchView.webContents.executeJavaScript(`(() => {
        const hasFileMenu = !!document.querySelector('.bl-menu[data-bl-menu="file"]');
        const hasEditMenu = !!document.querySelector('.bl-menu[data-bl-menu="edit"]');
        const saveTplInEditMenu = !!document.querySelector('.bl-menu[data-bl-menu="edit"] #ngSaveTemplate');
        const hasCanvasTab = !!document.querySelector('.workspace-mode-btn[data-ws-mode="canvas"]');
        const hasViewportTab = !!document.querySelector('.workspace-mode-btn[data-ws-mode="viewport"]');
        const slimToolbarBtns = document.querySelectorAll('.ng-toolbar button').length;

        // Fit graph and simulate real Left-Drag Box Selection across the stage
        document.getElementById('ngFitCanvas')?.click();
        const stage = document.getElementById('ngStage');
        const sr = stage.getBoundingClientRect();
        stage.dispatchEvent(new PointerEvent('pointerdown', {
          bubbles: true, cancelable: true, button: 0, buttons: 1,
          clientX: sr.left + 4, clientY: sr.top + 4,
        }));
        window.dispatchEvent(new PointerEvent('pointermove', {
          bubbles: true, cancelable: true, button: 0, buttons: 1,
          clientX: sr.right - 4, clientY: sr.bottom - 4,
        }));
        const boxVisibleDuringDrag = !document.getElementById('ngBoxSelect')?.hidden;
        window.dispatchEvent(new PointerEvent('pointerup', {
          bubbles: true, cancelable: true, button: 0, buttons: 0,
          clientX: sr.right - 4, clientY: sr.bottom - 4,
        }));
        const boxSelectedCount = document.querySelectorAll('#ngNodesLayer .ng-node.selected').length;

        // Right-click a selected node and verify multi-selection is preserved + Save Template / Branch are visible!
        const firstSel = document.querySelector('#ngNodesLayer .ng-node.selected');
        const nr = firstSel ? firstSel.getBoundingClientRect() : { left: sr.left + 80, top: sr.top + 80 };
        const rx = nr.left + 20;
        const ry = nr.top + 16;
        (firstSel || stage).dispatchEvent(new PointerEvent('pointerdown', {
          bubbles: true, cancelable: true, button: 2, buttons: 2, clientX: rx, clientY: ry,
        }));
        window.dispatchEvent(new PointerEvent('pointerup', {
          bubbles: true, cancelable: true, button: 2, buttons: 0, clientX: rx, clientY: ry,
        }));
        const ctxMenu = document.getElementById('ngCtxMenu');
        const ctxOpen = Boolean(ctxMenu && !ctxMenu.hidden);
        const selCountAfterRightClick = document.querySelectorAll('#ngNodesLayer .ng-node.selected').length;
        const saveTplBtn = ctxMenu?.querySelector('[data-ctx="save-template"]');
        const saveBrBtn = ctxMenu?.querySelector('[data-ctx="save-branch"]');
        const ctxHasPresetActions = Boolean(saveTplBtn && !saveTplBtn.hidden && saveBrBtn && !saveBrBtn.hidden);
        saveTplBtn?.click();
        const saveDlg = document.getElementById('ngSavePresetDialog');
        const saveDlgOpen = Boolean(saveDlg?.open);
        if (saveDlg?.open) saveDlg.close();

        const hasAutoLayoutBtn = !!document.getElementById('ngAutoLayoutBtn');
        const hasCompactModeBtn = !!document.getElementById('ngCompactModeBtn');
        const hasGalleryBtn = !!document.getElementById('ngGalleryBtn');
        const expandedAvgH = (() => {
          const pvCards = [...document.querySelectorAll('#ngNodesLayer .ng-node[data-type="part_views"]')];
          return pvCards.length ? Math.round(pvCards.reduce((s, c) => s + c.offsetHeight, 0) / pvCards.length) : 0;
        })();
        document.getElementById('ngCompactModeBtn')?.click();
        const compactClassOn = document.getElementById('nodeGraphWorkspace')?.classList.contains('ng-compact-preview') || false;
        const compactAvgH = (() => {
          const pvCards = [...document.querySelectorAll('#ngNodesLayer .ng-node[data-type="part_views"]')];
          return pvCards.length ? Math.round(pvCards.reduce((s, c) => s + c.offsetHeight, 0) / pvCards.length) : 0;
        })();
        document.getElementById('ngCompactModeBtn')?.click();

        return {
          blenderUiMenusOk: hasFileMenu && hasEditMenu && saveTplInEditMenu && hasCanvasTab && hasViewportTab && slimToolbarBtns <= 11 && hasAutoLayoutBtn && hasCompactModeBtn && hasGalleryBtn,
          slimToolbarBtns,
          compactModeWorked: compactClassOn && expandedAvgH > 0 && compactAvgH < expandedAvgH * 0.72,
          expandedAvgH,
          compactAvgH,
          boxVisibleDuringDrag,
          boxSelectedCount,
          ctxOpen,
          selCountAfterRightClick,
          ctxHasPresetActions,
          saveDlgOpen,
        };
      })()`);
      wbCheck.blenderUiMenusOk = blenderUiCheck.blenderUiMenusOk;
      wbCheck.compactModeWorked = blenderUiCheck.compactModeWorked;
      wbCheck.boxSelectedCount = blenderUiCheck.boxSelectedCount;
      wbCheck.boxSelectAndContextMenuOk = Boolean(
        blenderUiCheck.boxVisibleDuringDrag &&
        blenderUiCheck.boxSelectedCount >= 2 &&
        blenderUiCheck.ctxOpen &&
        blenderUiCheck.selCountAfterRightClick >= 2 &&
        blenderUiCheck.ctxHasPresetActions &&
        blenderUiCheck.saveDlgOpen
      );

      // Verify v2.3.1+ WebGL2 Tripo <-> Workbench tab switching, DirectComposition visibility,
      // Tripo background rAF suspension, & zero redundant canvas DOM rebuilds
      await tripoView.webContents.executeJavaScript(`(() => {
        const cv = document.createElement('canvas');
        cv.width = 640; cv.height = 480;
        cv.style.cssText = 'position:fixed;inset:0;width:100%;height:100%';
        document.body.appendChild(cv);
        const gl = cv.getContext('webgl2') || cv.getContext('webgl');
        window.__smokeGl = gl || null;
        if (gl) { gl.clearColor(0.1, 0.2, 0.3, 1.0); gl.clear(gl.COLOR_BUFFER_BIT); }
        window.__smokeRafCount = 0;
        const tick = () => {
          window.__smokeRafCount++;
          // Commit an initial WebGL2 frame without saturating the 4-frame backpressure limit on a hidden (--smoke-test) HWND
          if (gl && window.__smokeRafCount <= 1) gl.clear(gl.COLOR_BUFFER_BIT);
          window.__smokeRafId = requestAnimationFrame(tick);
        };
        window.__smokeRafId = requestAnimationFrame(tick);
      })()`);
      await workbenchView.webContents.executeJavaScript(`(() => {
        window.__smokeCardRef = document.querySelector('#ngNodesLayer .ng-node');
      })()`);
      await toolbarView.webContents.executeJavaScript(`document.getElementById('tabTripo')?.click()`);
      await new Promise(r => setTimeout(r, 140));
      const tripoActiveRafCount = await tripoView.webContents.executeJavaScript(`({
        count: window.__smokeRafCount || 0,
        paused: Boolean(window.__morphogemRafGate?.isPaused?.()),
      })`);
      const onTripoBounds = {
        activeTab: uiState.activeTab,
        tripoX: tripoView.getBounds().x,
        wbX: workbenchView.getBounds().x,
        tripoVis: tripoView.getVisible(),
        wbVis: workbenchView.getVisible(),
        tbVis: toolbarView.getVisible(),
      };
      await toolbarView.webContents.executeJavaScript(`document.getElementById('tabWorkbench')?.click()`);
      await new Promise(r => setTimeout(r, 90));
      const rafAfterSwitchBack1 = await tripoView.webContents.executeJavaScript(`window.__smokeRafCount || 0`);
      await new Promise(r => setTimeout(r, 240));
      const rafAfterSwitchBack2 = await tripoView.webContents.executeJavaScript(`({
        count: window.__smokeRafCount || 0,
        paused: Boolean(window.__morphogemRafGate?.isPaused?.()),
      })`);
      const workbenchPreservedAndResponsive = await workbenchView.webContents.executeJavaScript(`(() => {
        const curCard = document.querySelector('#ngNodesLayer .ng-node');
        return Boolean(window.__smokeCardRef && curCard === window.__smokeCardRef);
      })()`);
      const offscreenTripoMetrics = await tripoView.webContents.executeJavaScript(`(() => {
        const btn = document.querySelector('button');
        const r = btn ? btn.getBoundingClientRect() : { width: 0 };
        return { innerW: window.innerWidth, btnW: r.width, vis: document.visibilityState };
      })()`);
      await toolbarView.webContents.executeJavaScript(`document.getElementById('tabTripo')?.click()`);
      await new Promise(r => setTimeout(r, 140));
      const tripoResumedRafCount = await tripoView.webContents.executeJavaScript(`({
        count: window.__smokeRafCount || 0,
        paused: Boolean(window.__morphogemRafGate?.isPaused?.()),
        glHealthy: !window.__smokeGl || !window.__smokeGl.isContextLost(),
      })`);
      await toolbarView.webContents.executeJavaScript(`document.getElementById('tabWorkbench')?.click()`);
      await new Promise(r => setTimeout(r, 90));
      await tripoView.webContents.executeJavaScript(`(() => {
        if (window.__smokeRafId) cancelAnimationFrame(window.__smokeRafId);
      })()`);
      wbCheck.tabSwitchRoundtripOk = (
        onTripoBounds.activeTab === 'tripo' &&
        onTripoBounds.tripoX === 0 &&
        onTripoBounds.wbX <= -10000 &&
        onTripoBounds.tripoVis === true &&
        onTripoBounds.wbVis === false &&
        onTripoBounds.tbVis === true &&
        uiState.activeTab === 'workbench' &&
        workbenchView.getBounds().x === 0 &&
        tripoView.getBounds().x <= -10000 &&
        workbenchView.getVisible() === true &&
        tripoView.getVisible() === false &&
        toolbarView.getVisible() === false &&
        offscreenTripoMetrics.innerW >= 800 &&
        offscreenTripoMetrics.btnW > 0
      );
      wbCheck.tripoSuspendAndCanvasResponsiveOk = Boolean(
        tripoActiveRafCount.count > 0 &&
        tripoActiveRafCount.paused === false &&
        rafAfterSwitchBack2.paused === true &&
        rafAfterSwitchBack2.count === rafAfterSwitchBack1 &&
        workbenchPreservedAndResponsive &&
        tripoResumedRafCount.paused === false &&
        tripoResumedRafCount.glHealthy === true &&
        tripoResumedRafCount.count > rafAfterSwitchBack2.count
      );
      if (!wbCheck.tripoSuspendAndCanvasResponsiveOk) {
        wbCheck.tripoSuspendDebug = {
          tripoActiveRafCount,
          rafAfterSwitchBack1,
          rafAfterSwitchBack2,
          workbenchPreservedAndResponsive,
          tripoResumedRafCount,
        };
      }

      // Verify v2.3.3 signed-out detection (even with <main> + Generate present) & numeric credit parsing
      await tripoView.webContents.executeJavaScript(`(() => {
        const hdr = document.createElement('header');
        hdr.style.cssText = 'position:fixed;top:0;left:0;right:0;height:48px;display:flex;justify-content:flex-end;align-items:center;padding:0 24px;gap:12px';
        const loginBtn = document.createElement('button');
        loginBtn.id = 'smokeSignInBtn';
        loginBtn.textContent = 'Sign in';
        hdr.appendChild(loginBtn);
        document.body.prepend(hdr);
      })()`);
      await refreshTripoQuickState();
      const signedOutDetected = uiState.tripoBlocked === 'AUTH_REQUIRED' && uiState.tripoReady === false;

      await tripoView.webContents.executeJavaScript(`(() => {
        document.getElementById('smokeSignInBtn')?.remove();
        const cr = document.createElement('span');
        cr.textContent = '3200';
        document.querySelector('header')?.appendChild(cr);
      })()`);
      await refreshTripoQuickState();
      wbCheck.tripoAuthAndCreditsOk = (
        signedOutDetected &&
        uiState.tripoBlocked === null &&
        uiState.tripoReady === true &&
        uiState.tripoCredits === 3200 &&
        isGoogleAuthPopupUrl('https://accounts.google.com/o/oauth2/v2/auth?client_id=123') &&
        isGoogleAuthPopupUrl('https://accounts.google.com/gsi/select') &&
        !isGoogleAuthPopupUrl('https://studio.tripo3d.ai/workspace/generate')
      );

      // Verify external Agent disk write-back auto-refreshes UI without lock AND survives concurrent local auto-save!
      await fetch(`${workbenchSrv.url}/api/session/cancel`, {
        method: 'POST',
        headers: { host: new URL(workbenchSrv.url).host },
      });
      // Settle edits staged under the lock before taking the baseline for
      // the independent agent-write / user-rename race below.
      await workbenchView.webContents.executeJavaScript(`(async () => {
        for (let i=0;i<100;i++) {
          if (document.querySelector('#saveStatusPill.saved') && !document.querySelector('#workshopJobs.is-busy')) return;
          await new Promise(r=>setTimeout(r,50));
        }
        throw Error('Staged edits did not finish saving after session cancellation');
      })()`);
      const preExtSess = await (await fetch(`${workbenchSrv.url}/api/session`, {
        headers: { host: new URL(workbenchSrv.url).host },
      })).json();
      let externalAgentSyncAndAutosaveSafeOk = false;
      if (preExtSess?.active?.path && fsSync.existsSync(preExtSess.active.path)) {
        const { unpackProject, packProject } = await import(
          pathToFileURL(path.join(paths.appCoreDir, 'public', 'mgem-project.mjs')).href
        );
        const { registerGraphDocument } = await import(
          pathToFileURL(path.join(paths.appCoreDir, 'public', 'node-graph.mjs')).href
        );
        const { atomicWrite } = await import(
          pathToFileURL(path.join(paths.appCoreDir, 'server/server-blender.mjs')).href
        );
        const png1x1 = new Uint8Array(Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==',
          'base64'
        ));
        const diskBefore = await unpackProject(await fs.readFile(preExtSess.active.path));
        const targetPv = diskBefore.project.nodeGraph.nodes.find(n => n.type === 'part_views');
        if (targetPv) {
          const docRef = await registerGraphDocument(diskBefore.project, diskBefore.files, 'agent_front.png', png1x1, `${targetPv.id}-front`);
          targetPv.data.views.front = { ...docRef, mime: 'image/png', width: 1, height: 1 };
          const repacked = await packProject(diskBefore.project, diskBefore.files);
          await atomicWrite(preExtSess.active.path, Buffer.from(repacked.bytes));

          // Immediately trigger a concurrent local user edit + auto-save before waiting!
          await workbenchView.webContents.executeJavaScript(`(() => {
            const inp = document.getElementById('projectNameInput');
            if (inp) {
              inp.value = 'AutoSaveRaceSafe';
              inp.dispatchEvent(new Event('change', { bubbles: true }));
            }
          })()`);

          await new Promise(r => setTimeout(r, 1100));

          const uiAutoRefreshed = await workbenchView.webContents.executeJavaScript(`Boolean(
            document.querySelector('#ngNodesLayer .ng-node[data-node-id="${targetPv.id}"] .ng-view-cell img')
          )`);
          const diskAfter = await unpackProject(await fs.readFile(preExtSess.active.path));
          const pvAfter = diskAfter.project.nodeGraph.nodes.find(n => n.id === targetPv.id);
          const diskKeptAgentAsset = pvAfter?.data?.views?.front?.sha256 === docRef.sha256;
          const diskKeptUserEdit = diskAfter.project.name === 'AutoSaveRaceSafe';
          externalAgentSyncAndAutosaveSafeOk = Boolean(uiAutoRefreshed && diskKeptAgentAsset && diskKeptUserEdit);
          if (!externalAgentSyncAndAutosaveSafeOk) {
            wbCheck.externalSyncDebug = { uiAutoRefreshed, diskKeptAgentAsset, diskKeptUserEdit, nameOnDisk: diskAfter.project.name };
          }
        }
      }
      wbCheck.externalAgentSyncAndAutosaveSafeOk = externalAgentSyncAndAutosaveSafeOk;

      // A synthetic completed checkpoint exercises the real read-only trace API.
      // Never launch a provider or use an existing user workspace in a smoke test.
      const {agentWorkspace} = await import(pathToFileURL(path.join(paths.appCoreDir,'server/server-blender-agent.mjs')).href);
      const {workspaceKey:traceKey,dir:traceRoot}=await agentWorkspace(preExtSess.active.path);
      const smokeCheckpoint = '12345678-1234-4123-8123-123456789abc';
      const previousCheckpoint = '12345678-1234-4123-8123-123456789abb';
      const traceFolder = path.join(traceRoot,smokeCheckpoint);
      await fs.mkdir(path.join(traceRoot,previousCheckpoint),{recursive:true});
      await fs.writeFile(path.join(traceRoot,previousCheckpoint,'receipt.json'),JSON.stringify({id:previousCheckpoint,stage:'clay',faces:4,score:68,createdAt:new Date(Date.now()-1000).toISOString()}));
      await fs.mkdir(traceFolder,{recursive:true});
      await fs.writeFile(path.join(traceFolder,'receipt.json'),JSON.stringify({id:smokeCheckpoint,parent:previousCheckpoint,stage:'clay',faces:6,score:72,createdAt:new Date().toISOString()}));
      await fs.writeFile(path.join(traceRoot,'selected.json'),JSON.stringify({id:smokeCheckpoint}));
      const beforeFlow = await fs.readFile(preExtSess.active.path);
      wbCheck.agentFlowReadOnly = await workbenchView.webContents.executeJavaScript(`(async () => {
        document.querySelector('[data-ws-mode="canvas"]')?.click();
        const button=document.getElementById('ngAgentFlowBtn');
        const panel=document.getElementById('ngAgentFlow');
        const count=document.querySelectorAll('#ngNodesLayer .ng-node').length;
        button.click();
        const selector='[data-af=step][data-stage=clay]';
        for(let i=0;i<80 && !panel.querySelector(selector);i++) await new Promise(r=>setTimeout(r,50));
        const step=panel.querySelector(selector);
        const ok=!panel.hidden && step?.dataset.id==='${smokeCheckpoint}' && !!step.offsetWidth &&
          panel.querySelectorAll(selector).length===1 && step.querySelector('[data-af=version]')?.options.length===2 &&
          panel.querySelector('[data-af=through]')?.value==='clay' && panel.querySelector('[data-af=refine]')?.disabled;
        step?.querySelector('[data-af=prev]')?.click();
        const switched=panel.querySelector(selector)?.dataset.id==='${previousCheckpoint}' &&
          panel.querySelector('[data-af=route]')?.textContent.includes('${previousCheckpoint}');
        if (!ok || !switched) throw Error('Agent flow smoke: '+JSON.stringify({panel:panel.hidden,step:step?.dataset.id,width:step?.offsetWidth,text:panel.innerText.slice(0,400),through:panel.querySelector('[data-af=through]')?.value}));
        button.click();
        return Boolean(panel.hidden && document.querySelectorAll('#ngNodesLayer .ng-node').length===count);
      })()`);
      if (!beforeFlow.equals(await fs.readFile(preExtSess.active.path))) throw Error('Project changed during read-only trace smoke');

      const agyDrawerCheck = await workbenchView.webContents.executeJavaScript(`(() => {
        const btn = document.getElementById('ngAgySessionsBtn');
        const drawer = document.getElementById('agySessionsDrawer');
        if (!btn || !drawer) return { ok: false, reason: 'missing drawer or btn' };
        btn.click();
        const opened = !drawer.hidden;
        const missing = ['agyFollowupInput','agyDrawerResetBtn','agyQuickMasterModelSelect','agyMilestoneHost']
          .filter(id => !drawer.querySelector('#' + id));
        drawer.querySelector('#agyDrawerCloseBtn')?.click();
        const closed = drawer.hidden === true;
        return {ok: opened && !missing.length && closed, opened, missing, closed};
      })()`);
      const apiHost = new URL(workbenchSrv.url).host;
      const capJson = await (await fetch(`${workbenchSrv.url}/api/capabilities`, { headers: { host: apiHost } })).json();
      const agyStatusJson = await (await fetch(`${workbenchSrv.url}/api/agy/status`, { headers: { host: apiHost } })).json();
      const agySessJson = await (await fetch(`${workbenchSrv.url}/api/agy/sessions`, { headers: { host: apiHost } })).json();
      const agySummaryJson = await (await fetch(`${workbenchSrv.url}/api/agy/graph-summary`, { headers: { host: apiHost } })).json();
      wbCheck.agyCliSplitSessionsOk = Boolean(
        agyDrawerCheck?.ok &&
        capJson?.version === app.getVersion() &&
        capJson?.agyArchitecture === 'master-dispatch' &&
        Array.isArray(capJson?.agyStages) && capJson.agyStages.length === 5 &&
        agyStatusJson?.ok === true && Array.isArray(agyStatusJson?.stages) && agyStatusJson.stages.length === 5 &&
        agySessJson?.ok === true &&
        agySessJson?.architecture === 'master-dispatch' &&
        Boolean(agySessJson?.master) &&
        Array.isArray(agySessJson?.dispatches) &&
        ['split', 'views', 'clay', 'uv_coloring', 'scoring'].every(k => Boolean(agySessJson?.sessions?.[k])) &&
        agySummaryJson?.ok === true
      );
      if (!wbCheck.agyCliSplitSessionsOk) {
        wbCheck.agyCliDebug = { agyDrawerCheck, capJson, agyStatusJson, agySessJson, agySummaryJson };
      }

      // Exercise both workspace switches and open the real production graph twice.
      await toolbarView.webContents.executeJavaScript(`document.getElementById('tabViewport2D').click()`);
      wbCheck.live2DEntryOk = await workbenchView.webContents.executeJavaScript(`(async () => {
        // The smoke window stays hidden. Simulate foreground visibility so the
        // lazy viewport can initialize without displaying a window on the desktop.
        const hidden = document.hidden;
        if (hidden) {
          Object.defineProperty(document, 'hidden', {configurable: true, value: false});
          document.dispatchEvent(new Event('visibilitychange'));
        }
        const cards = () => [...document.querySelectorAll('#ngNodesLayer .ng-node')];
        const existing = cards().map(n => n.dataset.nodeId);
        const tab = document.querySelector('.workspace-mode-btn[data-ws-mode="viewport2d"]');
        const openGraph = async () => {
          for (let i=0; i<80 && !document.getElementById('vp2dEmptyBuildBtn')?.offsetWidth; i++)
            await new Promise(r => setTimeout(r,50));
          const button = document.getElementById('vp2dEmptyBuildBtn');
          if (!tab?.classList.contains('active') || !button?.offsetWidth || !button.textContent.includes('Live2D'))
            throw Error('Live2D production entry unavailable: '+JSON.stringify({
              mode: document.body.className, hidden: document.hidden, tab: tab?.className,
              label: button?.textContent, width: button?.offsetWidth, overlay: button?.closest('.vp2d-empty-overlay')?.hidden,
            }));
          button.click();
          if (!document.body.classList.contains('node-graph-active') ||
              !document.getElementById('ngRequestViews').textContent.includes('Live2D'))
            throw Error('Live2D branch not selected for dispatch');
          return cards().map(n => n.dataset.nodeId);
        };
        try {
          const first = await openGraph();
          tab.click();
          const second = await openGraph();
          return existing.length > 0 && existing.every(id => first.includes(id)) &&
            first.length === second.length && first.every(id => second.includes(id)) &&
            ['live2d_layers','live2d_rig','live2d_export'].every(type =>
              cards().filter(n => n.dataset.type === type && n.classList.contains('selected')).length === 1);
        } finally {
          if (hidden) {
            delete document.hidden;
            document.dispatchEvent(new Event('visibilitychange'));
          }
        }
      })()`);

      wbCheck.characterWorkshop = await workbenchView.webContents.executeJavaScript(`(async () => {
        const tab = name => document.querySelector('[data-ws-mode="'+name+'"]').click();
        const ready = async selector => {
          for(let i=0;i<80;i++){
            if (document.querySelector('#workshopPlayer '+selector)) return true;
            await new Promise(r=>setTimeout(r,50));
          }
          return false;
        };
        const modeling = document.getElementById('agySessionsDrawer');
        if (modeling.hidden) document.getElementById('ngAgySessionsBtn').click();
        const composer = document.getElementById('agyFollowupInput');
        composer.value='modeling draft';
        const drawer = document.getElementById('workshopMasterDrawer');
        const draft = drawer.querySelector('textarea');
        tab('motion');
        const playable = await ready('canvas') && await ready('.mgcp-exports');
        if (!draft.offsetWidth || draft.disabled || composer.offsetWidth || drawer.hidden) return false;
        draft.value='motion draft';
        draft.dispatchEvent(new Event('input'));
        tab('rig');
        if (draft.value || !draft.offsetWidth) return false;
        const inspect = await ready('.mgcp-bone');
        tab('expression');
        if (draft.value || !draft.offsetWidth) return false;
        const morphs = await ready('.mgcp-morph input[type=range]');
        tab('spine');
        if (draft.value || !draft.offsetWidth || !await ready('.mgw-spine-stage canvas')) return false;
        document.querySelector('#workshopLibrary section:first-child button:nth-of-type(2)').click();
        for (let i=0;i<100 && !document.querySelector('.mgw-spine-name');i++) {
          await new Promise(r=>setTimeout(r,50));
        }
        const parts = [...document.querySelectorAll('.mgw-spine-name')].map(n=>n.title);
        if (parts.join(',')!=='tail,body,fin,lure' || !document.querySelector('#workshopLibrary textarea')?.value) return false;
        tab('motion');
        if (draft.value!=='motion draft') return false;
        document.getElementById('workshopMasterToggle').click();
        if (draft.offsetWidth) return false;
        document.querySelector('#workshopJobs').click();
        const tasks = !!document.querySelector('.mgw-tasks[open]');
        document.querySelector('#workshopJobs').click();
        tab('canvas');
        return playable && inspect && morphs && tasks && document.getElementById('characterWorkshop').hidden &&
          composer.offsetWidth>0 && composer.value==='modeling draft';
      })()`);
      const sessRes = await fetch(`${workbenchSrv.url}/api/session`, { headers: { host: new URL(workbenchSrv.url).host } });
      const sessJson = await sessRes.json();
      wbCheck.projectFolders = await smokeProjectFolders();
      const smokeResult = {
        ok: true,
        version: app.getVersion(),
        packaged: app.isPackaged,
        projectsDir: paths.projectsDir,
        modsDir: paths.modsDir,
        userDownloadsDir,
        activeProjectPath: sessJson?.active?.path || null,
        workbenchChecks: wbCheck,
        cleanUserAgent: !uaCheck.ua.includes('Electron') && uaCheck.ua.includes('Chrome/'),
        webdriverHidden: uaCheck.webdriver === false,
      };
      if (
        !wbCheck.projectFolders || !wbCheck.hasModsBtn || !wbCheck.autoProductionOk || !wbCheck.agentFlowReadOnly || !wbCheck.live2DEntryOk ||
        wbCheck.canvasVisibleHeight < 300 ||
        !wbCheck.headerNoOverlap || !wbCheck.characterWorkshop ||
        wbCheck.renderedNodeCardsAfterAdd <= wbCheck.renderedNodeCardsBefore ||
        wbCheck.deluxeTemplateNodes !== 16 ||
        !wbCheck.deluxeZeroOverlap ||
        !wbCheck.smartUvRetexRendered ||
        !wbCheck.parametricRatioReady ||
        wbCheck.splitRefineDesignNodes !== 2 ||
        wbCheck.splitRefineSixViewCells !== 6 ||
        !wbCheck.blenderMcpPipelineOk ||
        !wbCheck.clayAssemblyPipelineOk ||
        !wbCheck.preAssemblyClayPreviewOk ||
        !wbCheck.hasMaskNode ||
        !wbCheck.hasImportTripoBtn ||
        !wbCheck.hasVpRigBtn ||
        !wbCheck.hasExportViewsBtn ||
        !wbCheck.hasNodeExportViewsBtn ||
        !wbCheck.lockedControlsOk ||
        !wbCheck.singleUnlockWorked ||
        wbCheck.expViewsModalRows < 2 ||
        wbCheck.multiViewSlotCount !== 4 ||
        wbCheck.matrixRowCount < 2 ||
        !wbCheck.tabSwitchRoundtripOk ||
        !wbCheck.tripoSuspendAndCanvasResponsiveOk ||
        !wbCheck.tripoAuthAndCreditsOk ||
        !wbCheck.nativeAppMenuRemoved ||
        !wbCheck.singleTopbarNoSeam ||
        !wbCheck.blenderUiMenusOk ||
        !wbCheck.compactModeWorked ||
        !wbCheck.boxSelectAndContextMenuOk ||
        !wbCheck.externalAgentSyncAndAutosaveSafeOk ||
        !wbCheck.agyCliSplitSessionsOk
      ) {
        throw new Error('Workbench UI layout, Blender UI, box-select/context-menu, template-switch, or tab-switch check failed: ' + JSON.stringify(wbCheck));
      }
      console.log('DESKTOP_SMOKE_OK ' + JSON.stringify(smokeResult));
      // Exercise the main-window close path even with another window alive.
      const auxiliary = new BaseWindow({ show: false });
      setTimeout(() => {
        win.close();
        setTimeout(() => {
          if (!auxiliary.isDestroyed()) {
            console.error('DESKTOP_EXIT_TIMEOUT');
            app.exit(1);
          }
        }, 4000);
      }, 250);
    }
  } catch (err) {
    // Closing the window while a view is loading rejects its pending navigation.
    if (cleanupStarted) return;
    console.error('DESKTOP_INIT_FAILED:', err);
    if (isSmokeTest) {
      app.exit(1);
    }
  }
});

let cleanupStarted = false;
let cleanupFinished = false;

async function shutdownServicesFast(timeoutMs = 1200) {
  clearRelayoutTimers();
  if (tabFocusImmediate) { clearImmediate(tabFocusImmediate); tabFocusImmediate = null; }
  if (tripoSuspendTimer) { clearTimeout(tripoSuspendTimer); tripoSuspendTimer = null; }
  if (statusPollTimer) { clearInterval(statusPollTimer); statusPollTimer = null; }
  if (updateRecheckTimer) { clearInterval(updateRecheckTimer); updateRecheckTimer = null; }
  if (savedNoticeTimer) { clearTimeout(savedNoticeTimer); savedNoticeTimer = null; }
  if (googleHintTimer) { clearTimeout(googleHintTimer); googleHintTimer = null; }
  const server = workbenchSrv?.server;
  await Promise.race([
    Promise.allSettled([
      piHost?.close(),
      workbenchSrv?.agyMgr?.close?.(),
      tripoDaemon?.close?.(),
      server && new Promise(resolve => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
    ]),
    new Promise(r => setTimeout(r, timeoutMs)),
  ]);
}

app.on('before-quit', (e) => {
  // Keep normal quit events for the updater. Only bypass them if shutdown stalls.
  if (cleanupFinished) return;
  if (cleanupStarted) {
    e.preventDefault();
    return;
  }
  cleanupStarted = true;
  e.preventDefault();
  setTimeout(() => app.exit(isSmokeTest ? 1 : 0), 3500).unref();
  for (const window of BaseWindow.getAllWindows()) {
    if (!window.isDestroyed() && typeof window.hide === 'function') window.hide();
  }
  shutdownServicesFast(2000).finally(() => {
    // BaseWindow does not own the lifetime of its child web contents.
    for (const view of [
      typeof workbenchView !== 'undefined' && workbenchView,
      typeof toolbarView !== 'undefined' && toolbarView,
      typeof tripoView !== 'undefined' && tripoView,
    ]) {
      const contents = view?.webContents;
      if (contents && !contents.isDestroyed()) contents.close({ waitForBeforeUnload: false });
    }
    // A Tripo login popup or a renderer's beforeunload must not veto a confirmed quit.
    for (const window of BaseWindow.getAllWindows()) {
      if (!window.isDestroyed()) window.destroy();
    }
    cleanupFinished = true;
    app.quit();
  });
});

app.on('window-all-closed', () => {
  if (!cleanupStarted) app.quit();
});
