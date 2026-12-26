import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {findVisionLauncher} from '../server/server-blender.mjs';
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
  isUpstreamWholeViewsNode,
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
import {encodeRgbaPng} from '../scripts/mask-and-ratio-guides.mjs';
import {computePreviewCacheKey} from '../server/server-blender.mjs';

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

function buildAsymLBracketOrthoPng(viewName, {misalignRight = false} = {}) {
  const S = 64;
  const rgba = new Uint8Array(S * S * 4);
  const inVol = (x, y, z) => (
    (x >= 10 && x <= 26 && y >= 10 && y <= 28 && z >= 8 && z <= 55) ||
    (x >= 26 && x <= 52 && y >= 14 && y <= 46 && z >= 36 && z <= 55) ||
    (x >= 38 && x <= 52 && y >= 36 && y <= 52 && z >= 20 && z <= 55)
  );
  const setPx = (px, py, r, g, b) => {
    const i = (py * S + px) * 4;
    rgba[i] = r; rgba[i + 1] = g; rgba[i + 2] = b; rgba[i + 3] = 255;
  };
  for (let py = 0; py < S; py++) {
    for (let px = 0; px < S; px++) {
      let hit = false;
      if (viewName === 'front') {
        for (let y = 0; y < S && !hit; y++) if (inVol(px, y, py)) hit = true;
      } else if (viewName === 'back') {
        for (let y = 0; y < S && !hit; y++) if (inVol(S - 1 - px, y, py)) hit = true;
      } else if (viewName === 'left') {
        for (let x = 0; x < S && !hit; x++) if (inVol(x, px, py)) hit = true;
      } else if (viewName === 'right') {
        const ySample = misalignRight ? px : (S - 1 - px);
        for (let x = 0; x < S && !hit; x++) if (inVol(x, ySample, py)) hit = true;
      } else if (viewName === 'top') {
        for (let z = 0; z < S && !hit; z++) if (inVol(px, S - 1 - py, z)) hit = true;
      } else if (viewName === 'bottom') {
        for (let z = 0; z < S && !hit; z++) if (inVol(px, py, z)) hit = true;
      }
      if (hit) setPx(px, py, 75, 135, 210);
    }
  }
  return encodeRgbaPng(S, S, rgba);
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
  const wholeBal = g.nodes.find(n => n.type === 'balance_views');

  assert.equal(autoSplits.length, 1);
  assert.ok(wholeBal, 'blender_mcp_auto_pipeline must include upstream balance_views');
  assert.equal(isUpstreamWholeViewsNode(g, wholeBal.id), true);
  assert.equal(wholeBal.params.viewCount, 6);
  assert.equal(wholeBal.params.requireConfirm, true);
  assert.equal(wholeBal.params.enableViewsAudit, true);
  assert.equal(wholeBal.params.viewsThreshold, 85);
  assert.equal(getViewKeysForNode(wholeBal).length, 6);
  assert.equal(autoSplits[0].params.maxParts, 8);
  assert.equal(autoSplits[0].params.enableSplitAudit, true);
  assert.equal(autoSplits[0].params.splitAuditThreshold, 85);
  assert.equal(autoSplits[0].params.enableViewsAudit, true);
  assert.equal(autoSplits[0].params.viewsAuditThreshold, 85);
  assert.equal(designs.length, 2);
  assert.equal(views.length, 2);
  assert.equal(models.length, 2);
  assert.equal(scorers.length, 2);
  assert.equal(clayAssemblies.length, 1, 'blender_mcp_auto_pipeline must include the pre-coloring clay_assembly checkpoint node');
  assert.ok(designs.every(d => d.params.requireConfirm === true && d.params.enableSplitAudit === true));
  assert.ok(views.every(v => getViewKeysForNode(v).length === 6 && v.params.enableViewsAudit === true && v.params.viewsThreshold === 85));
  assert.ok(models.every(m => m.params.stage === 'clay' && m.params.enableClayAssembly === true));
  assert.ok(scorers.every(s => s.params.targetScore === 88));
});

