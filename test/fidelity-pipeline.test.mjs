import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createNewProject, packProject, unpackProject} from '../public/mgem-project.mjs';
import {evaluateStyle, styleFields} from '../public/style-policy.mjs';
import {frontSignature, auditReferenceSignature, getViewKeysForNode, registerGraphDocument, splitAuditPassed, viewsAuditPassed, nodeStatus} from '../public/node-graph.mjs';
import {buildStageSessionPrompt} from '../public/node-graph-prompts.mjs';
import {applyAutoSplitRegistration, prepareViewsAuditForNode, writeViewsAuditToProject, writeSplitAuditToProject, runScoreBlenderNode} from '../scripts/node-graph-cli.mjs';
import {encodeRgbaPng} from '../scripts/mask-and-ratio-guides.mjs';
import {commitProject} from '../scripts/audit-artifacts.mjs';

function png(circle) {
  const data = new Uint8Array(96 * 96 * 4);
  for (let y = 0; y < 96; ++y) for (let x = 0; x < 96; ++x) {
    if (circle ? Math.hypot(x-48, y-48) < 36 : x >= 22 && x < 74 && y >= 9 && y < 87) {
      data.set(circle ? [240, 0, 0, 255] : [0, 180, 0, 255], (y*96+x)*4);
    }
  }
  return encodeRgbaPng(96, 96, data);
}

async function sample(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mg-视图-'));
  t.after(() => fs.rm(dir, {recursive:true, force:true}));
  const file = path.join(dir, 'sample.mgem');
  const project = createNewProject({name:'Audit', preset:'blender_mcp_auto_pipeline'});
  const graph = project.nodeGraph, files = new Map();
  const node = type => graph.nodes.find(n => n.type === type);
  const source = node('source_image'), whole = node('balance_views'), design = node('part_design');
  const green = await registerGraphDocument(project, files, 'green.png', png(false));
  const red = await registerGraphDocument(project, files, 'red.png', png(true));
  source.data.image = design.data.image = green;
  graph.nodes.unshift({...structuredClone(source), id:'unrelated', data:{image:red}});
  whole.params.viewCount = 3;
  whole.params.viewsThreshold = 60;
  whole.data.views = {front:green, side:green, back:green};
  const save = async () => fs.writeFile(file, (await packProject(project, files)).bytes);
  await save();
  return {file, dir, save, graph, files, project, source, whole, design, red, green, node};
}

const visual = {cross_view_alignment:100, mirror_orientation:100, design_fidelity:100, ortho_purity:100, detail_albedo_consistency:100};
const observations = {front:'one green panel', side:'same height, inferred depth', back:'anchor height matched, rear details unknown'};
const styleScores = Object.fromEntries(Object.keys(observations).map(k => [k, Object.fromEntries(styleFields.map(f => [f,100]))]));

