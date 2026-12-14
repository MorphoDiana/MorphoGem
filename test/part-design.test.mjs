import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {
  createNewProject,
  packProject,
  unpackProject,
  validateProject,
} from '../public/mgem-project.mjs';
import {
  BUILTIN_BRANCH_PRESETS,
  createTemplateGraph,
  ensureNodeGraph,
  getNode,
  incomingEdges,
  nodeInputStamp,
  nodeStatus,
  pruneUnusedGraphDocuments,
  registerGraphDocument,
  selectAi2DTargets,
} from '../public/node-graph.mjs';
import {
  buildNodeGraphViewsPrompt,
  computeLockedNodesForViews,
} from '../public/node-graph-prompts.mjs';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = path.join(REPO_ROOT, 'scripts', 'node-graph-cli.mjs');

// Valid 1x1 RGBA PNGs with distinct pixel colors so SHA-256 digests differ cleanly
const PNG_RED_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==',
  'base64'
);
const PNG_BLUE_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPj/HwADBwIAMCbHYQAAAABJRU5ErkJggg==',
  'base64'
);
const PNG_GREEN_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
);

const JP_KR_REGEX = /[\u3040-\u30ff\uac00-\ud7af]/;

test('split_refine_pipeline template & existing template node count invariants', () => {
  const std = createTemplateGraph('standard_split');
  assert.equal(std.nodes.length, 10, 'standard_split must keep 10 nodes');

  const deluxe = createTemplateGraph('deluxe_composite');
  assert.equal(deluxe.nodes.length, 16, 'deluxe_composite must keep 16 nodes');

  assert.equal(BUILTIN_BRANCH_PRESETS[0].id, 'builtin_face_hd', 'builtin_face_hd must stay first');
  assert.ok(
    BUILTIN_BRANCH_PRESETS.some(b => b.id === 'builtin_split_refine_hard_surface'),
    'hard-surface staged branch preset should be registered'
  );

  const staged = createTemplateGraph('split_refine_pipeline');
  const designs = staged.nodes.filter(n => n.type === 'part_design');
  const views = staged.nodes.filter(n => n.type === 'part_views');
  assert.equal(designs.length, 2);
  assert.equal(views.length, 2);
  assert.equal(designs[0].params.surfaceType, 'hard_surface');

  for (const pv of views) {
    const se = incomingEdges(staged, pv.id, 'source')[0];
    assert.ok(se, 'part_views must have upstream source edge');
    const up = getNode(staged, se.fromNode);
    assert.equal(up?.type, 'part_design', 'part_views in split_refine_pipeline must wire from part_design');
  }
});

