// MorphoGem Clean-Room Local Studio HTTP Server
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {
  sameOrigin,
  readSystemSettings,
  writeSystemSettings,
  validateBlenderExecutable,
  findBlender,
  findBundledPython,
  findVisionPython,
  scanSystemBlenderCandidates,
  getPreviewGlbPath,
} from './server-blender.mjs';
import {createSessionManager} from './server-ai-session.mjs';
import {imageSettings, imageSettingsPatch, probeBanana} from './server-banana.mjs';
import {schedulerSettings, schedulerSettingsPatch} from './public/scheduler-settings.mjs';
import {
  createAgySessionManager,
  findAgyCliExecutable,
  validateAgyCliExecutable,
  scanSystemAgyCandidates,
} from './server-agy-cli.mjs';
import {AGY_STAGE_IDS} from './public/node-graph.mjs';
import {handleModsRequest} from './server-mods.mjs';
import {handleNodeGraphRequest} from './server-node-graph.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(root, 'public');

const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.glb': 'model/gltf-binary',
  '.txt': 'text/plain; charset=utf-8',
});

async function readJsonBody(req, maxBytes = 256 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const c of req) {
    total += c.length;
    if (total > maxBytes) throw Error('JSON body too large');
    chunks.push(c);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

export async function startMorphoGemServer({
  port = Number(process.env.PORT || 8766),
  host = '127.0.0.1',
  sessionOptions = {},
} = {}) {
  let serverOrigin = '';
  const sessionMgr = createSessionManager({...sessionOptions, isAgyRunning: () => agyMgr.isRunning()});
  const agyMgr = createAgySessionManager({
    sessionMgr,
    appRoot: root,
    getServerOrigin: () => serverOrigin,
  });

  const server = http.createServer(async (req, res) => {
    const sendJson = (code, obj) => {
      res.writeHead(code, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify(obj));
    };

    try {
      const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
      const pathname = decodeURIComponent(parsedUrl.pathname);

      // --- System, Blender & agy CLI Configuration Endpoints ---
      if (pathname === '/api/capabilities' && req.method === 'GET') {
        if (!sameOrigin(req)) return sendJson(403, {error: 'Local access only'});
        const [blenderPath, agyCliPath] = await Promise.all([
          findBlender(),
          findAgyCliExecutable(),
        ]);
        return sendJson(200, {
          ok: true,
          version: '2.6.0-beta.1',
          blenderAvailable: Boolean(blenderPath),
          blenderPath: blenderPath || null,
          agyCliAvailable: Boolean(agyCliPath),
          agyCliPath: agyCliPath || null,
          agyArchitecture: 'master-dispatch',
          agyStages: AGY_STAGE_IDS,
        });
      }

function sanitizeStageMap(raw, {allowedValues = null, maxLen = 120} = {}) {
  const out = {};
  for (const id of AGY_STAGE_IDS) {
    const val = raw && typeof raw === 'object' ? String(raw[id] || '').trim().slice(0, maxLen) : '';
    if (allowedValues && val && !allowedValues.has(val)) {
      out[id] = '';
    } else {
      out[id] = val;
    }
  }
  return out;
}

const VALID_EFFORTS = new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max']);

      if (pathname === '/api/system/banana-status' && req.method === 'POST') {
        if (!sameOrigin(req)) return sendJson(403, {error: 'Local access only'});
        const body = await readJsonBody(req);
        try {
          return sendJson(200, await probeBanana(body.bananaPath));
        } catch (err) { return sendJson(400, {ok:false, error:err.message}); }
      }

      if (pathname === '/api/system/settings' && req.method === 'GET') {
        if (!sameOrigin(req)) return sendJson(403, {error: 'Local access only'});
        const rawCfg = await readSystemSettings();
        const [blenderPath, agyCliPath] = await Promise.all([
          findBlender(),
          findAgyCliExecutable(rawCfg),
        ]);
        return sendJson(200, {
          ok: true,
          ...imageSettings(rawCfg),
          scheduler: schedulerSettings(rawCfg),
          configuredRaw: rawCfg.blenderPath || '',
          blenderPath: blenderPath || '',
          blenderValid: Boolean(blenderPath),
          agyConfiguredRaw: rawCfg.agyCliPath || '',
          agyCliPath: agyCliPath || '',
          agyValid: Boolean(agyCliPath),
          agyModel: rawCfg.agyModel || '',
          agyEffort: rawCfg.agyEffort || '',
          agyMasterModel: rawCfg.agyMasterModel || '',
          agyMasterEffort: rawCfg.agyMasterEffort || '',
          agyWorkerModel: rawCfg.agyWorkerModel || '',
          agyWorkerEffort: rawCfg.agyWorkerEffort || '',
          agyStageModels: sanitizeStageMap(rawCfg.agyStageModels, {maxLen: 120}),
          agyStageEfforts: sanitizeStageMap(rawCfg.agyStageEfforts, {allowedValues: VALID_EFFORTS, maxLen: 32}),
          agyAutoApprove: rawCfg.agyAutoApprove !== false,
          agyTimeoutSec: Number.isFinite(Number(rawCfg.agyTimeoutSec)) ? Number(rawCfg.agyTimeoutSec) : 0,
        });
      }

      if (pathname === '/api/system/settings' && (req.method === 'PUT' || req.method === 'POST')) {
        if (!sameOrigin(req)) return sendJson(403, {error: 'Local access only'});
        const body = await readJsonBody(req);
        const rawExisting = await readSystemSettings();
        let patch;
        try {
          patch = {
            ...schedulerSettingsPatch(body, rawExisting),
            ...await imageSettingsPatch(body, rawExisting),
          };
        } catch (err) { return sendJson(400, {ok:false, error:err.message}); }

        if ('blenderPath' in body) {
          const rawInput = String(body.blenderPath || '').trim();
          if (!rawInput) {
            delete process.env.BLENDER;
            patch.blenderPath = '';
          } else {
            const validated = await validateBlenderExecutable(rawInput);
            if (!validated) {
              return sendJson(400, {
                error: 'Invalid Blender path: please select blender.exe (Blender 4.2 ~ 5.2 recommended). / 无效的 Blender 路径：请选择本机安装的 blender.exe 可执行文件。',
              });
            }
            process.env.BLENDER = validated;
            const py = await findVisionPython();
            if (py) process.env.PYTHON = py;
            patch.blenderPath = validated;
          }
        }

        if ('agyCliPath' in body) {
          const rawAgy = String(body.agyCliPath || '').trim();
          if (!rawAgy) {
            patch.agyCliPath = '';
          } else {
            const validatedAgy = await validateAgyCliExecutable(rawAgy);
            if (!validatedAgy) {
              return sendJson(400, {
                error: 'Invalid agy CLI path: please select agy.exe / agy.cmd / agy binary. / 无效的 agy CLI 路径：请选择有效的 agy 可执行文件。',
              });
            }
            patch.agyCliPath = validatedAgy;
          }
        }

        if ('agyModel' in body) patch.agyModel = String(body.agyModel || '').trim().slice(0, 120);
        if ('agyEffort' in body) {
          const v = String(body.agyEffort || '').trim().slice(0, 32);
          patch.agyEffort = !v || VALID_EFFORTS.has(v) ? v : '';
        }
        if ('agyMasterModel' in body) patch.agyMasterModel = String(body.agyMasterModel || '').trim().slice(0, 120);
        if ('agyMasterEffort' in body) {
          const v = String(body.agyMasterEffort || '').trim().slice(0, 32);
          patch.agyMasterEffort = !v || VALID_EFFORTS.has(v) ? v : '';
        }
        if ('agyWorkerModel' in body) patch.agyWorkerModel = String(body.agyWorkerModel || '').trim().slice(0, 120);
        if ('agyWorkerEffort' in body) {
          const v = String(body.agyWorkerEffort || '').trim().slice(0, 32);
          patch.agyWorkerEffort = !v || VALID_EFFORTS.has(v) ? v : '';
        }
        if ('agyStageModels' in body) {
          const baseMap = sanitizeStageMap(rawExisting.agyStageModels, {maxLen: 120});
          if (body.agyStageModels && typeof body.agyStageModels === 'object') {
            for (const id of AGY_STAGE_IDS) {
              if (id in body.agyStageModels) {
                baseMap[id] = String(body.agyStageModels[id] || '').trim().slice(0, 120);
              }
            }
            patch.agyStageModels = baseMap;
          } else {
            patch.agyStageModels = sanitizeStageMap({}, {maxLen: 120});
          }
        }
        if ('agyStageEfforts' in body) {
          const baseMap = sanitizeStageMap(rawExisting.agyStageEfforts, {allowedValues: VALID_EFFORTS, maxLen: 32});
          if (body.agyStageEfforts && typeof body.agyStageEfforts === 'object') {
            for (const id of AGY_STAGE_IDS) {
              if (id in body.agyStageEfforts) {
                const v = String(body.agyStageEfforts[id] || '').trim().slice(0, 32);
                baseMap[id] = !v || VALID_EFFORTS.has(v) ? v : '';
              }
            }
            patch.agyStageEfforts = baseMap;
          } else {
            patch.agyStageEfforts = sanitizeStageMap({}, {allowedValues: VALID_EFFORTS, maxLen: 32});
          }
        }
        if ('agyAutoApprove' in body) patch.agyAutoApprove = Boolean(body.agyAutoApprove);
        if ('agyTimeoutSec' in body) {
          const sec = Number(body.agyTimeoutSec);
          patch.agyTimeoutSec = Number.isFinite(sec) && sec >= 0 ? Math.min(3600, Math.round(sec)) : 0;
        }

        const merged = Object.keys(patch).length ? await writeSystemSettings(patch) : rawExisting;
        // Do not switch the running CLI if persistence failed.
        if ('agyCliPath' in patch) {
          if (patch.agyCliPath) process.env.AGY_CLI = patch.agyCliPath;
          else delete process.env.AGY_CLI;
        }
        const [blenderPath, agyCliPath] = await Promise.all([
          findBlender(),
          findAgyCliExecutable(merged),
        ]);
        return sendJson(200, {
          ok: true,
          ...imageSettings(merged),
          scheduler: schedulerSettings(merged),
          agyConfiguredRaw: merged.agyCliPath || '',
          blenderPath: blenderPath || '',
          blenderValid: Boolean(blenderPath),
          agyCliPath: agyCliPath || '',
          agyValid: Boolean(agyCliPath),
          agyModel: merged.agyModel || '',
          agyEffort: merged.agyEffort || '',
          agyMasterModel: merged.agyMasterModel || '',
          agyMasterEffort: merged.agyMasterEffort || '',
          agyWorkerModel: merged.agyWorkerModel || '',
          agyWorkerEffort: merged.agyWorkerEffort || '',
          agyStageModels: sanitizeStageMap(merged.agyStageModels, {maxLen: 120}),
          agyStageEfforts: sanitizeStageMap(merged.agyStageEfforts, {allowedValues: VALID_EFFORTS, maxLen: 32}),
          agyAutoApprove: merged.agyAutoApprove !== false,
          agyTimeoutSec: Number.isFinite(Number(merged.agyTimeoutSec)) ? Number(merged.agyTimeoutSec) : 0,
        });
      }

      if (pathname === '/api/system/scan-blender' && req.method === 'GET') {
        if (!sameOrigin(req)) return sendJson(403, {error: 'Local access only'});
        const candidates = await scanSystemBlenderCandidates();
        return sendJson(200, {ok: true, candidates});
      }

      if (pathname === '/api/system/scan-agy' && req.method === 'GET') {
        if (!sameOrigin(req)) return sendJson(403, {error: 'Local access only'});
        const candidates = await scanSystemAgyCandidates();
        return sendJson(200, {ok: true, candidates});
      }

      // --- Cached GLB Viewport Proxy ---
      if (pathname.startsWith('/api/preview-glb/') && req.method === 'GET') {
        if (!sameOrigin(req)) return sendJson(403, {error: 'Local access only'});
        const hash = pathname.slice('/api/preview-glb/'.length).replace(/\.glb$/i, '');
        const glbPath = getPreviewGlbPath(hash);
        if (!glbPath) return sendJson(404, {error: 'Invalid hash'});
        try {
          const buf = await fs.readFile(glbPath);
          res.writeHead(200, {
            'Content-Type': 'model/gltf-binary',
            'Content-Length': buf.length,
            'Cache-Control': 'public, max-age=86400',
          });
          res.end(buf);
          return;
        } catch {
          return sendJson(404, {error: 'No cached GLB proxy'});
        }
      }

      // --- Mods, Node-Graph, agy CLI, and Session Routers ---
      if (await handleModsRequest(req, res, pathname)) return;
      if (await handleNodeGraphRequest(req, res, pathname)) return;
      if (await agyMgr.handleAgyRequest(req, res, pathname)) return;
      if (await sessionMgr.handleSessionRequest(req, res, pathname)) return;

      // --- Static Frontend Assets (`public/`) ---
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return sendJson(405, {error: 'Method not allowed'});
      }
      const relReq = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      const resolvedFile = path.resolve(publicDir, relReq);
      if (resolvedFile !== publicDir && !resolvedFile.startsWith(publicDir + path.sep)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }

      try {
        const st = await fs.stat(resolvedFile);
        if (!st.isFile()) throw Error('Not a file');
        const ext = path.extname(resolvedFile).toLowerCase();
        const mime = MIME_TYPES[ext] || 'application/octet-stream';
        const data = await fs.readFile(resolvedFile);
        res.writeHead(200, {
          'Content-Type': mime,
          'Content-Length': data.length,
          'Cache-Control': 'no-cache',
        });
        if (req.method === 'HEAD') res.end();
        else res.end(data);
      } catch {
        res.writeHead(404, {'Content-Type': 'text/plain; charset=utf-8'});
        res.end('Not Found');
      }
    } catch (err) {
      if (!res.headersSent) {
        sendJson(500, {error: err?.message || String(err)});
      } else {
        res.end();
      }
    }
  });

  server.requestTimeout = 0;
  server.headersTimeout = 0;
  server.timeout = 0;
  server.keepAliveTimeout = 65000;
  server.on('close', () => {
    agyMgr.close?.();
    sessionMgr.close?.();
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });

  const actualPort = server.address().port;
  const url = `http://${host}:${actualPort}`;
  serverOrigin = url;
  return {server, port: actualPort, url, sessionMgr, agyMgr};
}

if (
  import.meta.url === `file:///${(process.argv[1] || '').replace(/\\/g, '/')}` ||
  path.resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)
) {
  startMorphoGemServer().then(({url}) => {
    console.log(`MorphoGem Studio running at ${url}`);
  });
}
