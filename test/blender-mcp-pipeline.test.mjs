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
  autoLayoutNodeGraph,
  connectPorts,
  connectedAssemblyMeshes,
  createNode,
  createTemplateGraph,
  disconnectEdge,
  ensureNodeGraph,
  estimateNodeSize,
  getNode,
  getViewKeysForNode,
  incomingEdges,
  isMeshNodeType,
  nodeInputStamp,
  nodeStatus,
  pruneUnusedGraphDocuments,
  registerGraphDocument,
  resolveDownstreamScorerNode,
  resolveNodeOverlaps,
  resolveUpstreamMeshNode,
  resolveUpstreamViewsNode,
  selectAiPipelineTargets,
  syncAutoSplitDownstreamBranches,
} from '../public/node-graph.mjs';
import {
  buildNodeGraphViewsPrompt,
  computeLockedNodesForViews,
} from '../public/node-graph-prompts.mjs';
import {computePreviewCacheKey} from '../server-blender.mjs';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = path.join(REPO_ROOT, 'scripts', 'node-graph-cli.mjs');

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

// Minimal valid Kaydara FBX Binary header (v7400) for roundtrip tests
function buildDummyFbxBytes(tag = 'clay') {
  const buf = Buffer.alloc(128, 0);
  buf.write('Kaydara FBX Binary  \0', 0, 'ascii');
  buf[21] = 0x1a;
  buf[22] = 0x00;
  buf.writeUInt32LE(7400, 23);
  buf.write(tag, 40, 'ascii');
  return buf;
}

const JP_KR_REGEX = /[\u3040-\u30ff\uac00-\ud7af]/;

test('blender_mcp_auto_pipeline topology & backward compatibility invariants', () => {
  assert.equal(BUILTIN_BRANCH_PRESETS[0].id, 'builtin_face_hd');
  assert.ok(BUILTIN_BRANCH_PRESETS.some(b => b.id === 'builtin_blender_mcp_scored_branch'));

  const g = createTemplateGraph('blender_mcp_auto_pipeline');
  const autoSplits = g.nodes.filter(n => n.type === 'auto_split');
  const designs = g.nodes.filter(n => n.type === 'part_design');
  const views = g.nodes.filter(n => n.type === 'part_views');
  const models = g.nodes.filter(n => n.type === 'blender_model');
  const scorers = g.nodes.filter(n => n.type === 'model_scorer');
  const clayAssemblies = g.nodes.filter(n => n.type === 'clay_assembly');

  assert.equal(autoSplits.length, 1);
  assert.equal(designs.length, 2);
  assert.equal(views.length, 2);
  assert.equal(models.length, 2);
  assert.equal(scorers.length, 2);
  assert.equal(clayAssemblies.length, 1, 'blender_mcp_auto_pipeline must include the pre-coloring clay_assembly checkpoint node');
  assert.ok(designs.every(d => d.params.requireConfirm === true));
  assert.ok(views.every(v => getViewKeysForNode(v).length === 6));
  assert.ok(models.every(m => m.params.stage === 'clay' && m.params.enableClayAssembly === true));
  assert.ok(scorers.every(s => s.params.targetScore === 88));
});