test('two-stage nodeStatus, selectAi2DTargets priority, revision rollback invalidation & locks', async () => {
  const proj = createNewProject({name: 'HardSurfaceSword'});
  proj.nodeGraph = createTemplateGraph('split_refine_pipeline');
  const files = new Map();
  const g = ensureNodeGraph(proj);

  const src = g.nodes.find(n => n.type === 'source_image');
  const [pd1, pd2] = g.nodes.filter(n => n.type === 'part_design');
  const pv1 = g.nodes.find(n => n.type === 'part_views' && incomingEdges(g, n.id, 'source')[0]?.fromNode === pd1.id);

  // Before source upload: part_design waiting on source_image, part_views waiting on part_design
  assert.equal(nodeStatus(g, pd1.id).state, 'waiting');
  assert.equal(nodeStatus(g, pv1.id).state, 'waiting');
  assert.match(nodeStatus(g, pv1.id).label, /拆分件/);

  // Upload source image -> Stage 1 part_design nodes turn dirty; selectAi2DTargets prioritizes Stage 1
  const srcDoc = await registerGraphDocument(proj, files, 'concept.png', new Uint8Array(PNG_RED_1X1), 'source_image');
  src.data.image = {...srcDoc, mime: 'image/png', width: 1, height: 1};

  assert.equal(nodeStatus(g, pd1.id).state, 'dirty');
  assert.equal(nodeStatus(g, pv1.id).state, 'waiting');

  const stage1Sel = selectAi2DTargets(g, null);
  assert.equal(stage1Sel.stage, 'part_design');
  assert.deepEqual(stage1Sel.targets.map(n => n.id), [pd1.id, pd2.id]);
  assert.ok(stage1Sel.deferredViewCount >= 2, 'downstream view nodes must be deferred during Stage 1');

  const stage1Locks = computeLockedNodesForViews(g, null);
  assert.deepEqual(stage1Locks.targetNodeIds, [pd1.id, pd2.id]);
  assert.ok(stage1Locks.lockedNodeIds.includes(src.id));
  assert.ok(!stage1Locks.lockedNodeIds.includes(pv1.id), 'downstream part_views must not lock during Stage 1');

  // Complete both part_design nodes with v1 -> Stage 2 views become targets automatically
  const d1v1 = await registerGraphDocument(proj, files, 'pd1-v1.png', new Uint8Array(PNG_BLUE_1X1), 'part_design');
  pd1.data.revisions = [{id: 'rev_1', label: 'v1', note: 'initial', ...d1v1, mime: 'image/png', width: 1, height: 1}];
  pd1.data.selectedRevisionId = 'rev_1';
  pd1.data.image = {...d1v1, mime: 'image/png', width: 1, height: 1};
  pd1.data.completedStamp = nodeInputStamp(g, pd1.id);

  const d2v1 = await registerGraphDocument(proj, files, 'pd2-v1.png', new Uint8Array(PNG_GREEN_1X1), 'part_design');
  pd2.data.revisions = [{id: 'rev_a', label: 'v1', note: 'initial', ...d2v1, mime: 'image/png', width: 1, height: 1}];
  pd2.data.selectedRevisionId = 'rev_a';
  pd2.data.image = {...d2v1, mime: 'image/png', width: 1, height: 1};
  pd2.data.completedStamp = nodeInputStamp(g, pd2.id);

  assert.equal(nodeStatus(g, pd1.id).state, 'ready');
  assert.equal(nodeStatus(g, pv1.id).state, 'dirty');

  const stage2Sel = selectAi2DTargets(g, null);
  assert.equal(stage2Sel.stage, 'views');
  assert.ok(stage2Sel.targets.some(n => n.id === pv1.id));

  // Mark pv1 ready, then add v2 and rollback v2 -> v1 on pd1: pv1 MUST flip dirty!
  for (const k of ['front', 'left', 'right', 'back']) {
    pv1.data.views[k] = {...d1v1, mime: 'image/png', width: 1, height: 1};
  }
  pv1.data.completedStamp = nodeInputStamp(g, pv1.id);
  assert.equal(nodeStatus(g, pv1.id).state, 'ready');

  const d1v2 = await registerGraphDocument(proj, files, 'pd1-v2.png', new Uint8Array(PNG_GREEN_1X1), 'part_design');
  pd1.data.revisions.push({id: 'rev_2', label: 'v2', note: 'bevel refine', ...d1v2, mime: 'image/png', width: 1, height: 1});
  pd1.data.selectedRevisionId = 'rev_2';
  pd1.data.image = {...d1v2, mime: 'image/png', width: 1, height: 1};
  assert.equal(nodeStatus(g, pv1.id).state, 'dirty', 'switching part_design revision must invalidate downstream part_views');

  // Editing refinePrompt on pd1 turns ONLY pd1 dirty and returns Stage 1 for pd1 alone
  pd1.params.refinePrompt = 'Add crisp hexagonal rivets and sharper bevels';
  assert.equal(nodeStatus(g, pd1.id).state, 'dirty');
  assert.match(nodeStatus(g, pd1.id).label, /细化迭代/);
  const refineSel = selectAi2DTargets(g, null);
  assert.equal(refineSel.stage, 'part_design');
  assert.deepEqual(refineSel.targets.map(n => n.id), [pd1.id]);

  // Prune & validate must preserve BOTH v1 and v2 revisions
  pruneUnusedGraphDocuments(proj, files);
  assert.doesNotThrow(() => validateProject(proj));
  assert.ok(files.has(d1v1.path), 'v1 revision binary must NOT be pruned');
  assert.ok(files.has(d1v2.path), 'v2 revision binary must be preserved');
});

