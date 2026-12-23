// Standalone Blender workspace. Only the master publishes a selected checkpoint to the canvas.
import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {atomicWrite, findBlender, findVisionPython} from '../server-blender.mjs';
import {checkFBX} from '../public/mgem-project.mjs';
import {runBmeshInBlender} from './blender-ops-cli.mjs';
import {branchFolder, refinementProgress} from './agent-refinement.mjs';
import {artifactCheckpoint,recordArtifact} from './agent-artifacts.mjs';
import {beforeBuild,qualityIssue,qualityMessage,readPolicy,stageBudget} from './agent-quality.mjs';
import {artifactStages,modelStages as stages,partKey,assemblyConfig,readReceipt,readManifest,listReceipts,verifyJoin,uuid} from './agent-route.mjs';

const root = fileURLToPath(new URL('../atomic_blender_mcp/', import.meta.url));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const load = async p => JSON.parse(await fs.readFile(p, 'utf8'));
// PNG metadata includes the render time. Only compare the actual image payload.
async function pixels(file) {
  const buf = await fs.readFile(file), chunks = [];
  for (let i = 8; i + 12 <= buf.length;) {
    const size = buf.readUInt32BE(i);
    if (buf.toString('ascii',i+4,i+8) === 'IDAT') chunks.push(buf.subarray(i+8,i+8+size));
    i += 12 + size;
  }
  if (!chunks.length) throw Error('Invalid render');
  return Buffer.concat(chunks);
}
const save = (p, data) => atomicWrite(p, JSON.stringify(data, null, 2));
const angles = ['front', 'back', 'left', 'right', 'top', 'bottom', 'side', 'iso'];
const execute = async (bin, args) => {
  try {
    await promisify(execFile)(bin, args, {windowsHide: true, timeout: 360000, maxBuffer: 8 * 1024 * 1024});
  } catch (e) {
    throw Error((e.stderr || e.stdout || e.message).slice(-1800));
  }
};

// Derived output: never change selected.json or execute the high model's build script.
export async function buildLowPoly(dir,source,target,run) {
  const blender = await findBlender();
  if (!blender) throw Error('请先配置 Blender / Configure Blender first');
  const id = randomUUID(), folder = path.join(dir,id);
  await fs.mkdir(folder);
  const file = name => path.join(folder,name);
  const input = await fs.mkdtemp(path.join(dir,'low-input-'));
  const args = ['--background','--factory-startup','--disable-autoexec','--python-exit-code','1','--python'];
  try {
    // FBX import can extract embedded images next to its input. Work on a copy.
    const copy = path.join(input,'model.fbx');
    await fs.copyFile(source.fbxPath,copy);
    if (hash(await fs.readFile(copy)) !== source.sha256) throw Error('High model changed');
    await fs.mkdir(path.join(input,'model.fbm'));
    for (const texture of source.texturePaths) {
      const dest = path.join(input,'model.fbm',path.basename(texture));
      await fs.copyFile(texture,dest);
      if (hash(await fs.readFile(dest)) !== source.resources[path.basename(texture)]) throw Error('High model texture changed');
    }
    await execute(blender,[...args,path.join(root,'agent_lowpoly.py'),'--',copy,folder,String(target ?? 'auto')]);
    const report = await load(file('lowpoly.json'));
    const {faces,sourceFaces} = report;
    if (!Number.isInteger(faces) || !Number.isInteger(sourceFaces) || faces < 1 || faces >= sourceFaces ||
        (target && Math.abs(faces-target) > target*.05)) throw Error('低模面数校验失败 / Invalid low-poly result');
    const fbxPath = file('model.fbx'), bytes = await fs.readFile(fbxPath);
    checkFBX(bytes);
    await execute(blender,[...args,path.join(root,'lookdev_pipeline.py'),'--','--mode','render_stage','--agent_snapshot',
      '--stage','material','--fbx',fbxPath,'--views','front,iso','--out_dir',folder,'--resolution','512','--samples','12']);
    const scriptPath = file('build.py');
    await fs.writeFile(scriptPath,`# Derived using agent_lowpoly.py from ${source.id} (${source.sha256})\n# Target: ${target ?? 'auto'}; polygons: ${sourceFaces} -> ${faces}\n`);
    const {hashes:resources,texturePaths} = await snapshotResources(folder,true);
    const receipt = {id,stage:'lowpoly',parent:source.id,parents:[source.id],sourceHash:source.sha256,faces,sourceFaces,
      targetFaces:report.targetFaces,automaticBudget:report.auto,createdBy:run,createdAt:new Date().toISOString(),preview:true,resources,sha256:hash(bytes),
      fingerprint:hash(Buffer.concat([Buffer.from('lowpoly'),bytes])),score:null,
      warnings:report.targetMet ? [] : [`保形优先 / Protected detail: ${sourceFaces} → ${faces} polygons`]};
    await save(file('receipt.json'),receipt);
    return {...receipt,fbxPath,texturePaths,scriptPath,previewPath:file('render_front.png')};
  } catch (err) {
    await fs.rm(folder,{recursive:true,force:true});
    throw err;
  } finally {
    await fs.rm(input,{recursive:true,force:true});
  }
}

