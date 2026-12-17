import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createAgySessionManager, prepareAuditBatch} from '../server-agy-cli.mjs';
import {createNewProject, packProject} from '../public/mgem-project.mjs';
import {ensureNodeGraph, registerGraphDocument, getViewKeysForNode, resolveUpstreamViewsNode, resolveUpstreamMeshNode, nodeInputStamp} from '../public/node-graph.mjs';

test('Audit pool bounds concurrency, deduplicates work directories and returns input order', async () => {
  const nodes = ['a', 'b', 'a', 'c', 'd'].map(id => ({id}));
  let peak = 0, running = 0;
  const release = Promise.withResolvers();
  const result = await prepareAuditBatch(nodes, async id => {
    peak = Math.max(peak, ++running);
    if (id === 'a') await release.promise;
    if (id === 'd') release.resolve();
    --running;
    return id;
  }, () => {});
  assert.equal(peak, 2);
  assert.deepEqual(result, ['a', 'b', 'c', 'd']);
});

for (const cancel of [false, true]) {
  test(`Audit pool drains existing jobs and stops new work on ${cancel ? 'abort' : 'failure'}`, async () => {
    const started = [];
    let aborted = false, drained = false;
    const job = prepareAuditBatch(['a', 'b', 'c'].map(id => ({id})), async id => {
      started.push(id);
      if (id === 'a') {
        await Promise.resolve();
        if (!cancel) throw Error('failure');
        aborted = true;
      } else {
        await new Promise(resolve => setImmediate(resolve));
        drained = true;
      }
    }, () => { if (aborted) throw Error('abort'); });
    await assert.rejects(job, cancel ? /abort/ : /failure/);
    assert.deepEqual(started, ['a', 'b']);
    assert.equal(drained, true);
  });
}

test('Fresh clay handoff only trusts the scored mesh, stage and board digest', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mg-handoff-'));
  const cli = path.join(directory, 'mock-agy.mjs');
  const env = {MORPHOGEM_AGY_CLI: cli, MORPHOGEM_SETTINGS_FILE: path.join(directory, 'settings.json')};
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
    for await (const chunk of process.stdin) {}
    console.log(JSON.stringify({event:'result', result:{conversation_id:'mock-id', status:'SUCCESS', response:'ok'}}));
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
  Object.assign(sc.data, {currentScore: 70, evaluatedStage: 'clay', targetUsed: 80, passed: false});
  const active = {id: project.id, directory, path: path.join(directory, 'project.mgem')};
  const mgr = createAgySessionManager({sessionMgr: {getState: () => ({active})}});
  t.after(() => mgr.close());
  const root = path.join(directory, 'work', `score_${sc.id}`);
  const board = path.join(root, 'render_clay', 'clay_audit_board.png');
  await fs.mkdir(path.dirname(board), {recursive: true});
  await fs.mkdir(path.join(root, 'render_material'));
  await fs.writeFile(board, 'board');
  await fs.writeFile(path.join(root, 'render_material', 'material_audit_board.png'), 'other');
  await fs.writeFile(path.join(root, 'front.png'), 'other');
  sc.data.boardImage = await registerGraphDocument(project, files, 'clay_audit_board.png', Buffer.from('board'), sc.id);
  sc.data.completedStamp = nodeInputStamp(graph, sc.id);
  sc.data.aiAudit = {repairActions: ['specific repair']};
  const prompt = async () => {
    await fs.writeFile(active.path, (await packProject(project, files)).bytes);
    const result = await mgr.runStageSession({stage: 'clay', targetNodeIds: [model.id], dispatchedBy: 'master'});
    assert.equal(result.freshSession, true);
    assert.ok((await mgr.getSessionsSnapshot()).dispatches.at(-1).timings.exportMs >= 0);
    assert.doesNotMatch(result.session.lastPrompt, /material_audit_board|score_[^/]+\/front\.png/);
    return result.session.lastPrompt;
  };
  const first = await prompt();
  assert.match(first, /render_clay\/clay_audit_board\.png/);
  assert.match(first, /specific repair/);
  await fs.writeFile(board, 'unregistered replacement');
  assert.doesNotMatch(await prompt(), /clay_audit_board/);
  await fs.writeFile(board, 'board');
  sc.data.evaluatedStage = 'material';
  assert.doesNotMatch(await prompt(), /clay_audit_board|specific repair/);
  sc.data.evaluatedStage = 'clay';
  model.data.candidates[0].sha256 = 'replacement';
  assert.doesNotMatch(await prompt(), /clay_audit_board|specific repair/);

  // Hand a pending local result to a *new* reviewer, even on an explicit reuse request.
  const pv = resolveUpstreamViewsNode(graph, sc.id);
  pv.data.confirmed = true;
  const keys = getViewKeysForNode(pv);
  pv.data.views = Object.fromEntries(keys.map(k => [k, sc.data.boardImage]));
  model.data.candidates[0].sha256 = doc.sha256;
  Object.assign(sc.data, {aiAudit:null, auditRequired:true, completedStamp:nodeInputStamp(graph, sc.id),
    metrics:{view_scores:Object.fromEntries(keys.map(k => [k,70]))}});
  await fs.writeFile(active.path, (await packProject(project, files)).bytes);
  await fs.rm(board);
  const reviewed = await mgr.runStageSession({stage:'scoring', targetNodeIds:[sc.id], reuseSession:true});
  assert.equal(reviewed.freshSession,true);
  assert.equal((await mgr.getSessionsSnapshot()).dispatches.at(-1).timings.pendingBoardsReused,1);
  assert.equal(await fs.readFile(board,'utf8'),'board');
  assert.equal(reviewed.scoreResults[0].passed,false);
});