test('whole-view audit: branch-local reference, content cache, strong geometric veto and evidence contract', async t => {
  const {file, dir, save, graph, source, whole, red, project} = await sample(t);
  const json = path.join(dir,'audit.json');
  const lock = () => { whole.data.frontAudit = {signature:frontSignature(graph,whole), passed:true, style:evaluateStyle(['front'],styleScores)}; };
  lock();
  await save();
  const prepare = snapshot => prepareViewsAuditForNode(file, whole.id, dir, {snapshot});
  const snapshot = await unpackProject(await fs.readFile(file));
  const begin = performance.now();
  const initial = await prepare(snapshot);
  const mid = performance.now();
  const second = await prepare(snapshot);
  t.diagnostic(`3 views: cold ${(mid-begin).toFixed(1)} ms; cache hit ${(performance.now()-mid).toFixed(1)} ms`);
  assert.equal(initial.cacheHit, false);
  assert.equal(second.cacheHit, true);
  assert.equal(initial.quantScore, 100);
  assert.equal(initial.quantMetrics.reference_comparison.status, 'compared');
  assert.equal(second.quantScore, initial.quantScore);
  const write = async (metrics, dimensions = visual, viewEvidence = observations) => {
    await fs.writeFile(json, JSON.stringify({score:100, dimensionScores:dimensions, viewEvidence, quantMetrics:metrics, styleScores}));
    return (await writeViewsAuditToProject(file,whole.id,json)).viewsAudit;
  };
  await assert.rejects(write(initial.quantMetrics, {...visual, design_fidelity:'99'}), /design_fidelity/);
  await assert.rejects(write(initial.quantMetrics, visual, {front:'ok'}), /viewEvidence.side/);
  const drift = await write(initial.quantMetrics, {...visual, design_fidelity:0});
  assert.equal(drift.passed,false);
  assert.ok(drift.defects.some(d => d.code === 'LOW_DESIGN_FIDELITY'));
  assert.ok(!drift.repairViews.includes('front'), 'a global failure must not silently unlock an approved front');
  const ok = await write(second.quantMetrics);
  whole.data.viewsAudit = ok;
  assert.equal(viewsAuditPassed(whole,graph), true);
  source.data.image = red;
  assert.equal(viewsAuditPassed(whole,graph), false);
  whole.data.viewsAudit = null; // The board doc lives only in the written archive, not in the original fixture map.
  await save();
  await assert.rejects(write(initial.quantMetrics), /referenceSignature/);
  assert.equal((await prepare()).frontOnly, true, 'source change first requires a fresh front review');
  lock(); // Simulate an optimistic front review to isolate the full-set reference check.
  await save();
  const wrong = await prepare();
  assert.equal(wrong.cacheHit, false);
  assert.equal(wrong.quantMetrics.reference_comparison.status, 'mismatch');
  assert.ok(wrong.quantScore < 60);
  const rejected = await write(wrong.quantMetrics);
  assert.equal(rejected.passed,false);
  assert.ok(rejected.defects.some(d => d.code === 'REFERENCE_APPEARANCE_MISMATCH'));
  await fs.writeFile(wrong.board_path, 'damaged');
  assert.equal((await prepare()).cacheHit,false);
  for (const locale of ['en','zh-CN']) {
    const prompt = buildStageSessionPrompt({stage:'scoring', project, locale, targetNodeIds:[whole.id], viewsAuditInputs:[wrong]});
    assert.match(prompt, /viewEvidence/);
    assert.match(prompt, /REFERENCE_APPEARANCE_MISMATCH/);
  }
});

test('BOM and split gates reject a missing part, score-only payloads, hidden vetoes and stale references', async t => {
  const {file, dir, graph, files, project, design, source, red, node} = await sample(t);
  const bom = node('auto_split');
  const parts = [{partId:'tower', partName:'Tower', sourceBbox:[0.1,0.2,0.6,0.8]}];
  await assert.rejects(applyAutoSplitRegistration(project,files,[{nodeId:bom.id,bomParts:parts,coverageEvidence:{source:{visiblePoints:[[0.9,0.4]]}}}]), /coverage gap/);
  const json = path.join(dir,'split.json');
  const write = async payload => {
    await fs.writeFile(json, JSON.stringify(payload));
    return (await writeSplitAuditToProject(file,design.id,json)).splitAudit;
  };
  await assert.rejects(write({score:95}),/dimensionScores/);
  const valid = {referenceSignature:auditReferenceSignature(graph,design),imageSha256:design.data.image.sha256,
    dimensionScores:{anti_hallucination:94,topology_layout:90,proportion_silhouette:92,assembly_isolation:93,style_albedo:92}};
  const defects = [...Array(13).fill({code:'NOTE', severity:0.1}),{code:'MISSING_PART',severity:0.9}];
  assert.equal((await write({...valid,defects})).passed,false);
  design.data.splitAudit = await write(valid);
  assert.ok(splitAuditPassed(design,graph));
  source.data.image = red;
  assert.equal(splitAuditPassed(design,graph),false);
  const targets = graph.nodes.filter(n => n.type==='part_design').map(n => n.id);
  const prompt = buildStageSessionPrompt({stage:'scoring', subStage:'split_audit', project, targetNodeIds:targets});
  for (const id of targets) assert.ok(prompt.includes(`"${id}"`));
});

test('six-view model with an old candidate cannot score only four; stale save rejected', async t => {
  const {file, node, dir, graph, green, save} = await sample(t);
  const pv = node('part_views'), model = node('blender_model');
  pv.params.viewCount = 6;
  pv.data.confirmed = true;
  pv.data.views = Object.fromEntries(getViewKeysForNode(pv).slice(0,4).map(k => [k,green]));
  model.data.candidates = [{...green,id:'old'}];
  assert.equal(nodeStatus(graph,model.id).state,'waiting');
  await save();
  await assert.rejects(runScoreBlenderNode(file,model.id,dir,file),/top, bottom/);
  const before = await fs.readFile(file);
  await assert.rejects(commitProject(file,file,Buffer.from('old'),Buffer.from('new')),/Project changed/);
  assert.deepEqual(await fs.readFile(file),before);
});