test('End-to-end Auto_AI_Model pipeline: whole_views -> confirm -> auto_split -> split_audit -> confirm -> 6-views -> clay/coloring/material loop', async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mgem-bmcp-test-'));
  t.after(async () => {
    await fs.rm(tmp, {recursive: true, force: true});
  });

  const cliEnv = {
    ...process.env,
    MORPHOGEM_SETTINGS_FILE: path.join(tmp, 'empty-settings.json'),
    MORPHOGEM_TOOLS_DIR: path.join(tmp, 'empty-tools'),
    MORPHOGEM_NO_BLENDER: '1',
    BLENDER: '',
  };
  const runCli = args => execFileAsync(process.execPath, [CLI_PATH, ...args], {env: cliEnv});

  const proj = createNewProject({name: 'MechaCannon', preset: 'blender_mcp_auto_pipeline'});
  const files = new Map();
  const g = ensureNodeGraph(proj);

  const src = g.nodes.find(n => n.type === 'source_image');
  const bal0 = g.nodes.find(n => n.type === 'balance_views');
  const autoSplit = g.nodes.find(n => n.type === 'auto_split');

  // Upload concept art -> Stage 0 prioritizes upstream Whole-Model 6-Views (`balance_views`) while `auto_split` waits!
  const srcDoc = await registerGraphDocument(proj, files, 'cannon.png', buildAsymLBracketOrthoPng('front'), 'source_image');
  src.data.image = {...srcDoc, mime: 'image/png', width: 64, height: 64};

  assert.equal(nodeStatus(g, bal0.id).state, 'dirty');
  assert.equal(nodeStatus(g, autoSplit.id).state, 'waiting');
  const sel0 = selectAiPipelineTargets(g, null);
  assert.equal(sel0.stage, 'views');
  assert.deepEqual(sel0.targets.map(n => n.id), [bal0.id]);

  // Complete all 6 whole-model views -> hits `await_confirm` gate BEFORE auto_split!
  for (const vk of getViewKeysForNode(bal0)) {
    bal0.data.views[vk] = {...srcDoc};
  }
  bal0.data.completedStamp = nodeInputStamp(g, bal0.id);
  const selBalGate = selectAiPipelineTargets(g, null);
  assert.equal(selBalGate.stage, 'await_confirm');
  assert.deepEqual(selBalGate.pendingConfirmNodes.map(n => n.id), [bal0.id]);

  // Confirm whole-model views -> now `auto_split` unlocks!
  bal0.data.confirmed = true;
  assert.equal(nodeStatus(g, autoSplit.id).state, 'dirty');
  const selSplit = selectAiPipelineTargets(g, null);
  assert.equal(selSplit.stage, 'auto_split');
  assert.deepEqual(selSplit.targets.map(n => n.id), [autoSplit.id]);

  const reqStub = {id: 'req-bmcp-1'};
  const zhSplitPrompt = buildNodeGraphViewsPrompt(reqStub, REPO_ROOT, 'http://127.0.0.1:8766', proj, null, 'zh-CN');
  const enSplitPrompt = buildNodeGraphViewsPrompt(reqStub, REPO_ROOT, 'http://127.0.0.1:8766', proj, null, 'en');
  assert.ok(zhSplitPrompt.includes('register-auto-split'));
  assert.ok(zhSplitPrompt.includes('morphogem-auto-split-bom/SKILL.md'));
  assert.ok(zhSplitPrompt.includes(bal0.id), 'auto_split prompt must list upstream whole-model ortho view paths');
  assert.ok(enSplitPrompt.includes('Stage 0: AI Auto Part-Split BOM Planning'));
  assert.ok(enSplitPrompt.includes('No Cross-Base Grouping'));
  assert.ok(!JP_KR_REGEX.test(zhSplitPrompt));
  assert.ok(!JP_KR_REGEX.test(enSplitPrompt));

  // Save .mgem and run CLI `register-auto-split` with mountBase + sourceBbox + guideBboxes to spawn a 3rd BOM branch!
  const mgemPath = path.join(tmp, 'project.mgem');
  await fs.writeFile(mgemPath, (await packProject(proj, files)).bytes);

  const splitCfgPath = path.join(tmp, 'split.json');
  await fs.writeFile(splitCfgPath, JSON.stringify({
    input: mgemPath,
    nodes: [{
      nodeId: autoSplit.id,
      summaryNote: 'Decomposed into 3 mechanical parts with explicit bases',
      autoSpawn: true,
      bomParts: [
        {
          partId: 'part_hard_surface_a',
          partName: '主炮管组件',
          surfaceType: 'hard_surface',
          symmetryX: true,
          viewCount: 6,
          mountBase: 'Upper turret trunnion socket',
          sourceBbox: [0.2, 0.2, 0.7, 0.7],
          guideBboxes: {front: [0.3, 0.2, 0.7, 0.6], top: [0.3, 0.3, 0.7, 0.7]},
        },
        {partId: 'part_module_b', partName: '侧翼护盾', surfaceType: 'hard_surface', symmetryX: true, viewCount: 6, mountBase: 'Side pylon hardpoint'},
        {partId: 'part_reactor_c', partName: '能源核心舱', surfaceType: 'hard_surface', symmetryX: false, viewCount: 6, mountBase: 'Rear deck bay'},
      ],
    }],
  }));
  await runCli(['register-auto-split', splitCfgPath, mgemPath]);

  const afterSplit = await unpackProject(await fs.readFile(mgemPath));
  const g1 = afterSplit.project.nodeGraph;
  const designs = g1.nodes.filter(n => n.type === 'part_design');
  assert.equal(designs.length, 3, 'register-auto-split must spawn the 3rd BOM branch cleanly');
  assert.equal(nodeStatus(g1, autoSplit.id).state, 'ready');
  assert.equal(designs[0].params.mountBase, 'Upper turret trunnion socket');
  assert.deepEqual(designs[0].params.sourceBbox, [0.2, 0.2, 0.7, 0.7]);
  assert.deepEqual(designs[0].params.guideBboxes?.top, [0.3, 0.3, 0.7, 0.7]);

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

  // AUDIT & CONFIRMATION GATE CHECK: unconfirmed & unaudited part_design MUST hold downstream part_views in waiting!
  assert.equal(pd0.data.confirmed, false, 'newly registered part_design must start unconfirmed');
  assert.equal(nodeStatus(g2, pd0.id).needsSplitAudit, true);
  assert.equal(nodeStatus(g2, pd0.id).needsConfirm, true);
  assert.equal(nodeStatus(g2, pv0.id).state, 'waiting');
  assert.match(nodeStatus(g2, pv0.id).label, /确认定稿/);

  // Test `prepare-split-audit` + `write-split-audit` hard-cap on HALLUCINATED_BASE, then passing score
  const prepWork = path.join(tmp, 'prep_audit');
  const {stdout: prepOut} = await execFileAsync(process.execPath, [CLI_PATH, 'prepare-split-audit', mgemPath, pd0.id, prepWork]);
  const prepJson = JSON.parse(prepOut);
  assert.equal(prepJson.ok, true);
  assert.ok(prepJson.board_path && prepJson.board_path.endsWith('.png'));

  const failAuditJson = path.join(tmp, 'split_fail.json');
  await fs.writeFile(failAuditJson, JSON.stringify({
    score: 88,
    hasHallucinatedBase: true,
    dimensionScores: {anti_hallucination: 55, topology_layout: 90, proportion_silhouette: 92, assembly_isolation: 75, style_albedo: 90},
    auditSummary: 'Invented flat slab joining antennas',
    defects: [{code: 'HALLUCINATED_BASE', severity: 0.9, cause: 'Joined separate roof antennas', fixAction: 'Keep true socket only'}],
    repairActions: ['Remove flat slab base'],
    recommendedFixPrompt: 'Remove invented plinth',
  }));
  await execFileAsync(process.execPath, [CLI_PATH, 'write-split-audit', mgemPath, pd0.id, failAuditJson, '--board', prepJson.board_path, '--output', mgemPath]);

  const afterFailAudit = await unpackProject(await fs.readFile(mgemPath));
  const pdFail = getNode(afterFailAudit.project.nodeGraph, pd0.id);
  assert.ok(pdFail.data.splitAudit.score <= 69, `HALLUCINATED_BASE must cap split score <= 69 (got ${pdFail.data.splitAudit.score})`);
  assert.equal(pdFail.data.splitAudit.passed, false);
  assert.equal(nodeStatus(afterFailAudit.project.nodeGraph, pd0.id).state, 'dirty');

  const passAuditJson = path.join(tmp, 'split_pass.json');
  await fs.writeFile(passAuditJson, JSON.stringify({
    score: 91,
    hasHallucinatedBase: false,
    bomOverGrouped: false,
    dimensionScores: {anti_hallucination: 94, topology_layout: 90, proportion_silhouette: 90, assembly_isolation: 92, style_albedo: 88},
    auditSummary: 'Accurate mountBase and clean silhouette',
    defects: [],
    repairActions: [],
    recommendedFixPrompt: '',
  }));
  await execFileAsync(process.execPath, [CLI_PATH, 'write-split-audit', mgemPath, pd0.id, passAuditJson, '--board', prepJson.board_path, '--output', mgemPath]);

  const afterPassAudit = await unpackProject(await fs.readFile(mgemPath));
  const g2p = afterPassAudit.project.nodeGraph;
  const pdPass = getNode(g2p, pd0.id);
  assert.equal(pdPass.data.splitAudit.passed, true);
  assert.ok(pdPass.data.splitAudit.score >= 85);
  assert.ok(pdPass.data.splitAudit.boardImage?.path, 'splitAudit.boardImage must be embedded inside .mgem');
  assert.equal(nodeStatus(g2p, pd0.id).splitAuditPassed, true);
  assert.equal(nodeStatus(g2p, pd0.id).needsConfirm, true);

  // Clear needsConfirm only via user confirmation -> downstream 6-view part_views unlock immediately!
  const selGate = selectAiPipelineTargets(g2p, null);
  assert.equal(selGate.stage, 'await_confirm', 'pipeline must pause for explicit user confirmation before multi-views');
  assert.equal(selGate.pendingConfirmNodes.length, 3);

  for (const d of g2p.nodes.filter(n => n.type === 'part_design')) {
    d.data.confirmed = true;
  }
  assert.equal(nodeStatus(g2p, pv0.id).state, 'dirty');
  assert.equal(selectAiPipelineTargets(g2p, null).stage, 'views');

  // Populate 6 views on all part_views nodes:
  // First give pv0 a misaligned `right` view (unflipped duplicate of `left`) -> `bm0` MUST stay waiting & views_audit must cap <= 69!
  const allPv = g2p.nodes.filter(n => n.type === 'part_views');
  for (const pv of allPv) {
    for (const vk of getViewKeysForNode(pv)) {
      const pngBytes = pv.id === pv0.id
        ? buildAsymLBracketOrthoPng(vk, {misalignRight: vk === 'right'})
        : new Uint8Array(PNG_BLUE_1X1);
      pv.data.views[vk] = {
        ...await registerGraphDocument(afterPassAudit.project, afterPassAudit.files, `${pv.id}_${vk}.png`, new Uint8Array(pngBytes), `${pv.id}-${vk}`),
        mime: 'image/png',
        width: pv.id === pv0.id ? 64 : 1,
        height: pv.id === pv0.id ? 64 : 1,
      };
    }
    pv.data.completedStamp = nodeInputStamp(g2p, pv.id);
    if (pv.id !== pv0.id) {
      pv.params.enableViewsAudit = false;
    }
  }
  assert.equal(nodeStatus(g2p, pv0.id).needsViewsAudit, true);
  assert.equal(nodeStatus(g2p, bm0.id).state, 'waiting', 'blender_model must wait until part_views passes views_audit');

  await fs.writeFile(mgemPath, (await packProject(afterPassAudit.project, afterPassAudit.files)).bytes);

  const viewsWorkFail = path.join(tmp, 'views_audit_fail');
  const {stdout: prepVOut1} = await execFileAsync(process.execPath, [CLI_PATH, 'prepare-views-audit', mgemPath, pv0.id, viewsWorkFail]);
  const prepV1 = JSON.parse(prepVOut1);
  assert.equal(prepV1.ok, true);
  assert.ok(prepV1.board_path && prepV1.board_path.endsWith('.png'));
  assert.ok(prepV1.autoDefects.some(d => d.code === 'SIDE_MIRROR_NOT_FLIPPED'), 'Must auto-detect SIDE_MIRROR_NOT_FLIPPED on unflipped right view');

  const viewsFailJson = path.join(tmp, 'views_fail.json');
  await fs.writeFile(viewsFailJson, JSON.stringify({
    score: 92,
    hasFatalMisalignment: false,
    dimensionScores: {whole_model_consistency: 92, cross_view_alignment: 92, mirror_orientation: 92, ortho_purity: 92, design_fidelity: 92, detail_albedo_consistency: 92},
    auditSummary: 'Optimistic VLM must still be capped <= 69 by deterministic SIDE_MIRROR_NOT_FLIPPED check',
    defects: [],
    repairViews: ['right'],
    repairActions: ['Flip right horizontally so front faces -->'],
    recommendedFixPrompt: 'Fix right view facing -->',
  }));
  await execFileAsync(process.execPath, [CLI_PATH, 'write-views-audit', mgemPath, pv0.id, viewsFailJson, '--metrics', prepV1.metrics_path, '--board', prepV1.board_path, '--output', mgemPath]);

  const afterVFail = await unpackProject(await fs.readFile(mgemPath));
  const pvVFail = getNode(afterVFail.project.nodeGraph, pv0.id);
  assert.ok(pvVFail.data.viewsAudit.score <= 69, `Misaligned views must be capped <= 69 (got ${pvVFail.data.viewsAudit.score})`);
  assert.equal(pvVFail.data.viewsAudit.passed, false);
  assert.equal(pvVFail.data.viewsAudit.hasFatalMisalignment, true);
  assert.ok(pvVFail.data.viewsAudit.repairViews.includes('right'));
  assert.equal(nodeStatus(afterVFail.project.nodeGraph, pv0.id).state, 'dirty');
  assert.equal(nodeStatus(afterVFail.project.nodeGraph, bm0.id).state, 'waiting');

  // Fix `right` view cleanly via `register-views`, re-audit -> quant >= 92% & write-views-audit passes -> unlocks `blender_mcp`!
  const fixedRightPng = path.join(tmp, 'fixed_right.png');
  await fs.writeFile(fixedRightPng, buildAsymLBracketOrthoPng('right', {misalignRight: false}));
  const regFixedCfg = path.join(tmp, 'reg_fixed_views.json');
  await fs.writeFile(regFixedCfg, JSON.stringify({input: mgemPath, nodes: [{nodeId: pv0.id, views: {right: fixedRightPng}}]}));
  await execFileAsync(process.execPath, [CLI_PATH, 'register-views', regFixedCfg, mgemPath]);

  const viewsWorkPass = path.join(tmp, 'views_audit_pass');
  const {stdout: prepVOut2} = await execFileAsync(process.execPath, [CLI_PATH, 'prepare-views-audit', mgemPath, pv0.id, viewsWorkPass]);
  const prepV2 = JSON.parse(prepVOut2);
  assert.equal(prepV2.ok, true);
  assert.ok(prepV2.quantScore >= 92, `Aligned L-bracket 6 views must score >= 92% quant (got ${prepV2.quantScore}%)`);
  assert.ok(prepV2.quantMetrics.mirror_pair_score_pct >= 92);
  assert.ok(prepV2.quantMetrics.visual_hull_consistency_pct >= 92);
  assert.ok(prepV2.quantMetrics.xyz_box_closure_pct >= 92);
  assert.equal(prepV2.autoDefects.length, 0);

  const viewsPassJson = path.join(tmp, 'views_pass.json');
  await fs.writeFile(viewsPassJson, JSON.stringify({
    score: 94,
    hasFatalMisalignment: false,
    dimensionScores: {whole_model_consistency: 95, cross_view_alignment: 95, mirror_orientation: 96, ortho_purity: 94, design_fidelity: 92, detail_albedo_consistency: 91},
    auditSummary: 'All 6 views close 3D visual hull cleanly',
    defects: [],
    repairViews: [],
    repairActions: [],
    recommendedFixPrompt: '',
  }));
  await execFileAsync(process.execPath, [CLI_PATH, 'write-views-audit', mgemPath, pv0.id, viewsPassJson, '--metrics', prepV2.metrics_path, '--board', prepV2.board_path, '--output', mgemPath]);

  const afterVPass = await unpackProject(await fs.readFile(mgemPath));
  const g3 = afterVPass.project.nodeGraph;
  const pvVPass = getNode(g3, pv0.id);
  assert.equal(pvVPass.data.viewsAudit.passed, true);
  assert.ok(pvVPass.data.viewsAudit.score >= 90);
  assert.ok(pvVPass.data.viewsAudit.boardImage?.path, 'viewsAudit.boardImage must be embedded inside .mgem');
  assert.equal(nodeStatus(g3, bm0.id).state, 'dirty', 'blender_model must unlock immediately once part_views passes views_audit');

  const selBmcp = selectAiPipelineTargets(g3, null);
  assert.equal(selBmcp.stage, 'blender_mcp');
  assert.ok(selBmcp.targets.some(n => n.id === bm0.id));

  const lockInfo = computeLockedNodesForViews(g3, [bm0.id]);
  assert.ok(lockInfo.lockedNodeIds.includes(bm0.id));
  assert.ok(lockInfo.lockedNodeIds.includes(sc0.id), 'paired model_scorer must lock alongside blender_model');
  assert.ok(lockInfo.lockedNodeIds.includes(pv0.id), 'upstream part_views must lock alongside blender_model');

  // Save updated .mgem and test 3-stage closed-loop scoring progression:
  // Round 1: Clay fails (76.5% < 88%) -> stays in `clay`, prompt injects RED/ORANGE defect boxes!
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
    path.join(REPO_ROOT, 'skills', 'morphogem-orthographic-views', 'SKILL.md'),
    path.join(REPO_ROOT, 'skills', 'morphogem-blender-mcp-modeling', 'SKILL.md'),
    path.join(REPO_ROOT, 'scripts', 'prepare_guides.py'),
    path.join(REPO_ROOT, 'scripts', 'mask-and-ratio-guides.mjs'),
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

function buildTexturedJanusOrthoPng(viewName, {cloneBackFromFront = false} = {}) {
  const S = 64;
  const rgba = new Uint8Array(S * S * 4);
  const setPx = (px, py, r, g, b) => {
    const i = (py * S + px) * 4;
    rgba[i] = r; rgba[i + 1] = g; rgba[i + 2] = b; rgba[i + 3] = 255;
  };
  const renderFrontPx = (px, py) => {
    if (px < 10 || px > 53 || py < 8 || py > 56) return null;
    if (py >= 34) {
      // Distinct textured vertical pipes & dark bumper on front
      const stripe = ((px - 10) % 6) < 2;
      return stripe ? [36, 44, 58] : [145, 165, 195];
    }
    if (px >= 14 && px <= 30) {
      return (py % 4 === 0) ? [45, 55, 72] : [185, 200, 220];
    }
    return null;
  };
  for (let py = 0; py < S; py++) {
    for (let px = 0; px < S; px++) {
      let col = null;
      if (viewName === 'front') {
        col = renderFrontPx(px, py);
      } else if (viewName === 'back') {
        if (cloneBackFromFront) {
          col = renderFrontPx(S - 1 - px, py);
        } else {
          const sx = S - 1 - px;
          if (sx >= 10 && sx <= 53 && py >= 34 && py <= 56) {
            col = (py > 44) ? [82, 92, 110] : [118, 128, 146];
          } else {
            col = renderFrontPx(sx, py);
          }
        }
      } else if (viewName === 'left' || viewName === 'right') {
        const yCoord = viewName === 'left' ? px : (S - 1 - px);
        if (yCoord >= 14 && yCoord <= 49 && py >= 34 && py <= 56) {
          col = yCoord < 24 ? [36, 44, 58] : [125, 140, 165];
        } else if (yCoord >= 24 && yCoord <= 40 && py >= 8 && py < 34) {
          col = (py % 4 === 0) ? [45, 55, 72] : [175, 190, 210];
        }
      } else if (viewName === 'top') {
        if (px >= 10 && px <= 53 && py >= 14 && py <= 49) {
          // Strong front (-Y, py >= 36) vs back (+Y, py < 36) texture asymmetry
          col = py >= 38 ? [35, 45, 62] : [165, 180, 205];
        }
      } else if (viewName === 'bottom') {
        if (px >= 10 && px <= 53 && py >= 14 && py <= 49) {
          col = py <= 25 ? [35, 45, 62] : [155, 170, 195];
        }
      }
      if (col) setPx(px, py, col[0], col[1], col[2]);
    }
  }
  return encodeRgbaPng(S, S, rgba);
}

test('prepare-views-audit & write-views-audit detect and cap BACK_JANUS_MIRROR_CLONE', async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mgem-janus-test-'));
  t.after(async () => {
    await fs.rm(tmp, {recursive: true, force: true});
  });

  const proj = createNewProject({name: 'JanusTest', preset: 'blender_mcp_auto_pipeline'});
  const files = new Map();
  const g = ensureNodeGraph(proj);
  const pv = g.nodes.find(n => n.type === 'part_views');
  assert.ok(pv);

  for (const vk of getViewKeysForNode(pv)) {
    const pngBytes = buildTexturedJanusOrthoPng(vk, {cloneBackFromFront: vk === 'back'});
    pv.data.views[vk] = {
      ...await registerGraphDocument(proj, files, `${pv.id}_${vk}.png`, new Uint8Array(pngBytes), `${pv.id}-${vk}`),
      mime: 'image/png',
      width: 64,
      height: 64,
    };
  }
  pv.data.completedStamp = nodeInputStamp(g, pv.id);

  const mgemPath = path.join(tmp, 'janus.mgem');
  await fs.writeFile(mgemPath, (await packProject(proj, files)).bytes);

  const {blenderPath} = await findVisionLauncher();
  await fs.writeFile(path.join(tmp, 'PIL.py'), 'raise RuntimeError("ambient Python path used")');
  const vision = {env: {...process.env, BLENDER: blenderPath, MORPHOGEM_NO_BLENDER: '1', PYTHONPATH: tmp}};
  const workFail = path.join(tmp, 'audit_janus');
  const {stdout: prepOut} = await execFileAsync(process.execPath, [CLI_PATH, 'prepare-views-audit', mgemPath, pv.id, workFail], vision);
  const prep = JSON.parse(prepOut);
  assert.equal(prep.ok, true);
  assert.ok(prep.quantScore <= 69, `Janus cloned back must cap quantScore <= 69 (got ${prep.quantScore})`);
  assert.ok(
    prep.autoDefects.some(d => d.code === 'BACK_JANUS_MIRROR_CLONE'),
    `Expected BACK_JANUS_MIRROR_CLONE defect, got: ${JSON.stringify(prep.autoDefects)}`
  );

  const optimisticAudit = path.join(tmp, 'optimistic.json');
  await fs.writeFile(optimisticAudit, JSON.stringify({
    score: 92,
    hasFatalMisalignment: false,
    dimensionScores: {cross_view_alignment: 92, mirror_orientation: 92, ortho_purity: 92, design_fidelity: 92, detail_albedo_consistency: 92},
    auditSummary: 'Optimistic rating should be overridden by Janus detector',
    defects: [],
    repairViews: [],
  }));
  await execFileAsync(process.execPath, [
    CLI_PATH, 'write-views-audit', mgemPath, pv.id, optimisticAudit,
    '--metrics', prep.metrics_path, '--board', prep.board_path, '--output', mgemPath,
  ]);

  const afterFail = await unpackProject(await fs.readFile(mgemPath));
  const pvFail = getNode(afterFail.project.nodeGraph, pv.id);
  assert.ok(pvFail.data.viewsAudit.score <= 69);
  assert.equal(pvFail.data.viewsAudit.hasFatalMisalignment, true);
  assert.equal(pvFail.data.viewsAudit.passed, false);
  assert.ok(pvFail.data.viewsAudit.repairViews.includes('back'));

  // Control: distinct real back view must NOT trigger BACK_JANUS_MIRROR_CLONE
  const cleanBackPng = path.join(tmp, 'clean_back.png');
  await fs.writeFile(cleanBackPng, buildTexturedJanusOrthoPng('back', {cloneBackFromFront: false}));
  const regClean = path.join(tmp, 'reg_clean_back.json');
  await fs.writeFile(regClean, JSON.stringify({input: mgemPath, nodes: [{nodeId: pv.id, views: {back: cleanBackPng}}]}));
  await execFileAsync(process.execPath, [CLI_PATH, 'register-views', regClean, mgemPath]);

  const workPass = path.join(tmp, 'audit_clean');
  const {stdout: prepCleanOut} = await execFileAsync(process.execPath, [CLI_PATH, 'prepare-views-audit', mgemPath, pv.id, workPass], vision);
  const prepClean = JSON.parse(prepCleanOut);
  assert.equal(prepClean.autoDefects.some(d => d.code === 'BACK_JANUS_MIRROR_CLONE'), false);
});