export async function readSelection(dir) {
  try { return await load(path.join(dir, 'selected.json')); }
  catch (e) { if (e.code !== 'ENOENT') throw e; return null; }
}

export async function checkpoint(dir, id) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw Error('Invalid checkpoint id');
  const folder = path.join(dir, id);
  const record = await readReceipt(dir,id);
  if (artifactStages.includes(record.stage)) return artifactCheckpoint(dir,id);
  const fbxPath = path.join(folder, 'model.fbx');
  const bytes = await fs.readFile(fbxPath);
  checkFBX(bytes);
  if (record.id !== id || !record.faces || record.sha256 !== hash(bytes)) {
    throw Error('Checkpoint does not match the exported mesh');
  }
  const resources = await snapshotResources(folder, record.preview);
  if (JSON.stringify(record.resources) !== JSON.stringify(resources.hashes)) throw Error('Checkpoint script, texture or preview changed');
  const reviewPaths = Object.keys(record.reviewHashes || {}).map(name => {
    if (!/^(?:part_review_[1-6]|local_comparison)\.png$/.test(name)) throw Error('Invalid review image name');
    return path.join(folder,name);
  });
  for (const file of reviewPaths) {
    if (hash(await fs.readFile(file)) !== record.reviewHashes[path.basename(file)]) throw Error('Review image changed');
  }
  return {...record, fbxPath, reviewPaths, texturePaths:resources.texturePaths, scriptPath:path.join(folder, 'build.py'),
    previewPath:record.preview ? path.join(folder, 'render_front.png') : ''};
}

async function snapshotResources(folder, preview) {
  const texturePaths = [];
  for (const item of await fs.readdir(folder, {recursive:true, withFileTypes:true})) {
    if (item.isFile() && /\.(png|jpe?g|tga|webp)$/i.test(item.name) &&
        (item.name.startsWith('T_') || item.parentPath.endsWith('.fbm'))) {
      if (!texturePaths.some(p => path.basename(p).toLowerCase() === item.name.toLowerCase())) {
        texturePaths.push(path.join(item.parentPath, item.name));
      }
    }
  }
  const hashes = {};
  const paths = ['build.py', ...(preview ? ['render_front.png','render_iso.png'] : [])].map(p => path.join(folder,p));
  for (const file of [...paths,...texturePaths.sort()]) hashes[path.basename(file)] = hash(await fs.readFile(file));
  return {texturePaths, hashes};
}

async function select(dir, id, run) {
  const asset = await checkpoint(dir, id);
  if (asset.stage === 'lowpoly') throw Error('Low-poly outputs are read-only. Select the source high model.');
  const folder = await branchFolder(dir,run);
  let pathIds;
  if (folder !== dir) {
    const spec = await load(path.join(folder,'branch.json'));
    if (spec.jobs) {
      const previous = await readSelection(folder);
      const index = spec.jobs.findIndex(t=>t.stage===asset.stage && t.partId===(asset.partId||''));
      if (index<0) throw Error('Unexpected revision task');
      pathIds = [...(previous.pathIds || []).slice(0,index),id];
    }
    await refinementProgress(spec,run,{id,pathIds},key => checkpoint(dir,key));
  }
  await save(path.join(folder, 'selected.json'), {id, run, pathIds,stage:asset.stage, fingerprint:asset.fingerprint,
    partId:asset.partId || '',partName:asset.partName || '',viewId:asset.viewId || null});
  return asset;
}

