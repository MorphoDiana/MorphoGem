// Read-only history, not checkpoint verification: polling must never load FBX or texture data.
import fs, {constants} from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {checkFBX,zipStoreBytes} from './public/mgem-project.mjs';

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const INSPECTION = /^inspection-[a-zA-Z0-9_-]{1,48}$/;
const views = ['front','iso','back','left','right','top','bottom','side'];
const referenceNames = ['design','front','left','right','back','top','bottom'].map(v=>`ref_${v}.png`);
const images = [...referenceNames,'local_comparison.png', ...Array.from({length:6}, (_,i)=>`part_review_${i+1}.png`),
  ...views.map(v=>`geometry/${v}.png`), ...views.map(v=>`render_${v}.png`),
  ...['clay','coloring','material'].map(s=>`${s}_audit_board.png`)];
const MAX_STEPS = 64, MB = 1024 * 1024;
const uuid = id => typeof id === 'string' && UUID.test(id);
const list = x => Array.isArray(x) ? x : [];
const number = x => Number.isFinite(x) ? x : null;
// CLI warnings can contain full paths from Blender/Python exceptions.
const text = x => typeof x === 'string' ? x.slice(0,256).replace(/(?:[a-z]:[\\/]|\\\\|(?<!\w)\/)[^\r\n]*/gi,'[path]') : '';

async function directory(dir) {
  return (await fs.lstat(dir).catch(()=>null))?.isDirectory(); // no junctions or symlinks
}

// Validate each component below the trusted workspace, then check the opened inode
// before reading. Use an explicit length even if a writer is appending concurrently.
async function readFile(file, limit, tail = false) {
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.nlink !== 1 || (!tail && stat.size > limit)) throw Error('Invalid trace file');
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const opened = await handle.stat();
    // On Windows Electron's libuv may report dev=0 for lstat, but fstat
    // supplies the real volume serial. Keep the inode and link checks in both cases.
    const unknownDevice = process.platform === 'win32' && stat.dev === 0;
    if ((!unknownDevice && opened.dev !== stat.dev) || opened.ino !== stat.ino || opened.nlink !== 1) throw Error('Changed trace file');
    const size = Math.min(limit,stat.size), data = Buffer.alloc(size);
    for (let offset = 0; offset < size;) {
      const {bytesRead} = await handle.read(data,offset,size-offset,stat.size-size+offset);
      if (!bytesRead) throw Error('Incomplete trace file');
      offset += bytesRead;
    }
    return {data, truncated:stat.size > size, mtime:stat.mtime};
  } finally { await handle.close(); }
}

async function json(dir, name, limit = 256 * 1024) {
  try {
    const {data,mtime} = await readFile(path.join(dir,name),limit);
    return {value:JSON.parse(data.toString('utf8')),mtime};
  } catch { return {}; } // missing, oversized or not finished yet
}

async function progress(dir) {
  const events = new Map(), rounds = new Map();
  const log = await readFile(path.join(dir,'progress.jsonl'),MB,true).catch(()=>null);
  if (!log) return events;
  const lines = log.data.toString('utf8').split('\n');
  if (log.truncated) lines.shift();
  let partialRun;
  for (const line of lines) {
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    const run = text(row?.run);
    if (!run) continue;
    if (log.truncated) partialRun ??= run;
    // Turns without a selected asset count too. Don't invent an ordinal for a partial run.
    const round = (rounds.get(run) || 0) + 1;
    rounds.set(run,round);
    if (!uuid(row.id)) continue;
    const event = {run,round:run === partialRun ? null : round,action:text(row.action)};
    events.set(row.id,event);
    events.set(`${row.id}:${run}`,event);
  }
  return events;
}

function findings(review, report, kind) {
  const geometry = kind === 'geometry', key = geometry ? 'review_edge_pct' : 'color_outlier_pct';
  let rows = review?.[kind];
  if (!Array.isArray(rows)) {
    // Same thresholds and one view per mesh as inspectParts in scripts/blender-agent.mjs.
    rows = list(report?.views).filter(r=>geometry ? r?.edge_px >= 60 && r.review_edge_pct >= 30 :
      r?.interior_px >= 256 && r.color_outlier_pct >= 15);
    const sort = geometry ? 'review_edge_px' : key;
    rows.sort((a,b)=>b[sort]-a[sort]);
  }
  const result = [], seen = new Set();
  for (const r of rows) {
    if (!r || seen.has(r.id ?? r.name) || !Number.isFinite(r[key]) || !views.includes(r.view) ||
        list(r.bbox).length !== 4 || !r.bbox.every(Number.isFinite)) continue;
    seen.add(r.id ?? r.name);
    result.push({name:text(r.name),view:r.view,bbox:r.bbox,[key]:r[key]});
    if (result.length === 6) break;
  }
  return result;
}

