import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createNewProject, packProject} from '../public/mgem-project.mjs';
import {getViewKeysForNode, registerGraphDocument, resolvePartBlueprint, computeViewsSignature, viewsAuditPassed, viewsAuditFresh} from '../public/node-graph.mjs';
import {buildStageSessionPrompt, computeLockedNodesForStage, buildGraphStatusSummary} from '../public/node-graph-prompts.mjs';
import {exportInputsForProject, writeViewsAuditToProject} from '../scripts/node-graph-cli.mjs';
import {encodeRgbaPng} from '../scripts/mask-and-ratio-guides.mjs';

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mgem-整机-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  const file = path.join(dir, 'model.mgem');
  const project = createNewProject({preset: 'blender_mcp_auto_pipeline'});
  const g = project.nodeGraph;
  const first = type => g.nodes.find(n => n.type === type);
  const whole = first('balance_views'), design = first('part_design'), pv = first('part_views'), model = first('blender_model');
  const files = new Map();
  const png = encodeRgbaPng(48, 48, new Uint8Array(48 * 48 * 4).fill(180));
  const doc = name => registerGraphDocument(project, files, `${name}.png`, png);
  first('source_image').data.image = await doc('source');
  design.data.image = await doc('design');
  design.params.mountBase = 'roof-west';
  design.params.guideBboxes = {front: [0.1, 0.2, 0.6, 0.7]};
  design.data.confirmed = whole.data.confirmed = true;
  for (const n of [whole, pv]) for (const key of getViewKeysForNode(n)) n.data.views[key] = await doc(key);
  const save = async () => fs.writeFile(file, (await packProject(project, files)).bytes);
  await save();
  return {dir, file, project, g, whole, design, pv, model, save};
}

test('fresh view, visual audit, clay and assembly prompts inherit actual per-angle exports on the connected branch', async t => {
  const {dir, file, project, g, whole, design, pv, model} = await fixture(t);
  const exportedInputs = await exportInputsForProject(file, path.join(dir, 'work', 'graph_inputs'));
  const guide = exportedInputs.splitGuides.find(item => item.nodeId === design.id);
  await fs.access(guide.guideCrops.front);
  await fs.access(guide.guideLocators.front);
  const other = structuredClone(whole);
  other.id = 'unrelated_guide';
  g.nodes.unshift(other);
  for (const locale of ['zh-CN', 'en']) {
    for (const [stage, target, subStage] of [['views', pv], ['scoring', pv, 'views_audit'], ['clay', model], ['clay', model, 'clay_assembly'], ['uv_coloring', model]]) {
      const opts = {project, projectDir: dir, exportedInputs, freshSession: true, locale, stage, subStage, targetNodeIds: [target.id]};
      const prompt = buildStageSessionPrompt(opts);
      for (const k of getViewKeysForNode(whole)) assert.ok(prompt.includes(`${whole.id}_${k}.png`), `${stage}: ${k}`);
      assert.ok(prompt.includes(`${design.id}_guide_front_crop.png`));
      assert.ok(prompt.includes(`${design.id}_guide_front_locator.png`));
      assert.ok(!prompt.includes(`${design.id}_guide_back_crop.png`));
      assert.ok(!prompt.includes(other.id));
      assert.match(prompt, /mountBase=roof-west/);
      assert.ok(computeLockedNodesForStage(g, stage, [target.id]).lockedNodeIds.includes(whole.id));
      if (stage === 'scoring') assert.match(prompt, /whole_model_consistency[\s\S]*WHOLE_MODEL_MISMATCH/);
    }
  }
  whole.data.confirmed = false;
  assert.equal(resolvePartBlueprint(g, pv), null);
  assert.doesNotMatch(buildStageSessionPrompt({project, stage: 'scoring', targetNodeIds: [pv.id]}), /whole_model_consistency/);
  whole.data.confirmed = true;
  g.edges = g.edges.filter(e => e.fromNode !== whole.id);
  assert.equal(resolvePartBlueprint(g, pv), null);
});

test('six scores are mandatory, visual weight is 30%, severe mismatch vetoes even after 16 defects, stale guides invalidate results', async t => {
  const {dir, file, project, g, whole, design, pv, save} = await fixture(t);
  const json = path.join(dir, 'audit.json');
  const quantMetrics = {viewsSignature: computeViewsSignature(pv), blueprintSignature: resolvePartBlueprint(g, pv).signature,
    quant_score_pct: 100, mirror_pair_score_pct: 100, visual_hull_consistency_pct: 100, xyz_box_closure_pct: 100};
  const dimensionScores = {cross_view_alignment: 100, mirror_orientation: 100, design_fidelity: 100, ortho_purity: 100, detail_albedo_consistency: 100};
  async function score(defects = []) {
    await fs.writeFile(json, JSON.stringify({quantMetrics, dimensionScores, score: 100, defects}));
    return (await writeViewsAuditToProject(file, pv.id, json)).viewsAudit;
  }
  await assert.rejects(score(), /whole_model_consistency/);
  dimensionScores.whole_model_consistency = 80;
  const result = await score();
  assert.equal(result.vlmScore, 94);
  assert.equal(result.score, 97.3);
  pv.data.viewsAudit = result;
  assert.equal(viewsAuditPassed(pv, g), true);
  assert.equal(buildGraphStatusSummary(project).nodes.find(n => n.id === pv.id).wholeModelConsistency, 80);
  const defects = Array.from({length: 16}, (_, i) => ({code: `NOTE_${i}`}));
  const failed = await score([...defects, {code: 'WHOLE_MODEL_MISMATCH', view: 'back', severity: 0.9}]);
  assert.equal(failed.passed, false);
  assert.ok(failed.score <= 69 && failed.repairViews.includes('back'));
  const original = whole.data.views.top.sha256;
  whole.data.views.top.sha256 = 'new';
  assert.equal(viewsAuditFresh(pv, g), false);
  whole.data.views.top.sha256 = original;
  design.params.mountBase = 'roof-east';
  assert.equal(viewsAuditPassed(pv, g), false);
  await save();
  await assert.rejects(score(), /blueprintSignature/);
});
