import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {createNewProject, packProject, unpackProject, unzip, zipStoreBytes} from '../public/mgem-project.mjs';
import {auditReferenceSignature, computeViewsSignature, frontSignature, getNode, getViewKeysForNode, nodeInputStamp,
  registerGraphDocument, resolveDownstreamScorerNode} from '../public/node-graph.mjs';
import {applyBlenderStageRegistration} from '../scripts/node-graph-cli.mjs';
import {runWriteScoringAudit} from '../scripts/blender-ops-cli.mjs';
import {runBranchWorkspaces} from '../scripts/branch-workspaces.mjs';

async function mesh(project,files,node,label) {
  const bytes = Buffer.alloc(128);
  bytes.write('Kaydara FBX Binary  \0');
  bytes.write(label,64);
  const doc = await registerGraphDocument(project,files,'mesh.fbx',bytes);
  const texture = await registerGraphDocument(project,files,'texture.png',Buffer.from(label));
  node.data.candidates = [{...doc,id:label,resources:[texture]}];
  node.data.selectedId = label;
  node.data.completedStamp = nodeInputStamp(project.nodeGraph,node.id);
}

async function fixture(t,type='part_design',setup=()=>{}) {
  const projectDir = await fs.mkdtemp(path.join(os.tmpdir(),'mgem-branch-'));
  t.after(() => fs.rm(projectDir,{recursive:true,force:true}));
  const projectPath = path.join(projectDir,'main.mgem');
  const project = createNewProject({name:'Original',preset:'blender_mcp_auto_pipeline'});
  const files = new Map();
  const graph = project.nodeGraph;
  const ids = graph.nodes.filter(n => n.type === type).map(n => n.id);
  const image = await registerGraphDocument(project,files,'original.png',Buffer.from('input'));
  for (const node of graph.nodes) {
    if (node.type === 'part_design') node.data.image = image;
    if (node.type === 'part_views') node.data.views = Object.fromEntries(getViewKeysForNode(node).map(k => [k,image]));
    if (node.type === 'blender_model' && type === 'model_scorer') await mesh(project,files,node,node.id);
  }
  await setup(project,files,ids);
  const entries = await unzip((await packProject(project,files)).bytes);
  entries['user-notes.txt'] = Buffer.from('keep me');
  const original = Buffer.from(zipStoreBytes(entries));
  await fs.writeFile(projectPath,original);
  const read = () => fs.readFile(projectPath);
  const run = (runChild,opts={}) => runBranchWorkspaces({original,projectPath,projectDir,dispatchId:'batch',
    stage:type === 'blender_model' ? 'clay' : 'scoring',ids,limit:2,runChild,...opts});
  return {run,read,original,ids,projectDir,projectPath,graph};
}

async function child({id,path:file},edit=()=>{}) {
  const {project,files} = await unpackProject(await fs.readFile(file));
  const graph = project.nodeGraph;
  const node = getNode(graph,id);
  if (node.type === 'blender_model') await mesh(project,files,node,`new-${id}`);
  else if (node.type === 'model_scorer') {
    await applyBlenderStageRegistration(project,files,[{nodeId:id,stage:'clay',scoreReport:{score:96}}]);
  } else {
    const boardImage = await registerGraphDocument(project,files,'board.png',Buffer.from(id));
    const common = {score:52,threshold:85,passed:false,boardImage,evaluatedAt:new Date().toISOString()};
    const referenceSignature = auditReferenceSignature(graph,node);
    if (node.type === 'part_design') {
      const entry = {...common,revisionId:''};
      node.data.splitAudit = {...entry,imageSha256:node.data.image.sha256,referenceSignature};
      node.data.splitAuditHistory.push(entry);
    } else {
      node.data.viewsAudit = {...common,viewsSignature:computeViewsSignature(node),referenceSignature};
      node.data.viewsAuditHistory.push(node.data.viewsAudit);
    }
  }
  await edit(node,project,files);
  await fs.writeFile(file,(await packProject(project,files)).bytes);
  return {summary:id,scoreResults:[{scorerNodeId:'wrong',score:100}]};
}

