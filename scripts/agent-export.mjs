import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {runTrustedPipeline} from '../server/server-sandbox.mjs';
import fsSync from 'node:fs';
import {checkFBX, safePath, unzip, zipStoreBytes} from '../public/mgem-project.mjs';
import {checkWorkspaceVersion,deterministicId,fileState,safeDirectory,syncReplace,withProjectTransaction,withTargets} from '../server/server-project-tx.mjs';
import {digest,guard,sha256Hex} from './master-schema.mjs';
import {readReceipt} from './agent-route.mjs';
import {readReceiptIndex, readAgentTraceModel} from '../server/server-agent-trace.mjs';
import {findBundledPython, findBlender, generatePreviewGlbFromBuffer, productionTempRoot} from '../server/server-blender.mjs';

export const MESH_STAGES = Object.freeze(['clay','coloring','material','tripo_mesh','tripo_retexture','assembly','final','lowpoly']);
export const STAGE_PRIORITY = Object.freeze({final:8,assembly:7,material:6,tripo_retexture:5,coloring:4,tripo_mesh:3,clay:2,lowpoly:1});
const uuid = id => typeof id === 'string' && /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(id);
const defaults = ['fbx','glb'];
const keys = new Set(['type','ids','mode','count','dedupeByPart','stages','partIds','includeVetoed','formats']);

function outputFormats(formats = defaults) {
  if (!Array.isArray(formats) || !formats.length || !formats.every(f=>defaults.includes(f))) {
    throw Error('Invalid export formats / 导出格式无效');
  }
  return [...new Set(formats)];
}

export function normalizeExportOptions(options) {
  const {ids,mode=ids === undefined ? 'top_n' : 'ids',count=4,dedupeByPart=true,
    stages,partIds,includeVetoed=true,formats} = options;
  if (Object.keys(options).some(k=>!keys.has(k)) ||
      (options.type !== undefined && options.type !== 'export_checkpoints') ||
      !['ids','top_n'].includes(mode) || (mode==='ids') !== (ids!==undefined) ||
      (ids!==undefined && (!Array.isArray(ids) || !ids.length || ids.length>32 || !ids.every(uuid))) ||
      !Number.isInteger(count) || count<1 || count>32 ||
      typeof dedupeByPart !== 'boolean' || typeof includeVetoed !== 'boolean' ||
      (stages!==undefined && (!Array.isArray(stages) || !stages.length || !stages.every(s=>MESH_STAGES.includes(s)))) ||
      (partIds!==undefined && (!Array.isArray(partIds) || !partIds.length || partIds.length>32 ||
        !partIds.every(p=>typeof p==='string' && p.trim())))) {
    throw Error('Invalid checkpoint export options or UUID / 检查点导出参数或 UUID 无效');
  }
  return {type:'export_checkpoints',mode,count,dedupeByPart,includeVetoed,formats:outputFormats(formats),
    ...(ids && {ids}), ...(stages && {stages}), ...(partIds && {partIds})};
}

export function parseSchedulerAction(text) {
  if (typeof text !== 'string') return null;
  const last = [...text.matchAll(/<!--\s*MORPHOGEM_ACTION\b\s*/g)].at(-1);
  if (!last) return null;
  const start = last.index + last[0].length, end = text.indexOf('-->',start);
  if (end<0) return null;
  try {
    const action = JSON.parse(text.slice(start,end));
    return action?.type === 'export_checkpoints' ? normalizeExportOptions(action) : null;
  } catch { return null; }
}

const value = s => s.score ?? s.scriptScore;
function compare(a,b) {
  return Number(a.hardVeto)-Number(b.hardVeto) ||
    Number(value(b)!=null)-Number(value(a)!=null) || value(b)-value(a) ||
    Number(b.score!=null)-Number(a.score!=null) ||
    STAGE_PRIORITY[b.stage]-STAGE_PRIORITY[a.stage] ||
    b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id);
}