test('End-to-end Auto_AI_Model pipeline: auto_split -> confirm gate -> 6-views -> clay/coloring/material threshold loop', async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mgem-bmcp-test-'));
  t.after(async () => {
    await fs.rm(tmp, {recursive: true, force: true});
  });

  const cliEnv = {
    ...process.env,
    MORPHOGEM_SETTINGS_FILE: path.join(tmp, 'empty-settings.json'),
    MORPHOGEM_TOOLS_DIR: path.join(tmp, 'empty-tools'),
    BLENDER: '',
  };
  const runCli = args => execFileAsync(process.execPath, [CLI_PATH, ...args], {env: cliEnv});

  const proj = createNewProject({name: 'MechaCannon', preset: 'blender_mcp_auto_pipeline'});
  const files = new Map();
  const g = ensureNodeGraph(proj);

  const src = g.nodes.find(n => n.type === 'source_image');
  const autoSplit = g.nodes.find(n => n.type === 'auto_split');

  // Upload concept art -> Stage 0 prioritizes `auto_split`
  const srcDoc = await registerGraphDocument(proj, files, 'cannon.png', new Uint8Array(PNG_RED_1X1), 'source_image');
  src.data.image = {...srcDoc, mime: 'image/png', width: 1, height: 1};

  const sel0 = selectAiPipelineTargets(g, null);
  assert.equal(sel0.stage, 'auto_split');
  assert.deepEqual(sel0.targets.map(n => n.id), [autoSplit.id]);

  const reqStub = {id: 'req-bmcp-1'};
  const zhSplitPrompt = buildNodeGraphViewsPrompt(reqStub, REPO_ROOT, 'http://127.0.0.1:8766', proj, null, 'zh-CN');
  const enSplitPrompt = buildNodeGraphViewsPrompt(reqStub, REPO_ROOT, 'http://127.0.0.1:8766', proj, null, 'en');
  assert.ok(zhSplitPrompt.includes('register-auto-split'));
  assert.ok(zhSplitPrompt.includes('morphogem-auto-split-bom/SKILL.md'));
  assert.ok(enSplitPrompt.includes('Stage 0: AI Auto Part-Split BOM Planning'));
  assert.ok(!JP_KR_REGEX.test(zhSplitPrompt));
  assert.ok(!JP_KR_REGEX.test(enSplitPrompt));

  // Save .mgem and run CLI `register-auto-split` to spawn a 3rd BOM part branch!
  const mgemPath = path.join(tmp, 'project.mgem');
  await fs.writeFile(mgemPath, (await packProject(proj, files)).bytes);

  const splitCfgPath = path.join(tmp, 'split.json');
  await fs.writeFile(splitCfgPath, JSON.stringify({
    input: mgemPath,
    nodes: [{
      nodeId: autoSplit.id,
      summaryNote: 'Decomposed into 3 mechanical parts',
      autoSpawn: true,
      bomParts: [
        {partId: 'part_hard_surface_a', partName: '主炮管组件', surfaceType: 'hard_surface', symmetryX: true, viewCount: 6},
        {partId: 'part_module_b', partName: '侧翼护盾', surfaceType: 'hard_surface', symmetryX: true, viewCount: 6},
        {partId: 'part_reactor_c', partName: '能源核心舱', surfaceType: 'hard_surface', symmetryX: false, viewCount: 6},
      ],
    }],
  }));
  await runCli(['register-auto-split', splitCfgPath, mgemPath]);

  const afterSplit = await unpackProject(await fs.readFile(mgemPath));
  const g1 = afterSplit.project.nodeGraph;
  const designs = g1.nodes.filter(n => n.type === 'part_design');
  assert.equal(designs.length, 3, 'register-auto-split must spawn the 3rd BOM branch cleanly');
  assert.equal(nodeStatus(g1, autoSplit.id).state, 'ready');

  // Stage 1: register v1 design on all 3 part_design nodes via CLI `register-designs`
  const v1Png = path.join(tmp, 'design_v1.png');
  await fs.writeFile(v1Png, PNG_BLUE_1X1);
  const regDesPath = path.join(tmp, 'reg_designs.json');
  await fs.writeFile(regDesPath, JSON.stringify({
    input: mgemPath,
    nodes: designs.map(d => ({nodeId: d.id, designImage: v1Png, revisionLabel: 'v1'})),
  }));
  await runCli(['register-designs', regDesPath, mgemPath]);

  const afterDesign = await unpackProject(await fs.readFile(mgemPath));
  const g2 = afterDesign.project.nodeGraph;
  const pd0 = g2.nodes.find(n => n.id === designs[0].id);
  const pv0 = g2.nodes.find(n => n.type === 'part_views' && incomingEdges(g2, n.id, 'source')[0]?.fromNode === pd0.id);
  const bm0 = g2.nodes.find(n => n.type === 'blender_model' && incomingEdges(g2, n.id, 'views')[0]?.fromNode === pv0.id);
  const sc0 = resolveDownstreamScorerNode(g2, bm0.id);

  // CONFIRMATION GATE CHECK: unconfirmed part_design MUST hold downstream part_views in waiting!
  assert.equal(pd0.data.confirmed, false, 'newly registered part_design must start unconfirmed');
  assert.equal(nodeStatus(g2, pd0.id).needsConfirm, true);
  assert.equal(nodeStatus(g2, pv0.id).state, 'waiting');
  assert.match(nodeStatus(g2, pv0.id).label, /确认定稿/);

  // Complete balance_views so global selector hits `await_confirm` cleanly
  const bal = g2.nodes.find(n => n.type === 'balance_views');
  for (const k of ['front', 'side', 'back']) {
    bal.data.views[k] = {...pd0.data.image};
  }
  bal.data.completedStamp = nodeInputStamp(g2, bal.id);
  const selGate = selectAiPipelineTargets(g2, null);
  assert.equal(selGate.stage, 'await_confirm', 'pipeline must pause for explicit user confirmation before multi-views');
  assert.equal(selGate.pendingConfirmNodes.length, 3);

  // Confirm all 3 designs -> downstream 6-view part_views unlock immediately!
  for (const d of g2.nodes.filter(n => n.type === 'part_design')) {
    d.data.confirmed = true;
  }
  assert.equal(nodeStatus(g2, pv0.id).state, 'dirty');
  assert.equal(selectAiPipelineTargets(g2, null).stage, 'views');

  // Populate 6 views on all part_views nodes -> pipeline automatically advances to `blender_mcp`!
  for (const pv of g2.nodes.filter(n => n.type === 'part_views')) {
    for (const vk of getViewKeysForNode(pv)) {
      pv.data.views[vk] = {...pd0.data.image};
    }
    pv.data.completedStamp = nodeInputStamp(g2, pv.id);
  }
  const selBmcp = selectAiPipelineTargets(g2, null);
  assert.equal(selBmcp.stage, 'blender_mcp');
  assert.ok(selBmcp.targets.some(n => n.id === bm0.id));

  const lockInfo = computeLockedNodesForViews(g2, [bm0.id]);
  assert.ok(lockInfo.lockedNodeIds.includes(bm0.id));
  assert.ok(lockInfo.lockedNodeIds.includes(sc0.id), 'paired model_scorer must lock alongside blender_model');
  assert.ok(lockInfo.lockedNodeIds.includes(pv0.id), 'upstream part_views must lock alongside blender_model');

  // Save updated .mgem and test 3-stage closed-loop scoring progression:
  // Round 1: Clay fails (76.5% < 88%) -> stays in `clay`, prompt injects RED/ORANGE defect boxes!
  await fs.writeFile(mgemPath, (await packProject(afterDesign.project, afterDesign.files)).bytes);
  const fbxClay1 = path.join(tmp, 'blade_clay_r1.fbx');
  const boardPng = path.join(tmp, 'clay_board.png');
  await fs.writeFile(fbxClay1, buildDummyFbxBytes('clay_r1'));
  await fs.writeFile(boardPng, PNG_GREEN_1X1);

  const stageCfg = path.join(tmp, 'stage_reg.json');
  await fs.writeFile(stageCfg, JSON.stringify({
    input: mgemPath,
    nodes: [{
      nodeId: bm0.id,
      scorerNodeId: sc0.id,
      stage: 'clay',
      fbx: fbxClay1,
      scoreReport: {
        score: 76.5,
        metrics: {sil_pct: 81.2, caliper_16_pct: 78.0, struct_edge_pct: 70.1, surface_shading_pct: 74.0},
        defects: [{id: '#1', view: 'front', cause: 'MISSING_GEOMETRY', bbox_px: [120, 200, 180, 260]}],
        surfaceDefects: [{id: 'S1', view: 'front', cause: 'HARD_FACET_OR_EXTRA_CREASE', bbox_px: [140, 140, 200, 200]}],
        boardPng,
      },
    }],
  }));
  await runCli(['register-blender-stage', stageCfg, mgemPath]);

  const afterR1 = await unpackProject(await fs.readFile(mgemPath));
  const bmR1 = getNode(afterR1.project.nodeGraph, bm0.id);
  const scR1 = getNode(afterR1.project.nodeGraph, sc0.id);
  assert.equal(bmR1.params.stage, 'clay', 'must stay on clay stage when score < targetScore');
  assert.equal(scR1.data.passed, false);
  assert.equal(scR1.data.currentScore, 76.5);
  assert.ok(scR1.data.boardImage?.path, 'audit board PNG must be stored inside .mgem');

  const zhLoopPrompt = buildNodeGraphViewsPrompt(reqStub, REPO_ROOT, 'http://127.0.0.1:8766', afterR1.project, [bm0.id], 'zh-CN');
  const enLoopPrompt = buildNodeGraphViewsPrompt(reqStub, REPO_ROOT, 'http://127.0.0.1:8766', afterR1.project, [bm0.id], 'en');
  assert.ok(zhLoopPrompt.includes('76.5%'));
  assert.ok(zhLoopPrompt.includes('MISSING_GEOMETRY'));
  assert.ok(zhLoopPrompt.includes('HARD_FACET_OR_EXTRA_CREASE'));
  assert.ok(zhLoopPrompt.includes('score-blender-node'));
  assert.ok(enLoopPrompt.includes('HARD_FACET_OR_EXTRA_CREASE'));
  assert.ok(!JP_KR_REGEX.test(zhLoopPrompt));
  assert.ok(!JP_KR_REGEX.test(enLoopPrompt));

  // Round 2: Clay passes (90.4% >= 88%) -> auto-advances to Stage 2 `clay_assembly` (Pre-Coloring Clay Assembly)!
  const fbxClay2 = path.join(tmp, 'blade_clay_r2.fbx');
  await fs.writeFile(fbxClay2, buildDummyFbxBytes('clay_r2'));
  await fs.writeFile(stageCfg, JSON.stringify({
    input: mgemPath,
    nodes: [{
      nodeId: bm0.id,
      scorerNodeId: sc0.id,
      stage: 'clay',
      fbx: fbxClay2,
      scoreReport: {score: 90.4, metrics: {sil_pct: 93.2}, defects: [], surfaceDefects: [], boardPng},
    }],
  }));
  await runCli(['register-blender-stage', stageCfg, mgemPath]);
  const afterR2 = await unpackProject(await fs.readFile(mgemPath));
  assert.equal(getNode(afterR2.project.nodeGraph, bm0.id).params.stage, 'clay_assembly', 'Clay pass must unlock Stage 2 Clay Assembly before per-part coloring');
  assert.equal(getNode(afterR2.project.nodeGraph, bm0.id).data.completedStages.clay, true);

  // Stage 2: Verify Clay Assembly prompt explicitly forbids merging meshes & calls `register-clay-assembly`, then register placements & advance to per-part coloring!
  const clayAsmNode = afterR2.project.nodeGraph.nodes.find(n => n.type === 'clay_assembly');
  assert.ok(clayAsmNode);
  const zhClayAsmPrompt = buildNodeGraphViewsPrompt(reqStub, REPO_ROOT, 'http://127.0.0.1:8766', afterR2.project, [clayAsmNode.id], 'zh-CN');
  const enClayAsmPrompt = buildNodeGraphViewsPrompt(reqStub, REPO_ROOT, 'http://127.0.0.1:8766', afterR2.project, [clayAsmNode.id], 'en');
  assert.ok(zhClayAsmPrompt.includes('register-clay-assembly'));
  assert.ok(zhClayAsmPrompt.includes('分件上色'));
  assert.ok(enClayAsmPrompt.includes('register-clay-assembly'));
  assert.ok(!JP_KR_REGEX.test(zhClayAsmPrompt));
  assert.ok(!JP_KR_REGEX.test(enClayAsmPrompt));

  const clayAsmCfg = path.join(tmp, 'clay_asm.json');
  await fs.writeFile(clayAsmCfg, JSON.stringify({
    input: mgemPath,
    clayAssemblyNodeId: clayAsmNode.id,
    targetHeight: 1.72,
    confirm: true,
    summaryNote: '主炮管与侧翼白模接口对齐完成，保持独立分件进入分件上色',
    previewPng: boardPng,
    parts: [{
      nodeId: bm0.id,
      position: [0.02, -0.01, 1.18],
      rotation: [0, 0, 5],
      scale: 1.04,
    }],
  }));
  await runCli(['register-clay-assembly', clayAsmCfg, mgemPath]);
  const afterClayAsm = await unpackProject(await fs.readFile(mgemPath));
  assert.equal(getNode(afterClayAsm.project.nodeGraph, bm0.id).params.stage, 'coloring', 'Confirming clay_assembly must advance independent part to Stage 3 Per-Part Coloring');
  assert.equal(getNode(afterClayAsm.project.nodeGraph, bm0.id).data.completedStages.clay_assembly, true);
  assert.deepEqual(afterClayAsm.project.placements[bm0.id].position, [0.02, -0.01, 1.18]);
  assert.equal(getNode(afterClayAsm.project.nodeGraph, clayAsmNode.id).data.confirmed, true);
  assert.ok(getNode(afterClayAsm.project.nodeGraph, clayAsmNode.id).data.previewImage?.path);

  // Round 3: Per-Part Coloring passes (89.1% >= 88%) -> auto-advances to `material`!
  const fbxCol = path.join(tmp, 'blade_col.fbx');
  await fs.writeFile(fbxCol, buildDummyFbxBytes('coloring'));
  await fs.writeFile(stageCfg, JSON.stringify({
    input: mgemPath,
    nodes: [{
      nodeId: bm0.id,
      scorerNodeId: sc0.id,
      stage: 'coloring',
      fbx: fbxCol,
      resources: [v1Png],
      scoreReport: {score: 89.1, metrics: {col_pct: 91.0, mean_delta_e: 4.2}, defects: [], boardPng},
    }],
  }));
  await runCli(['register-blender-stage', stageCfg, mgemPath]);
  const afterR3 = await unpackProject(await fs.readFile(mgemPath));
  assert.equal(getNode(afterR3.project.nodeGraph, bm0.id).params.stage, 'material', 'Coloring pass must unlock Material stage');

  // Round 4: Material passes (92.0% >= 88%) -> allStagesPassed = true & Assembly receives mesh through model_scorer -> clay_assembly!
  const fbxMat = path.join(tmp, 'blade_mat.fbx');
  await fs.writeFile(fbxMat, buildDummyFbxBytes('material_final'));
  await fs.writeFile(stageCfg, JSON.stringify({
    input: mgemPath,
    nodes: [{
      nodeId: bm0.id,
      scorerNodeId: sc0.id,
      stage: 'material',
      fbx: fbxMat,
      resources: [v1Png],
      scoreReport: {score: 92.0, metrics: {sil_pct: 94.0, col_pct: 91.5, spec_pct: 89.2, bump_pct: 90.0}, defects: [], boardPng},
    }],
  }));
  await runCli(['register-blender-stage', stageCfg, mgemPath]);

  const finalUnpacked = await unpackProject(await fs.readFile(mgemPath));
  const fg = finalUnpacked.project.nodeGraph;
  const fSc = getNode(fg, sc0.id);
  assert.equal(fSc.data.allStagesPassed, true);
  assert.equal(fSc.data.history.length, 4);

  const asmMeshes = connectedAssemblyMeshes(fg);
  assert.equal(asmMeshes.length, 1, 'assembly_export must receive blender_model candidate transparently through model_scorer');
  assert.equal(asmMeshes[0].meshNodeId, bm0.id);
  assert.equal(asmMeshes[0].scoreInfo.score, 92.0);
  assert.equal(asmMeshes[0].scoreInfo.allStagesPassed, true);

  // Prune & validate must preserve scorer boardImage & FBX/texture resources
  pruneUnusedGraphDocuments(finalUnpacked.project, finalUnpacked.files);
  assert.doesNotThrow(() => validateProject(finalUnpacked.project));
  assert.ok(finalUnpacked.files.has(fSc.data.boardImage.path));
});