test('independent copies, ordered bounded merge, no foreign nodes, user files or unrelated documents replaced',async t => {
  const {run,ids,read,original} = await fixture(t);
  const dirs = new Set();
  let active = 0, peak = 0;
  const result = await run(async args => {
    dirs.add(args.directory);
    peak = Math.max(peak,++active);
    assert.deepEqual(await fs.readFile(args.path),original);
    await wait(20);
    const value = await child(args,async (node,p,files) => {
      p.name = 'changed';
      getNode(p.nodeGraph,ids.find(i => i !== node.id)).params.splitThreshold = 1;
      p.nodeGraph.nodes.push({...structuredClone(node),id:'foreign'});
      await registerGraphDocument(p,files,'unused',Buffer.from('foreign'));
    });
    assert.deepEqual(await read(),original);
    active--;
    return value;
  });
  assert.equal(peak,2);
  assert.equal(dirs.size,2);
  for (const dir of dirs) await assert.rejects(fs.stat(dir),{code:'ENOENT'});
  assert.deepEqual(result,{summary:ids.join('\n'),completedIds:ids,scoreResults:null});
  const saved = await read();
  assert.equal(Buffer.from((await unzip(saved))['user-notes.txt']).toString(),'keep me');
  const {project,files} = await unpackProject(saved);
  assert.equal(project.name,'Original');
  assert.equal(files.size,3);
  assert.ok(!getNode(project.nodeGraph,'foreign'));
  for (const id of ids) {
    const n = getNode(project.nodeGraph,id);
    assert.equal(n.params.splitThreshold,85);
    assert.equal(Buffer.from(files.get(n.data.splitAudit.boardImage.path)).toString(),id);
  }
});

test('drains active children on failure, resumes only verified deltas across dispatches',async t => {
  const {run,read,original,ids} = await fixture(t,'part_views');
  let drained = false;
  let started;
  const barrier = new Promise(resolve => { started = resolve; });
  await assert.rejects(run(async args => {
    if (args.id === ids[1]) { await barrier; throw Error('child failure'); }
    started();
    await wait(20);
    drained = true;
    return child(args);
  }),/child failure/);
  assert.ok(drained);
  assert.deepEqual(await read(),original);
  const calls = [];
  const result = await run(args => {calls.push(args.id);return child(args);},{resume:true,dispatchId:'retry'});
  assert.deepEqual(calls,[ids[1]]);
  assert.equal(result.scoreResults,null);
});

test('rejects dependent, stale, modified input, bad document hash, and changed threshold branches',async t => {
  const {run,ids,read,original,graph} = await fixture(t);
  const views = graph.nodes.find(n => n.type === 'part_views');
  await assert.rejects(run(assert.fail,{ids:[ids[0],views.id]}),/dependent/);
  await assert.rejects(run(async () => ({summary:'claimed success'})),/stale/);
  for (const tamper of [
    n => { n.params.splitThreshold = 1; },
    n => { n.data.splitAudit.boardImage.sha256 = 'a'.repeat(64); },
    (_,p) => { p.nodeGraph.nodes.find(n => n.type === 'auto_split').params.title = 'changed'; },
  ]) await assert.rejects(run(args => child(args,tamper),{limit:1}),/Branch/);
  assert.deepEqual(await read(),original);
});

test('cancellation stops scheduling; concurrent project edits win the final compare-and-commit',async t => {
  const {run,read,original,projectPath} = await fixture(t);
  let cancelled = false, calls = 0;
  await assert.rejects(run(async args => {
    calls++;
    cancelled = true;
    return child(args);
  },{limit:1,assertCurrent:()=>{if (cancelled) throw Error('cancelled');}}),/cancelled/);
  assert.equal(calls,1);
  assert.deepEqual(await read(),original);
  await assert.rejects(run(async args => {
    await fs.writeFile(projectPath,'user edits');
    return child(args);
  },{limit:1}),/Project changed/);
  assert.equal((await read()).toString(),'user edits');
  await assert.rejects(fs.stat(`${projectPath}.write-lock`),{code:'ENOENT'});
});

test('clay copies only the matching build script and imports the new FBX and textures',async t => {
  const {run,read,ids,projectDir} = await fixture(t,'blender_model');
  const work = path.join(projectDir,'work');
  await fs.mkdir(work);
  await fs.writeFile(path.join(work,'private.json'),'private');
  for (const id of ids) await fs.writeFile(path.join(work,`${id}_clay_build.py`),'old');
  const result = await run(async args => {
    const local = path.join(args.directory,'work');
    const file = `${args.id}_clay_build.py`;
    assert.deepEqual(await fs.readdir(local),[file]);
    assert.equal(await fs.readFile(path.join(local,file),'utf8'),'old');
    await fs.writeFile(path.join(local,file),'new');
    await fs.writeFile(path.join(local,'private.json'),'wrong');
    return child(args);
  });
  assert.equal(result.scoreResults,null);
  assert.equal(await fs.readFile(path.join(work,'private.json'),'utf8'),'private');
  const {project,files} = await unpackProject(await read());
  for (const id of ids) {
    assert.equal(await fs.readFile(path.join(work,`${id}_clay_build.py`),'utf8'),'new');
    const [mesh] = getNode(project.nodeGraph,id).data.candidates;
    assert.ok(files.has(mesh.path) && files.has(mesh.resources[0].path));
  }
});

