#!/usr/bin/env node
/**
 * MorphoGem Zero-Dependency Headless Edge/Chrome CDP Dynamic Live2D QA Runner (MIT License).
 *
 * Launches a local headless Chromium/Edge instance (WebGL2 via ANGLE SwiftShader) and drives
 * `window.__morphoLive2D` through pure native `fetch` + `WebSocket` CDP calls (zero npm deps!):
 *   1. 3x3 extreme head-turn grid (`ParamAngleX: -26 / 0 / +26` x `ParamAngleY: +18 / 0 / -18`,
 *      `ParamAngleZ: ±6`) composited on an offscreen browser canvas -> `qa_turn_9grid.png`
 *   2. Up to 8 quick expressions grid -> `qa_expressions_grid.png`
 *   3. 3D acrylic exploded cel view (`viewMode: 'exploded'`) -> `qa_exploded_cel.png`
 *   4. Contour-clipped live mesh view (`viewMode: 'mesh'`) -> `qa_live_mesh.png`
 *   5. Collects CDP `Runtime.exceptionThrown`, console errors, and `window.__morphoLive2D.getConsoleErrors()`
 *      -> `qa_report.json` (exits with code 2 if any runtime/console error occurred).
 *
 * Usage:
 *   node scripts/live2d/qa_render_studio.mjs [--url http://127.0.0.1:8769] [--project path/to/project.mgem] [--out out_dir] [--demo]
 */

import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

function printHelp() {
  console.log(`MorphoGem Headless CDP Live2D 2.5D QA Runner (zero npm dependencies)

Usage:
  node scripts/live2d/qa_render_studio.mjs [options]

Options:
  --url <origin>       Connect to an already running MorphoGem server (otherwise spawns one on a free port)
  --project <file>     Load a local .mgem project file into the session before QA
  --out <dir>          Output directory for QA PNGs and qa_report.json (default: ./qa_live2d_out)
  --demo               Force loading the built-in 2.5D demo avatar via window.__morphoLive2D.loadDemo()
  --browser <path>     Explicit Edge/Chrome executable path (or set env CDP_BROWSER)
  --width <px>         Browser viewport width (default: 1280)
  --height <px>        Browser viewport height (default: 900)
  --timeout <ms>       Ready timeout in milliseconds (default: 30000)
  -h, --help           Show this help text
`);
}