test('Zero JP/KR characters & zero hardcoded D:\\ paths across new Skills and atomic_blender_mcp', async () => {
  const filesToAudit = [
    path.join(REPO_ROOT, 'skills', 'morphogem-auto-split-bom', 'SKILL.md'),
    path.join(REPO_ROOT, 'skills', 'morphogem-part-split-refine', 'SKILL.md'),
    path.join(REPO_ROOT, 'skills', 'morphogem-blender-mcp-modeling', 'SKILL.md'),
    path.join(REPO_ROOT, 'docs', 'WORKFLOW_RETROSPECTIVE_BLENDERMCP.md'),
    path.join(REPO_ROOT, 'atomic_blender_mcp', 'blender_bridge.py'),
    path.join(REPO_ROOT, 'atomic_blender_mcp', 'atomic_blender_addon.py'),
    path.join(REPO_ROOT, 'atomic_blender_mcp', 'lookdev_pipeline.py'),
    path.join(REPO_ROOT, 'atomic_blender_mcp', 'pbr_map_generator.py'),
    path.join(REPO_ROOT, 'atomic_blender_mcp', 'mcp_server.py'),
    path.join(REPO_ROOT, 'scripts', 'export-node-graph.py'),
  ];
  for (const fp of filesToAudit) {
    const txt = await fs.readFile(fp, 'utf8');
    assert.ok(!JP_KR_REGEX.test(txt), `Found forbidden JP/KR characters in ${fp}`);
    assert.ok(!/d:\\(model_blender|morphogem|ai_tripo)/i.test(txt), `Found hardcoded D:\\ path in ${fp}`);
  }
});

