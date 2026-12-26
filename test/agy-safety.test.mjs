import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {Readable} from 'node:stream';
import {createAgySessionManager,findAgyCliExecutable} from '../server/server-agy-cli.mjs';
import {cliConfig} from '../server/server-agent-config.mjs';
import {createNewProject, packProject} from '../public/mgem-project.mjs';
import {ensureNodeGraph, registerGraphDocument, resolveUpstreamMeshNode} from '../public/node-graph.mjs';
import {GOAL_COMPLETE_MARKER} from '../public/node-graph-prompts.mjs';
import {encodeRgbaPng} from '../scripts/mask-and-ratio-guides.mjs';

const goal = {locale: 'en', goalMode: true, maxGoalRounds: 1};
const busy = {statusCode: 409};

async function fixture(t, onTaskFinished) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mg-agy-safety-'));
  const cli = path.join(directory, 'mock-agy.mjs');
  const env = {MORPHOGEM_AGY_CLI: cli, MORPHOGEM_NO_BLENDER: '1', MORPHOGEM_SETTINGS_FILE: path.join(directory, 'settings.json')};
  const previous = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
  Object.assign(process.env, env);
  t.after(async () => {
    for (const [k, v] of Object.entries(previous)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await fs.rm(directory, {recursive: true, force: true});
  });
  await fs.writeFile(cli, `
    import fs from 'node:fs/promises';
    for await (const chunk of process.stdin) {}
    const mode = await fs.readFile('mode', 'utf8').catch(() => 'ok');
    const response = ${JSON.stringify(GOAL_COMPLETE_MARKER)};
    if (mode === 'silent') process.exit(0);
    if (mode === 'delta') {
      console.log(JSON.stringify({event:'step_update', step_update:{step_type:'agent_response', text_delta:response}}));
    } else {
      const result = {conversation_id:'mock-id', status:'SUCCESS', response};
      if (mode === 'empty') result.response = ' ';
      if (mode === 'malformed') delete result.status;
      console.log(JSON.stringify({event:'result', result}));
      if (mode === 'bad-exit') process.exitCode = 2;
    }
  `);
  const project = createNewProject({preset: 'blender_mcp_auto_pipeline'});
  const files = new Map();
  const graph = ensureNodeGraph(project);
  const sc = graph.nodes.find(n => n.type === 'model_scorer');
  const model = resolveUpstreamMeshNode(graph, sc.id);
  model.params.stage = 'clay';
  const doc = await registerGraphDocument(project, files, 'candidate.fbx', Buffer.from('dummy'), model.id);
  model.data.candidates = [{...doc, id: 'test', stage: 'clay', resources: []}];
  model.data.selectedId = 'test';
  Object.assign(sc.params, {usePerStageThresholds: true, clayThreshold: 95});
  Object.assign(sc.data, {currentScore: 90, evaluatedStage: 'clay', targetUsed: 80, passed: true});
  const active = {id: project.id, directory, path: path.join(directory, 'project.mgem')};
  const save = async () => fs.writeFile(active.path, (await packProject(project, files)).bytes);
  await save();
  const state = {active};
  const sessionMgr = {getState: () => state};
  const mgr = createAgySessionManager({sessionMgr, onTaskFinished});
  t.after(() => mgr.close());
  return {mgr, sessionMgr, state, active, save, model, sc, mode: value => fs.writeFile(path.join(directory, 'mode'), value)};
}

test('node master and direct worker use separate saved profiles; invalid routes cannot replace them', async t=>{
  const {mgr,active,model}=await fixture(t);
  const bin=path.join(active.directory,'codex.mjs');
  await fs.writeFile(bin,`for await (const c of process.stdin) {} console.log('worker:'+process.argv[process.argv.indexOf('--model')+1]);`);
  const config=(action,body)=>cliConfig(action,body,findAgyCliExecutable);
  await config('cli-save',{id:'codex',path:bin,model:'default',activate:false});
  const routes={master:{id:'antigravity',model:'primary'},worker:{id:'codex',model:'secondary'}};
  await config('cli-routes',routes);
  for (const invalid of [{worker:{id:'bad'}},{worker:{id:'codex',model:'--help'}},{images:['api:tripo_api']},{images:['cli:codex','cli:codex']}]) {
    await assert.rejects(config('cli-routes',{...routes,...invalid}));
  }
  const first=await mgr.runMasterSession({userMessage:'test'});
  assert.equal(first.session.lastModel,'primary');
  const work=()=>mgr.runStageSession({stage:'clay',targetNodeIds:[model.id],reuseSession:true});
  assert.equal((await work()).session.lastResponse,'worker:secondary');
  await config('cli-routes',{master:{id:'codex',model:'shared'}});
  assert.equal((await work()).session.lastResponse,'worker:shared');
  const next=await mgr.runMasterSession({userMessage:'test'});
  assert.equal(next.session.conversationId,'');
  assert.equal(next.session.lastResponse,'worker:shared');
});

