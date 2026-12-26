import fs from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import os from 'node:os';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {findBlender, findBundledPython, sameOrigin, atomicWrite} from './server-blender.mjs';
import {unpackProject, packProject, zipStore} from './public/mgem-project.mjs';
import {exportSingleMeshArchive,sendExportDownload} from './scripts/agent-export.mjs';
import {
  GRAPH_VIEWS_4,
  ensureNodeGraph,
  getNode,
  isMeshNodeType,
  resolveUpstreamViewsNode,
  incomingEdges,
  nodeInputStamp,
  connectedAssemblyMeshes,
  pruneUnusedGraphDocuments,
} from './public/node-graph.mjs';
import {registerMeshCandidatesIntoNode, runScoreBlenderNode} from './scripts/node-graph-cli.mjs';
import {runApplyUvColoringNode, runApplyPbrMaterialNode} from './scripts/blender-ops-cli.mjs';
import {DAEMON_STATE_FILE} from './tripo_mcp/daemon.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const BLENDER_MCP_LIVE_PORT = Number(process.env.ATOMIC_BLENDER_MCP_PORT || 9879);

function probeBlenderLiveBridge(timeoutMs = 350) {
  return new Promise(resolve => {
    let settled = false;
    const done = payload => {
      if (settled) return;
      settled = true;
      resolve(payload);
    };
    const sock = net.createConnection({host: '127.0.0.1', port: BLENDER_MCP_LIVE_PORT});
    sock.setTimeout(timeoutMs);
    let buf = '';
    sock.on('connect', () => {
      sock.write('{"cmd":"ping"}\n');
    });
    sock.on('data', chunk => {
      buf += chunk.toString('utf8');
      if (buf.includes('\n')) {
        try {
          const parsed = JSON.parse(buf.trim());
          sock.destroy();
          done({
            connected: Boolean(parsed?.ok),
            port: BLENDER_MCP_LIVE_PORT,
            blenderVersion: parsed?.blender || '',
            filepath: parsed?.filepath || '',
          });
        } catch {
          sock.destroy();
          done({connected: false, port: BLENDER_MCP_LIVE_PORT, blenderVersion: '', filepath: ''});
        }
      }
    });
    sock.on('timeout', () => {
      sock.destroy();
      done({connected: false, port: BLENDER_MCP_LIVE_PORT, blenderVersion: '', filepath: ''});
    });
    sock.on('error', () => {
      sock.destroy();
      done({connected: false, port: BLENDER_MCP_LIVE_PORT, blenderVersion: '', filepath: ''});
    });
  });
}

function callTripoDaemon(port, token, action, params) {
  return new Promise((resolve, reject) => {
    const body = Buffer.from(JSON.stringify({action, params}), 'utf8');
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: '/rpc',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': body.length,
          'x-tripo-token': token,
        },
        timeout: 45 * 60 * 1000,
      },
      res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (res.statusCode === 200 && parsed.ok) resolve(parsed.result);
            else reject(Error(parsed?.error || `Tripo RPC failed (${res.statusCode})`));
          } catch (e) {
            reject(e);
          }
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(Error('Tripo RPC timed out')));
    req.write(body);
    req.end();
  });
}

// Each candidate consumes exactly one selected result from the preceding
// operation. Never infer a submitted job from a changed workspace card.
export async function runNodeTripo(call,{modelId,filePath,generate,smartUV,retexture,rig,outputDir,textureResolution}) {
  let previousOpId;
  async function submit(step,params={}) {
    const effectId=randomUUID();
    const result=await call(step,{...params,modelId,previousOpId,effectId});
    const id=result?.createdOpId;
    if (typeof id!=='string'||!id.trim()) throw Error('OUTCOME_UNKNOWN');
    const done=step==='select_model'?result:await call('wait',{createdOpId:id,effectId,step,modelId});
    const ids=done?.modelIds;
    if (done?.createdOpId!==id || done.status!=='succeeded' || !Array.isArray(ids) || !ids.length ||
        ids.some(x=>typeof x!=='string'||!x.trim()) || new Set(ids).size!==ids.length ||
        (step!=='generate' && ids.length!==1) ||
        (modelId && ids[0]!==modelId && done.sourceModelId!==modelId)) throw Error('OUTCOME_UNKNOWN');
    modelId=[...ids].sort()[0];
    previousOpId=id;
  }
  if (generate) await submit('generate',{...generate,count:1,smartUV:false,retextureAfterGenerate:false});
  else if (filePath) await submit('upload_model',{filePath,rotateX:0,rotateY:rig?0:90,rotateZ:0});
  else await submit('select_model');
  if (smartUV) await submit('smart_uv');
  if (retexture) await submit('retexture',{...retexture,smartUV:false});
  if (rig) await submit('rig',{skeletonPreset:'VRM'});
  const reply=await call('export',{effectId:randomUUID(),previousOpId,modelId,format:'FBX',preset:'Blender',
    textureResolution,outputDir});
  if (!reply?.downloadId || reply.status!=='succeeded' || reply.export?.modelId!==modelId ||
    !reply.export.fbx) throw Error('OUTCOME_UNKNOWN');
  return reply.export;
}
const nodeTripo=(daemon,options)=>runNodeTripo(callTripoDaemon.bind(null,daemon.port,daemon.token),options);