test('computePreviewCacheKey includes sorted texture resource hashes while preserving base key without resources', () => {
  const baseSha = 'a'.repeat(64);
  assert.equal(computePreviewCacheKey(baseSha, []), baseSha);
  assert.equal(computePreviewCacheKey('invalid'), null);

  const k1 = computePreviewCacheKey(baseSha, [
    {name: 'tex/T_Albedo.png', data: PNG_RED_1X1},
    {name: 'T_Metallic.png', data: PNG_BLUE_1X1},
  ]);
  const k1Reordered = computePreviewCacheKey(baseSha, [
    {name: 'T_Metallic.png', data: PNG_BLUE_1X1},
    {name: 'other/T_Albedo.png', data: PNG_RED_1X1},
  ]);
  const k2Changed = computePreviewCacheKey(baseSha, [
    {name: 'T_Albedo.png', data: PNG_GREEN_1X1},
    {name: 'T_Metallic.png', data: PNG_BLUE_1X1},
  ]);

  assert.match(k1, /^[0-9a-f]{64}$/);
  assert.notEqual(k1, baseSha, 'Resource-backed preview cache key must differ from bare FBX hash');
  assert.equal(k1, k1Reordered, 'Cache key must be stable regardless of resource array order');
  assert.notEqual(k1, k2Changed, 'Updating texture bytes must invalidate previous preview GLB cache key');
});

