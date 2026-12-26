import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import {fileURLToPath} from 'node:url';
import {createHash, randomUUID} from 'node:crypto';
import {modelSettings} from '../public/agent-model-settings.mjs';
import {checkFBX, inspectImage} from '../public/mgem-project.mjs';
import {digest,guard} from './master-schema.mjs';
import {fileState,syncReplace,withProjectTransaction,workspaceProject} from '../server/server-project-tx.mjs';
import {partKey,tripoSteps} from './agent-route.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const defaultState = fileURLToPath(new URL('../tripo_mcp/.daemon-state.json', import.meta.url));
const authPattern = /AUTH_REQUIRED|CAPTCHA|BLOCKED|NOT[_ ]?LOGGED[_ ]?IN|LOGGED[_ ]?OUT|LOGIN_REQUIRED|UNAUTHENTICATED|未登录|请登录|accounts\.tripo3d\.ai|\/login\b/i;

export class TripoPausedError extends Error {
  constructor(code, cause) {
    const reason = code === 'TRIPO_AUTH_REQUIRED' ? 'Tripo 需要登录或验证 / Authentication required'
      : 'Tripo 守护进程不可用 / Daemon unavailable';
    super(reason + '。请前往「Tripo」工作区启动并登录或完成验证，或切回本地 Blender 上色。' +
      ' Open the Tripo workspace to sign in or verify, or switch to local Blender coloring.', {cause});
    this.name = 'TripoPausedError';
    this.code = code;
  }
}

let tail = Promise.resolve();
export function withTripoQueue(fn) {
  const job = tail.then(() => fn());
  tail = job.catch(() => {});
  return job;
}

function rpc({port, token}, action, params) {
  return new Promise((resolve, reject) => {
    const request = http.request({
      hostname:'127.0.0.1', port, method:'POST', path:'/rpc',
      headers:{'content-type':'application/json', 'x-tripo-token':token},
      signal:AbortSignal.timeout(action === 'status' ? 30000 : 45 * 60 * 1000),
    }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => {
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (response.statusCode === 200 && body.ok) resolve(body.result);
          else if (response.statusCode === 403) reject(new TripoPausedError('TRIPO_UNAVAILABLE'));
          else reject(Error(body.error || 'Tripo RPC HTTP ' + response.statusCode));
        } catch (error) { reject(error); }
      });
    });
    request.on('error', reject);
    request.end(JSON.stringify({action, params}));
  });
}

// Pin the daemon that passed status. Never retry a paid operation on another daemon.
function daemonClient() {
  let active;
  return async (action, params) => {
    if (active) return rpc(active, action, params);
    const userDir = process.env.MORPHOGEM_USERDATA_DIR;
    const paths = [process.env.TRIPO_DAEMON_STATE_FILE, defaultState,
      userDir && path.join(userDir, 'tripo-daemon-state.json')];
    let last;
    for (const file of new Set(paths.filter(Boolean))) {
      try {
        const state = JSON.parse(await fs.readFile(file, 'utf8'));
        if (!Number.isInteger(state.port) || state.port < 1 || state.port > 65535 ||
            typeof state.token !== 'string' || !state.token) continue;
        const result = await rpc(state, action, params);
        active = state;
        return result;
      } catch (error) {
        if (authPattern.test(error.message)) throw error;
        last = error;
      }
    }
    throw new TripoPausedError('TRIPO_UNAVAILABLE', last);
  };
}

async function invoke(callTripo, action, params) {
  try {
    const result = await callTripo(action, params);
    if (result?.blocked || result?.loggedIn === false || result?.isLoggedIn === false ||
        result?.authenticated === false || result?.captcha || result?.authRequired || result?.loginRequired ||
        [result?.code,result?.status,result?.url,result?.error,result?.message,typeof result === 'string' && result]
          .some(value => authPattern.test(value))) {
      throw new TripoPausedError('TRIPO_AUTH_REQUIRED');
    }
    if (!result || typeof result !== 'object' || result.ok === false || result.error ||
        result.available === false || result.status === 'unavailable') {
      throw Error(result?.error || 'Invalid Tripo response');
    }
    return result;
  } catch (error) {
    if (error instanceof TripoPausedError) throw error;
    if (authPattern.test(error.code) || authPattern.test(error.message)) {
      throw new TripoPausedError('TRIPO_AUTH_REQUIRED', error);
    }
    if (action === 'status' || /^(ECONN|ETIMEDOUT|ABORT_ERR|TRIPO_UNAVAILABLE)/.test(error.code)) {
      throw new TripoPausedError('TRIPO_UNAVAILABLE', error);
    }
    throw error;
  }
}

