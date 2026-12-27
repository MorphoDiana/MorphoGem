import { randomUUID } from 'node:crypto';
import { access } from 'node:fs/promises';

const validId = id => typeof id === 'string' && !!id.trim();
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const unknown = id => Object.assign(Error(validId(id) ? 'OUTCOME_UNKNOWN (createdOpId=' + id + ')' : 'OUTCOME_UNKNOWN'),
  {code:'OUTCOME_UNKNOWN',createdOpId:id});

async function waitForReceipt(call, createdOpId, options = {}) {
  if (!validId(createdOpId)) throw Error('createdOpId required');
  let done;
  try { done = await call('wait', {...options,createdOpId}); }
  catch (err) { throw Object.assign(unknown(createdOpId),{cause:err}); }
  if (done?.createdOpId !== createdOpId) throw unknown(createdOpId);
  if (done.status === 'failed') return done;
  const ids = done.modelIds;
  if (done.status !== 'succeeded' || !Array.isArray(ids) || !ids.length ||
      !ids.every(validId) || new Set(ids).size !== ids.length) throw unknown(createdOpId);
  return done;
}

// A step can use only the one selected model from its own predecessor. Do not
// infer completion from newly visible cards or retry after a transport failure.
export function createTripoSequence(call, {modelId,previousOpId,timeoutMs} = {}) {
  async function submit(step, params = {}, wait = true) {
    const effectId = randomUUID();
    const result = await call(step, {...params,modelId,previousOpId,effectId});
    const id = result?.createdOpId;
    if (!validId(id)) throw unknown();
    if (!wait) return result;
    const immediate = step === 'select_model' || step === 'save_segment';
    const done = immediate ? result :
      await waitForReceipt(call,id,{effectId,step,modelId,timeoutMs});
    if (done.status === 'failed') throw Error('TRIPO_OPERATION_FAILED (createdOpId=' + id + ')');
    const ids = done.modelIds;
    if (done.status !== 'succeeded' || !Array.isArray(ids) ||
        (step !== 'generate' && ids.length !== 1) ||
        (modelId && ids[0] !== modelId && (immediate || done.sourceModelId !== modelId))) {
      throw unknown(id);
    }
    modelId = [...ids].sort()[0];
    previousOpId = id;
    return {...done,modelId};
  }
  async function exportModel(params) {
    const format = params.format ?? 'FBX';
    const result = await call('export',{preset:'Blender',...params,format,modelId,previousOpId,effectId:randomUUID()});
    if (!validId(result?.downloadId) || result.status !== 'succeeded' ||
        result.export?.modelId !== modelId || !result.export[format.toLowerCase()]) throw unknown();
    return result;
  }
  return {submit,exportModel};
}

async function currentModel(call) {
  const snap = await call('status',{maxAssets:0});
  if (snap?.exportReady && snap.url) {
    const ids = new URL(snap.url).pathname.split('/').filter(s => uuid.test(s));
    if (ids.length === 1) return ids[0].toLowerCase();
  }
  throw Error('modelId required');
}