async function references(dir,viewId,partId) {
  const refs = {};
  if (viewId) {
    const record = await artifactCheckpoint(dir,viewId);
    if ((record.partId || '') !== partId || !['whole_views','part_views'].includes(record.stage)) throw Error('Wrong reference scope');
    for (const [angle,file] of Object.entries(record.images)) refs[angle] = path.join(dir,record.id,file);
    return refs;
  }
  if (partId) return refs; // Never project a whole concept over an isolated component.
  let map;
  try { map = await load(path.join(dir, 'refs.json')); }
  catch (e) { if (e.code === 'ENOENT') return refs; throw e; }
  for (const [angle, file] of Object.entries(map)) {
    if (angles.includes(angle) && typeof file === 'string') refs[angle] = path.resolve(dir, file);
  }
  return refs;
}

// Render-independent evidence: do not let a projected line count as a mesh detail.
export async function inspectParts({folder,fbxPath,stage,refs,blender}) {
  const names = [...new Set(['front','iso',...Object.keys(refs).filter(k => angles.includes(k))])];
  await execute(blender,['--background','--factory-startup','--disable-autoexec','--python-exit-code','1',
    '--python',path.join(root,'agent_geometry.py'),'--',fbxPath,path.join(folder,'geometry'),names.join(',')]);
  await execute(await findVisionPython(),['-B',path.join(root,'agent_part_review.py'),folder,stage]);
  const {parts,views,boards} = await load(path.join(folder,'part_review.json'));
  const geometry = views.filter(x => x.edge_px >= 60 && x.review_edge_pct >= 30)
    .sort((a,b) => b.review_edge_px-a.review_edge_px);
  const color = views.filter(x => x.interior_px >= 256 && x.color_outlier_pct >= 15)
    .sort((a,b) => b.color_outlier_pct-a.color_outlier_pct);
  const unique = rows => [...new Set(rows.map(r => r.id))].slice(0,6).map(id => rows.find(r => r.id === id));
  return {partCount:parts.length, measured:views.length,boards,geometry:unique(geometry),color:unique(color)};
}