function countOverlappingPairs(graph, {compact = false} = {}) {
  const boxes = graph.nodes.map(n => {
    const sz = estimateNodeSize(n, {compact});
    return {id: n.id, x1: n.x, y1: n.y, x2: n.x + sz.width, y2: n.y + sz.height};
  });
  let overlaps = 0;
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i];
      const b = boxes[j];
      const ox = Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1);
      const oy = Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1);
      if (ox > 0 && oy > 0) overlaps++;
    }
  }
  return overlaps;
}

test('All templates, 8-part BOM spawn, and autoLayoutNodeGraph produce zero overlapping node bounding boxes', () => {
  const presets = [
    'blender_mcp_auto_pipeline',
    'split_refine_pipeline',
    'deluxe_composite',
    'standard_split',
    'mask_custom_split',
    'single_prop',
  ];
  for (const p of presets) {
    const g = createTemplateGraph(p);
    assert.equal(countOverlappingPairs(g), 0, `Template ${p} must start with 0 overlapping node boxes`);
  }

  // Spawn 8 BOM parts into blender_mcp_auto_pipeline and verify zero overlaps!
  const big = createTemplateGraph('blender_mcp_auto_pipeline');
  const autoNode = big.nodes.find(n => n.type === 'auto_split');
  autoNode.data.bomParts = Array.from({length: 8}, (_, i) => ({
    partId: `bom_part_${i + 1}`,
    partName: `硬表面组件 ${i + 1}`,
    surfaceType: 'hard_surface',
    symmetryX: i % 2 === 0,
    viewCount: 6,
    splitHint: '独立拆出',
  }));
  syncAutoSplitDownstreamBranches(big, autoNode.id);
  assert.equal(countOverlappingPairs(big), 0, '8-part BOM pipeline must have 0 overlapping node boxes');

  // Intentionally stack all nodes onto the exact same coordinate, then test resolveNodeOverlaps & autoLayoutNodeGraph
  for (const n of big.nodes) { n.x = 400; n.y = 100; }
  assert.ok(countOverlappingPairs(big) > 0);
  resolveNodeOverlaps(big);
  assert.equal(countOverlappingPairs(big), 0, 'resolveNodeOverlaps must eliminate all vertical collisions');

  for (const n of big.nodes) { n.x = 200; n.y = 200; }
  autoLayoutNodeGraph(big, {compact: true});
  assert.equal(countOverlappingPairs(big, {compact: true}), 0, 'compact autoLayoutNodeGraph must produce 0 overlaps');
});

