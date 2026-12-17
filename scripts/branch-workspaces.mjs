import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual as same} from 'node:util';
import {checkFBX, unpackProject, unzip, zipStoreBytes} from '../public/mgem-project.mjs';
import {
  collectReferencedGraphPaths, effectiveThresholdForStage, frontPhase, frontSignature, getNode,
  getViewKeysForNode, incomingEdges, nodeInputStamp, resolveDownstreamScorerNode, resolveUpstreamMeshNode,
  scorerPassed, splitAuditFresh, viewsAuditFresh, validateNodeGraph,
  resolveUpstreamViewsNode, resolveNumericHeadBodyRatio, resolveGraphHeadBodyRatio, defaultPlacementForPartName,
} from '../public/node-graph.mjs';
import {atomicWrite} from '../server-blender.mjs';
import {commitProject} from './audit-artifacts.mjs';
import {advanceApprovedStage, applyBlenderStageRegistration, invalidateStageCompletion} from './node-graph-cli.mjs';
import {finishRepair} from './repair-history.mjs';

const hash = data => createHash('sha256').update(data).digest('hex');
const validScore = n => Number.isFinite(n) && n >= 0 && n <= 100;
function requireValid(ok, reason) {
  if (!ok) throw Error(`Branch / 分支校验失败: ${reason}`);
}

function plan(graph, stage, ids) {
  const owners = new Set();
  const jobs = ids.map(id => {
    const target = getNode(graph, id);
    const allowed = stage === 'scoring' ? ['part_design','balance_views','part_views','model_scorer'] : ['blender_model'];
    requireValid(allowed.includes(target?.type), `invalid ${stage} target ${id}`);
    const model = target.type === 'model_scorer' ? resolveUpstreamMeshNode(graph,id) :
      target.type === 'blender_model' ? target : null;
    const scorer = model && resolveDownstreamScorerNode(graph,model.id);
    if (model || target.type === 'model_scorer') {
      requireValid(model?.type === 'blender_model' && (stage !== 'scoring' || scorer === target) &&
        graph.edges.filter(e => e.fromNode === model.id && getNode(graph,e.toNode)?.type === 'model_scorer').length <= 1 &&
        (!scorer || (incomingEdges(graph,scorer.id,'mesh').length === 1 && resolveUpstreamMeshNode(graph,scorer.id) === model)),
        `ambiguous model/scorer ${id}`);
      if (stage !== 'scoring') {
        requireValid((stage === 'clay' ? ['clay'] : ['coloring','material']).includes(model.params.stage) &&
          /^[\p{L}\p{N}_.-]+$/u.test(id), `invalid model stage or id ${id}`);
      }
    }
    const nodes = model ? [model,scorer].filter(Boolean) : [target];
    for (const n of nodes) {
      requireValid(!owners.has(n.id), `overlapping target ${n.id}`);
      owners.add(n.id);
    }
    return {id, nodes, model, scorer};
  });
  for (const job of jobs) {
    const inputs = new Set();
    const pending = job.nodes.map(n => n.id);
    while (pending.length) {
      for (const {fromNode} of incomingEdges(graph,pending.pop())) {
        if (inputs.has(fromNode) || job.nodes.some(n => n.id === fromNode)) continue;
        requireValid(!owners.has(fromNode), `dependent targets ${fromNode} / ${job.id}`);
        inputs.add(fromNode);
        pending.push(fromNode);
      }
    }
    job.inputs = inputs;
  }
  if (stage === 'clay') requireValid(new Set(ids.map(id => id.toLowerCase())).size === ids.length, 'build script path conflict');
  return jobs;
}