function parseArgs(argv) {
  const opts = {
    url: '',
    project: '',
    out: '',
    demo: false,
    browser: '',
    width: 1280,
    height: 900,
    timeout: 30000,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') {
      opts.help = true;
    } else if (a === '--demo') {
      opts.demo = true;
    } else if (a === '--url' && argv[i + 1]) {
      opts.url = argv[++i];
    } else if (a === '--project' && argv[i + 1]) {
      opts.project = argv[++i];
    } else if (a === '--out' && argv[i + 1]) {
      opts.out = argv[++i];
    } else if (a === '--browser' && argv[i + 1]) {
      opts.browser = argv[++i];
    } else if (a === '--width' && argv[i + 1]) {
      opts.width = Math.max(640, Number(argv[++i]) || 1280);
    } else if (a === '--height' && argv[i + 1]) {
      opts.height = Math.max(480, Number(argv[++i]) || 900);
    } else if (a === '--timeout' && argv[i + 1]) {
      opts.timeout = Math.max(5000, Number(argv[++i]) || 30000);
    }
  }
  return opts;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function findBrowserExecutable(explicitPath = '') {
  const candidates = [];
  if (explicitPath) candidates.push(explicitPath);
  if (process.env.CDP_BROWSER) candidates.push(process.env.CDP_BROWSER);
  if (process.env.EDGE_PATH) candidates.push(process.env.EDGE_PATH);
  if (process.env.CHROME_PATH) candidates.push(process.env.CHROME_PATH);

  if (process.platform === 'win32') {
    const localApp = process.env.LOCALAPPDATA || '';
    const pf = process.env.PROGRAMFILES || 'C:\\Program Files';
    const pf86 = process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
    candidates.push(
      path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(localApp, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(localApp, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf, 'Chromium', 'Application', 'chrome.exe')
    );
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium'
    );
  } else {
    candidates.push(
      '/usr/bin/microsoft-edge',
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser'
    );
  }

  for (const c of candidates) {
    if (c && fsSync.existsSync(c)) {
      return c;
    }
  }
  return null;
}

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
  }

  async connect(timeoutMs = 10000) {
    if (typeof WebSocket !== 'function') {
      throw Error('Global WebSocket API is unavailable; Node.js >= 22 is required for zero-dependency CDP.');
    }
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('CDP WebSocket connect timeout')), timeoutMs);
      this.ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve();
      });
      this.ws.addEventListener('error', ev => {
        clearTimeout(timer);
        reject(Error(`CDP WebSocket error: ${ev?.message || 'connection failed'}`));
      });
    });

    this.ws.addEventListener('message', ev => {
      let msg;
      try {
        msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8'));
      } catch {
        return;
      }
      if (msg.id && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(Error(`CDP ${entry.method} error: ${msg.error.message || JSON.stringify(msg.error)}`));
        } else {
          entry.resolve(msg.result || {});
        }
        return;
      }
      if (msg.method) {
        const cbs = this.listeners.get(msg.method);
        if (cbs) {
          for (const cb of cbs) {
            try { cb(msg.params || {}); } catch {}
          }
        }
      }
    });

    this.ws.addEventListener('close', () => {
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(Error('CDP WebSocket closed unexpectedly'));
      }
      this.pending.clear();
    });
  }

  on(eventName, handler) {
    if (!this.listeners.has(eventName)) this.listeners.set(eventName, []);
    this.listeners.get(eventName).push(handler);
  }

  send(method, params = {}, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        reject(Error(`CDP socket not open for ${method}`));
        return;
      }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(Error(`CDP timeout (${timeoutMs}ms) calling ${method}`));
      }, timeoutMs);
      this.pending.set(id, {resolve, reject, timer, method});
      this.ws.send(JSON.stringify({id, method, params}));
    });
  }

  async evalJs(expression, timeoutMs = 30000) {
    const res = await this.send(
      'Runtime.evaluate',
      {
        expression,
        awaitPromise: true,
        returnByValue: true,
      },
      timeoutMs
    );
    if (res.exceptionDetails) {
      const text =
        res.exceptionDetails.exception?.description ||
        res.exceptionDetails.text ||
        'Runtime evaluation exception';
      throw Error(text);
    }
    return res.result ? res.result.value : undefined;
  }

  async close() {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try { this.ws.close(); } catch {}
    }
  }
}

async function waitForCdpTarget(port, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (res.ok) {
        const list = await res.json();
        const page = list.find(t => t.type === 'page' && t.webSocketDebuggerUrl);
        if (page) return page.webSocketDebuggerUrl;
      }
    } catch {
      // keep waiting for browser startup
    }
    await sleep(180);
  }
  throw Error(`Timed out waiting for headless browser CDP endpoint on port ${port}`);
}

function decodePngDataUrl(dataUrl) {
  const str = String(dataUrl || '');
  const idx = str.indexOf(',');
  if (idx < 0) throw Error('Invalid PNG data URL returned from browser');
  return Buffer.from(str.slice(idx + 1), 'base64');
}

