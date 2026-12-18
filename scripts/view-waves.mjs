import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {atomicWrite, findVisionPython} from '../server-blender.mjs';
import {getNode, nodeStatus} from '../public/node-graph.mjs';
import {viewBatch} from '../public/style-prompts.mjs';
import {inspectImage} from '../public/mgem-project.mjs';
import {register2DOutputs} from './node-graph-cli.mjs';
import {alignJob, checkProjection, planBananaJobs} from './banana-generation.mjs';
import {boundedTasks,resourceGate} from './task-pool.mjs';
import {imageRouteError} from './image-route.mjs';

const hash = data => createHash('sha256').update(data).digest('hex');
const groups = [['design','front'], ['left','side','top'], ['right','back','bottom']];

export function canScheduleImages(graph, ids) {
  const nodes = ids.map(id => getNode(graph,id));
  if (!nodes.length || nodes.some(n => !n || nodeStatus(graph,n.id).state !== 'dirty')) return false;
  if (nodes.some(n => n.type === 'part_design' && graph.edges.some(e => e.toNode === n.id && ids.includes(e.fromNode)))) return false;
  return nodes.length > 1 || nodes.some(n => n.type !== 'part_design' && viewBatch(graph,n).generate.length > 1);
}

async function candidate(file) {
  const st = await fs.lstat(file);
  if (!st.isFile() || st.size > 25*1024*1024) throw Error('Invalid generated image');
  const bytes = await fs.readFile(file);
  const {width,height} = await inspectImage(bytes);
  if (width*height > 40000000 || Math.min(width,height)<8) throw Error('Invalid generated dimensions');
  return bytes;
}

async function loadReceipt(file, key) {
  try {
    const meta = JSON.parse(await fs.readFile(file,'utf8'));
    if (meta.key !== key) return null;
    const data = await candidate(`${file}.png`);
    if (hash(data) === meta.sha) return data;
  } catch { /* Missing/incomplete receipts cannot be used as a successful result. */ }
  return null;
}