test('Live2D goal requires a registered pair and ignores unrelated pending 3D views', async t => {
  const {mgr, active} = await fixture(t);
  const project = createNewProject({preset: 'hybrid_3d_and_25d'});
  const files = new Map();
  const layers = project.nodeGraph.nodes.find(n => n.type === 'live2d_layers');
  const rig = project.nodeGraph.nodes.find(n => n.type === 'live2d_rig');
  const run = async () => {
    await fs.writeFile(active.path, (await packProject(project, files)).bytes);
    return mgr.runMasterSession({...goal, intentStage: 'views', targetNodeIds: [layers.id]});
  };
  assert.equal((await run()).goalStatus, 'max_rounds');
  const png = encodeRgbaPng(1, 1, Uint8Array.of(10, 20, 30, 255));
  layers.data.layers = [{id: 'face', doc: await registerGraphDocument(project, files, 'face.png', png)}];
  assert.equal((await run()).goalStatus, 'max_rounds');
  rig.data.rigDoc = await registerGraphDocument(project, files, 'rig.json', Buffer.from('{"layers":[{"id":"face"}]}'));
  assert.equal((await run()).goalStatus, 'completed');
  layers.data.completedStamp = 'obsolete';
  project.nodeGraph.nodes.find(n => n.type === 'source_image').data.image = layers.data.layers[0].doc;
  assert.equal((await run()).goalStatus, 'max_rounds');
});

test('Goal rejects an unreadable post-turn archive rather than accepting the completion marker', async t => {
  const {mgr, sessionMgr, active} = await fixture(t);
  sessionMgr.syncActiveFromDiskIfChanged = () => fs.writeFile(active.path, 'broken');
  const out = await mgr.runMasterSession(goal);
  assert.equal(out.graphSummary, null);
  assert.equal(out.goalStatus, 'max_rounds');
  assert.ok(out.session.logs.some(l => l.text?.includes('summary unavailable')));
});

test('Scoring distinguishes one-shot reports from threshold goals; current threshold and AI veto also govern closed loops', async t => {
  const {mgr, sc, save} = await fixture(t);
  const score = userMessage => mgr.runMasterSession({...goal, intentStage: 'scoring', targetNodeIds: [sc.id], userMessage});
  assert.equal((await score('只打一次分')).goalStatus, 'completed');
  assert.equal((await score('评分直到达标')).goalStatus, 'max_rounds');
  assert.equal((await score('Score until >= 95%')).goalStatus, 'max_rounds');
  const loop = await mgr.runClosedLoop({targetNodeId: sc.id, maxIterations: 1});
  assert.equal(loop.passed, false);
  assert.equal(loop.history[0].targetScore, 95);
  sc.data.currentScore = 99;
  sc.data.aiAudit = {passedVerdict: false};
  await save();
  assert.equal((await score('Meet the threshold')).goalStatus, 'max_rounds');
  const local = await mgr.runStageSession({stage: 'scoring', targetNodeIds: [sc.id], skipAgyAuditForLocalScore: true});
  assert.equal(local.scoreResults[0].passed, false);
  sc.data.aiAudit.passedVerdict = true;
  await save();
  assert.equal((await score('Meet the threshold')).goalStatus, 'completed');
});

