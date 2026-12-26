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
  productionHealth,
  scanSystemBlenderCandidates,
  getPreviewGlbPath,
} from './server/server-blender.mjs';
import {createSessionManager,readProjectManifestFromFile} from './server/server-ai-session.mjs';
import {visionProbe} from './server/server-agent-runtime.mjs';
import {cliConfig,trackConfig} from './server/server-agent-config.mjs';
import {aiKeys} from './server/server-ai-keys.mjs';
import {
  createAgySessionManager,
  findAgyCliExecutable,
  validateAgyCliExecutable,
  scanSystemAgyCandidates,
} from './server/server-agy-cli.mjs';
import {AGY_STAGE_IDS} from './public/node-graph.mjs';
import {createProjectSkills} from './server/server-project-skills.mjs';
import {createMcpHost} from './server/server-mcp-host.mjs';
import {guard,publicError,MASTER_ERROR_CODES,parseFrame} from './scripts/master-schema.mjs';
import {loadAllMods,handleModsRequest} from './server/server-mods.mjs';
import {handleNodeGraphRequest} from './server/server-node-graph.mjs';
import {createWorkshopJobs} from './server/server-workshop-jobs.mjs';
import {workshopHandlers} from './server/workshop-planner.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(root, 'public');
const {version} = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));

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
  '.wasm': 'application/wasm',
  '.task': 'application/octet-stream',
  '.psd': 'application/octet-stream',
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
  sessionOptions = {},masterOptions={},callTripo,
  onTaskFinished,
} = {}) {
  let serverOrigin = '';
  let reservation = null, projectRequests = 0;
  const sessionMgr = createSessionManager({...sessionOptions, isAgyRunning: () => agyMgr.isRunning(),
    isChangingDirectory: () => !!reservation});
  const agyMgr = createAgySessionManager({
    sessionMgr,masterOptions,callTripo,
    appRoot: root,
    getServerOrigin: () => serverOrigin,
    onTaskFinished,
  });

  const mcp=createMcpHost({active:()=>sessionMgr.getState().active,dispatch:async request => {
    guard(!reservation, 'BUSY');
    projectRequests++;
    try { return await agyMgr.externalMaster(request); }
    finally { projectRequests--; }
  }});
  const workshops = createWorkshopJobs({sessionMgr,...workshopHandlers({
    findAgy:findAgyCliExecutable,
    // A queued job owns its original project identity even after the user opens
    // another project. Re-read the original archive before submitting to AI.
    archivedGroup:active=>archivedGroup(active,true),
  })});
  // The desktop starts a new server for another library. Reserve synchronously
  // before any I/O so late HTTP and external MCP calls cannot start old work.
  function reserveDirectoryChange() {
    if (reservation || projectRequests || sessionMgr.hasActiveTasks() || agyMgr.hasActiveTasks() || workshops.hasActiveTasks()) {
      throw Object.assign(Error('请等待当前任务或读写完成再切换工程目录 / Wait for tasks and project I/O to finish before switching folders'), {statusCode: 409});
    }
    const release = () => { if (reservation === release) reservation = null; };
    reservation = release;
    return release;
  }

  let groupCache;
  async function archivedGroup(active,fresh=false) {
    if (!active?.path) return;
    if (!fresh && groupCache?.path===active.path && groupCache.sha256===active.sha256) return groupCache.id;
    const project=await readProjectManifestFromFile(active.path);
    guard(project.id===active.id,'SCOPE_DENIED');
    if (!fresh) groupCache={path:active.path,sha256:active.sha256,id:project.projectGroupId};
    return project.projectGroupId;
  }

  const server = http.createServer(async (req, res) => {
    let projectRequest = false;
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
      if (pathname.startsWith('/api/')) {
        if (reservation) return sendJson(409, {error: '正在切换工程目录 / Project folder switch in progress'});
        // GET session and master endpoints may recover a publication or wake
        // a queued task. Count handler execution, not the lifetime of SSE
        // connections. Background machine/CLI probes do not own a project.
        projectRequest = ['/api/session', '/api/session/file', '/api/session/events'].includes(pathname) ||
          pathname.startsWith('/api/master/') || pathname.startsWith('/api/workshop/jobs/') ||
          (!['GET','HEAD'].includes(req.method) && pathname !== '/api/ai-config');
        if (projectRequest) projectRequests++;
      }
      if (pathname.startsWith('/api/workshop/')) {
        if (req.method==='POST' && pathname==='/api/workshop/jobs' &&
          (['motion','expression','spine'].includes(parsedUrl.searchParams.get('kind')) || parsedUrl.searchParams.get('profile')==='agent') &&
          req.headers['x-workshop-agent']!=='confirm-once') return sendJson(403,{error:'Agent confirmation required'});
        if (await workshops.handle(req,res,parsedUrl)) return;
      }

      if (pathname==='/api/project-skills' || pathname==='/api/mcp-host') {
        if (!sameOrigin(req) || !['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress) ||
            req.headers.origin && req.headers.origin!=='http://'+req.headers.host || req.headers['sec-fetch-site']==='cross-site')
          return sendJson(403,{ok:false,error:{code:'FORBIDDEN'}});
        if (!['GET','POST'].includes(req.method)) return sendJson(405,{ok:false});
        const skills=pathname==='/api/project-skills';
        try {
          let body;
          if (req.method==='GET') {
            const {groupId,projectId}=Object.fromEntries(parsedUrl.searchParams);
            body={action:skills?'list':'status',groupId:groupId||undefined,projectId:projectId||undefined};
          } else {
            if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type']??'')) return sendJson(415,{ok:false});
            const chunks=[];
            let bytes=0;
            for await (const chunk of req) {
              guard((bytes+=chunk.length)<512*1024);
              chunks.push(chunk);
            }
            body=parseFrame(Buffer.concat(chunks));
          }
          if (!skills) return sendJson(200,await mcp.manage(body));
          const mods=body.action==='list' || body.action==='select-group'?(await loadAllMods()).mods:[];
          const active=sessionMgr.getState().active,projectDir=active?.path && path.dirname(active.path);
          guard(!body.projectId || body.projectId===active?.id,'SCOPE_DENIED');
          guard(!body.projectDir || projectDir && path.resolve(body.projectDir)===path.resolve(projectDir),'SCOPE_DENIED');
          const projectGroupId=await archivedGroup(active);
          guard(sessionMgr.getState().active?.path===active?.path,'SCOPE_DENIED');
          const result=createProjectSkills({projectId:active?.id,projectDir,projectGroupId,mods}).action(body);
          if (Buffer.isBuffer(result)) {
            res.writeHead(200,{'Content-Type':'application/octet-stream','Cache-Control':'no-store',
              'Content-Disposition':'attachment; filename="project-skills.mgmod"'});
            return res.end(result);
          }
          return sendJson(200,result);
        } catch(e) {
          const error=publicError(e);
          return sendJson(MASTER_ERROR_CODES[error.code].http??400,{ok:false,error});
        }
      }
      if (pathname.startsWith('/api/master/')) {
        return await agyMgr.handleMasterRequest(req,res,pathname,parsedUrl,sendJson);
      }

      if (pathname === '/api/ai-config') {
        if (req.method !== 'POST') return sendJson(405, {error:'POST required'});
        if (!sameOrigin(req) || !['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress) ||
            (req.headers.origin && req.headers.origin !== `http://${req.headers.host}`) || req.headers['sec-fetch-site'] === 'cross-site') {
          return sendJson(403, {error:'Local access only'});
        }
        if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) return sendJson(415, {error:'JSON required'});
        let body;
        try { body = await readJsonBody(req, 64 * 1024); }
        catch { return sendJson(400, {error:'Invalid configuration request'}); }
        const action = body?.action;
        const cli = ['cli-list','cli-save','cli-routes','cli-models'].includes(action);
        const extended=['track-config','group-template','vision-probe','production-health'].includes(action);
        if (!cli && !extended && !['list','save','delete','models','test'].includes(action)) return sendJson(400, {error:'Unknown action'});
        try {
          if (extended) {
            const data=action==='vision-probe'?await visionProbe(body,{findAgy:findAgyCliExecutable}):
              action==='production-health'?await productionHealth({refresh:body.refresh===true}):await trackConfig(body);
            return sendJson(200,data);
          }
          const data = cli ? await cliConfig(action,body,findAgyCliExecutable) : await aiKeys(action,body);
          return sendJson(200,data);
        } catch (err) {
          if (extended) {
            // Only fixed validation messages and error codes cross this boundary.
            const code=/^[A-Z][A-Z0-9_]{1,63}$/.test(err.code)?err.code:'CONFIGURATION_FAILED';
            const safe=/^Invalid (?:route|model|track settings|template|channels|operation)$/.test(err.message);
            return sendJson(400,{error:safe?err.message:code});
          }
          const msg = String(err.message || 'Configuration failed').slice(0,300);
          return sendJson(400,{error:body.apiKey && typeof body.apiKey === 'string' ? msg.replaceAll(body.apiKey,'***') : msg});
        }
      }

      // --- System, Blender & agy CLI Configuration Endpoints ---
      if (pathname === '/api/capabilities' && req.method === 'GET') {
        if (!sameOrigin(req)) return sendJson(403, {error: 'Local access only'});
        const [blenderPath, agyCliPath] = await Promise.all([
          findBlender(),
          findAgyCliExecutable(),
        ]);
        return sendJson(200, {
          ok: true,
          version,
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

const VALID_EFFORTS = new Set(['low', 'medium', 'high']);

      if (pathname === '/api/system/settings' && req.method === 'GET') {
        if (!sameOrigin(req)) return sendJson(403, {error: 'Local access only'});
        const rawCfg = await readSystemSettings();
        const [blenderPath, agyCliPath] = await Promise.all([
          findBlender(),
          findAgyCliExecutable(rawCfg),
        ]);
        return sendJson(200, {
          ok: true,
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
        const patch = {};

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
        if ('agyEffort' in body) patch.agyEffort = String(body.agyEffort || '').trim().slice(0, 32);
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
      if (await handleNodeGraphRequest(req, res, pathname, sessionMgr)) return;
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
    } finally {
      if (projectRequest) projectRequests--;
    }
  });

  server.requestTimeout = 0;
  server.headersTimeout = 0;
  server.timeout = 0;
  server.keepAliveTimeout = 65000;
  function dispose() {
    workshops.close();
    mcp.close();
    agyMgr.close?.();
    sessionMgr.close?.();
  }
  server.once('close', dispose);

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, resolve);
    });
  } catch (error) {
    // A failed replacement must not leave the destination watcher alive.
    dispose();
    throw error;
  }

  const actualPort = server.address().port;
  const url = `http://${host}:${actualPort}`;
  serverOrigin = url;
  return {server, port: actualPort, url, sessionMgr, agyMgr, reserveDirectoryChange};
}

if (
  import.meta.url === `file:///${(process.argv[1] || '').replace(/\\/g, '/')}` ||
  path.resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)
) {
  startMorphoGemServer().then(({url}) => {
    console.log(`MorphoGem Studio running at ${url}`);
  });
}