// Public CLI and MCP actions are orchestration conveniences. The daemon and
// the metered Master workflow continue to use distinct operation intents.
export async function runTripoAction(call, action, params = {}) {
  const {createdOpId,previousOpId,timeoutMs,filePath,rotateX,rotateY,rotateZ,
    outputDir,subdirs,format:rawFormat='FBX',preset,exportPreset,textureResolution,downloadTimeoutMs,
    modelIds,modelId:explicitId,wait=true,smartUV,...options} = params;
  const generate = action === 'generate' || action === 'generate_and_export';
  const postprocess = ['segment','smart_uv','retexture','rig'].includes(action);
  if (!generate && !postprocess && !['upload_model','export','wait'].includes(action)) return call(action,params);
  // Check all downstream options before a potentially billable first step.
  for (const [key,value] of Object.entries({timeoutMs,downloadTimeoutMs})) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 1 || value > 2147483647)) {
      throw Error('Invalid ' + key);
    }
  }
  if (action === 'wait') return waitForReceipt(call,createdOpId,{timeoutMs});
  if (generate && (options.count ?? 1) !== 1) throw Error('Only count=1 is supported');
  if ((action === 'generate_and_export' || action === 'export' || outputDir != null) &&
      !validId(outputDir)) throw Error('outputDir required');
  if (filePath != null && !validId(filePath)) throw Error('Invalid filePath');
  if (typeof wait !== 'boolean') throw Error('Expected wait=true or wait=false');
  const format = typeof rawFormat === 'string' && rawFormat.trim().toUpperCase();
  if (!['GLB','FBX'].includes(format)) throw Error('Expected FBX or GLB');
  if (subdirs != null && (!Array.isArray(subdirs) || subdirs.length > 1 || !subdirs.every(validId))) {
    throw Error('Expected at most one subdirectory');
  }
  if (typeof options.textureQuality === 'string') options.textureQuality=options.textureQuality.trim().toUpperCase();
  if (options.textureQuality != null && !['2K','4K','8K'].includes(options.textureQuality)) throw Error('Invalid textureQuality');
  const resolution = textureResolution == null ? (generate && options.smartMesh ? '4k' : options.textureQuality?.toLowerCase())
    : typeof textureResolution === 'string' && textureResolution.trim().toLowerCase();
  if (resolution !== undefined && !['2k','4k','8k'].includes(resolution)) throw Error('Invalid textureResolution');
  if (modelIds != null && (!Array.isArray(modelIds) || modelIds.length !== 1 || explicitId != null)) {
    throw Error('Expected one modelId');
  }
  let modelId = explicitId ?? modelIds?.[0];
  if (modelId != null && !validId(modelId)) throw Error('Invalid modelId');
  if (modelId && uuid.test(modelId)) modelId = modelId.toLowerCase();
  if (action === 'export' && !modelId && !previousOpId) modelId = await currentModel(call);
  if (previousOpId != null && (!validId(previousOpId) || !modelId)) throw Error('previousOpId requires modelId');
  if (generate && (filePath || modelId) || action === 'export' && filePath ||
      action === 'upload_model' && (!filePath || modelId) || postprocess && !!filePath === !!modelId) {
    throw Error('Expected one input source');
  }
  if (action === 'retexture') {
    for (const ref of [options.frontPng,options.leftPng,options.rightPng,options.backPng].filter(Boolean)) await access(ref);
  }
  const {submit,exportModel} = createTripoSequence(call,{modelId,previousOpId,timeoutMs});
  let result;
  if (generate) {
    result = await submit('generate',{...options,count:1,wait:false,smartUV:false,retextureAfterGenerate:false},
      action === 'generate_and_export' || wait);
    if (action === 'generate' && !wait) return result;
    result.models = result.modelIds.map(modelId => ({modelId}));
    if (action === 'generate') return result;
  } else if (filePath) {
    result = await submit('upload_model',{filePath,rotateX,rotateY,rotateZ},action !== 'upload_model' || wait);
    if (action === 'upload_model') return result;
  } else if (!previousOpId) {
    await submit('select_model');
  }
  if (postprocess) {
    if (action === 'retexture' && smartUV === true) await submit('smart_uv');
    result = await submit(action,{...options,smartUV:false});
    if (action === 'segment') {
      const saved = await submit('save_segment');
      result.previousOpId = saved.createdOpId;
    }
    if (action === 'rig') result.skeletonPreset = options.skeletonPreset ?? 'VRM';
    if (!outputDir) return result;
  }
  const download = await exportModel({outputDir,subdirs,format,preset:exportPreset ?? preset ?? 'Blender',
    textureResolution:resolution,downloadTimeoutMs,downloadsDir:options.downloadsDir});
  if (action === 'export') return {...download,count:1,items:[download.export]};
  if (generate) return {...result,status:'generated_and_exported',downloadId:download.downloadId,exports:[download.export]};
  return {...result,...download};
}