async function captureStageFrameDataUrl(cdp) {
  // Primary path: grab the live WebGL2 canvas inside requestAnimationFrame right after renderNow()
  const fast = await cdp.evalJs(`(async () => {
    const api = window.__morphoLive2D || {};
    const canvas = (typeof api.getCanvas === 'function' ? api.getCanvas() : null)
      || document.querySelector('#vp2dCanvas')
      || document.querySelector('#viewport2DWorkspace canvas');
    if (!canvas || canvas.width < 2 || canvas.height < 2) {
      return { ok: false, reason: 'canvas_missing' };
    }
    const rect = canvas.getBoundingClientRect();
    const waitRaf = () => new Promise(r => requestAnimationFrame(() => r()));
    await waitRaf();
    await waitRaf();

    let dataUrl = null;
    if (typeof api.capturePngDataUrl === 'function') {
      try { dataUrl = await api.capturePngDataUrl(); } catch {}
    }
    if (!dataUrl) {
      dataUrl = await new Promise(resolve => {
        requestAnimationFrame(() => {
          try { if (typeof api.renderNow === 'function') api.renderNow(); } catch {}
          try {
            const tmp = document.createElement('canvas');
            tmp.width = canvas.width;
            tmp.height = canvas.height;
            const ctx = tmp.getContext('2d');
            ctx.fillStyle = '#0f172a';
            ctx.fillRect(0, 0, tmp.width, tmp.height);
            ctx.drawImage(canvas, 0, 0);
            // Sample a grid of points to ensure the GL drawing buffer wasn't cleared
            const s = ctx.getImageData(0, 0, tmp.width, tmp.height).data;
            let nonBg = 0;
            const step = Math.max(4, Math.floor(s.length / 4 / 2000)) * 4;
            for (let i = 0; i < s.length; i += step) {
              if (Math.abs(s[i] - 15) + Math.abs(s[i + 1] - 23) + Math.abs(s[i + 2] - 42) > 12) {
                nonBg++;
              }
            }
            resolve(nonBg > 8 ? tmp.toDataURL('image/png') : null);
          } catch {
            resolve(null);
          }
        });
      });
    }
    return {
      ok: Boolean(dataUrl),
      dataUrl,
      rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
    };
  })()`);

  if (fast?.ok && fast.dataUrl) {
    return fast.dataUrl;
  }

  // Fallback path: clip CDP Page.captureScreenshot to the exact canvas bounding rect
  const rect = fast?.rect;
  if (!rect || rect.width < 2 || rect.height < 2) {
    throw Error('Unable to capture 2.5D stage canvas: canvas rect is empty');
  }
  const shot = await cdp.send('Page.captureScreenshot', {
    format: 'png',
    clip: {
      x: Math.max(0, rect.x),
      y: Math.max(0, rect.y),
      width: Math.max(2, rect.width),
      height: Math.max(2, rect.height),
      scale: 1,
    },
  });
  return `data:image/png;base64,${shot.data}`;
}

async function applyLive2DPose(
  cdp,
  {
    params = {},
    viewMode = 'stage',
    expressionId = null,
    explodedOrbit = undefined,
    stepSeconds = undefined,
    zoom = undefined,
    panX = undefined,
    panY = undefined,
    lighting = undefined,
    castShadows = undefined,
    flipX = undefined,
  } = {}
) {
  await cdp.evalJs(`(async () => {
    const api = window.__morphoLive2D || {};
    const poseArg = ${JSON.stringify({
      params,
      expressionId,
      viewMode,
      ...(explodedOrbit !== undefined ? {explodedOrbit} : {}),
      ...(stepSeconds !== undefined ? {stepSeconds} : {}),
      ...(zoom !== undefined ? {zoom} : {}),
      ...(panX !== undefined ? {panX} : {}),
      ...(panY !== undefined ? {panY} : {}),
      ...(lighting !== undefined ? {lighting} : {}),
      ...(castShadows !== undefined ? {castShadows} : {}),
      ...(flipX !== undefined ? {flipX} : {}),
    })};

    if (typeof api.setDeterministic === 'function') {
      api.setDeterministic(true);
    }
    if (typeof api.setPose === 'function') {
      await api.setPose(poseArg);
    } else {
      if (poseArg.viewMode) {
        const btn = document.querySelector('[data-view-mode="' + poseArg.viewMode + '"]');
        if (btn && !btn.classList.contains('active')) btn.click();
      }
      if (typeof api.setParams === 'function') {
        api.setParams(poseArg.params || {});
      }
    }
    if (typeof api.renderNow === 'function') {
      api.renderNow();
    }
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  })()`);
}

