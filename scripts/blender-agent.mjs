// Standalone Blender workspace. Only the master publishes a selected checkpoint to the canvas.
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {
  atomicWrite,
  atomicWriteUnlocked,
  findBlender,
  findVisionLauncher as findVisionPython,
  getActiveFileWriteCount,
  getFileCommitToken,
  getFileWriteCommitSeq,
  readVerifiedCommitStamp,
  withFileWriteLock,
} from '../server/server-blender.mjs';
import {checkFBX} from '../public/mgem-project.mjs';
import {digest,sha256Hex} from './master-schema.mjs';
import {fileState,withCheckpointTransaction,workspaceProject} from '../server/server-project-tx.mjs';
import {runTrustedPipeline,buildGeneratedMesh,coordinatedWorker} from '../server/server-sandbox.mjs';
import {branchFolder, refinementProgress} from './agent-refinement.mjs';
import {artifactCheckpoint,isRolledBackCheckpoint,recordArtifact,ROLLED_BACK_DIR} from './agent-artifacts.mjs';
import {isQuadTopology,modelSettings,normalizeTopologyStats,QUAD_MIN_PCT,topologies,validTopologyCounts} from '../public/agent-model-settings.mjs';
import {
  beforeBuild,
  checkpointEvidenceNames,
  hasInvalidQualityProtocol,
  computeGateTrustedHashAndDigestsFromDisk,
  computeViewGateKey,
  createQualityCache,
  effectiveAsset,
  findSingleLineageBom,
  isValidViewGateKey,
  qualityIssue,
  qualityMessage,
  readPolicy,
  resolveQuality,
  stageBudget,
  validateCommittedGateSchema,
  verifyStagePrerequisites,
} from './agent-quality.mjs';
import {resolveEffectiveViews,resolveEffectiveBom,artifactStages,modelStages as stages,allMeshStages,tripoStages,MAX_LINEAGE_NODES,MAX_TOTAL_LINEAGE_NODES,partKey,assemblyConfig,readReceipt,readManifest,listReceipts,verifyAssemblyMirrorConsistency,verifyJoin,uuid} from './agent-route.mjs';
import {runTripoSoftPart,runTripoHardRetexture,TripoPausedError} from './agent-tripo.mjs';

const root = fileURLToPath(new URL('../atomic_blender_mcp/', import.meta.url));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const load = async p => JSON.parse((await fs.readFile(p, 'utf8')).replace(/^\uFEFF/, ''));

const TRANSIENT_FS_CODES = new Set(['EBUSY', 'EPERM', 'ENOTEMPTY', 'EACCES']);

export async function removeDirSafe(targetPath, {retries = 3, baseDelayMs = 40} = {}) {
  let lastErr = null;
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      await fs.rm(targetPath, {recursive: true});
      return null;
    } catch (e) {
      if (e?.code === 'ENOENT') return null;
      lastErr = e;
      if (attempt + 1 >= retries || !TRANSIENT_FS_CODES.has(e?.code)) break;
      await new Promise(resolve => setTimeout(resolve, baseDelayMs * (attempt + 1)));
    }
  }
  return lastErr;
}

export async function removeFileSafe(filePath, {retries = 3, baseDelayMs = 40, verifyBeforeAttempt = null} = {}) {
  const isPlainVerdictObj = obj => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
    const proto = Object.getPrototypeOf(obj);
    return proto === Object.prototype || proto === null;
  };
  let lastErr = null;
  for (let attempt = 0; attempt < retries; attempt++) {
    if (verifyBeforeAttempt !== null && verifyBeforeAttempt !== undefined) {
      if (typeof verifyBeforeAttempt !== 'function') {
        return new TypeError('verifyBeforeAttempt must be a function when provided');
      }
      const rawVerdict = verifyBeforeAttempt(attempt);
      const verdict = (rawVerdict && typeof rawVerdict.then === 'function') ? await rawVerdict : rawVerdict;
      if (typeof verdict === 'boolean') {
        if (verdict !== true) return null;
      } else {
        if (!isPlainVerdictObj(verdict) || !Object.hasOwn(verdict, 'abort') || typeof verdict.abort !== 'boolean') {
          return (isPlainVerdictObj(verdict) && Object.hasOwn(verdict, 'error') ? verdict.error : null) || null;
        }
        const ownError = Object.hasOwn(verdict, 'error') ? verdict.error : null;
        if (verdict.abort === true) return ownError || null;
        if ('finalSyncCheck' in verdict) {
          if (!Object.hasOwn(verdict, 'finalSyncCheck')) return ownError || null;
          if (verdict.finalSyncCheck !== undefined) {
            if (typeof verdict.finalSyncCheck !== 'function' || verdict.finalSyncCheck() !== true) {
              return ownError || null;
            }
          }
        }
      }
    }
    try {
      await fs.unlink(filePath);
      return null;
    } catch (e) {
      if (e?.code === 'ENOENT') return null;
      lastErr = e;
      if (attempt + 1 >= retries || !TRANSIENT_FS_CODES.has(e?.code)) break;
      await new Promise(resolve => setTimeout(resolve, baseDelayMs * (attempt + 1)));
    }
  }
  return lastErr;
}

export async function readOptionalFileSnapshot(filePath) {
  const readResidualDiskStamp = () => readVerifiedCommitStamp(filePath).catch(() => '');
  let st;
  try {
    st = await fs.lstat(filePath);
  } catch (e) {
    if (e?.code === 'ENOENT') {
      return {
        exists: false,
        bytes: null,
        stat: null,
        commitToken: getFileCommitToken(filePath),
        diskCommitToken: await readResidualDiskStamp(),
      };
    }
    throw e;
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    const err = new Error(`Expected regular file at ${path.basename(filePath)}`);
    err.code = 'EISDIR';
    throw err;
  }
  try {
    const bytes = await fs.readFile(filePath);
    let diskCommitToken = '';
    if (!(Number.isFinite(st.ino) && st.ino > 0)) {
      diskCommitToken = await readVerifiedCommitStamp(filePath);
    }
    return {
      exists: true,
      bytes,
      stat: {
        dev: st.dev, ino: st.ino, nlink: st.nlink, size: st.size,
        mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, birthtimeMs: st.birthtimeMs,
      },
      commitToken: getFileCommitToken(filePath),
      diskCommitToken,
    };
  } catch (e) {
    if (e?.code === 'ENOENT') {
      return {
        exists: false,
        bytes: null,
        stat: null,
        commitToken: getFileCommitToken(filePath),
        diskCommitToken: await readResidualDiskStamp(),
      };
    }
    throw e;
  }
}

export function attachCleanupErrors(err, cleanupErrors) {
  if (Array.isArray(cleanupErrors) && cleanupErrors.length && err && typeof err === 'object') {
    const prev = Array.isArray(err.cleanupErrors) ? err.cleanupErrors : [];
    err.cleanupErrors = [...prev, ...cleanupErrors];
  }
  return err;
}

export async function rollbackCheckpointDir(dir, id, opts) {
  const targetPath = path.join(dir, id);
  const rmErr = await removeDirSafe(targetPath, opts);
  if (!rmErr) return null;
  // Directory could not be deleted (persistent EBUSY/EPERM/EACCES):
  // 1) Best-effort single-file unlink of its manifest;
  // 2) Record workspace tombstone `.rolled-back/<id>` so status, stageBudget, Trace, and checkpoint()
  //    exclude this rolled-back version even when receipt.json itself remains locked on disk.
  const manifestName = id.startsWith('inspection-') ? 'part_review.json' : 'receipt.json';
  await removeFileSafe(path.join(targetPath, manifestName), {retries: 1}).catch(() => {});
  try {
    const tombDir = path.join(dir, ROLLED_BACK_DIR);
    await fs.mkdir(tombDir, {recursive: true});
    await fs.mkdir(path.join(tombDir, id)).catch(e => {
      if (e?.code !== 'EEXIST') throw e;
    });
  } catch (tombErr) {
    rmErr.tombstoneError = tombErr;
  }
  return rmErr;
}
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
const obliqueAngles = ['iso_back', 'underside'];
const allRenderAngles = [...angles, ...obliqueAngles];
const auditResolution = () => process.env.MORPHOGEM_AUDIT_RESOLUTION || '1024';
const execute = async (bin,args)=>{
  const blender=args.includes('--python');
  const script=blender?args.indexOf('--python')+1:Number(args[0]==='-B');
  const vision=blender?await findVisionPython():bin;
  return runTrustedPipeline({blender:blender?bin:null,python:vision.python,
    scriptPath:args[script],args:args.slice(script+(blender?2:1)),vision});
};

export function quadIssue(stats, expectedFaces) {
  if (!validTopologyCounts(stats) || (expectedFaces !== undefined && stats.faces !== expectedFaces)) {
    return '缺少有效拓扑统计 / Missing or invalid topologyStats. Rebuild and check the exported FBX.';
  }
  const {faces,quadFaces,ngonFaces} = stats;
  if (ngonFaces > 0) return `存在 ${ngonFaces} 个 N-gon / Remove all ${ngonFaces} N-gons.`;
  if (quadFaces < faces * (QUAD_MIN_PCT / 100)) {
    const pct = Math.floor(10000 * quadFaces / faces) / 100;
    return `四边面占比 ${pct}% (${quadFaces}/${faces}) / Expected ≥${QUAD_MIN_PCT}% quads.`;
  }
  return '';
}

async function meshTopology(folder, fallback, policy, warnings) {
  // The FBX round trip can change face counts when Blender applies modifiers.
  let raw;
  try { raw = await load(path.join(folder,'geometry','scene_bounds.json')); }
  catch (e) {
    if (e.code === 'ENOENT') raw = fallback;
    else warnings.push(`Topology inspection unavailable: ${e.message}`);
  }
  const stats = normalizeTopologyStats(raw);
  const issue = isQuadTopology(policy) && quadIssue(stats);
  if (issue && !warnings.includes(issue)) warnings.push(issue);
  return stats;
}

function checkLowTopology(stats,faces,topology) {
  if (!validTopologyCounts(stats) || stats.faces !== faces) throw Error('Invalid low-poly topology');
  const issue = topology === 'quad' && quadIssue(stats,faces);
  if (issue) throw Error(issue);
}

// Derived output: never change selected.json or execute the high model's build script.
export async function buildLowPoly(dir,source,target,run,topology = 'auto') {
  if (!topologies.includes(topology)) throw Error('topology: 仅支持 auto 或 quad / Expected auto or quad');
  const stepStartedAt = Date.now();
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
    await execute(blender,[...args,path.join(root,'agent_lowpoly.py'),'--',copy,folder,String(target ?? 'auto'),topology]);
    const report = await load(file('lowpoly.json'));
    const {faces,sourceFaces} = report;
    if (!Number.isInteger(faces) || !Number.isInteger(sourceFaces) || faces < 1 || faces >= sourceFaces ||
        (target && Math.abs(faces-target) > target*.05)) throw Error('低模面数校验失败 / Invalid low-poly result');
    checkLowTopology(report,faces,topology);
    const reportStats = normalizeTopologyStats(report);
    if (report.topology !== topology || !reportStats || reportStats.quadPct !== report.quadPct) {
      throw Error('低模拓扑校验失败 / Invalid low-poly topology');
    }
    const fbxPath = file('model.fbx'), bytes = await fs.readFile(fbxPath);
    checkFBX(bytes);
    await execute(blender,[...args,path.join(root,'lookdev_pipeline.py'),'--','--mode','render_stage','--agent_snapshot',
      '--stage','material','--fbx',fbxPath,'--views','front,iso','--out_dir',folder,'--resolution',auditResolution(),'--samples','12']);
    const scriptPath = file('build.py');
    await fs.writeFile(scriptPath,`# Derived using agent_lowpoly.py from ${source.id} (${source.sha256})\n# Target: ${target ?? 'auto'}; polygons: ${sourceFaces} -> ${faces}\n`);
    const {hashes:resources,texturePaths} = await snapshotResources(folder,true);
    const warnings = report.targetMet ? [] : [`保形优先 / Protected detail: ${sourceFaces} → ${faces} polygons`];
    const topologyStats = await meshTopology(folder,reportStats,null,warnings);
    checkLowTopology(topologyStats,faces,topology);
    const receipt = {id,stage:'lowpoly',parent:source.id,parents:[source.id],sourceHash:source.sha256,faces,sourceFaces,
      targetFaces:report.targetFaces,automaticBudget:report.auto,createdBy:run,createdAt:new Date().toISOString(),preview:true,resources,sha256:hash(bytes),
      fingerprint:hash(Buffer.concat([Buffer.from('lowpoly'),bytes])),score:null,
      topology,topologyStats,warnings};
    await save(file('receipt.json'),{...receipt, durationMs: Math.max(0, Date.now() - stepStartedAt)});
    return {...receipt,fbxPath,texturePaths,scriptPath,previewPath:file('render_front.png')};
  } catch (err) {
    const rmErr = await rollbackCheckpointDir(dir, id);
    attachCleanupErrors(err, rmErr ? [rmErr] : []);
    throw err;
  } finally {
    await removeDirSafe(input);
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
  const tripo = tripoStages.includes(record.stage);
  const tripoFinal = record.stage === 'final' && record.tripoModelId && uuid.test(record.parent);
  if (tripoFinal) {
    const parent = await readReceipt(dir,record.parent);
    if (!tripoStages.includes(parent.stage) || parent.sha256 !== record.sha256 ||
        parent.tripoModelId !== record.tripoModelId || parent.faces !== record.faces) throw Error('Invalid final Tripo source');
  }
  if (tripo) {
    const dependency = record.mirroredFrom || record.viewId;
    const expected = [...new Set([record.parent,dependency].filter(Boolean))];
    if (!record.tripoModelId || typeof record.partId !== 'string' || !partKey.test(record.partId) ||
        !uuid.test(dependency) || (!record.mirroredFrom && !uuid.test(record.parent)) ||
        expected.some(key => !uuid.test(key) || key === id) || JSON.stringify(record.parents) !== JSON.stringify(expected) ||
        !(record.faces === null || (Number.isSafeInteger(record.faces) && record.faces > 0))) throw Error('Invalid Tripo checkpoint');
  }
  if (record.id !== id || (!record.faces && !((tripo || tripoFinal) && record.faces === null)) || record.sha256 !== hash(bytes)) {
    throw Error('Checkpoint does not match the exported mesh');
  }
  if (Object.hasOwn(record,'topologyStats') &&
      (!validTopologyCounts(record.topologyStats) || record.topologyStats.faces !== record.faces)) {
    throw Error('Invalid checkpoint topologyStats');
  }
  const resources = await snapshotResources(folder, record.preview);
  if (JSON.stringify(record.resources) !== JSON.stringify(resources.hashes)) throw Error('Checkpoint script, texture or preview changed');
  if (tripo && !record.mirroredFrom) {
    const textureHashes = Object.fromEntries(resources.texturePaths.map(file => {
      const name = path.basename(file);
      return [name, resources.hashes[name]];
    }));
    if (record.fingerprint !== hash(JSON.stringify({stage:record.stage,sha256:record.sha256,textureHashes})) ||
        (record.stage === 'tripo_retexture' && !resources.texturePaths.length)) throw Error('Invalid Tripo mesh fingerprint');
  }
  const reviewPaths = Object.keys(record.reviewHashes || {}).map(name => {
    if (!/^(?:part_review_[1-6]|local_comparison)\.png$/.test(name)) throw Error('Invalid review image name');
    return path.join(folder,name);
  });
  for (const file of reviewPaths) {
    if (hash(await fs.readFile(file)) !== record.reviewHashes[path.basename(file)]) throw Error('Review image changed');
  }
  if (hasInvalidQualityProtocol(record)) {
    throw Error('Invalid checkpoint qualityProtocol');
  }
  if (record.gateKey !== undefined && record.gateKey !== null && record.gateKey !== '') {
    if (!isValidViewGateKey(record.gateKey)) throw Error('Invalid checkpoint gateKey');
    if (record.viewId && uuid.test(record.viewId) && record.gateKey !== record.viewId) {
      throw Error('Checkpoint gateKey does not match viewId');
    }
  }
  if (Object.hasOwn(record, 'evidenceHashes') || (typeof record.qualityProtocol === 'number' && record.qualityProtocol >= 2)) {
    const actualEvidence = (await snapshotEvidenceHashes(folder, record.qualityProtocol)) || {};
    const recordedEvidence = record.evidenceHashes || {};
    const allowedEvidence = new Set(checkpointEvidenceNames(record.qualityProtocol));
    for (const rel of Object.keys(recordedEvidence)) {
      if (!allowedEvidence.has(rel)) throw Error('Invalid evidence path in checkpoint');
    }
    if (JSON.stringify(recordedEvidence) !== JSON.stringify(actualEvidence)) {
      throw Error('Checkpoint 3D audit evidence changed');
    }
  }
  return {...record, fbxPath, reviewPaths, texturePaths:resources.texturePaths, scriptPath:path.join(folder, 'build.py'),
    previewPath:record.preview ? path.join(folder, 'render_front.png') : ''};
}