// Reconstruct the allowed transition on a private graph. Never spread a worker's
// node, params, placements, graph, or document manifest into the parent.
function review2D(graph, node, output) {
  const data = node.data;
  const front = ['audit','repair'].includes(frontPhase(graph,node));
  const split = node.type === 'part_design';
  const key = front ? 'frontAudit' : split ? 'splitAudit' : 'viewsAudit';
  const history = `${key}History`;
  const audit = key === 'viewsAudit' ? output[history]?.at(-1) : output[key];
  const old = [data[key], ...(data[history] || [])];
  requireValid(Number.isFinite(Date.parse(audit?.evaluatedAt)) && typeof audit.passed === 'boolean' &&
    !old.some(a => a && Date.parse(a.evaluatedAt) >= Date.parse(audit.evaluatedAt)), `stale ${key}`);
  data[key] = audit;
  if (front) {
    requireValid(audit.signature === frontSignature(graph,node) && (!audit.passed ||
      (audit.version === 2 && audit.checks?.regions && frontPhase(graph,node) === 'locked')), 'front signature or evidence');
    data.confirmed = false;
    data.viewsAudit = null;
    delete data.frontBaseline;
    if (getViewKeysForNode(node).every(k => data.views[k]?.sha256)) data.completedStamp = nodeInputStamp(graph,node.id);
    return;
  }
  const param = Number(split ? node.params.splitThreshold : node.params.viewsThreshold);
  const threshold = Number.isFinite(param) ? Math.max(60, Math.min(98,param)) : 85;
  const veto = split ? audit.hasFatalDefect || audit.hasHallucinatedBase || audit.bomOverGrouped : audit.hasFatalMisalignment;
  requireValid(validScore(audit.score) && audit.threshold === threshold && audit.passed === (audit.score >= threshold && !veto) &&
    (split ? splitAuditFresh(node,graph) && audit.revisionId === (data.selectedRevisionId || '') :
      getViewKeysForNode(node).every(k => data.views?.[k]?.sha256) && viewsAuditFresh(node,graph)), `invalid ${key} inputs or threshold`);
  const entry = split ? Object.fromEntries(['score','threshold','passed','revisionId','bomOverGrouped','hasHallucinatedBase',
    'summary','boardImage','evaluatedAt'].filter(k => k in audit).map(k => [k,audit[k]])) : audit;
  data[history] = [...(data[history] || []),entry].slice(-8);
  if (!split) finishRepair(graph,node,audit);
}

async function review3D(graph, model, scorer, output) {
  const stage = model.params.stage;
  const d = scorer.data;
  const threshold = effectiveThresholdForStage(scorer,stage);
  const audit = output.aiAudit;
  requireValid(model.data.candidates?.length && validScore(output.currentScore) && output.evaluatedStage === stage &&
    output.targetUsed === threshold && output.completedStamp === nodeInputStamp(graph,scorer.id), 'invalid score inputs or threshold');
  if (output.iteration === d.iteration) {
    // Only a pending, input-bound quantitative board may be reviewed without re-rendering.
    requireValid(d.auditRequired && !d.aiAudit && d.boardImage?.path && d.metrics?.view_scores && audit, 'stale scoring iteration');
  } else {
    const entry = output.history?.at(-1);
    requireValid(entry && output.iteration === (d.iteration || 0) + 1 && Number.isFinite(Date.parse(entry.createdAt)) &&
      !d.history?.some(h => h.iteration >= output.iteration || Date.parse(h.createdAt) > Date.parse(entry.createdAt)), 'invalid scoring iteration');
    await applyBlenderStageRegistration({nodeGraph:graph}, new Map(), [{nodeId:model.id,stage,scoreReport:{
      score:output.currentScore, passed:entry.passed, requireVisualAudit:output.auditRequired,
      metrics:output.metrics, defects:output.defects, surfaceDefects:output.surfaceDefects,
    }}]);
    const last = d.history.at(-1);
    last.boardImage = d.boardImage = output.boardImage;
    last.createdAt = model.data.stageHistory[stage].updatedAt = entry.createdAt;
  }
  if (audit) {
    requireValid(audit.iteration === d.iteration && audit.evaluatedStage === stage && typeof audit.passedVerdict === 'boolean', 'stale visual verdict');
    d.aiAudit = audit;
    if (audit.passedVerdict && d.auditRequired) advanceApprovedStage(graph,model,scorer,stage);
    if (!audit.passedVerdict) {
      d.passed = d.allStagesPassed = false;
      invalidateStageCompletion(model,stage);
      model.params.stage = stage;
    }
  }
  requireValid(!d.auditRequired || audit, 'missing visual verdict');
  return {scorerNodeId:scorer.id, stage, score:d.currentScore, target_score:threshold, passed:scorerPassed(scorer,graph),
    metrics:d.metrics, defects:d.defects, surface_defects:d.surfaceDefects};
}