async function ensureTripoDaemonState() {
  const candidates = [
    process.env.TRIPO_DAEMON_STATE_FILE,
    DAEMON_STATE_FILE,
    process.env.MORPHOGEM_USERDATA_DIR ? path.join(process.env.MORPHOGEM_USERDATA_DIR, 'tripo-daemon-state.json') : null,
  ].filter(Boolean);

  for (const f of candidates) {
    try {
      const st = JSON.parse(await fs.readFile(f, 'utf8'));
      const ping = await callTripoDaemon(st.port, st.token, 'ping', {});
      if (ping?.ok) return st;
    } catch {
      // try next
    }
  }
  throw Error('未检测到运行中的 Tripo 守护服务。请使用 MorphoGem.exe 桌面端打开并在「Tripo 账号工作区」登录邮箱账号后再试。');
}

async function readBodyBuffer(req, maxBytes = 2 * 1024 ** 3 - 65536) {
  const chunks = [];
  let total = 0;
  for await (const c of req) {
    total += c.length;
    if (total > maxBytes) throw Error('请求内容过大');
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

export async function runGraphExportBlender(kitBytes, assemblyNodeId = '') {
  const blender = await findBlender();
  if (!blender) throw Error('尚未配置 Blender 路径！请点击右上角「⚙ 设置」（或桌面端顶栏的 Blender 按钮）指定本机的 blender.exe 后再导出。');
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'ng-export-'));
  try {
    const inputKit = path.join(tmp, 'input.mgem');
    await fs.writeFile(inputKit, kitBytes);
    await new Promise((resolve, reject) => {
      const args = [
        '--background',
        '--factory-startup',
        '--disable-autoexec',
        '--python-exit-code', '1',
        '--python', path.join(root, 'scripts/export-node-graph.py'),
        '--', inputKit, tmp,
      ];
      if (assemblyNodeId) args.push('--assembly-node', assemblyNodeId);
      const child = spawn(blender, args, {
        windowsHide: true,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8'},
      });
      let log = '';
      const collect = d => { log = (log + d).slice(-6000); };
      child.stdout.on('data', collect);
      child.stderr.on('data', collect);
      const timer = setTimeout(() => {
        child.kill();
        reject(Error('最终模型合并导出超时'));
      }, 600000);
      child.on('error', e => { clearTimeout(timer); reject(e); });
      child.on('close', code => {
        clearTimeout(timer);
        code === 0 ? resolve() : reject(Error(log || `Blender export failed (${code})`));
      });
    });

    const [fbxBytes, glbBytes, blendBytes] = await Promise.all([
      fs.readFile(path.join(tmp, 'merged.fbx')),
      fs.readFile(path.join(tmp, 'merged.glb')),
      fs.readFile(path.join(tmp, 'merged.blend')),
    ]);
    return {fbxBytes, glbBytes, blendBytes};
  } finally {
    await fs.rm(tmp, {recursive: true, force: true}).catch(() => {});
  }
}

let rigExportBusy = false;