async function imageNames(dir) {
  const names = new Set();
  for (const prefix of ['', 'geometry/']) {
    const folder = path.join(dir,prefix);
    if (prefix && !await directory(folder)) continue;
    const entries = await fs.opendir(folder).catch(()=>null);
    if (!entries) continue;
    for await (const entry of entries) {
      const name = prefix + entry.name;
      if (!entry.isFile() || !images.includes(name)) continue;
      const stat = await fs.lstat(path.join(dir,name)).catch(()=>null);
      // Skip empty/partial renders without loading image bytes during polling.
      if (stat?.isFile() && stat.nlink === 1 && stat.size >= 33 && stat.size <= (referenceNames.includes(name) ? 64 : 16)*MB) names.add(name);
    }
  }
  return images.filter(name=>names.has(name));
}

async function details(dir, step) {
  const {value:report} = await json(dir,'part_review.json',4*MB);
  const parts = step.bom?.length ? step.bom : list(report?.parts).slice(0,128).map(p=>({name:text(p?.name),triangles:number(p?.triangles)}));
  const {review,bom,...base} = step;
  if (['clay','coloring','material','assembly'].includes(step.stage)) {
    const {value:audit} = await json(path.dirname(dir),`audit-${step.id}.json`,32*1024);
    if (audit?.id===step.id && uuid(audit.bestId)) base.audit = {
      bestId:audit.bestId,rolledBack:audit.rolledBack===true,rotate:audit.rotate===true,
      critique:text(audit.critique)};
  }
  return {...base,parts,geometry:findings(review,report,'geometry'),color:findings(review,report,'color'),
    images:await imageNames(dir)};
}

// Older projects only have a loose refs.json. Expose just existing local PNGs
// as a read-only reference set, not as an invented build or generation step.
async function looseViews(dir) {
  const {value:refs} = await json(dir,'refs.json');
  const files = new Map();
  for (const angle of views.filter(v=>v!=='iso')) {
    const raw=refs?.[angle];
    if (typeof raw !== 'string' || !/^[^\\/:\x00-\x1f]+\.png$/i.test(raw)) continue;
    const file=path.join(dir,raw);
    const stat=await fs.lstat(file).catch(()=>null);
    if (stat?.isFile() && stat.nlink===1 && stat.size>=33 && stat.size<=16*MB) files.set(`ref_${angle}.png`,file);
  }
  return files;
}