async function verify(base, job, stage, nodes, files) {
  const graph = structuredClone(base.nodeGraph);
  const expected = job.nodes.map(n => getNode(graph,n.id));
  const [target,scorer] = expected;
  const output = nodes[0]?.data;
  let score;
  if (!job.model) review2D(graph,target,output);
  else if (stage === 'scoring') score = await review3D(graph,target,scorer,nodes[1].data);
  else {
    const [mesh] = output.candidates || [];
    requireValid(output.candidates?.length === 1 && mesh?.id && mesh.id === output.selectedId &&
      !base.files.has(mesh.path) && files.has(mesh.path), 'missing new mesh');
    checkFBX(files.get(mesh.path));
    target.data.candidates = output.candidates;
    target.data.selectedId = mesh.id;
    if (typeof output.builderScript === 'string') target.data.builderScript = output.builderScript;
    invalidateStageCompletion(target,target.params.stage);
    target.data.completedStamp = nodeInputStamp(graph,target.id);
    if (scorer) scorer.data.allStagesPassed = false;
  }
  requireValid(same(expected,nodes), `unexpected node change or threshold ${job.id}`);
  const docs = new Map();
  for (const name of collectReferencedGraphPaths({nodes:expected})) {
    if (base.files.has(name)) continue;
    const bytes = files.get(name);
    requireValid(name.startsWith('documents/node-graph/') && bytes?.length, `missing document ${name}`);
    docs.set(name,bytes);
  }
  function checkRefs(value) {
    if (!value || typeof value !== 'object') return;
    if (typeof value.path === 'string' && (docs.has(value.path) || value.path.startsWith('documents/'))) {
      const digest = base.hashes.get(value.path) || (docs.has(value.path) && hash(docs.get(value.path)));
      requireValid(digest && value.sha256 === digest, `document hash ${value.path}`);
    }
    for (const v of Object.values(value)) checkRefs(v);
  }
  checkRefs(expected);
  for (const id of job.inputs) checkRefs(getNode(graph,id)?.data);
  return {nodes:expected,docs,score};
}

async function readScript(file) {
  try {
    requireValid((await fs.lstat(file)).isFile(), 'invalid build script');
    return await fs.readFile(file);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    return null;
  }
}