export async function runGraphRigExportBlender(kitBytes, assemblyNodeId = '') {
  const blender = await findBlender();
  if (!blender) throw Error('尚未配置 Blender 路径！请点击右上角「⚙ 设置」（或桌面端顶栏的 Blender 按钮）指定本机的 blender.exe 后再绑骨导出。');
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'ng-rig-export-'));
  const runBlenderScript = (scriptRel, scriptArgs, timeoutMs = 600000) => new Promise((resolve, reject) => {
    const args = [
      '--background', '--factory-startup', '--disable-autoexec', '--python-exit-code', '1',
      '--python', path.join(root, scriptRel), '--', ...scriptArgs,
    ];
    const child = spawn(blender, args, {
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8'},
    });
    let log = '';
    const collect = d => { log = (log + d).slice(-6000); };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    const timer = setTimeout(() => { child.kill(); reject(Error('VRM 绑骨与挂发导出超时')); }, timeoutMs);
    child.on('error', e => { clearTimeout(timer); reject(e); });
    child.on('close', code => {
      clearTimeout(timer);
      code === 0 ? resolve(log) : reject(Error(log || `Blender script ${scriptRel} failed (${code})`));
    });
  });

  try {
    const inputKit = path.join(tmp, 'input.mgem');
    await fs.writeFile(inputKit, kitBytes);

    // 1. Prefer Tripo Studio cloud VRM auto-rigging (with automatic orientation dialog confirm)
    let tripoRiggedFbx = '';
    let stageManifest = null;
    let fallbackReason = '';
    try {
      const daemon = await ensureTripoDaemonState();
      const stageDir = path.join(tmp, 'stage');
      const stageArgs = [inputKit, stageDir, '--stage-only'];
      if (assemblyNodeId) stageArgs.push('--assembly-node', assemblyNodeId);
      await runBlenderScript('scripts/export-rigged-vrm-graph.py', stageArgs);
      stageManifest = JSON.parse(await fs.readFile(path.join(stageDir, 'stage-manifest.json'), 'utf8'));

      const tripoOutDir = path.join(tmp, 'tripo_rig_out');
      await fs.mkdir(tripoOutDir, {recursive: true});
      const item=await nodeTripo(daemon,{filePath:stageManifest.baldGlb,rig:true,outputDir:tripoOutDir});
      if (item?.fbx) {
        tripoRiggedFbx = item.fbx;
      } else {
        fallbackReason = 'Tripo 云端未返回绑骨 FBX 文件';
      }
    } catch (tripoErr) {
      fallbackReason = tripoErr?.message || String(tripoErr);
      console.warn('[MorphoGem] Tripo cloud VRM rig unavailable, falling back to offline Blender VRM auto-rig:', fallbackReason);
    }

    // 2. If Tripo cloud rig succeeded, attach separate hair (if any) 100% to Head bone and export final package
    if (tripoRiggedFbx) {
      const attachOut = path.join(tmp, 'attached');
      const attachArgs = ['--rigged-bald', tripoRiggedFbx, '--out-dir', attachOut];
      if (stageManifest?.hairBlend) attachArgs.push('--hair', stageManifest.hairBlend);
      await runBlenderScript('scripts/attach-hair-to-rig.py', attachArgs);
      const [fbxBytes, glbBytes, blendBytes] = await Promise.all([
        fs.readFile(path.join(attachOut, 'rigged_with_hair.fbx')),
        fs.readFile(path.join(attachOut, 'rigged_with_hair.glb')),
        fs.readFile(path.join(attachOut, 'rigged_with_hair.blend')),
      ]);
      return {fbxBytes, glbBytes, blendBytes, engine: 'tripo', fallbackReason: ''};
    }

    // 3. Fallback: offline Blender VRM Humanoid auto-rig + Head-bone hair attachment
    const fallbackArgs = [inputKit, tmp];
    if (assemblyNodeId) fallbackArgs.push('--assembly-node', assemblyNodeId);
    await runBlenderScript('scripts/export-rigged-vrm-graph.py', fallbackArgs);

    const [fbxBytes, glbBytes, blendBytes] = await Promise.all([
      fs.readFile(path.join(tmp, 'rigged.fbx')),
      fs.readFile(path.join(tmp, 'rigged.glb')),
      fs.readFile(path.join(tmp, 'rigged.blend')),
    ]);
    return {fbxBytes, glbBytes, blendBytes, engine: 'offline', fallbackReason};
  } finally {
    await fs.rm(tmp, {recursive: true, force: true}).catch(() => {});
  }
}

function presetsFilePath() {
  if (process.env.MORPHOGEM_USERDATA_DIR) {
    return path.join(path.resolve(process.env.MORPHOGEM_USERDATA_DIR), 'node-presets.json');
  }
  return path.join(root, 'local', 'node-presets.json');
}

async function loadPresetsFile() {
  try {
    const raw = JSON.parse(await fs.readFile(presetsFilePath(), 'utf8'));
    return {
      version: 1,
      templates: Array.isArray(raw?.templates) ? raw.templates.slice(0, 100) : [],
      branches: Array.isArray(raw?.branches) ? raw.branches.slice(0, 200) : [],
    };
  } catch {
    return {version: 1, templates: [], branches: []};
  }
}