test('CLI export-inputs + register-designs/register-views v1->v2 roundtrip & bilingual prompts', async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mgem-part-design-test-'));
  t.after(async () => {
    await fs.rm(tmp, {recursive: true, force: true});
  });

  const proj = createNewProject({name: 'MechaBlade'});
  proj.nodeGraph = createTemplateGraph('split_refine_pipeline');
  const files = new Map();
  const g = ensureNodeGraph(proj);
  const src = g.nodes.find(n => n.type === 'source_image');
  const [pd1] = g.nodes.filter(n => n.type === 'part_design');
  const pv1 = g.nodes.find(n => n.type === 'part_views' && incomingEdges(g, n.id, 'source')[0]?.fromNode === pd1.id);

  const srcDoc = await registerGraphDocument(proj, files, 'mecha.png', new Uint8Array(PNG_RED_1X1), 'source_image');
  src.data.image = {...srcDoc, mime: 'image/png', width: 1, height: 1};

  // Phase A (Initial Split) prompts in both zh-CN and en
  const reqStub = {id: 'req-phase-a'};
  const zhPhaseA = buildNodeGraphViewsPrompt(reqStub, REPO_ROOT, 'http://127.0.0.1:8766', proj, [pd1.id], 'zh-CN');
  const enPhaseA = buildNodeGraphViewsPrompt(reqStub, REPO_ROOT, 'http://127.0.0.1:8766', proj, [pd1.id], 'en');
  assert.ok(zhPhaseA.includes('morphogem-part-split-refine/SKILL.md'));
  assert.ok(zhPhaseA.includes('--single'));
  assert.ok(zhPhaseA.includes('register-designs'));
  assert.ok(zhPhaseA.includes('BlenderMCP'));
  assert.ok(!JP_KR_REGEX.test(zhPhaseA), 'zh-CN prompt must contain zero JP/KR characters');
  assert.ok(enPhaseA.includes('PHASE A — INITIAL PART SPLIT'));
  assert.ok(enPhaseA.includes('--single'));
  assert.ok(enPhaseA.includes('BlenderMCP'));
  assert.ok(!JP_KR_REGEX.test(enPhaseA), 'en prompt must contain zero JP/KR characters');

  // Save initial .mgem and run CLI register-designs for v1
  const mgemPath = path.join(tmp, 'project.mgem');
  const packed0 = await packProject(proj, files);
  await fs.writeFile(mgemPath, packed0.bytes);

  const v1Png = path.join(tmp, 'pd1-v1.png');
  const v2Png = path.join(tmp, 'pd1-v2.png');
  await fs.writeFile(v1Png, PNG_BLUE_1X1);
  await fs.writeFile(v2Png, PNG_GREEN_1X1);

  const reg1Json = path.join(tmp, 'register-v1.json');
  await fs.writeFile(reg1Json, JSON.stringify({
    input: mgemPath,
    nodes: [{nodeId: pd1.id, designImage: v1Png, revisionLabel: 'v1', revisionNote: 'Initial split'}],
  }));
  await execFileAsync(process.execPath, [CLI_PATH, 'register-designs', reg1Json, mgemPath]);

  // Verify export-inputs exports BOTH `<pd1.id>.png` AND `<pd1.id>_current_design.png`
  const outInputsDir = path.join(tmp, 'graph_inputs');
  const {stdout: expOut} = await execFileAsync(process.execPath, [CLI_PATH, 'export-inputs', mgemPath, outInputsDir]);
  const expJson = JSON.parse(expOut);
  const pdExport = expJson.inputs.find(x => x.nodeId === pd1.id && x.type === 'part_design');
  assert.ok(pdExport, 'export-inputs must export part_design image');
  await fs.access(path.join(outInputsDir, `${pd1.id}.png`));
  await fs.access(path.join(outInputsDir, `${pd1.id}_current_design.png`));

  // Load back, add refinePrompt, verify Phase B prompt references `_current_design.png` & `v2`
  const afterV1 = await unpackProject(await fs.readFile(mgemPath));
  const pd1Live = getNode(afterV1.project.nodeGraph, pd1.id);
  pd1Live.params.refinePrompt = 'Sharpen blade fuller groove and add bolt heads on hilt';
  pd1Live.params.refineMode = 'keep_silhouette';
  const zhPhaseB = buildNodeGraphViewsPrompt(reqStub, REPO_ROOT, 'http://127.0.0.1:8766', afterV1.project, [pd1.id], 'zh-CN');
  const enPhaseB = buildNodeGraphViewsPrompt(reqStub, REPO_ROOT, 'http://127.0.0.1:8766', afterV1.project, [pd1.id], 'en');
  assert.ok(zhPhaseB.includes(`${pd1.id}_current_design.png`));
  assert.ok(zhPhaseB.includes('v2'));
  assert.ok(zhPhaseB.includes('Sharpen blade fuller groove'));
  assert.ok(enPhaseB.includes('PHASE B — ITERATIVE DESIGN REFINEMENT'));
  assert.ok(enPhaseB.includes(`${pd1.id}_current_design.png`));
  assert.ok(!JP_KR_REGEX.test(zhPhaseB));
  assert.ok(!JP_KR_REGEX.test(enPhaseB));

  // Verify Stage 2 downstream part_views prompt locks 100% to `<pd1.id>.png` + Hard-Surface multi-view rule
  const zhStage2 = buildNodeGraphViewsPrompt(reqStub, REPO_ROOT, 'http://127.0.0.1:8766', afterV1.project, [pv1.id], 'zh-CN');
  const enStage2 = buildNodeGraphViewsPrompt(reqStub, REPO_ROOT, 'http://127.0.0.1:8766', afterV1.project, [pv1.id], 'en');
  assert.ok(zhStage2.includes(`${pd1.id}.png`));
  assert.ok(zhStage2.includes('严格锁定上游已细化拆分件母版'));
  assert.ok(enStage2.includes('LOCKED TO UPSTREAM REFINED PART MASTER'));
  assert.ok(enStage2.includes(`${pd1.id}.png`));

  // Register v2 via `register-views` (testing unified command compatibility)
  const reg2Json = path.join(tmp, 'register-v2.json');
  await fs.writeFile(reg2Json, JSON.stringify({
    input: mgemPath,
    nodes: [{nodeId: pd1.id, designImage: v2Png, revisionLabel: 'v2', revisionNote: 'Sharpened bolts'}],
  }));
  await execFileAsync(process.execPath, [CLI_PATH, 'register-views', reg2Json, mgemPath]);

  const afterV2 = await unpackProject(await fs.readFile(mgemPath));
  assert.doesNotThrow(() => validateProject(afterV2.project));
  const pd1Final = getNode(afterV2.project.nodeGraph, pd1.id);
  assert.equal(pd1Final.data.revisions.length, 2);
  assert.equal(pd1Final.data.revisions[0].label, 'v1');
  assert.equal(pd1Final.data.revisions[1].label, 'v2');
  assert.equal(pd1Final.data.selectedRevisionId, pd1Final.data.revisions[1].id);
  assert.equal(pd1Final.data.image.sha256, pd1Final.data.revisions[1].sha256);
  assert.ok(afterV2.files.has(pd1Final.data.revisions[0].path), 'v1 binary must stay packed in .mgem');
  assert.ok(afterV2.files.has(pd1Final.data.revisions[1].path), 'v2 binary must stay packed in .mgem');
});
