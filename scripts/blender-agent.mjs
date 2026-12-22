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
const stages = ['clay', 'coloring', 'material'];
const angles = ['front', 'back', 'left', 'right', 'top', 'bottom', 'side', 'iso'];
const execute = async (bin, args) => {
  try {
    await promisify(execFile)(bin, args, {windowsHide: true, timeout: 360000, maxBuffer: 8 * 1024 * 1024});
  } catch (e) {
    throw Error((e.stderr || e.stdout || e.message).slice(-1800));
  }
};

export async function readSelection(dir) {
  try { return await load(path.join(dir, 'selected.json')); }
  catch (e) { if (e.code !== 'ENOENT') throw e; return null; }
}

export async function checkpoint(dir, id) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw Error('Invalid checkpoint id');
  const folder = path.join(dir, id);
  const record = await load(path.join(folder, 'receipt.json'));
  const fbxPath = path.join(folder, 'model.fbx');
  const bytes = await fs.readFile(fbxPath);
  checkFBX(bytes);
  if (record.id !== id || !stages.includes(record.stage) || !record.faces || record.sha256 !== hash(bytes)) {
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
  const folder = await branchFolder(dir,run);
  if (folder !== dir) {
    const spec = await load(path.join(folder,'branch.json'));
    await refinementProgress(spec,run,{id},key => checkpoint(dir,key));
  }
  await save(path.join(folder, 'selected.json'), {id, run, stage:asset.stage, fingerprint:asset.fingerprint});
  return asset;
}