// Child conversations see a private directory and numbered copies only. They
// produce a single raw image, never a registration config or a project file.
export async function runViewWaves({graph, ids, stage, projectPath, projectDir, original, dispatchId, task,
    manifest, limits, imageLimit, model, signal, assertCurrent, progress, render, en=false}) {
  const jobs = planBananaJobs(graph,ids,manifest,stage);
  const work = path.join(projectDir,'work');
  const root = path.join(work,`waves_${dispatchId}`);
  const cache = path.join(work,'view-pending');
  const python = await findVisionPython();
  const total = jobs.reduce((a,j)=>a+j.batch.generate.length,0);
  let done=0, reused=0, peak=0, running=0;
  const receipts = new Map();
  const cachedNames=limits.resume ? await fs.readdir(cache).catch(()=>[]) : [];
  const sessionIds = [];
  let unsafeToSwitch = false;
  const ctx = {signal,assertCurrent};
  const check = () => {assertCurrent(); signal?.throwIfAborted();};
  await fs.mkdir(root,{recursive:true});
  const inputs = await fs.realpath(path.join(work,'graph_inputs'));
  // Keep separate receipts for genuinely different prompts, without losing old
  // installations' name-only receipts. Never relax the fingerprint check.
  async function lookup(name, fingerprint) {
    const file = path.join(cache,`${name}-${fingerprint}.json`);
    if (limits.resume) {
      for (const record of [file,path.join(cache,`${name}.json`)]) {
        const data = await loadReceipt(record,fingerprint);
        if (data) return {file:record,data};
      }
    }
    return {file,data:null};
  }
  const makeKey = (job,angle,creative,hashes) => hash(JSON.stringify([manifest.projectId,job.node.id,angle,creative,hashes,model,job.node.params.resolution]));
  async function legacyTop(job) {
    // Older releases sometimes included the left image in the simultaneously
    // scheduled top prompt, depending on which worker finished first.
    const leftRefs=job.refs('left');
    const leftHashes=await Promise.all([...leftRefs.keys()].map(async f=>hash(await fs.readFile(f))));
    const leftKey=makeKey(job,'left',job.prompt('left',leftRefs,task),leftHashes);
    const left=await lookup(`${job.node.id}_left`,leftKey);
    if (!left.data) return null;
    const side=Symbol('verified left');
    const topRefs=job.refs('top',side);
    const topHashes=await Promise.all([...topRefs.keys()].map(async f=>hash(f===side ? left.data : await fs.readFile(f))));
    return lookup(`${job.node.id}_top`,makeKey(job,'top',job.prompt('top',topRefs,task),topHashes));
  }
  async function runAngle({job,angle}, cacheOnly=false) {
    check();
    if (job.generated[angle]) return;
    const id = job.node.id;
    const name = `${id}_${angle}`;
    const dir = path.join(root,name);
    const output = path.join(dir,'candidate.png');
    const parallelTop = angle === 'top' && job.batch.generate.includes('left');
    const refs = job.refs(angle,parallelTop ? null : undefined);
    const creative = job.prompt(angle,refs,task);
    const images = [], hashes = [], inputsToCopy = [];
    for (const [src,role] of refs) {
      const real = await fs.realpath(src);
      if (path.dirname(real) !== inputs && !Object.values(job.generated).includes(real)) throw Error('Invalid cross-branch reference');
      const data = await fs.readFile(real);
      const file = `input_${images.length+1}${path.extname(real)}`;
      if (!cacheOnly) inputsToCopy.push({file,data});
      images.push(`${file}: ${role}`);
      hashes.push(hash(data));
    }
    const fingerprint = makeKey(job,angle,creative,hashes);
    let match=await lookup(name,fingerprint);
    if (parallelTop && limits.resume && !match.data) {
      const alternate=await legacyTop(job);
      if (alternate?.data) match=alternate;
    }
    const {file:receipt,data:cached}=match;
    if (cacheOnly && !cached) return;
    await fs.mkdir(dir);
    receipts.set(name,receipt);
    if (cached) {
      await atomicWrite(output,cached);
      reused++;
    } else {
      for (const input of inputsToCopy) await fs.writeFile(path.join(dir,input.file),input.data);
      const instruction = en
        ? 'Generate ONLY one image of the requested angle via the native image-generator. Read the local numbered inputs in order. Copy the image to candidate.png in your current directory. No other angles, second attempts, manual handoffs, external providers, project edits, registration, scoring or dispatch. On explicit HTTP 503 before output return exactly MORPHOGEM_IMAGE_HTTP_503.'
        : '只用内置 image-generator，按编号读本目录参考图，仅生成指定方向的单张图，立刻复制到当前目录 candidate.png。严禁二次精修、生成其他角度、手工转交、外部通道、读写工程、注册、打分或继续派发。未出图前明确发生 HTTP 503 则只返回 MORPHOGEM_IMAGE_HTTP_503。';
      const prompt = [instruction,...images,creative,`image-generator filename stem: ${id}_raw_${angle}`,`ONLY: ${angle} → candidate.png`].join('\n');
      progress(`${name} · ${done}/${total} · ${en?'generating':'生成中'}`);
      check();
      let turn;
      peak=Math.max(peak,++running);
      try { turn=await render({dir,prompt,angle,id,output,...ctx}); }
      catch (error) { turn={error}; }
      finally { running--; }
      check();
      if (turn?.conversationId) sessionIds.push({id,angle,conversationId:turn.conversationId});
      const text=String(turn?.error?.message || turn?.response || '').trim();
      if (/waiting_user_flow|\bflow-[\da-f]{6,}\b|Flow\s*协同队列/i.test(text)) throw imageRouteError('IMAGE_HANDOFF',en);
      const data = await candidate(output).catch(err => {if (err.code==='ENOENT') return null; throw err;});
      if (!data) {
        if (/MORPHOGEM_IMAGE_HTTP_503|HTTP\s*503\b|no capacity available/i.test(text)) {
          const err = imageRouteError('IMAGE_CAPACITY',en);
          err.explicit503 = text === 'MORPHOGEM_IMAGE_HTTP_503' && !turn?.error;
          if (!err.explicit503) unsafeToSwitch = true;
          throw err;
        }
        throw turn?.error || imageRouteError('IMAGE_MISSING',en);
      }
      const prior = angle === 'design' ? job.node.data.image : job.node.data.views?.[angle];
      if (prior?.sha256 === hash(data)) throw imageRouteError('IMAGE_MISSING',en);
      if (limits.resume) {
        await atomicWrite(`${receipt}.png`,data);
        await atomicWrite(receipt,JSON.stringify({key:fingerprint,sha:hash(data)}));
      }
    }
    job.generated[angle]=await fs.realpath(output);
    progress(`${name} · ${++done}/${total} · ${cached ? 'resumed' : '✓'}`);
  }
  // Discover all usable checkpoints before any paid work starts. Fast workers or
  // a provider outage must not make the displayed cache count order-dependent.
  if (limits.resume) {
    for (const group of groups) {
      const wave=jobs.flatMap(job=>{
        const keys=job.batch.generate;
        if (keys.includes('front') && group!==groups[0] && !job.generated.front) return [];
        if (group===groups[2] && groups[1].some(k=>keys.includes(k) && !job.generated[k])) return [];
        return group.filter(angle=>keys.includes(angle) &&
          (cachedNames.includes(`${job.node.id}_${angle}.json`) ||
           cachedNames.some(name=>name.startsWith(`${job.node.id}_${angle}-`)))).map(angle=>({job,angle}));
      });
      await boundedTasks(wave,limits.local,subtask=>runAngle(subtask,true),check);
    }
  }
  // Dependencies are per part, not global barriers. A stalled left view blocks
  // that part's dependent angles only. Never repeat an uncertain submission.
  const imageSlot=resourceGate(imageLimit), localSlot=resourceGate(limits.local);
  const failed=[];
  let fatal=null, consecutiveStalls=0;
  async function processPart(job) {
    for (const group of groups) {
      if (fatal) return;
      check();
      const wave=group.filter(k=>job.batch.generate.includes(k));
      let blocked=false;
      await Promise.all(wave.map(angle=>imageSlot(async()=>{
        if (fatal) return;
        try {
          await runAngle({job,angle});
          consecutiveStalls=0;
        } catch (err) {
          if (!err.explicit503) unsafeToSwitch=true;
          if (limits.resume && ['IMAGE_STALLED','IMAGE_MISSING'].includes(err.code)) {
            blocked=true;
            failed.push({target:`${job.node.id}/${angle}`,error:err});
            progress(`${job.node.id}/${angle} · ${en?'deferred, never retried':'已暂缓，不重复提交'}`);
            // Stop feeding a provider-wide outage. Drain work already in flight.
            if (++consecutiveStalls>=2) fatal ??= err;
          } else fatal ??= err;
        }
      })));
      if (blocked || fatal) return;
      if (group.includes('left') && job.batch.generate.some(k=>groups[2].includes(k)) && (job.generated.left || job.generated.side || job.generated.top)) {
        await localSlot(async()=>{
          if (fatal) return;
          check();
          const report=await checkProjection(python,job,signal);
          await atomicWrite(path.join(root,`${job.node.id}_preflight.json`),JSON.stringify(report));
          if (!report.ok) {
            for (const k of report.invalid) {
              const receipt=receipts.get(`${job.node.id}_${k}`);
              if (receipt) await fs.rm(receipt,{force:true});
            }
            throw Error(`${job.node.id} · ${en?'geometry preflight failed':'几何预检未通过'}: ${report.invalid.join(', ')}`);
          }
          progress(`${job.node.id} · ${en?'geometry preflight':'几何预检'} ✓`);
        });
      }
    }
  }
  await Promise.allSettled(jobs.map(job=>processPart(job).catch(err=>{fatal ??= err;})));
  check();
  const err=fatal || failed[0]?.error;
  if (err) {
    err.hadOutput=done>0;
    if (failed.length) {
      err.target=failed.map(f=>f.target).join(', ');
      err.message+=en ? ` ${done}/${total} cached. Use Resume image batch.` : ` 已缓存 ${done}/${total} 张，请用「按上次任务续跑」。`;
    }
    if (unsafeToSwitch) err.explicit503=false;
    throw err;
  }
  const items=await boundedTasks(jobs,limits.local,async job=>{
    const dir=path.join(root,job.node.id);
    await fs.mkdir(dir,{recursive:true});
    return alignJob(job,dir,python,signal,'agy / isolated generation');
  },check);
  check();
  await register2DOutputs(projectPath,projectPath,original,items,root,check);
  for (const r of receipts.values()) for (const f of [r,`${r}.png`]) await fs.rm(f,{force:true}).catch(()=>{});
  return {count:done,reused,peak,sessionIds};
}