export async function readAgentTrace(dir) {
  if (!await directory(dir)) return {selectedId:'',steps:[]};
  const {value:selected} = await json(dir,'selected.json');
  const selectedId = uuid(selected?.id) ? selected.id : '';
  const events = await progress(dir), steps = [];
  const entries = await fs.opendir(dir).catch(()=>null);
  if (!entries) return {selectedId,steps};
  for await (const entry of entries) {
    const id = entry.name, inspection = INSPECTION.test(id);
    if (!entry.isDirectory() || (!uuid(id) && !inspection)) continue;
    const folder = path.join(dir,id);
    if (!await directory(folder)) continue;
    // An inspection is evidence, never a checkpoint. Older inspections have no
    // metadata; never infer their source from today's selection or references.
    const {value,mtime} = await json(folder,inspection ? 'part_review.json' : 'receipt.json',inspection ? 4*MB : MB);
    if (inspection ? !Array.isArray(value?.parts) : value?.id !== id) continue;
    let r = value;
    if (inspection) {
      const {value:meta} = await json(folder,'inspection.json');
      r = {stage:'inspect',parent:meta?.checkpointId,createdBy:meta?.run,partId:meta?.partId,partName:meta?.partName};
    }
    const creator = text(r.createdBy), p = r.projection;
    const event = events.get(creator ? `${id}:${creator}` : id);
    const createdAt = typeof r.createdAt === 'string' && Number.isFinite(Date.parse(r.createdAt)) ?
      new Date(r.createdAt).toISOString() : mtime.toISOString();
    const bom = list(r.parts || r.components).slice(0,64).map(p=>({id:text(p?.partId || p?.id),name:text(p?.partName || p?.name),description:text(p?.description)}));
    steps.push({id,parent:uuid(r.parent) ? r.parent : null,parents:list(r.parents).filter(uuid).slice(0,65),stage:text(r.stage),createdAt,
      partId:text(r.partId),partName:text(r.partName),viewId:uuid(r.viewId) ? r.viewId : null,summary:text(r.summary),bom,readOnly:inspection || r.stage==='final' || r.stage==='lowpoly',
      inspectionId:r.stage==='final' && INSPECTION.test(r.inspectionId||'') ? r.inspectionId : undefined,
      quality:r.quality && ['clay','coloring','material'].includes(r.stage) ? {
        target:number(r.quality.target),attempt:number(r.quality.attempt),limit:number(r.quality.limit),
        passed:r.quality.passed===true,bestScore:number(r.quality.bestScore)} : undefined,
      faces:number(r.faces),score:number(r.score),missing:number(r.missing),warnings:list(r.warnings).slice(0,12).map(text),
      run:creator || event?.run || '',round:event?.round ?? null,action:event?.action || '',review:r.review,
      projection:p && Number.isFinite(p.covered_texels) ? {covered_texels:p.covered_texels,
        projected_texels:number(p.projected_texels),objects:list(p.objects).slice(0,128).map(text)} : null,
      sha256:text(r.sha256)});
  }
  steps.sort((a,b)=>a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  // Bound each stage independently: many clay revisions must not evict the BOM or sibling parts.
  const groupOf = s => JSON.stringify([s.stage,s.partId]);
  const selectedStep = steps.find(s=>s.id===selectedId);
  const counts = new Map(selectedStep ? [[groupOf(selectedStep),1]] : []);
  const retained = [];
  for (let i=steps.length-1; i>=0; i--) {
    const s = steps[i], group=groupOf(s);
    if (s===selectedStep) { retained.push(s); continue; }
    const count=counts.get(group)||0;
    if (count >= MAX_STEPS || retained.length >= 512) continue;
    counts.set(group,count+1);
    retained.push(s);
  }
  steps.length=0;
  steps.push(...retained.reverse());
  for (const step of steps) {
    if (!step.inspectionId) continue;
    const linked=steps.find(s=>s.id===step.inspectionId && s.stage==='inspect' && s.parent===step.parent);
    if (linked) { step.parent=linked.id; step.parents=[linked.id]; }
  }
  // Expand only the retained versions, serially so large review reports don't pile up.
  for (const [i,step] of steps.entries()) steps[i] = await details(path.join(dir,step.id),step);
  if (!steps.some(s=>s.stage==='whole_views')) {
    const loose = await looseViews(dir);
    if (loose.size) steps.unshift({id:'legacy-refs',stage:'whole_views',legacy:true,readOnly:true,images:[...loose.keys()],parents:[],parts:[]});
  }
  return {selectedId,steps};
}

// Fetch a local-only mesh on demand. Never expose build.py, .blend or arbitrary
// receipt paths; open only verified mesh/texture basenames in this checkpoint.
export async function readAgentTraceModel(dir,id) {
  if (!uuid(id) || !await directory(dir)) throw Error('Invalid checkpoint');
  const folder = path.join(dir,id);
  if (!await directory(folder)) throw Error('Missing checkpoint');
  const {value:record} = await json(folder,'receipt.json');
  if (record?.id !== id || !['clay','coloring','material','assembly','final','lowpoly'].includes(record.stage)) throw Error('Not a mesh checkpoint');
  const entries = Object.create(null);
  let remaining = 384*MB;
  async function add(file,name,digest) {
    const {data} = await readFile(file,remaining);
    if (!digest || createHash('sha256').update(data).digest('hex') !== digest) throw Error('Checkpoint changed');
    remaining -= data.length;
    entries[name] = data;
  }
  await add(path.join(folder,'model.fbx'),'model.fbx',record.sha256);
  checkFBX(entries['model.fbx']);
  for (const [name,digest] of Object.entries(record.resources || {})) {
    if (!/^[^\\/:\x00-\x1f]+\.(png|jpe?g|webp|tga)$/i.test(name) || /^render_/.test(name)) continue;
    const fbm = path.join(folder,'model.fbm');
    const rootFile = path.join(folder,name);
    if (name.startsWith('T_') && await fs.lstat(rootFile).catch(()=>null)) await add(rootFile,name,digest);
    else if (await directory(fbm)) await add(path.join(fbm,name),name,digest);
  }
  return zipStoreBytes(entries);
}

export async function readAgentTraceImage(dir,id,name) {
  if (id==='legacy-refs' && await directory(dir)) {
    const file=(await looseViews(dir)).get(name);
    if (file) {
      const {data}=await readFile(file,16*MB);
      if (data.subarray(0,16).equals(Buffer.from('89504e470d0a1a0a0000000d49484452','hex'))) return data;
    }
    throw Error('Trace image unavailable');
  }
  try {
    if (typeof id === 'string' && (uuid(id) || INSPECTION.test(id)) && images.includes(name) &&
        await directory(dir) && await directory(path.join(dir,id)) &&
        (!name.startsWith('geometry/') || await directory(path.join(dir,id,'geometry')))) {
      const {data} = await readFile(path.join(dir,id,name),referenceNames.includes(name) ? 64*MB : 16*MB);
      if (data.length >= 33 && data.subarray(0,16).equals(Buffer.from('89504e470d0a1a0a0000000d49484452','hex'))) return data;
    }
  } catch { /* don't leak local paths through filesystem errors */ }
  throw Error('Trace image unavailable');
}