export async function ranked(dir,liveSettings,ctx) {
  const steps=await readReceiptIndex(dir,liveSettings,ctx);
  return steps.filter(s=>uuid(s.id) && s.sha256 && !s.legacy && !s.reference && MESH_STAGES.includes(s.stage))
    .map(s=>({id:s.id,partId:s.partId,partName:s.partName,stage:s.stage,score:s.score ?? null,
      scriptScore:s.scriptScore ?? null,passed:s.quality?.passed===true,hardVeto:s.audit?.hardVeto===true,
      faces:s.faces,createdAt:s.createdAt,warnings:s.warnings,sha256:s.sha256})).sort(compare);
}

const partKey = s => s.partId || '__whole__';
function bestPerPart(rows) {
  const seen = new Set();
  return rows.filter(row=>{
    const part = partKey(row);
    if (seen.has(part)) return false;
    seen.add(part);
    return true;
  });
}

export async function summarizeExportableCheckpoints(dir,liveSettings=null,{limit=16}={}) {
  const rows = await ranked(dir,liveSettings);
  const compact = list => list.slice(0,limit).map(({warnings,sha256,...item})=>item);
  return {totalMeshCheckpoints:rows.length,topOverall:compact(rows),topByPart:compact(bestPerPart(rows))};
}

export async function selectCheckpointsForExport(dir,liveSettings,opts={},ctx) {
  const {mode,ids,count,dedupeByPart,stages,partIds,includeVetoed} = normalizeExportOptions(opts);
  const rows = await ranked(dir,liveSettings,ctx);
  if (mode==='ids') return ids.map(id=>{
    const row = rows.find(s=>s.id===id);
    if (row?.hardVeto && !includeVetoed) throw Object.assign(Error("Vetoed checkpoint "+id),{code:"NO_EXPORTABLE_ASSET",field:id});
    if (!row) throw Error('Missing, rolled back or non-mesh checkpoint / 检查点不存在、已回滚或非网格: '+id);
    return row;
  });
  const matches = rows.filter(s=>(!stages || stages.includes(s.stage)) &&
    (!partIds || partIds.includes(partKey(s))) && (includeVetoed || !s.hardVeto));
  if (!matches.length) throw Error('No matching mesh checkpoints / 没有匹配的网格检查点');
  if (!dedupeByPart) return matches.slice(0,count);
  const best = bestPerPart(matches).slice(0,count);
  if (best.length===count) return best;
  return best.concat(matches.filter(s=>!best.includes(s)).slice(0,count-best.length));
}