async function snapshotEvidenceHashes(folder, protocol) {
  const out = {};
  for (const rel of checkpointEvidenceNames(protocol)) {
    try {
      out[rel] = hash(await fs.readFile(path.join(folder, rel)));
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
  }
  return Object.keys(out).length ? out : undefined;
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

async function select(dir, id, run, {returnCommitMeta = false} = {}) {
  const asset = await checkpoint(dir, id);
  if (asset.stage === 'lowpoly') throw Error('Low-poly outputs are read-only. Select the source high model.');
  const folder = await branchFolder(dir,run);
  const selectedFile = path.join(folder, 'selected.json');
  const out = await withFileWriteLock(selectedFile, async () => {
    const preSnap = await readOptionalFileSnapshot(selectedFile);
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
    const payloadBytes = Buffer.from(JSON.stringify({
      id, run, pathIds, stage: asset.stage, fingerprint: asset.fingerprint,
      partId: asset.partId || '', partName: asset.partName || '', viewId: asset.viewId || null,
    }, null, 2));
    let writeMeta;
    try {
      writeMeta = await atomicWriteUnlocked(selectedFile, payloadBytes);
    } catch (writeErr) {
      if (writeErr?.committed === true && writeErr?.committedResult &&
          writeErr.committedResult.ownershipLostAfterRename !== true) {
        writeErr.selectCommittedMeta = {
          asset,
          selectedFile,
          preSnap,
          writeMeta: writeErr.committedResult,
          writtenBytes: payloadBytes,
        };
      }
      throw writeErr;
    }
    if (writeMeta?.ownershipLostAfterRename === true) {
      throw writeMeta.statError || new Error('Selection changed concurrently during commit');
    }
    return {asset, selectedFile, preSnap, writeMeta, writtenBytes: payloadBytes};
  });
  return returnCommitMeta ? out : out.asset;
}

function sameSelectionStatIdentity(a, b) {
  if (!a || !b) return false;
  if (!(Number.isFinite(a.ino) && a.ino > 0 && Number.isFinite(b.ino) && b.ino > 0)) return false;
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs &&
    a.birthtimeMs === b.birthtimeMs
  );
}

function sameSelectionWeakStatIdentity(a, b) {
  if (!a || !b || a.size !== b.size) return false;
  if (Number.isFinite(a.mtimeMs) && Number.isFinite(b.mtimeMs) &&
      (a.mtimeMs > 0 || b.mtimeMs > 0) && Math.abs(a.mtimeMs - b.mtimeMs) > 0.001) {
    return false;
  }
  if (Number.isFinite(a.ctimeMs) && Number.isFinite(b.ctimeMs) &&
      (a.ctimeMs > 0 || b.ctimeMs > 0) && Math.abs(a.ctimeMs - b.ctimeMs) > 0.001) {
    return false;
  }
  if (Number.isFinite(a.birthtimeMs) && Number.isFinite(b.birthtimeMs) &&
      (a.birthtimeMs > 0 || b.birthtimeMs > 0) && Math.abs(a.birthtimeMs - b.birthtimeMs) > 0.001) {
    return false;
  }
  return true;
}

export function workspaceGraphLockPath(dir) {
  return path.join(dir, '.workspace-checkpoints.json');
}

export function withWorkspaceCheckpointLock(dir, fn, opts = {}) {
  return withCheckpointTransaction(dir,fn,opts);
}

function collectUuidsFromJson(val, outSet) {
  if (!val) return;
  if (typeof val === 'string') {
    if (uuid.test(val)) outSet.add(val);
    return;
  }
  if (Array.isArray(val)) {
    for (const item of val) collectUuidsFromJson(item, outSet);
    return;
  }
  if (typeof val === 'object') {
    for (const [k, v] of Object.entries(val)) {
      if (k === 'run' || k === 'runId' || k === 'createdBy') continue;
      collectUuidsFromJson(v, outSet);
    }
  }
}

export async function collectProtectedCheckpoints({dir,candidateIds=[],tasks=[]}) {
  return collectWorkspaceReferencedCheckpoints(dir,candidateIds,tasks);
}
export async function collectWorkspaceReferencedCheckpoints(dir, candidateIds = [],tasks=[]) {
  const candidateSet = new Set(candidateIds.filter(Boolean));
  const seedIds = new Set();

  // References from other tasks survive snapshot deletion and input changes.
  // Read all revisions conservatively, including superseded history and forks.
  collectUuidsFromJson(tasks,seedIds);
  const project=workspaceProject(dir);
  const pending=path.join(project,'.publish-pending.json');
  try {
    if (fsSync.existsSync(pending)) collectUuidsFromJson(await load(pending),seedIds);
    const exportsRoot=path.join(project,'exports');
    const exports=await fs.readdir(exportsRoot,{withFileTypes:true}).catch(e=>{if(e.code==='ENOENT')return [];throw e;});
    for (const d of exports) if (d.isDirectory() && uuid.test(d.name)) {
      const manifest=path.join(exportsRoot,d.name,'manifest.json');
      if (fsSync.existsSync(manifest)) collectUuidsFromJson(await load(manifest),seedIds);
    }
  } catch { return {unverifiable:true,reachable:candidateSet}; }
  const master=path.join(workspaceProject(dir),'work','master');
  try {
    const dirs=await fs.readdir(master,{withFileTypes:true}).catch(e=>{if(e.code==='ENOENT')return [];throw e;});
    for (const d of dirs) {
      if (!uuid.test(d.name)) continue;
      if (!d.isDirectory()) throw Error('Invalid master directory');
      const base=path.join(master,d.name);
      const log=await fs.readFile(path.join(base,'master-ledger.jsonl'),'utf8').catch(e=>{
        if(e.code==='ENOENT' && !fsSync.existsSync(path.join(base,'master-state.json')))return '';
        throw e;
      });
      let prev='0'.repeat(64),seq=0;
      for (const line of log.split('\n').filter(Boolean)) {
        const {hash,...event}=JSON.parse(line);
        if (event.taskId!==d.name || event.seq!==++seq || event.prevHash!==prev || digest(event)!==hash) throw Error('Invalid ledger');
        prev=hash;
        collectUuidsFromJson(event.payload.patch,seedIds);
        for (const ref of Object.values(event.payload.refs)) {
          if (!/^[a-f0-9]{64}$/.test(ref.digest)) throw Error('Invalid reference');
          const bytes=await fs.readFile(path.join(base,'evidence',ref.digest+'.json'));
          if (bytes.length!==ref.bytes || sha256Hex(bytes)!==ref.digest) throw Error('Invalid evidence');
          collectUuidsFromJson(JSON.parse(bytes),seedIds);
        }
      }
    }
  } catch { return {unverifiable:true,reachable:candidateSet}; }

  const scanJsonRootFile = async filePath => {
    let raw;
    try {
      raw = await fs.readFile(filePath, 'utf8');
    } catch (e) {
      if (e?.code === 'ENOENT') return true;
      return false;
    }
    try {
      collectUuidsFromJson(JSON.parse(raw.replace(/^\uFEFF/, '')), seedIds);
      return true;
    } catch {
      return false;
    }
  };

  const scanRootFolder = async folderPath => {
    let entries;
    try {
      entries = await fs.readdir(folderPath, {withFileTypes: true});
    } catch (e) {
      if (e?.code === 'ENOENT') return true;
      return false;
    }
    for (const ent of entries) {
      if (!ent.isFile()) continue;
      if (/^(?:selected|branch|assembly-inputs|placement|source-artifact|join(?:-[a-f0-9-]+)?)\.json$/i.test(ent.name)) {
        if (!(await scanJsonRootFile(path.join(folderPath, ent.name)))) return false;
      }
    }
    return true;
  };

  if (!(await scanRootFolder(dir))) {
    return {unverifiable: true, reachable: candidateSet};
  }

  let topEntries;
  try {
    topEntries = await fs.readdir(dir, {withFileTypes: true});
  } catch {
    return {unverifiable: true, reachable: candidateSet};
  }

  for (const ent of topEntries) {
    if (!ent.isDirectory()) continue;
    if (ent.name.startsWith('refine-')) {
      if (!(await scanRootFolder(path.join(dir, ent.name)))) {
        return {unverifiable: true, reachable: candidateSet};
      }
      continue;
    }
    // Any committed non-rolled-back checkpoint outside `candidateIds` is also a live graph node:
    // if a concurrent operation already created a child checkpoint referencing a candidate as parent,
    // traverse from that child so its parent/component dependencies are never deleted (P1-01).
    // Distinguish confirmed `.rolled-back/<id>` tombstones from unverifiable tombstone I/O errors (`EACCES`, P1-03):
    // on any non-`ENOENT` lookup error, fail closed (`unverifiable: true`) so live parents are retained!
    if (uuid.test(ent.name) && !candidateSet.has(ent.name)) {
      let isTombstoned = false;
      try {
        await fs.lstat(path.join(dir, ROLLED_BACK_DIR, ent.name));
        isTombstoned = true;
      } catch (tombErr) {
        if (tombErr?.code !== 'ENOENT') {
          return {unverifiable: true, reachable: candidateSet};
        }
      }
      if (!isTombstoned) {
        const recExists = await fs.lstat(path.join(dir, ent.name, 'receipt.json')).then(
          s => s.isFile(),
          e => (e?.code === 'ENOENT' ? false : null)
        );
        if (recExists === null) return {unverifiable: true, reachable: candidateSet};
        if (recExists) seedIds.add(ent.name);
      }
    }
  }

  const reachable = new Set();
  const queue = [...seedIds];
  while (queue.length > 0) {
    const curId = queue.pop();
    if (!uuid.test(curId) || reachable.has(curId)) continue;
    reachable.add(curId);
    let rawRec;
    try {
      rawRec = await fs.readFile(path.join(dir, curId, 'receipt.json'), 'utf8');
    } catch (e) {
      if (e?.code === 'ENOENT') continue;
      return {unverifiable: true, reachable: candidateSet};
    }
    let rec;
    try {
      rec = JSON.parse(rawRec.replace(/^\uFEFF/, ''));
    } catch {
      return {unverifiable: true, reachable: candidateSet};
    }
    const deps = new Set();
    if (typeof rec?.parent === 'string' && uuid.test(rec.parent)) deps.add(rec.parent);
    if (Array.isArray(rec?.parents)) {
      for (const p of rec.parents) if (typeof p === 'string' && uuid.test(p)) deps.add(p);
    }
    if (typeof rec?.mirroredFrom === 'string' && uuid.test(rec.mirroredFrom)) deps.add(rec.mirroredFrom);
    if (typeof rec?.viewId === 'string' && uuid.test(rec.viewId)) deps.add(rec.viewId);
    if (typeof rec?.inspectionId === 'string') deps.add(rec.inspectionId);
    if (Array.isArray(rec?.components)) {
      for (const c of rec.components) if (typeof c?.id === 'string' && uuid.test(c.id)) deps.add(c.id);
    }
    for (const depId of deps) {
      if (uuid.test(depId) && !reachable.has(depId)) {
        queue.push(depId);
      }
    }
  }

  const protectedPaths=new Set();
  for (const id of reachable) {
    protectedPaths.add(path.join(dir,id));
    protectedPaths.add(path.join(dir,'audit-'+id+'.json'));
    protectedPaths.add(path.join(dir,'view-gates',id));
    try {
      const audit=await readManifest(dir,'audit-'+id+'.json');
      if (/^[a-f0-9]{64}$/.test(audit.snapshotDigest)) protectedPaths.add(path.join(dir,'review-'+audit.snapshotDigest+'.json'));
      for (const hash of Object.values(audit.boards??{})) if (/^[a-f0-9]{64}$/.test(hash))
        protectedPaths.add(path.join(dir,'review-'+hash+'.png'));
    } catch (e) { if (e.code!=='ENOENT') return {unverifiable:true,reachable:candidateSet}; }
  }
  return {unverifiable:false,reachable,protectedPaths};
}

async function verifyCheckpointDependenciesAlive(dir, depIds) {
  for (const depId of depIds) {
    if (!depId) continue;
    if (await isRolledBackCheckpoint(dir, depId)) {
      throw Error(`Parent or component checkpoint was rolled back: ${depId}`);
    }
    await readReceipt(dir, depId);
  }
}

async function rollbackCreatedCheckpointsSafely({dir, run, ids, viewGateId = '', err, workspaceLocked = false}) {
  const cleanupErrors = [];
  const committedMeta = err?.selectCommittedMeta ||
    (err?.lockReleaseFailedAfterCommit === true ? err.committedResult : null);
  let selectedFile = committedMeta?.selectedFile || '';
  if (!selectedFile) {
    selectedFile = await branchFolder(dir, run).then(f => path.join(f, 'selected.json')).catch(() => '');
  }

  let coordinated = false;
  try {
    const compensate = async () => {
      coordinated = true;
      if (committedMeta?.selectedFile && committedMeta?.writeMeta?.committed) {
        const {preSnap, writeMeta, writtenBytes} = committedMeta;
        const stampFailed = writeMeta.stampCommitted === false;
        const expectedMemTok = stampFailed ? '' : (writeMeta.commitToken || '');
        const expectedDiskTok = stampFailed
          ? (writeMeta.priorDiskCommitToken ?? preSnap.diskCommitToken ?? '')
          : (writeMeta.commitToken || '');
        const hasReliableSelInode = st => Boolean(st && Number.isFinite(st.ino) && st.ino > 0);
        if (!writeMeta.stat || (!stampFailed && !expectedMemTok)) {
          cleanupErrors.push(
            writeMeta.statError || new Error('Cannot verify reliable file identity for selected.json')
          );
        } else {
          try {
            await withFileWriteLock(selectedFile, async () => {
              const verifyOwnedSelectionSync = ({allowWeakWithVerifiedStamp = false} = {}) => {
                if (getActiveFileWriteCount(selectedFile) > 0) return false;
                if (writeMeta.commitSeq !== undefined && getFileWriteCommitSeq(selectedFile) !== writeMeta.commitSeq) {
                  return false;
                }
                if (!stampFailed && !expectedMemTok) return false;
                if ((getFileCommitToken(selectedFile) || '') !== expectedMemTok) return false;
                let stSync;
                let curBytesSync;
                try {
                  stSync = fsSync.lstatSync(selectedFile);
                  if (!stSync.isFile() || stSync.isSymbolicLink()) return false;
                  curBytesSync = fsSync.readFileSync(selectedFile);
                } catch {
                  return false;
                }
                if (!curBytesSync.equals(writtenBytes)) return false;
                if (hasReliableSelInode(writeMeta.stat)) {
                  return hasReliableSelInode(stSync) && sameSelectionStatIdentity(writeMeta.stat, stSync);
                }
                return allowWeakWithVerifiedStamp && sameSelectionWeakStatIdentity(writeMeta.stat, stSync);
              };

              const matchesRestoredSelectionCommit = async () => {
                if (hasReliableSelInode(writeMeta.stat)) {
                  return verifyOwnedSelectionSync({allowWeakWithVerifiedStamp: false});
                }
                const diskTok = await readVerifiedCommitStamp(selectedFile).catch(() => null);
                if (diskTok === null || diskTok !== expectedDiskTok) return false;
                if (!stampFailed && !diskTok) return false;
                return verifyOwnedSelectionSync({allowWeakWithVerifiedStamp: true});
              };

              if (!(await matchesRestoredSelectionCommit())) return;
              if (preSnap.exists) {
                const verifyComp = hasReliableSelInode(writeMeta.stat)
                  ? () => verifyOwnedSelectionSync({allowWeakWithVerifiedStamp: false})
                  : async () => {
                      const diskTok = await readVerifiedCommitStamp(selectedFile).catch(() => null);
                      if (diskTok === null || diskTok !== expectedDiskTok || (!stampFailed && !diskTok)) {
                        return {ok: false};
                      }
                      return {
                        ok: true,
                        finalSyncCheck: () => verifyOwnedSelectionSync({allowWeakWithVerifiedStamp: true}),
                      };
                    };
                const compRes = await atomicWriteUnlocked(selectedFile, preSnap.bytes, {
                  isRollbackRestore: true,
                  verifyBeforeRename: verifyComp,
                });
                if (compRes?.committed === false && Array.isArray(compRes.cleanupErrors)) {
                  cleanupErrors.push(...compRes.cleanupErrors);
                }
              } else {
                const verifyBeforeUnlink = hasReliableSelInode(writeMeta.stat)
                  ? () => ({abort: !verifyOwnedSelectionSync({allowWeakWithVerifiedStamp: false}), error: null})
                  : async () => {
                      const diskTok = await readVerifiedCommitStamp(selectedFile).catch(() => null);
                      if (diskTok === null || diskTok !== expectedDiskTok || (!stampFailed && !diskTok)) {
                        return {abort: true, error: null};
                      }
                      return {
                        abort: false,
                        error: null,
                        finalSyncCheck: () => verifyOwnedSelectionSync({allowWeakWithVerifiedStamp: true}),
                      };
                    };
                const uErr = await removeFileSafe(selectedFile, {
                  verifyBeforeAttempt: verifyBeforeUnlink,
                });
                if (uErr) cleanupErrors.push(uErr);
              }
            }, {timeoutMs: 120});
          } catch (restoreErr) {
            cleanupErrors.push(restoreErr);
          }
        }
      }

      const graphRef = await collectProtectedCheckpoints({dir,candidateIds:ids});
      if (graphRef.unverifiable || ids.some(cid => graphRef.reachable.has(cid))) {
        const keepErr = new Error(`Retained committed checkpoint ${ids[0]} because active lineage still references it`);
        keepErr.code = 'EBUSY';
        cleanupErrors.push(keepErr);
        return;
      }

      for (const cid of ids) {
        const rmErr = await rollbackCheckpointDir(dir, cid);
        if (rmErr) cleanupErrors.push(rmErr);
      }
      if (viewGateId) {
        const gateErr = await removeDirSafe(path.join(dir, 'view-gates', viewGateId));
        if (gateErr) cleanupErrors.push(gateErr);
      }
    };
    // record still owns the workspace transaction. Re-entering it would fail
    // before the stamp, ownership and live-reference checks could run.
    if (workspaceLocked) await compensate();
    else await withWorkspaceCheckpointLock(dir, compensate, {timeoutMs: 1000});
  } catch (coordErr) {
    cleanupErrors.push(coordErr);
    if (!coordinated) {
      const keepErr = new Error(`Retained checkpoint ${ids[0]} because workspace graph coordination lock was unavailable`);
      keepErr.code = 'EBUSY';
      cleanupErrors.push(keepErr);
    }
  }
  attachCleanupErrors(err, cleanupErrors);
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

// Tripo meshes have no Blender score. Validate their actual inputs, including
// the clay gate, while leaving legacy-only assemblies on the original verifier.
export async function meshSourceIssue(dir, source, settings, visited = new Set()) {
  if (source?.stage === 'assembly' && Array.isArray(source.components)) {
    if (source.components.length > 64) throw Error('Invalid assembly size');
    const parts = [];
    for (const c of source.components) parts.push(await readReceipt(dir,c.id));
    if (parts.some(p => tripoStages.includes(p.stage))) {
      if (source.parent && !uuid.test(source.parent) || source.parents &&
          (!Array.isArray(source.parents) || source.parents.some(id => !uuid.test(id) || id === source.id))) {
        throw Error('Invalid assembly lineage');
      }
      const check = await verifyAssemblyMirrorConsistency(source.components,id => readReceipt(dir,id));
      if (!check.ok) throw Error(check.reason);
      let issue = null;
      for (const part of parts) {
        const asset = await checkpoint(dir,part.id);
        const failed = await meshSourceIssue(dir,asset,settings,new Set(visited));
        if (failed?.corruptAudit) return failed;
        issue ||= failed;
      }
      return issue;
    }
  }
  if (!tripoStages.includes(source?.stage)) return qualityIssue(dir,source,settings,visited);
  if (visited.has(source.id) || visited.size >= MAX_LINEAGE_NODES) throw Error('Invalid Tripo lineage');
  visited.add(source.id);
  if (source.mirroredFrom) {
    const primary = await checkpoint(dir,source.mirroredFrom);
    if (primary.stage !== source.stage || primary.partId === source.partId || primary.mirroredFrom ||
        primary.tripoModelId !== source.tripoModelId) throw Error('Invalid mirrored Tripo source');
    return meshSourceIssue(dir,primary,settings,visited);
  }
  const input = await checkpoint(dir,source.parent);
  const views = await tripoViews(dir,source.stage,source.partId,input);
  if (views.id !== source.viewId) throw Error('Invalid Tripo view lineage');
  return input.stage === 'clay' ? qualityIssue(dir,input,settings,visited) : null;
}

async function tripoViews(dir,stage,partId,input) {
  const hard = stage === 'tripo_retexture';
  if (!tripoStages.includes(stage) || !partId || !partKey.test(partId) ||
      input.partId !== partId || input.stage !== (hard ? 'clay' : 'part_views')) {
    throw Error('Select the matching part_views or clay checkpoint first');
  }
  const {views}=await resolveEffectiveViews({dir,base:input,viewsOnly:true},partId,stage);
  if (!views || hard && input.viewId!==views.id || !['front','left','right','back'].every(k=>views.images[k]))
    throw Error('Wrong clay reference scope');
  return views;
}

export async function executeTripoStageForBranch({dir,draftDir,run,stage,partId,partName,current,settings,callTripo,assertCurrent,effect,quoteStep}) {
  if (path.resolve(await branchFolder(dir,run)) !== path.resolve(draftDir) ||
      (await readSelection(draftDir))?.id !== current?.id) throw Error('Stale Tripo selection');
  const input = await checkpoint(dir,current?.id);
  const views = await tripoViews(dir,stage,partId,input);
  const hard = stage === 'tripo_retexture';
  if (hard) {
    const issue = await qualityIssue(dir,input,settings,new Set([randomUUID()]));
    if (issue) throw Error('Tripo requires approved clay: ' + input.id);
  }
  const refs = Object.fromEntries(Object.entries(views.images).map(([angle,name]) => [angle,path.join(dir,views.id,name)]));
  const blender = process.env.MORPHOGEM_NO_BLENDER === '1' ? null : await findBlender();
  const renderPreview = blender ? async ({folder,fbxPath}) => {
    await execute(blender,['--background','--factory-startup','--disable-autoexec','--python-exit-code','1',
      '--python',path.join(root,'lookdev_pipeline.py'),'--','--mode','render_stage','--fbx',fbxPath,
      '--stage','material','--views','front,iso','--out_dir',folder,
      '--resolution',auditResolution(),'--samples','12','--agent_snapshot']);
    return load(path.join(folder,'blender_render_manifest.json'));
  } : undefined;
  // Keep remote work out of the workspace lock. Only expose the complete
  // snapshot once the branch selection and dependencies are still current.
  const staging = await fs.mkdtemp(path.join(dir,'.tripo-stage-'));
  let published;
  try {
    const generate = hard ? runTripoHardRetexture : runTripoSoftPart;
    assertCurrent?.();
    const asset = await generate({dir:staging,workspaceDir:dir,draftDir,run,partId,partName,viewId:views.id,refs,effect,quoteStep,assertCurrent,
      sourceClay:hard ? input : undefined,settings:settings ?? {},callTripo,renderPreview});
    return await withWorkspaceCheckpointLock(dir,async () => {
      assertCurrent?.();
      if ((await readSelection(draftDir))?.id !== input.id) throw Error('Stale Tripo selection');
      await verifyCheckpointDependenciesAlive(dir,asset.parents);
      const liveInput = await checkpoint(dir,input.id);
      const liveViews = await tripoViews(dir,stage,partId,liveInput);
      if (liveInput.sha256 !== input.sha256 || liveViews.fingerprint !== views.fingerprint) throw Error('Tripo inputs changed');
      assertCurrent?.();
      await fs.rename(path.join(staging,asset.id),path.join(dir,asset.id));
      published = asset.id;
      return (await select(dir,asset.id,run,{returnCommitMeta:true})).asset;
    });
  } catch (err) {
    if (published) await rollbackCreatedCheckpointsSafely({dir,run,ids:[published],err});
    throw err;
  } finally {
    await fs.rm(staging,{recursive:true,force:true});
  }
}

async function resolveDesignPath(dir, viewId, partId) {
  if (!viewId || !partId) return '';
  try {
    const base=await readReceipt(dir,viewId);
    const {design}=await resolveEffectiveViews({dir,base},partId,base.stage);
    if (design) return path.join(dir,design.id,design.images.design);
  } catch { /* optional design reference */ }
  return '';
}

export async function withViewGateLock(dir, gateKey, fn) {
  const safeKey = String(gateKey || 'whole').replace(/[^a-zA-Z0-9_-]/g, '_');
  const lockTarget = path.join(dir, 'view-gates', `.gate-lock-${safeKey}.json`);
  return withFileWriteLock(lockTarget, fn, {coordinationOnly: true});
}

async function ensureViewGateUnlocked(dir, gateKey, viewId, partId, orthoEntries, wholeViews=false) {
  const gateDir = path.join(dir, 'view-gates', gateKey);
  const gatePath = path.join(gateDir, 'view_gate.json');
  let priorManualDemotions = [];
  try {
    const existing = await load(gatePath);
    if (existing?.schema_version === 1 && existing?.algo_version === 2 && (!wholeViews || existing.whole_views===true)) {
      const existingSchema = validateCommittedGateSchema(existing);
      if (existingSchema.ok && existingSchema.gateTrustedHash) {
        const liveHash = await computeGateTrustedHashAndDigestsFromDisk(gateDir, existing);
        if (liveHash && liveHash.computedTrustedHash === existingSchema.gateTrustedHash.toLowerCase()) {
          return {...existing, gatePath, gateDir};
        }
      }
    }
    if (existing?.schema_version === 1 && existing?.views && typeof existing.views === 'object') {
      const autoReasons = new Set([
        'observation_only', 'bottom_occlusion_inversion', 'back_janus_clone',
        'side_orientation_suspect', 'top_orientation_wrong', 'orthographic_closure_conflict',
        'top_oblique_perspective', 'bottom_oblique_perspective', 'elevation_looks_down',
        'elevation_looks_up', 'opposite_orientation_suspect',
        'visual_hull_conflict', 'aspect_conflict', '',
      ]);
      priorManualDemotions = Object.entries(existing.views)
        .filter(([v, info]) => v !== 'iso' && info?.geometry === 'rejected' && !autoReasons.has(typeof info.reason === 'string' ? info.reason : ''))
        .map(([view, info]) => ({view, reason: (typeof info.reason === 'string' && info.reason) ? info.reason : 'audit_rejected'}));
    }
  } catch (e) { if (e.code !== 'ENOENT') throw e; }
  try {
    await fs.mkdir(gateDir, {recursive: true});
    const inputPath = path.join(gateDir, 'refs-input.json');
    await save(inputPath, Object.fromEntries(orthoEntries));
    const designPath = await resolveDesignPath(dir, viewId, partId);
    const demotePath = priorManualDemotions.length ? path.join(gateDir, 'migrate-demote.json') : '';
    if (demotePath) await save(demotePath, {rejected_views: priorManualDemotions});
    const cliArgs = ['-B', path.join(root, 'agent_view_gate.py'), '--refs', inputPath, '--out-dir', gateDir,
      '--part-id', partId || 'whole', ...(wholeViews ? ['--whole-views'] : []), ...(designPath ? ['--design', designPath] : []),
      ...(demotePath ? ['--demote-json', demotePath] : [])];
    try {
      await execute(await findVisionPython(), cliArgs);
    } finally {
      if (demotePath) await fs.rm(demotePath, {force: true}).catch(() => {});
    }
    const report = await load(gatePath);
    return {...report, gatePath, gateDir};
  } catch {
    return null;
  }
}

export async function ensureViewGate(dir, viewId, partId, refs, wholeViews=false) {
  const orthoEntries = Object.entries(refs || {}).filter(([k]) => angles.includes(k));
  if (!orthoEntries.length) return null;
  const gateKey = await computeViewGateKey(viewId, orthoEntries);
  return withViewGateLock(dir, gateKey, () => ensureViewGateUnlocked(dir, gateKey, viewId, partId, orthoEntries, wholeViews));
}

export async function resolveMetricFrame(dir, viewId, partId, current = null) {
  // The current mesh can identify the BOM, but its measured bounds are never a target.
  const validDims = dims => Array.isArray(dims) && dims.length === 3 && dims.every(n => Number.isFinite(n) && n > 0);
  const anchor=[viewId,current?.id,current?.parent].find(id=>uuid.test(id??''));
  const bom=anchor?await resolveEffectiveBom({dir},anchor).catch(()=>null):null;
  if (bom) {
    const bomParts = Array.isArray(bom.parts) ? bom.parts : [];
    if (partId) {
      const partMeta = bomParts.find(p => p?.id === partId);
      const srcMeta = partMeta?.mirrorOf ? bomParts.find(p => p?.id === partMeta.mirrorOf) : null;
      for (const meta of [partMeta, srcMeta]) {
        if (!meta) continue;
        if (validDims(meta.dimensions)) {
          return {dimensions: meta.dimensions, originMode: 'bottom_center',
            scaleSource: meta === partMeta ? 'bom_part_dimensions' : 'bom_mirror_dimensions'};
        }
        if (Number.isFinite(meta.size) && meta.size > 0) {
          return {sizeM: meta.size, scaleSource: 'bom_part_size', originMode: 'bottom_center'};
        }
        if (Number.isFinite(meta.relativeSize) && meta.relativeSize > 0 && validDims(bom.dimensions)) {
          return {sizeM: Math.max(...bom.dimensions) * meta.relativeSize, scaleSource: 'bom_relative_size', originMode: 'bottom_center'};
        }
      }
    } else if (validDims(bom.dimensions)) {
      return {dimensions: bom.dimensions, scaleSource: 'bom_whole_dimensions', originMode: 'bottom_center'};
    }
  }

  // Freeze all three axes from the first blueprint, even if a later audit drops a view.
  if (uuid.test(viewId || '')) {
    const locked = await load(path.join(dir, 'view-gates', viewId, 'rulers.json')).catch(() => null);
    if (locked?.ok === true && locked.part_id === (partId || 'whole') &&
        typeof locked.scale_source === 'string' && locked.scale_source && locked.scale_source !== 'existing_mesh' &&
        validDims(locked.dimensions) && ['bottom_center', 'center'].includes(locked.origin_mode)) {
      return {dimensions: locked.dimensions, scaleSource: locked.scale_source, originMode: locked.origin_mode};
    }
  }

  return {
    sizeM: partId ? 1.0 : 2.0,
    scaleSource: 'estimated_default',
    originMode: 'bottom_center',
  };
}

const RULERS_INVALID_MARKER = '.rulers-invalid';

async function purgeStaleMetricRulers(gateDir) {
  if (!gateDir) return;
  let hasResidual = false;
  for (const name of ['rulers.json', 'rulers.png', 'hull_slices.json']) {
    const p = path.join(gateDir, name);
    const uErr = await removeFileSafe(p).catch(e => e);
    if (uErr) hasResidual = true;
  }
  const objPath = path.join(gateDir, 'visual_hull.obj');
  try {
    const head = (await fs.readFile(objPath, 'utf8')).slice(0, 128);
    if (head.startsWith('# MORPHOGEM_REFERENCE_ONLY:')) {
      const uErr = await removeFileSafe(objPath).catch(e => e);
      if (uErr) hasResidual = true;
    }
  } catch (e) {
    if (e?.code !== 'ENOENT') hasResidual = true;
  }
  if (hasResidual) {
    await atomicWrite(path.join(gateDir, RULERS_INVALID_MARKER), '1').catch(() => {});
  }
}

async function ensureMetricRulersUnlocked(dir, gate, viewId, partId, current = null) {
  if (!gate?.gatePath || !gate?.gateDir) return null;
  const latestDiskGate = await load(gate.gatePath).catch(() => null);
  const activeGate = latestDiskGate ? {...latestDiskGate, gatePath: gate.gatePath, gateDir: gate.gateDir} : gate;
  const gateSchema = validateCommittedGateSchema(activeGate);
  if (!gateSchema.ok) {
    await purgeStaleMetricRulers(gate.gateDir);
    return null;
  }
  if (gateSchema.gateTrustedHash) {
    const liveHash = await computeGateTrustedHashAndDigestsFromDisk(gate.gateDir, activeGate);
    if (!liveHash || liveHash.computedTrustedHash !== gateSchema.gateTrustedHash.toLowerCase()) {
      await purgeStaleMetricRulers(gate.gateDir);
      return null;
    }
  }
  const trusted = gateSchema.committedTrustedViews.filter(v => v !== 'iso');
  if (!trusted.length) {
    await purgeStaleMetricRulers(gate.gateDir);
    return null;
  }
  try {
    const frame = await resolveMetricFrame(dir, viewId, partId, current);
    const cliArgs = [
      '-B', path.join(root, 'agent_metric_rulers.py'),
      '--view-gate', gate.gatePath,
      '--out-dir', gate.gateDir,
      '--part-id', partId || 'whole',
      '--scale-source', frame.scaleSource,
      '--origin-mode', frame.originMode,
    ];
    if (frame.customBounds) cliArgs.push('--bounds-json', JSON.stringify(frame.customBounds));
    else if (frame.dimensions) cliArgs.push('--dimensions', frame.dimensions.join(','));
    else if (Number.isFinite(frame.sizeM)) cliArgs.push('--size-m', String(frame.sizeM));
    const {stdout}=await execute(await findVisionPython(),cliArgs);
    const cliResult = JSON.parse(String(stdout || '').trim() || '{}');
    if (cliResult?.ok !== true) {
      await purgeStaleMetricRulers(gate.gateDir);
      return null;
    }
    const rulersPath = path.join(gate.gateDir, 'rulers.json');
    const report = await load(rulersPath);
    const expectedGateRev = Number(activeGate.gate_revision || 0);
    if (
      report?.ok !== true ||
      (cliResult.frame_hash && report.frame_hash !== cliResult.frame_hash) ||
      (expectedGateRev > 0 && Number(report.gate_revision || 0) !== expectedGateRev) ||
      (activeGate.trusted_hash && report.trusted_hash && report.trusted_hash !== activeGate.trusted_hash)
    ) {
      await purgeStaleMetricRulers(gate.gateDir);
      return null;
    }
    await removeFileSafe(path.join(gate.gateDir, RULERS_INVALID_MARKER)).catch(() => {});
    return {...report, rulersPath, gateDir: gate.gateDir};
  } catch {
    await purgeStaleMetricRulers(gate.gateDir);
    return null;
  }
}

export async function ensureMetricRulers(dir, gate, viewId, partId, current = null) {
  if (!gate?.gatePath || !gate?.gateDir) return null;
  const gateLockKey = (viewId && uuid.test(viewId)) ? viewId : path.basename(gate.gateDir);
  return withViewGateLock(dir, gateLockKey, () => ensureMetricRulersUnlocked(dir, gate, viewId, partId, current));
}

// Capture an immutable, checkpoint-local gate + rulers snapshot under a SINGLE `withViewGateLock` hold
// (`Round 50 P1-05`) so projection eligibility, aligned reference crops, metric rulers, hull checks,
// and diagnostics within one build ALWAYS consume one exact gate revision and frame hash!
export async function captureCheckpointViewGateSnapshot({
  dir, viewId, partId, refs, current = null, checkpointFolder, policy = null, cmd = '', stage = '',
}) {
  const orthoEntries = Object.entries(refs || {}).filter(([k]) => angles.includes(k));
  if (!orthoEntries.length) return {gate: null, rulers: null, snapshotDir: '', gateKey: null};
  const gateKey = await computeViewGateKey(viewId, orthoEntries);
  const snapshotDir = path.join(checkpointFolder, '.gate-snapshot');

  return withViewGateLock(dir, gateKey, async () => {
    const rawGate = await ensureViewGateUnlocked(dir, gateKey, viewId, partId, orthoEntries);
    if (!rawGate) return {gate: null, rulers: null, snapshotDir: '', gateKey: null};

    if (cmd === 'build' && stage === 'clay' && policy && viewId && rawGate.needs_view_repair === true) {
      const viewRec = await readReceipt(dir, viewId).catch(() => null);
      const priorView = viewRec?.parent ? await readReceipt(dir, viewRec.parent).catch(() => null) : null;
      const alreadyRepaired = Boolean(
        priorView && priorView.stage === viewRec?.stage && (priorView.partId || '') === (viewRec?.partId || '')
      );
      if (!alreadyRepaired) {
        throw Error(`BLUEPRINT PREFLIGHT CONFLICT (${(rawGate.warnings || []).join('; ')}; repair_views=${JSON.stringify(rawGate.repair_views || [])}): regenerate/fix ${viewRec?.stage || 'part_views'} before building clay.`);
      }
    }

    const rawRulers = await ensureMetricRulersUnlocked(dir, rawGate, viewId, partId, current);
    const snapAlignedDir = path.join(snapshotDir, 'aligned_refs');
    try {
      await fs.mkdir(snapAlignedDir, {recursive: true});

      const trustedGeomSet = new Set(Array.isArray(rawGate.trusted_geometry_views) ? rawGate.trusted_geometry_views : []);
      const trustedProjSet = new Set(Array.isArray(rawGate.trusted_projection_views) ? rawGate.trusted_projection_views : []);
      const snapViews = {};
      for (const [viewName, info] of Object.entries(rawGate.views || {})) {
        const cloned = {...info};
        delete cloned.aligned_path;
        const isRequiredTrusted = viewName !== 'iso' && (
          info?.geometry === 'trusted' || info?.projection === 'trusted' ||
          trustedGeomSet.has(viewName) || trustedProjSet.has(viewName)
        );
        if (typeof info?.aligned_path === 'string' && info.aligned_path) {
          const srcAligned = path.isAbsolute(info.aligned_path)
            ? info.aligned_path
            : path.join(rawGate.gateDir, info.aligned_path);
          const dstAligned = path.join(snapAlignedDir, `ref_${viewName}.png`);
          try {
            await fs.copyFile(srcAligned, dstAligned);
            cloned.aligned_path = dstAligned;
          } catch (copyErr) {
            // Required trusted evidence MUST fail snapshot creation rather than retaining mutable live paths (`Round 51 P1-07`)!
            if (isRequiredTrusted) throw copyErr;
          }
        } else if (isRequiredTrusted) {
          throw new Error(`Missing aligned reference path for trusted view "${viewName}"`);
        }
        snapViews[viewName] = cloned;
      }

      const localBoardPath = path.join(checkpointFolder, 'view_gate_board.png');
      let snapBoardPath = '';
      if (rawGate.board_path) {
        try {
          await fs.copyFile(rawGate.board_path, localBoardPath);
          snapBoardPath = localBoardPath;
        } catch { /* optional board copy: omit mutable source path when unavailable */ }
      }

      const snapGatePath = path.join(snapshotDir, 'view_gate.json');
      const snapGate = {
        ...rawGate,
        views: snapViews,
        board_path: snapBoardPath,
        gatePath: snapGatePath,
        gateDir: snapshotDir,
      };
      await fs.writeFile(snapGatePath, JSON.stringify(snapGate, null, 2));

      let snapRulers = null;
      if (rawRulers?.ok === true) {
        const localRulersPng = path.join(checkpointFolder, 'rulers.png');
        let copiedRulersPng = '';
        if (rawRulers.paths?.rulers_png) {
          try {
            await fs.copyFile(rawRulers.paths.rulers_png, localRulersPng);
            copiedRulersPng = localRulersPng;
          } catch { /* optional preview copy: never retain live rulers_png path */ }
        }
        const snapSlicesPath = path.join(snapshotDir, 'hull_slices.json');
        const rawSlicesPath = rawRulers.paths?.hull_slices_json || path.join(rawGate.gateDir, 'hull_slices.json');
        const slicesObj = await load(rawSlicesPath);
        if (rawRulers.frame_hash && slicesObj?.frame_hash !== rawRulers.frame_hash) {
          throw new Error('Mismatched hull_slices.json frame_hash while capturing gate snapshot');
        }
        await fs.writeFile(snapSlicesPath, JSON.stringify(slicesObj, null, 2));

        const snapRulersViews = {};
        for (const [viewName, info] of Object.entries(rawRulers.views || {})) {
          const clonedRulerView = {...info};
          if (snapViews[viewName]?.aligned_path) {
            clonedRulerView.aligned_path = snapViews[viewName].aligned_path;
          } else {
            delete clonedRulerView.aligned_path;
          }
          snapRulersViews[viewName] = clonedRulerView;
        }
        const snapRulersPath = path.join(snapshotDir, 'rulers.json');
        const cleanSnapshotPaths = {
          rulers_json: snapRulersPath,
          hull_slices_json: snapSlicesPath,
          ...(copiedRulersPng ? {rulers_png: copiedRulersPng} : {}),
        };
        snapRulers = {
          ...rawRulers,
          views: snapRulersViews,
          paths: cleanSnapshotPaths,
          rulersPath: snapRulersPath,
          gateDir: snapshotDir,
        };
        await fs.writeFile(snapRulersPath, JSON.stringify(snapRulers, null, 2));
      }

      return {gate: snapGate, rulers: snapRulers, snapshotDir, gateKey};
    } catch (snapErr) {
      await removeDirSafe(snapshotDir).catch(() => {});
      throw snapErr;
    }
  });
}

export async function mirrorPartCheckpoint({dir, run, sourceId, partId, partName, parentId = undefined, axis = 'x', policy = null}) {
  const stepStartedAt = Date.now();
  if (!partKey.test(partId)) throw Error('Invalid mirrored partId');
  const normAxis = String(axis || 'x').toLowerCase();
  if (!['x', 'y', 'z'].includes(normAxis)) throw Error('Invalid mirrorAxis');
  const source = await checkpoint(dir, sourceId);
  if (!source.fbxPath || !allMeshStages.includes(source.stage)) throw Error('Mirror source must be a verified component mesh');
  const effParentPre = parentId !== undefined ? parentId : (source.parent || null);
  const mirrorSlot = randomUUID();
  const srcIssue = await meshSourceIssue(dir, source, policy, new Set([mirrorSlot]));
  if (srcIssue && (policy || srcIssue.corruptAudit)) {
    throw Error(qualityMessage(srcIssue, await stageBudget(dir, run, srcIssue.stage, srcIssue.partId, policy || modelSettings())));
  }
  if (effParentPre) {
    const pBom = await findSingleLineageBom(dir, {id: mirrorSlot, stage: source.stage, partId, parent: effParentPre, parents: [effParentPre]});
    if (!pBom.ok) throw Error('Corrupt or over-depth mirror parent lineage');
  }
  const blender = await findBlender();
  if (!blender) throw Error('Configure Blender in Studio settings first. 请先在设置中配置 Blender。');
  const id = randomUUID(), folder = path.join(dir, id);
  await fs.mkdir(folder);
  const file = name => path.join(folder, name);
  try {
    await execute(blender, ['--background', '--factory-startup', '--disable-autoexec', '--python-exit-code', '1',
      '--python', path.join(root, 'agent_mirror_part.py'), '--', source.fbxPath, folder, normAxis]);
    const mirrorReport = await load(file('mirror.json'));
    const fbxPath = file('model.fbx');
    const warnings = [`Mirrored (${normAxis}-axis) from ${source.partId || source.id} (${source.id.slice(0, 8)})`];
    let renders = {};
    try {
      await execute(blender, ['--background', '--factory-startup', '--disable-autoexec', '--python-exit-code', '1',
        '--python', path.join(root, 'lookdev_pipeline.py'), '--', '--mode', 'render_stage', '--fbx', fbxPath,
        '--stage', tripoStages.includes(source.stage) ? 'material' : source.stage, '--views', 'front,iso,iso_back,underside', '--out_dir', folder,
        '--resolution', auditResolution(), '--samples', '12', '--agent_snapshot']);
      ({rendered_views: renders} = await load(file('blender_render_manifest.json')));
    } catch (e) {
      warnings.push(`Render: ${e.message}`);
    }
    await fs.writeFile(file('build.py'),
      `# Derived via agent_mirror_part.py (${normAxis}-axis reflection) from ${source.id} (${source.sha256})\n` +
      `# Source part: ${source.partId || ''} -> Mirrored part: ${partId}\n`);
    const bytes = await fs.readFile(fbxPath);
    checkFBX(bytes);
    const content = renders.iso ? await Promise.all(Object.values(renders).map(pixels)) : [bytes];
    const fingerprint = hash(Buffer.concat([Buffer.from(source.stage), Buffer.from(`mirror:${normAxis}:`), ...content]));
    const {hashes: resources} = await snapshotResources(folder, Boolean(renders.iso));
    const score = source.score;
    const srcQuality = policy ? await resolveQuality(dir, source, policy) : null;
    const effScore = srcQuality?.effectiveScore ?? score;
    const target = policy ? policy[source.stage + 'Threshold'] : source.quality?.target;
    const quality = target != null ? {
      target, attempt: 1, limit: policy?.maxIterations ?? source.quality?.limit ?? 5,
      bestId: id, bestScore: effScore,
      passed: srcQuality ? srcQuality.passed === true : (Number.isFinite(score) && score >= target && score <= 100),
    } : undefined;
    const effParent = parentId !== undefined ? parentId : (source.parent || null);
    const parents = [...new Set([effParent, source.id].filter(Boolean))];
    const topologyStats = await meshTopology(folder,mirrorReport.topology,policy,warnings);
    return await withWorkspaceCheckpointLock(dir, async () => {
      await verifyCheckpointDependenciesAlive(dir, parents);
      await save(file('receipt.json'), {
        id, parent: effParent, parents, partId, partName: partName || partId,
        durationMs: Math.max(0, Date.now() - stepStartedAt),
        mirroredFrom: source.id, mirrorAxis: normAxis, viewId: null,
        ...(tripoStages.includes(source.stage) && {tripoModelId:source.tripoModelId,surfaceType:source.surfaceType}),
        stage: source.stage, faces: topologyStats?.faces ?? mirrorReport.faces ?? source.faces, topologyStats, score, quality,
        missing: source.missing ?? null, warnings, resources, review: null, reviewHashes: {},
        projection: source.projection || null, createdBy: run, preview: Boolean(renders.iso),
        sha256: hash(bytes), fingerprint, createdAt: new Date().toISOString(),
      });
      return await checkpoint(dir, id);
    });
  } catch (err) {
    await rollbackCreatedCheckpointsSafely({dir, run, ids: [id], err});
    throw err;
  }
}

const isFile = file => fs.stat(file).then(st => st.isFile(), () => false);

async function upstreamClayRenders(dir, current) {
  const seen = new Set();
  let source = current;
  while (source?.id && !seen.has(source.id) && seen.size < MAX_LINEAGE_NODES) {
    if (source.stage === 'clay') {
      const file = path.join(dir, source.id, 'renders.json');
      return await isFile(file) ? ['--clay-renders', file] : [];
    }
    if (!['coloring', 'material'].includes(source.stage) || !uuid.test(source.parent)) break;
    seen.add(source.id);
    source = await readReceipt(dir, source.parent).catch(() => null);
    if (source?.partId !== current.partId || source?.viewId !== current.viewId) break;
  }
  return [];
}

async function readRegisteredViews(manifest, views) {
  const entries = await load(manifest);
  for (const view of views) {
    const item = entries?.[view];
    if (!item?.registered || !await isFile(item.path) || !await isFile(item.meta_npz)) {
      throw Error(`Incomplete registered view: ${view}`);
    }
  }
  return entries;
}

function resolveColoringMode(role, cmd, warnings) {
  const mode = process.env.MORPHOGEM_COLORING_MODE || 'auto';
  if (role === 'builder' && cmd === 'coloring' && mode === 'direct') {
    warnings.push('Builder cannot bypass Render-to-Paint with direct mode; using auto');
    return 'auto';
  }
  return mode;
}

function shouldRunR2P(mode, gate, entries, bounds) {
  if (mode === 'direct') return false;
  if (mode === 'r2p') return true;
  if (Object.entries(gate?.views ?? {}).some(([v, info]) => v !== 'iso' && info?.projection === 'rejected')) return true;
  const stats = Object.values(entries).map(entry => entry.stats ?? {});
  // The registration CLI currently spells reg_iou as registered_iou.
  const minIoU = Math.min(...stats.map(s => s.reg_iou ?? s.registered_iou ?? 1));
  return !stats.length || stats.some(s => s.stage_a_needed === true || s.rejected_ratio >= 0.08) ||
    minIoU < 0.88 || (bounds?.object_count >= 4 && (bounds.total_triangles >= 2500 || minIoU < 0.94));
}

async function paintGenerator(dir, out, refs) {
  const imageRoot = process.env.MORPHOGEM_IMAGE_ROOT || process.cwd();
  const inputs = [out, ...Object.values(refs)];
  const coversInputs = base => inputs.every(file => {
    const rel = path.relative(base, file);
    return !path.isAbsolute(rel) && !rel.startsWith('..');
  });
  if (coversInputs(imageRoot)) return (await import('./agent-image.mjs')).generateImage;
  // Standalone commands can start outside the workspace. Scope the override to
  // a child process so concurrent workers never inherit another project's root.
  if (!coversInputs(dir)) throw Error('Image inputs outside the workspace and configured image root');
  const cli = fileURLToPath(new URL('./agent-image.mjs', import.meta.url));
  return (id, file) => promisify(execFile)(process.execPath, [cli, id, file],
    {windowsHide: true, env: {...process.env, MORPHOGEM_IMAGE_ROOT: dir}});
}

async function findMasterConcept(dir) {
  const files = await fs.readdir(dir, {withFileTypes: true});
  const candidates = files.filter(file => file.isFile() && /^\d+-source_image-.*\.(?:png|jpe?g|webp)$/i.test(file.name))
    .map(file => file.name).sort();
  for (const name of candidates) {
    const file = path.join(dir, name);
    if (await fs.access(file, fsSync.constants.R_OK).then(() => true, () => false)) return file;
  }
  return '';
}

const auxiliaryViews = new Set(['back', 'iso_back', 'underside']);
const primaryViews = new Set(['front', 'left', 'top', 'right']);

async function renderToPaint({dir, folder, geoDir, refs, entries, registered, views, run, py, generateImage, warnings}) {
  const out = path.join(folder, 'render_to_paint');
  await fs.mkdir(out, {recursive: true});
  const refsFile = path.join(out, 'source_refs.json');
  await save(refsFile, refs);
  const masterConcept = await findMasterConcept(dir) || refs.iso || '';
  const conceptArgs = masterConcept ? ['--concept-path', masterConcept] : [];
  const invoke = (mode, args) => run(py, ['-B', path.join(root, 'agent_render_to_paint.py'),
    '--mode', mode, '--geometry-dir', geoDir, '--out-dir', out, '--source-refs', refsFile, ...conceptArgs, ...args]);
  await invoke('prepare', ['--views', views.join(',')]);
  const plan = await load(path.join(out, 'r2p_plan.json'));
  for (const [view, reason] of Object.entries(plan.warnings ?? {})) {
    warnings.push(`Render-to-Paint guide unavailable for ${view}: ${reason}`);
  }
  const paintedMap = Object.fromEntries([...Object.keys(entries), ...views].map(v => [v, {path: ''}]));
  const provider = process.env.MORPHOGEM_IMAGE_CLI || 'configured';
  const generate = generateImage ?? await paintGenerator(dir, out, masterConcept ? {...refs, masterConcept} : refs);
  let anchorPath;
  for (const view of plan.order) {
    if (!views.includes(view)) continue;
    try {
      const guide = plan.views[view];
      const auxiliary = auxiliaryViews.has(view);
      const local = refs[view] || (view === 'right' && refs.side);
      const third = auxiliary ? anchorPath : anchorPath || local || refs.front;
      const references = [...new Set([guide.guide_path, masterConcept, third].filter(Boolean))];
      const detail = view === 'underside'
        ? 'Use dark ground-facing base material matching the dominant colors of Images 2 and 3. No front logos, text or bright highlight decals. '
        : auxiliary ? 'Continue the material finish, surface detailing and rear structure paint scheme from Images 2 and 3. ' : '';
      const manifest = path.join(out, `request_${view}.json`);
      const output = `painted_${view}.png`;
      const request = {
        prompt: `Paint a 3D game asset with realistic PBR materials. Image 1 is the clay sculpture locking the ${view} camera and 3D structure. ` +
          'Preserve its exact silhouette and all parts. Do not add or remove parts. ' +
          (references[1] ? 'Image 2 is the master concept and palette reference. Match its deep cool palette, saturation, metal wear, material textures and rendering style exactly. Never lighten, wash out or gray the colors. ' : '') +
          (references[2] ? (references[2] === anchorPath
            ? 'Image 3 is the finished first view. Keep its palette consistent across views. '
            : 'Image 3 is a view reference for local color and material placement only. ') : '') +
          detail + `NO 2D black ink outlines, NO cartoon/comic lineart, NO harsh directional cast shadows. ${guide.prompt_hint}`,
        references, output,
      };
      const painted = path.join(out, output);
      for (let attempt = 0; attempt < 2; attempt++) {
        if (attempt) {
          await fs.unlink(painted);
          request.references = [guide.guide_path, masterConcept, anchorPath].filter(Boolean);
          request.prompt = `Repaint ONLY the visible clay surfaces of Image 1 (${view}). Lock the camera, framing, silhouette, holes and every part boundary pixel-for-pixel. Never move, reshape, add or remove geometry. Use other images only for palette and materials. No outlines or cast shadows. ${guide.prompt_hint}`;
        }
        await save(manifest, request);
        await generate(provider, manifest);
        if (!await isFile(painted)) throw Error('Missing paint');
        try {
          const result = await invoke('validate', ['--view', view, '--painted-path', painted]);
          const check = JSON.parse(result?.stdout ?? result);
          if (check.ok === true) break;
          throw Error(check.reason || 'paint did not match the clay guide');
        } catch (err) {
          if (attempt) throw Error(`validation failed after retry: ${err.message}`);
        }
      }
      paintedMap[view] = {path: painted};
      if (primaryViews.has(view)) anchorPath ??= painted;
    } catch (err) {
      const detail = String(err?.stderr || err?.message || err?.code || 'image generation failed').replace(/\s+/g, ' ').trim().slice(0, 220);
      warnings.push(`Render-to-Paint unavailable for ${view}: ${detail}`);
    }
  }
  const map = path.join(out, 'painted_map.json');
  await save(map, paintedMap);
  await invoke('pack', ['--painted-map', map, ...(registered ? ['--fallback-manifest', registered] : [])]);
  const report = await load(path.join(out, 'r2p_report.json')).catch(() => null);
  for (const view of auxiliaryViews) {
    const info = report?.views?.[view];
    if (paintedMap[view]?.path && info?.reason) warnings.push(`Render-to-Paint skipped ${view}: ${info.reason}`);
  }
  const projection = path.join(out, 'r2p_projection.json');
  const packed = await load(projection);
  for (const view of primaryViews) {
    const info = report?.views?.[view];
    const item = packed[view];
    const reason = info?.reason || item?.reason || 'no accepted paint';
    if (info?.source === 'fallback_stage_b' || info?.status === 'fallback' || item?.source === 'fallback_stage_b') {
      warnings.push(`Render-to-Paint primary view ${view} fell back to Stage B (${reason})`);
    } else if (info?.status === 'skipped' || item?.status === 'skipped') {
      warnings.push(`Render-to-Paint primary view ${view} skipped (${reason})`);
    }
  }
  for (const [view, item] of Object.entries(packed)) {
    if (Object.hasOwn(paintedMap, view) && item?.registered && await isFile(item.path) && await isFile(item.meta_npz)) {
      return projection;
    }
  }
  throw Error('No valid painted or registered views');
}

export async function prepareColoringProjection({
  dir, folder, current, input, projectable, blender, warnings, gate, refs = projectable,
  coloringMode = resolveColoringMode(process.env.MORPHOGEM_AGENT_ROLE, 'coloring', warnings),
  run = execute, visionPython = findVisionPython, generateImage,
}) {
  const original = path.join(folder, 'projection.json');
  const views = Object.keys(projectable);
  if (!views.length && (coloringMode === 'direct' || !Object.keys(refs).length)) return original;
  const registeredDir = path.join(folder, 'registered_refs');
  const registered = path.join(registeredDir, 'registered_projection.json');
  let geoDir = path.join(path.dirname(input), 'geometry');
  let py, clayArgs, entries = {};
  async function ensureGeometry(names) {
    const required = ['scene_bounds.json', ...names.map(view => view + '.npz')];
    if (!(await Promise.all(required.map(name => isFile(path.join(geoDir, name))))).every(Boolean)) {
      geoDir = path.join(folder, 'pre_geometry');
      await run(blender, ['--background', '--factory-startup', '--disable-autoexec', '--python-exit-code', '1',
        '--python', path.join(root, 'agent_geometry.py'), '--', input, geoDir, names.join(',')]);
    }
  }
  try {
    py = await visionPython();
    if (!py) throw Error('Vision Python unavailable');
  } catch (err) {
    warnings.push(`Coloring preparation unavailable, using original projection: ${err.message}`);
    return original;
  }
  if (views.length) try {
    await ensureGeometry(views);
    clayArgs = await upstreamClayRenders(dir, current);
    await run(py, ['-B', path.join(root, 'agent_coloring_register.py'), '--refs', original,
      '--geometry-dir', geoDir, '--out-dir', registeredDir, ...clayArgs]);
    entries = await readRegisteredViews(registered, views);
  } catch (err) {
    warnings.push(`Stage B registration unavailable: ${err.message}`);
  }

  const fallback = Object.keys(entries).length ? registered : null;
  const bounds = await load(path.join(geoDir, 'scene_bounds.json')).catch(() => null);
  if (shouldRunR2P(coloringMode, gate, entries, bounds)) {
    let override = process.env.MORPHOGEM_R2P_VIEWS?.split(',').map(v => v.trim()).filter(Boolean);
    if (override?.length && process.env.MORPHOGEM_AGENT_ROLE === 'builder') {
      warnings.push('Builder cannot override MORPHOGEM_R2P_VIEWS; using default Render-to-Paint views');
      override = null;
    }
    const r2pViews = override?.length ? [...new Set(override)] : ['front', 'left', 'top', 'back', 'iso', 'iso_back', 'underside'];
    if (!override?.length && (refs.right || (!refs.left && refs.side))) r2pViews.push('right');
    try {
      await ensureGeometry(r2pViews);
      return await renderToPaint({dir, folder, geoDir, refs, entries, registered: fallback,
        views: r2pViews, run, py, generateImage, warnings});
    } catch (err) {
      warnings.push(`Render-to-Paint unavailable, using ${fallback ? 'Stage B' : 'original'} projection: ${err.message}`);
      return fallback || original;
    }
  }
  if (!fallback) return original;

  const needed = views.filter(view => entries[view].stats?.stage_a_needed === true);
  if (!needed.length) return registered;
  // Stage A writes separately so a failed compose cannot damage Stage B's files.
  const repaintDir = path.join(folder, 'stage_a');
  const repaint = (mode, args) => run(py, ['-B', path.join(root, 'agent_coloring_repaint.py'),
    '--mode', mode, '--reg-manifest', registered, '--out-dir', repaintDir, ...args]);
  try {
    await repaint('prepare', ['--geometry-dir', geoDir, ...clayArgs]);
    const plan = await load(path.join(repaintDir, 'stage_a_plan.json'));
    const generate = generateImage ?? (await import('./agent-image.mjs')).generateImage;
    const provider = process.env.MORPHOGEM_IMAGE_CLI || 'configured';
    const paints = {};
    for (const view of needed) {
      try {
        const guide = plan.views[view];
        const manifest = path.join(repaintDir, `request_${view}.json`);
        const output = `repaint_${view}.png`;
        await save(manifest, {
          prompt: `Image 1 is the guide, image 2 the mask, image 3 the original color reference. ${guide.prompt_hint}`,
          references: [guide.guide_path, guide.mask_path, guide.source_ref], output,
        });
        await generate(provider, manifest);
        const painted = path.join(repaintDir, output);
        if (!await isFile(painted)) throw Error('Missing repaint');
        paints[view] = painted;
      } catch (err) {
        warnings.push(`Stage A repaint unavailable for ${view}: ${err.code || 'image generation failed'}`);
      }
    }
    if (Object.keys(paints).length) {
      const map = path.join(repaintDir, 'repainted.json');
      await save(map, paints);
      await repaint('compose', ['--repainted-map', map]);
      const composed = path.join(repaintDir, 'registered_projection.json');
      await readRegisteredViews(composed, views);
      return composed;
    }
  } catch (err) {
    warnings.push(`Stage A unavailable, keeping registered projection: ${err.message}`);
  }
  return registered;
}

// Render-independent evidence: do not let a projected line count as a mesh detail.
export async function inspectParts({folder,fbxPath,stage,refs,blender}) {
  const names = [...new Set(['front','iso','iso_back','underside',...Object.keys(refs).filter(k => angles.includes(k))])];
  await execute(blender,['--background','--factory-startup','--disable-autoexec','--python-exit-code','1',
    '--python',path.join(root,'agent_geometry.py'),'--',fbxPath,path.join(folder,'geometry'),names.join(',')]);
  await execute(await findVisionPython(),['-B',path.join(root,'agent_part_review.py'),folder,stage]);
  const {parts,views,boards} = await load(path.join(folder,'part_review.json'));
  const geometry = views.filter(x => x.edge_px >= 60 && x.review_edge_pct >= 30)
    .sort((a,b) => b.review_edge_px-a.review_edge_px);
  const color = views.filter(x => x.interior_px >= 256 && x.color_outlier_pct >= 15)
    .sort((a,b) => b.color_outlier_pct-a.color_outlier_pct);
  const unique = rows => [...new Set(rows.map(r => r.id))].slice(0,6).map(id => rows.find(r => r.id === id));
  return {partCount:parts.length, measured:views.length,boards,geometry:unique(geometry),color:unique(color),
    ...(stage==='clay' && {meshNames:parts.map(p=>p.name).filter(name=>typeof name==='string' && name)})};
}

async function checkedColoringDraft(draftDir) {
  const draft = await fs.readFile(path.join(draftDir, 'build.py')).catch(err => {
    if (err.code !== 'ENOENT') throw err;
    return null;
  });
  const code = draft?.toString('utf8') || '';
  const samplesImages = /bpy\s*\.\s*data\s*\.\s*images\s*\.\s*load\s*\(/i.test(code) &&
    /\.\s*pixels\b/i.test(code) && /\b(?:for|while)\b/.test(code);
  if (samplesImages || /bake_authored_360_coloring|project_norm_coords_to_view_uv|aligned_refs/i.test(code)) {
    throw Error('禁止在 build.py 中手写投影或像素采样，请改用 coloring / Manual projection or pixel sampling is forbidden in build.py. Use coloring.');
  }
  if (process.env.MORPHOGEM_ALLOW_BUILD_COLORING !== '1') {
    throw Error('存在参考图时禁止 build coloring，请改用 coloring / With references, build coloring is blocked. Use coloring.');
  }
  if (!draft) throw Error('Missing build.py');
  return draft;
}

// Standalone callers do not participate in the Master's workspace barrier.
// Retain their original serial queue and stale-input checks.
const projectBuildQueues = new Map();
async function queueBuild(dir, run, host, executeBuild) {
  const {signal} = host;
  signal?.throwIfAborted();
  const root = workspaceProject(dir);
  const key = process.platform === 'win32' ? root.toLowerCase() : root;
  const folder = await branchFolder(dir,run);
  const stamp = () => ['selected.json','branch.json','build.py'].map(name => {
    const {hash,identity} = fileState(path.join(folder,name));
    return [hash,identity];
  });
  if (coordinatedWorker(host.workspace,root) && folder!==dir) {
    const before=JSON.stringify(stamp());
    await host.assertCurrent?.();
    return executeBuild(()=>{
      signal?.throwIfAborted();
      if (JSON.stringify(stamp())!==before)
        throw Object.assign(Error('Queued Blender build inputs changed'),{code:'STALE_EPOCH'});
    });
  }
  const queue = projectBuildQueues.get(key);
  const before = queue && JSON.stringify(stamp());
  const ticket = Promise.withResolvers();
  const cancel = () => ticket.reject(signal.reason);
  signal?.throwIfAborted();
  signal?.addEventListener('abort',cancel,{once:true});
  const build = async () => {
    signal?.removeEventListener('abort',cancel);
    signal?.throwIfAborted();
    if (before && (await branchFolder(dir,run) !== folder || JSON.stringify(stamp()) !== before)) {
      throw Object.assign(Error('Queued Blender build inputs changed'),{code:'STALE_EPOCH'});
    }
    await host.assertCurrent?.();
    signal?.throwIfAborted();
    return executeBuild();
  };
  if (queue) {
    queue.push({build,ticket});
    return ticket.promise;
  }
  const pending = [{build,ticket}];
  projectBuildQueues.set(key,pending);
  const completed = [];
  for (const entry of pending) {
    try {
      const value = await entry.build();
      completed.push(()=>entry.ticket.resolve(value));
    } catch (error) {
      completed.push(()=>entry.ticket.reject(error));
    }
  }
  projectBuildQueues.delete(key);
  for (const finish of completed) finish();
  return ticket.promise;
}

export async function agentCommand(dir, run, cmd, arg, projectionViews, host={}) {
  if (!dir || !run) throw Error('Blender Agent workspace and run are required');
  const executeCommand = revalidate => runAgentCommand(dir,run,cmd,arg,projectionViews,{...host,revalidate});
  return cmd === 'build' ? queueBuild(dir,run,host,executeCommand) : executeCommand();
}

async function runAgentCommand(dir, run, cmd, arg, projectionViews, host) {
  const stepStartedAt = Date.now();
  const draftDir = await branchFolder(dir,run);
  let current = await readSelection(draftDir);
  const branch = draftDir !== dir ? await load(path.join(draftDir,'branch.json')) : null;
  if (cmd === 'status') {
    const policy = await readPolicy(draftDir, run).catch(() => null);
    const receipts = (await listReceipts(dir)).reverse();
    const qualityCache = createQualityCache();
    const creatorPolicies = new Map();
    const versions = [];
    for (const r of receipts) {
      let q = null;
      if (allMeshStages.includes(r.stage) || r.stage === 'assembly' || r.stage === 'final') {
        try {
          const creatorId = typeof r.createdBy === 'string' && uuid.test(r.createdBy) ? r.createdBy : '';
          let creatorPolicy = null;
          if (!policy && creatorId) {
            if (creatorPolicies.has(creatorId)) {
              creatorPolicy = creatorPolicies.get(creatorId);
            } else {
              creatorPolicy = await readPolicy(path.join(dir, `refine-${creatorId}`), creatorId).catch(() => null) ||
                await readPolicy(dir, creatorId).catch(() => null);
              creatorPolicies.set(creatorId, creatorPolicy);
            }
          }
          const fallbackSettings = !policy && !creatorPolicy && Number.isFinite(r.quality?.target) && stages.includes(r.stage)
            ? {[r.stage + 'Threshold']: r.quality.target}
            : undefined;
          q = await resolveQuality(dir, r, policy || creatorPolicy || fallbackSettings, new Set(), qualityCache);
        } catch {
          q = {effectiveScore: null, passed: false, hardVeto: true};
        }
      }
      const hasResolved = Boolean(q);
      const eff = hasResolved ? (Number.isFinite(q.effectiveScore) ? q.effectiveScore : null) : undefined;
      versions.push({
        id: r.id, parent: r.parent, stage: r.stage, partId: r.partId, partName: r.partName,
        score: hasResolved ? eff : r.score,
        ...(hasResolved && eff !== r.score ? {scriptScore: r.score, effectiveScore: eff} : {}),
        missing: r.missing, createdAt: r.createdAt,
      });
    }
    let statusCurrent = current;
    if (statusCurrent?.id && !receipts.some(r => r.id === statusCurrent.id)) {
      statusCurrent = null;
    }
    if (!statusCurrent && branch?.checkpointId) {
      const baseRec = receipts.find(r => r.id === branch.checkpointId) ||
        await readReceipt(dir, branch.checkpointId).catch(() => null);
      if (baseRec) {
        statusCurrent = {
          id: baseRec.id,
          stage: baseRec.stage,
          partId: baseRec.partId || '',
          partName: baseRec.partName || '',
          viewId: baseRec.viewId || null,
          fingerprint: baseRec.fingerprint,
        };
      }
    }
    return {current: statusCurrent, ...(branch ? {branch,draftDir} : {}), versions};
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
      if (['build','coloring','material','assemble','tripo-generate','tripo-retexture'].includes(cmd)) await fs.writeFile(attempt,cmd,{flag:'wx'});
      else {
        await fs.stat(attempt);
        throw Error('请等待独立审核 / Stop this turn for independent audit');
      }
    } catch (e) {
      if (e.code==='EEXIST') throw Error('请等待独立审核 / Stop this turn for independent audit');
      if (e.code!=='ENOENT') throw e;
    }
  }
  if (cmd === 'select') return withWorkspaceCheckpointLock(dir, () => select(dir, arg, run));
  if (cmd === 'inspect') {
    if (!current) throw Error('Select a checkpoint before inspection');
    const asset = await checkpoint(dir,current.id);
    if (!asset.fbxPath) throw Error('Choose a mesh checkpoint to inspect');
    const blender = await findBlender();
    if (!blender) throw Error('Configure Blender first');
    // Existing immutable checkpoints can be inspected without re-running their Python.
    const folder = await fs.mkdtemp(path.join(dir,'inspection-'));
    try {
      const refs = await references(dir,asset.viewId,asset.partId || '');
      await save(path.join(folder,'refs.json'),refs);
      for (const key of allRenderAngles) {
        const name = `render_${key}.png`;
        try { await fs.copyFile(path.join(dir,current.id,name),path.join(folder,name)); }
        catch (e) { if (e.code !== 'ENOENT') throw e; }
      }
      const review = await inspectParts({folder,refs,blender,stage:asset.stage,fbxPath:asset.fbxPath});
      await save(path.join(folder,'inspection.json'),{checkpointId:current.id,stage:asset.stage,partId:asset.partId,partName:asset.partName,run});
      await save(path.join(draftDir,'last-inspection.json'),{checkpointId:current.id,id:path.basename(folder),run});
      return {folder,id:current.id,...review};
    } catch (err) {
      const rmErr = await rollbackCheckpointDir(dir, path.basename(folder));
      attachCleanupErrors(err, rmErr ? [rmErr] : []);
      throw err;
    }
  }
  const tripoStage = cmd === 'tripo-generate' ? 'tripo_mesh' : cmd === 'tripo-retexture' ? 'tripo_retexture' : null;
  if (!tripoStage && !['record','build','coloring','material','assemble','final'].includes(cmd)) throw Error('Expected record, build, coloring, material, tripo-generate, tripo-retexture, assemble, inspect, final, select or status');
  const manifest = cmd === 'record' ? await readManifest(draftDir,arg) : null;
  if (cmd === 'record' && !artifactStages.includes(manifest?.stage)) throw Error('Invalid artifact stage');
  const stage = cmd === 'build' ? (arg || 'clay') : cmd === 'assemble' ? 'assembly' : manifest ? manifest.stage : tripoStage || cmd;
  if (cmd === 'build' && !stages.includes(stage)) throw Error('Invalid build stage');
  const expected = uuid.test(run) && ['assemble','final'].includes(cmd)
    ? await readManifest(draftDir,`join-${run}.json`).catch(e => { if (e.code !== 'ENOENT') throw e; }) : null;
  const progress = branch ? await refinementProgress(branch,run,current,key=>checkpoint(dir,key)) : null;
  const policy = await readPolicy(draftDir,run);
  const clayDelivery = policy?.deliveryMode==='assembled_clay';
  if (clayDelivery && ['coloring','material',...tripoStages].includes(stage))
    throw Error('纯白模任务只制作白模 / Painting and Tripo stages are disabled for clay delivery.');
  if (stage==='bom' && policy?.parts && manifest?.parts?.length!==policy.parts) {
    throw Error(`拆件数不符 / Expected ${policy.parts} BOM entries, got ${manifest?.parts?.length??0}.`);
  }
  // A replay cursor has one slot per task. A retry replaces that slot, not
  // the following task, and keeps the failed receipt available for inspection.
  const retryJob = branch?.jobs && policy && stages.includes(stage) && progress.asset?.stage===stage;
  const nextJob = branch?.jobs?.[progress.lineage.length-(retryJob ? 1 : 0)];
  const whole = ['assembly','final','whole_views','bom'].includes(stage);
  const requestedPart = manifest?.partId || (cmd === 'build' ? projectionViews : tripoStage ? arg : '');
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
    return withWorkspaceCheckpointLock(dir, async () => {
      // Refresh live selection under workspace coordination lock so concurrent publications
      // and rollbacks never interleave or attach a new checkpoint to a rolled-back parent (P1-01).
      let liveCurrent = await readSelection(draftDir);
      if (nextJob?.partId && partId !== liveCurrent?.partId) {
        liveCurrent = await readReceipt(dir, progress.shared);
      }
      const liveSamePart = (liveCurrent?.partId || '') === partId;
      const livePartName = manifest?.partName || (liveSamePart && liveCurrent?.partName) || nextJob?.partName || branch?.partName || partId;
      // Record the actual parent; a separate component must not inherit its sibling's chain.
      const inherit = liveCurrent && artifactStages.includes(liveCurrent.stage) && (liveSamePart || !liveCurrent.partId);
      const parent = branch ? liveCurrent.id : manifest.parent ?? manifest.parents?.[0] ?? (inherit ? liveCurrent.id : null);
      if (branch && !artifactStages.includes(liveCurrent.stage)) throw Error('Select the branch source before revising images');
      if (branch?.partId && stage==='bom') {
        const original = await artifactCheckpoint(dir,branch.checkpointId);
        const siblings = parts=>parts.filter(p=>p.id!==branch.partId);
        if (!manifest.parts?.some(p=>p.id===branch.partId) || JSON.stringify(siblings(manifest.parts))!==JSON.stringify(siblings(original.parts))) {
          throw Error('A scoped BOM edit must preserve the other component definitions');
        }
      }
      const recordParentIds = [...new Set([parent,...(Array.isArray(manifest.parents) ? manifest.parents : [])].filter(Boolean))];
      for (const pid of recordParentIds) {
        if (await isRolledBackCheckpoint(dir, pid)) throw Error(`Parent checkpoint was rolled back: ${pid}`);
        const prior = await readReceipt(dir,pid);
        if (prior.partId && prior.partId !== partId) throw Error('Unrelated component reference');
      }
      if (recordParentIds.length && recordParentIds.every(p => typeof p === 'string' && uuid.test(p))) {
        const probe = await findSingleLineageBom(dir, {
          id: randomUUID(),
          stage: stage === 'bom' ? 'whole_views' : stage,
          parent,
          parents: Array.isArray(manifest.parents) ? manifest.parents : [],
        });
        if (!probe.ok) throw Error('Corrupt or over-depth artifact lineage');
      }
      const item = await recordArtifact(dir,run,{...manifest,partId,partName:livePartName},{baseDir:draftDir,parent});
      try {
        if (['part_views','whole_views'].includes(item.stage)) {
          const itemRefs = Object.fromEntries(Object.entries(item.images || {}).map(([k, f]) => [k, path.join(dir, item.id, f)]));
          const gate = await ensureViewGate(dir, item.id, partId, itemRefs, item.wholeViewProtocol===1);
          if (gate && !gate.needs_view_repair) await ensureMetricRulers(dir, gate, item.id, partId, liveCurrent);
        }
        const selRes = await select(dir, item.id, run, {returnCommitMeta: true});
        return selRes.asset;
      } catch (err) {
        await rollbackCreatedCheckpointsSafely({
          dir,
          run,
          ids: [item.id],
          workspaceLocked: true,
          viewGateId: ['part_views', 'whole_views'].includes(item.stage) ? item.id : '',
          err,
        });
        throw err;
      }
    });
  }
  if (tripoStage) return executeTripoStageForBranch({dir,draftDir,run,stage,partId,partName,current,settings:policy});
  let viewId = samePart && current ? (['part_views','whole_views'].includes(current.stage) ? current.id : current.viewId) : null;
  let buildRefs, coloringDraft;
  if (cmd === 'build' && stage === 'coloring') {
    buildRefs = await references(dir, viewId, partId);
    if (Object.keys(buildRefs).length) coloringDraft = await checkedColoringDraft(draftDir);
  }
  const checkSource = async (source, initialVisited = new Set()) => {
    const failed = await meshSourceIssue(dir,source,policy,initialVisited);
    if (failed && (policy || failed.corruptAudit)) {
      const effPolicy = policy || modelSettings();
      throw Error(qualityMessage(failed,await stageBudget(dir,run,failed.stage,failed.partId,effPolicy)));
    }
  };
  const quality = policy && stages.includes(stage) ? await beforeBuild(dir,run,stage,partId,current,policy,cmd) : undefined;
  if (cmd === 'final') {
    if (!current || ![...allMeshStages,'assembly'].includes(current.stage)) throw Error('Select a completed model before finalizing');
    const source = await checkpoint(dir,current.id);
    await checkSource(source, new Set([randomUUID()]));
    if (expected) verifyJoin(expected,source.components);
    const id = randomUUID(), folder = path.join(dir,id);
    await fs.mkdir(folder);
    try {
      for (const src of [source.fbxPath,source.scriptPath,...source.texturePaths,...source.reviewPaths]) {
        const dest = source.texturePaths.includes(src) ? path.join(folder,'model.fbm') : folder;
        await fs.mkdir(dest,{recursive:true});
        await fs.copyFile(src,path.join(dest,path.basename(src)));
      }
      for (const name of ['model.blend','part_review.json','diagnostics.json','assembly.json',...allRenderAngles.map(v=>`render_${v}.png`)]) {
        try { await fs.copyFile(path.join(dir,current.id,name),path.join(folder,name)); }
        catch (e) { if (e.code !== 'ENOENT') throw e; }
      }
      const {hashes:resources} = await snapshotResources(folder,source.preview);
      return await withWorkspaceCheckpointLock(dir, async () => {
        await verifyCheckpointDependenciesAlive(dir, [current.id, ...(source.components || []).map(c => c.id)]);
        const receipt = await readReceipt(dir,current.id);
        const inspection = await readManifest(draftDir,'last-inspection.json').catch(()=>null);
        const inspectionId = inspection?.checkpointId===current.id && inspection.run===run ? inspection.id : null;
        await save(path.join(folder,'receipt.json'),{...receipt,id,stage:'final',quality:undefined,auditRequired:undefined,qualityProtocol:undefined,evidenceHashes:undefined,parent:current.id,parents:[current.id],inspectionId,
          durationMs: Math.max(0, Date.now() - stepStartedAt),
          createdAt:new Date().toISOString(),createdBy:run,resources,fingerprint:hash('final:'+source.fingerprint)});
        const selRes = await select(dir, id, run, {returnCommitMeta: true});
        return selRes.asset;
      });
    } catch (err) {
      await rollbackCreatedCheckpointsSafely({dir, run, ids: [id], err});
      throw err;
    }
  }
  // A script rebuild starts with an empty Blender scene, not the selected FBX.
  // Never silently substitute procedural paint for a reviewed atlas.
  if (stage === 'material' && samePart && current) {
    if (cmd === 'build' && ['coloring','material','assembly','final'].includes(current.stage)) {
      const prior = await readReceipt(dir,current.id);
      if (Object.keys(prior.resources || {}).some(name => /^T_Albedo_(projected|patch_.*)\.png$/i.test(name))) {
        throw Error('重建会丢失投影上色，请使用 material / Use material on the selected painted FBX. For repainting use coloring.');
      }
    }
    if (partId && (current.stage === 'part_views' || (current.stage === 'clay' && current.viewId))) {
      throw Error('请先完成部件上色 / Use coloring on the approved clay FBX before material.');
    }
  }
  if (!policy && stages.includes(stage)) {
    await verifyStagePrerequisites(dir, run, stage, partId, current, null, cmd);
  }
  const blender = await findBlender();
  if (!blender) throw Error('Configure Blender in Studio settings first. 请先在设置中配置 Blender。');
  const id = randomUUID(), folder = path.join(dir, id);
  const autoMirroredIds = [];
  await fs.mkdir(folder);
  try {
  const file = name => path.join(folder, name);
  const warnings = [];
  if (cmd==='assemble' && !viewId) {
    const whole = progress?.lineage.findLast(s=>s.stage==='whole_views');
    viewId = whole?.id || (branch?.assemblyId && (await readReceipt(dir,branch.assemblyId)).viewId);
    if (!viewId && current?.id && !branch) {
      const base=await readReceipt(dir,current.id);
      viewId=(await resolveEffectiveViews({dir,base},base.partId,base.stage)).whole?.id;
    }
  }
  let refs = {};
  try { refs = buildRefs ?? await references(dir,viewId,partId); } catch (e) { if (viewId) throw e; warnings.push(e.message); }
  const {gate, rulers, snapshotDir: gateSnapshotDir, gateKey} = Object.keys(refs).length
    ? await captureCheckpointViewGateSnapshot({
        dir, viewId, partId, refs, current, checkpointFolder: folder, policy, cmd, stage,
      })
    : {gate: null, rulers: null, snapshotDir: '', gateKey: null};
  const hasGateViews = Boolean(gate?.views && Object.keys(gate.views).length > 0);
  if (gate?.warnings?.length) {
    for (const w of gate.warnings.slice(0, 6)) warnings.push(`ViewGate: ${w}`);
  }
  // Scope only the paint operation. Diagnostics still inspect all available views via view_gate.
  const coloringMode = resolveColoringMode(role, cmd, warnings);
  const include = cmd === 'coloring' && projectionViews ? projectionViews.split(',').map(v => v.trim()) : null;
  if (include?.some(v => v === 'iso' || !Object.hasOwn(refs,v))) throw Error('Use trusted orthographic camera names from refs.json');
  const projectable = Object.fromEntries(Object.entries(refs).flatMap(([v, rawPath]) => {
    if (v === 'iso' || (include && !include.includes(v))) return [];
    if (hasGateViews && !include) {
      const vInfo = gate.views[v];
      if (!vInfo || vInfo.projection !== 'trusted') return [];
      return [[v, vInfo.aligned_path || rawPath]];
    }
    const vInfo = gate?.views?.[v];
    if (include && vInfo?.projection === 'rejected') {
      if (coloringMode !== 'direct') return [];
      throw Error(`Reference view "${v}" was rejected by view gate (${vInfo.reason || 'untrusted'}). Exclude it or use Render-to-Paint.`);
    }
    return [[v, vInfo?.aligned_path || rawPath]];
  }));
  if (cmd === 'coloring' && !Object.keys(projectable).length && (coloringMode === 'direct' || !Object.keys(refs).length)) {
    throw Error('No trusted orthographic references for projection. Supply references or enable Render-to-Paint with existing references.');
  }
  await save(file('refs.json'), refs);
  await save(file('projection.json'), projectable);
  const fbxPath = file('model.fbx');
  let faces, input, components, stageTopology;
  const renderStage = stage === 'assembly' ? (clayDelivery ? 'clay' : 'material') : stage;
  if (cmd === 'assemble') {
    let mirrorOverrides = null;
    if (branch?.partId && Array.isArray(branch?.components) && current?.id && allMeshStages.includes(current.stage)) {
      const currentRec = await readReceipt(dir, current.id);
      await checkSource(currentRec, new Set([id]));
      const bomRec=await resolveEffectiveBom({dir,base:currentRec},current.id);
      const shared=await resolveEffectiveViews({dir,base:currentRec},currentRec.partId,currentRec.stage);
      const activeSharedBase=shared.whole??shared.bom;
      if (bomRec && !activeSharedBase) {
        throw Error('Unable to resolve active BOM shared base for mirror synchronization');
      }
      const mirrorParentId = activeSharedBase?.id || bomRec?.id || null;
      const bomParts = Array.isArray(bomRec?.parts) ? bomRec.parts : [];
      for (const comp of branch.components) {
        if (comp.partId === branch.partId) continue;
        const compRec = await readReceipt(dir, comp.id).catch(() => null);
        let mirrorCarrier = compRec;
        const seenCarrier = new Set();
        while (mirrorCarrier && !mirrorCarrier.mirroredFrom &&
               typeof mirrorCarrier.parent === 'string' && uuid.test(mirrorCarrier.parent) &&
               !seenCarrier.has(mirrorCarrier.id) && seenCarrier.size < MAX_LINEAGE_NODES) {
          seenCarrier.add(mirrorCarrier.id);
          const next = await readReceipt(dir, mirrorCarrier.parent).catch(() => null);
          if (!next || next.partId !== comp.partId || !allMeshStages.includes(next.stage)) break;
          mirrorCarrier = next;
        }
        const oldPrimary = (mirrorCarrier?.mirroredFrom && typeof mirrorCarrier.mirroredFrom === 'string' && uuid.test(mirrorCarrier.mirroredFrom))
          ? await readReceipt(dir, mirrorCarrier.mirroredFrom).catch(() => null)
          : null;
        const bomEntry = bomParts.find(p => p?.id === comp.partId);
        const mirrorsEditedPart = bomRec
          ? (bomEntry?.mirrorOf === branch.partId)
          : (oldPrimary?.partId === branch.partId);
        if (mirrorsEditedPart) {
          const axis = bomEntry?.mirrorAxis || compRec?.mirrorAxis || mirrorCarrier?.mirrorAxis || 'x';
          const synced = await mirrorPartCheckpoint({
            dir, run, sourceId: current.id, partId: comp.partId,
            partName: bomEntry?.name || comp.partName || comp.partId,
            parentId: mirrorParentId, axis, policy,
          });
          autoMirroredIds.push(synced.id);
          (mirrorOverrides ??= Object.create(null))[comp.partId] = synced.id;
        }
      }
    }
    const config = await assemblyConfig({draftDir,branch,current,name:arg,lineage:progress?.lineage,load:key=>checkpoint(dir,key),expected,mirrorOverrides});
    components = config.components;
    await checkSource({stage:'assembly',components}, new Set([id]));
    await save(file('assembly-inputs.json'),{parts:config.parts});
    await execute(blender,['--background','--factory-startup','--disable-autoexec','--python-exit-code','1',
      '--python',path.join(root,'agent_assembly.py'),'--',file('assembly-inputs.json'),folder]);
    const report = await load(file('assembly.json'));
    faces = report.faces;
    stageTopology = report.topology;
    warnings.push(...report.warnings);
    await fs.writeFile(file('build.py'),'# Assembly recipe: use the assemble command with these verified component IDs.\nPARTS = '+JSON.stringify(components)+'\n');
    input = fbxPath;
  } else if (cmd === 'build') {
    // Execute exactly the bytes inspected by the coloring guard.
    if (coloringDraft) await fs.writeFile(file('build.py'), coloringDraft);
    else await fs.copyFile(path.join(draftDir, 'build.py'), file('build.py'));
    const result=await buildGeneratedMesh({dir,projectDir:workspaceProject(dir),
      workspace:host.workspace,revalidate:host.revalidate,clayDelivery,
      scriptPath:file('build.py'),blender,signal:host.signal,python:(await findVisionPython()).python});
    checkFBX(result.files['model.fbx']);
    for (const [name,bytes] of Object.entries(result.files)) await fs.writeFile(file(name),bytes,{flag:'wx'});
    faces=result.topology.faces;
    stageTopology = result.topology;
    if (!faces) throw Error('The script produced no mesh faces');
    input = fbxPath;
  } else {
    if (!current) throw Error('Build a mesh first');
    const source = await checkpoint(dir, current.id);
    if (!source.fbxPath) throw Error('Build a component mesh first');
    await fs.copyFile(source.scriptPath, file('build.py'));
    faces = source.faces;
    stageTopology = source.topologyStats;
    // Paint/material passes retain the assembly; a fresh build does not.
    components = source.components;
    input = source.fbxPath;
  }
  const mode = {build:'render_stage',assemble:'render_stage',coloring:'apply_coloring',material:'apply_material'}[cmd];
  const targets = cmd === 'coloring' && arg ? arg.split(',').map(s => s.trim()).filter(Boolean) : null;
  if (targets && !targets.length) throw Error('Specify exact target names');
  const views = [...new Set(['front','iso','iso_back','underside',...Object.keys(refs)])];
  let renders = {}, score = null, missing = null, projection, review, flatExtrusionVeto = false;
  let referenceHullVeto = false, waiverEvidence, claySubscores;
  const coloringDiagnostics = {};
  const projectionFile = cmd === 'coloring'
    ? await prepareColoringProjection({dir, folder, current, input, projectable, blender, warnings, gate, refs, coloringMode,generateImage:host.generateImage})
    : file('projection.json');
  const reviewHashes = {};
  try {
    await execute(blender, ['--background','--factory-startup','--disable-autoexec','--python-exit-code','1',
      '--python',path.join(root,'lookdev_pipeline.py'),'--','--mode',mode,'--fbx',input,'--stage',renderStage,
      '--ref_views_json',projectionFile,'--views',views.join(','),'--out_dir',folder,
      '--out_fbx',fbxPath,'--resolution',auditResolution(),'--samples','12','--agent_snapshot',
      ...(cmd==='material' && host.materialSettings ? ['--agent_material',JSON.stringify(host.materialSettings)] : []),
      '--tex_size',!targets && faces > 8000 ? '4096' : '2048',
      ...(targets ? ['--agent_parts',JSON.stringify(targets)] : [])]);
    ({rendered_views:renders,projection} = await load(file('blender_render_manifest.json')));
  } catch (e) {
    if (cmd !== 'build') throw e;
    warnings.push(`Render: ${e.message}`);
  }
  // Extract true 3D raycast surface evidence (IDs, normals, depth) BEFORE diagnostics
  // so clay scoring couples directly to real 3D geometry rather than 2D grayscale shading alone.
  try {
    review = await inspectParts({folder,fbxPath,stage:renderStage,refs,blender});
    for (const name of review.boards) reviewHashes[name] = hash(await fs.readFile(file(name)));
  } catch (e) { warnings.push(`Part inspection unavailable: ${e.message}`); }
  const topologyStats = await meshTopology(folder,stageTopology,policy,warnings);
  faces = topologyStats?.faces ?? faces;
  if (Object.keys(refs).length && Object.keys(renders).length) {
    try {
      await save(file('renders.json'), Object.fromEntries(Object.entries(renders).filter(([v]) => refs[v])));
      const geoDir = path.join(folder, 'geometry');
      const hasGeo = await fs.stat(path.join(geoDir, 'parts.json')).then(() => true).catch(() => false);
      const rulersJson = rulers?.rulersPath || rulers?.paths?.rulers_json || '';
      await execute(await findVisionPython(), [path.join(root,'agent_diagnostics.py'),'--refs',file('refs.json'),
        '--renders',file('renders.json'),'--stage',renderStage,'--out-dir',folder,
        ...(hasGeo ? ['--geometry-dir', geoDir] : []),
        ...(await isFile(file('coloring_coverage.json')) ? ['--coverage-json', file('coloring_coverage.json')] : []),
        ...(hasGateViews && gate?.gatePath ? ['--view-gate', gate.gatePath] : []),
        ...(rulersJson ? ['--rulers-json', rulersJson] : []),
        ...(refs.iso ? ['--held-out','iso'] : [])]);
      const report = await load(file('diagnostics.json'));
      score = report.score;
      flatExtrusionVeto = report.flat_extrusion_veto === true;
      referenceHullVeto = report.reference_hull_veto === true;
      if (stage === 'coloring') Object.assign(coloringDiagnostics, {
        coloringVeto: report.coloring_veto === true,
        coloringVetoReasons: report.coloring_veto_reasons,
        coloringV2Metrics: report.coloring_v2_metrics,
      });
      if (report.waiver_evidence && typeof report.waiver_evidence === 'object') waiverEvidence = report.waiver_evidence;
      if (renderStage === 'clay' && Array.isArray(report.details)) {
        const fits = report.details.map(d => d?.geometry_fit_pct).filter(Number.isFinite);
        const s3d = report.details.map(d => d?.true_3d_structure_pct).filter(Number.isFinite);
        if (fits.length || s3d.length) {
          claySubscores = {
            ...(fits.length ? {geometryFitPct: Math.round((fits.reduce((a,b)=>a+b,0)/fits.length)*10)/10} : {}),
            ...(s3d.length ? {true3dStructurePct: Math.round((s3d.reduce((a,b)=>a+b,0)/s3d.length)*10)/10} : {}),
          };
        }
      }
      if (report.local_board_path) reviewHashes['local_comparison.png'] = hash(await fs.readFile(file('local_comparison.png')));
      const errors = report.details.map(x => x.missing_edge_pct).filter(Number.isFinite);
      if (errors.length) missing = Math.max(...errors);
      warnings.push(...report.warnings);
    } catch (e) { warnings.push(`Diagnostics: ${e.message}`); }
  } else warnings.push('No matching references: inspect renders manually. No numeric score.');
  const qualityProtocol = stage === 'coloring' ? 3 : 2;
  if (gateSnapshotDir && stage !== 'coloring') {
    await removeDirSafe(gateSnapshotDir).catch(() => {});
  }
  const bytes = await fs.readFile(fbxPath);
  checkFBX(bytes);
  const content = renders.iso ? await Promise.all(Object.values(renders).map(pixels)) : [await fs.readFile(file('build.py'))];
  const fingerprint = hash(Buffer.concat([Buffer.from(stage), ...content]));
  const {hashes:resources} = await snapshotResources(folder, Boolean(renders.iso));
  const evidenceHashes = stages.includes(stage) ? ((await snapshotEvidenceHashes(folder, qualityProtocol)) || {}) : undefined;
  const auditRequired = Boolean(policy && stages.includes(stage) && renders.iso);
  const parent = retryJob ? progress.asset.parent : cmd === 'assemble' ? (branch ? current.id : components[0].id) : (samePart || !current?.partId ? current?.id || null : null);
  if (quality) {
    Object.assign(quality, coloringDiagnostics);
    const hardVeto = flatExtrusionVeto || referenceHullVeto || coloringDiagnostics.coloringVeto === true;
    quality.passed = !hardVeto && !auditRequired && Number.isFinite(score) && score >= quality.target && score <= 100;
    if (auditRequired) quality.auditRequired = true;
    if (flatExtrusionVeto) quality.flatExtrusionVeto = true;
    if (referenceHullVeto) quality.referenceHullVeto = true;
    if (waiverEvidence) quality.waiverEvidence = waiverEvidence;
    if (claySubscores) quality.claySubscores = claySubscores;
    if (!hardVeto && Number.isFinite(score) && score > (quality.bestScore ?? -Infinity)) Object.assign(quality,{bestId:id,bestScore:score});
    if (hardVeto || !Number.isFinite(score) || score < quality.target) {
      warnings.push(qualityMessage({stage,partId,score,flatExtrusionVeto,referenceHullVeto,...coloringDiagnostics},quality));
    }
  }
  const parents = [...new Set([parent,...(components || []).map(c=>c.id)].filter(Boolean))];
  return await withWorkspaceCheckpointLock(dir, async () => {
    await verifyCheckpointDependenciesAlive(dir, [...parents, viewId].filter(Boolean));
    await save(file('receipt.json'), {id,parent,parents,partId,partName:partId ? partName : '',components,viewId,
      durationMs: Math.max(0, Date.now() - stepStartedAt),
      ...(gateKey ? {gateKey} : {}),
      stage,faces,topologyStats,score,quality,...coloringDiagnostics,
      ...(cmd==='material' && host.materialSettings && {materialSettings:host.materialSettings}),
      ...(stages.includes(stage) ? {qualityProtocol, ...(auditRequired ? {auditRequired: true} : {})} : {}),
      ...(evidenceHashes ? {evidenceHashes} : {}),
      missing,warnings,resources,review,reviewHashes,projection,createdBy:run,
      ...(referenceHullVeto ? {referenceHullVeto: true} : {}),
      preview:Boolean(renders.iso), sha256:hash(bytes), fingerprint, createdAt:new Date().toISOString()});
    return (await select(dir, id, run, {returnCommitMeta: true})).asset;
  });
  } catch (err) {
    await rollbackCreatedCheckpointsSafely({dir, run, ids: [id, ...autoMirroredIds], err});
    throw err;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  agentCommand(process.env.MORPHOGEM_AGENT_DIR, process.env.MORPHOGEM_AGENT_RUN, ...process.argv.slice(2))
    .then(data => console.log(JSON.stringify(data))).catch(e => { console.error(e instanceof TripoPausedError ? e.code + ' ' + e.message : e.message); process.exitCode = 1; });
}
