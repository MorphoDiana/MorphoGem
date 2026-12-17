import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createNewProject, packProject, unpackProject} from '../public/mgem-project.mjs';
import {encodeRgbaPng} from '../scripts/mask-and-ratio-guides.mjs';
import {auditReferenceNode, auditReferenceSignature, computeViewsSignature, getViewKeysForNode, registerGraphDocument, ensureNodeGraph, getNode, resolveDownstreamScorerNode} from '../public/node-graph.mjs';
import {applyBlenderStageRegistration, writeViewsAuditToProject} from '../scripts/node-graph-cli.mjs';
import {buildGraphStatusSummary} from '../public/node-graph-prompts.mjs';
import {runWriteScoringAudit} from '../scripts/blender-ops-cli.mjs';

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mgem-audit-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  const file = path.join(dir, 'audit.mgem');
  const project = createNewProject({name: 'Audit', preset: 'blender_mcp_auto_pipeline'});
  const files = new Map();
  const graph = ensureNodeGraph(project);
  const model = graph.nodes.find(n => n.type === 'blender_model');
  const views = graph.nodes.find(n => n.type === 'part_views');
  const scorer = resolveDownstreamScorerNode(graph, model.id);
  const score = async (stage, value, passed) => {
    const [result] = await applyBlenderStageRegistration(project, files, [{
      nodeId: model.id, stage, scoreReport: {score: value, passed},
    }]);
    return result;
  };
  const save = async () => fs.writeFile(file, (await packProject(project, files)).bytes);
  return {dir, file, views, model, scorer, score, save, graph, project, files};
}

test('material cannot seal missing prerequisites; earlier re-evaluation invalidates dependent approvals', async t => {
  const {model, scorer, score} = await fixture(t);
  assert.equal((await score('material', 98)).allStagesPassed, false);
  await score('clay', 98);
  await score('coloring', 98);
  assert.equal((await score('material', 98)).allStagesPassed, false);
  await score('clay_assembly', 98);
  await score('coloring', 98);
  assert.equal((await score('material', 98)).allStagesPassed, true);
  scorer.data.aiAudit = {passedVerdict: true};
  assert.equal((await score('coloring', 40, true)).passed, false);
  assert.equal(scorer.data.aiAudit, null);
  assert.equal(scorer.data.allStagesPassed, false);
  assert.deepEqual(model.data.completedStages, {clay: true, clay_assembly: true, coloring: false, material: false});
  assert.equal(model.params.stage, 'coloring');
});

test('combined scoring waits for the correct visual review before advancing', async t => {
  const {file, model, scorer, save} = await fixture(t);
  await save();
  const {project, files} = await unpackProject(await fs.readFile(file));
  await applyBlenderStageRegistration(project, files, [{nodeId: model.id, stage: 'clay', scoreReport: {score: 96, requireVisualAudit: true}}]);
  const status = p => buildGraphStatusSummary(p).nodes.find(n => n.id === scorer.id);
  assert.equal(status(project).passed, false);
  assert.equal(getNode(project.nodeGraph, model.id).params.stage, 'clay');
  await fs.writeFile(file, (await packProject(project, files)).bytes);
  await assert.rejects(runWriteScoringAudit(file, scorer.id, {iteration: 0, passedVerdict: true}), /Stale/);
  await runWriteScoringAudit(file, scorer.id, {iteration: 1, passedVerdict: true});
  const updated = (await unpackProject(await fs.readFile(file))).project;
  assert.equal(status(updated).passed, true);
  assert.equal(getNode(updated.nodeGraph, model.id).params.stage, 'clay_assembly');
});

test('explicit quantitative veto above threshold remains distinct from low score', async t => {
  const {scorer, score} = await fixture(t);
  assert.equal((await score('clay', 98, false)).passed, false);
  assert.equal(scorer.data.quantRejected, true);
  await score('clay', 30, false);
  assert.equal(scorer.data.quantRejected, false);
  await score('clay', 98, false);
  assert.equal((await score('clay', 98)).passed, true);
  assert.equal(scorer.data.quantRejected, false);
});

test('audit validates the scored stage and boolean, rolls back auto-advance without erasing quantitative history', async t => {
  const {file, model, scorer, score, save} = await fixture(t);
  await score('clay', 98);
  assert.equal(model.params.stage, 'clay_assembly');
  await save();
  const original = await fs.readFile(file);
  const audit = payload => runWriteScoringAudit(file, scorer.id, payload);
  await assert.rejects(audit({passedVerdict: true, evaluatedStage: 'clay_assembly'}), /stage mismatch/);
  for (const passedVerdict of ['false', 1, null, undefined]) {
    await assert.rejects(audit({passedVerdict}), /boolean/);
  }
  assert.deepEqual(await fs.readFile(file), original);
  await audit({evaluatedStage: 'clay', passedVerdict: false});
  const {project, files} = await unpackProject(await fs.readFile(file));
  const bm = getNode(project.nodeGraph, model.id);
  const sc = getNode(project.nodeGraph, scorer.id);
  assert.equal(bm.params.stage, 'clay');
  assert.equal(bm.data.completedStages.clay, false);
  assert.equal(sc.data.passed, false);
  assert.equal(sc.data.aiAudit.passedVerdict, false);
  assert.equal(sc.data.currentScore, 98);
  assert.equal(sc.data.history[0].passed, true);
  await applyBlenderStageRegistration(project, files, [{nodeId: sc.id, stage: 'clay', scoreReport: {score: 99}}]);
  assert.equal(sc.data.aiAudit, null);
  assert.equal(bm.params.stage, 'clay_assembly');
});

test('views require complete quantitative gates and never fall back from a broken metrics file', async t => {
  const {file, dir, views, save, graph, project, files} = await fixture(t);
  const doc = await registerGraphDocument(project, files, 'test.png', encodeRgbaPng(48, 48, new Uint8Array(48*48*4).fill(180)));
  auditReferenceNode(graph, views).data.image = doc;
  views.data.views = Object.fromEntries(getViewKeysForNode(views).map(k => [k, doc]));
  await save();
  const original = await fs.readFile(file);
  const json = path.join(dir, 'audit.json');
  const metricsPath = path.join(dir, 'metrics.json');
  const dimensionScores = {cross_view_alignment: 99, mirror_orientation: 99, design_fidelity: 99, ortho_purity: 99, detail_albedo_consistency: 99};
  const valid = {viewsSignature: computeViewsSignature(views), referenceSignature: auditReferenceSignature(graph, views), quant_score_pct: 95, mirror_pair_score_pct: 95, visual_hull_consistency_pct: 95, xyz_box_closure_pct: 95};
  const write = async (quantMetrics, options) => {
    await fs.writeFile(json, JSON.stringify({score: 99, dimensionScores, quantMetrics}));
    return writeViewsAuditToProject(file, views.id, json, options);
  };
  for (const invalid of [undefined, {}, {...valid, quant_score_pct: '95'}, {...valid, mirror_pair_score_pct: null}, {...valid, xyz_box_closure_pct: 120}]) {
    await assert.rejects(write(invalid), /quantitative metric/);
  }
  await assert.rejects(write(valid, {metricsPath}), /ENOENT/);
  await fs.writeFile(metricsPath, '{');
  await assert.rejects(write(valid, {metricsPath}), SyntaxError);
  assert.deepEqual(await fs.readFile(file), original);
  assert.equal((await write(valid)).viewsAudit.passed, true);
  await fs.writeFile(metricsPath, JSON.stringify({...valid, visual_hull_consistency_pct: 50}));
  assert.equal((await write(valid, {metricsPath})).viewsAudit.passed, false);
});