test('Pre-assembly model_preview node resolves upstream views/mesh, passes through to assembly_export, validates, and auto-layouts with 0 overlaps', async () => {
  const project = createNewProject({name: 'PreviewNodeTest', preset: 'blender_mcp_auto_pipeline'});
  const files = new Map();
  const g = ensureNodeGraph(project);

  const pv = g.nodes.find(n => n.type === 'part_views');
  const bm = g.nodes.find(n => n.type === 'blender_model');
  const sc = resolveDownstreamScorerNode(g, bm.id);
  const asm = g.nodes.find(n => n.type === 'assembly_export');
  assert.ok(pv && bm && sc && asm);

  // Populate 6 views + 3D mesh candidate
  for (const k of getViewKeysForNode(pv)) {
    pv.data.views[k] = await registerGraphDocument(project, files, `${k}.png`, new Uint8Array(PNG_RED_1X1), 'pv');
  }
  const meshDoc = await registerGraphDocument(project, files, 'clay_part.fbx', new Uint8Array(Buffer.from('Kaydara FBX Binary  \0', 'utf8')), 'bm');
  bm.data.candidates = [{id: 'cand_1', name: 'clay_part.fbx', stage: 'clay', ...meshDoc, resources: []}];
  bm.data.selectedId = 'cand_1';

  // Disconnect branch from downstream clay_assembly / assembly_export (pre-assembly state!)
  const outMeshEdges = g.edges.filter(e => e.fromNode === sc.id && e.fromPort === 'mesh');
  assert.ok(outMeshEdges.length >= 1);
  for (const e of outMeshEdges) disconnectEdge(g, e.id);
  assert.equal(connectedAssemblyMeshes(g).length, 0, 'Disconnected branch must not appear in assembly_export yet');

  // Wire into standalone model_preview node (no assembly wire, no explicit views wire!)
  const preview = createNode('model_preview', 2000, 120, {title: '单件白模预检'});
  g.nodes.push(preview);
  connectPorts(g, sc.id, 'mesh', preview.id, 'mesh');

  assert.equal(isMeshNodeType('model_preview'), true);
  assert.equal(resolveUpstreamMeshNode(g, preview.id)?.id, bm.id);
  assert.equal(resolveUpstreamViewsNode(g, preview.id)?.id, pv.id);
  assert.equal(nodeStatus(g, preview.id).state, 'ready');
  assert.ok(nodeInputStamp(g, preview.id).includes(meshDoc.sha256));

  // Connect model_preview downstream to assembly_export -> passthrough must preserve mesh + scorer
  connectPorts(g, preview.id, 'mesh', asm.id, 'meshes');
  const connected = connectedAssemblyMeshes(g);
  assert.equal(connected.length, 1);
  assert.equal(connected[0].meshNodeId, bm.id);
  assert.equal(connected[0].scorerNodeId, sc.id);

  // Auto-layout must place model_preview in its own preview column with 0 overlaps
  autoLayoutNodeGraph(g);
  assert.equal(countOverlappingPairs(g), 0, 'Pipeline with model_preview must have 0 overlaps');
  assert.ok(preview.x > sc.x, 'model_preview should sit to the right of model_scorer');
  assert.ok(asm.x > preview.x, 'assembly_export should sit to the right of model_preview');

  // Validate & pack/unpack roundtrip
  await validateProject(project, files);
  const packed = await packProject(project, files);
  const unpacked = await unpackProject(packed.bytes);
  assert.ok(unpacked.project.nodeGraph.nodes.some(n => n.type === 'model_preview'));
});