export async function runBranchWorkspaces({original,projectPath,projectDir,dispatchId,stage,ids,limit=1,resume=false,
  assertCurrent=()=>{},progress=()=>{},cacheContext='',runChild}) {
  await assertCurrent();
  requireValid(['scoring','clay','uv_coloring'].includes(stage) && Array.isArray(ids) && ids.length &&
    Number.isInteger(limit) && limit > 0, 'invalid request');
  const {project,files} = await unpackProject(original);
  const base = {nodeGraph:project.nodeGraph,files,hashes:new Map(project.documents.map(d => [d.path,d.sha256]))};
  const jobs = plan(base.nodeGraph,stage,ids);
  const work = path.join(projectDir,'work');
  const root = path.join(work,'branch-workspaces');
  await fs.mkdir(root,{recursive:true});
  // Saving an unchanged canvas rewrites archive timestamps. Content hashes,
  // graph policy and settings identify reusable results, not ZIP metadata.
  const fingerprint = hash(JSON.stringify([project.id, project.targetHeight, project.nodeGraph, project.placements,
    [...base.hashes].sort(([a],[b])=>a.localeCompare(b))]));
  const results = [];
  let next = 0, failure;

  async function execute(job) {
    const {id} = job;
    const filename = stage === 'clay' ? `${id}_clay_build.py` : null;
    const dest = filename && path.join(work,filename);
    const seed = dest && await readScript(dest);
    const key = hash(JSON.stringify([fingerprint,stage,id,cacheContext,seed && hash(seed)]));
    const cache = path.join(root,`${key}.zip`);
    // Persist only validated deltas, not full project copies or a child's work tree.
    if (resume) {
      try {
        const entries = await unzip(await fs.readFile(cache));
        const meta = JSON.parse(Buffer.from(entries['branch.json']).toString());
        requireValid(meta.key === key && meta.scriptHash === (entries.script ? hash(entries.script) : null), 'cache mismatch');
        const result = await verify(base,job,stage,meta.nodes,new Map(Object.entries(entries)));
        return {...result,summary:meta.summary,script:entries.script,dest,seed,cache,reused:true};
      } catch { /* Missing/corrupt/stale: regenerate from the immutable original. */ }
    }
    const directory = await fs.mkdtemp(path.join(root,`${hash(String(dispatchId)).slice(0,8)}-`));
    try {
      const file = path.join(directory,'branch.mgem');
      const local = path.join(directory,'work');
      await fs.mkdir(local);
      if (seed) await fs.writeFile(path.join(local,filename),seed);
      const scored = job.scorer?.data;
      if (stage !== 'scoring' && scored?.boardImage?.path && files.has(scored.boardImage.path) &&
          scored.evaluatedStage === job.model.params.stage && /^[a-zA-Z0-9_-]+$/.test(job.scorer.id)) {
        const output = path.join(local,`score_${job.scorer.id}`,`render_${scored.evaluatedStage}`);
        await fs.mkdir(output,{recursive:true});
        await fs.writeFile(path.join(output,`${scored.evaluatedStage}_audit_board.png`),files.get(scored.boardImage.path));
      }
      await fs.writeFile(file,original);
      await assertCurrent();
      if (failure) throw failure;
      await progress(`${id}: started / 开始处理`);
      const response = await runChild({id,directory,path:file});
      await assertCurrent();
      const child = await unpackProject(await fs.readFile(file));
      const graph = child.project.nodeGraph;
      requireValid(child.project.id === project.id && child.project.targetHeight === project.targetHeight &&
        same(graph.edges,base.nodeGraph.edges) && same(graph.proportionSpec,base.nodeGraph.proportionSpec) &&
        [...job.inputs].every(i => same(getNode(graph,i),getNode(base.nodeGraph,i))), `changed inputs ${id}`);
      for (const doc of child.project.documents) {
        requireValid(!base.hashes.has(doc.path) || base.hashes.get(doc.path) === doc.sha256, `document conflict ${doc.path}`);
      }
      const result = await verify(base,job,stage,job.nodes.map(n => getNode(graph,n.id)),child.files);
      requireValid((await fs.lstat(local)).isDirectory(), 'invalid child work directory');
      const script = filename && await readScript(path.join(local,filename));
      const summary = String(response?.summary || id);
      const meta = {key,nodes:result.nodes,summary,scriptHash:script?.length ? hash(script) : null};
      await atomicWrite(cache,zipStoreBytes({...Object.fromEntries(result.docs),...(script?.length && {script}),
        'branch.json':Buffer.from(JSON.stringify(meta))}));
      return {...result,summary,script,dest,seed,cache};
    } finally {
      await fs.rm(directory,{recursive:true,force:true,maxRetries:3});
    }
  }

  async function worker() {
    try {
      while (!failure && next < jobs.length) {
        const i = next++;
        await assertCurrent();
        if (failure) return;
        const result = results[i] = await execute(jobs[i]);
        await progress(`${jobs[i].id}: ${result.reused ? 'resumed / 已恢复' : 'verified / 已验证'}`);
      }
    } catch (err) { failure ??= err || Error('Branch cancelled'); }
  }
  // Drain in-flight children before returning the caller's worker slot.
  await Promise.all(Array.from({length:Math.min(limit,jobs.length)},worker));
  if (failure) throw failure;
  await assertCurrent();
  // Patch the original archive so unlisted user attachments and unknown fields survive.
  const entries = await unzip(original);
  const merged = JSON.parse(Buffer.from(entries['project.json']).toString());
  for (const result of results) {
    for (const node of result.nodes) {
      const target = getNode(merged.nodeGraph,node.id);
      target.data = node.data;
      if (node.type === 'blender_model') {
        target.params.stage = node.params.stage;
        if (stage !== 'scoring') {
          const pv = resolveUpstreamViewsNode(merged.nodeGraph,node.id);
          const ratio = resolveNumericHeadBodyRatio(pv?.params?.headBodyRatio,pv?.params?.customHeadBodyRatio) || resolveGraphHeadBodyRatio(merged.nodeGraph);
          merged.placements ??= {};
          merged.placements[node.id] ??= {position:defaultPlacementForPartName(pv?.params?.partName || node.params.title || 'Part',0,ratio,Number(merged.targetHeight)||1.7),rotation:[0,0,0],scale:1};
        }
      }
    }
    for (const [name,bytes] of result.docs) {
      requireValid(!Object.hasOwn(entries,name) || Buffer.from(entries[name]).equals(bytes), `document collision ${name}`);
      if (!merged.documents.some(d => d.path === name)) merged.documents.push({path:name,sha256:hash(bytes)});
      entries[name] = bytes;
    }
  }
  requireValid(Object.keys(entries).length <= 2048 && Object.values(entries).reduce((sum,b) => sum + b.length,0) < 1536 * 1024 * 1024,
    'merged project exceeds archive limits');
  validateNodeGraph(merged);
  merged.updatedAt = new Date().toISOString();
  entries['project.json'] = Buffer.from(JSON.stringify(merged,null,2));
  const bytes = Buffer.from(zipStoreBytes(entries));
  await assertCurrent();
  await commitProject(projectPath,projectPath,original,bytes);
  for (const result of results) {
    try {
      if (result.dest && result.script?.length && !same(result.seed,Buffer.from(result.script))) {
        requireValid(same(await readScript(result.dest),result.seed), `script changed ${result.dest}`);
        await atomicWrite(result.dest,result.script);
      }
      await fs.rm(result.cache,{force:true});
    } catch (err) {
      // A committed project cannot be rolled back for a sidecar. Preserve both versions.
      await progress(`Project saved / 工程已保存; ${result.cache}: ${err.message}`);
    }
  }
  const scores = results.map(r => r.score).filter(Boolean);
  return {summary:results.map(r => r.summary).join('\n'),scoreResults:scores.length ? scores : null,completedIds:jobs.map(j => j.id)};
}