test('UV replaces only the requested stage; assembly is excluded',async t => {
  const {run,read,ids} = await fixture(t,'blender_model',async (p,f,ids) => {
    for (const id of ids) {
      const n = getNode(p.nodeGraph,id);
      n.params.stage = id === ids[0] ? 'coloring' : 'clay_assembly';
      n.data.completedStages.clay = true;
      await mesh(p,f,n,`old-${id}`);
    }
  });
  await assert.rejects(run(assert.fail,{stage:'uv_coloring'}),/invalid model stage/);
  await run(child,{stage:'uv_coloring',ids:[ids[0]]});
  const {project} = await unpackProject(await read());
  const data = getNode(project.nodeGraph,ids[0]).data;
  assert.equal(data.completedStages.clay,true);
  assert.equal(data.completedStages.coloring,false);
  assert.equal(data.selectedId,`new-${ids[0]}`);
  assert.equal(getNode(project.nodeGraph,ids[1]).data.selectedId,`old-${ids[1]}`);
});

test('balance front audit requires current reference and does not invent full views',async t => {
  const {run,read,ids} = await fixture(t,'balance_views',async (p,f,[id]) => {
    const node = getNode(p.nodeGraph,id);
    node.params.enableViewsAudit = true;
    node.data.views.front = await registerGraphDocument(p,f,'front.png',Buffer.from('front'));
  });
  await run(async ({id,path}) => {
    const {project,files} = await unpackProject(await fs.readFile(path));
    const n = getNode(project.nodeGraph,id);
    n.data.frontAudit = {signature:frontSignature(project.nodeGraph,n),passed:false,evaluatedAt:new Date().toISOString()};
    n.data.viewsAudit = null;
    n.data.confirmed = false;
    await fs.writeFile(path,(await packProject(project,files)).bytes);
    return {summary:id};
  });
  const {project} = await unpackProject(await read());
  const n = getNode(project.nodeGraph,ids[0]);
  assert.equal(n.data.frontAudit.signature,frontSignature(project.nodeGraph,n));
  assert.equal(n.data.viewsAudit,null);
});

test('corrupted resume documents are regenerated, not merged',async t => {
  const {run,ids,projectDir} = await fixture(t);
  await assert.rejects(run(args => {
    if (args.id === ids[1]) throw Error('stop');
    return child(args);
  },{limit:1}),/stop/);
  const dir = path.join(projectDir,'work','branch-workspaces');
  const file = path.join(dir,(await fs.readdir(dir))[0]);
  const entries = await unzip(await fs.readFile(file));
  entries[Object.keys(entries).find(name => name.endsWith('.png'))] = Buffer.from('tampered');
  await fs.writeFile(file,zipStoreBytes(entries));
  const called = [];
  await run(args => {called.push(args.id); return child(args);},{resume:true,limit:1});
  assert.deepEqual(called,ids);
});

test('3D results come from verified scorer/model pairs, not child claims; old scores cannot pass',async t => {
  const {run,read,ids,original} = await fixture(t,'model_scorer',async (p,f,ids) => {
    for (const nodeId of ids) await applyBlenderStageRegistration(p,f,[{nodeId,stage:'clay',scoreReport:{score:41}}]);
  });
  await assert.rejects(run(async () => ({scoreResults:[{score:99}]})),/stale/);
  await assert.rejects(run(args => child(args,n => {n.params.targetScore = 1;})),/threshold/);
  assert.deepEqual(await read(),original);
  const {scoreResults} = await run(child);
  assert.deepEqual(scoreResults.map(r => [r.scorerNodeId,r.score,r.passed]),ids.map(id => [id,96,true]));
  const {project} = await unpackProject(await read());
  for (const n of project.nodeGraph.nodes.filter(n => n.type === 'blender_model')) {
    assert.equal(n.params.stage,'clay_assembly');
    assert.equal(resolveDownstreamScorerNode(project.nodeGraph,n.id).data.iteration,2);
  }
});

test('only a current pending board can accept a visual verdict without a new iteration',async t => {
  const {run,ids} = await fixture(t,'model_scorer',async (p,f,ids) => {
    for (const nodeId of ids) {
      await applyBlenderStageRegistration(p,f,[{nodeId,stage:'clay',scoreReport:{score:96,requireVisualAudit:true,metrics:{view_scores:{front:96}}}}]);
      getNode(p.nodeGraph,nodeId).data.boardImage = await registerGraphDocument(p,f,'board.png',Buffer.from(nodeId));
    }
  });
  const {scoreResults} = await run(async ({id,path}) => {
    await runWriteScoringAudit(path,id,{iteration:1,passedVerdict:id === ids[0]});
    return {summary:id};
  });
  assert.deepEqual(scoreResults.map(r => r.passed),[true,false]);
});