export function ensureTripoReady({callTripo = daemonClient()} = {}) {
  return withTripoQueue(() => invoke(callTripo, 'status', {}));
}

async function checkedViews(refs) {
  const {front, back, left, right} = refs || {};
  const views = {front, left:left || right, right:right || left, back};
  for (const [role, file] of Object.entries(views)) {
    if (typeof file !== 'string' || !file.trim()) throw Error('Missing Tripo view: ' + role);
    views[role] = path.resolve(file);
  }
  for (const file of new Set(Object.values(views))) {
    const stat = await fs.stat(file);
    if (!stat.isFile() || !stat.size) throw Error('Invalid Tripo view: ' + file);
  }
  return views;
}

async function snapshot({dir, run, partId, partName, viewId, parent, renderPreview}, stage, result, start) {
  const item = result.exports?.[0] ?? result.export ?? result;
  const tripoModelId = item.modelId || result.modelId || result.models?.[0]?.modelId;
  const source = item.fbx || item.fbxPath;
  if (!source || !tripoModelId) throw Error('Missing Tripo export FBX or modelId');
  const bytes = await fs.readFile(source);
  checkFBX(bytes);
  if (result.hashes) guard(hash(bytes)===result.hashes[0],'ARTIFACT_CORRUPT');
  const textures = item.resources ?? item.texturePaths ?? [];
  const hard = stage === 'tripo_retexture';
  if (!Array.isArray(textures) || (hard && !textures.length)) throw Error('Missing Tripo textures');

  const id = randomUUID();
  const folder = await fs.mkdtemp(path.join(dir, '.tripo-checkpoint-'));
  const file = name => path.join(folder, name);
  const destination = path.join(dir, id);
  try {
    await fs.writeFile(file('model.fbx'), bytes);
    await fs.mkdir(file('model.fbm'));
    const texturePaths = [];
    const names = new Set(['render_front.png','render_iso.png']);
    for (const src of textures) {
      const name = path.basename(src);
      if (!/\.(png|jpe?g|webp)$/i.test(name) || names.has(name.toLowerCase())) {
        throw Error('Invalid or duplicate Tripo texture: ' + name);
      }
      names.add(name.toLowerCase());
      const dest = file(path.join('model.fbm',name));
      const data=await fs.readFile(src);
      if (result.hashes) guard(hash(data)===result.hashes[1+texturePaths.length],'ARTIFACT_CORRUPT');
      await fs.writeFile(dest,data);
      texturePaths.push(dest);
    }
    // Legacy mesh readers include the recipe and sorted texture basenames in resources.
    const recipe = '# Tripo Studio export: ' + stage + '\n';
    await fs.writeFile(file('build.py'), recipe);
    const textureHashes = {};
    for (const texture of texturePaths.sort()) {
      const data = await fs.readFile(texture);
      await inspectImage(data, path.extname(texture));
      textureHashes[path.basename(texture)] = hash(data);
    }
    const preview = Boolean(renderPreview);
    const report = await renderPreview?.({folder, outputDir:folder, fbxPath:file('model.fbx'), texturePaths, stage});
    const previews = {};
    if (preview) {
      for (const name of ['render_front.png','render_iso.png']) {
        const data = await fs.readFile(file(name));
        if ((await inspectImage(data)).mime !== 'image/png') throw Error('Invalid preview: ' + name);
        previews[name] = hash(data);
      }
    }
    const sha256 = hash(bytes);
    const fingerprint = hash(JSON.stringify({stage, sha256, textureHashes}));
    const faces = Number(String(report?.faces ?? item.faces ?? '').replaceAll(',', ''));
    const receipt = {
      ...(result.effectIds && {effectIds:result.effectIds,resolution:result.resolution,steps:result.steps}),
      id, stage, surfaceType:hard ? 'hard_surface' : 'organic', tripoModelId,
      partId, partName:partName || partId, viewId, parent, parents:[...new Set([parent,viewId].filter(Boolean))],
      faces:Number.isSafeInteger(faces) && faces > 0 ? faces : null, preview,
      resources:{'build.py':hash(recipe), ...previews, ...textureHashes}, sha256, fingerprint,
      createdBy:run, createdAt:new Date().toISOString(), durationMs:Date.now() - start,
    };
    await fs.writeFile(file('receipt.json'), JSON.stringify(receipt,null,2));
    await fs.rename(folder, destination);
    return {...receipt, fbxPath:path.join(destination,'model.fbx'), scriptPath:path.join(destination,'build.py'),
      texturePaths:texturePaths.map(src => path.join(destination,'model.fbm',path.basename(src))),
      previewPath:preview ? path.join(destination,'render_front.png') : ''};
  } catch (error) {
    await fs.rm(folder, {recursive:true, force:true});
    throw error;
  }
}