async function references(dir) {
  const refs = {};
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
  const current = await readSelection(draftDir);
  const branch = draftDir !== dir ? await load(path.join(draftDir,'branch.json')) : null;
  if (cmd === 'status') {
    const versions = [];
    for (const id of await fs.readdir(dir)) {
      if (!/^[a-f0-9-]{36}$/.test(id)) continue;
      try {
        const {stage, score, missing, createdAt} = await load(path.join(dir,id,'receipt.json'));
        versions.push({id,stage,score,missing,createdAt});
      } catch { /* ignore incomplete builds */ }
    }
    return {current, ...(branch ? {branch,draftDir} : {}), versions:versions.sort((a,b)=>b.createdAt.localeCompare(a.createdAt))};
  }
  if (cmd === 'select') return select(dir, arg, run);
  if (cmd === 'inspect') {
    if (!current) throw Error('Select a checkpoint before inspection');
    const asset = await checkpoint(dir,current.id);
    const blender = await findBlender();
    if (!blender) throw Error('Configure Blender first');
    // Existing immutable checkpoints can be inspected without re-running their Python.
    const folder = await fs.mkdtemp(path.join(dir,'inspection-'));
    const refs = await references(dir);
    await save(path.join(folder,'refs.json'),refs);
    for (const key of angles) {
      const name = `render_${key}.png`;
      try { await fs.copyFile(path.join(dir,current.id,name),path.join(folder,name)); }
      catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
    const review = await inspectParts({folder,refs,blender,stage:asset.stage,fbxPath:asset.fbxPath});
    await save(path.join(folder,'inspection.json'),{checkpointId:current.id,stage:asset.stage,run});
    return {folder,id:current.id,...review};
  }
  if (!['build','coloring','material'].includes(cmd)) throw Error('Expected build [stage], coloring, material, inspect, select <id> or status');
  const stage = cmd === 'build' ? (arg || 'clay') : cmd;
  if (!stages.includes(stage)) throw Error('Invalid stage');
  if (branch) {
    const progress = await refinementProgress(branch,run,current,key => checkpoint(dir,key));
    const allowed = branch.sequence.slice(0,branch.sequence.length-progress.remaining.length+1);
    if (!allowed.includes(stage)) throw Error(`先完成当前版本的前置阶段 / Next required stage: ${progress.remaining[0] || branch.sequence.at(-1)}`);
  }
  const blender = await findBlender();
  if (!blender) throw Error('Configure Blender in Studio settings first. 请先在设置中配置 Blender。');
  const id = randomUUID(), folder = path.join(dir, id);
  await fs.mkdir(folder);
  const file = name => path.join(folder, name);
  const warnings = [];
  let refs = {};
  try { refs = await references(dir); } catch (e) { warnings.push(e.message); }
  // Scope only the paint operation. Diagnostics must still compare every trusted camera.
  const include = cmd === 'coloring' && projectionViews ? projectionViews.split(',').map(v => v.trim()) : null;
  if (include?.some(v => v === 'iso' || !Object.hasOwn(refs,v))) throw Error('Use trusted orthographic camera names from refs.json');
  const projectable = Object.fromEntries(Object.entries(refs).filter(([v]) => v !== 'iso' && (!include || include.includes(v))));
  if (cmd === 'coloring' && !Object.keys(projectable).length) throw Error('No orthographic references; paint in build.py and use build coloring instead.');
  await save(file('refs.json'), refs);
  await save(file('projection.json'), projectable);
  const fbxPath = file('model.fbx');
  let faces, input;
  if (cmd === 'build') {
    await fs.copyFile(path.join(draftDir, 'build.py'), file('build.py'));
    const result = await runBmeshInBlender({scriptPath:file('build.py'), blendPath:file('model.blend'),
      outFbxPath:fbxPath, clearExisting:true, preferLive:false});
    faces = result.parts.reduce((n, p) => n + p.faces, 0);
    if (!faces) throw Error('The script produced no mesh faces');
    input = fbxPath;
  } else {
    if (!current) throw Error('Build a mesh first');
    const source = await checkpoint(dir, current.id);
    await fs.copyFile(source.scriptPath, file('build.py'));
    faces = source.faces;
    input = source.fbxPath;
  }
  const mode = {build:'render_stage', coloring:'apply_coloring', material:'apply_material'}[cmd];
  const targets = cmd === 'coloring' && arg ? arg.split(',').map(s => s.trim()).filter(Boolean) : null;
  if (targets && !targets.length) throw Error('Specify exact target names');
  const views = [...new Set(['front','iso',...Object.keys(refs)])];
  let renders = {}, score = null, missing = null, projection, review;
  const reviewHashes = {};
  try {
    await execute(blender, ['--background','--factory-startup','--disable-autoexec','--python-exit-code','1',
      '--python',path.join(root,'lookdev_pipeline.py'),'--','--mode',mode,'--fbx',input,'--stage',stage,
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
        '--renders',file('renders.json'),'--stage',stage,'--out-dir',folder,...(refs.iso ? ['--held-out','iso'] : [])]);
      const report = await load(file('diagnostics.json'));
      score = report.score;
      if (report.local_board_path) reviewHashes['local_comparison.png'] = hash(await fs.readFile(file('local_comparison.png')));
      const errors = report.details.map(x => x.missing_edge_pct).filter(Number.isFinite);
      if (errors.length) missing = Math.max(...errors);
      warnings.push(...report.warnings);
    } catch (e) { warnings.push(`Diagnostics: ${e.message}`); }
  } else warnings.push('No matching references: inspect renders manually. No numeric score.');
  try {
    review = await inspectParts({folder,fbxPath,stage,refs,blender});
    for (const name of review.boards) reviewHashes[name] = hash(await fs.readFile(file(name)));
  } catch (e) { warnings.push(`Part inspection unavailable: ${e.message}`); }
  const bytes = await fs.readFile(fbxPath);
  checkFBX(bytes);
  const content = renders.iso ? await Promise.all(Object.values(renders).map(pixels)) : [await fs.readFile(file('build.py'))];
  const fingerprint = hash(Buffer.concat([Buffer.from(stage), ...content]));
  const {hashes:resources} = await snapshotResources(folder, Boolean(renders.iso));
  await save(file('receipt.json'), {id, parent:current?.id || null, stage, faces, score, missing, warnings, resources,
    review,reviewHashes,projection,createdBy:run,
    preview:Boolean(renders.iso), sha256:hash(bytes), fingerprint, createdAt:new Date().toISOString()});
  return select(dir, id, run);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  agentCommand(process.env.MORPHOGEM_AGENT_DIR, process.env.MORPHOGEM_AGENT_RUN, ...process.argv.slice(2))
    .then(data => console.log(JSON.stringify(data))).catch(e => { console.error(e.message); process.exitCode = 1; });
}