async function composeGridInBrowser(cdp, {title, cols, rows, cellW, cellH, tiles}) {
  // Pass tile PNG data URLs to an offscreen browser 2D canvas and draw clean labeled grid
  const dataUrl = await cdp.evalJs(`(async () => {
    const title = ${JSON.stringify(title)};
    const cols = ${JSON.stringify(cols)};
    const rows = ${JSON.stringify(rows)};
    const cellW = ${JSON.stringify(cellW)};
    const cellH = ${JSON.stringify(cellH)};
    const tiles = ${JSON.stringify(tiles)};

    const pad = 12;
    const headerH = 38;
    const labelH = 26;
    const totalW = cols * cellW + (cols + 1) * pad;
    const totalH = headerH + rows * (cellH + labelH) + (rows + 1) * pad;

    const canvas = document.createElement('canvas');
    canvas.width = totalW;
    canvas.height = totalH;
    const ctx = canvas.getContext('2d');

    ctx.fillStyle = '#0b1120';
    ctx.fillRect(0, 0, totalW, totalH);

    // Header bar
    ctx.fillStyle = '#1e293b';
    ctx.fillRect(0, 0, totalW, headerH);
    ctx.fillStyle = '#f8fafc';
    ctx.font = 'bold 16px "Segoe UI", system-ui, sans-serif';
    ctx.textBaseline = 'middle';
    ctx.fillText(title, pad, headerH / 2);

    const loadImg = src => new Promise((resolve, reject) => {
      const im = new Image();
      im.onload = () => resolve(im);
      im.onerror = () => reject(new Error('Failed to decode tile image'));
      im.src = src;
    });

    for (let i = 0; i < tiles.length; i++) {
      const t = tiles[i];
      const col = i % cols;
      const row = Math.floor(i / cols);
      const x = pad + col * (cellW + pad);
      const y = headerH + pad + row * (cellH + labelH + pad);

      // Cell container
      ctx.fillStyle = '#111827';
      ctx.fillRect(x, y, cellW, cellH + labelH);
      ctx.strokeStyle = '#334155';
      ctx.lineWidth = 1;
      ctx.strokeRect(x + 0.5, y + 0.5, cellW - 1, cellH + labelH - 1);

      // Top label strip
      ctx.fillStyle = '#1e293b';
      ctx.fillRect(x + 1, y + 1, cellW - 2, labelH - 1);
      ctx.fillStyle = '#38bdf8';
      ctx.font = '600 13px Consolas, "Segoe UI", monospace';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(t.label || ''), x + 8, y + labelH / 2);

      // Fit tile image cleanly inside cell
      const im = await loadImg(t.dataUrl);
      const scale = Math.min(cellW / Math.max(1, im.width), cellH / Math.max(1, im.height));
      const dw = Math.round(im.width * scale);
      const dh = Math.round(im.height * scale);
      const dx = x + Math.floor((cellW - dw) / 2);
      const dy = y + labelH + Math.floor((cellH - dh) / 2);
      ctx.drawImage(im, dx, dy, dw, dh);
    }

    return canvas.toDataURL('image/png');
  })()`, 60000);
  return decodePngDataUrl(dataUrl);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return 0;
  }

  const outDir = path.resolve(opts.out || path.join(process.cwd(), 'qa_live2d_out'));
  await fs.mkdir(outDir, {recursive: true});

  const browserExe = findBrowserExecutable(opts.browser);
  if (!browserExe) {
    const errReport = {
      ok: false,
      error: 'No Edge/Chrome browser found. Install Microsoft Edge or Google Chrome, or set CDP_BROWSER.',
    };
    console.log(JSON.stringify(errReport, null, 2));
    return 1;
  }

  let tempServer = null;
  let tempServerDir = '';
  let baseUrl = opts.url ? opts.url.replace(/\/+$/, '') : '';
  let browserProc = null;
  let userDataDir = '';
  let cdp = null;

  const runtimeExceptions = [];
  const cdpConsoleErrors = [];
  const startedAt = new Date().toISOString();

  try {
    // 1. Start isolated ephemeral MorphoGem server when --url is not supplied
    if (!baseUrl) {
      tempServerDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mgem-qa-srv-'));
      const {startMorphoGemServer} = await import('../../server.mjs');
      const srv = await startMorphoGemServer({
        port: 0,
        host: '127.0.0.1',
        sessionOptions: {
          directory: path.join(tempServerDir, 'Projects'),
          stateFile: path.join(tempServerDir, 'session.json'),
        },
      });
      tempServer = srv.server;
      baseUrl = srv.url;
    }

    // 2. Pre-load .mgem project via /api/session/open if --project is specified
    let loadedProjectPath = null;
    if (opts.project) {
      const absProj = path.resolve(opts.project);
      const projBytes = await fs.readFile(absProj);
      const openRes = await fetch(`${baseUrl}/api/session/open`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          Origin: baseUrl,
        },
        body: projBytes,
      });
      if (!openRes.ok) {
        const msg = await openRes.text().catch(() => openRes.statusText);
        throw Error(`Failed to open project via /api/session/open (${openRes.status}): ${msg}`);
      }
      loadedProjectPath = absProj;
    }

    // 3. Launch headless Edge/Chrome with SwiftShader WebGL2 & remote debugging
    const cdpPort = await getFreePort();
    userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mgem-qa-cdp-'));
    const launchArgs = [
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${userDataDir}`,
      '--headless=new',
      '--enable-webgl',
      '--use-gl=angle',
      '--use-angle=swiftshader',
      '--enable-unsafe-swiftshader',
      '--ignore-gpu-blocklist',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      `--window-size=${opts.width},${opts.height}`,
      'about:blank',
    ];
    browserProc = spawn(browserExe, launchArgs, {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
    });

    const wsUrl = await waitForCdpTarget(cdpPort, 15000);
    cdp = new CdpClient(wsUrl);
    await cdp.connect(10000);

    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: opts.width,
      height: opts.height,
      deviceScaleFactor: 1,
      mobile: false,
    });

    cdp.on('Runtime.exceptionThrown', params => {
      const details = params?.exceptionDetails || {};
      runtimeExceptions.push({
        text: details.text || 'Uncaught exception',
        description: details.exception?.description || '',
        url: details.url || '',
        lineNumber: details.lineNumber ?? null,
        columnNumber: details.columnNumber ?? null,
      });
    });

    cdp.on('Runtime.consoleAPICalled', params => {
      if (params?.type === 'error') {
        const msg = (params.args || [])
          .map(a => a.description || a.value || a.type || '')
          .join(' ')
          .trim();
        if (msg) cdpConsoleErrors.push(msg);
      }
    });

    // 4. Open MorphoGem Studio and switch to 2.5D Live2D Viewport
    await cdp.send('Page.navigate', {url: baseUrl});

    const deadline = Date.now() + opts.timeout;
    while (Date.now() < deadline) {
      const readyDom = await cdp.evalJs(`Boolean(
        document.readyState === 'complete' &&
        document.querySelector('[data-ws-mode="viewport2d"]')
      )`).catch(() => false);
      if (readyDom) break;
      await sleep(150);
    }

    // Give project bootstrap a brief moment if --project was pre-loaded
    if (loadedProjectPath) {
      await sleep(600);
    }

    await cdp.evalJs(`(() => {
      const btn = document.querySelector('[data-ws-mode="viewport2d"]');
      if (!btn) throw new Error('2.5D viewport workspace switch button not found');
      btn.click();
    })()`);

    // Wait for window.__morphoLive2D to mount
    let hasHook = false;
    while (Date.now() < deadline) {
      hasHook = await cdp.evalJs(`Boolean(window.__morphoLive2D)`).catch(() => false);
      if (hasHook) break;
      await sleep(150);
    }
    if (!hasHook) {
      throw Error('Timed out waiting for window.__morphoLive2D hook on 2.5D viewport');
    }

    // Load demo character if requested or no project was provided
    if (opts.demo || !loadedProjectPath) {
      await cdp.evalJs(`(async () => {
        const api = window.__morphoLive2D;
        if (api && typeof api.loadDemo === 'function') {
          await api.loadDemo();
        } else {
          const b = document.querySelector('#vp2dLoadDemoBtn') || document.querySelector('#vp2dEmptyDemoBtn');
          if (b) b.click();
        }
      })()`);
    }

    // Wait for window.__morphoLive2D.ready === true
    let isReady = false;
    while (Date.now() < deadline) {
      isReady = await cdp.evalJs(`Boolean(window.__morphoLive2D && window.__morphoLive2D.ready)`).catch(() => false);
      if (isReady) break;
      await sleep(150);
    }
    if (!isReady) {
      throw Error('Timed out waiting for window.__morphoLive2D.ready === true');
    }

    // Enable deterministic mode (freeze idle jitter/blink/mouse drift)
    await cdp.evalJs(`(() => {
      if (typeof window.__morphoLive2D?.setDeterministic === 'function') {
        window.__morphoLive2D.setDeterministic(true);
      }
    })()`);

    // Compute automatic head+shoulders close-up framing for 9-grid & expressions
    const closeupCam = await cdp.evalJs(`(() => {
      const s = window.__morphoLive2D?.getRigSummary?.();
      const cw = s?.canvas?.width || 1024;
      const ch = s?.canvas?.height || 1024;
      const hr = s?.headRegion;
      if (hr && hr.height > 10) {
        const targetSpan = Math.max(hr.height * 2.55, hr.width * 2.8);
        const zoom = Math.min(3.4, Math.max(1.25, (ch * 1.18) / targetSpan));
        const headCx = hr.x + hr.width * 0.5;
        const headCy = hr.y + hr.height * 0.62;
        const panX = headCx - cw * 0.5;
        const panY = headCy - (ch * 0.5 - ch * 0.032);
        return { zoom, panX, panY };
      }
      return { zoom: 1.0, panX: 0, panY: 0 };
    })()`).catch(() => ({zoom: 1.0, panX: 0, panY: 0}));

    // 5. Capture 3x3 extreme head-turn grid (ParamAngleX: -26/0/+26 x ParamAngleY: +18/0/-18, ParamAngleZ: ±6)
    const turnAnglesX = [-26, 0, 26];
    const turnAnglesY = [18, 0, -18];
    const turnTiles = [];
    for (const ay of turnAnglesY) {
      for (const ax of turnAnglesX) {
        const az = ax < 0 ? -6 : ax > 0 ? 6 : 0;
        await applyLive2DPose(cdp, {
          params: {
            ParamAngleX: ax,
            ParamAngleY: ay,
            ParamAngleZ: az,
            ParamEyeLOpen: 1,
            ParamEyeROpen: 1,
            ParamMouthOpenY: 0,
          },
          viewMode: 'stage',
          lighting: true,
          castShadows: true,
          zoom: closeupCam.zoom,
          panX: closeupCam.panX,
          panY: closeupCam.panY,
          expressionId: null,
        });
        const frameUrl = await captureStageFrameDataUrl(cdp);
        const label = `X:${ax >= 0 ? '+' : ''}${ax}°  Y:${ay >= 0 ? '+' : ''}${ay}°  Z:${az >= 0 ? '+' : ''}${az}°`;
        turnTiles.push({label, dataUrl: frameUrl});
      }
    }

    const turnGridPath = path.join(outDir, 'qa_turn_9grid.png');
    const turnGridBuf = await composeGridInBrowser(cdp, {
      title: 'MorphoGem 2.5D QA — 3x3 Extreme Head Turn Grid (ParamAngleX/Y/Z)',
      cols: 3,
      rows: 3,
      cellW: 360,
      cellH: 400,
      tiles: turnTiles,
    });
    await fs.writeFile(turnGridPath, turnGridBuf);

    // 6. Capture quick expressions grid (up to 8 expressions)
    const expressions = await cdp.evalJs(`(() => {
      const api = window.__morphoLive2D || {};
      let list = [];
      if (typeof api.getRigSummary === 'function') {
        list = api.getRigSummary()?.expressions || [];
      } else if (typeof api.getExpressions === 'function') {
        list = api.getExpressions() || [];
      } else if (typeof api.getRig === 'function') {
        list = api.getRig()?.expressions || [];
      } else if (Array.isArray(api.expressions)) {
        list = api.expressions;
      }
      return list.slice(0, 8).map(e => ({
        id: String(e.id || ''),
        name: String(e.name || e.id || ''),
      }));
    })()`);

    const exprTiles = [];
    if (Array.isArray(expressions) && expressions.length > 0) {
      for (const expr of expressions) {
        await applyLive2DPose(cdp, {
          params: {},
          viewMode: 'stage',
          lighting: true,
          castShadows: true,
          zoom: closeupCam.zoom,
          panX: closeupCam.panX,
          panY: closeupCam.panY,
          expressionId: expr.id,
        });
        const frameUrl = await captureStageFrameDataUrl(cdp);
        exprTiles.push({label: `${expr.name} (${expr.id})`, dataUrl: frameUrl});
      }
    } else {
      await applyLive2DPose(cdp, {
        params: {ParamAngleX: 0, ParamAngleY: 0, ParamAngleZ: 0},
        viewMode: 'stage',
        lighting: true,
        castShadows: true,
        zoom: closeupCam.zoom,
        panX: closeupCam.panX,
        panY: closeupCam.panY,
        expressionId: null,
      });
      const frameUrl = await captureStageFrameDataUrl(cdp);
      exprTiles.push({label: 'Neutral (no expressions declared)', dataUrl: frameUrl});
    }

    const exprCols = Math.min(4, Math.max(1, exprTiles.length));
    const exprRows = Math.ceil(exprTiles.length / exprCols);
    const exprGridPath = path.join(outDir, 'qa_expressions_grid.png');
    const exprGridBuf = await composeGridInBrowser(cdp, {
      title: `MorphoGem 2.5D QA — Quick Expressions (${exprTiles.length})`,
      cols: exprCols,
      rows: exprRows,
      cellW: 340,
      cellH: 380,
      tiles: exprTiles,
    });
    await fs.writeFile(exprGridPath, exprGridBuf);

    // 7. Capture viewMode: 'exploded' (3D acrylic cel-film depth peel, full-body framing)
    await applyLive2DPose(cdp, {
      params: {ParamAngleX: 16, ParamAngleY: 6, ParamAngleZ: 3},
      viewMode: 'exploded',
      zoom: 1.0,
      panX: 0,
      panY: 0,
      expressionId: null,
      explodedOrbit: 0.48,
    });
    const explodedPath = path.join(outDir, 'qa_exploded_cel.png');
    const explodedUrl = await captureStageFrameDataUrl(cdp);
    await fs.writeFile(explodedPath, decodePngDataUrl(explodedUrl));

    // 8. Capture viewMode: 'mesh' (contour-clipped live mesh wireframe, full-body framing)
    await applyLive2DPose(cdp, {
      params: {ParamAngleX: 0, ParamAngleY: 0, ParamAngleZ: 0},
      viewMode: 'mesh',
      zoom: 1.0,
      panX: 0,
      panY: 0,
      expressionId: null,
    });
    const meshPath = path.join(outDir, 'qa_live_mesh.png');
    const meshUrl = await captureStageFrameDataUrl(cdp);
    await fs.writeFile(meshPath, decodePngDataUrl(meshUrl));

    // 9. Collect hook console errors & build final QA report
    const hookConsoleErrors = await cdp.evalJs(`(() => {
      const api = window.__morphoLive2D;
      if (api && typeof api.getConsoleErrors === 'function') {
        const errs = api.getConsoleErrors();
        return Array.isArray(errs) ? errs.map(String) : [];
      }
      return [];
    })()`).catch(() => []);

    const rigSummary = await cdp.evalJs(`(() => {
      const api = window.__morphoLive2D || {};
      if (typeof api.getRigSummary === 'function') {
        return api.getRigSummary();
      }
      const rig = typeof api.getRig === 'function' ? api.getRig() : null;
      return rig
        ? {
            characterId: rig.characterId || null,
            name: rig.name || null,
            layerCount: Array.isArray(rig.layers) ? rig.layers.length : 0,
            expressionCount: Array.isArray(rig.expressions) ? rig.expressions.length : 0,
          }
        : null;
    })()`).catch(() => null);

    const allConsoleErrors = [...new Set([...cdpConsoleErrors, ...hookConsoleErrors])];
    const hasErrors = runtimeExceptions.length > 0 || allConsoleErrors.length > 0;

    const report = {
      ok: !hasErrors,
      startedAt,
      finishedAt: new Date().toISOString(),
      url: baseUrl,
      browser: browserExe,
      project: loadedProjectPath,
      demo: Boolean(opts.demo || !loadedProjectPath),
      rig: rigSummary,
      outputs: {
        turn9Grid: turnGridPath,
        expressionsGrid: exprGridPath,
        explodedCel: explodedPath,
        liveMesh: meshPath,
      },
      expressionsCaptured: exprTiles.length,
      runtimeExceptions,
      consoleErrors: allConsoleErrors,
    };

    const reportPath = path.join(outDir, 'qa_report.json');
    await fs.writeFile(reportPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
    console.log(JSON.stringify({...report, reportPath}, null, 2));
    return hasErrors ? 2 : 0;
  } catch (err) {
    const failReport = {
      ok: false,
      startedAt,
      finishedAt: new Date().toISOString(),
      url: baseUrl,
      browser: browserExe,
      error: err?.message || String(err),
      runtimeExceptions,
      consoleErrors: cdpConsoleErrors,
    };
    try {
      await fs.writeFile(path.join(outDir, 'qa_report.json'), JSON.stringify(failReport, null, 2) + '\n', 'utf8');
    } catch {}
    console.log(JSON.stringify(failReport, null, 2));
    return 2;
  } finally {
    if (cdp) await cdp.close().catch(() => {});
    if (browserProc && !browserProc.killed) {
      try { browserProc.kill(); } catch {}
    }
    if (tempServer) {
      await new Promise(resolve => tempServer.close(() => resolve()));
    }
    if (userDataDir) {
      await fs.rm(userDataDir, {recursive: true, force: true}).catch(() => {});
    }
    if (tempServerDir) {
      await fs.rm(tempServerDir, {recursive: true, force: true}).catch(() => {});
    }
  }
}

main().then(code => {
  process.exit(code);
});