// Jobs outside the master scheduler still require a durable fence per source.
// Only the controller can release an uncertain reservation.
function localEffects(options,sourceId) {
  const root=workspaceProject(options.workspaceDir??options.dir);
  const key=digest([sourceId,options.partId,options.viewId]);
  const file=path.join(root,'.tripo-'+key+'.json');
  const write=fn=>withProjectTransaction({projectDir:root},()=>{
    const log=JSON.parse(fileState(file).bytes??'[]');
    fn(log);
    syncReplace(file,JSON.stringify(log));
  });
  return async (step,upper,send,details)=>{
    const effectId=randomUUID();
    await write(log=>{
      guard(!log.some(e=>e.step===step),'OUTCOME_UNKNOWN');
      log.push({type:'EffectIntent',effectId,step,jobId:options.run,attempt:1,reservation:upper,...details});
    });
    const submitted=createdOpId=>write(log=>log.push({type:'EffectSubmitted',effectId,step,createdOpId}));
    const r=await send(effectId,submitted).catch(()=>({unknown:true}));
    await write(log=>log.push({type:r.unknown?'OutcomeUnknown':'EffectSettled',effectId,step,
      status:r.unknown?'unknown':r.failed?'failed':'succeeded',resultDigest:digest(r.value??null),providerRef:r.providerRef??null}));
    guard(!r.unknown,'OUTCOME_UNKNOWN');
    guard(!r.failed,'WORKER_FAILED');
    return r.value;
  };
}

async function operations(options,call,params,sourceId,hard,settings) {
  const effect=options.effect??localEffects(options,sourceId);
  const effectIds=[],steps=[];
  const {frontPng,leftPng,rightPng,backPng,textureQuality,pbr,removeLighting,outputDir}=params;
  const inputDigest=digest(await Promise.all(Object.values(options.refs).map(async p=>hash(await fs.readFile(p)))));
  let modelId=null,previousOpId=null;
  async function submit(step,body) {
    options.assertCurrent?.();
    const request={...body,modelId,previousOpId};
    const details={sourceId,selectedModelId:modelId,requiresId:true,requestDigest:digest(JSON.parse(JSON.stringify({
      ...request,outputDir:undefined,inputDigest,step})))};
    const upper=options.quoteStep?.(step)??{tripoCalls:1};
    guard(upper.tripoCalls===1,'BUDGET_EXHAUSTED');
    const result=await effect(step,upper,async (effectId,submitted)=>{
      effectIds.push(effectId);
      options.assertCurrent?.();
      const reply=await call(step,{...request,effectId,sourceId,requestDigest:details.requestDigest});
      const opId=reply?.createdOpId??reply?.operator_id??reply?.downloadId;
      if (typeof opId!=='string'||!opId.trim()) return {unknown:true};
      await submitted(opId);
      if (step==='export') {
        const item=reply.export??reply.items?.[0]??reply;
        guard(reply.status==='succeeded' && item.modelId===modelId && (!reply.items || reply.items.length===1) &&
          item.resources?.length && /\.fbx$/i.test(item.fbx),'OUTCOME_UNKNOWN');
        const files=[item.fbx,...item.resources];
        const hashes=[];
        for(const f of files) {
          guard(path.resolve(f).startsWith(path.resolve(outputDir)+path.sep),'OUTCOME_UNKNOWN');
          const {bytes,hash}=fileState(f);
          if (f===item.fbx) checkFBX(bytes); else await inspectImage(bytes);
          hashes.push(hash);
        }
        guard(!item.sha256 || hashes[0]===item.sha256,'OUTCOME_UNKNOWN');
        return {value:{export:item,hashes},providerRef:{modelId,downloadId:opId,hashes}};
      }
      const end=await call('wait',{effectId,createdOpId:opId,modelId,step});
      if (end?.createdOpId!==opId) return {unknown:true};
      if (end.status==='failed') return {failed:true};
      if (!['success','succeeded','completed'].includes(end.status)) return {unknown:true};
      const ids=end.modelIds??end.models?.filter(m=>!m.status||['succeeded','ready','success'].includes(m.status)).map(m=>m.modelId)??[end.modelId];
      if (!ids.length || ids.some(i=>typeof i!=='string'||!i.trim()) || new Set(ids).size!==ids.length ||
        (step!=='generate' && ids.length!==1) || (modelId && ids[0]!==modelId && end.sourceModelId!==modelId)) return {unknown:true};
      return {value:{ids,opId},providerRef:{ids,opId,credits:end.credits??null}};
    },details);
    steps.push({step,status:'succeeded'});
    if (step==='export') return result;
    previousOpId=result.opId;
    return result.ids;
  }
  const plan=tripoSteps(hard?'tripo_retexture':'tripo_mesh',settings);
  const ids=await submit(plan[0],hard?
    {filePath:params.filePath,rotateX:0,rotateY:0,rotateZ:0}:{...params,outputDir:undefined,smartUV:false,retextureAfterGenerate:false});
  modelId=options.selectedModelId??[...ids].sort()[0];
  guard(ids.includes(modelId),'TRIPO_BLOCKED');
  steps.push({step:'select',modelId,candidates:ids});
  if(plan.includes('smart_uv')) [modelId]=await submit('smart_uv',{});
  else steps.push({step:'smart_uv',status:'skipped'});
  if(plan.includes('retexture')) {
    [modelId]=await submit('retexture',{frontPng:frontPng??params.front,leftPng:leftPng??params.left,
      rightPng:rightPng??params.right,backPng:backPng??params.back,textureQuality,pbr,removeLighting,smartUV:false});
  } else steps.push({step:'retexture',status:'skipped'});
  const result=await submit('export',{outputDir,modelIds:[modelId],format:'FBX',preset:'Blender',textureResolution:textureQuality});
  return {...result,effectIds,steps,resolution:textureQuality};
}

