import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createNewProject, packProject} from '../public/mgem-project.mjs';
import {auditReferenceSignature, computeViewsSignature, getViewKeysForNode, nodeInputStamp, nodeStatus, resolveUpstreamMeshNode, scorerPassed, splitAuditPassed, viewsAuditPassed} from '../public/node-graph.mjs';
import {buildGraphStatusSummary} from '../public/node-graph-prompts.mjs';
import {createSessionManager} from '../server-ai-session.mjs';

function fixture() {
  const p = createNewProject({preset: 'blender_mcp_auto_pipeline'});
  const g = p.nodeGraph;
  const sc = g.nodes.find(n => n.type === 'model_scorer');
  const model = resolveUpstreamMeshNode(g, sc.id);
  const views = g.nodes.find(n => n.type === 'part_views');
  views.data.views = Object.fromEntries(getViewKeysForNode(views).map(k => [k, {path: `${k}.png`, sha256: k}]));
  views.data.confirmed = true;
  model.data.candidates = [{id: 'mesh', sha256: 'mesh-1'}];
  Object.assign(sc.params, {targetScore: 88, usePerStageThresholds: false});
  Object.assign(sc.data, {currentScore: 90, targetUsed: 88, evaluatedStage: 'clay', passed: true, completedStamp: nodeInputStamp(g, sc.id)});
  const summary = () => buildGraphStatusSummary(p).nodes.find(n => n.id === sc.id);
  return {p, g, sc, model, summary};
}

test('Goal summary and graph share live thresholds, vetoes and scored input identity', () => {
  const {g, sc, model, summary} = fixture();
  assert.equal(summary().passed, true);
  sc.params.targetScore = 95;
  assert.equal(summary().passed, false);
  assert.equal(summary().scoreGap, 5);
  assert.equal(nodeStatus(g, sc.id).state, 'dirty');
  Object.assign(sc.params, {usePerStageThresholds: true, clayThreshold: 90, coloringThreshold: 95});
  model.params.stage = 'coloring';
  assert.equal(summary().passed, true, 'auto advance is not a mesh change');
  sc.data.aiAudit = {passedVerdict: false};
  assert.equal(summary().passed, false);
  sc.data.aiAudit = null;
  sc.data.quantRejected = true;
  assert.equal(summary().passed, false);
  sc.data.quantRejected = false;
  model.data.candidates[0].sha256 = 'mesh-2';
  assert.equal(summary().passed, false);
  sc.data.completedStamp = 'malformed';
  assert.equal(scorerPassed(sc, g), false);
});

test('stage completion requires scores against current per-stage targets, not a legacy seal', () => {
  const {model, sc, summary} = fixture();
  Object.assign(sc.data, {evaluatedStage: 'material', allStagesPassed: true});
  assert.equal(summary().allStagesPassed, false);
  model.data.completedStages = {clay: true, clay_assembly: true, coloring: true, material: true};
  model.data.stageScores = {clay: 91, coloring: 92, material: 90};
  assert.equal(summary().allStagesPassed, true);
  Object.assign(sc.params, {usePerStageThresholds: true, clayThreshold: 95});
  assert.equal(summary().allStagesPassed, false);
});

test('split and views gates recheck thresholds, signatures and non-numeric vetoes', () => {
  const {g, p} = fixture();
  const pd = g.nodes.find(n => n.type === 'part_design');
  const vn = g.nodes.find(n => n.type === 'part_views');
  pd.data.image = {path: 'design.png', sha256: 'a'};
  pd.data.splitAudit = {imageSha256: 'a', passed: true, score: 90, referenceSignature: auditReferenceSignature(g, pd),
    dimensionScores: {anti_hallucination: 90, topology_layout: 90, proportion_silhouette: 90, assembly_isolation: 90, style_albedo: 90}};
  vn.data.views = Object.fromEntries(getViewKeysForNode(vn).map(k => [k, {path: `${k}.png`, sha256: k}]));
  vn.data.viewsAudit = {viewsSignature: computeViewsSignature(vn), passed: true, score: 90, referenceSignature: auditReferenceSignature(g, vn),
    dimensionScores: {cross_view_alignment: 90, mirror_orientation: 90, design_fidelity: 90, ortho_purity: 90, detail_albedo_consistency: 90}};
  assert.ok(splitAuditPassed(pd, g) && viewsAuditPassed(vn, g));
  pd.params.splitThreshold = vn.params.viewsThreshold = 95;
  const nodes = buildGraphStatusSummary(p).nodes;
  assert.equal(nodes.find(n => n.id === pd.id).splitAuditPassed, false);
  assert.equal(nodes.find(n => n.id === vn.id).viewsAuditPassed, false);
  pd.params.splitThreshold = vn.params.viewsThreshold = 60;
  pd.data.splitAudit.bomOverGrouped = vn.data.viewsAudit.hasFatalMisalignment = true;
  assert.ok(!splitAuditPassed(pd) && !viewsAuditPassed(vn));
  pd.data.splitAudit.bomOverGrouped = vn.data.viewsAudit.hasFatalMisalignment = false;
  pd.data.image.sha256 = vn.data.views.front.sha256 = 'changed';
  assert.ok(!splitAuditPassed(pd) && !viewsAuditPassed(vn));
});

test('server prevents project replacement during AI runs and rejects concurrent switches', async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mgem-reserve-'));
  let busy = false;
  const mgr = createSessionManager({directory: path.join(tmp, 'Projects'), stateFile: path.join(tmp, 'session.json'), isAgyRunning: () => busy});
  t.after(async () => { mgr.close(); await fs.rm(tmp, {recursive: true, force: true}); });
  const a = await packProject(createNewProject({name: 'A'}));
  const b = await packProject(createNewProject({name: 'B'}));
  const initial = mgr.saveArchiveBytes(a.bytes);
  assert.throws(() => mgr.assertProjectStable(), {statusCode: 409});
  await assert.rejects(mgr.saveArchiveBytes(b.bytes), {statusCode: 409});
  await initial;
  busy = true;
  await assert.rejects(mgr.saveArchiveBytes(b.bytes), {statusCode: 409});
  await assert.rejects(mgr.saveArchiveBytes(a.bytes, {clearRequest: true}), {statusCode: 409});
  assert.equal(mgr.getState().active.id, a.project.id);
  busy = false;
  await mgr.saveArchiveBytes(b.bytes);
  assert.equal(mgr.getState().active.id, b.project.id);
});