const reserved = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;
function safeName(name) {
  const base = Array.from(String(name).replace(/[\\/:*?"<>|\x00-\x1f.]/g,'_').trim()).slice(0,48).join('') || 'model';
  return reserved.test(base) ? '_'+base : base;
}

async function preview({sha256,fbxBytes,resources}) {
  const file = await generatePreviewGlbFromBuffer(sha256,fbxBytes,resources);
  if (!file) throw Error('Blender unavailable / 未找到 Blender');
  return fs.readFile(file);
}

async function importGlb({glbBytes}) {
  const blender = await findBlender();
  if (!blender) throw Error('Blender unavailable / 未找到 Blender');
  // Only self-contained GLBs may be passed to the local importer.
  const json = JSON.parse(glbBytes.subarray(20,20+glbBytes.readUInt32LE(12)).toString('utf8'));
  for (const asset of [...(json.buffers || []),...(json.images || [])]) {
    if (asset.uri && !/^data:/i.test(asset.uri)) throw Error('External GLB resource / GLB 含外部引用');
  }
  const tmp = await fs.mkdtemp(path.join(productionTempRoot(),'mg-export-'));
  try {
    const input = path.join(tmp,'model.glb'), output = path.join(tmp,'model.fbx');
    await fs.writeFile(input,glbBytes);
    const script = [
      'import bpy, sys',
      'bpy.ops.wm.read_factory_settings(use_empty=True)',
      'bpy.ops.import_scene.gltf(filepath=sys.argv[-2])',
      'if not any(o.type=="MESH" for o in bpy.context.scene.objects): raise RuntimeError("No mesh")',
      'bpy.ops.export_scene.fbx(filepath=sys.argv[-1], path_mode="COPY", embed_textures=True, bake_anim=False)',
    ].join('\n');
    const scriptPath=path.join(tmp,'import.py');
    await fs.writeFile(scriptPath,script);
    await runTrustedPipeline({blender,python:await findBundledPython(),scriptPath,expectedSha256:sha256Hex(script),
      args:[input,output],timeoutMs:300000});
    return await fs.readFile(output);
  } finally {
    await fs.rm(tmp,{recursive:true,force:true});
  }
}

async function convert(fn,input,target) {
  try {
    const bytes = Buffer.from(await fn(input));
    if (!bytes.length) throw Error('Empty output');
    return bytes;
  } catch (error) {
    throw Error('Blender '+target+' conversion failed / Blender 转换失败: '+error.message,{cause:error});
  }
}

async function addMesh(entries,archiveBytes,stem,item,{formats,convertFbxToGlb,convertGlbToFbx}) {
  const files = await unzip(archiveBytes);
  let fbxBytes = files['model.fbx'] && Buffer.from(files['model.fbx']);
  let glbBytes = files['model.glb'] && Buffer.from(files['model.glb']);
  if (!fbxBytes && !glbBytes) throw Error('Missing model.fbx or model.glb / 缺少模型');
  if (fbxBytes) checkFBX(fbxBytes);
  if (glbBytes && glbBytes.toString('utf8',0,4)!=='glTF') throw Error('Invalid GLB / GLB 文件无效');
  const digest = createHash('sha256').update(fbxBytes || glbBytes).digest('hex');
  if (item.sha256 && item.sha256.toLowerCase()!==digest) throw Error('SHA-256 mismatch / 模型校验失败');
  item.sha256 = digest;
  const resources = [], names = new Set();
  for (const [key,data] of Object.entries(files)) {
    if (!/\.(png|jpe?g|webp|tga)$/i.test(key)) continue;
    const name = path.posix.basename(key);
    if (/[\\:*?"<>|]/.test(name) || reserved.test(name) || names.has(name.toLowerCase())) {
      throw Error('Unsafe or duplicate texture name / 贴图名称无效或重复');
    }
    names.add(name.toLowerCase());
    resources.push({name,data:Buffer.from(data)});
  }
  const input = {fbxBytes,glbBytes,sha256:digest,resources};
  item.fbxFile = item.glbFile = null;
  item.textureFiles = [];
  if (formats.includes('fbx')) {
    fbxBytes ??= await convert(convertGlbToFbx || importGlb,input,'FBX');
    item.fbxFile = stem+'.fbx';
    entries[item.fbxFile] = fbxBytes;
    for (const {name,data} of resources) {
      const filename = safePath(stem+'.fbm/'+name);
      item.textureFiles.push(filename);
      entries[filename] = data;
    }
  }
  if (formats.includes('glb')) {
    glbBytes ??= await convert(convertFbxToGlb || preview,input,'GLB');
    item.glbFile = stem+'.glb';
    entries[item.glbFile] = glbBytes;
  }
  return item;
}

function describe(bytes) { return {bytes:bytes.length,sha256:sha256Hex(bytes)}; }
function result(manifest,zipEntries,exportDir) {
  const {count,formats,items}=manifest;
  let singleFile=null;
  if (count===1 && formats.length===1 && !items[0].textureFiles.length) {
    const glb=formats[0]==='glb',filename=glb?items[0].glbFile:items[0].fbxFile;
    singleFile={filename,contentType:glb?'model/gltf-binary':'application/octet-stream',bytes:zipEntries[filename]};
  }
  return {...manifest,exportDir,zipEntries,singleFile};
}
function exportFile(dir,name) {
  const file=path.join(dir,safePath(name));
  guard(file.startsWith(dir+path.sep),'INVALID_REQUEST');
  if (path.dirname(file)!==dir) safeDirectory(path.dirname(file),true);
  return file;
}
function reuse(dir,binding) {
  const raw=fileState(path.join(dir,'manifest.json')).bytes;
  if (!raw) return null;
  const manifest=JSON.parse(raw);
  const {items,formats}=manifest;
  guard(Object.entries(binding).every(([k,v])=>digest(manifest[k])===digest(v)) &&
    items.length===manifest.count && items.length>0,'IDEMPOTENCY_CONFLICT');
  const entries=Object.create(null);
  for (const item of items) {
    guard(item.files.length===formats.length,'ARTIFACT_CORRUPT');
    for (const f of formats) {
      const artifact=item.files.find(x=>x.format===f);
      guard(artifact,'ARTIFACT_CORRUPT');
      const name=item[f+'File'];
      const data=fileState(exportFile(dir,name));
      guard(data.hash===artifact.sha256 && data.bytes?.length===artifact.bytes && artifact.bytes>0,'ARTIFACT_CORRUPT');
      entries[name]=data.bytes;
    }
    for (const {name,sha256,bytes} of item.attachments) {
      const data=fileState(exportFile(dir,name));
      guard(data.hash===sha256 && bytes>0 && data.bytes?.length===bytes,'ARTIFACT_CORRUPT');
      entries[name]=data.bytes;
    }
  }
  entries['manifest.json']=raw;
  return result(manifest,entries,dir);
}
function restoreExport(dir,binding) {
  const planFile=path.join(dir,'.export-intent.json');
  const state=fileState(planFile);
  if (!state.bytes) return reuse(dir,binding);
  const plan=JSON.parse(state.bytes);
  guard(digest(plan.binding)===digest(binding) && plan.files.at(-1)?.name==='manifest.json','IDEMPOTENCY_CONFLICT');
  for (const [i,item] of plan.files.entries()) {
    const file=exportFile(dir,item.name);
    const target=fileState(file);
    if (target.hash===item.sha256 && target.bytes.length===item.bytes) continue;
    guard(!target.bytes,'ARTIFACT_CORRUPT');
    const staged=fileState(path.join(dir,'.staged-'+i));
    guard(staged.hash===item.sha256 && staged.bytes?.length===item.bytes,'ARTIFACT_CORRUPT');
    syncReplace(file,staged.bytes);
  }
  const result=reuse(dir,binding);
  guard(result,'ARTIFACT_CORRUPT');
  for(let i=0;i<plan.files.length;i++) fsSync.rmSync(path.join(dir,'.staged-'+i),{force:true});
  fsSync.unlinkSync(planFile);
  return result;
}
async function finishExport(projectDir,formats,items,zipEntries,binding={},exportsRoot) {
  const batchName=binding.exportId??randomUUID();
  for (const item of items) {
    item.id=item.checkpointId;
    item.sourceSha256=item.sha256;
    item.files=formats.map(format=>({format,...describe(zipEntries[item[format+'File']])}));
    item.attachments=item.textureFiles.map(name=>({name,...describe(zipEntries[name])}));
  }
  const manifest={batchName,count:items.length,formats,items,...binding};
  zipEntries['manifest.json']=Buffer.from(JSON.stringify(manifest,null,2));
  if (!projectDir) return result(manifest,zipEntries,'');
  return withProjectTransaction({projectDir},()=>{
    const root=safeDirectory(exportsRoot??path.resolve(projectDir,'exports'),true);
    const dir=safeDirectory(path.join(root,batchName),true);
    const prior=restoreExport(dir,binding);
    if (prior) {
      guard(prior.zipEntries['manifest.json'].equals(zipEntries['manifest.json']),'IDEMPOTENCY_CONFLICT');
      return prior;
    }
    // An interrupted commit reuses the exact converted bytes.
    const files=[];
    for (const [name,bytes] of Object.entries(zipEntries)) {
      const current=fileState(exportFile(dir,name));
      guard(!current.bytes || current.bytes.equals(bytes),'IDEMPOTENCY_CONFLICT');
      syncReplace(path.join(dir,'.staged-'+files.length),bytes);
      files.push({name,...describe(bytes)});
    }
    syncReplace(path.join(dir,'.export-intent.json'),JSON.stringify({binding,files}));
    return restoreExport(dir,binding);
  });
}

async function provenance(dir,row) {
  let r=await readReceipt(dir,row.id);
  if (r.stage==='final' && r.parent && !r.components?.length) {
    const parent=await readReceipt(dir,r.parent);
    if (parent.tripoModelId) {
      guard(parent.sha256===r.sha256 && parent.partId===r.partId &&
        (!r.tripoModelId || parent.tripoModelId===r.tripoModelId),'ARTIFACT_CORRUPT');
      r=parent;
    }
  }
  if (!r.tripoModelId) return {};
  guard(['tripo_mesh','tripo_retexture'].includes(r.stage) && uuid(r.viewId) && uuid(r.parent),'ARTIFACT_CORRUPT');
  return {tripo:{tripoModelId:r.tripoModelId,stage:r.stage,surfaceType:r.surfaceType ??
    (r.stage==='tripo_mesh'?'organic':'hard_surface'),partName:r.partName||r.partId,faces:r.faces??null,
    sourceId:r.parent,viewId:r.viewId,resolution:r.resolution??null,effectIds:r.effectIds??[]}};
}
export async function exportTraceCheckpoints({dir,projectDir,projectName='model',liveSettings=null,projectId,
  taskId='legacy',inputVersion,idempotencyKey=randomUUID(),exportsRoot,
  exportId,requestDigest,frozen,convertFbxToGlb=null,...options}) {
  if (!projectDir) throw Error('Missing project directory / 缺少项目目录');
  const opts=normalizeExportOptions(options),formats=opts.formats;
  requestDigest??=digest(opts);
  let binding;
  const snapshot=await withProjectTransaction({projectDir},tx=>{
    const ws=checkWorkspaceVersion(tx,dir,projectId,inputVersion);
    projectId??=ws?.projectId??path.resolve(projectDir);
    inputVersion??=ws?.inputVersion??deterministicId([projectId,path.basename(dir)]);
    exportId??=deterministicId([projectId,taskId,idempotencyKey,requestDigest]);
    guard(uuid(exportId) && uuid(inputVersion),'INVALID_REQUEST');
    binding={exportId,inputVersion,requestDigest,formats};
    return withTargets(tx,[dir],[],async ()=>{
      const root=safeDirectory(exportsRoot??path.resolve(projectDir,'exports'),true);
      const dest=safeDirectory(path.join(root,exportId),true);
      const prior=restoreExport(dest,binding);
      if (prior) {
        if (frozen) guard(prior.items.length===frozen.length && prior.items.every((it,i)=>it.id===frozen[i].id &&
          it.sourceSha256===frozen[i].sha256),'IDEMPOTENCY_CONFLICT');
        return {prior};
      }
      const rows=frozen??await selectCheckpointsForExport(dir,liveSettings,opts);
      const sources=[];
      for (const row of rows) {
        const archive=await readAgentTraceModel(dir,row.id);
        sources.push({row:{...row,...await provenance(dir,row)},archive});
      }
      return {sources};
    });
  });
  if (snapshot.prior) return snapshot.prior;
  const entries=Object.create(null),items=[];
  for (const {row,archive} of snapshot.sources) {
    const rank=items.length+1;
    const stem=[String(rank).padStart(2,'0'),safeName(row.partName || row.partId || projectName || 'whole'),
      row.stage,value(row)==null?'NA':'S'+value(row),row.id.slice(0,8)].join('_');
    items.push(await addMesh(entries,archive,stem,{rank,checkpointId:row.id,...row},{formats,convertFbxToGlb}));
  }
  return finishExport(projectDir,formats,items,entries,binding,exportsRoot);
}

export async function exportSingleMeshArchive({archiveBytes,name='model',formats=defaults,sha256='',projectDir='',
  convertFbxToGlb=null,convertGlbToFbx=null}) {
  formats = outputFormats(formats);
  const entries = Object.create(null);
  const item = await addMesh(entries,archiveBytes,safeName(name),{rank:1,checkpointId:null,partId:'',partName:name,
    stage:null,score:null,scriptScore:null,passed:null,hardVeto:false,warnings:[],sha256},
    {formats,convertFbxToGlb,convertGlbToFbx});
  return finishExport(projectDir,formats,[item],entries);
}

export function sendExportDownload(res,{singleFile,zipEntries,batchName,exportDir,count}) {
  const {filename,contentType,bytes} = singleFile || {
    filename:batchName+'.zip',contentType:'application/zip',bytes:zipStoreBytes(zipEntries),
  };
  res.writeHead(200,{
    'Content-Type':contentType,'Content-Length':bytes.length,'Cache-Control':'no-store',
    'Content-Disposition':"attachment; filename*=UTF-8''"+encodeURIComponent(filename),
    'X-Content-Type-Options':'nosniff','X-Export-Dir':encodeURIComponent(exportDir),'X-Export-Count':String(count),
  });
  res.end(bytes);
}
