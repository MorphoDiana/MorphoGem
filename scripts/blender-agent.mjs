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
  return {...record, fbxPath, texturePaths:resources.texturePaths, scriptPath:path.join(folder, 'build.py'),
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
  await save(path.join(dir, 'selected.json'), {id, run, stage:asset.stage, fingerprint:asset.fingerprint});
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

export async function agentCommand(dir, run, cmd, arg) {
  if (!dir || !run) throw Error('Blender Agent workspace and run are required');
  const current = await readSelection(dir);
  if (cmd === 'status') {
    const versions = [];
    for (const id of await fs.readdir(dir)) {
      if (!/^[a-f0-9-]{36}$/.test(id)) continue;
      try {
        const {stage, score, missing, createdAt} = await load(path.join(dir,id,'receipt.json'));
        versions.push({id,stage,score,missing,createdAt});
      } catch { /* ignore incomplete builds */ }
    }
    return {current, versions:versions.sort((a,b)=>b.createdAt.localeCompare(a.createdAt))};
  }
  if (cmd === 'select') return select(dir, arg, run);
  if (!['build','coloring','material'].includes(cmd)) throw Error('Expected build [stage], coloring, material, select <id> or status');
  const stage = cmd === 'build' ? (arg || 'clay') : cmd;
  if (!stages.includes(stage)) throw Error('Invalid stage');
  const blender = await findBlender();
  if (!blender) throw Error('Configure Blender in Studio settings first. 请先在设置中配置 Blender。');
  const id = randomUUID(), folder = path.join(dir, id);
  await fs.mkdir(folder);
  const file = name => path.join(folder, name);
  const warnings = [];
  let refs = {};
  try { refs = await references(dir); } catch (e) { warnings.push(e.message); }
  const projectable = Object.fromEntries(Object.entries(refs).filter(([v]) => v !== 'iso'));
  if (cmd === 'coloring' && !Object.keys(projectable).length) throw Error('No orthographic references; paint in build.py and use build coloring instead.');
  await save(file('refs.json'), refs);
  await save(file('projection.json'), projectable);
  const fbxPath = file('model.fbx');
  let faces, input;
  if (cmd === 'build') {
    await fs.copyFile(path.join(dir, 'build.py'), file('build.py'));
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
  const views = [...new Set(['front','iso',...Object.keys(refs)])];
  let renders = {}, score = null, missing = null;
  try {
    await execute(blender, ['--background','--factory-startup','--disable-autoexec','--python-exit-code','1',
      '--python',path.join(root,'lookdev_pipeline.py'),'--','--mode',mode,'--fbx',input,'--stage',stage,
      '--ref_views_json',file('projection.json'),'--views',views.join(','),'--out_dir',folder,
      '--out_fbx',fbxPath,'--resolution','512','--samples','12','--agent_snapshot']);
    renders = (await load(file('blender_render_manifest.json'))).rendered_views;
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
      const errors = report.details.map(x => x.missing_edge_pct).filter(Number.isFinite);
      if (errors.length) missing = Math.max(...errors);
      warnings.push(...report.warnings);
    } catch (e) { warnings.push(`Diagnostics: ${e.message}`); }
  } else warnings.push('No matching references: inspect renders manually. No numeric score.');
  const bytes = await fs.readFile(fbxPath);
  checkFBX(bytes);
  const content = renders.iso ? await Promise.all(Object.values(renders).map(pixels)) : [await fs.readFile(file('build.py'))];
  const fingerprint = hash(Buffer.concat([Buffer.from(stage), ...content]));
  const {hashes:resources} = await snapshotResources(folder, Boolean(renders.iso));
  await save(file('receipt.json'), {id, parent:current?.id || null, stage, faces, score, missing, warnings, resources,
    preview:Boolean(renders.iso), sha256:hash(bytes), fingerprint, createdAt:new Date().toISOString()});
  return select(dir, id, run);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  agentCommand(process.env.MORPHOGEM_AGENT_DIR, process.env.MORPHOGEM_AGENT_RUN, ...process.argv.slice(2))
    .then(data => console.log(JSON.stringify(data))).catch(e => { console.error(e.message); process.exitCode = 1; });
}