export async function runPart(options, stage) {
  const {dir, draftDir = dir, partId, sourceClay, viewId, callTripo = daemonClient()} = options;
  const start = Date.now();
  const settings = modelSettings(options.settings);
  const hard = stage === 'tripo_retexture';
  if (!partId || !partKey.test(partId) || !viewId || !options.run) throw Error('Missing Tripo partId, viewId or run');
  if (hard) {
    if (!sourceClay?.id || !sourceClay.fbxPath || (sourceClay.stage && sourceClay.stage !== 'clay') ||
        (sourceClay.partId && sourceClay.partId !== partId)) throw Error('Invalid sourceClay FBX');
    const bytes = await fs.readFile(sourceClay.fbxPath);
    checkFBX(bytes);
    if (sourceClay.sha256 && sourceClay.sha256 !== hash(bytes)) throw Error('sourceClay FBX hash mismatch');
  }
  const parent = hard ? sourceClay.id : options.parent?.id ?? options.parent ?? viewId;
  const views = await checkedViews(options.refs);
  await fs.mkdir(dir, {recursive:true});
  await fs.mkdir(draftDir, {recursive:true});
  const outputDir = await fs.mkdtemp(path.resolve(draftDir, 'tripo-export-'));
  try {
    const common = {outputDir, smartUV:settings.tripoSmartUv,
      textureQuality:settings.tripoTextureSize === 8192 ? '8K' : '4K',
      pbr:settings.tripoPbr, removeLighting:settings.tripoRemoveLighting};
    const smartMesh = settings.tripoQuality === 'smart';
    const params = hard ? {
      ...common, filePath:sourceClay.fbxPath, rotateX:0, rotateY:0, rotateZ:0,
      frontPng:views.front, leftPng:views.left, rightPng:views.right, backPng:views.back,
    } : {
      ...common, ...views, mode:'multiview', count:1, format:'FBX', preset:'Blender',
      smartMesh, retextureAfterGenerate:smartMesh,
    };
    const result = await withTripoQueue(async () => {
      const status=await invoke(callTripo,'status',{});
      if (status.operationProtocol===1 || options.effect || !options.callTripo) {
        guard(status.operationProtocol===1 || options.effect,'TRIPO_UNAVAILABLE');
        guard(status.credits!==0 && status.quota!==0,'BUDGET_EXHAUSTED');
        return operations(options,callTripo,params,parent,hard,settings);
      }
      // Explicitly injected legacy adapters only. Never retry a daemon submission.
      return invoke(callTripo, hard ? 'retexture' : 'generate_and_export', params);
    });
    return await snapshot({...options,parent}, stage, result, start);
  } finally {
    await fs.rm(outputDir, {recursive:true, force:true});
  }
}

export const runTripoSoftPart = options => runPart(options, 'tripo_mesh');
export const runTripoHardRetexture = options => runPart(options, 'tripo_retexture');