test('An already-full archive cannot hide a new master dispatch from the fresh-scoring check', async t => {
  const notices = [];
  const {mgr, active, sessionMgr, model, sc, save} = await fixture(t, status => notices.push(status));
  sc.data.currentScore = 99;
  await save();
  const work = path.join(active.directory, 'work');
  await fs.mkdir(work, {recursive: true});
  const dispatches = Array.from({length: 50}, (_, id) => ({id, stage: 'scoring', status: 'completed'}));
  await fs.writeFile(path.join(work, 'agy-sessions.json'), JSON.stringify({projectId: active.id, dispatches}));
  sessionMgr.syncActiveFromDiskIfChanged = async () => {
    delete sessionMgr.syncActiveFromDiskIfChanged;
    await mgr.runStageSession({stage: 'clay', targetNodeIds: [model.id], dispatchedBy: 'master'});
  };
  const out = await mgr.runMasterSession({...goal, intentStage: 'clay', targetNodeIds: [model.id]});
  assert.deepEqual(notices, ['max_rounds']); // no separate success toast for the nested worker
  assert.equal(out.dispatches.length, 50);
  assert.equal(out.dispatches.at(-1).stage, 'clay');
  assert.equal(out.goalStatus, 'max_rounds');
  assert.ok(out.session.logs.some(l => l.text?.includes('without a subsequent fresh scoring')));
});

test('Missing, empty, malformed, partial or nonzero-exit turns cannot reuse a prior Goal marker', async t => {
  const notices = [];
  const {mgr, mode} = await fixture(t, (status, locale) => notices.push([status, locale]));
  const report = {...goal, intentStage: 'scoring', userMessage: 'Score once'};
  assert.equal((await mgr.runMasterSession(report)).goalStatus, 'completed');
  for (const value of ['silent', 'empty', 'malformed', 'delta', 'bad-exit']) {
    await mode(value);
    await assert.rejects(mgr.runMasterSession(report), /result|code 2/);
    const snapshot = await mgr.getSessionsSnapshot();
    assert.equal(snapshot.master.status, 'error');
    assert.equal(snapshot.master.turnCount, 1);
    if (value === 'silent') assert.equal(snapshot.master.lastResponse, '');
    assert.equal(mgr.isRunning(), false);
  }
  assert.deepEqual(notices, [['completed', 'en']]);
});

test('Slot reservation precedes async work, blocks project reload/uploads, and releases even on begin failure', async t => {
  const {mgr, sessionMgr, state, active} = await fixture(t);
  const calls = [() => mgr.runMasterSession(), () => mgr.runStageSession({stage: 'split'}), () => mgr.runClosedLoop()];
  sessionMgr.assertProjectStable = () => { throw Object.assign(Error('switching'), busy); };
  for (const start of calls) await assert.rejects(start(), busy);
  assert.equal(mgr.isRunning(), false);
  delete sessionMgr.assertProjectStable;
  let release, started;
  const gate = new Promise(resolve => { release = resolve; });
  const entered = new Promise(resolve => { started = resolve; });
  sessionMgr.beginInternalStageRun = async () => { started(); await gate; throw Error('begin failed'); };
  const running = calls[1]();
  assert.equal(mgr.isRunning(), true);
  for (const start of calls) await assert.rejects(start(), busy);
  await entered;
  let saved = 0;
  sessionMgr.saveArchiveBytes = async () => { saved++; };
  for (const route of ['/api/agy/master/run', '/api/agy/run-stage']) {
    const req = Object.assign(Readable.from([Buffer.from('other')]), {method: 'POST', headers: {host: 'localhost', 'content-type': 'application/octet-stream'}});
    const res = {writeHead(code) { this.code = code; }, end() {}};
    await mgr.handleAgyRequest(req, res, route);
    assert.equal(res.code, 409);
  }
  assert.equal(saved, 0);
  const directory = path.join(active.directory, 'other');
  state.active = {id: 'other', directory, path: path.join(directory, 'project.mgem')};
  await assert.rejects(mgr.getSessionsSnapshot(), busy);
  release();
  await assert.rejects(running, /begin failed/);
  assert.equal(mgr.isRunning(), false);
  assert.equal((await mgr.getSessionsSnapshot()).dispatches.length, 0);
  await assert.rejects(fs.stat(path.join(directory, 'work', 'agy-sessions.json')), {code: 'ENOENT'});
  state.active = active;
  assert.equal((await mgr.getSessionsSnapshot()).dispatches.at(-1).status, 'error');
  delete sessionMgr.beginInternalStageRun;
  assert.equal((await calls[1]()).ok, true);
});