export async function agentCommand(dir, run, cmd, arg, projectionViews) {
  if (!dir || !run) throw Error('Blender Agent workspace and run are required');
  const draftDir = await branchFolder(dir,run);
  let current = await readSelection(draftDir);
  const branch = draftDir !== dir ? await load(path.join(draftDir,'branch.json')) : null;
  if (cmd === 'status') {
    const versions = (await listReceipts(dir)).reverse().map(({id,parent,stage,partId,partName,score,missing,createdAt}) =>
      ({id,parent,stage,partId,partName,score,missing,createdAt}));
    return {current, ...(branch ? {branch,draftDir} : {}), versions};
  }
  const role = process.env.MORPHOGEM_AGENT_ROLE;
  if (role==='scheduler' || role==='audit') throw Error('只读会话 / Scheduler and auditor may only read status');
  // One mesh per dispatched turn. The exclusive file also guards concurrent CLI
  // processes in the same draft. Only the host issues a fresh turn token.
  const token = process.env.MORPHOGEM_BUILD_TURN;
  if (role==='builder' && cmd!=='inspect') {
    if (!uuid.test(token)) throw Error('Invalid builder turn');
    const attempt = path.join(draftDir,`attempt-${token}`);
    try {
      if (['build','coloring','material','assemble'].includes(cmd)) await fs.writeFile(attempt,cmd,{flag:'wx'});
      else {
        await fs.stat(attempt);
        throw Error('请等待独立审核 / Stop this turn for independent audit');
      }
    } catch (e) {
      if (e.code==='EEXIST') throw Error('请等待独立审核 / Stop this turn for independent audit');
      if (e.code!=='ENOENT') throw e;
    }
  }
  if (cmd === 'select') return select(dir, arg, run);
  if (cmd === 'inspect') {
    if (!current) throw Error('Select a checkpoint before inspection');
    const asset = await checkpoint(dir,current.id);
    if (!asset.fbxPath) throw Error('Choose a mesh checkpoint to inspect');
    const blender = await findBlender();
    if (!blender) throw Error('Configure Blender first');
    // Existing immutable checkpoints can be inspected without re-running their Python.
    const folder = await fs.mkdtemp(path.join(dir,'inspection-'));
    const refs = await references(dir,asset.viewId,asset.partId || '');
    await save(path.join(folder,'refs.json'),refs);
    for (const key of angles) {
      const name = `render_${key}.png`;
      try { await fs.copyFile(path.join(dir,current.id,name),path.join(folder,name)); }
      catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
    const review = await inspectParts({folder,refs,blender,stage:asset.stage,fbxPath:asset.fbxPath});
    await save(path.join(folder,'inspection.json'),{checkpointId:current.id,stage:asset.stage,partId:asset.partId,partName:asset.partName,run});
    await save(path.join(draftDir,'last-inspection.json'),{checkpointId:current.id,id:path.basename(folder),run});
    return {folder,id:current.id,...review};
  }
  if (!['record','build','coloring','material','assemble','final'].includes(cmd)) throw Error('Expected record, build, coloring, material, assemble, inspect, final, select or status');
  const manifest = cmd === 'record' ? await readManifest(draftDir,arg) : null;
  if (cmd === 'record' && !artifactStages.includes(manifest?.stage)) throw Error('Invalid artifact stage');
  const stage = cmd === 'build' ? (arg || 'clay') : cmd === 'assemble' ? 'assembly' : manifest ? manifest.stage : cmd;
  if (cmd === 'build' && !stages.includes(stage)) throw Error('Invalid build stage');
  const expected = uuid.test(run) && ['assemble','final'].includes(cmd)
    ? await readManifest(draftDir,`join-${run}.json`).catch(e => { if (e.code !== 'ENOENT') throw e; }) : null;
  const progress = branch ? await refinementProgress(branch,run,current,key=>checkpoint(dir,key)) : null;
  const policy = await readPolicy(draftDir,run);
  // A replay cursor has one slot per task. A retry replaces that slot, not
  // the following task, and keeps the failed receipt available for inspection.
  const retryJob = branch?.jobs && policy && stages.includes(stage) && progress.asset?.stage===stage;
  const nextJob = branch?.jobs?.[progress.lineage.length-(retryJob ? 1 : 0)];
  const whole = ['assembly','final','whole_views','bom'].includes(stage);
  const requestedPart = manifest?.partId || (cmd === 'build' ? projectionViews : '');
  const partId = whole ? '' : requestedPart || nextJob?.partId || branch?.partId || current?.partId || '';
  if (process.env.MORPHOGEM_PART_POOL === run && !expected && !['bom','whole_views'].includes(stage)) {
    const shared = current?.stage === 'whole_views' ? await readReceipt(dir,current.id) : current;
    const bomId = shared?.stage === 'bom' ? shared.id : shared?.stage === 'whole_views' ? shared.parent : null;
    if (nextJob?.partId || (bomId && (await readReceipt(dir,bomId)).parts?.length > 1)) {
      throw Error('并行拆件由主机调度，请结束本轮 / Shared inputs ready. End this turn now; the host will run the part pool.');
    }
  }
  if (branch?.jobs && (!nextJob || stage!==nextJob.stage || partId!==nextJob.partId)) throw Error(`Next task: ${JSON.stringify(nextJob || 'done')}`);
  if (nextJob?.partId && partId!==current?.partId) current=await readReceipt(dir,progress.shared);
  if (partId && (typeof partId !== 'string' || !partKey.test(partId))) throw Error('Invalid part ID');
  if (branch?.partId && !whole && partId !== branch.partId) throw Error('Cannot change sibling parts');
  const samePart = (current?.partId || '') === partId;
  const partName = manifest?.partName || (samePart && current?.partName) || nextJob?.partName || branch?.partName || partId;
  if (branch) {
    const allowed = branch.sequence.slice(0,branch.sequence.length-progress.remaining.length+1);
    if (!allowed.includes(stage)) throw Error(`先完成当前版本的前置阶段 / Next required stage: ${progress.remaining[0] || branch.sequence.at(-1)}`);
  }
  if (manifest) {
    // Record the actual parent; a separate component must not inherit its sibling's chain.
    const inherit = current && artifactStages.includes(current.stage) && (samePart || !current.partId);
    const parent = branch ? current.id : manifest.parent ?? manifest.parents?.[0] ?? (inherit ? current.id : null);
    if (branch && !artifactStages.includes(current.stage)) throw Error('Select the branch source before revising images');
    if (branch?.partId && stage==='bom') {
      const original = await artifactCheckpoint(dir,branch.checkpointId);
      const siblings = parts=>parts.filter(p=>p.id!==branch.partId);
      if (!manifest.parts?.some(p=>p.id===branch.partId) || JSON.stringify(siblings(manifest.parts))!==JSON.stringify(siblings(original.parts))) {
        throw Error('A scoped BOM edit must preserve the other component definitions');
      }
    }
    for (const pid of new Set([parent,...(manifest.parents || [])].filter(Boolean))) {
      const prior = await readReceipt(dir,pid);
      if (prior.partId && prior.partId !== partId) throw Error('Unrelated component reference');
    }
    const item = await recordArtifact(dir,run,{...manifest,partId,partName},{baseDir:draftDir,parent});
    return select(dir,item.id,run);
  }
  const checkSource = async source => {
    if (!policy) return;
    const failed = await qualityIssue(dir,source,policy);
    if (failed) throw Error(qualityMessage(failed,await stageBudget(dir,run,failed.stage,failed.partId,policy)));
  };
  const quality = policy && stages.includes(stage) ? await beforeBuild(dir,run,stage,partId,current,policy) : undefined;
  if (cmd === 'final') {
    if (!current || ![...stages,'assembly'].includes(current.stage)) throw Error('Select a completed model before finalizing');
    const source = await checkpoint(dir,current.id);
    await checkSource(source);
    if (expected) verifyJoin(expected,source.components);
    const id = randomUUID(), folder = path.join(dir,id);
    await fs.mkdir(folder);
    for (const src of [source.fbxPath,source.scriptPath,...source.texturePaths,...source.reviewPaths]) {
      const dest = source.texturePaths.includes(src) ? path.join(folder,'model.fbm') : folder;
      await fs.mkdir(dest,{recursive:true});
      await fs.copyFile(src,path.join(dest,path.basename(src)));
    }
    for (const name of ['model.blend','part_review.json','diagnostics.json','assembly.json',...angles.map(v=>`render_${v}.png`)]) {
      try { await fs.copyFile(path.join(dir,current.id,name),path.join(folder,name)); }
      catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
    const {hashes:resources} = await snapshotResources(folder,source.preview);
    const receipt = await readReceipt(dir,current.id);
    const inspection = await readManifest(draftDir,'last-inspection.json').catch(()=>null);
    const inspectionId = inspection?.checkpointId===current.id && inspection.run===run ? inspection.id : null;
    await save(path.join(folder,'receipt.json'),{...receipt,id,stage:'final',quality:undefined,parent:current.id,parents:[current.id],inspectionId,
      createdAt:new Date().toISOString(),createdBy:run,resources,fingerprint:hash('final:'+source.fingerprint)});
    return select(dir,id,run);
  }
  // A script rebuild starts with an empty Blender scene, not the selected FBX.
  // Never silently substitute procedural paint for a reviewed atlas.
  if (stage === 'material' && samePart && current) {
    if (cmd === 'build' && ['coloring','material','assembly','final'].includes(current.stage)) {
      const prior = await readReceipt(dir,current.id);
      if (Object.keys(prior.resources || {}).some(name => /^T_Albedo_(projected|patch_.*)\.png$/i.test(name))) {
        throw Error('重建会丢失投影上色，请使用 material / Use material on the selected painted FBX. For intentional repainting start with build coloring.');
      }
    }
    if (partId && (current.stage === 'part_views' || (current.stage === 'clay' && current.viewId))) {
      throw Error('请先完成部件上色 / Use coloring on the approved clay FBX, or build coloring for authored paint, before material.');
    }
  }
  const blender = await findBlender();
  if (!blender) throw Error('Configure Blender in Studio settings first. 请先在设置中配置 Blender。');
  const id = randomUUID(), folder = path.join(dir, id);
  await fs.mkdir(folder);
  const file = name => path.join(folder, name);
  const warnings = [];
  let viewId = samePart && current ? (['part_views','whole_views'].includes(current.stage) ? current.id : current.viewId) : null;
  if (cmd==='assemble' && !viewId) {
    const whole = progress?.lineage.findLast(s=>s.stage==='whole_views');
    viewId = whole?.id || (branch?.assemblyId && (await readReceipt(dir,branch.assemblyId)).viewId);
    if (!viewId && !branch) viewId = (await listReceipts(dir)).findLast(s=>s.stage==='whole_views' && s.createdBy===run)?.id;
  }
  let refs = {};
  try { refs = await references(dir,viewId,partId); } catch (e) { if (viewId) throw e; warnings.push(e.message); }
  // Scope only the paint operation. Diagnostics must still compare every trusted camera.
  const include = cmd === 'coloring' && projectionViews ? projectionViews.split(',').map(v => v.trim()) : null;
  if (include?.some(v => v === 'iso' || !Object.hasOwn(refs,v))) throw Error('Use trusted orthographic camera names from refs.json');
  const projectable = Object.fromEntries(Object.entries(refs).filter(([v]) => v !== 'iso' && (!include || include.includes(v))));
  if (cmd === 'coloring' && !Object.keys(projectable).length) throw Error('No orthographic references; paint in build.py and use build coloring instead.');
  await save(file('refs.json'), refs);
  await save(file('projection.json'), projectable);
  const fbxPath = file('model.fbx');
  let faces, input, components;
  const renderStage = stage === 'assembly' ? 'material' : stage;
  if (cmd === 'assemble') {
    const config = await assemblyConfig({draftDir,branch,current,name:arg,lineage:progress?.lineage,load:key=>checkpoint(dir,key),expected});
    components = config.components;
    if (policy) await checkSource({stage:'assembly',components});
    await save(file('assembly-inputs.json'),{parts:config.parts});
    await execute(blender,['--background','--factory-startup','--disable-autoexec','--python-exit-code','1',
      '--python',path.join(root,'agent_assembly.py'),'--',file('assembly-inputs.json'),folder]);
    const report = await load(file('assembly.json'));
    faces = report.faces;
    warnings.push(...report.warnings);
    await fs.writeFile(file('build.py'),'# Assembly recipe: use the assemble command with these verified component IDs.\nPARTS = '+JSON.stringify(components)+'\n');
    input = fbxPath;
  } else if (cmd === 'build') {
    await fs.copyFile(path.join(draftDir, 'build.py'), file('build.py'));
    const result = await runBmeshInBlender({scriptPath:file('build.py'), blendPath:file('model.blend'),
      outFbxPath:fbxPath, clearExisting:true, preferLive:false});
    faces = result.parts.reduce((n, p) => n + p.faces, 0);
    if (!faces) throw Error('The script produced no mesh faces');
    input = fbxPath;
  } else {
    if (!current) throw Error('Build a mesh first');
    const source = await checkpoint(dir, current.id);
    if (!source.fbxPath) throw Error('Build a component mesh first');
    await fs.copyFile(source.scriptPath, file('build.py'));
    faces = source.faces;
    // Paint/material passes retain the assembly; a fresh build does not.
    components = source.components;
    input = source.fbxPath;
  }
  const mode = {build:'render_stage',assemble:'render_stage',coloring:'apply_coloring',material:'apply_material'}[cmd];
  const targets = cmd === 'coloring' && arg ? arg.split(',').map(s => s.trim()).filter(Boolean) : null;
  if (targets && !targets.length) throw Error('Specify exact target names');
  const views = [...new Set(['front','iso',...Object.keys(refs)])];
  let renders = {}, score = null, missing = null, projection, review;
  const reviewHashes = {};
  try {
    await execute(blender, ['--background','--factory-startup','--disable-autoexec','--python-exit-code','1',
      '--python',path.join(root,'lookdev_pipeline.py'),'--','--mode',mode,'--fbx',input,'--stage',renderStage,
      '--ref_views_json',file('projection.json'),'--views',views.join(','),'--out_dir',folder,
      '--out_fbx',fbxPath,'--resolution','512','--samples','12','--agent_snapshot',
      '--tex_size',!targets && faces > 8000 ? '4096' : '2048',
      ...(targets ? ['--agent_parts',JSON.stringify(targets)] : [])]);
    ({rendered_views:renders,projection} = await load(file('blender_render_manifest.json')));
  } catch (e) {
    if (cmd !== 'build') throw e;
    warnings.push(`Render: ${e.message}`);
  }
  if (Object.keys(refs).length && Object.keys(renders).length) {
    try {
      await save(file('renders.json'), Object.fromEntries(Object.entries(renders).filter(([v]) => refs[v])));
      await execute(await findVisionPython(), [path.join(root,'agent_diagnostics.py'),'--refs',file('refs.json'),
        '--renders',file('renders.json'),'--stage',renderStage,'--out-dir',folder,...(refs.iso ? ['--held-out','iso'] : [])]);
      const report = await load(file('diagnostics.json'));
      score = report.score;
      if (report.local_board_path) reviewHashes['local_comparison.png'] = hash(await fs.readFile(file('local_comparison.png')));
      const errors = report.details.map(x => x.missing_edge_pct).filter(Number.isFinite);
      if (errors.length) missing = Math.max(...errors);
      warnings.push(...report.warnings);
    } catch (e) { warnings.push(`Diagnostics: ${e.message}`); }
  } else warnings.push('No matching references: inspect renders manually. No numeric score.');
  try {
    review = await inspectParts({folder,fbxPath,stage:renderStage,refs,blender});
    for (const name of review.boards) reviewHashes[name] = hash(await fs.readFile(file(name)));
  } catch (e) { warnings.push(`Part inspection unavailable: ${e.message}`); }
  const bytes = await fs.readFile(fbxPath);
  checkFBX(bytes);
  const content = renders.iso ? await Promise.all(Object.values(renders).map(pixels)) : [await fs.readFile(file('build.py'))];
  const fingerprint = hash(Buffer.concat([Buffer.from(stage), ...content]));
  const {hashes:resources} = await snapshotResources(folder, Boolean(renders.iso));
  const parent = retryJob ? progress.asset.parent : cmd === 'assemble' ? (branch ? current.id : components[0].id) : (samePart || !current?.partId ? current?.id || null : null);
  if (quality) {
    quality.passed = Number.isFinite(score) && score >= quality.target && score <= 100;
    if (Number.isFinite(score) && score > (quality.bestScore ?? -Infinity)) Object.assign(quality,{bestId:id,bestScore:score});
    if (!quality.passed) warnings.push(qualityMessage({stage,partId,score},quality));
  }
  const parents = [...new Set([parent,...(components || []).map(c=>c.id)].filter(Boolean))];
  await save(file('receipt.json'), {id,parent,parents,partId,partName:partId ? partName : '',components,viewId,
    stage,faces,score,quality,missing,warnings,resources,review,reviewHashes,projection,createdBy:run,
    preview:Boolean(renders.iso), sha256:hash(bytes), fingerprint, createdAt:new Date().toISOString()});
  return select(dir, id, run);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  agentCommand(process.env.MORPHOGEM_AGENT_DIR, process.env.MORPHOGEM_AGENT_RUN, ...process.argv.slice(2))
    .then(data => console.log(JSON.stringify(data))).catch(e => { console.error(e.message); process.exitCode = 1; });
}