export async function handleNodeGraphRequest(req, res, pathname) {
  if (!pathname.startsWith('/api/node-graph/')) return false;
  const sendJson = (code, obj) => {
    res.writeHead(code, {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store'});
    res.end(JSON.stringify(obj));
  };
  if (!sameOrigin(req)) {
    sendJson(403, {error: 'Local access only'});
    return true;
  }

  try {
    // 0. Persistent User Templates & Custom Branch Presets Store
    if (pathname === '/api/node-graph/presets' && req.method === 'GET') {
      sendJson(200, await loadPresetsFile());
      return true;
    }
    if (pathname === '/api/node-graph/presets' && req.method === 'PUT') {
      const buf = await readBodyBuffer(req, 4 * 1024 * 1024);
      const parsed = JSON.parse(buf.toString('utf8'));
      const clean = {
        version: 1,
        templates: Array.isArray(parsed?.templates) ? parsed.templates.slice(0, 100) : [],
        branches: Array.isArray(parsed?.branches) ? parsed.branches.slice(0, 200) : [],
      };
      const file = presetsFilePath();
      await fs.mkdir(path.dirname(file), {recursive: true});
      await atomicWrite(file, Buffer.from(JSON.stringify(clean, null, 2), 'utf8'));
      sendJson(200, {ok: true, ...clean});
      return true;
    }

    // 0b. Query recent ready 3D models from the live Tripo Studio workspace (zero-credit recovery)
    if (pathname === '/api/node-graph/tripo-assets' && req.method === 'GET') {
      const daemon = await ensureTripoDaemonState();
      const st = await callTripoDaemon(daemon.port, daemon.token, 'status', {maxAssets: 16});
      const urlUuidMatch = String(st?.url || '').match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
      const activeModelId = urlUuidMatch ? urlUuidMatch[1].toLowerCase() : '';
      sendJson(200, {
        ok: true,
        activeModelId,
        exportReady: Boolean(st?.exportReady),
        credits: st?.credits ?? null,
        assets: Array.isArray(st?.assets) ? st.assets : [],
      });
      return true;
    }

    // 0c. Export an already-generated Tripo model directly into a node without spending credits
    if (pathname === '/api/node-graph/import-tripo-model' && req.method === 'POST') {
      const nodeId = req.headers['x-node-id'];
      if (!nodeId) throw Error('缺少目标节点 ID');
      const rawModelInput = String(req.headers['x-model-id'] || '').trim();
      const rawKit = await readBodyBuffer(req);
      const {project: p, files} = await unpackProject(rawKit);
      const g = ensureNodeGraph(p);
      const meshNode = getNode(g, nodeId);
      if (!meshNode || !isMeshNodeType(meshNode.type)) throw Error('目标 Tripo 节点不存在');

      const daemon = await ensureTripoDaemonState();
      let targetModelId = '';
      const explicitMatch = rawModelInput.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
      if (explicitMatch) {
        targetModelId = explicitMatch[1].toLowerCase();
      } else {
        const st = await callTripoDaemon(daemon.port, daemon.token, 'status', {maxAssets: 16});
        const urlMatch = String(st?.url || '').match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
        const readyAssets = (st?.assets || []).filter(a => a.status === 'ready');
        targetModelId = (urlMatch && st?.exportReady ? urlMatch[1].toLowerCase() : '')
          || readyAssets[0]?.modelId
          || '';
      }
      if (!targetModelId) {
        throw Error('未在 Tripo 工作区检测到可导出的已生成模型，请先在 Tripo 生成完成或手动点开目标模型后再试');
      }

      const pvNode = resolveUpstreamViewsNode(g, meshNode.id);
      const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'ng-import-tripo-'));
      try {
        const outModelsDir = path.join(tmp, 'exported');
        const items=[await nodeTripo(daemon,{modelId:targetModelId,outputDir:outModelsDir,
          textureResolution:meshNode.params?.textureSize===8192?'8K':'4K'})];
        if (!items.length || !items[0]?.fbx) {
          throw Error('Tripo 未返回有效 FBX 导出文件，请确认该模型已在 Tripo 生成完毕');
        }
        const specs = items.map((item, idx) => ({
          fbx: item.fbx,
          name: `${pvNode?.params?.partName || meshNode.params?.title || 'part'}_imported${items.length > 1 ? `_${idx + 1}` : ''}.fbx`,
          resources: item.resources || [],
          modelId: item.modelId || targetModelId,
        }));
        await registerMeshCandidatesIntoNode(p, files, meshNode.id, specs, {replace: true, waitPreviewGlb: false});
        pruneUnusedGraphDocuments(p, files);
        const packed = await packProject(p, files);
        const outBytes = Buffer.from(packed.bytes);
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': outBytes.length,
          'Cache-Control': 'no-store',
        });
        res.end(outBytes);
        return true;
      } finally {
        await fs.rm(tmp, {recursive: true, force: true}).catch(() => {});
      }
    }

    // 1. Direct local execution of a `tripo_mesh` or `tripo_retexture` node using the embedded Tripo Studio browser
    if (pathname === '/api/node-graph/run-tripo' && req.method === 'POST') {
      const nodeId = req.headers['x-node-id'];
      if (!nodeId) throw Error('缺少目标节点 ID');
      const rawKit = await readBodyBuffer(req);
      const {project: p, files} = await unpackProject(rawKit);
      const g = ensureNodeGraph(p);
      const meshNode = getNode(g, nodeId);
      if (!meshNode || !isMeshNodeType(meshNode.type)) throw Error('目标 Tripo 节点不存在');

      // Branch A: Standalone `tripo_retexture` (Smart UV Unwrap + Multi-View Retexture on upstream mesh)
      if (meshNode.type === 'tripo_retexture') {
        const mEdge = incomingEdges(g, meshNode.id, 'mesh')[0];
        const upMeshNode = mEdge ? getNode(g, mEdge.fromNode) : null;
        const upCands = upMeshNode?.data?.candidates || [];
        const upCand = upCands.find(c => c.id === upMeshNode?.data?.selectedId) || upCands[0] || null;
        if (!upCand?.path || !files.has(upCand.path)) {
          throw Error('请先生成或连接上游的 3D 网格白模/原模后再执行重展开 UV 与上色');
        }

        const needRetex = meshNode.params.retexture !== false;
        const pvNode = resolveUpstreamViewsNode(g, meshNode.id);
        if (needRetex && (!pvNode || !GRAPH_VIEWS_4.every(k => pvNode.data?.views?.[k]?.path && files.has(pvNode.data.views[k].path)))) {
          throw Error('上色需要完整的四方向视图（请接入上游拆图节点，或取消勾选自动上色仅执行 Smart UV 重展开）');
        }
        if (!needRetex && meshNode.params.smartUv === false) {
          throw Error('请至少勾选「重展开 Smart UV」或「四视图上色」中的一项');
        }

        const daemon = await ensureTripoDaemonState();
        const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'ng-retex-'));
        try {
          // Check if upstream candidate's tripoModelId is still live in Tripo workspace to avoid re-upload
          let reusableModelId = '';
          if (upCand.tripoModelId) {
            try {
              const st = await callTripoDaemon(daemon.port, daemon.token, 'status', {});
              if (Array.isArray(st?.assets) && st.assets.some(a => a.modelId === upCand.tripoModelId)) {
                reusableModelId = upCand.tripoModelId;
              }
            } catch { /* fallback to file upload */ }
          }

          let localFbxPath = '';
          if (!reusableModelId) {
            localFbxPath = path.join(tmp, path.basename(upCand.path) || 'input.fbx');
            await fs.writeFile(localFbxPath, files.get(upCand.path));
          }

          const viewPaths = {};
          if (needRetex && pvNode) {
            for (const k of GRAPH_VIEWS_4) {
              const vDoc = pvNode.data.views[k];
              const ext = path.extname(vDoc.path) || '.png';
              const outImg = path.join(tmp, `${k}${ext}`);
              await fs.writeFile(outImg, files.get(vDoc.path));
              viewPaths[k] = outImg;
            }
          }

          const outModelsDir = path.join(tmp, 'exported');
          const textureQuality=meshNode.params.textureSize===8192?'8K':'4K';
          const expItem=await nodeTripo(daemon,{
            modelId:reusableModelId||undefined,filePath:localFbxPath,outputDir:outModelsDir,textureResolution:textureQuality,
            smartUV:!needRetex || meshNode.params.smartUv!==false,
            retexture:needRetex && {frontPng:viewPaths.front,leftPng:viewPaths.left,rightPng:viewPaths.right,
              backPng:viewPaths.back,textureQuality,pbr:meshNode.params.pbr!==false,
              removeLighting:Boolean(meshNode.params.removeLighting)}
          });
          const finalModelId=expItem.modelId;
          if (!expItem?.fbx) throw Error('Tripo 未返回重展 UV / 上色后的有效 FBX 文件');
          const specs = [{
            fbx: expItem.fbx,
            name: `${pvNode?.params?.partName || 'part'}_uv_tex.fbx`,
            resources: expItem.resources || [],
            modelId: finalModelId,
          }];

          await registerMeshCandidatesIntoNode(p, files, meshNode.id, specs, {replace: true, waitPreviewGlb: false});
          pruneUnusedGraphDocuments(p, files);
          const packed = await packProject(p, files);
          const outBytes = Buffer.from(packed.bytes);
          res.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Content-Length': outBytes.length,
            'Cache-Control': 'no-store',
          });
          res.end(outBytes);
          return true;
        } finally {
          await fs.rm(tmp, {recursive: true, force: true}).catch(() => {});
        }
      }

      // Branch B: `tripo_mesh` generation (with integrated Smart UV + Retexture support when `quality === 'smart'`)
      const vEdge = incomingEdges(g, meshNode.id, 'views')[0];
      const pvNode = vEdge ? getNode(g, vEdge.fromNode) : null;
      if (!pvNode || !GRAPH_VIEWS_4.every(k => pvNode.data?.views?.[k]?.path && files.has(pvNode.data.views[k].path))) {
        throw Error('请先完成上游节点的四方向视图拆图');
      }

      const daemon = await ensureTripoDaemonState();
      const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'ng-tripo-'));
      try {
        const viewPaths = {};
        for (const k of GRAPH_VIEWS_4) {
          const vDoc = pvNode.data.views[k];
          const ext = path.extname(vDoc.path) || '.png';
          const outImg = path.join(tmp, `${k}${ext}`);
          await fs.writeFile(outImg, files.get(vDoc.path));
          viewPaths[k] = outImg;
        }

        const isSmart = meshNode.params.quality === 'smart';
        const wantSmartUv = isSmart && (meshNode.params.smartUv !== false);
        const wantAutoRetex = isSmart && (meshNode.params.autoRetexture !== false);
        const count = [1, 2, 3, 4].includes(meshNode.params.candidateCount) ? meshNode.params.candidateCount : 1;
        const subdirs = Array.from({length: count}, (_, i) => `cand-${i + 1}`);
        const outModelsDir = path.join(tmp, 'exported');

        const generate={
          mode: 'multiview',
          front: viewPaths.front,
          left: viewPaths.left,
          right: viewPaths.right,
          back: viewPaths.back,
          smartMesh: isSmart,
          aiModel: isSmart ? 'P2.0' : (meshNode.params.aiModel === 'H3.1' ? 'H3.1' : 'H3.5'),
          topology: isSmart ? (meshNode.params.smartTopology === 'triangle' ? 'Triangle' : 'Quad') : undefined,
          polycount: meshNode.params.polyFaces,
          ultraMesh: !isSmart,
          texture: !isSmart || wantAutoRetex,
          textureQuality: (!isSmart || wantAutoRetex) && meshNode.params.textureSize === 8192 ? '8K' : '4K',
          pbr: meshNode.params.pbr !== false,
          removeLighting: Boolean(meshNode.params.removeLighting),
        };
        const items=[];
        for (const dir of subdirs) {
          const outputDir=path.join(outModelsDir,dir);
          await fs.mkdir(outputDir,{recursive:true});
          items.push(await nodeTripo(daemon,{generate,smartUV:wantSmartUv,outputDir,
            textureResolution:isSmart && !wantAutoRetex?'4K':generate.textureQuality,retexture:wantAutoRetex && {
              frontPng:viewPaths.front,leftPng:viewPaths.left,rightPng:viewPaths.right,backPng:viewPaths.back,
              textureQuality:generate.textureQuality,pbr:generate.pbr,removeLighting:generate.removeLighting}}));
        }
        const specs = items.map((item, idx) => ({
          fbx: item.fbx,
          name: `${pvNode.params?.partName || 'part'}_c${idx + 1}.fbx`,
          resources: item.resources || [],
          modelId: item.modelId || '',
        }));
        if (!specs.length) throw Error('Tripo 未返回有效 FBX 导出结果');

        await registerMeshCandidatesIntoNode(p, files, meshNode.id, specs, {replace: true, waitPreviewGlb: false});
        pruneUnusedGraphDocuments(p, files);
        const packed = await packProject(p, files);
        const outBytes = Buffer.from(packed.bytes);
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': outBytes.length,
          'Cache-Control': 'no-store',
        });
        res.end(outBytes);
        return true;
      } finally {
        await fs.rm(tmp, {recursive: true, force: true}).catch(() => {});
      }
    }

    if (pathname === '/api/node-graph/export-node' && req.method === 'POST') {
      if (req.headers['content-type']?.split(';')[0].trim().toLowerCase()!=='application/zip') {
        sendJson(415,{error:'Expected application/zip'});
        return true;
      }
      const archiveBytes = await readBodyBuffer(req);
      const name = decodeURIComponent(req.headers['x-export-name'] || 'model');
      const formats = (req.headers['x-export-formats'] ?? 'fbx,glb').split(',').map(f=>f.trim().toLowerCase());
      const projectId = req.headers['x-project-id'];
      let projectDir = '';
      if (projectId) {
        const sessionFile = process.env.MORPHOGEM_SESSION_FILE ||
          path.join(process.env.MORPHOGEM_USERDATA_DIR || path.join(root,'local'),'session.json');
        const active = await fs.readFile(sessionFile,'utf8').then(data=>JSON.parse(data).active).catch(()=>null);
        if (active?.id===projectId && active.path) projectDir = path.dirname(active.path);
      }
      const result = await exportSingleMeshArchive({archiveBytes,name,formats,projectDir,
        sha256:req.headers['x-export-sha256']});
      sendExportDownload(res,result);
      return true;
    }

    // 2. Merge & export all connected custom parts from an Assembly node as a ZIP (FBX + GLB + Blend)
    if (pathname === '/api/node-graph/export' && req.method === 'POST') {
      const assemblyNodeId = req.headers['x-assembly-node'] || '';
      const rawKit = await readBodyBuffer(req);
      const {project: p} = await unpackProject(rawKit);
      const g = ensureNodeGraph(p);
      const parts = connectedAssemblyMeshes(g, assemblyNodeId || null);
      if (!parts.length) throw Error('合体导出节点尚未接入任何已生成的 3D 部件');

      const {fbxBytes, glbBytes, blendBytes} = await runGraphExportBlender(rawKit, assemblyNodeId);
      const safeBase = ((p.name || 'character').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim().slice(0, 80) || 'character');

      // Also persist to active session's project exports/ folder on disk if session.json is present
      const sessCandidates = process.env.MORPHOGEM_SESSION_FILE ? [process.env.MORPHOGEM_SESSION_FILE] : [
        process.env.MORPHOGEM_USERDATA_DIR ? path.join(process.env.MORPHOGEM_USERDATA_DIR, 'session.json') : null,
        path.join(root, 'local', 'session.json'),
      ].filter(Boolean);
      for (const sf of sessCandidates) {
        try {
          const sess = JSON.parse(await fs.readFile(sf, 'utf8'));
          if (sess?.active?.id === p.id && sess?.active?.path) {
            const expDir = path.join(path.dirname(sess.active.path), 'exports');
            await fs.mkdir(expDir, {recursive: true});
            await Promise.all([
              atomicWrite(path.join(expDir, `${safeBase}.fbx`), fbxBytes),
              atomicWrite(path.join(expDir, `${safeBase}.glb`), glbBytes),
              atomicWrite(path.join(expDir, `${safeBase}.blend`), blendBytes),
            ]);
            break;
          }
        } catch {
          // ignore if unsaved project
        }
      }

      const zipBlob = zipStore({
        [`${safeBase}.fbx`]: new Uint8Array(fbxBytes),
        [`${safeBase}.glb`]: new Uint8Array(glbBytes),
        [`${safeBase}.blend`]: new Uint8Array(blendBytes),
      });
      const zipBuf = Buffer.from(await zipBlob.arrayBuffer());
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Length': zipBuf.length,
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(`${safeBase}-assets.zip`)}`,
        'Cache-Control': 'no-store',
      });
      res.end(zipBuf);
      return true;
    }

    // 3. One-click VRM Humanoid auto-rig (body+head) + 100% Head-bone hair attachment export
    if (pathname === '/api/node-graph/export-rigged' && req.method === 'POST') {
      if (rigExportBusy) {
        sendJson(409, {error: '已有 VRM 绑骨导出任务正在执行中，请等待当前任务完成后再试。'});
        return true;
      }
      rigExportBusy = true;
      try {
        const assemblyNodeId = req.headers['x-assembly-node'] || '';
        const rawKit = await readBodyBuffer(req);
        const {project: p} = await unpackProject(rawKit);
        const g = ensureNodeGraph(p);
        const parts = connectedAssemblyMeshes(g, assemblyNodeId || null);
        if (!parts.length) throw Error('合体导出节点尚未接入任何已生成的 3D 部件');

        const {fbxBytes, glbBytes, blendBytes, engine, fallbackReason} = await runGraphRigExportBlender(rawKit, assemblyNodeId);
        const safeBase = ((p.name || 'character').replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_').trim().slice(0, 80) || 'character');

        const sessCandidates = process.env.MORPHOGEM_SESSION_FILE ? [process.env.MORPHOGEM_SESSION_FILE] : [
          process.env.MORPHOGEM_USERDATA_DIR ? path.join(process.env.MORPHOGEM_USERDATA_DIR, 'session.json') : null,
          path.join(root, 'local', 'session.json'),
        ].filter(Boolean);
        for (const sf of sessCandidates) {
          try {
            const sess = JSON.parse(await fs.readFile(sf, 'utf8'));
            if (sess?.active?.id === p.id && sess?.active?.path) {
              const expDir = path.join(path.dirname(sess.active.path), 'exports');
              await fs.mkdir(expDir, {recursive: true});
              await Promise.all([
                atomicWrite(path.join(expDir, `${safeBase}-vrm-rigged.fbx`), fbxBytes),
                atomicWrite(path.join(expDir, `${safeBase}-vrm-rigged.glb`), glbBytes),
                atomicWrite(path.join(expDir, `${safeBase}-vrm-rigged.blend`), blendBytes),
              ]);
              break;
            }
          } catch {
            // ignore if unsaved project
          }
        }

        const zipBlob = zipStore({
          [`${safeBase}-vrm-rigged.fbx`]: new Uint8Array(fbxBytes),
          [`${safeBase}-vrm-rigged.glb`]: new Uint8Array(glbBytes),
          [`${safeBase}-vrm-rigged.blend`]: new Uint8Array(blendBytes),
        });
        const zipBuf = Buffer.from(await zipBlob.arrayBuffer());
        res.writeHead(200, {
          'Content-Type': 'application/zip',
          'Content-Length': zipBuf.length,
          'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(`${safeBase}-vrm-rigged.zip`)}`,
          'X-Rig-Engine': engine || 'offline',
          'X-Rig-Fallback-Reason': encodeURIComponent((fallbackReason || '').slice(0, 300)),
          'Cache-Control': 'no-store',
        });
        res.end(zipBuf);
        return true;
      } finally {
        rigExportBusy = false;
      }
    }

    // 0d. BlenderMCP Status, Live Bridge Launcher & Local 3D Scorer Endpoints
    if (pathname === '/api/node-graph/blender-mcp-status' && req.method === 'GET') {
      const [blenderPath, pythonPath, live] = await Promise.all([
        findBlender().catch(() => null),
        findBundledPython().catch(() => null),
        probeBlenderLiveBridge(380),
      ]);
      const pyCmd = process.env.PYTHON || pythonPath || (process.platform === 'win32' ? 'python' : 'python3');
      const mcpConfigSnippet = {
        mcpServers: {
          'morphogem-atomic-blender': {
            command: pyCmd,
            args: ['-m', 'atomic_blender_mcp.mcp_server'],
            cwd: root,
            env: blenderPath ? {BLENDER: blenderPath} : {},
          },
        },
      };
      sendJson(200, {
        ok: true,
        localCliMode: true,
        blenderFound: Boolean(blenderPath),
        blenderPath: blenderPath || '',
        pythonCommand: pyCmd,
        liveBridge: live,
        addonPath: path.join(root, 'atomic_blender_mcp', 'atomic_blender_addon.py'),
        mcpConfigSnippet,
      });
      return true;
    }

    if (pathname === '/api/node-graph/launch-blender-live' && req.method === 'POST') {
      const blenderPath = await findBlender();
      if (!blenderPath) {
        sendJson(400, {error: '尚未配置本机 Blender 路径，请先点击右上角「⚙ 设置」选择 blender.exe。'});
        return true;
      }
      const existing = await probeBlenderLiveBridge(300);
      if (existing.connected) {
        sendJson(200, {ok: true, alreadyRunning: true, liveBridge: existing});
        return true;
      }
      const addonPath = path.join(root, 'atomic_blender_mcp', 'atomic_blender_addon.py');
      const child = spawn(blenderPath, ['--python', addonPath], {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
        shell: false,
        env: {...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', ATOMIC_BLENDER_MCP_PORT: String(BLENDER_MCP_LIVE_PORT)},
      });
      child.unref();
      sendJson(200, {
        ok: true,
        launched: true,
        blenderPath,
        port: BLENDER_MCP_LIVE_PORT,
        message: '已启动 Blender 可视化实时桥接窗口（127.0.0.1:' + BLENDER_MCP_LIVE_PORT + '），请稍候 3~5 秒待桥接上线。',
      });
      return true;
    }

    if (pathname === '/api/node-graph/run-scorer' && req.method === 'POST') {
      const targetNodeId = String(req.headers['x-node-id'] || '').trim();
      if (!targetNodeId) throw Error('缺少目标打分节点 ID (x-node-id)');
      const rawKit = await readBodyBuffer(req);
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mgem-score-'));
      try {
        const inMgem = path.join(tmpDir, 'input.mgem');
        const outMgem = path.join(tmpDir, 'scored.mgem');
        await fs.writeFile(inMgem, rawKit);
        const resObj = await runScoreBlenderNode(inMgem, targetNodeId, path.join(tmpDir, 'work'), outMgem);
        const outBytes = Buffer.from(resObj.packedBytes);
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': outBytes.length,
          'X-Score-Summary': encodeURIComponent(JSON.stringify({
            stage: resObj.stage,
            score: resObj.score,
            targetScore: resObj.target_score,
            passed: resObj.passed,
            nextStage: resObj.registration?.nextStage || resObj.stage,
            allStagesPassed: Boolean(resObj.registration?.allStagesPassed),
          })),
          'Cache-Control': 'no-store',
        });
        res.end(outBytes);
        return true;
      } finally {
        await fs.rm(tmpDir, {recursive: true, force: true}).catch(() => {});
      }
    }

    if (pathname === '/api/node-graph/run-uv-coloring' && req.method === 'POST') {
      const targetNodeId = String(req.headers['x-node-id'] || '').trim();
      if (!targetNodeId) throw Error('缺少目标建模节点 ID (x-node-id)');
      const texSize = Number(req.headers['x-tex-size'] || '1024') === 2048 ? 2048 : 1024;
      const rawKit = await readBodyBuffer(req);
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mgem-uvcol-'));
      try {
        const inMgem = path.join(tmpDir, 'input.mgem');
        const outMgem = path.join(tmpDir, 'colored.mgem');
        await fs.writeFile(inMgem, rawKit);
        const resObj = await runApplyUvColoringNode(inMgem, targetNodeId, path.join(tmpDir, 'work'), outMgem, {texSize});
        const outBytes = Buffer.from(resObj.packedBytes);
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': outBytes.length,
          'X-Lookdev-Summary': encodeURIComponent(JSON.stringify({
            stage: resObj.stage,
            modelNodeId: resObj.modelNodeId,
            albedoTexture: resObj.albedoTexture ? path.basename(resObj.albedoTexture) : '',
          })),
          'Cache-Control': 'no-store',
        });
        res.end(outBytes);
        return true;
      } finally {
        await fs.rm(tmpDir, {recursive: true, force: true}).catch(() => {});
      }
    }

    if (pathname === '/api/node-graph/run-pbr-material' && req.method === 'POST') {
      const targetNodeId = String(req.headers['x-node-id'] || '').trim();
      if (!targetNodeId) throw Error('缺少目标建模节点 ID (x-node-id)');
      const rawKit = await readBodyBuffer(req);
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mgem-mat-'));
      try {
        const inMgem = path.join(tmpDir, 'input.mgem');
        const outMgem = path.join(tmpDir, 'material.mgem');
        await fs.writeFile(inMgem, rawKit);
        const resObj = await runApplyPbrMaterialNode(inMgem, targetNodeId, path.join(tmpDir, 'work'), outMgem);
        const outBytes = Buffer.from(resObj.packedBytes);
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': outBytes.length,
          'X-Lookdev-Summary': encodeURIComponent(JSON.stringify({
            stage: resObj.stage,
            modelNodeId: resObj.modelNodeId,
            upgradedMaterials: resObj.upgradedMaterials || 0,
          })),
          'Cache-Control': 'no-store',
        });
        res.end(outBytes);
        return true;
      } finally {
        await fs.rm(tmpDir, {recursive: true, force: true}).catch(() => {});
      }
    }

    sendJson(404, {error: 'Not found'});
    return true;
  } catch (err) {
    sendJson(500, {error: err?.message || String(err)});
    return true;
  }
}
