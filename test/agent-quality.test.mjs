import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {observeDelivery} from './agent-refinement.test.mjs?fixture';
import {
  evaluateQuality,
  qualityPrompt,
  resolveQuality,
  qualityIssue,
  stageBudget,
  compareQuality,
} from '../scripts/agent-quality.mjs';
import {modelSettings} from '../public/agent-model-settings.mjs';

// Reuse the verified private package bootstrap for both generated fixtures and gate scripts.
async function runFixturePython({python,bootstrap},args,options) {
  const {execFile}=await import('node:child_process');
  const {promisify}=await import('node:util');
  const [mode,source,...tail]=args;
  assert.ok(mode==='-B' || mode==='-c');
  const main=mode==='-c' ? 'sys.path.append('+JSON.stringify(process.cwd())+')\n'+source :
    'import runpy\nsys.argv.pop(0)\nsys.path.insert(0,os.path.dirname(sys.argv[0]))\nrunpy.run_path(sys.argv[0],run_name="__main__")';
  if (mode==='-B') tail.unshift(source);
  return promisify(execFile)(python,['-I','-S','-B','-c',bootstrap+'\n'+main,...tail],options);
}

// A fake Blender still needs a real, ABI-matched Python next to it. Only copy
// the binaries and point CPython at its original standard library.
async function installShimPython(blender) {
  const {findBundledPython}=await import('../server/server-blender.mjs');
  const bin=path.dirname(await findBundledPython());
  const dest=path.join(path.dirname(blender),'5.2','python','bin');
  await fs.cp(bin,dest,{recursive:true});
  await fs.writeFile(path.join(dest,'python313._pth'),
    [dest,path.resolve(bin,'../Lib'),path.resolve(bin,'../DLLs')].join('\n'));
}

async function tempDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mg-quality-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  return dir;
}

// The trusted pipeline passes a verified Python bootstrap to Blender. Read
// its __file__ literal as data so the shim can model the actual pipeline.
const blenderShimArgs = [
  'const args = process.argv.slice(2);',
  'const script = args[args.indexOf("--python") + 1];',
  'const bootstrap = await fs.readFile(script, "utf8");',
  'const filename = bootstrap.split("\\n").find(line => line.startsWith("__file__="));',
  'const pyScript = path.basename(JSON.parse(filename.slice("__file__=".length)));',
  'const tail = args.slice(args.indexOf("--") + 1);',
];

test('coloring V3 uses half-up 70/30 fusion, validates protocol and recomputes rubric weights', () => {
  const receipt = {stage: 'coloring', qualityProtocol: 3, score: 94};
  const audit = {proofVerified: true, agentScore: 83, rubric: {palette: 9, placement: 8, clean: 8}};
  assert.match(qualityPrompt(modelSettings({})), /70% script \+ 30% blind critic.*Protocol V3 coloring/);
  assert.equal(evaluateQuality({...receipt, score: 93.5}, audit).fusedScore, 90.4); // 90.35
  assert.equal(evaluateQuality({...receipt, score: 93.499}, audit).fusedScore, 90.3);
  assert.equal(evaluateQuality(receipt, {...audit, agentScore: 85}).corruptAudit, true);
  assert.equal(evaluateQuality(receipt, {...audit, qualityProtocol: 2}).corruptAudit, true);
  for (const qualityProtocol of ['3', NaN, Infinity, {}]) {
    assert.equal(evaluateQuality({...receipt, qualityProtocol}, audit).corruptAudit, true);
  }
  for (const qualityProtocol of [undefined, 2]) {
    const old = evaluateQuality({...receipt, qualityProtocol}, {...audit, agentScore: 85});
    assert.equal(old.fusedScore, 91.3);
  }
  for (const [stage, rubric] of [['clay', {shape: 9, volume: 8, clean: 8}],
                                 ['material', {response: 9, relief: 8, clean: 8}]]) {
    assert.equal(evaluateQuality({...receipt, stage}, {...audit, agentScore: 85, rubric}).fusedScore, 91.3);
  }
});

test('coloring V3 passes at the fused target and still enforces independent floors and vetoes', () => {
  const settings = modelSettings({coloringThreshold: 90, maxIterations: 15});
  const check = (score, agentScore, palette, placement, clean, extra = {}) =>
    evaluateQuality({stage: 'coloring', qualityProtocol: 3, score}, {
      proofVerified: true, agentScore, rubric: {palette, placement, clean}, ...extra,
    }, settings);
  for (const [result, expected] of [
    [check(92, 86, 9, 8, 9), 90.2],
    [check(93, 83, 9, 8, 8), 90],
    [check(92.95, 87, 9, 9, 8), 91.2],
    [check(97, 74, 7, 8, 7, {vetoReasons: ['agent_floor']}), 90.1],
    [check(100, 70, 7, 7, 7), 91],
  ]) {
    assert.equal(result.fusedScore, expected);
    assert.equal(result.passed, true);
    assert.equal(result.agentFloorBlocked, false);
  }
  const below = check(92.95, 74, 7, 8, 7);
  assert.equal(below.agentFloorBlocked, false);
  assert.equal(below.passed, false);
  for (const [result, reason] of [
    [check(100, 67, 7, 7, 6), 'agent_floor'],
    [check(100, 70, 6, 9, 9), 'blind_rubric_floor'],
    [check(100, 83, 9, 8, 8, {blindDefects: [{severity: 'major'}]}), 'blind_major_defect'],
    [check(100, 83, 9, 8, 8, {coloringVeto: true}), 'coloring_veto'],
    [check(83, 100, 10, 10, 10), 'script_floor'],
  ]) {
    assert.equal(result.passed, false);
    assert.ok(result.vetoReasons.includes(reason), reason);
  }
});

test('coloring veto is static, rejects orphan reasons and survives trusted view reconciliation', async () => {
  const receipt = {id: randomUUID(), stage: 'coloring', qualityProtocol: 3, score: 100};
  const reason = {vetoReasons: ['coloring_veto']};
  for (const [record, audit] of [
    [{...receipt, coloringVeto: true}, reason],
    [{...receipt, quality: {coloringVeto: true}}, reason],
    [receipt, {...reason, coloringVeto: true}],
  ]) {
    const q = evaluateQuality(record, audit);
    assert.equal(q.corruptAudit, false);
    assert.equal(q.hardVeto, true);
    assert.equal(q.passed, false);
    assert.deepEqual(q.vetoReasons, ['coloring_veto']);
  }
  assert.equal(evaluateQuality(receipt, reason).corruptAudit, true);
  const {reconcileAuditRecordWithCommittedGate} = await import('../scripts/agent-quality.mjs');
  const diag = {coloring_veto: true, details: ['front', 'top'].map(view => ({view, metrics: {overall_pct: 99}}))};
  const gate = {trusted_geometry_views: ['front'], views: {front: {geometry: 'trusted'}}};
  const {audit, projected} = reconcileAuditRecordWithCommittedGate({asset: receipt, baseAudit: {}, diag, gate});
  assert.equal(projected.coloringVeto, true);
  assert.equal(audit.qualityProtocol, 3);
  assert.equal(evaluateQuality(receipt, audit).hardVeto, true);
});

test('dual-track 70/30 fusion, script hard floor, and micro-perspective waiver enforce exact guardrails', () => {
  const settings = modelSettings({clayThreshold: 90, coloringThreshold: 90, materialThreshold: 90});

  // 1) Fused score passes naturally: 0.70 * 88.0 + 0.30 * 97.0 = 61.6 + 29.1 = 90.7 >= 90
  const naturalPass = evaluateQuality(
    {stage: 'clay', score: 88.0},
    {proofVerified: true, agentScore: 97.0, rubric: {shape: 10, volume: 9, clean: 10}, weakest: 9},
    settings
  );
  assert.equal(naturalPass.qualitySource, 'dual_track');
  assert.equal(naturalPass.fusedScore, 90.7);
  assert.equal(naturalPass.waiverApplied, false);
  assert.equal(naturalPass.effectiveScore, 90.7);
  assert.equal(naturalPass.passed, true);

  // 2) Micro-perspective waiver: scriptScore=86.5 (>=84, <90), agentScore=95 (>=94, weakest=9),
  //    fusedScore = 0.70*86.5 + 0.30*95 = 60.55 + 28.5 = 89.1 (>=87, <90), minor_projection_mismatch=true
  //    + verified clay 3D structure >= 82 -> waived to 90!
  const waived = evaluateQuality(
    {stage: 'clay', score: 86.5, quality: {claySubscores: {geometryFitPct: 89, true3dStructurePct: 86}}},
    {
      proofVerified: true,
      agentScore: 95.0,
      rubric: {shape: 10, volume: 9, clean: 9},
      weakest: 9,
      claySubscores: {geometryFitPct: 89, true3dStructurePct: 86},
      waiverEvidence: {minor_projection_mismatch: true, mean_true_3d_structure_pct: 86},
    },
    settings
  );
  assert.equal(waived.fusedScore, 89.1);
  assert.equal(waived.waiverEligible, true);
  assert.equal(waived.waiverApplied, true);
  assert.equal(waived.effectiveScore, 90);
  assert.equal(waived.passed, true);

  // 2b) P2-04: Clay WITHOUT 3D structure evidence cannot get micro-perspective waiver!
  const no3dWaiver = evaluateQuality(
    {stage: 'clay', score: 86.5},
    {
      proofVerified: true,
      agentScore: 95.0,
      rubric: {shape: 10, volume: 9, clean: 9},
      weakest: 9,
      waiverEvidence: {minor_projection_mismatch: true, mean_true_3d_structure_pct: null},
    },
    settings
  );
  assert.equal(no3dWaiver.waiverApplied, false);
  assert.equal(no3dWaiver.passed, false);

  // 3) Without minor_projection_mismatch evidence, 89.1 DOES NOT get waived!
  const notWaived = evaluateQuality(
    {stage: 'clay', score: 86.5},
    {
      proofVerified: true,
      agentScore: 95.0,
      rubric: {shape: 10, volume: 9, clean: 9},
      weakest: 9,
      waiverEvidence: {minor_projection_mismatch: false},
    },
    settings
  );
  assert.equal(notWaived.waiverApplied, false);
  assert.equal(notWaived.effectiveScore, 89.1);
  assert.equal(notWaived.passed, false);

  // 4) Script hard floor (target - 6): at target=75, scriptFloor=69; scriptScore=68 + agentScore=100 -> fused=77.6 >= 75,
  //    MUST STILL FAIL because scriptScore 68 < scriptFloor 69!
  const lowTarget = modelSettings({clayThreshold: 75});
  const floorBlocked = evaluateQuality(
    {stage: 'clay', score: 68.0},
    {proofVerified: true, agentScore: 100.0, rubric: {shape: 10, volume: 10, clean: 10}, weakest: 10},
    lowTarget
  );
  assert.equal(floorBlocked.fusedScore, 77.6);
  assert.equal(floorBlocked.scriptFloorBlocked, true);
  assert.equal(floorBlocked.passed, false);
  assert.equal(floorBlocked.hardVeto, false);

  // 5) Reference hull copy or flat extrusion veto blocks passing even with 97/96
  const hullCopy = evaluateQuality(
    {stage: 'clay', score: 96.0, referenceHullVeto: true},
    {proofVerified: true, agentScore: 97.0, rubric: {shape: 10, volume: 9, clean: 10}, weakest: 9},
    settings
  );
  assert.equal(hullCopy.hardVeto, true);
  assert.equal(hullCopy.passed, false);
});

test('mirroredFrom and final checkpoints inherit dual-track quality and re-evaluate dynamically against threshold changes', async t => {
  const {createHash} = await import('node:crypto');
  const hash = b => createHash('sha256').update(b).digest('hex');
  const dir = await tempDir(t);
  const run = randomUUID();
  const primaryId = randomUUID(), mirrorId = randomUUID(), finalId = randomUUID();
  const tMesh = Buffer.alloc(80);
  tMesh.write('Kaydara FBX Binary  \0');
  tMesh.writeUInt32LE(7400, 23);
  const tScript = '# t2';
  const writeT2Mesh = async (id, extra) => {
    const f = path.join(dir, id);
    await fs.mkdir(f, {recursive: true});
    await fs.writeFile(path.join(f, 'model.fbx'), tMesh);
    await fs.writeFile(path.join(f, 'build.py'), tScript);
    const rec = {
      id, faces: 6, sha256: hash(tMesh), resources: {'build.py': hash(tScript)},
      createdBy: run, ...extra,
    };
    await fs.writeFile(path.join(f, 'receipt.json'), JSON.stringify(rec));
    return rec;
  };

  // Primary part scored 87.0 script + 95.0 blind critic -> fused 89.4, waived to 90 at threshold 90
  await writeT2Mesh(primaryId, {stage: 'clay', partId: 'gun_l', score: 87.0});
  await fs.writeFile(path.join(dir, `audit-${primaryId}.json`), JSON.stringify({
    id: primaryId,
    proofVerified: true,
    agentScore: 95.0,
    rubric: {shape: 10, volume: 9, clean: 9},
    weakest: 9,
    claySubscores: {geometryFitPct: 90, true3dStructurePct: 86},
    waiverEvidence: {minor_projection_mismatch: true, mean_true_3d_structure_pct: 86},
  }));

  // Mirrored twin has raw script score 87.0 copied on receipt, no separate audit-<mirrorId>.json
  await writeT2Mesh(mirrorId, {stage: 'clay', partId: 'gun_r', mirroredFrom: primaryId, score: 87.0});

  // Final checkpoint wrapping primaryId
  await writeT2Mesh(finalId, {stage: 'final', partId: 'gun_l', parent: primaryId, score: 87.0});

  const s90 = modelSettings({clayThreshold: 90});
  const mirrorRec = JSON.parse(await fs.readFile(path.join(dir, mirrorId, 'receipt.json'), 'utf8'));
  const finalRec = JSON.parse(await fs.readFile(path.join(dir, finalId, 'receipt.json'), 'utf8'));

  const mq90 = await resolveQuality(dir, mirrorRec, s90);
  assert.equal(mq90.qualitySource, 'inherited_mirror');
  assert.equal(mq90.effectiveScore, 90);
  assert.equal(mq90.passed, true);
  assert.equal(await qualityIssue(dir, mirrorRec, s90), null);
  assert.equal(await qualityIssue(dir, finalRec, s90), null);

  // Raising clayThreshold to 95 dynamically invalidates waiver (87.0 < 95-6=89) without stale passed=true!
  const s95 = modelSettings({clayThreshold: 95});
  const mq95 = await resolveQuality(dir, mirrorRec, s95);
  assert.equal(mq95.passed, false);
  assert.ok(await qualityIssue(dir, mirrorRec, s95));

  // stageBudget ranks non-vetoed passed above higher-raw-score vetoed build
  const vetoId = randomUUID();
  await writeT2Mesh(vetoId, {stage: 'clay', partId: 'gun_l', score: 94.0, flatExtrusionVeto: true});
  const budget = await stageBudget(dir, run, 'clay', 'gun_l', s90);
  assert.equal(budget.bestId, primaryId);
  assert.equal(budget.bestScore, 90);
  assert.ok(compareQuality({resolvedQuality: mq90}, {score: 94.0, flatExtrusionVeto: true}) > 0);
});

test('studio workers run isolated blind critic with 6-digit proof retry, 70/30 fusion, and trace exposure', async t => {
  const {createStudioWorkers} = await import('../scripts/agent-studio-workers.mjs');
  const {encodeRgbaPng} = await import('../scripts/mask-and-ratio-guides.mjs');
  const {readAgentTrace, readAgentTraceImage} = await import('../server/server-agent-trace.mjs');
  const {createHash} = await import('node:crypto');
  const hash = b => createHash('sha256').update(b).digest('hex');

  const dir = await tempDir(t);
  const run = randomUUID();
  const s90 = modelSettings({clayThreshold: 90});
  const {savePolicy} = await import('../scripts/agent-quality.mjs');
  await savePolicy(dir, run, s90);

  const img = encodeRgbaPng(64, 64, new Uint8Array(64 * 64 * 4).fill(220));
  const cpId = randomUUID();
  let blindAttempts = 0;
  let diagCalls = 0;

  // Spy on agent_critic_board.py output by capturing the isolated blindDir contents and extracting the proof code from our spy
  const workers = createStudioWorkers({
    dir,
    assertCurrent() {},
    log() {},
    async invoke({env, folder, prompt}) {
      if (env.MORPHOGEM_AGENT_ROLE === 'builder') {
        const cpDir = path.join(dir, cpId);
        const mesh = Buffer.alloc(80);
        mesh.write('Kaydara FBX Binary  \0');
        mesh.writeUInt32LE(7400, 23);
        const script = '# test clay build';
        const diagStr = JSON.stringify({
          score: 88.0,
          flat_extrusion_veto: false,
          waiver_evidence: {minor_projection_mismatch: true},
          details: [{view: 'front', geometry_fit_pct: 91.0, true_3d_structure_pct: 86.0}],
          warnings: [],
        });
        await fs.mkdir(cpDir);
        await fs.writeFile(path.join(cpDir, 'model.fbx'), mesh);
        await fs.writeFile(path.join(cpDir, 'build.py'), script);
        await fs.writeFile(path.join(cpDir, 'render_front.png'), img);
        await fs.writeFile(path.join(cpDir, 'render_iso.png'), img);
        await fs.writeFile(path.join(cpDir, 'diagnostics.json'), diagStr);
        await fs.writeFile(path.join(cpDir, 'receipt.json'), JSON.stringify({
          id: cpId,
          stage: 'clay',
          partId: 'turret',
          partName: 'Turret',
          score: 88.0,
          faces: 24,
          preview: true,
          createdBy: run,
          createdAt: new Date().toISOString(),
          sha256: hash(mesh),
          fingerprint: 'fp-clay',
          resources: {
            'build.py': hash(script),
            'render_front.png': hash(img),
            'render_iso.png': hash(img),
          },
          evidenceHashes: {'diagnostics.json': hash(diagStr)},
          quality: {target: 90, attempt: 1, limit: 5, passed: false, bestScore: 88.0},
        }));
        await fs.writeFile(path.join(dir, 'selected.json'), JSON.stringify({
          id: cpId, run, stage: 'clay', partId: 'turret', partName: 'Turret', fingerprint: 'fp-clay',
        }));
        return {conversationId: 'conv-turret', response: 'built'};
      }
      if (path.basename(folder).startsWith('mg-blind-')) {
        blindAttempts++;
        // P1-04: blindDir MUST live in os.tmpdir() outside workspace dir, with MORPHOGEM_BLIND_CRITIC=1!
        assert.ok(!path.resolve(folder).startsWith(path.resolve(dir)));
        assert.equal(env.MORPHOGEM_BLIND_CRITIC, '1');
        const files = await fs.readdir(folder);
        assert.deepEqual(files, ['critic_sheet.png']);
        assert.ok(!prompt.includes(cpId));
        assert.ok(!prompt.includes('88'));

        // Decode the 6-digit 5x7 pixel badge rendered by agent_critic_board.py!
        const {findVisionLauncher} = await import('../server/server-blender.mjs');
        const py = await findVisionLauncher();
        const decodeScript = [
          'import sys, numpy as np',
          'from PIL import Image',
          'from atomic_blender_mcp.agent_critic_board import DIGITS',
          'im = np.asarray(Image.open(sys.argv[1]).convert("RGB"))',
          'w = im.shape[1]',
          'code = []',
          'for i in range(6):',
          '    rows = []',
          '    for r in range(7):',
          '        bits = 0',
          '        for c in range(5):',
          '            px = im[26 + r*6 + 2, w - 260 + i*40 + c*6 + 2]',
          '            if int(px.sum()) < 200: bits |= (16 >> c)',
          '        rows.append(bits)',
          '    code.append(str(DIGITS.index(tuple(rows))))',
          'print("".join(code))',
        ].join('\n');
        const {stdout} = await runFixturePython(py, ['-c', decodeScript, path.join(folder, 'critic_sheet.png')], {cwd: process.cwd()});
        const actualProof = stdout.trim();
        // Attempt 1 intentionally returns wrong proof to verify fresh-code retry; Attempt 2 returns exact decoded proof!
        const returnedProof = blindAttempts === 1 ? '999999' : actualProof;
        return {
          conversationId: '',
          response: JSON.stringify({
            proof: returnedProof,
            rubric: {shape: 10, volume: 9, clean: 10},
            defects: [],
            summary: 'Crisp volumetric turret.',
          }),
        };
      }
      diagCalls++;
      return {conversationId: '', response: 'diagnostic'};
    },
  });

  await workers.work({partId: 'turret', folder: dir, prompt: 'build', env: {MORPHOGEM_AGENT_DIR: dir, MORPHOGEM_AGENT_RUN: run}});
  assert.equal(blindAttempts, 2);
  // Passed via 0.70*88 + 0.30*97 = 90.7 >= 90 with zero warnings -> skipped redundant 2nd diagnostic LLM call!
  assert.equal(diagCalls, 0);
  assert.equal(await qualityIssue(dir, {id: cpId, stage: 'clay', partId: 'turret', score: 88.0}, s90), null);

  const trace = await readAgentTrace(dir);
  const step = trace.steps.find(s => s.id === cpId);
  assert.equal(step.score, 90.7);
  assert.equal(step.scriptScore, 88.0);
  assert.equal(step.quality.passed, true);
  assert.equal(step.quality.agentScore, 97);
  assert.ok(step.images.includes('critic_sheet.png'));
  const sheetBytes = await readAgentTraceImage(dir, cpId, 'critic_sheet.png');
  assert.ok(sheetBytes.length > 500);
});

test('idempotent effectiveAsset (P1-01), no production mock bypass (P1-02), missing/corrupt audit fail-closed (P1-03), and read-only mirrored route (P2-07)', async t => {
  const {effectiveAsset} = await import('../scripts/agent-quality.mjs');
  const {createStudioWorkers} = await import('../scripts/agent-studio-workers.mjs');
  const {encodeRgbaPng} = await import('../scripts/mask-and-ratio-guides.mjs');
  const {resolveRoute} = await import('../scripts/agent-route.mjs');
  const {checkpoint} = await import('../scripts/blender-agent.mjs');
  const {createHash} = await import('node:crypto');
  const hash = b => createHash('sha256').update(b).digest('hex');

  const dir = await tempDir(t);
  const run = randomUUID();
  const s90 = modelSettings({clayThreshold: 90});
  const {savePolicy} = await import('../scripts/agent-quality.mjs');
  await savePolicy(dir, run, s90);

  const img = encodeRgbaPng(32, 32, new Uint8Array(32 * 32 * 4).fill(200));
  const seedMesh = Buffer.alloc(80);
  seedMesh.write('Kaydara FBX Binary  \0');
  seedMesh.writeUInt32LE(7400, 23);
  const seedScript = '# seed';
  const writeFormalClay = async (id, extra) => {
    const f = path.join(dir, id);
    await fs.mkdir(f, {recursive: true});
    await fs.writeFile(path.join(f, 'model.fbx'), seedMesh);
    await fs.writeFile(path.join(f, 'build.py'), seedScript);
    await fs.writeFile(path.join(f, 'render_front.png'), img);
    await fs.writeFile(path.join(f, 'render_iso.png'), img);
    const rec = {
      id, stage: 'clay', partId: 'hull', faces: 6, qualityProtocol: 2, auditRequired: true, preview: true,
      createdBy: run, sha256: hash(seedMesh),
      resources: {'build.py': hash(seedScript), 'render_front.png': hash(img), 'render_iso.png': hash(img)},
      evidenceHashes: {},
      ...extra,
    };
    await fs.writeFile(path.join(f, 'receipt.json'), JSON.stringify(rec));
    return rec;
  };

  // P1-01: effectiveAsset -> qualityIssue / evaluateQuality MUST NOT fuse twice!
  // Script 83 (< 84 floor) + Blind 100 -> fused 88.1 (blocked by scriptFloor AND < 90). Double-fusing would yield 91.7!
  const p1Id = randomUUID();
  await writeFormalClay(p1Id, {score: 83.0});
  await fs.writeFile(path.join(dir, `audit-${p1Id}.json`), JSON.stringify({
    id: p1Id, proofVerified: true, agentScore: 100, rubric: {shape: 10, volume: 10, clean: 10}, weakest: 10,
  }));
  const eff1 = await effectiveAsset(dir, JSON.parse(await fs.readFile(path.join(dir, p1Id, 'receipt.json'), 'utf8')), s90);
  assert.equal(eff1.effectiveScore, 88.1);
  const effAgain = await effectiveAsset(dir, eff1, s90);
  assert.equal(effAgain.effectiveScore, 88.1);
  const issue1 = await qualityIssue(dir, eff1, s90);
  assert.ok(issue1);
  assert.equal(issue1.effectiveScore, 88.1);

  // P1-03: Corrupting or deleting audit-<id>.json on a score=96 auditRequired checkpoint MUST FAIL CLOSED!
  const p3Id = randomUUID();
  const p3Rec = await writeFormalClay(p3Id, {score: 96.0});
  // Missing audit-<p3Id>.json -> must fail qualityIssue with missingRequiredAudit!
  const missingIssue = await qualityIssue(dir, p3Rec, s90);
  assert.ok(missingIssue);
  assert.equal(missingIssue.missingRequiredAudit, true);
  // Corrupted audit-<p3Id>.json -> must fail qualityIssue with corruptAudit!
  await fs.writeFile(path.join(dir, `audit-${p3Id}.json`), '{broken json');
  const corruptIssue = await qualityIssue(dir, p3Rec, s90);
  assert.ok(corruptIssue);
  assert.equal(corruptIssue.corruptAudit, true);

  // P1-02 & P2-01: In production mode, repeating identical non-JSON 'reviewed' twice fails proof verification,
  // and tampering with evidenceHashes fails checkpoint()!
  const p2Id = randomUUID();
  const workers = createStudioWorkers({
    dir,
    assertCurrent() {},
    log() {},
    async invoke({env}) {
      if (env.MORPHOGEM_AGENT_ROLE === 'builder') {
        const cpDir = path.join(dir, p2Id);
        const mesh = Buffer.alloc(80);
        mesh.write('Kaydara FBX Binary  \0');
        mesh.writeUInt32LE(7400, 23);
        const script = '# test';
        const diagStr = JSON.stringify({score: 96.0, details: [], warnings: []});
        await fs.mkdir(cpDir);
        await fs.writeFile(path.join(cpDir, 'model.fbx'), mesh);
        await fs.writeFile(path.join(cpDir, 'build.py'), script);
        await fs.writeFile(path.join(cpDir, 'render_front.png'), img);
        await fs.writeFile(path.join(cpDir, 'render_iso.png'), img);
        await fs.writeFile(path.join(cpDir, 'diagnostics.json'), diagStr);
        await fs.writeFile(path.join(cpDir, 'receipt.json'), JSON.stringify({
          id: p2Id, stage: 'clay', partId: 'arm', partName: 'Arm', score: 96.0, faces: 12,
          preview: true, qualityProtocol: 2, auditRequired: true, createdBy: run, createdAt: new Date().toISOString(),
          sha256: hash(mesh), fingerprint: 'fp-arm',
          resources: {'build.py': hash(script), 'render_front.png': hash(img), 'render_iso.png': hash(img)},
          evidenceHashes: {'diagnostics.json': hash(diagStr)},
        }));
        await fs.writeFile(path.join(dir, 'selected.json'), JSON.stringify({
          id: p2Id, run, stage: 'clay', partId: 'arm', partName: 'Arm', fingerprint: 'fp-arm',
        }));
        return {conversationId: 'c-arm', response: 'built'};
      }
      // Always return identical non-JSON 'reviewed' in production (no mock CLI env!)
      return {conversationId: '', response: 'reviewed'};
    },
  });
  await workers.work({partId: 'arm', folder: dir, prompt: 'build', env: {MORPHOGEM_AGENT_DIR: dir, MORPHOGEM_AGENT_RUN: run}});
  const p2Issue = await qualityIssue(dir, {id: p2Id, stage: 'clay', partId: 'arm', score: 96.0, qualityProtocol: 2, auditRequired: true, preview: true}, s90);
  assert.ok(p2Issue);
  assert.equal(p2Issue.proofVeto, true);

  // Tamper diagnostics.json -> checkpoint() must reject via evidenceHashes!
  await fs.writeFile(path.join(dir, p2Id, 'diagnostics.json'), '{"score":99.9}');
  await assert.rejects(checkpoint(dir, p2Id), /evidence changed/);

  // P2-07: Mirrored checkpoint cannot be directly refined as a single part
  await assert.rejects(
    resolveRoute(dir, {partId: 'arm_r', sequence: ['clay', 'material']}, {id: randomUUID(), stage: 'clay', partId: 'arm_r', mirroredFrom: p1Id}),
    /read-only|主侧/
  );
});

test('review #2 regressions: malformed proofVerified fail-closed (P1-03), extra evidence tampering (P2-01), empty post-demotion fail-closed (P2-02), pure-2D mirrorOf replay (P2-08), scoped mirror sync (REG-P2-01), and Trace mirror fail-closed (REG-P2-02)', async t => {
  const {assemblyConfig, resolveRoute} = await import('../scripts/agent-route.mjs');
  const {refinementProgress} = await import('../scripts/agent-refinement.mjs');
  const {checkpoint} = await import('../scripts/blender-agent.mjs');
  const {readAgentTrace} = await import('../server/server-agent-trace.mjs');
  const {createHash} = await import('node:crypto');
  const hash = b => createHash('sha256').update(b).digest('hex');

  const dir = await tempDir(t);
  const run = randomUUID();
  const s90 = modelSettings({clayThreshold: 90});

  // 1) P1-03: proofVerified=true with missing agentScore or missing stage rubric MUST fail closed as corruptAudit!
  for (const badAudit of [
    {proofVerified: true, agentScore: null},
    {proofVerified: true, agentScore: 96, rubric: null},
    {proofVerified: true, agentScore: 96, rubric: {shape: 10, volume: 10}}, // missing clean
    {proofVerified: true, agentScore: 99, rubric: {shape: 6, volume: 6, clean: 6}}, // forged agentScore vs rubric!
  ]) {
    const q = evaluateQuality({stage: 'clay', score: 96, auditRequired: true, qualityProtocol: 2, preview: true}, badAudit, s90);
    assert.equal(q.corruptAudit, true);
    assert.equal(q.hardVeto, true);
    assert.equal(q.passed, false);
  }

  // 2) P2-02: Demoting views when remaining score is null MUST NOT revert to pre-demotion scriptScore 96!
  const qDemotedNull = evaluateQuality(
    {
      stage: 'clay',
      score: 96,
      quality: {
        claySubscores: {geometryFitPct: 95, true3dStructurePct: 90},
        waiverEvidence: {minor_projection_mismatch: true, mean_true_3d_structure_pct: 90},
      },
    },
    {
      proofVerified: true,
      agentScore: 100,
      rubric: {shape: 10, volume: 10, clean: 10},
      demotedViews: [{view: 'front', reason: 'bad'}],
      postDemotionScore: null,
      claySubscores: null,
      waiverEvidence: {minor_projection_mismatch: false},
    },
    s90
  );
  assert.equal(qDemotedNull.scoringBase, null);
  assert.equal(qDemotedNull.demotionVeto, true);
  assert.equal(qDemotedNull.hardVeto, true);
  assert.equal(qDemotedNull.passed, false);

  // 3) P2-01: Adding an unregistered evidence file (e.g. render_iso_back.png) to a qualityProtocol=2 checkpoint MUST fail checkpoint()!
  const evId = randomUUID();
  const evDir = path.join(dir, evId);
  const mesh = Buffer.alloc(80);
  mesh.write('Kaydara FBX Binary  \0');
  mesh.writeUInt32LE(7400, 23);
  const script = '# ev';
  await fs.mkdir(evDir);
  await fs.writeFile(path.join(evDir, 'model.fbx'), mesh);
  await fs.writeFile(path.join(evDir, 'build.py'), script);
  await fs.writeFile(path.join(evDir, 'receipt.json'), JSON.stringify({
    id: evId, stage: 'clay', partId: 'wing_l', score: 92, faces: 6, qualityProtocol: 2,
    createdBy: run, createdAt: new Date().toISOString(),
    sha256: hash(mesh), resources: {'build.py': hash(script)}, evidenceHashes: {},
  }));
  assert.equal((await checkpoint(dir, evId)).id, evId);
  await fs.writeFile(path.join(evDir, 'render_iso_back.png'), 'unregistered');
  await assert.rejects(checkpoint(dir, evId), /evidence changed/);
  await fs.rm(path.join(evDir, 'render_iso_back.png'));

  // 4) P2-08: Pure-2D replay (bom -> part_design) excludes native mirrorOf part that has only 3D receipts
  const {recordArtifact} = await import('../scripts/agent-artifacts.mjs');
  const {encodeRgbaPng} = await import('../scripts/mask-and-ratio-guides.mjs');
  await fs.writeFile(path.join(dir, 'design-seed.png'), encodeRgbaPng(16, 16, new Uint8Array(16 * 16 * 4).fill(210)));
  const clayL = randomUUID(), clayR = randomUUID();
  const writeRec = async (id, obj) => {
    await fs.mkdir(path.join(dir, id), {recursive: true});
    await fs.writeFile(path.join(dir, id, 'receipt.json'), JSON.stringify({id, createdAt: new Date().toISOString(), createdBy: run, ...obj}));
    return JSON.parse(await fs.readFile(path.join(dir, id, 'receipt.json'), 'utf8'));
  };
  const bomRec = await recordArtifact(dir, run, {
    stage: 'bom',
    parts: [{id: 'wing_l', name: 'Left Wing'}, {id: 'wing_r', name: 'Right Wing', mirrorOf: 'wing_l'}],
  });
  const bomId = bomRec.id;
  const designRec = await recordArtifact(dir, run, {
    stage: 'part_design', partId: 'wing_l', partName: 'Left Wing', images: {design: 'design-seed.png'},
  }, {parent: bomId, baseDir: dir});
  const designL = designRec.id;
  const seedPng = encodeRgbaPng(16, 16, new Uint8Array(16 * 16 * 4).fill(210));
  for (const [cid, extra] of [
    [clayL, {stage: 'clay', partId: 'wing_l', partName: 'Left Wing', parent: designL, score: 95, auditRequired: true, qualityProtocol: 2, preview: true, quality: {target: 90, attempt: 1, limit: 5, passed: true}}],
    [clayR, {stage: 'clay', partId: 'wing_r', partName: 'Right Wing', parent: bomId, mirroredFrom: clayL, score: 95, preview: true, quality: {target: 90, attempt: 1, limit: 5, passed: true}}],
  ]) {
    const cf = path.join(dir, cid);
    await fs.mkdir(cf, {recursive: true});
    await fs.writeFile(path.join(cf, 'model.fbx'), mesh);
    await fs.writeFile(path.join(cf, 'build.py'), script);
    await fs.writeFile(path.join(cf, 'render_front.png'), seedPng);
    await fs.writeFile(path.join(cf, 'render_iso.png'), seedPng);
    await fs.writeFile(path.join(cf, 'receipt.json'), JSON.stringify({
      id: cid, faces: 6, sha256: hash(mesh),
      resources: {'build.py': hash(script), 'render_front.png': hash(seedPng), 'render_iso.png': hash(seedPng)},
      evidenceHashes: {}, createdAt: new Date().toISOString(), createdBy: run, ...extra,
    }));
  }

  const spec2d = {checkpointId: bomId, partId: '', sequence: ['bom', 'part_design']};
  await resolveRoute(dir, spec2d, bomRec);
  assert.deepEqual(spec2d.partIds, ['wing_l']);
  assert.ok(!spec2d.jobs.some(j => j.partId === 'wing_r'));

  // 5) REG-P2-02: Trace on mirrored checkpoint wing_r MUST reflect primary wing_l missing/corrupt audit as passed=false!
  let trace = await readAgentTrace(dir, s90);
  let stepR = trace.steps.find(s => s.id === clayR);
  assert.equal(stepR.quality.passed, false); // primary wing_l has auditRequired=true and missing audit file!
  await fs.writeFile(path.join(dir, `audit-${clayL}.json`), '{corrupt');
  trace = await readAgentTrace(dir, s90);
  stepR = trace.steps.find(s => s.id === clayR);
  assert.equal(stepR.quality.passed, false);
  assert.equal(stepR.audit.hardVeto, true);

  // 6) REG-P2-01: Scoped single-part assemblyConfig & refinementProgress accept synced mirrorOverrides for dependent mirror part!
  const newClayL = randomUUID(), newClayR = randomUUID(), newAsmId = randomUUID();
  const writeMeshRec = async (id, extra) => {
    const f = path.join(dir, id);
    await fs.mkdir(f, {recursive: true});
    await fs.writeFile(path.join(f, 'model.fbx'), mesh);
    await fs.writeFile(path.join(f, 'build.py'), script);
    const rec = {
      id, faces: 6, sha256: hash(mesh), resources: {'build.py': hash(script)},
      createdBy: run, createdAt: new Date().toISOString(), ...extra,
    };
    await fs.writeFile(path.join(f, 'receipt.json'), JSON.stringify(rec));
    return rec;
  };
  await writeMeshRec(newClayL, {stage: 'clay', partId: 'wing_l', partName: 'Left Wing', parent: clayL, score: 94});
  await writeMeshRec(newClayR, {stage: 'clay', partId: 'wing_r', partName: 'Right Wing', parent: clayL, mirroredFrom: newClayL, score: 94});
  const oldComponents = [
    {id: clayL, partId: 'wing_l', partName: 'Left Wing', position: [-1, 0, 0], rotation: [0, 0, 0], scale: 1},
    {id: clayR, partId: 'wing_r', partName: 'Right Wing', position: [1, 0, 0], rotation: [0, 0, 0], scale: 1},
  ];
  const cfg = await assemblyConfig({
    draftDir: dir,
    branch: {partId: 'wing_l', components: oldComponents, sequence: ['clay', 'assembly']},
    current: {id: newClayL},
    load: id => checkpoint(dir, id),
    mirrorOverrides: {wing_r: newClayR},
  });
  assert.equal(cfg.components.find(c => c.partId === 'wing_l').id, newClayL);
  assert.equal(cfg.components.find(c => c.partId === 'wing_r').id, newClayR);
  await writeMeshRec(newAsmId, {stage: 'assembly', parent: newClayL, components: cfg.components});
  const prog = await refinementProgress(
    {checkpointId: clayL, partId: 'wing_l', components: oldComponents, sequence: ['clay', 'assembly']},
    run,
    {id: newAsmId},
    id => checkpoint(dir, id)
  );
  assert.equal(prog.remaining.length, 0);

  // 7) Review #3 regressions:
  //    - P1-03: critical blindDefect re-derives majorDefectVeto (or corruptAudit if majorDefectVeto===false)
  const critMissingFlag = evaluateQuality(
    {stage: 'clay', score: 96, auditRequired: true},
    {proofVerified: true, agentScore: 100, rubric: {shape: 10, volume: 10, clean: 10}, blindDefects: [{severity: 'critical', area: 'hull', issue: 'hole'}]},
    s90
  );
  assert.equal(critMissingFlag.majorDefectVeto, true);
  assert.equal(critMissingFlag.passed, false);
  const critContradict = evaluateQuality(
    {stage: 'clay', score: 96, auditRequired: true},
    {proofVerified: true, agentScore: 100, rubric: {shape: 10, volume: 10, clean: 10}, majorDefectVeto: false, blindDefects: [{severity: 'critical'}]},
    s90
  );
  assert.equal(critContradict.corruptAudit, true);
  assert.equal(critContradict.passed, false);

  //    - P2-02: effectiveScore===null stays Tier 0 (never falls back to rawScore 96 against a finite hard-vetoed 91.6)
  const {effectiveAsset, qualityRank} = await import('../scripts/agent-quality.mjs');
  const rankNull = qualityRank({score: 96, resolvedQuality: qDemotedNull});
  assert.equal(rankNull.tier, 0);
  assert.ok(compareQuality({score: 88, resolvedQuality: {qualitySource: 'dual_track', effectiveScore: 91.6, passed: false, hardVeto: true}}, {score: 96, resolvedQuality: qDemotedNull}) > 0);
  const effNullId = randomUUID();
  await writeMeshRec(effNullId, {stage: 'clay', partId: 'wing_l', score: 96});
  await fs.writeFile(path.join(dir, `audit-${effNullId}.json`), JSON.stringify({
    id: effNullId, proofVerified: true, agentScore: 100, rubric: {shape: 10, volume: 10, clean: 10},
    demotedViews: [{view: 'front', reason: 'bad'}], postDemotionScore: null,
  }));
  const effNullRec = JSON.parse(await fs.readFile(path.join(dir, effNullId, 'receipt.json'), 'utf8'));
  const effNullAsset = await effectiveAsset(dir, effNullRec, s90);
  assert.equal(effNullAsset.score, null);

  //    - NEW-P2-01: Cyclic mirroredFrom terminates cleanly without infinite recursion
  const cycId = randomUUID();
  const cycRec = await writeRec(cycId, {stage: 'clay', partId: 'cyc', score: 95, mirroredFrom: cycId});
  const cycQ = await resolveQuality(dir, cycRec, s90);
  assert.equal(cycQ.passed, false);
  assert.equal(cycQ.hardVeto, true);
  const cycIssue = await qualityIssue(dir, cycRec, s90);
  assert.ok(cycIssue);

  //    - NEW-P2-02: Part named "constructor" in assemblyConfig does not collide with Object.prototype in mirrorOverrides
  const ctorId = randomUUID();
  await writeMeshRec(ctorId, {stage: 'clay', partId: 'constructor', partName: 'Ctor', score: 95});
  const ctorCfg = await assemblyConfig({
    draftDir: dir,
    branch: {
      partId: 'wing_l',
      components: [...oldComponents, {id: ctorId, partId: 'constructor', partName: 'Ctor', position: [0, 0, 0], rotation: [0, 0, 0], scale: 1}],
      sequence: ['clay', 'assembly'],
    },
    current: {id: newClayL},
    load: id => checkpoint(dir, id),
    mirrorOverrides: Object.assign(Object.create(null), {wing_r: newClayR}),
  });
  assert.equal(ctorCfg.components.find(c => c.partId === 'constructor').id, ctorId);

  //    - REG-P2-02: Final with linked inspectionId still inherits fused score from mesh parent in Trace
  const clayLinkedId = randomUUID(), colorLinkedId = randomUUID();
  const matId = randomUUID(), finalLinkedId = randomUUID(), inspFolder = 'inspection-Z99';
  await writeMeshRec(clayLinkedId, {stage: 'clay', partId: '', score: 94, quality: {target: 90, attempt: 1, limit: 5, passed: true}});
  await writeMeshRec(colorLinkedId, {stage: 'coloring', partId: '', parent: clayLinkedId, score: 94, quality: {target: 90, attempt: 1, limit: 5, passed: true}});
  await writeMeshRec(matId, {stage: 'material', partId: '', parent: colorLinkedId, score: 84, quality: {target: 85, attempt: 1, limit: 5, passed: false}});
  await fs.writeFile(path.join(dir, `audit-${matId}.json`), JSON.stringify({
    id: matId, bestId: matId, proofVerified: true, agentScore: 100, rubric: {response: 10, relief: 10, clean: 10}, critique: 'good',
  }));
  await fs.mkdir(path.join(dir, inspFolder), {recursive: true});
  await fs.writeFile(path.join(dir, inspFolder, 'part_review.json'), JSON.stringify({parts: [{name: 'Hull', triangles: 12}]}));
  await fs.writeFile(path.join(dir, inspFolder, 'inspection.json'), JSON.stringify({checkpointId: matId, stage: 'material', run}));
  await writeMeshRec(finalLinkedId, {stage: 'final', partId: '', parent: matId, inspectionId: inspFolder, score: 84});
  const trLinked = await readAgentTrace(dir, modelSettings({materialThreshold: 85}));
  const finalStep = trLinked.steps.find(s => s.id === finalLinkedId);
  assert.equal(finalStep.parent, inspFolder);
  assert.equal(finalStep.score, 88.8); // 0.70*84 + 0.30*100 = 88.8 inherited across linked inspection!

  // 8) Review #4 regressions:
  //    - NEW-P1-01: Material mirror pointing to Clay or BOM source MUST fail closed!
  const badMirrorClaySrc = await writeRec(randomUUID(), {
    stage: 'material', partId: 'wing_r', mirroredFrom: clayL, score: 95,
  });
  const badMirrorBomSrc = await writeRec(randomUUID(), {
    stage: 'material', partId: 'wing_r', mirroredFrom: bomId, score: 95,
  });
  assert.equal((await resolveQuality(dir, badMirrorClaySrc, s90)).passed, false);
  assert.equal((await resolveQuality(dir, badMirrorBomSrc, s90)).passed, false);
  assert.ok(await qualityIssue(dir, badMirrorClaySrc, s90));
  assert.ok(await qualityIssue(dir, badMirrorBomSrc, s90));

  //    - P1-03: Orphaned vetoReasons: ['blind_major_defect'] without majorDefectVeto/defect fails closed!
  const orphanVeto = evaluateQuality(
    {stage: 'clay', score: 96, auditRequired: true},
    {proofVerified: true, agentScore: 100, rubric: {shape: 10, volume: 10, clean: 10}, vetoReasons: ['blind_major_defect'], blindDefects: []},
    s90
  );
  assert.equal(orphanVeto.corruptAudit, true);
  assert.equal(orphanVeto.passed, false);

  //    - P2-02: CLI status & Trace bestScore update when second build is invalidated to effectiveScore=null!
  const {agentCommand} = await import('../scripts/blender-agent.mjs');
  const {savePolicy} = await import('../scripts/agent-quality.mjs');
  const runP202 = randomUUID();
  await savePolicy(dir, runP202, s90);
  const b1 = randomUUID(), b2 = randomUUID();
  await writeMeshRec(b1, {stage: 'clay', partId: 'fin', score: 88, createdBy: runP202, createdAt: '2026-05-01T00:00:01.000Z', quality: {target: 90, attempt: 1, limit: 5, passed: false, bestScore: 88}});
  await fs.writeFile(path.join(dir, `audit-${b1}.json`), JSON.stringify({
    id: b1, bestId: b1, proofVerified: true, agentScore: 100, rubric: {shape: 10, volume: 10, clean: 10}, majorDefectVeto: true, critique: 'defect',
  }));
  await writeMeshRec(b2, {stage: 'clay', partId: 'fin', score: 96, createdBy: runP202, createdAt: '2026-05-01T00:00:02.000Z', quality: {target: 90, attempt: 2, limit: 5, passed: true, bestScore: 96}});
  await fs.writeFile(path.join(dir, `audit-${b2}.json`), JSON.stringify({
    id: b2, bestId: b1, proofVerified: true, agentScore: 100, rubric: {shape: 10, volume: 10, clean: 10},
    demotedViews: [{view: 'front', reason: 'bad'}], postDemotionScore: null, critique: 'demoted',
  }));
  const st = await agentCommand(dir, runP202, 'status');
  const v2 = st.versions.find(v => v.id === b2);
  assert.equal(v2.score, null);
  assert.equal(v2.effectiveScore, null);
  assert.equal(v2.scriptScore, 96);
  const trP202 = await readAgentTrace(dir, s90);
  assert.equal(trP202.steps.find(s => s.id === b2).quality.bestScore, 91.6);

  // 9) Review #5 regressions:
  //    - NEW-P1-01: whole-model primary, unrelated BOM sibling, and non-UUID mirroredFrom MUST fail closed!
  const wholePrimary = await writeRec(randomUUID(), {stage: 'clay', partId: '', score: 96});
  const mirrorFromWhole = await writeRec(randomUUID(), {stage: 'clay', partId: 'wing_r', mirroredFrom: wholePrimary.id, score: 96});
  assert.equal((await resolveQuality(dir, mirrorFromWhole, s90)).passed, false);

  const unrelatedSibling = await writeRec(randomUUID(), {stage: 'clay', partId: 'torso', parent: bomId, score: 96});
  const mirrorFromUnrelated = await writeRec(randomUUID(), {stage: 'clay', partId: 'wing_r', parent: bomId, mirroredFrom: unrelatedSibling.id, score: 96});
  assert.equal((await resolveQuality(dir, mirrorFromUnrelated, s90)).passed, false);

  const nonUuidMirror = await writeRec(randomUUID(), {stage: 'clay', partId: 'wing_r', mirroredFrom: 'not-a-valid-uuid', auditRequired: true, score: 96});
  assert.equal((await resolveQuality(dir, nonUuidMirror, s90)).passed, false);
  assert.ok(await qualityIssue(dir, nonUuidMirror, s90));

  //    - P1-03: string vetoReasons, orphaned flat_extrusion / reference_hull_copied, and legacy blind_major_defect without proofVerified fail closed!
  for (const badRec of [
    {proofVerified: true, agentScore: 100, rubric: {shape: 10, volume: 10, clean: 10}, vetoReasons: 'blind_major_defect'},
    {proofVerified: true, agentScore: 100, rubric: {shape: 10, volume: 10, clean: 10}, vetoReasons: ['flat_extrusion']},
    {proofVerified: true, agentScore: 100, rubric: {shape: 10, volume: 10, clean: 10}, vetoReasons: ['reference_hull_copied']},
    {vetoReasons: ['blind_major_defect']},
    {proofVerified: true, agentScore: 100, rubric: {shape: 10, volume: 10, clean: 10}, blindDefects: [{area: 'hull', issue: 'missing severity'}]},
  ]) {
    const q = evaluateQuality({stage: 'clay', score: 96}, badRec, s90);
    assert.equal(q.corruptAudit, true);
    assert.equal(q.passed, false);
  }

  //    - P2-02: CLI status WITHOUT policy file still resolves invalidated post-demotion score to null!
  const stNoPolicy = await agentCommand(dir, randomUUID(), 'status');
  const v2NoPolicy = stNoPolicy.versions.find(v => v.id === b2);
  assert.equal(v2NoPolicy.score, null);
  assert.equal(v2NoPolicy.effectiveScore, null);
  assert.equal(v2NoPolicy.scriptScore, 96);

  //    - REG-P2-03: Same-partId mirror fails closed in BOTH resolveQuality and readAgentTrace!
  const samePartPrimary = await writeRec(randomUUID(), {stage: 'clay', partId: 'same_p', score: 96, quality: {target: 90, attempt: 1, limit: 5, passed: true}});
  await fs.writeFile(path.join(dir, `audit-${samePartPrimary.id}.json`), JSON.stringify({
    id: samePartPrimary.id, bestId: samePartPrimary.id, proofVerified: true, agentScore: 100, rubric: {shape: 10, volume: 10, clean: 10}, critique: 'ok',
  }));
  const samePartMirror = await writeRec(randomUUID(), {stage: 'clay', partId: 'same_p', mirroredFrom: samePartPrimary.id, score: 96, quality: {target: 90, attempt: 1, limit: 5, passed: true}});
  assert.equal((await resolveQuality(dir, samePartMirror, s90)).passed, false);
  const trSame = await readAgentTrace(dir, s90);
  const stepSame = trSame.steps.find(s => s.id === samePartMirror.id);
  assert.equal(stepSame.quality.passed, false);
  assert.equal(stepSame.score, null);

  // 10) Review #6 regressions:
  //    - NEW-P1-01: Cross-BOM同名 part theft fails closed in resolveQuality, assemblyConfig, AND qualityIssue!
  const bom2 = await recordArtifact(dir, run, {
    stage: 'bom',
    parts: [{id: 'wing_l', name: 'Left Wing v2'}, {id: 'wing_r', name: 'Right Wing v2', mirrorOf: 'wing_l'}],
  });
  const wingLBom2 = await writeMeshRec(randomUUID(), {stage: 'clay', partId: 'wing_l', partName: 'Left Wing v2', parent: bom2.id, score: 96});
  await fs.writeFile(path.join(dir, `audit-${wingLBom2.id}.json`), JSON.stringify({
    id: wingLBom2.id, bestId: wingLBom2.id, proofVerified: true, agentScore: 100, rubric: {shape: 10, volume: 10, clean: 10}, critique: 'ok',
  }));
  // wingRBom1 belongs to bomId, yet forged mirroredFrom points to wingLBom2 from bom2!
  const crossBomMirror = await writeMeshRec(randomUUID(), {
    stage: 'clay', partId: 'wing_r', partName: 'Right Wing', parent: bomId, parents: [bomId, wingLBom2.id], mirroredFrom: wingLBom2.id, score: 96,
  });
  const crossQ = await resolveQuality(dir, crossBomMirror, s90);
  assert.equal(crossQ.passed, false);
  assert.ok(crossQ.vetoReasons.includes('mirror_cross_bom_lineage'));
  const crossJoinFile = 'join-cross.json';
  await fs.writeFile(path.join(dir, crossJoinFile), JSON.stringify({
    parts: [
      {id: newClayL, position: [-1, 0, 0]},
      {id: crossBomMirror.id, position: [1, 0, 0]},
    ],
  }));
  await assert.rejects(
    assemblyConfig({
      draftDir: dir,
      branch: null,
      current: null,
      load: id => checkpoint(dir, id),
      name: crossJoinFile,
      expected: null,
    }),
    /Mirrored component must derive from the primary component in this assembly/
  );
  // Also verify assembly qualityIssue rejects mixing newClayL with a mirror pointing to another wing_l
  const validClayL2 = await writeMeshRec(randomUUID(), {stage: 'clay', partId: 'wing_l', partName: 'Left Wing', parent: bomId, score: 96});
  await fs.writeFile(path.join(dir, `audit-${validClayL2.id}.json`), JSON.stringify({
    id: validClayL2.id, bestId: validClayL2.id, proofVerified: true, agentScore: 100, rubric: {shape: 10, volume: 10, clean: 10}, critique: 'ok',
  }));
  await fs.writeFile(path.join(dir, `audit-${newClayL}.json`), JSON.stringify({
    id: newClayL, bestId: newClayL, proofVerified: true, agentScore: 100, rubric: {shape: 10, volume: 10, clean: 10}, critique: 'ok',
  }));
  const mirrorOfL2 = await writeMeshRec(randomUUID(), {
    stage: 'clay', partId: 'wing_r', partName: 'Right Wing', parent: bomId, mirroredFrom: validClayL2.id, score: 96,
  });
  const mixedAsm = await writeMeshRec(randomUUID(), {
    stage: 'assembly',
    components: [
      {id: newClayL, partId: 'wing_l', partName: 'Left Wing', position: [-1, 0, 0], rotation: [0, 0, 0], scale: 1},
      {id: mirrorOfL2.id, partId: 'wing_r', partName: 'Right Wing', position: [1, 0, 0], rotation: [0, 0, 0], scale: 1},
    ],
  });
  const mixedIssue = await qualityIssue(dir, mixedAsm, s90);
  assert.ok(mixedIssue);
  assert.ok(mixedIssue.resolvedQuality.vetoReasons.includes('mirror_assembly_source_mismatch'));

  //    - P1-03 residual: proofVerified=true with orphaned 'missing_required_audit' fails closed!
  const orphanMissingReq = evaluateQuality(
    {stage: 'clay', score: 96, auditRequired: true},
    {proofVerified: true, agentScore: 100, rubric: {shape: 10, volume: 10, clean: 10}, vetoReasons: ['missing_required_audit']},
    s90
  );
  assert.equal(orphanMissingReq.corruptAudit, true);
  assert.equal(orphanMissingReq.passed, false);

  //    - REG-P2-03 & REG-P2-04: non-UUID mirroredFrom without auditRequired fails in Trace too, and non-array parents does NOT crash status or readAgentTrace!
  const badMirrorNoAuditReq = await writeRec(randomUUID(), {
    stage: 'clay', partId: 'wing_r', mirroredFrom: 'corrupt-id', score: 96, quality: {target: 90, attempt: 1, limit: 5, passed: true},
  });
  const corruptParentsPrimary = await writeRec(randomUUID(), {
    stage: 'clay', partId: 'wing_l', parents: {bad: 1}, score: 96, quality: {target: 90, attempt: 1, limit: 5, passed: true},
  });
  const mirrorOfCorruptParents = await writeRec(randomUUID(), {
    stage: 'clay', partId: 'wing_r', mirroredFrom: corruptParentsPrimary.id, score: 96, quality: {target: 90, attempt: 1, limit: 5, passed: true},
  });
  const stSafe = await agentCommand(dir, runP202, 'status');
  assert.ok(Array.isArray(stSafe.versions));
  const trSafe = await readAgentTrace(dir, s90);
  const trBadMirror = trSafe.steps.find(s => s.id === badMirrorNoAuditReq.id);
  assert.equal(trBadMirror.quality.passed, false);
  assert.equal(trBadMirror.score, null);
  const trCorruptP = trSafe.steps.find(s => s.id === mirrorOfCorruptParents.id);
  assert.equal(trCorruptP.quality.passed, false);
  assert.equal(trCorruptP.score, null);

  // 11) Review #7 regressions:
  //    - NEW-P1-01: Missing, corrupted, or self-cyclic intermediate parent in mirror lineage fails closed!
  const missingParentId = randomUUID();
  const mirrorWithMissingParent = await writeMeshRec(randomUUID(), {
    stage: 'clay', partId: 'wing_r', partName: 'Right Wing', parent: missingParentId, mirroredFrom: wingLBom2.id, score: 96,
  });
  const missingParentQ = await resolveQuality(dir, mirrorWithMissingParent, s90);
  assert.equal(missingParentQ.passed, false);
  assert.ok(missingParentQ.vetoReasons.includes('corrupt_parent_lineage'));

  const cyclicMidId = randomUUID();
  await writeRec(cyclicMidId, {stage: 'part_views', partId: 'wing_r', parent: cyclicMidId});
  const mirrorWithCyclicParent = await writeMeshRec(randomUUID(), {
    stage: 'clay', partId: 'wing_r', partName: 'Right Wing', parent: cyclicMidId, mirroredFrom: wingLBom2.id, score: 96,
  });
  const cyclicParentQ = await resolveQuality(dir, mirrorWithCyclicParent, s90);
  assert.equal(cyclicParentQ.passed, false);
  assert.ok(cyclicParentQ.vetoReasons.includes('corrupt_parent_lineage'));

  //    - REG-P2-04: Legacy model checkpoint WITHOUT quality block and WITH malformed parents ({}, [1], 'bad') shows score=null in Trace too!
  const legacyBadParents = await writeRec(randomUUID(), {
    stage: 'clay', partId: 'legacy_p', parents: [123], score: 96,
  });
  const trLegacy = await readAgentTrace(dir, s90);
  assert.equal(trLegacy.steps.find(s => s.id === legacyBadParents.id).score, null);

  //    - REG-P2-05: Scoped BOM single-part refinement binds synced mirror to NEW BOM (bom2), passing resolveQuality & qualityIssue!
  const syncedMirrorBom2 = await writeMeshRec(randomUUID(), {
    stage: 'clay', partId: 'wing_r', partName: 'Right Wing v2', parent: bom2.id, parents: [bom2.id, wingLBom2.id], mirroredFrom: wingLBom2.id, score: 96,
  });
  const syncedQ = await resolveQuality(dir, syncedMirrorBom2, s90);
  assert.equal(syncedQ.passed, true);
  assert.equal(syncedQ.effectiveScore, 97.2);
  const syncedAsm = await writeMeshRec(randomUUID(), {
    stage: 'assembly',
    parent: wingLBom2.id,
    components: [
      {id: wingLBom2.id, partId: 'wing_l', partName: 'Left Wing v2', position: [-1, 0, 0], rotation: [0, 0, 0], scale: 1},
      {id: syncedMirrorBom2.id, partId: 'wing_r', partName: 'Right Wing v2', position: [1, 0, 0], rotation: [0, 0, 0], scale: 1},
    ],
  });
  assert.equal(await qualityIssue(dir, syncedAsm, s90), null);
});

test('review #8 regressions: corrupt BOM fail-closed (NEW-P1-01), final Trace/CLI status parity (REG-P2-04), and >48-node scoped BOM lineage sync (REG-P2-05)', async t => {
  const {recordArtifact} = await import('../scripts/agent-artifacts.mjs');
  const {checkpoint, agentCommand} = await import('../scripts/blender-agent.mjs');
  const {findSingleLineageBom} = await import('../scripts/agent-quality.mjs');
  const {assemblyConfig} = await import('../scripts/agent-route.mjs');
  const {refinementProgress} = await import('../scripts/agent-refinement.mjs');
  const {readAgentTrace} = await import('../server/server-agent-trace.mjs');
  const {createHash} = await import('node:crypto');
  const hash = b => createHash('sha256').update(b).digest('hex');

  const dir = await tempDir(t);
  const run = randomUUID();
  const s90 = modelSettings({clayThreshold: 90, coloringThreshold: 90, materialThreshold: 90});
  const mesh = Buffer.alloc(80);
  mesh.write('Kaydara FBX Binary  \0');
  mesh.writeUInt32LE(7400, 23);
  const script = '# r8';

  const writeMeshRec = async (id, extra) => {
    const f = path.join(dir, id);
    await fs.mkdir(f, {recursive: true});
    await fs.writeFile(path.join(f, 'model.fbx'), mesh);
    await fs.writeFile(path.join(f, 'build.py'), script);
    const rec = {
      id, faces: 6, sha256: hash(mesh), fingerprint: hash(id), resources: {'build.py': hash(script)},
      createdBy: run, createdAt: new Date().toISOString(), ...extra,
    };
    await fs.writeFile(path.join(f, 'receipt.json'), JSON.stringify(rec));
    return rec;
  };

  // 1) NEW-P1-01: Signed BOM integrity matrix (explicit parent lineage + createdBy fallback)
  const bom = await recordArtifact(dir, run, {
    stage: 'bom',
    parts: [
      {id: 'body', name: 'Body'},
      {id: 'wing_l', name: 'Left Wing'},
      {id: 'wing_r', name: 'Right Wing', mirrorOf: 'wing_l'},
    ],
  });
  const bomReceiptPath = path.join(dir, bom.id, 'receipt.json');
  const originalBomJson = await fs.readFile(bomReceiptPath, 'utf8');

  const bodyClay = await writeMeshRec(randomUUID(), {stage: 'clay', partId: 'body', partName: 'Body', parent: bom.id, score: 96});
  await fs.writeFile(path.join(dir, `audit-${bodyClay.id}.json`), JSON.stringify({
    id: bodyClay.id, bestId: bodyClay.id, proofVerified: true, agentScore: 100, rubric: {shape: 10, volume: 10, clean: 10}, critique: 'ok',
  }));
  // Forged mirror: wing_r claims mirroredFrom body (instead of wing_l)
  const forgedWingRExplicit = await writeMeshRec(randomUUID(), {
    stage: 'clay', partId: 'wing_r', partName: 'Right Wing', parent: bom.id, mirroredFrom: bodyClay.id, score: 96,
  });
  // Parentless createdBy fallback pair
  const bodyClayFallback = await writeMeshRec(randomUUID(), {stage: 'clay', partId: 'body', partName: 'Body', score: 96});
  await fs.writeFile(path.join(dir, `audit-${bodyClayFallback.id}.json`), JSON.stringify({
    id: bodyClayFallback.id, bestId: bodyClayFallback.id, proofVerified: true, agentScore: 100, rubric: {shape: 10, volume: 10, clean: 10}, critique: 'ok',
  }));
  const forgedWingRFallback = await writeMeshRec(randomUUID(), {
    stage: 'clay', partId: 'wing_r', partName: 'Right Wing', mirroredFrom: bodyClayFallback.id, score: 96,
  });

  const assertBothRejected = async label => {
    for (const target of [forgedWingRExplicit, forgedWingRFallback]) {
      const q = await resolveQuality(dir, target, s90);
      assert.equal(q.passed, false, `${label}: resolveQuality must reject`);
      assert.equal(q.hardVeto, true, `${label}: hardVeto must be true`);
      assert.ok(await qualityIssue(dir, target, s90), `${label}: qualityIssue must reject`);
    }
  };

  // Row 1: Normal BOM -> checkpoint passes, mirror gate rejects forged body->wing_r
  assert.equal((await checkpoint(dir, bom.id)).id, bom.id);
  await assertBothRejected('normal BOM');

  // Row 2: Missing `parts` (even if crypto fields stripped) -> checkpoint rejects, mirror gate rejects
  const rawBomObj = JSON.parse(originalBomJson);
  const {parts: _omitParts, sha256: _s1, fingerprint: _f1, parentHashes: _p1, ...noPartsUnsigned} = rawBomObj;
  await fs.writeFile(bomReceiptPath, JSON.stringify(noPartsUnsigned));
  await assert.rejects(checkpoint(dir, bom.id));
  await assertBothRejected('missing parts');

  // Row 3: `parts` is object `{}` -> checkpoint rejects, mirror gate rejects
  await fs.writeFile(bomReceiptPath, JSON.stringify({...noPartsUnsigned, parts: {wing_r: {mirrorOf: 'body'}}}));
  await assert.rejects(checkpoint(dir, bom.id));
  await assertBothRejected('parts is object');

  // Row 4: Tampered signed `parts` (forging mirrorOf='body' without valid sha256) -> checkpoint rejects, mirror gate rejects
  await fs.writeFile(bomReceiptPath, JSON.stringify({
    ...rawBomObj,
    parts: [{id: 'body', name: 'Body'}, {id: 'wing_r', name: 'Right Wing', mirrorOf: 'body'}],
  }));
  await assert.rejects(checkpoint(dir, bom.id));
  await assertBothRejected('tampered signed parts');

  // Row 5: BOM self-cyclic parent chain (even unsigned) -> checkpoint rejects, mirror gate rejects
  await fs.writeFile(bomReceiptPath, JSON.stringify({
    ...noPartsUnsigned,
    parent: bom.id,
    parents: [bom.id],
    parts: [{id: 'body', name: 'Body'}, {id: 'wing_r', name: 'Right Wing', mirrorOf: 'body'}],
  }));
  await assert.rejects(checkpoint(dir, bom.id));
  await assertBothRejected('cyclic BOM parent');

  // Row 6: BOM missing parent receipt (even unsigned) -> checkpoint rejects, mirror gate rejects
  const missingAnc = randomUUID();
  await fs.writeFile(bomReceiptPath, JSON.stringify({
    ...noPartsUnsigned,
    parent: missingAnc,
    parents: [missingAnc],
    parts: [{id: 'body', name: 'Body'}, {id: 'wing_r', name: 'Right Wing', mirrorOf: 'body'}],
  }));
  await assert.rejects(checkpoint(dir, bom.id));
  await assertBothRejected('missing BOM parent');

  // Row 7: Restore normal BOM -> checkpoint passes again, forged mirror still rejected
  await fs.writeFile(bomReceiptPath, originalBomJson);
  assert.equal((await checkpoint(dir, bom.id)).id, bom.id);
  await assertBothRejected('restored BOM');

  // 2) REG-P2-04: Trace and CLI status parity across clay/coloring/material/final without quality block
  const writeRawRec = async (id, obj) => {
    await fs.mkdir(path.join(dir, id), {recursive: true});
    const rec = {id, createdBy: run, createdAt: new Date().toISOString(), ...obj};
    await fs.writeFile(path.join(dir, id, 'receipt.json'), JSON.stringify(rec));
    return rec;
  };
  const badClay = await writeRawRec(randomUUID(), {stage: 'clay', partId: 'x', parents: [123], score: 96});
  const badColor = await writeRawRec(randomUUID(), {stage: 'coloring', partId: 'x', parents: [123], score: 96});
  const badMat = await writeRawRec(randomUUID(), {stage: 'material', partId: 'x', parents: [123], score: 96});
  const badFinalParents = await writeRawRec(randomUUID(), {stage: 'final', parent: bodyClay.id, parents: [123], score: 96});
  const badFinalMissingParent = await writeRawRec(randomUUID(), {stage: 'final', parent: randomUUID(), score: 96});
  const badFinalBomParent = await writeRawRec(randomUUID(), {stage: 'final', parent: bom.id, score: 96});
  const corruptAsm = await writeRawRec(randomUUID(), {stage: 'assembly', components: [], score: 96});
  const badFinalCorruptAsm = await writeRawRec(randomUUID(), {stage: 'final', parent: corruptAsm.id, score: 96});
  const validAsm = await writeMeshRec(randomUUID(), {
    stage: 'assembly',
    components: [{id: bodyClay.id, partId: 'body', partName: 'Body'}],
    score: 93,
  });
  const goodFinalAsm = await writeMeshRec(randomUUID(), {stage: 'final', parent: validAsm.id, components: validAsm.components, score: 93});
  const goodFinalClay = await writeMeshRec(randomUUID(), {stage: 'final', partId: 'body', parent: bodyClay.id, score: 96});

  const tr8 = await readAgentTrace(dir, s90);
  const st8 = await agentCommand(dir, randomUUID(), 'status');
  for (const badId of [
    badClay.id, badColor.id, badMat.id,
    badFinalParents.id, badFinalMissingParent.id, badFinalBomParent.id, badFinalCorruptAsm.id,
  ]) {
    assert.equal(tr8.steps.find(s => s.id === badId)?.score, null, `Trace must clear score for ${badId}`);
    assert.equal(st8.versions.find(v => v.id === badId)?.score, null, `CLI status must clear score for ${badId}`);
  }
  assert.equal(tr8.steps.find(s => s.id === goodFinalAsm.id)?.score, 93);
  assert.equal(st8.versions.find(v => v.id === goodFinalAsm.id)?.score, 93);
  assert.equal(tr8.steps.find(s => s.id === goodFinalClay.id)?.score, 97.2);
  assert.equal(st8.versions.find(v => v.id === goodFinalClay.id)?.score, 97.2);

  // 3) REG-P2-05: >48-node scoped BOM refinement chain (15 clay + 15 coloring + 16 material + 2D stages = 50+ hops)
  const newBom = await recordArtifact(dir, run, {
    stage: 'bom',
    parts: [
      {id: 'body', name: 'Body'},
      {id: 'wing_l', name: 'Left Wing Refined'},
      {id: 'wing_r', name: 'Right Wing', mirrorOf: 'wing_l'},
    ],
  }, {parent: bom.id});

  const oldWingL = await writeMeshRec(randomUUID(), {stage: 'material', partId: 'wing_l', partName: 'Left Wing', parent: bom.id, score: 95});
  const oldWingR = await writeMeshRec(randomUUID(), {stage: 'material', partId: 'wing_r', partName: 'Right Wing', parent: bom.id, mirroredFrom: oldWingL.id, score: 95});
  await fs.writeFile(path.join(dir, `audit-${oldWingL.id}.json`), JSON.stringify({
    id: oldWingL.id, bestId: oldWingL.id, proofVerified: true, agentScore: 100, rubric: {response: 10, relief: 10, clean: 10}, critique: 'ok',
  }));

  let head = newBom.id;
  for (const [stg, count] of [['clay', 17], ['coloring', 17], ['material', 18]]) {
    for (let i = 0; i < count; i++) {
      const stepRec = await writeMeshRec(randomUUID(), {
        stage: stg, partId: 'wing_l', partName: 'Left Wing Refined', parent: head, score: 96,
      });
      head = stepRec.id;
    }
  }
  // head is now 52 hops downstream of newBom (> old 48 limit)!
  const rub = {response: 10, relief: 10, clean: 10};
  await fs.writeFile(path.join(dir, `audit-${head}.json`), JSON.stringify({
    id: head, bestId: head, proofVerified: true, agentScore: 100, rubric: rub, critique: 'ok',
  }));
  const headRec = JSON.parse(await fs.readFile(path.join(dir, head, 'receipt.json'), 'utf8'));
  const resolvedBom = await findSingleLineageBom(dir, headRec);
  assert.equal(resolvedBom.ok, true);
  assert.equal(resolvedBom.bom?.id, newBom.id); // Must resolve newBom (52 hops), NEVER null or old bom!

  // Synced mirror bound to newBom.id passes resolveQuality, assemblyConfig, refinementProgress, and qualityIssue!
  const syncedLongMirror = await writeMeshRec(randomUUID(), {
    stage: 'material', partId: 'wing_r', partName: 'Right Wing', parent: newBom.id, parents: [newBom.id, head], mirroredFrom: head, score: 96,
  });
  const longMirrorQ = await resolveQuality(dir, syncedLongMirror, s90);
  assert.equal(longMirrorQ.passed, true);
  assert.equal(longMirrorQ.effectiveScore, 97.2);

  const oldComponents = [
    {id: bodyClay.id, partId: 'body', partName: 'Body', position: [0, 0, 0], rotation: [0, 0, 0], scale: 1},
    {id: oldWingL.id, partId: 'wing_l', partName: 'Left Wing', position: [-1, 0, 0], rotation: [0, 0, 0], scale: 1},
    {id: oldWingR.id, partId: 'wing_r', partName: 'Right Wing', position: [1, 0, 0], rotation: [0, 0, 0], scale: 1},
  ];
  const longCfg = await assemblyConfig({
    draftDir: dir,
    branch: {checkpointId: bom.id, partId: 'wing_l', components: oldComponents, sequence: ['bom', 'clay', 'coloring', 'material', 'assembly']},
    current: {id: head},
    load: id => checkpoint(dir, id),
    mirrorOverrides: Object.assign(Object.create(null), {wing_r: syncedLongMirror.id}),
  });
  const longAsm = await writeMeshRec(randomUUID(), {
    stage: 'assembly', parent: head, components: longCfg.components, score: 95,
  });
  const longProg = await refinementProgress(
    {checkpointId: bom.id, partId: 'wing_l', components: oldComponents, sequence: ['bom', 'clay', 'coloring', 'material', 'assembly']},
    run,
    {id: longAsm.id},
    id => checkpoint(dir, id)
  );
  assert.equal(longProg.remaining.length, 0);
  assert.equal(await qualityIssue(dir, longAsm, s90), null);
});

test('review #9 regressions: signed BOM anti-downgrade (NEW-P1-01), corrupt final publication block (REG-P1-01), uncommitted folder tolerance (REG-P2-06), whole_views V2 route (REG-P2-07), and assembly upstream chain parity (REG-P2-08)', async t => {
  const {recordArtifact} = await import('../scripts/agent-artifacts.mjs');
  const {checkpoint, agentCommand} = await import('../scripts/blender-agent.mjs');
  const {resolveRoute} = await import('../scripts/agent-route.mjs');
  const {readAgentTrace} = await import('../server/server-agent-trace.mjs');
  const {createBlenderRun} = await import('../server/server-blender-agent.mjs');
  const {createNewProject, packProject, unpackProject} = await import('../public/mgem-project.mjs');
  const {registerGraphDocument} = await import('../public/node-graph.mjs');
  const {encodeRgbaPng} = await import('../scripts/mask-and-ratio-guides.mjs');
  const {createHash} = await import('node:crypto');
  const hash = b => createHash('sha256').update(b).digest('hex');

  const dir = await tempDir(t);
  const run = randomUUID();
  const s90 = modelSettings({clayThreshold: 90, coloringThreshold: 90, materialThreshold: 90});
  const img = encodeRgbaPng(16, 16, new Uint8Array(16 * 16 * 4).fill(220));
  await fs.writeFile(path.join(dir, 'img.png'), img);
  const mesh = Buffer.alloc(80);
  mesh.write('Kaydara FBX Binary  \0');
  mesh.writeUInt32LE(7400, 23);
  const script = '# r9';

  const writeMesh = async (id, extra) => {
    const f = path.join(dir, id);
    await fs.mkdir(f, {recursive: true});
    await fs.writeFile(path.join(f, 'model.fbx'), mesh);
    await fs.writeFile(path.join(f, 'build.py'), script);
    const rec = {
      id, faces: 6, sha256: hash(mesh), fingerprint: hash(id), resources: {'build.py': hash(script)},
      createdBy: run, createdAt: new Date().toISOString(), ...extra,
    };
    await fs.writeFile(path.join(f, 'receipt.json'), JSON.stringify(rec));
    return rec;
  };
  const writeAudit = async (id, stage = 'clay') => {
    const rub = stage === 'clay'
      ? {shape: 10, volume: 10, clean: 10}
      : stage === 'coloring'
        ? {palette: 10, placement: 10, clean: 10}
        : {response: 10, relief: 10, clean: 10};
    await fs.writeFile(path.join(dir, `audit-${id}.json`), JSON.stringify({
      id, bestId: id, proofVerified: true, agentScore: 100, rubric: rub, critique: 'ok',
    }));
  };

  // 1) NEW-P1-01: Signed BOM + signed part_design cannot be downgraded by stripping BOM crypto fields!
  const signedBom = await recordArtifact(dir, run, {
    stage: 'bom',
    parts: [
      {id: 'body', name: 'Body'},
      {id: 'wing_l', name: 'Left Wing'},
      {id: 'wing_r', name: 'Right Wing', mirrorOf: 'wing_l'},
    ],
  });
  const signedDesignBody = await recordArtifact(dir, run, {
    stage: 'part_design', partId: 'body', partName: 'Body', images: {design: 'img.png'},
  }, {parent: signedBom.id, baseDir: dir});
  const signedDesignWingL = await recordArtifact(dir, run, {
    stage: 'part_design', partId: 'wing_l', partName: 'Left Wing', images: {design: 'img.png'},
  }, {parent: signedBom.id, baseDir: dir});

  const bodyClay = await writeMesh(randomUUID(), {stage: 'clay', partId: 'body', partName: 'Body', parent: signedDesignBody.id, score: 96});
  const wingLClay = await writeMesh(randomUUID(), {stage: 'clay', partId: 'wing_l', partName: 'Left Wing', parent: signedDesignWingL.id, score: 96});
  await writeAudit(bodyClay.id, 'clay');
  await writeAudit(wingLClay.id, 'clay');

  const forgedWingRExplicit = await writeMesh(randomUUID(), {
    stage: 'clay', partId: 'wing_r', partName: 'Right Wing', parent: signedDesignBody.id, mirroredFrom: bodyClay.id, score: 96,
  });
  const bodyClayFallback = await writeMesh(randomUUID(), {stage: 'clay', partId: 'body', partName: 'Body', score: 96});
  await writeAudit(bodyClayFallback.id, 'clay');
  const forgedWingRFallback = await writeMesh(randomUUID(), {
    stage: 'clay', partId: 'wing_r', partName: 'Right Wing', mirroredFrom: bodyClayFallback.id, score: 96,
  });
  const validWingRFallback = await writeMesh(randomUUID(), {
    stage: 'clay', partId: 'wing_r', partName: 'Right Wing', mirroredFrom: wingLClay.id, score: 96,
  });

  const bomFile = path.join(dir, signedBom.id, 'receipt.json');
  const origSignedBom = await fs.readFile(bomFile, 'utf8');
  const origBomParsed = JSON.parse(origSignedBom);

  // Strip ALL crypto fields from BOM while forging mirrorOf: 'body' with valid schema!
  const {sha256: _a, fingerprint: _b, parentHashes: _c, resources: _d, ...strippedBom} = origBomParsed;
  await fs.writeFile(bomFile, JSON.stringify({
    ...strippedBom,
    parts: [
      {id: 'body', name: 'Body'},
      {id: 'wing_l', name: 'Left Wing'},
      {id: 'wing_r', name: 'Right Wing', mirrorOf: 'body'},
    ],
  }));
  await assert.rejects(checkpoint(dir, signedBom.id));
  await assert.rejects(checkpoint(dir, signedDesignBody.id));
  for (const target of [forgedWingRExplicit, forgedWingRFallback]) {
    const q = await resolveQuality(dir, target, s90);
    assert.equal(q.passed, false);
    assert.equal(q.hardVeto, true);
    assert.ok(await qualityIssue(dir, target, s90));
  }
  // Restore valid signed BOM
  await fs.writeFile(bomFile, origSignedBom);
  assert.equal((await checkpoint(dir, signedBom.id)).id, signedBom.id);
  assert.equal((await checkpoint(dir, signedDesignBody.id)).id, signedDesignBody.id);
  assert.equal((await resolveQuality(dir, forgedWingRExplicit, s90)).passed, false);

  // 1b) Genuinely legacy unsigned project compatibility (zero signed 2D artifacts anywhere in legacyDir)
  const legacyDir = await tempDir(t);
  const legBomId = randomUUID(), legDesignId = randomUUID(), legL = randomUUID(), legR = randomUUID();
  const writeUnsigned = async (id, obj) => {
    await fs.mkdir(path.join(legacyDir, id), {recursive: true});
    const rec = {id, createdBy: run, createdAt: new Date().toISOString(), ...obj};
    await fs.writeFile(path.join(legacyDir, id, 'receipt.json'), JSON.stringify(rec));
    return rec;
  };
  await writeUnsigned(legBomId, {stage: 'bom', parts: [{id: 'wing_l', name: 'L'}, {id: 'wing_r', name: 'R', mirrorOf: 'wing_l'}]});
  await writeUnsigned(legDesignId, {stage: 'part_design', partId: 'wing_l', partName: 'L', parent: legBomId, images: {design: 'ref_design.png'}});
  await writeUnsigned(legL, {stage: 'clay', partId: 'wing_l', partName: 'L', parent: legDesignId, score: 96});
  const legMirror = await writeUnsigned(legR, {stage: 'clay', partId: 'wing_r', partName: 'R', parent: legBomId, mirroredFrom: legL, score: 96});
  assert.equal((await resolveQuality(legacyDir, legMirror, s90)).passed, true);

  // 2) REG-P2-06: Uncommitted temporary UUID build/assemble directory (no receipt.json yet) MUST NOT break createdBy fallback!
  const uncommittedAsmDir = path.join(dir, randomUUID());
  await fs.mkdir(uncommittedAsmDir);
  await fs.writeFile(path.join(uncommittedAsmDir, 'refs.json'), '{}');
  await fs.writeFile(path.join(uncommittedAsmDir, 'projection.json'), '{}');
  const validFallbackQ = await resolveQuality(dir, validWingRFallback, s90);
  assert.equal(validFallbackQ.passed, true);
  assert.equal(validFallbackQ.effectiveScore, 97.2);
  assert.equal(await qualityIssue(dir, validWingRFallback, s90), null);
  // Once a committed corrupt receipt.json exists on disk, createdBy fallback MUST fail closed
  await fs.writeFile(path.join(uncommittedAsmDir, 'receipt.json'), '{corrupt');
  assert.equal((await resolveQuality(dir, validWingRFallback, s90)).passed, false);
  await fs.rm(uncommittedAsmDir, {recursive: true, force: true});

  // 3) REG-P2-07: Second-revision whole_views V2 (BOM -> whole_views V1 -> whole_views V2 -> part_design -> clay -> assembly)
  const wv1 = await recordArtifact(dir, run, {
    stage: 'whole_views', images: {front: 'img.png'},
  }, {parent: signedBom.id, baseDir: dir});
  const wv2 = await recordArtifact(dir, run, {
    stage: 'whole_views', images: {front: 'img.png'},
  }, {parent: wv1.id, baseDir: dir});
  const d2WingL = await recordArtifact(dir, run, {
    stage: 'part_design', partId: 'wing_l', partName: 'Left Wing', images: {design: 'img.png'},
  }, {parent: wv2.id, baseDir: dir});
  const c2WingL = await writeMesh(randomUUID(), {stage: 'clay', partId: 'wing_l', partName: 'Left Wing', parent: d2WingL.id, score: 96});
  const c2WingR = await writeMesh(randomUUID(), {stage: 'clay', partId: 'wing_r', partName: 'Right Wing', parent: wv2.id, mirroredFrom: c2WingL.id, score: 96});
  await writeMesh(randomUUID(), {
    stage: 'assembly', parent: c2WingL.id, parents: [c2WingL.id, c2WingR.id, bodyClay.id],
    components: [
      {id: bodyClay.id, partId: 'body', partName: 'Body', position: [0, 0, 0], rotation: [0, 0, 0], scale: 1},
      {id: c2WingL.id, partId: 'wing_l', partName: 'Left Wing', position: [-1, 0, 0], rotation: [0, 0, 0], scale: 1},
      {id: c2WingR.id, partId: 'wing_r', partName: 'Right Wing', position: [1, 0, 0], rotation: [0, 0, 0], scale: 1},
    ],
    score: 95,
  });
  const specWv2Primary = {checkpointId: wv2.id, partId: 'wing_l', sequence: ['whole_views', 'part_design', 'clay', 'assembly']};
  await resolveRoute(dir, specWv2Primary, wv2);
  assert.equal(specWv2Primary.partId, 'wing_l');
  const specWv2Mirror = {checkpointId: wv2.id, partId: 'wing_r', sequence: ['whole_views', 'clay', 'assembly']};
  await assert.rejects(resolveRoute(dir, specWv2Mirror, wv2), /Mirrored part|镜像分件/);

  // 4) REG-P2-08: final -> assembly verifies every component's full upstream stage chain in Trace, CLI status & qualityIssue
  const fullClay = await writeMesh(randomUUID(), {stage: 'clay', partId: 'body', partName: 'Body', parent: signedDesignBody.id, score: 96});
  const fullColor = await writeMesh(randomUUID(), {stage: 'coloring', partId: 'body', partName: 'Body', parent: fullClay.id, score: 96});
  const fullMat = await writeMesh(randomUUID(), {stage: 'material', partId: 'body', partName: 'Body', parent: fullColor.id, score: 96});
  await writeAudit(fullClay.id, 'clay');
  await writeAudit(fullColor.id, 'coloring');
  await writeAudit(fullMat.id, 'material');

  // Row 1: Valid assembly -> 96 / 96 / passes
  const goodAsm = await writeMesh(randomUUID(), {
    stage: 'assembly', parent: fullMat.id, components: [{id: fullMat.id, partId: 'body', partName: 'Body'}], score: 96,
  });
  const finalGoodAsm = await writeMesh(randomUUID(), {stage: 'final', parent: goodAsm.id, components: goodAsm.components, score: 96});

  // Row 2: material missing required coloring prerequisite -> null / null / rejects
  const orphanMat = await writeMesh(randomUUID(), {stage: 'material', partId: 'body', partName: 'Body', parent: null, score: 96});
  await writeAudit(orphanMat.id, 'material');
  const asmMissingPrereq = await writeMesh(randomUUID(), {
    stage: 'assembly', parent: orphanMat.id, components: [{id: orphanMat.id, partId: 'body', partName: 'Body'}], score: 96,
  });
  const finalMissingPrereq = await writeMesh(randomUUID(), {stage: 'final', parent: asmMissingPrereq.id, score: 96});

  // Row 3: material & coloring pass, upstream clay hard-vetoed -> null / null / rejects
  const vetoedClay = await writeMesh(randomUUID(), {stage: 'clay', partId: 'body', partName: 'Body', flatExtrusionVeto: true, score: 96});
  const colorOnVetoClay = await writeMesh(randomUUID(), {stage: 'coloring', partId: 'body', partName: 'Body', parent: vetoedClay.id, score: 96});
  const matOnVetoClay = await writeMesh(randomUUID(), {stage: 'material', partId: 'body', partName: 'Body', parent: colorOnVetoClay.id, score: 96});
  await writeAudit(vetoedClay.id, 'clay');
  await writeAudit(colorOnVetoClay.id, 'coloring');
  await writeAudit(matOnVetoClay.id, 'material');
  const asmVetoUpstream = await writeMesh(randomUUID(), {
    stage: 'assembly', parent: matOnVetoClay.id, components: [{id: matOnVetoClay.id, partId: 'body', partName: 'Body'}], score: 96,
  });
  const finalVetoUpstream = await writeMesh(randomUUID(), {stage: 'final', parent: asmVetoUpstream.id, score: 96});

  // Row 4: component has no valid score (score: null) -> null / null / rejects
  const unscoredClay = await writeMesh(randomUUID(), {stage: 'clay', partId: 'body', partName: 'Body', score: null});
  const asmUnscored = await writeMesh(randomUUID(), {
    stage: 'assembly', parent: unscoredClay.id, components: [{id: unscoredClay.id, partId: 'body', partName: 'Body'}], score: 96,
  });
  const finalUnscored = await writeMesh(randomUUID(), {stage: 'final', parent: asmUnscored.id, score: 96});

  const tr9 = await readAgentTrace(dir, s90);
  const st9 = await agentCommand(dir, randomUUID(), 'status');
  assert.equal(tr9.steps.find(s => s.id === finalGoodAsm.id)?.score, 96);
  assert.equal(st9.versions.find(v => v.id === finalGoodAsm.id)?.score, 96);
  assert.equal(await qualityIssue(dir, finalGoodAsm, s90), null);

  for (const badFinal of [finalMissingPrereq, finalVetoUpstream, finalUnscored]) {
    assert.equal(tr9.steps.find(s => s.id === badFinal.id)?.score, null, `Trace must clear score for ${badFinal.id}`);
    assert.equal(st9.versions.find(v => v.id === badFinal.id)?.score, null, `CLI status must clear score for ${badFinal.id}`);
    let rejected = false;
    try { rejected = Boolean(await qualityIssue(dir, badFinal, s90)); } catch { rejected = true; }
    assert.equal(rejected, true, `qualityIssue must reject ${badFinal.id}`);
  }

  // 5) REG-P1-01: Real createBlenderRun().finishTurn() blocks publishing corrupt final / duplicate-component assembly into .mgem!
  const projDir = await tempDir(t);
  const projectPath = path.join(projDir, 'publish-gate.mgem');
  const project = createNewProject({preset: 'blender_mcp_auto_pipeline'});
  const files = new Map();
  const srcNode = project.nodeGraph.nodes.find(n => n.type === 'source_image');
  srcNode.data.image = await registerGraphDocument(project, files, 'source.png', img, srcNode.id);
  await fs.writeFile(projectPath, (await packProject(project, files)).bytes);
  const blRun = await createBlenderRun({
    projectPath, projectDir: projDir, appRoot: process.cwd(), userMessage: 'build', locale: 'en', assertCurrent() {},
  });
  const wsDir = blRun.env.MORPHOGEM_AGENT_DIR;
  const rId = blRun.run;

  const writeWsMesh = async (id, extra) => {
    const f = path.join(wsDir, id);
    await fs.mkdir(f, {recursive: true});
    await fs.writeFile(path.join(f, 'model.fbx'), mesh);
    await fs.writeFile(path.join(f, 'build.py'), script);
    const rec = {
      id, faces: 6, sha256: hash(mesh), fingerprint: hash(id), resources: {'build.py': hash(script)},
      createdBy: rId, createdAt: new Date().toISOString(), ...extra,
    };
    await fs.writeFile(path.join(f, 'receipt.json'), JSON.stringify(rec));
    return rec;
  };
  const readCandidates = async () => {
    const {project: p} = await unpackProject(await fs.readFile(projectPath));
    return p.nodeGraph.nodes.find(n => n.data?.agentAsset)?.data.candidates || [];
  };

  const wsClayA = await writeWsMesh(randomUUID(), {stage: 'clay', partId: 'wing_l', partName: 'Left Wing', score: 95});
  const wsClayA2 = await writeWsMesh(randomUUID(), {stage: 'clay', partId: 'wing_l', partName: 'Left Wing', score: 95});
  // Case A: final with illegal parents: [123] -> finishTurn MUST NOT publish!
  const badWsFinalParents = await writeWsMesh(randomUUID(), {
    stage: 'final', parent: wsClayA.id, parents: [123], score: 95,
  });
  await fs.writeFile(path.join(wsDir, 'selected.json'), JSON.stringify({id: badWsFinalParents.id, run: rId, stage: 'final', fingerprint: badWsFinalParents.fingerprint}));
  const resBadParents = await blRun.finishTurn();
  assert.equal(resBadParents.deliverable, false);
  assert.equal((await readCandidates()).length, 0);

  // Case B: final -> assembly with duplicate partId components -> finishTurn MUST NOT publish!
  const dupCompAsm = await writeWsMesh(randomUUID(), {
    stage: 'assembly', parent: wsClayA.id,
    components: [
      {id: wsClayA.id, partId: 'wing_l', partName: 'Left Wing'},
      {id: wsClayA2.id, partId: 'wing_l', partName: 'Left Wing'},
    ],
    score: 95,
  });
  const badWsFinalDup = await writeWsMesh(randomUUID(), {
    stage: 'final', parent: dupCompAsm.id, components: dupCompAsm.components, score: 95,
  });
  await fs.writeFile(path.join(wsDir, 'selected.json'), JSON.stringify({id: badWsFinalDup.id, run: rId, stage: 'final', fingerprint: badWsFinalDup.fingerprint}));
  const resDupAsm = await blRun.finishTurn();
  assert.equal(resDupAsm.deliverable, false);
  assert.equal((await readCandidates()).length, 0);

  // Case C: only a verified delivery publishes the observed whole-model final.
  const wsWholeClay = await writeWsMesh(randomUUID(), {stage: 'clay', partId: '', score: 95});
  const goodWsFinal = await writeWsMesh(randomUUID(), {stage: 'final', parent: wsWholeClay.id, parents: [wsWholeClay.id], score: 95});
  await fs.writeFile(path.join(wsDir, 'selected.json'), JSON.stringify({id: goodWsFinal.id, run: rId, stage: 'final', fingerprint: goodWsFinal.fingerprint}));
  const {result: resGood, publish} = await observeDelivery(blRun, projectPath);
  assert.equal(resGood.deliverable, true);
  assert.equal((await readCandidates()).length, 0);
  await publish();
  assert.equal((await readCandidates()).length, 1);
});

test('review #10 regressions: sole signed BOM anti-downgrade (NEW-P1-01), final source binding (REG-P1-01), direct final upstream chain (REG-P2-09), finishTurn no-throw on missing prereq (REG-P2-10), and CLI status fault isolation (REG-P2-11)', async t => {
  const {recordArtifact} = await import('../scripts/agent-artifacts.mjs');
  const {checkpoint, agentCommand} = await import('../scripts/blender-agent.mjs');
  const {readAgentTrace} = await import('../server/server-agent-trace.mjs');
  const {createBlenderRun} = await import('../server/server-blender-agent.mjs');
  const {createNewProject, packProject, unpackProject} = await import('../public/mgem-project.mjs');
  const {createNode, registerGraphDocument} = await import('../public/node-graph.mjs');
  const {encodeRgbaPng} = await import('../scripts/mask-and-ratio-guides.mjs');
  const {createHash} = await import('node:crypto');
  const hash = b => createHash('sha256').update(b).digest('hex');

  const img = encodeRgbaPng(16, 16, new Uint8Array(16 * 16 * 4).fill(220));
  const s90 = modelSettings({clayThreshold: 90, coloringThreshold: 90, materialThreshold: 90});
  const meshA = Buffer.alloc(80);
  meshA.write('Kaydara FBX Binary  \0');
  meshA.writeUInt32LE(7400, 23);
  meshA.write('MESH_A', 32);
  const meshB = Buffer.alloc(80);
  meshB.write('Kaydara FBX Binary  \0');
  meshB.writeUInt32LE(7400, 23);
  meshB.write('MESH_B_DIFFERENT', 32);
  const script = '# r10';

  // 1) NEW-P1-01: Sole signed BOM in workspace (NO part_design/part_views/whole_views!) connected directly to qualityProtocol=2 models
  const soleDir = await tempDir(t);
  const soleRun = randomUUID();
  const soleBom = await recordArtifact(soleDir, soleRun, {
    stage: 'bom',
    parts: [
      {id: 'body', name: 'Body'},
      {id: 'wing_l', name: 'Left Wing'},
      {id: 'wing_r', name: 'Right Wing', mirrorOf: 'wing_l'},
    ],
  });
  const writeSoleMesh = async (id, extra, fbxBuf = meshA) => {
    const f = path.join(soleDir, id);
    await fs.mkdir(f, {recursive: true});
    await fs.writeFile(path.join(f, 'model.fbx'), fbxBuf);
    await fs.writeFile(path.join(f, 'build.py'), script);
    const rec = {
      id, faces: 6, sha256: hash(fbxBuf), fingerprint: hash(id), resources: {'build.py': hash(script)},
      qualityProtocol: 2, createdBy: soleRun, createdAt: new Date().toISOString(), ...extra,
    };
    await fs.writeFile(path.join(f, 'receipt.json'), JSON.stringify(rec));
    return rec;
  };
  const soleBody = await writeSoleMesh(randomUUID(), {stage: 'clay', partId: 'body', partName: 'Body', parent: soleBom.id, auditRequired: true, score: 96});
  const soleWingL = await writeSoleMesh(randomUUID(), {stage: 'clay', partId: 'wing_l', partName: 'Left Wing', parent: soleBom.id, auditRequired: true, score: 96});
  for (const id of [soleBody.id, soleWingL.id]) {
    await fs.writeFile(path.join(soleDir, `audit-${id}.json`), JSON.stringify({
      id, bestId: id, proofVerified: true, agentScore: 100, rubric: {shape: 10, volume: 10, clean: 10}, critique: 'ok',
    }));
  }
  const forgedSoleWingR = await writeSoleMesh(randomUUID(), {
    stage: 'clay', partId: 'wing_r', partName: 'Right Wing', parent: soleBom.id, mirroredFrom: soleBody.id, score: 96,
  });
  const forgedSoleAsm = await writeSoleMesh(randomUUID(), {
    stage: 'assembly', parent: soleBody.id,
    components: [
      {id: soleBody.id, partId: 'body', partName: 'Body'},
      {id: soleWingL.id, partId: 'wing_l', partName: 'Left Wing'},
      {id: forgedSoleWingR.id, partId: 'wing_r', partName: 'Right Wing'},
    ],
    score: 96,
  });
  const soleBomPath = path.join(soleDir, soleBom.id, 'receipt.json');
  const origSoleBom = await fs.readFile(soleBomPath, 'utf8');
  const {sha256: _s, fingerprint: _f, parentHashes: _p, resources: _r, ...strippedSoleBom} = JSON.parse(origSoleBom);

  // Strip crypto fields on the SOLE 2D BOM and forge mirrorOf='body'
  await fs.writeFile(soleBomPath, JSON.stringify({
    ...strippedSoleBom,
    parts: [
      {id: 'body', name: 'Body'},
      {id: 'wing_l', name: 'Left Wing'},
      {id: 'wing_r', name: 'Right Wing', mirrorOf: 'body'},
    ],
  }));
  await assert.rejects(checkpoint(soleDir, soleBom.id));
  assert.equal((await resolveQuality(soleDir, forgedSoleWingR, s90)).passed, false);
  assert.ok(await qualityIssue(soleDir, forgedSoleAsm, s90));
  // Restore valid signed BOM
  await fs.writeFile(soleBomPath, origSoleBom);
  assert.equal((await checkpoint(soleDir, soleBom.id)).id, soleBom.id);
  assert.equal((await resolveQuality(soleDir, forgedSoleWingR, s90)).passed, false);
  assert.ok(await qualityIssue(soleDir, forgedSoleAsm, s90));

  // 2) REG-P1-01 & REG-P2-10: Real finishTurn() blocks final component spoofing, final FBX substitution, and missing prereq without throwing!
  const projDir = await tempDir(t);
  const projectPath = path.join(projDir, 'r10-gate.mgem');
  const project = createNewProject({preset: 'standard_split'});
  project.nodeGraph.nodes.push(createNode('agent_settings', 0, 0, {parts: 2}));
  const files = new Map();
  const srcNode = project.nodeGraph.nodes.find(n => n.type === 'source_image');
  srcNode.data.image = await registerGraphDocument(project, files, 'source.png', img, srcNode.id);
  await fs.writeFile(projectPath, (await packProject(project, files)).bytes);
  const blRun = await createBlenderRun({
    projectPath, projectDir: projDir, appRoot: process.cwd(), userMessage: 'build', locale: 'en', assertCurrent() {},
  });
  const wsDir = blRun.env.MORPHOGEM_AGENT_DIR;
  const rId = blRun.run;

  const writeWsMesh = async (id, extra, fbxBuf = meshA) => {
    const f = path.join(wsDir, id);
    await fs.mkdir(f, {recursive: true});
    await fs.writeFile(path.join(f, 'model.fbx'), fbxBuf);
    await fs.writeFile(path.join(f, 'build.py'), script);
    const rec = {
      id, faces: 6, sha256: hash(fbxBuf), fingerprint: hash(id), resources: {'build.py': hash(script)},
      createdBy: rId, createdAt: new Date().toISOString(), ...extra,
    };
    await fs.writeFile(path.join(f, 'receipt.json'), JSON.stringify(rec));
    return rec;
  };
  const readCandidates = async () => {
    const {project: p} = await unpackProject(await fs.readFile(projectPath));
    return p.nodeGraph.nodes.find(n => n.data?.agentAsset)?.data.candidates || [];
  };

  const partA = await writeWsMesh(randomUUID(), {stage: 'clay', partId: 'part_a', partName: 'Part A', score: 95});
  const partB = await writeWsMesh(randomUUID(), {stage: 'clay', partId: 'part_b', partName: 'Part B', score: 95});
  const oneCompAsm = await writeWsMesh(randomUUID(), {
    stage: 'assembly', parent: partA.id,
    components: [{id: partA.id, partId: 'part_a', partName: 'Part A'}],
    score: 95,
  });

  // 2a) Parent assembly has 1 component, final spoofs 2 components to satisfy parts=2 -> MUST BLOCK!
  const spoofedCompFinal = await writeWsMesh(randomUUID(), {
    stage: 'final', parent: oneCompAsm.id, parents: [oneCompAsm.id],
    components: [
      {id: partA.id, partId: 'part_a', partName: 'Part A'},
      {id: partA.id, partId: 'part_a', partName: 'Part A'},
    ],
    score: 95,
  });
  await fs.writeFile(path.join(wsDir, 'selected.json'), JSON.stringify({id: spoofedCompFinal.id, run: rId, stage: 'final', fingerprint: spoofedCompFinal.fingerprint}));
  const resSpoofComp = await blRun.finishTurn();
  assert.equal(resSpoofComp.deliverable, false);
  assert.equal((await readCandidates()).length, 0);

  // 2b) Valid 2-component assembly, but final substitutes different FBX bytes (meshB != meshA) -> MUST BLOCK!
  const twoCompAsm = await writeWsMesh(randomUUID(), {
    stage: 'assembly', parent: partA.id,
    components: [
      {id: partA.id, partId: 'part_a', partName: 'Part A'},
      {id: partB.id, partId: 'part_b', partName: 'Part B'},
    ],
    score: 95,
  }, meshA);
  const swappedFbxFinal = await writeWsMesh(randomUUID(), {
    stage: 'final', parent: twoCompAsm.id, parents: [twoCompAsm.id],
    components: twoCompAsm.components,
    score: 95,
  }, meshB);
  assert.equal((await checkpoint(wsDir, swappedFbxFinal.id)).id, swappedFbxFinal.id); // passes checkpoint() on its own
  await fs.writeFile(path.join(wsDir, 'selected.json'), JSON.stringify({id: swappedFbxFinal.id, run: rId, stage: 'final', fingerprint: swappedFbxFinal.fingerprint}));
  const resSwappedFbx = await blRun.finishTurn();
  assert.equal(resSwappedFbx.deliverable, false);
  assert.equal((await readCandidates()).length, 0);

  // 2c) REG-P2-10: Assembly component missing coloring prerequisite -> finishTurn MUST NOT throw; returns deliverable:false!
  const orphanMatPart = await writeWsMesh(randomUUID(), {stage: 'material', partId: 'part_a', partName: 'Part A', parent: null, score: 95});
  const orphanAsm = await writeWsMesh(randomUUID(), {
    stage: 'assembly', parent: orphanMatPart.id,
    components: [
      {id: orphanMatPart.id, partId: 'part_a', partName: 'Part A'},
      {id: partB.id, partId: 'part_b', partName: 'Part B'},
    ],
    score: 95,
  });
  const orphanFinal = await writeWsMesh(randomUUID(), {
    stage: 'final', parent: orphanAsm.id, parents: [orphanAsm.id], components: orphanAsm.components, score: 95,
  });
  for (const sel of [orphanAsm, orphanFinal]) {
    await fs.writeFile(path.join(wsDir, 'selected.json'), JSON.stringify({id: sel.id, run: rId, stage: sel.stage, fingerprint: sel.fingerprint}));
    const resMissingPrereq = await blRun.finishTurn();
    assert.equal(resMissingPrereq.deliverable, false);
    assert.equal(resMissingPrereq.action, 'pause');
    assert.equal((await readCandidates()).length, 0);
  }

  // 3) REG-P2-09: Direct final -> material missing coloring, and final -> material -> coloring -> hard-vetoed clay clear score in Trace & CLI status!
  const orphanWholeMat = await writeWsMesh(randomUUID(), {stage: 'material', partId: '', parent: null, score: 95});
  const finalOrphanWholeMat = await writeWsMesh(randomUUID(), {
    stage: 'final', parent: orphanWholeMat.id, parents: [orphanWholeMat.id], score: 95,
  });
  const vetoWholeClay = await writeWsMesh(randomUUID(), {stage: 'clay', partId: '', flatExtrusionVeto: true, score: 95});
  const colorOnVetoWhole = await writeWsMesh(randomUUID(), {stage: 'coloring', partId: '', parent: vetoWholeClay.id, score: 95});
  const matOnVetoWhole = await writeWsMesh(randomUUID(), {stage: 'material', partId: '', parent: colorOnVetoWhole.id, score: 95});
  const finalOnVetoWhole = await writeWsMesh(randomUUID(), {
    stage: 'final', parent: matOnVetoWhole.id, parents: [matOnVetoWhole.id], score: 95,
  });

  // 4) REG-P2-11: Malformed createdBy: {} on one receipt does NOT crash CLI status or readAgentTrace!
  const badCreatorId = randomUUID();
  await fs.mkdir(path.join(wsDir, badCreatorId), {recursive: true});
  await fs.writeFile(path.join(wsDir, badCreatorId, 'receipt.json'), JSON.stringify({
    id: badCreatorId, stage: 'clay', partId: 'x', createdBy: {bad: 1}, score: 95,
  }));

  const tr10 = await readAgentTrace(wsDir, s90);
  const st10 = await agentCommand(wsDir, randomUUID(), 'status');
  for (const clearedId of [spoofedCompFinal.id, swappedFbxFinal.id, finalOrphanWholeMat.id, finalOnVetoWhole.id]) {
    assert.equal(tr10.steps.find(s => s.id === clearedId)?.score, null, `Trace must clear ${clearedId}`);
    assert.equal(st10.versions.find(v => v.id === clearedId)?.score, null, `CLI status must clear ${clearedId}`);
  }
  assert.ok(st10.versions.some(v => v.id === badCreatorId));

  // Valid 2-component final matching twoCompAsm publishes cleanly!
  const validTwoFinal = await writeWsMesh(randomUUID(), {
    stage: 'final', parent: twoCompAsm.id, parents: [twoCompAsm.id], components: twoCompAsm.components, score: 95,
  }, meshA);
  await fs.writeFile(path.join(wsDir, 'selected.json'), JSON.stringify({id: validTwoFinal.id, run: rId, stage: 'final', fingerprint: validTwoFinal.fingerprint}));
  const {result: resValidTwo, publish} = await observeDelivery(blRun, projectPath);
  assert.equal(resValidTwo.deliverable, true);
  assert.equal((await readCandidates()).length, 0);
  await publish();
  assert.equal((await readCandidates()).length, 1);
});

test('review #11 regressions: forged model components (REG-P1-01-A), missing parent resources (REG-P1-01-B), sub-threshold final upstream corruption (REG-P2-09), non-primitive qualityProtocol (REG-P2-10), and non-primitive createdAt sorting (REG-P2-11)', async t => {
  const {checkpoint, agentCommand} = await import('../scripts/blender-agent.mjs');
  const {readAgentTrace} = await import('../server/server-agent-trace.mjs');
  const {createBlenderRun} = await import('../server/server-blender-agent.mjs');
  const {createNewProject, packProject, unpackProject} = await import('../public/mgem-project.mjs');
  const {createNode, registerGraphDocument} = await import('../public/node-graph.mjs');
  const {encodeRgbaPng} = await import('../scripts/mask-and-ratio-guides.mjs');
  const {createHash} = await import('node:crypto');
  const hash = b => createHash('sha256').update(b).digest('hex');

  const img = encodeRgbaPng(16, 16, new Uint8Array(16 * 16 * 4).fill(220));
  const s90 = modelSettings({clayThreshold: 90, coloringThreshold: 90, materialThreshold: 90});
  const mesh = Buffer.alloc(80);
  mesh.write('Kaydara FBX Binary  \0');
  mesh.writeUInt32LE(7400, 23);
  const script = '# r11';
  const alteredScript = '# r11-tampered-script';

  const projDir = await tempDir(t);
  const projectPath = path.join(projDir, 'r11-gate.mgem');
  const project = createNewProject({preset: 'standard_split'});
  project.nodeGraph.nodes.push(createNode('agent_settings', 0, 0, {parts: 2}));
  const files = new Map();
  const srcNode = project.nodeGraph.nodes.find(n => n.type === 'source_image');
  srcNode.data.image = await registerGraphDocument(project, files, 'source.png', img, srcNode.id);
  await fs.writeFile(projectPath, (await packProject(project, files)).bytes);
  const blRun = await createBlenderRun({
    projectPath, projectDir: projDir, appRoot: process.cwd(), userMessage: 'build', locale: 'en', assertCurrent() {},
  });
  const wsDir = blRun.env.MORPHOGEM_AGENT_DIR;
  const rId = blRun.run;

  const writeWsMesh = async (id, extra, pyText = script) => {
    const f = path.join(wsDir, id);
    await fs.mkdir(f, {recursive: true});
    await fs.writeFile(path.join(f, 'model.fbx'), mesh);
    await fs.writeFile(path.join(f, 'build.py'), pyText);
    const rec = {
      id, faces: 6, sha256: hash(mesh), fingerprint: hash(id), resources: {'build.py': hash(pyText)},
      createdBy: rId, createdAt: new Date().toISOString(), ...extra,
    };
    await fs.writeFile(path.join(f, 'receipt.json'), JSON.stringify(rec));
    return rec;
  };
  const readCandidates = async () => {
    const {project: p} = await unpackProject(await fs.readFile(projectPath));
    return p.nodeGraph.nodes.find(n => n.data?.agentAsset)?.data.candidates || [];
  };

  const partA = await writeWsMesh(randomUUID(), {stage: 'clay', partId: 'part_a', partName: 'Part A', score: 95});
  const partB = await writeWsMesh(randomUUID(), {stage: 'clay', partId: 'part_b', partName: 'Part B', score: 95});

  // 1) REG-P1-01-A: Single-part clay carrying forged duplicate or 2-distinct components + inherited final MUST NOT publish!
  const clayWithDupComps = await writeWsMesh(randomUUID(), {
    stage: 'clay', partId: '',
    components: [
      {id: partA.id, partId: 'part_a', partName: 'Part A'},
      {id: partA.id, partId: 'part_a', partName: 'Part A'},
    ],
    score: 95,
  });
  const finalFromClayDup = await writeWsMesh(randomUUID(), {
    stage: 'final', parent: clayWithDupComps.id, parents: [clayWithDupComps.id],
    components: clayWithDupComps.components, score: 95,
  });
  const clayWithTwoComps = await writeWsMesh(randomUUID(), {
    stage: 'clay', partId: '',
    components: [
      {id: partA.id, partId: 'part_a', partName: 'Part A'},
      {id: partB.id, partId: 'part_b', partName: 'Part B'},
    ],
    score: 95,
  });
  const finalFromClayTwo = await writeWsMesh(randomUUID(), {
    stage: 'final', parent: clayWithTwoComps.id, parents: [clayWithTwoComps.id],
    components: clayWithTwoComps.components, score: 95,
  });
  for (const forgedFinal of [finalFromClayDup, finalFromClayTwo]) {
    await fs.writeFile(path.join(wsDir, 'selected.json'), JSON.stringify({id: forgedFinal.id, run: rId, stage: 'final', fingerprint: forgedFinal.fingerprint}));
    const res = await blRun.finishTurn();
    assert.equal(res.deliverable, false);
    assert.equal((await readCandidates()).length, 0);
  }

  // 2) REG-P1-01-B: Parent missing `resources` field while final changes build.py MUST NOT publish!
  const parentNoRes = await writeWsMesh(randomUUID(), {
    stage: 'assembly', parent: partA.id,
    components: [
      {id: partA.id, partId: 'part_a', partName: 'Part A'},
      {id: partB.id, partId: 'part_b', partName: 'Part B'},
    ],
    score: 95,
  });
  const parentNoResFile = path.join(wsDir, parentNoRes.id, 'receipt.json');
  const parsedNoRes = JSON.parse(await fs.readFile(parentNoResFile, 'utf8'));
  delete parsedNoRes.resources;
  await fs.writeFile(parentNoResFile, JSON.stringify(parsedNoRes));
  await assert.rejects(checkpoint(wsDir, parentNoRes.id));

  const finalChangedScriptOnNoRes = await writeWsMesh(randomUUID(), {
    stage: 'final', parent: parentNoRes.id, parents: [parentNoRes.id],
    components: parentNoRes.components, score: 95,
  }, alteredScript);
  await fs.writeFile(path.join(wsDir, 'selected.json'), JSON.stringify({
    id: finalChangedScriptOnNoRes.id, run: rId, stage: 'final', fingerprint: finalChangedScriptOnNoRes.fingerprint,
  }));
  const resNoRes = await blRun.finishTurn();
  assert.equal(resNoRes.deliverable, false);
  assert.equal((await readCandidates()).length, 0);

  // 3) REG-P2-09: Sub-threshold material (89 < 90) with missing coloring OR hard-vetoed clay clears final score to null in Trace & CLI status!
  const mat89MissingColor = await writeWsMesh(randomUUID(), {stage: 'material', partId: '', parent: null, score: 89});
  const finalMat89Missing = await writeWsMesh(randomUUID(), {
    stage: 'final', parent: mat89MissingColor.id, parents: [mat89MissingColor.id], score: 89,
  });
  const vetoClay = await writeWsMesh(randomUUID(), {stage: 'clay', partId: '', flatExtrusionVeto: true, score: 95});
  const color95OnVeto = await writeWsMesh(randomUUID(), {stage: 'coloring', partId: '', parent: vetoClay.id, score: 95});
  const mat89OnVeto = await writeWsMesh(randomUUID(), {stage: 'material', partId: '', parent: color95OnVeto.id, score: 89});
  const finalMat89OnVeto = await writeWsMesh(randomUUID(), {
    stage: 'final', parent: mat89OnVeto.id, parents: [mat89OnVeto.id], score: 89,
  });

  // 4) REG-P2-10: Unconvertible/object qualityProtocol on mirrored assembly component never throws TypeError in qualityIssue or finishTurn!
  const nullProtoObj = Object.create(null);
  const directNullProtoIssue = await qualityIssue(wsDir, {stage: 'clay', partId: 'part_b', mirroredFrom: partA.id, qualityProtocol: nullProtoObj, score: 95}, s90);
  assert.ok(directNullProtoIssue);
  assert.equal(directNullProtoIssue.corruptAudit, true);

  const badProtoMirror = await writeWsMesh(randomUUID(), {
    stage: 'clay', partId: 'part_b', partName: 'Part B', mirroredFrom: partA.id, qualityProtocol: {bad: 1}, score: 95,
  });
  const asmBadProto = await writeWsMesh(randomUUID(), {
    stage: 'assembly', parent: partA.id,
    components: [
      {id: partA.id, partId: 'part_a', partName: 'Part A'},
      {id: badProtoMirror.id, partId: 'part_b', partName: 'Part B'},
    ],
    score: 95,
  });
  const finalBadProto = await writeWsMesh(randomUUID(), {
    stage: 'final', parent: asmBadProto.id, parents: [asmBadProto.id], components: asmBadProto.components, score: 95,
  });
  // Patch badProtoMirror receipt AFTER checkpointable asm/final creation to inject non-number qualityProtocol,
  // then test qualityIssue + finishTurn on both assembly and final!
  for (const sel of [asmBadProto, finalBadProto]) {
    await fs.writeFile(path.join(wsDir, 'selected.json'), JSON.stringify({id: sel.id, run: rId, stage: sel.stage, fingerprint: sel.fingerprint}));
    const rProto = await blRun.finishTurn();
    assert.equal(rProto.deliverable, false);
    assert.equal(rProto.action, 'pause');
    assert.equal((await readCandidates()).length, 0);
  }

  // 5) REG-P2-11: Non-string / object `createdAt` on disk never crashes listReceipts or CLI status!
  const badCreatedAtId = randomUUID();
  await fs.mkdir(path.join(wsDir, badCreatedAtId), {recursive: true});
  await fs.writeFile(path.join(wsDir, badCreatedAtId, 'receipt.json'), JSON.stringify({
    id: badCreatedAtId, stage: 'clay', partId: 'x', createdAt: {badTime: 1}, score: 95,
  }));

  const tr11 = await readAgentTrace(wsDir, s90);
  const st11 = await agentCommand(wsDir, randomUUID(), 'status');
  for (const clearedId of [
    clayWithDupComps.id, finalFromClayDup.id, clayWithTwoComps.id, finalFromClayTwo.id,
    finalChangedScriptOnNoRes.id, finalMat89Missing.id, finalMat89OnVeto.id,
  ]) {
    assert.equal(tr11.steps.find(s => s.id === clearedId)?.score, null, `Trace must clear ${clearedId}`);
    assert.equal(st11.versions.find(v => v.id === clearedId)?.score, null, `CLI status must clear ${clearedId}`);
  }
  assert.ok(st11.versions.some(v => v.id === badCreatedAtId));

  // Legitimate post-assembly whole-model coloring -> material -> final publishes cleanly!
  const realTwoAsm = await writeWsMesh(randomUUID(), {
    stage: 'assembly', parent: partA.id,
    components: [
      {id: partA.id, partId: 'part_a', partName: 'Part A'},
      {id: partB.id, partId: 'part_b', partName: 'Part B'},
    ],
    score: 95,
  });
  const postAsmColor = await writeWsMesh(randomUUID(), {
    stage: 'coloring', partId: '', parent: realTwoAsm.id, components: realTwoAsm.components, score: 95,
  });
  const postAsmMat = await writeWsMesh(randomUUID(), {
    stage: 'material', partId: '', parent: postAsmColor.id, components: realTwoAsm.components, score: 95,
  });
  const postAsmFinal = await writeWsMesh(randomUUID(), {
    stage: 'final', parent: postAsmMat.id, parents: [postAsmMat.id], components: realTwoAsm.components, score: 95,
  });
  await fs.writeFile(path.join(wsDir, 'selected.json'), JSON.stringify({id: postAsmFinal.id, run: rId, stage: 'final', fingerprint: postAsmFinal.fingerprint}));
  const {result: resPostAsm, publish} = await observeDelivery(blRun, projectPath);
  assert.equal(resPostAsm.deliverable, true);
  assert.equal((await readCandidates()).length, 0);
  await publish();
  assert.equal((await readCandidates()).length, 1);
});

test('review #12 regressions: indirect assembly disk integrity (P1-01), post-assembly coloring prerequisite (P1-02), beforeBuild post-assembly coloring (P2-01), post-assembly coloring quality sync (P2-02), >4-hop post-assembly chain (P2-03), and direct bad qualityProtocol finishTurn pause (P2-04)', async t => {
  const {beforeBuild} = await import('../scripts/agent-quality.mjs');
  const {checkpoint, agentCommand} = await import('../scripts/blender-agent.mjs');
  const {readAgentTrace} = await import('../server/server-agent-trace.mjs');
  const {createBlenderRun} = await import('../server/server-blender-agent.mjs');
  const {createNewProject, packProject, unpackProject} = await import('../public/mgem-project.mjs');
  const {createNode, registerGraphDocument} = await import('../public/node-graph.mjs');
  const {encodeRgbaPng} = await import('../scripts/mask-and-ratio-guides.mjs');
  const {createHash} = await import('node:crypto');
  const hash = b => createHash('sha256').update(b).digest('hex');

  const img = encodeRgbaPng(16, 16, new Uint8Array(16 * 16 * 4).fill(220));
  const s90 = modelSettings({clayThreshold: 90, coloringThreshold: 90, materialThreshold: 90});
  const mesh = Buffer.alloc(80);
  mesh.write('Kaydara FBX Binary  \0');
  mesh.writeUInt32LE(7400, 23);
  const script = '# r12';

  const projDir = await tempDir(t);
  const projectPath = path.join(projDir, 'r12-gate.mgem');
  const project = createNewProject({preset: 'standard_split'});
  project.nodeGraph.nodes.push(createNode('agent_settings', 0, 0, {parts: 2}));
  const files = new Map();
  const srcNode = project.nodeGraph.nodes.find(n => n.type === 'source_image');
  srcNode.data.image = await registerGraphDocument(project, files, 'source.png', img, srcNode.id);
  await fs.writeFile(projectPath, (await packProject(project, files)).bytes);
  const blRun = await createBlenderRun({
    projectPath, projectDir: projDir, appRoot: process.cwd(), userMessage: 'build', locale: 'en', assertCurrent() {},
  });
  const wsDir = blRun.env.MORPHOGEM_AGENT_DIR;
  const rId = blRun.run;

  const writeWsMesh = async (id, extra, {omitFbx = false} = {}) => {
    const f = path.join(wsDir, id);
    await fs.mkdir(f, {recursive: true});
    if (!omitFbx) await fs.writeFile(path.join(f, 'model.fbx'), mesh);
    await fs.writeFile(path.join(f, 'build.py'), script);
    const rec = {
      id, faces: 6, sha256: hash(mesh), fingerprint: hash(id), resources: {'build.py': hash(script)},
      createdBy: rId, createdAt: new Date().toISOString(), ...extra,
    };
    await fs.writeFile(path.join(f, 'receipt.json'), JSON.stringify(rec));
    return rec;
  };
  const readCandidates = async () => {
    const {project: p} = await unpackProject(await fs.readFile(projectPath));
    return p.nodeGraph.nodes.find(n => n.data?.agentAsset)?.data.candidates || [];
  };

  const partA = await writeWsMesh(randomUUID(), {stage: 'clay', partId: 'part_a', partName: 'Part A', score: 95});
  const partB = await writeWsMesh(randomUUID(), {stage: 'clay', partId: 'part_b', partName: 'Part B', score: 95});
  const comps = [
    {id: partA.id, partId: 'part_a', partName: 'Part A'},
    {id: partB.id, partId: 'part_b', partName: 'Part B'},
  ];

  // 1) P1-01: Indirect assembly missing FBX (or tampered FBX) under assembly -> coloring -> material -> final MUST BLOCK!
  const noFbxAsm = await writeWsMesh(randomUUID(), {
    stage: 'assembly', parent: partA.id, components: comps, score: 95,
  }, {omitFbx: true});
  await assert.rejects(checkpoint(wsDir, noFbxAsm.id));
  const cOnNoFbxAsm = await writeWsMesh(randomUUID(), {stage: 'coloring', partId: '', parent: noFbxAsm.id, components: comps, score: 95});
  const mOnNoFbxAsm = await writeWsMesh(randomUUID(), {stage: 'material', partId: '', parent: cOnNoFbxAsm.id, components: comps, score: 95});
  const fOnNoFbxAsm = await writeWsMesh(randomUUID(), {stage: 'final', parent: mOnNoFbxAsm.id, parents: [mOnNoFbxAsm.id], components: comps, score: 95});
  await fs.writeFile(path.join(wsDir, 'selected.json'), JSON.stringify({id: fOnNoFbxAsm.id, run: rId, stage: 'final', fingerprint: fOnNoFbxAsm.fingerprint}));
  const resNoFbxAsm = await blRun.finishTurn();
  assert.equal(resNoFbxAsm.deliverable, false);
  assert.equal((await readCandidates()).length, 0);

  // 2) P1-02: Post-assembly material skipping coloring (assembly -> material -> final) MUST BLOCK everywhere!
  const validAsm = await writeWsMesh(randomUUID(), {
    stage: 'assembly', parent: partA.id, components: comps, score: 95,
  });
  await assert.rejects(beforeBuild(wsDir, rId, 'material', '', validAsm, s90, 'material'), /first complete coloring/);
  const skippedColorMat = await writeWsMesh(randomUUID(), {stage: 'material', partId: '', parent: validAsm.id, components: comps, score: 95});
  const skippedColorFinal = await writeWsMesh(randomUUID(), {stage: 'final', parent: skippedColorMat.id, parents: [skippedColorMat.id], components: comps, score: 95});
  assert.equal((await resolveQuality(wsDir, skippedColorMat, s90)).passed, false);
  assert.ok(await qualityIssue(wsDir, skippedColorFinal, s90));
  await fs.writeFile(path.join(wsDir, 'selected.json'), JSON.stringify({id: skippedColorFinal.id, run: rId, stage: 'final', fingerprint: skippedColorFinal.fingerprint}));
  const resSkippedColor = await blRun.finishTurn();
  assert.equal(resSkippedColor.deliverable, false);
  assert.equal((await readCandidates()).length, 0);

  // 3) P2-01: Post-assembly beforeBuild allows `coloring` (`cmd === 'coloring'`) on verified `assembly`, while blocking `cmd === 'build'`!
  await assert.rejects(beforeBuild(wsDir, rId, 'coloring', '', validAsm, s90, 'build'), /first complete clay/);
  const paintBudget = await beforeBuild(wsDir, rId, 'coloring', '', validAsm, s90, 'coloring');
  assert.equal(paintBudget.target, 90);

  // 4) P2-02: Post-assembly material (95 or 89) above hard-vetoed / 75-subthreshold / missing-audit coloring clears score in Trace & CLI status!
  const badColorVeto = await writeWsMesh(randomUUID(), {stage: 'coloring', partId: '', parent: validAsm.id, components: comps, flatExtrusionVeto: true, score: 95});
  const mat95OnBadColorVeto = await writeWsMesh(randomUUID(), {stage: 'material', partId: '', parent: badColorVeto.id, components: comps, score: 95});
  const final95OnBadColorVeto = await writeWsMesh(randomUUID(), {stage: 'final', parent: mat95OnBadColorVeto.id, parents: [mat95OnBadColorVeto.id], components: comps, score: 95});
  const mat89OnBadColorVeto = await writeWsMesh(randomUUID(), {stage: 'material', partId: '', parent: badColorVeto.id, components: comps, score: 89});
  const final89OnBadColorVeto = await writeWsMesh(randomUUID(), {stage: 'final', parent: mat89OnBadColorVeto.id, parents: [mat89OnBadColorVeto.id], components: comps, score: 89});

  const badColor75 = await writeWsMesh(randomUUID(), {stage: 'coloring', partId: '', parent: validAsm.id, components: comps, score: 75});
  const mat89OnColor75 = await writeWsMesh(randomUUID(), {stage: 'material', partId: '', parent: badColor75.id, components: comps, score: 89});
  const final89OnColor75 = await writeWsMesh(randomUUID(), {stage: 'final', parent: mat89OnColor75.id, parents: [mat89OnColor75.id], components: comps, score: 89});

  const badColorNoAudit = await writeWsMesh(randomUUID(), {stage: 'coloring', partId: '', parent: validAsm.id, components: comps, auditRequired: true, score: 95});
  const mat95OnNoAudit = await writeWsMesh(randomUUID(), {stage: 'material', partId: '', parent: badColorNoAudit.id, components: comps, score: 95});
  const final95OnNoAudit = await writeWsMesh(randomUUID(), {stage: 'final', parent: mat95OnNoAudit.id, parents: [mat95OnNoAudit.id], components: comps, score: 95});

  // 5) P2-04: Directly selected model or final with non-numeric qualityProtocol OR missing FBX pauses cleanly without throwing!
  const directBadModel = await writeWsMesh(randomUUID(), {stage: 'clay', partId: '', qualityProtocol: {bad: 1}, score: 95});
  const directBadFinal = await writeWsMesh(randomUUID(), {stage: 'final', parent: partA.id, parents: [partA.id], qualityProtocol: {bad: 1}, score: 95});
  for (const badSel of [directBadModel, directBadFinal, noFbxAsm]) {
    await fs.writeFile(path.join(wsDir, 'selected.json'), JSON.stringify({id: badSel.id, run: rId, stage: badSel.stage, fingerprint: badSel.fingerprint}));
    const rBad = await blRun.finishTurn();
    assert.equal(rBad.deliverable, false);
    assert.equal(rBad.action, 'pause');
    assert.equal((await readCandidates()).length, 0);
  }

  const tr12 = await readAgentTrace(wsDir, s90);
  const st12 = await agentCommand(wsDir, randomUUID(), 'status');
  for (const clearedId of [
    cOnNoFbxAsm.id, mOnNoFbxAsm.id, fOnNoFbxAsm.id,
    skippedColorMat.id, skippedColorFinal.id,
    mat95OnBadColorVeto.id, final95OnBadColorVeto.id,
    mat89OnBadColorVeto.id, final89OnBadColorVeto.id,
    mat89OnColor75.id, final89OnColor75.id,
    mat95OnNoAudit.id, final95OnNoAudit.id,
  ]) {
    assert.equal(tr12.steps.find(s => s.id === clearedId)?.score, null, `Trace must clear ${clearedId}`);
    assert.equal(st12.versions.find(v => v.id === clearedId)?.score, null, `CLI status must clear ${clearedId}`);
  }

  // 6) P2-03 & P2-01: 6-hop post-assembly chain (2 coloring + 4 material = 6 hops > old 4-hop limit) passes real `agentCommand(..., 'final')` + `finishTurn()`!
  let chainHead = validAsm;
  for (const [stg, sc] of [['coloring', 84], ['coloring', 94], ['material', 83], ['material', 86], ['material', 88], ['material', 95]]) {
    chainHead = await writeWsMesh(randomUUID(), {
      stage: stg, partId: '', parent: chainHead.id, components: comps, score: sc,
    });
  }
  await agentCommand(wsDir, rId, 'select', chainHead.id);
  const realLongFinal = await agentCommand(wsDir, rId, 'final');
  assert.equal(realLongFinal.stage, 'final');
  const finalReceipt = JSON.parse(await fs.readFile(path.join(wsDir, realLongFinal.id, 'receipt.json'), 'utf8'));
  assert.ok(Number.isInteger(finalReceipt.durationMs) && finalReceipt.durationMs >= 0);
  const {result: resLong, publish} = await observeDelivery(blRun, projectPath);
  assert.equal(resLong.deliverable, true);
  assert.equal((await readCandidates()).length, 0);
  await publish();
  assert.equal((await readCandidates()).length, 1);
});

test('review #13 regressions: unqualified assembly coloring block (P2-01-A), missing/corrupt receipt finishTurn pause (P2-04-A), direct assembly/final disk corruption score clear (REG-P2-12), mirrored clay->coloring prerequisite pass (REG-P2-13), and O(N) per-request FBX read caching (REG-P2-14)', async t => {
  const {beforeBuild} = await import('../scripts/agent-quality.mjs');
  const {recordArtifact} = await import('../scripts/agent-artifacts.mjs');
  const {agentCommand} = await import('../scripts/blender-agent.mjs');
  const {readAgentTrace} = await import('../server/server-agent-trace.mjs');
  const {createBlenderRun} = await import('../server/server-blender-agent.mjs');
  const {createNewProject, packProject, unpackProject} = await import('../public/mgem-project.mjs');
  const {createNode, registerGraphDocument} = await import('../public/node-graph.mjs');
  const {encodeRgbaPng} = await import('../scripts/mask-and-ratio-guides.mjs');
  const {createHash} = await import('node:crypto');
  const hash = b => createHash('sha256').update(b).digest('hex');

  const img = encodeRgbaPng(16, 16, new Uint8Array(16 * 16 * 4).fill(220));
  const s90 = modelSettings({clayThreshold: 90, coloringThreshold: 90, materialThreshold: 90});
  const mesh = Buffer.alloc(80);
  mesh.write('Kaydara FBX Binary  \0');
  mesh.writeUInt32LE(7400, 23);
  const script = '# r13';

  const projDir = await tempDir(t);
  const projectPath = path.join(projDir, 'r13-gate.mgem');
  const project = createNewProject({preset: 'standard_split'});
  project.nodeGraph.nodes.push(createNode('agent_settings', 0, 0, {parts: 2}));
  const files = new Map();
  const srcNode = project.nodeGraph.nodes.find(n => n.type === 'source_image');
  srcNode.data.image = await registerGraphDocument(project, files, 'source.png', img, srcNode.id);
  await fs.writeFile(projectPath, (await packProject(project, files)).bytes);
  const blRun = await createBlenderRun({
    projectPath, projectDir: projDir, appRoot: process.cwd(), userMessage: 'build', locale: 'en', assertCurrent() {},
  });
  const wsDir = blRun.env.MORPHOGEM_AGENT_DIR;
  const rId = blRun.run;

  const writeWsMesh = async (id, extra, {omitFbx = false, omitScript = false} = {}) => {
    const f = path.join(wsDir, id);
    await fs.mkdir(f, {recursive: true});
    if (!omitFbx) await fs.writeFile(path.join(f, 'model.fbx'), mesh);
    if (!omitScript) await fs.writeFile(path.join(f, 'build.py'), script);
    const rec = {
      id, faces: 6, sha256: hash(mesh), fingerprint: hash(id), resources: {'build.py': hash(script)},
      createdBy: rId, createdAt: new Date().toISOString(), ...extra,
    };
    await fs.writeFile(path.join(f, 'receipt.json'), JSON.stringify(rec));
    return rec;
  };
  const readCandidates = async () => {
    const {project: p} = await unpackProject(await fs.readFile(projectPath));
    return p.nodeGraph.nodes.find(n => n.data?.agentAsset)?.data.candidates || [];
  };

  // 1) P2-01-A: Assembly with sub-threshold component `coloring` (75 < 90) OR missing component FBX blocks `beforeBuild(..., 'coloring')`!
  const partClayOk = await writeWsMesh(randomUUID(), {stage: 'clay', partId: 'part_a', partName: 'Part A', score: 95});
  const partColor75 = await writeWsMesh(randomUUID(), {stage: 'coloring', partId: 'part_a', partName: 'Part A', parent: partClayOk.id, score: 75});
  const partBOk = await writeWsMesh(randomUUID(), {stage: 'clay', partId: 'part_b', partName: 'Part B', score: 95});
  const asmLowColor = await writeWsMesh(randomUUID(), {
    stage: 'assembly', parent: partColor75.id,
    components: [
      {id: partColor75.id, partId: 'part_a', partName: 'Part A'},
      {id: partBOk.id, partId: 'part_b', partName: 'Part B'},
    ],
    score: 95,
  });
  await assert.rejects(beforeBuild(wsDir, rId, 'coloring', '', asmLowColor, s90, 'coloring'), /75.*90|未达标|threshold/);

  const partNoFbx = await writeWsMesh(randomUUID(), {stage: 'clay', partId: 'part_a', partName: 'Part A', score: 95}, {omitFbx: true});
  const asmCompNoFbx = await writeWsMesh(randomUUID(), {
    stage: 'assembly', parent: partNoFbx.id,
    components: [
      {id: partNoFbx.id, partId: 'part_a', partName: 'Part A'},
      {id: partBOk.id, partId: 'part_b', partName: 'Part B'},
    ],
    score: 95,
  });
  await assert.rejects(beforeBuild(wsDir, rId, 'coloring', '', asmCompNoFbx, s90, 'coloring'), /损坏|Corrupted/);

  // 2) P2-04-A: Directly selected model/assembly/final with corrupt JSON receipt OR missing receipt pauses cleanly without throwing!
  for (const stg of ['clay', 'assembly', 'final']) {
    const brokenJsonId = randomUUID();
    await fs.mkdir(path.join(wsDir, brokenJsonId), {recursive: true});
    await fs.writeFile(path.join(wsDir, brokenJsonId, 'receipt.json'), '{broken-json');
    await fs.writeFile(path.join(wsDir, 'selected.json'), JSON.stringify({id: brokenJsonId, run: rId, stage: stg}));
    const rBroken = await blRun.finishTurn();
    assert.equal(rBroken.deliverable, false);
    assert.equal(rBroken.action, 'pause');

    const missingRecId = randomUUID();
    await fs.mkdir(path.join(wsDir, missingRecId), {recursive: true});
    await fs.writeFile(path.join(wsDir, 'selected.json'), JSON.stringify({id: missingRecId, run: rId, stage: stg}));
    const rMissing = await blRun.finishTurn();
    assert.equal(rMissing.deliverable, false);
    assert.equal(rMissing.action, 'pause');
  }
  assert.equal((await readCandidates()).length, 0);

  // 3) REG-P2-12: Direct assembly missing FBX, component missing build.py, and final itself missing FBX all clear score to null in Trace & CLI status!
  const directAsmNoFbx = await writeWsMesh(randomUUID(), {
    stage: 'assembly', parent: partClayOk.id,
    components: [
      {id: partClayOk.id, partId: 'part_a', partName: 'Part A'},
      {id: partBOk.id, partId: 'part_b', partName: 'Part B'},
    ],
    score: 95,
  }, {omitFbx: true});
  const directFinalOnNoFbxAsm = await writeWsMesh(randomUUID(), {
    stage: 'final', parent: directAsmNoFbx.id, parents: [directAsmNoFbx.id], components: directAsmNoFbx.components, score: 95,
  });

  const partNoScript = await writeWsMesh(randomUUID(), {stage: 'clay', partId: 'part_a', partName: 'Part A', score: 95}, {omitScript: true});
  const asmCompNoScript = await writeWsMesh(randomUUID(), {
    stage: 'assembly', parent: partNoScript.id,
    components: [
      {id: partNoScript.id, partId: 'part_a', partName: 'Part A'},
      {id: partBOk.id, partId: 'part_b', partName: 'Part B'},
    ],
    score: 95,
  });
  const finalOnCompNoScript = await writeWsMesh(randomUUID(), {
    stage: 'final', parent: asmCompNoScript.id, parents: [asmCompNoScript.id], components: asmCompNoScript.components, score: 95,
  });

  const goodAsmForFinalNoFbx = await writeWsMesh(randomUUID(), {
    stage: 'assembly', parent: partClayOk.id,
    components: [
      {id: partClayOk.id, partId: 'part_a', partName: 'Part A'},
      {id: partBOk.id, partId: 'part_b', partName: 'Part B'},
    ],
    score: 95,
  });
  const directFinalMissingOwnFbx = await writeWsMesh(randomUUID(), {
    stage: 'final', parent: goodAsmForFinalNoFbx.id, parents: [goodAsmForFinalNoFbx.id], components: goodAsmForFinalNoFbx.components, score: 95,
  }, {omitFbx: true});
  const colorOnGoodAsm = await writeWsMesh(randomUUID(), {
    stage: 'coloring', partId: '', parent: goodAsmForFinalNoFbx.id, components: goodAsmForFinalNoFbx.components, score: 95,
  });
  const matOnGoodAsm = await writeWsMesh(randomUUID(), {
    stage: 'material', partId: '', parent: colorOnGoodAsm.id, components: goodAsmForFinalNoFbx.components, score: 95,
  });
  const postAsmFinalMissingOwnFbx = await writeWsMesh(randomUUID(), {
    stage: 'final', parent: matOnGoodAsm.id, parents: [matOnGoodAsm.id], components: goodAsmForFinalNoFbx.components, score: 95,
  }, {omitFbx: true});

  const tr13 = await readAgentTrace(wsDir, s90);
  const st13 = await agentCommand(wsDir, randomUUID(), 'status');
  for (const clearedId of [
    directAsmNoFbx.id, directFinalOnNoFbxAsm.id,
    asmCompNoScript.id, finalOnCompNoScript.id,
    directFinalMissingOwnFbx.id, postAsmFinalMissingOwnFbx.id,
  ]) {
    assert.equal(tr13.steps.find(s => s.id === clearedId)?.score, null, `Trace must clear ${clearedId}`);
    assert.equal(st13.versions.find(v => v.id === clearedId)?.score, null, `CLI status must clear ${clearedId}`);
  }

  // 4) REG-P2-13: Valid coloring built on top of a mirrored clay prerequisite passes resolveQuality & qualityIssue!
  const mirrorDir = await tempDir(t);
  const mRun = randomUUID();
  const mBom = await recordArtifact(mirrorDir, mRun, {
    stage: 'bom',
    parts: [
      {id: 'wing_l', name: 'Left Wing'},
      {id: 'wing_r', name: 'Right Wing', mirrorOf: 'wing_l'},
    ],
  });
  const writeMirrorDirMesh = async (id, extra) => {
    const f = path.join(mirrorDir, id);
    await fs.mkdir(f, {recursive: true});
    await fs.writeFile(path.join(f, 'model.fbx'), mesh);
    await fs.writeFile(path.join(f, 'build.py'), script);
    const rec = {
      id, faces: 6, sha256: hash(mesh), fingerprint: hash(id), resources: {'build.py': hash(script)},
      createdBy: mRun, createdAt: new Date().toISOString(), ...extra,
    };
    await fs.writeFile(path.join(f, 'receipt.json'), JSON.stringify(rec));
    return rec;
  };
  const mClayL = await writeMirrorDirMesh(randomUUID(), {stage: 'clay', partId: 'wing_l', partName: 'Left Wing', parent: mBom.id, score: 95});
  const mClayR = await writeMirrorDirMesh(randomUUID(), {stage: 'clay', partId: 'wing_r', partName: 'Right Wing', parent: mBom.id, mirroredFrom: mClayL.id, score: 95});
  const mColorL = await writeMirrorDirMesh(randomUUID(), {stage: 'coloring', partId: 'wing_l', partName: 'Left Wing', parent: mClayL.id, score: 95});
  const mColorR = await writeMirrorDirMesh(randomUUID(), {stage: 'coloring', partId: 'wing_r', partName: 'Right Wing', parent: mClayR.id, score: 95});
  const mFinalR = await writeMirrorDirMesh(randomUUID(), {stage: 'final', partId: 'wing_r', parent: mColorR.id, parents: [mColorR.id], score: 95});
  const mAsm = await writeMirrorDirMesh(randomUUID(), {
    stage: 'assembly', parent: mColorL.id,
    components: [
      {id: mColorL.id, partId: 'wing_l', partName: 'Left Wing'},
      {id: mColorR.id, partId: 'wing_r', partName: 'Right Wing'},
    ],
    score: 95,
  });
  assert.equal((await resolveQuality(mirrorDir, mColorR, s90)).passed, true);
  assert.equal(await qualityIssue(mirrorDir, mColorR, s90), null);
  assert.equal(await qualityIssue(mirrorDir, mFinalR, s90), null);
  assert.equal(await qualityIssue(mirrorDir, mAsm, s90), null);

  // 4b) Round-14 NEW-P1-01: Painted/materialed mirror (coloring(R1) where R1.mirroredFrom===L1) MUST REJECT
  //     when paired with a newer primary version coloring(L2) (including when L2.parent===L1)!
  const {assemblyConfig} = await import('../scripts/agent-route.mjs');
  const {checkpoint} = await import('../scripts/blender-agent.mjs');
  const wsBom = await recordArtifact(wsDir, rId, {
    stage: 'bom',
    parts: [
      {id: 'wing_l', name: 'Left Wing'},
      {id: 'wing_r', name: 'Right Wing', mirrorOf: 'wing_l'},
    ],
  });
  const meshL2 = Buffer.alloc(80);
  meshL2.write('Kaydara FBX Binary  \0');
  meshL2.writeUInt32LE(7400, 23);
  meshL2.write('WING_L_V2', 32);
  const writeWsMeshBuf = async (id, extra, fbxBuf = mesh) => {
    const f = path.join(wsDir, id);
    await fs.mkdir(f, {recursive: true});
    await fs.writeFile(path.join(f, 'model.fbx'), fbxBuf);
    await fs.writeFile(path.join(f, 'build.py'), script);
    const rec = {
      id, faces: 6, sha256: hash(fbxBuf), fingerprint: hash(id), resources: {'build.py': hash(script)},
      createdBy: rId, createdAt: new Date().toISOString(), ...extra,
    };
    await fs.writeFile(path.join(f, 'receipt.json'), JSON.stringify(rec));
    return rec;
  };
  const L1 = await writeWsMeshBuf(randomUUID(), {stage: 'clay', partId: 'wing_l', partName: 'Left Wing', parent: wsBom.id, score: 95}, mesh);
  const L2 = await writeWsMeshBuf(randomUUID(), {stage: 'clay', partId: 'wing_l', partName: 'Left Wing', parent: L1.id, score: 95}, meshL2);
  const R1 = await writeWsMeshBuf(randomUUID(), {stage: 'clay', partId: 'wing_r', partName: 'Right Wing', parent: wsBom.id, mirroredFrom: L1.id, score: 95}, mesh);
  const colL1 = await writeWsMeshBuf(randomUUID(), {stage: 'coloring', partId: 'wing_l', partName: 'Left Wing', parent: L1.id, score: 95}, mesh);
  const colL2 = await writeWsMeshBuf(randomUUID(), {stage: 'coloring', partId: 'wing_l', partName: 'Left Wing', parent: L2.id, score: 95}, meshL2);
  const colR1 = await writeWsMeshBuf(randomUUID(), {stage: 'coloring', partId: 'wing_r', partName: 'Right Wing', parent: R1.id, score: 95}, mesh);

  // Matching coloring(L1) + coloring(R1) succeeds in assemblyConfig
  await fs.writeFile(path.join(wsDir, 'join-ok-painted.json'), JSON.stringify({
    parts: [{id: colL1.id, position: [-1, 0, 0]}, {id: colR1.id, position: [1, 0, 0]}],
  }));
  const okPaintedCfg = await assemblyConfig({
    draftDir: wsDir, branch: null, current: null, load: id => checkpoint(wsDir, id), name: 'join-ok-painted.json', expected: null,
  });
  assert.equal(okPaintedCfg.components.length, 2);

  // Mismatched coloring(L2) + coloring(R1) MUST reject in assemblyConfig, qualityIssue, Trace, CLI status, AND finishTurn!
  await fs.writeFile(path.join(wsDir, 'join-bad-painted.json'), JSON.stringify({
    parts: [{id: colL2.id, position: [-1, 0, 0]}, {id: colR1.id, position: [1, 0, 0]}],
  }));
  await assert.rejects(
    assemblyConfig({
      draftDir: wsDir, branch: null, current: null, load: id => checkpoint(wsDir, id), name: 'join-bad-painted.json', expected: null,
    }),
    /Mirrored component must derive from the primary component in this assembly/
  );
  const badPaintedComps = [
    {id: colL2.id, partId: 'wing_l', partName: 'Left Wing', position: [-1, 0, 0], rotation: [0, 0, 0], scale: 1},
    {id: colR1.id, partId: 'wing_r', partName: 'Right Wing', position: [1, 0, 0], rotation: [0, 0, 0], scale: 1},
  ];
  const badPaintedAsm = await writeWsMeshBuf(randomUUID(), {
    stage: 'assembly', parent: colL2.id, components: badPaintedComps, score: 95,
  }, meshL2);
  const badPaintedFinal = await writeWsMeshBuf(randomUUID(), {
    stage: 'final', parent: badPaintedAsm.id, parents: [badPaintedAsm.id], components: badPaintedComps, score: 95,
  }, meshL2);
  const badPaintedIssue = await qualityIssue(wsDir, badPaintedFinal, s90);
  assert.ok(badPaintedIssue);
  assert.ok(badPaintedIssue.resolvedQuality.vetoReasons.includes('mirror_assembly_source_mismatch'));

  await fs.writeFile(path.join(wsDir, 'selected.json'), JSON.stringify({
    id: badPaintedFinal.id, run: rId, stage: 'final', fingerprint: badPaintedFinal.fingerprint,
  }));
  const resBadPainted = await blRun.finishTurn();
  assert.equal(resBadPainted.deliverable, false);
  assert.equal((await readCandidates()).length, 0);

  const trPainted = await readAgentTrace(wsDir, s90);
  const stPainted = await agentCommand(wsDir, randomUUID(), 'status');
  for (const mismatchId of [badPaintedAsm.id, badPaintedFinal.id]) {
    assert.equal(trPainted.steps.find(s => s.id === mismatchId)?.score, null);
    assert.equal(stPainted.versions.find(v => v.id === mismatchId)?.score, null);
  }

  // 5) REG-P2-14: 20 coloring + 20 material post-assembly chain reads each FBX at most ONCE per readAgentTrace / status call!
  const perfDir = await tempDir(t);
  const pRun = randomUUID();
  const writePerfMesh = async (id, extra) => {
    const f = path.join(perfDir, id);
    await fs.mkdir(f, {recursive: true});
    await fs.writeFile(path.join(f, 'model.fbx'), mesh);
    await fs.writeFile(path.join(f, 'build.py'), script);
    const rec = {
      id, faces: 6, sha256: hash(mesh), fingerprint: hash(id), resources: {'build.py': hash(script)},
      createdBy: pRun, createdAt: new Date().toISOString(), ...extra,
    };
    await fs.writeFile(path.join(f, 'receipt.json'), JSON.stringify(rec));
    return rec;
  };
  const pA = await writePerfMesh(randomUUID(), {stage: 'clay', partId: 'a', partName: 'A', score: 95});
  const pB = await writePerfMesh(randomUUID(), {stage: 'clay', partId: 'b', partName: 'B', score: 95});
  const pComps = [{id: pA.id, partId: 'a', partName: 'A'}, {id: pB.id, partId: 'b', partName: 'B'}];
  const pAsm = await writePerfMesh(randomUUID(), {stage: 'assembly', parent: pA.id, components: pComps, score: 95});
  let pHead = pAsm;
  for (let i = 0; i < 20; i++) {
    pHead = await writePerfMesh(randomUUID(), {stage: 'coloring', partId: '', parent: pHead.id, components: pComps, score: 95});
  }
  for (let i = 0; i < 20; i++) {
    pHead = await writePerfMesh(randomUUID(), {stage: 'material', partId: '', parent: pHead.id, components: pComps, score: 95});
  }
  const pFinal = await writePerfMesh(randomUUID(), {stage: 'final', parent: pHead.id, parents: [pHead.id], components: pComps, score: 95});

  let fbxReads = 0;
  const origReadFile = fs.readFile.bind(fs);
  t.mock.method(fs, 'readFile', async (...args) => {
    if (typeof args[0] === 'string' && args[0].endsWith('model.fbx')) fbxReads++;
    return origReadFile(...args);
  });
  const trPerf = await readAgentTrace(perfDir, s90);
  assert.equal(trPerf.steps.find(s => s.id === pFinal.id)?.score, 95);
  // 44 total checkpoints -> MUST read each model.fbx at most once (<= 44 reads, down from 1,532)!
  assert.ok(fbxReads <= 44, `Expected <= 44 FBX reads per Trace call, got ${fbxReads}`);

  fbxReads = 0;
  const stPerf = await agentCommand(perfDir, pRun, 'status');
  assert.equal(stPerf.versions.find(v => v.id === pFinal.id)?.score, 95);
  assert.ok(fbxReads <= 44, `Expected <= 44 FBX reads per status call, got ${fbxReads}`);

  // Fresh call MUST still detect disk mutation immediately (no cross-request stale cache)!
  await fs.rm(path.join(perfDir, pFinal.id, 'model.fbx'));
  const trAfterDelete = await readAgentTrace(perfDir, s90);
  assert.equal(trAfterDelete.steps.find(s => s.id === pFinal.id)?.score, null);
});

test('review #15 regressions: upstream mirror/primary load failure fail-closed (P2-01) and same-stage re-revised mirrored coloring/material prerequisite inheritance (P2-02)', async t => {
  const {beforeBuild} = await import('../scripts/agent-quality.mjs');
  const {recordArtifact} = await import('../scripts/agent-artifacts.mjs');
  const {assemblyConfig} = await import('../scripts/agent-route.mjs');
  const {checkpoint, agentCommand} = await import('../scripts/blender-agent.mjs');
  const {readAgentTrace} = await import('../server/server-agent-trace.mjs');
  const {createBlenderRun} = await import('../server/server-blender-agent.mjs');
  const {createNewProject, packProject, unpackProject} = await import('../public/mgem-project.mjs');
  const {createNode, registerGraphDocument} = await import('../public/node-graph.mjs');
  const {encodeRgbaPng} = await import('../scripts/mask-and-ratio-guides.mjs');
  const {createHash} = await import('node:crypto');
  const hash = b => createHash('sha256').update(b).digest('hex');

  const img = encodeRgbaPng(16, 16, new Uint8Array(16 * 16 * 4).fill(220));
  const s90 = modelSettings({clayThreshold: 90, coloringThreshold: 90, materialThreshold: 90});
  const mesh = Buffer.alloc(80);
  mesh.write('Kaydara FBX Binary  \0');
  mesh.writeUInt32LE(7400, 23);
  const script = '# r15';

  const projDir = await tempDir(t);
  const projectPath = path.join(projDir, 'r15-gate.mgem');
  const project = createNewProject({preset: 'standard_split'});
  project.nodeGraph.nodes.push(createNode('agent_settings', 0, 0, {parts: 2}));
  const files = new Map();
  const srcNode = project.nodeGraph.nodes.find(n => n.type === 'source_image');
  srcNode.data.image = await registerGraphDocument(project, files, 'source.png', img, srcNode.id);
  await fs.writeFile(projectPath, (await packProject(project, files)).bytes);
  const blRun = await createBlenderRun({
    projectPath, projectDir: projDir, appRoot: process.cwd(), userMessage: 'build', locale: 'en', assertCurrent() {},
  });
  const wsDir = blRun.env.MORPHOGEM_AGENT_DIR;
  const rId = blRun.run;

  const bom = await recordArtifact(wsDir, rId, {
    stage: 'bom',
    parts: [
      {id: 'wing_l', name: 'Left Wing'},
      {id: 'wing_r', name: 'Right Wing', mirrorOf: 'wing_l'},
    ],
  });
  const writeWsMesh = async (id, extra) => {
    const f = path.join(wsDir, id);
    await fs.mkdir(f, {recursive: true});
    await fs.writeFile(path.join(f, 'model.fbx'), mesh);
    await fs.writeFile(path.join(f, 'build.py'), script);
    const rec = {
      id, faces: 6, sha256: hash(mesh), fingerprint: hash(id), resources: {'build.py': hash(script)},
      createdBy: rId, createdAt: new Date().toISOString(), ...extra,
    };
    await fs.writeFile(path.join(f, 'receipt.json'), JSON.stringify(rec));
    return rec;
  };
  const readCandidates = async () => {
    const {project: p} = await unpackProject(await fs.readFile(projectPath));
    return p.nodeGraph.nodes.find(n => n.data?.agentAsset)?.data.candidates || [];
  };

  // 1) P2-01: Upstream load failures on mirrored R1 or primary L1 fail closed in BOTH assemblyConfig and qualityIssue/finishTurn!
  const L1 = await writeWsMesh(randomUUID(), {stage: 'clay', partId: 'wing_l', partName: 'Left Wing', parent: bom.id, score: 95});
  const L2 = await writeWsMesh(randomUUID(), {stage: 'clay', partId: 'wing_l', partName: 'Left Wing', parent: L1.id, score: 95});
  const R1NoFbx = await writeWsMesh(randomUUID(), {stage: 'clay', partId: 'wing_r', partName: 'Right Wing', parent: bom.id, mirroredFrom: L1.id, score: 95});
  await fs.rm(path.join(wsDir, R1NoFbx.id, 'model.fbx'));
  const colL2 = await writeWsMesh(randomUUID(), {stage: 'coloring', partId: 'wing_l', partName: 'Left Wing', parent: L2.id, score: 95});
  const colR1NoFbx = await writeWsMesh(randomUUID(), {stage: 'coloring', partId: 'wing_r', partName: 'Right Wing', parent: R1NoFbx.id, score: 95});

  const R1TamperedPy = await writeWsMesh(randomUUID(), {stage: 'clay', partId: 'wing_r', partName: 'Right Wing', parent: bom.id, mirroredFrom: L1.id, score: 95});
  await fs.writeFile(path.join(wsDir, R1TamperedPy.id, 'build.py'), '# tampered');
  const colR1TamperedPy = await writeWsMesh(randomUUID(), {stage: 'coloring', partId: 'wing_r', partName: 'Right Wing', parent: R1TamperedPy.id, score: 95});

  for (const [label, badColR] of [['missing R1 FBX', colR1NoFbx], ['tampered R1 build.py', colR1TamperedPy]]) {
    const jf = `join-${badColR.id}.json`;
    await fs.writeFile(path.join(wsDir, jf), JSON.stringify({
      parts: [{id: colL2.id, position: [-1, 0, 0]}, {id: badColR.id, position: [1, 0, 0]}],
    }));
    await assert.rejects(
      assemblyConfig({draftDir: wsDir, branch: null, current: null, load: id => checkpoint(wsDir, id), name: jf, expected: null}),
      /Mirrored component/,
      `${label}: assemblyConfig must reject`
    );
    const badAsm = await writeWsMesh(randomUUID(), {
      stage: 'assembly', parent: colL2.id,
      components: [
        {id: colL2.id, partId: 'wing_l', partName: 'Left Wing'},
        {id: badColR.id, partId: 'wing_r', partName: 'Right Wing'},
      ],
      score: 95,
    });
    assert.ok(await qualityIssue(wsDir, badAsm, s90), `${label}: qualityIssue must reject`);
  }

  // Row 4 of P2-01: Matching versions coloring(L1_missingFbx) + coloring(R1_ok), but upstream primary L1_missingFbx lacks FBX!
  const L1Missing = await writeWsMesh(randomUUID(), {stage: 'clay', partId: 'wing_l', partName: 'Left Wing', parent: bom.id, score: 95});
  const R1OnL1Missing = await writeWsMesh(randomUUID(), {stage: 'clay', partId: 'wing_r', partName: 'Right Wing', parent: bom.id, mirroredFrom: L1Missing.id, score: 95});
  const colL1Missing = await writeWsMesh(randomUUID(), {stage: 'coloring', partId: 'wing_l', partName: 'Left Wing', parent: L1Missing.id, score: 95});
  const colR1OnL1Missing = await writeWsMesh(randomUUID(), {stage: 'coloring', partId: 'wing_r', partName: 'Right Wing', parent: R1OnL1Missing.id, score: 95});
  const asmMatching = await writeWsMesh(randomUUID(), {
    stage: 'assembly', parent: colL1Missing.id,
    components: [
      {id: colL1Missing.id, partId: 'wing_l', partName: 'Left Wing'},
      {id: colR1OnL1Missing.id, partId: 'wing_r', partName: 'Right Wing'},
    ],
    score: 95,
  });
  const finalMatching = await writeWsMesh(randomUUID(), {
    stage: 'final', parent: asmMatching.id, parents: [asmMatching.id], components: asmMatching.components, score: 95,
  });
  // Now delete upstream primary L1Missing's model.fbx!
  await fs.rm(path.join(wsDir, L1Missing.id, 'model.fbx'));
  await fs.writeFile(path.join(wsDir, 'join-l1-missing.json'), JSON.stringify({
    parts: [{id: colL1Missing.id, position: [-1, 0, 0]}, {id: colR1OnL1Missing.id, position: [1, 0, 0]}],
  }));
  await assert.rejects(
    assemblyConfig({draftDir: wsDir, branch: null, current: null, load: id => checkpoint(wsDir, id), name: 'join-l1-missing.json', expected: null}),
    /Mirrored component/
  );
  assert.ok(await qualityIssue(wsDir, finalMatching, s90));
  await fs.writeFile(path.join(wsDir, 'selected.json'), JSON.stringify({id: finalMatching.id, run: rId, stage: 'final', fingerprint: finalMatching.fingerprint}));
  const resL1Missing = await blRun.finishTurn();
  assert.equal(resL1Missing.deliverable, false);
  assert.equal((await readCandidates()).length, 0);
  const tr15a = await readAgentTrace(wsDir, s90);
  const st15a = await agentCommand(wsDir, randomUUID(), 'status');
  assert.equal(tr15a.steps.find(s => s.id === finalMatching.id)?.score, null);
  assert.equal(st15a.versions.find(v => v.id === finalMatching.id)?.score, null);

  // 2) P2-02: Re-revising a passing mirrored `coloring` or mirrored `material` at the same stage inherits prerequisites cleanly!
  const goodClayL = await writeWsMesh(randomUUID(), {stage: 'clay', partId: 'wing_l', partName: 'Left Wing', parent: bom.id, score: 95});
  const goodColorL = await writeWsMesh(randomUUID(), {stage: 'coloring', partId: 'wing_l', partName: 'Left Wing', parent: goodClayL.id, score: 95});
  const goodMatL = await writeWsMesh(randomUUID(), {stage: 'material', partId: 'wing_l', partName: 'Left Wing', parent: goodColorL.id, score: 95});

  // 2a) Mirrored coloring -> second coloring pass on wing_r
  const mirrorColorR1 = await writeWsMesh(randomUUID(), {
    stage: 'coloring', partId: 'wing_r', partName: 'Right Wing', parent: bom.id, parents: [bom.id, goodColorL.id], mirroredFrom: goodColorL.id, score: 95,
  });
  assert.equal((await beforeBuild(wsDir, rId, 'coloring', 'wing_r', mirrorColorR1, s90, 'coloring')).target, 90);
  const revisedColorR2 = await writeWsMesh(randomUUID(), {
    stage: 'coloring', partId: 'wing_r', partName: 'Right Wing', parent: mirrorColorR1.id, score: 95,
  });
  await fs.writeFile(path.join(wsDir, 'join-r15-col.json'), JSON.stringify({
    parts: [{id: goodColorL.id, position: [-1, 0, 0]}, {id: revisedColorR2.id, position: [1, 0, 0]}],
  }));
  const cfgColR2 = await assemblyConfig({
    draftDir: wsDir, branch: null, current: null, load: id => checkpoint(wsDir, id), name: 'join-r15-col.json', expected: null,
  });
  assert.equal(cfgColR2.components.length, 2);
  assert.equal(await qualityIssue(wsDir, revisedColorR2, s90), null);

  // 2b) Mirrored material -> second material pass on wing_r -> assembly -> final -> verified publication.
  const mirrorMatR1 = await writeWsMesh(randomUUID(), {
    stage: 'material', partId: 'wing_r', partName: 'Right Wing', parent: bom.id, parents: [bom.id, goodMatL.id], mirroredFrom: goodMatL.id, score: 95,
  });
  assert.equal((await beforeBuild(wsDir, rId, 'material', 'wing_r', mirrorMatR1, s90, 'material')).target, 90);
  const revisedMatR2 = await writeWsMesh(randomUUID(), {
    stage: 'material', partId: 'wing_r', partName: 'Right Wing', parent: mirrorMatR1.id, score: 95,
  });
  await fs.writeFile(path.join(wsDir, 'join-r15-mat.json'), JSON.stringify({
    parts: [{id: goodMatL.id, position: [-1, 0, 0]}, {id: revisedMatR2.id, position: [1, 0, 0]}],
  }));
  const cfgMatR2 = await assemblyConfig({
    draftDir: wsDir, branch: null, current: null, load: id => checkpoint(wsDir, id), name: 'join-r15-mat.json', expected: null,
  });
  assert.equal(cfgMatR2.components.length, 2);
  assert.equal(await qualityIssue(wsDir, revisedMatR2, s90), null);

  const asmMatR2 = await writeWsMesh(randomUUID(), {
    stage: 'assembly', parent: goodMatL.id, components: cfgMatR2.components, score: 95,
  });
  const finalMatR2 = await writeWsMesh(randomUUID(), {
    stage: 'final', parent: asmMatR2.id, parents: [asmMatR2.id], components: cfgMatR2.components, score: 95,
  });
  assert.equal(await qualityIssue(wsDir, finalMatR2, s90), null);
  const tr15b = await readAgentTrace(wsDir, s90);
  const st15b = await agentCommand(wsDir, randomUUID(), 'status');
  assert.equal(tr15b.steps.find(s => s.id === finalMatR2.id)?.score, 95);
  assert.equal(st15b.versions.find(v => v.id === finalMatR2.id)?.score, 95);
  await fs.writeFile(path.join(wsDir, 'selected.json'), JSON.stringify({id: finalMatR2.id, run: rId, stage: 'final', fingerprint: finalMatR2.fingerprint}));
  const {result: resMatR2, publish} = await observeDelivery(blRun, projectPath);
  assert.equal(resMatR2.deliverable, true);
  assert.equal((await readCandidates()).length, 0);
  await publish();
  assert.equal((await readCandidates()).length, 1);
});

test('review #16 regressions: upstream disk integrity when both FBX and sha256 are stripped (P1-01), broken upstream clearing revised component Trace/status/stageBudget (P2-01), and direct un-revised mirrored coloring/material final delivery (P2-02)', async t => {
  const {recordArtifact} = await import('../scripts/agent-artifacts.mjs');
  const {agentCommand} = await import('../scripts/blender-agent.mjs');
  const {readAgentTrace} = await import('../server/server-agent-trace.mjs');
  const {createBlenderRun} = await import('../server/server-blender-agent.mjs');
  const {createNewProject, packProject, unpackProject} = await import('../public/mgem-project.mjs');
  const {createNode, registerGraphDocument} = await import('../public/node-graph.mjs');
  const {encodeRgbaPng} = await import('../scripts/mask-and-ratio-guides.mjs');
  const {createHash} = await import('node:crypto');
  const hash = b => createHash('sha256').update(b).digest('hex');

  const img = encodeRgbaPng(16, 16, new Uint8Array(16 * 16 * 4).fill(220));
  const s90 = modelSettings({clayThreshold: 90, coloringThreshold: 90, materialThreshold: 90});
  const mesh = Buffer.alloc(80);
  mesh.write('Kaydara FBX Binary  \0');
  mesh.writeUInt32LE(7400, 23);
  const script = '# r16';

  const makeRun = async (partsCount = 1) => {
    const projDir = await tempDir(t);
    const projectPath = path.join(projDir, `r16-${partsCount}.mgem`);
    const project = createNewProject({preset: 'standard_split'});
    if (partsCount > 1) project.nodeGraph.nodes.push(createNode('agent_settings', 0, 0, {parts: partsCount}));
    const files = new Map();
    const srcNode = project.nodeGraph.nodes.find(n => n.type === 'source_image');
    srcNode.data.image = await registerGraphDocument(project, files, 'source.png', img, srcNode.id);
    await fs.writeFile(projectPath, (await packProject(project, files)).bytes);
    const blRun = await createBlenderRun({
      projectPath, projectDir: projDir, appRoot: process.cwd(), userMessage: 'build', locale: 'en', assertCurrent() {},
    });
    const wsDir = blRun.env.MORPHOGEM_AGENT_DIR;
    const rId = blRun.run;
    const writeWsMesh = async (id, extra) => {
      const f = path.join(wsDir, id);
      await fs.mkdir(f, {recursive: true});
      await fs.writeFile(path.join(f, 'model.fbx'), mesh);
      await fs.writeFile(path.join(f, 'build.py'), script);
      const rec = {
        id, faces: 6, sha256: hash(mesh), fingerprint: hash(id), resources: {'build.py': hash(script)},
        qualityProtocol: 2, evidenceHashes: {}, createdBy: rId, createdAt: new Date().toISOString(), ...extra,
      };
      await fs.writeFile(path.join(f, 'receipt.json'), JSON.stringify(rec));
      return rec;
    };
    const readCandidates = async () => {
      const {project: p} = await unpackProject(await fs.readFile(projectPath));
      return p.nodeGraph.nodes.find(n => n.data?.agentAsset)?.data.candidates || [];
    };
    return {blRun, wsDir, rId, writeWsMesh, readCandidates, projectPath};
  };

  // 1) P1-01 & P2-01: Modern upstream `clay` with BOTH `model.fbx` AND `sha256` stripped (and even ALL crypto/modern fields stripped!)
  //    MUST fail closed across resolveQuality, qualityIssue, Trace, CLI status, stageBudget.bestScore, AND finishTurn!
  const {blRun: run1, wsDir: dir1, rId: r1, writeWsMesh: write1, readCandidates: cands1} = await makeRun(1);
  const strippedClay = await write1(randomUUID(), {stage: 'clay', partId: '', score: 95});
  const colOnStripped = await write1(randomUUID(), {stage: 'coloring', partId: '', parent: strippedClay.id, score: 97});
  const matOnStripped = await write1(randomUUID(), {stage: 'material', partId: '', parent: colOnStripped.id, score: 97});
  const finOnStripped = await write1(randomUUID(), {stage: 'final', partId: '', parent: matOnStripped.id, parents: [matOnStripped.id], score: 97});

  // Delete BOTH model.fbx AND sha256 from strippedClay!
  await fs.rm(path.join(dir1, strippedClay.id, 'model.fbx'));
  const clayRecPath = path.join(dir1, strippedClay.id, 'receipt.json');
  const clayParsed = JSON.parse(await fs.readFile(clayRecPath, 'utf8'));
  delete clayParsed.sha256;
  await fs.writeFile(clayRecPath, JSON.stringify(clayParsed));

  for (const broken of [strippedClay, colOnStripped, matOnStripped, finOnStripped]) {
    const q = await resolveQuality(dir1, broken, s90);
    assert.equal(q.passed, false, `resolveQuality must reject ${broken.stage}`);
    assert.equal(q.hardVeto, true);
    assert.equal(q.effectiveScore, null);
    assert.ok(await qualityIssue(dir1, broken, s90), `qualityIssue must reject ${broken.stage}`);
  }
  const tr16a = await readAgentTrace(dir1, s90);
  const st16a = await agentCommand(dir1, r1, 'status');
  for (const broken of [strippedClay, colOnStripped, matOnStripped, finOnStripped]) {
    assert.equal(tr16a.steps.find(s => s.id === broken.id)?.score, null, `Trace must clear ${broken.stage}`);
    assert.equal(st16a.versions.find(v => v.id === broken.id)?.score, null, `CLI status must clear ${broken.stage}`);
  }
  assert.equal((await stageBudget(dir1, r1, 'coloring', '', s90)).bestScore, null);
  assert.equal((await stageBudget(dir1, r1, 'material', '', s90)).bestScore, null);

  await fs.writeFile(path.join(dir1, 'selected.json'), JSON.stringify({id: finOnStripped.id, run: r1, stage: 'final', fingerprint: finOnStripped.fingerprint}));
  const resStripped1 = await run1.finishTurn();
  assert.equal(resStripped1.deliverable, false);
  assert.equal(resStripped1.action, 'pause');
  assert.equal((await cands1()).length, 0);

  // Even stripping resources, fingerprint, qualityProtocol, AND evidenceHashes from upstream strippedClay still fails closed via downstream propagation!
  delete clayParsed.resources;
  delete clayParsed.fingerprint;
  delete clayParsed.qualityProtocol;
  delete clayParsed.evidenceHashes;
  await fs.writeFile(clayRecPath, JSON.stringify(clayParsed));
  for (const broken of [colOnStripped, matOnStripped, finOnStripped]) {
    assert.equal((await resolveQuality(dir1, broken, s90)).effectiveScore, null);
    assert.ok(await qualityIssue(dir1, broken, s90));
  }
  const resStrippedAll = await run1.finishTurn();
  assert.equal(resStrippedAll.deliverable, false);
  assert.equal((await cands1()).length, 0);

  // 2) P2-01 on mirrored carrier lineage: revised mirrored coloring (score 97) with broken upstream mirror carrier or broken primary clay
  //    clears revised mirrored coloring's own score in resolveQuality, Trace, CLI status, and stageBudget.bestScore!
  const {wsDir: dir2, rId: r2, writeWsMesh: write2} = await makeRun(2);
  const bom2 = await recordArtifact(dir2, r2, {
    stage: 'bom',
    parts: [
      {id: 'wing_l', name: 'Left Wing'},
      {id: 'wing_r', name: 'Right Wing', mirrorOf: 'wing_l'},
    ],
  });
  const pClayBroken = await write2(randomUUID(), {stage: 'clay', partId: 'wing_l', partName: 'Left Wing', parent: bom2.id, score: 95});
  const pColorOnBroken = await write2(randomUUID(), {stage: 'coloring', partId: 'wing_l', partName: 'Left Wing', parent: pClayBroken.id, score: 97});
  const mColorCarrier = await write2(randomUUID(), {
    stage: 'coloring', partId: 'wing_r', partName: 'Right Wing', parent: bom2.id, parents: [bom2.id, pColorOnBroken.id], mirroredFrom: pColorOnBroken.id, score: 97,
  });
  const mColorRevised = await write2(randomUUID(), {
    stage: 'coloring', partId: 'wing_r', partName: 'Right Wing', parent: mColorCarrier.id, score: 97,
  });
  // Delete BOTH model.fbx AND sha256 on primary's upstream clay (`pClayBroken`)!
  await fs.rm(path.join(dir2, pClayBroken.id, 'model.fbx'));
  const pClayFile = path.join(dir2, pClayBroken.id, 'receipt.json');
  const pClayObj = JSON.parse(await fs.readFile(pClayFile, 'utf8'));
  delete pClayObj.sha256;
  await fs.writeFile(pClayFile, JSON.stringify(pClayObj));

  const tr16b = await readAgentTrace(dir2, s90);
  const st16b = await agentCommand(dir2, r2, 'status');
  for (const broken of [pClayBroken, pColorOnBroken, mColorCarrier, mColorRevised]) {
    const q = await resolveQuality(dir2, broken, s90);
    assert.equal(q.passed, false, `resolveQuality must reject ${broken.id}`);
    assert.equal(q.effectiveScore, null);
    assert.equal(tr16b.steps.find(s => s.id === broken.id)?.score, null, `Trace must clear ${broken.id}`);
    assert.equal(st16b.versions.find(v => v.id === broken.id)?.score, null, `CLI status must clear ${broken.id}`);
  }
  assert.equal((await stageBudget(dir2, r2, 'coloring', 'wing_l', s90)).bestScore, null);
  assert.equal((await stageBudget(dir2, r2, 'coloring', 'wing_r', s90)).bestScore, null);

  // 3) P2-02: Un-revised direct mirrored `coloring` (`mirrorColorR1`) AND un-revised direct mirrored `material` (`mirrorMatR1`)
  //    pass `final`, Trace, CLI status, observation and publication when primary's full upstream chain is valid,
  //    yet fail closed if primary skipped an upstream stage!
  for (const targetStage of ['coloring', 'material']) {
    const {blRun: run3, wsDir: dir3, rId: r3, writeWsMesh: write3, readCandidates: cands3, projectPath} = await makeRun(1);
    const bom3 = await recordArtifact(dir3, r3, {
      stage: 'bom',
      parts: [
        {id: 'wing_l', name: 'Left Wing'},
        {id: 'wing_r', name: 'Right Wing', mirrorOf: 'wing_l'},
      ],
    });
    const cL = await write3(randomUUID(), {stage: 'clay', partId: 'wing_l', partName: 'Left Wing', parent: bom3.id, score: 95});
    const colL = await write3(randomUUID(), {stage: 'coloring', partId: 'wing_l', partName: 'Left Wing', parent: cL.id, score: 95});
    const primaryHead = targetStage === 'material'
      ? await write3(randomUUID(), {stage: 'material', partId: 'wing_l', partName: 'Left Wing', parent: colL.id, score: 95})
      : colL;
    const directMirrorR = await write3(randomUUID(), {
      stage: targetStage, partId: 'wing_r', partName: 'Right Wing',
      parent: bom3.id, parents: [bom3.id, primaryHead.id], mirroredFrom: primaryHead.id, score: 95,
    });

    // Also create an INVALID orphan primary (skipping clay/coloring) + direct mirror + final to verify anti-bypass!
    const orphanPrimary = await write3(randomUUID(), {stage: targetStage, partId: 'wing_l', partName: 'Left Wing', parent: bom3.id, score: 95});
    const badDirectMirror = await write3(randomUUID(), {
      stage: targetStage, partId: 'wing_r', partName: 'Right Wing',
      parent: bom3.id, parents: [bom3.id, orphanPrimary.id], mirroredFrom: orphanPrimary.id, score: 95,
    });
    const badDirectFinal = await write3(randomUUID(), {
      stage: 'final', partId: 'wing_r', parent: badDirectMirror.id, parents: [badDirectMirror.id], score: 95,
    });
    assert.equal((await resolveQuality(dir3, badDirectFinal, s90)).effectiveScore, null);
    assert.ok(await qualityIssue(dir3, badDirectFinal, s90));

    // Select valid direct un-revised mirror -> run real `final` command -> verify Trace, CLI status, and `finishTurn()` delivery!
    await agentCommand(dir3, r3, 'select', directMirrorR.id);
    const directFinal = await agentCommand(dir3, r3, 'final');
    assert.equal(directFinal.stage, 'final');
    assert.equal((await resolveQuality(dir3, directFinal, s90)).passed, true);
    assert.equal(await qualityIssue(dir3, directFinal, s90), null);

    const tr16c = await readAgentTrace(dir3, s90);
    const st16c = await agentCommand(dir3, r3, 'status');
    assert.equal(tr16c.steps.find(s => s.id === directFinal.id)?.score, 95);
    assert.equal(st16c.versions.find(v => v.id === directFinal.id)?.score, 95);
    assert.equal(tr16c.steps.find(s => s.id === badDirectFinal.id)?.score, null);
    assert.equal(st16c.versions.find(v => v.id === badDirectFinal.id)?.score, null);

    const {result: resDirect, publish} = await observeDelivery(run3, projectPath);
    assert.equal(resDirect.deliverable, true, `Direct mirrored ${targetStage} final must deliver`);
    assert.equal((await cands3()).length, 0);
    await publish();
    assert.equal((await cands3()).length, 1);
  }
});

test('review #17 regressions: stripped-field corrupt checkpoint itself excluded from Trace/status/stageBudget bestId (P2-01-R) and 64-part 258-checkpoint assembly publication (REG-P2-01)', async t => {
  const {recordArtifact} = await import('../scripts/agent-artifacts.mjs');
  const {assemblyConfig} = await import('../scripts/agent-route.mjs');
  const {checkpoint, agentCommand} = await import('../scripts/blender-agent.mjs');
  const {readAgentTrace} = await import('../server/server-agent-trace.mjs');
  const {createBlenderRun} = await import('../server/server-blender-agent.mjs');
  const {createNewProject, packProject, unpackProject} = await import('../public/mgem-project.mjs');
  const {createNode, registerGraphDocument} = await import('../public/node-graph.mjs');
  const {encodeRgbaPng} = await import('../scripts/mask-and-ratio-guides.mjs');
  const {createHash} = await import('node:crypto');
  const hash = b => createHash('sha256').update(b).digest('hex');

  const img = encodeRgbaPng(16, 16, new Uint8Array(16 * 16 * 4).fill(220));
  const s90 = modelSettings({clayThreshold: 90, coloringThreshold: 90, materialThreshold: 90});
  const mesh = Buffer.alloc(80);
  mesh.write('Kaydara FBX Binary  \0');
  mesh.writeUInt32LE(7400, 23);
  const script = '# r17';

  // 1) P2-01-R (Repro A): Stripping FBX + ALL modern/crypto fields from a mirror carrier itself MUST clear its OWN
  //    Trace/status score AND exclude it from stageBudget.bestId / stageBudget.bestScore!
  const dirA = await tempDir(t);
  const runA = randomUUID();
  const bomA = await recordArtifact(dirA, runA, {
    stage: 'bom',
    parts: [
      {id: 'wing_l', name: 'Left Wing'},
      {id: 'wing_r', name: 'Right Wing', mirrorOf: 'wing_l'},
    ],
  });
  const writeMeshA = async (id, extra) => {
    const f = path.join(dirA, id);
    await fs.mkdir(f, {recursive: true});
    await fs.writeFile(path.join(f, 'model.fbx'), mesh);
    await fs.writeFile(path.join(f, 'build.py'), script);
    const rec = {
      id, faces: 6, sha256: hash(mesh), fingerprint: hash(id), resources: {'build.py': hash(script)},
      qualityProtocol: 2, evidenceHashes: {}, createdBy: runA, createdAt: new Date().toISOString(), ...extra,
    };
    await fs.writeFile(path.join(f, 'receipt.json'), JSON.stringify(rec));
    return rec;
  };
  const pClayOk = await writeMeshA(randomUUID(), {stage: 'clay', partId: 'wing_l', partName: 'Left Wing', parent: bomA.id, score: 95});
  const pColorOk = await writeMeshA(randomUUID(), {stage: 'coloring', partId: 'wing_l', partName: 'Left Wing', parent: pClayOk.id, score: 97});
  const mCarrierStripped = await writeMeshA(randomUUID(), {
    stage: 'coloring', partId: 'wing_r', partName: 'Right Wing', parent: bomA.id, parents: [bomA.id, pColorOk.id], mirroredFrom: pColorOk.id, score: 97,
  });
  const mRevisedOnStripped = await writeMeshA(randomUUID(), {
    stage: 'coloring', partId: 'wing_r', partName: 'Right Wing', parent: mCarrierStripped.id, score: 97,
  });
  // Delete model.fbx AND strip ALL modern/crypto fields from mCarrierStripped itself!
  await fs.rm(path.join(dirA, mCarrierStripped.id, 'model.fbx'));
  const carrierFile = path.join(dirA, mCarrierStripped.id, 'receipt.json');
  const carrierObj = JSON.parse(await fs.readFile(carrierFile, 'utf8'));
  for (const k of ['sha256', 'resources', 'fingerprint', 'qualityProtocol', 'auditRequired', 'evidenceHashes']) {
    delete carrierObj[k];
  }
  await fs.writeFile(carrierFile, JSON.stringify(carrierObj));

  const trA = await readAgentTrace(dirA, s90);
  const stA = await agentCommand(dirA, runA, 'status');
  for (const broken of [mCarrierStripped, mRevisedOnStripped]) {
    const rawRec = JSON.parse(await fs.readFile(path.join(dirA, broken.id, 'receipt.json'), 'utf8'));
    const q = await resolveQuality(dirA, rawRec, s90);
    assert.equal(q.passed, false);
    assert.equal(q.corruptAudit, true);
    assert.equal(q.effectiveScore, null);
    assert.equal(trA.steps.find(s => s.id === broken.id)?.score, null);
    assert.equal(stA.versions.find(v => v.id === broken.id)?.score, null);
  }
  const budgetWingR = await stageBudget(dirA, runA, 'coloring', 'wing_r', s90);
  assert.equal(budgetWingR.attempt, 2);
  assert.equal(budgetWingR.bestId, undefined);
  assert.equal(budgetWingR.bestScore, null);

  // 2) P2-01-R (Repro B): Standalone workspace retaining valid dual-track `audit-*.json` while deleting FBX and
  //    stripping ALL modern/crypto fields from `clay`, `coloring`, and `material` receipts MUST fail closed everywhere!
  const dirB = await tempDir(t);
  const runB = randomUUID();
  let prevB = null;
  const stageRubrics = {
    clay: {shape: 10, volume: 9, clean: 10},
    coloring: {palette: 10, placement: 9, clean: 10},
    material: {response: 10, relief: 9, clean: 10},
  };
  const strippedAuditIds = [];
  for (const stg of ['clay', 'coloring', 'material']) {
    const id = randomUUID();
    strippedAuditIds.push({id, stage: stg});
    await fs.mkdir(path.join(dirB, id), {recursive: true});
    await fs.writeFile(path.join(dirB, id, 'receipt.json'), JSON.stringify({
      id, stage: stg, partId: '', parent: prevB, score: 96, createdBy: runB, createdAt: new Date().toISOString(),
    }));
    await fs.writeFile(path.join(dirB, `audit-${id}.json`), JSON.stringify({
      id, bestId: id, proofVerified: true, agentScore: 97.7, rubric: stageRubrics[stg], weakest: 9,
    }));
    prevB = id;
  }
  const trB = await readAgentTrace(dirB, s90);
  const stB = await agentCommand(dirB, runB, 'status');
  for (const {id, stage: stg} of strippedAuditIds) {
    const rec = JSON.parse(await fs.readFile(path.join(dirB, id, 'receipt.json'), 'utf8'));
    const q = await resolveQuality(dirB, rec, s90);
    assert.equal(q.passed, false, `Stripped ${stg} with audit-*.json and no FBX must not pass`);
    assert.equal(q.corruptAudit, true);
    assert.equal(q.effectiveScore, null);
    assert.equal(trB.steps.find(s => s.id === id)?.score, null);
    assert.equal(stB.versions.find(v => v.id === id)?.score, null);
    const b = await stageBudget(dirB, runB, stg, '', s90);
    assert.equal(b.bestId, undefined);
    assert.equal(b.bestScore, null);
  }

  // 3) REG-P2-01: Legitimate 64-part assembly where all 64 parts have clay + coloring(75) + coloring(95) + material(95)
  //    (64 * 4 + assembly + final = 258 total mesh checkpoints > 256 per-chain limit) MUST pass assemblyConfig,
  //    qualityIssue, observation and controlled .mgem publication.
  const projDir = await tempDir(t);
  const projectPath = path.join(projDir, 'r17-64parts.mgem');
  const project = createNewProject({preset: 'standard_split'});
  project.nodeGraph.nodes.push(createNode('agent_settings', 0, 0, {parts: 64}));
  const files = new Map();
  const srcNode = project.nodeGraph.nodes.find(n => n.type === 'source_image');
  srcNode.data.image = await registerGraphDocument(project, files, 'source.png', img, srcNode.id);
  await fs.writeFile(projectPath, (await packProject(project, files)).bytes);
  const blRun = await createBlenderRun({
    projectPath, projectDir: projDir, appRoot: process.cwd(), userMessage: 'build 64 parts', locale: 'en', assertCurrent() {},
  });
  const wsDir = blRun.env.MORPHOGEM_AGENT_DIR;
  const rId = blRun.run;

  const bomParts = Array.from({length: 64}, (_, i) => ({id: `part_${String(i).padStart(2, '0')}`, name: `Part ${i}`}));
  const bom64 = await recordArtifact(wsDir, rId, {stage: 'bom', parts: bomParts});
  const writeWs64 = async (id, extra) => {
    const f = path.join(wsDir, id);
    await fs.mkdir(f, {recursive: true});
    await fs.writeFile(path.join(f, 'model.fbx'), mesh);
    await fs.writeFile(path.join(f, 'build.py'), script);
    const rec = {
      id, faces: 6, sha256: hash(mesh), fingerprint: hash(id), resources: {'build.py': hash(script)},
      qualityProtocol: 2, evidenceHashes: {}, createdBy: rId, createdAt: new Date().toISOString(), ...extra,
    };
    await fs.writeFile(path.join(f, 'receipt.json'), JSON.stringify(rec));
    return rec;
  };
  const joinParts = [];
  for (let i = 0; i < 64; i++) {
    const pid = bomParts[i].id;
    const pname = bomParts[i].name;
    const c1 = await writeWs64(randomUUID(), {stage: 'clay', partId: pid, partName: pname, parent: bom64.id, score: 95});
    const col1 = await writeWs64(randomUUID(), {stage: 'coloring', partId: pid, partName: pname, parent: c1.id, score: 75});
    const col2 = await writeWs64(randomUUID(), {stage: 'coloring', partId: pid, partName: pname, parent: col1.id, score: 95});
    const mat1 = await writeWs64(randomUUID(), {stage: 'material', partId: pid, partName: pname, parent: col2.id, score: 95});
    joinParts.push({id: mat1.id, position: [i * 0.1, 0, 0]});
  }
  await fs.writeFile(path.join(wsDir, 'join-64.json'), JSON.stringify({parts: joinParts}));
  const cfg64 = await assemblyConfig({
    draftDir: wsDir, branch: null, current: null, load: id => checkpoint(wsDir, id), name: 'join-64.json', expected: null,
  });
  assert.equal(cfg64.components.length, 64);

  const asm64 = await writeWs64(randomUUID(), {
    stage: 'assembly', parent: cfg64.components[0].id, parents: cfg64.components.map(c => c.id),
    components: cfg64.components, score: 95,
  });
  await agentCommand(wsDir, rId, 'select', asm64.id);
  const final64 = await agentCommand(wsDir, rId, 'final');
  assert.equal(await qualityIssue(wsDir, final64, s90), null);
  const {result: res64, publish} = await observeDelivery(blRun, projectPath);
  assert.equal(res64.deliverable, true, `258-checkpoint 64-part assembly must deliver: ${res64.feedback}`);
  await publish();
  const {project: outProj} = await unpackProject(await fs.readFile(projectPath));
  const cands64 = outProj.nodeGraph.nodes.find(n => n.data?.agentAsset)?.data.candidates || [];
  assert.equal(cands64.length, 1);
});

test('review #18 regressions: refine-<run>/quality-<run>.json branch policy formal index (P2-01-R), parent-order-independent 256/257/258 DAG depth enforcement (REG-P2-02), and O(V+E) workspace propagation', async t => {
  const {findSingleLineageBom, savePolicy} = await import('../scripts/agent-quality.mjs');
  const {recordArtifact} = await import('../scripts/agent-artifacts.mjs');
  const {prepareBranch} = await import('../scripts/agent-refinement.mjs');
  const {resolveRoute} = await import('../scripts/agent-route.mjs');
  const {agentCommand} = await import('../scripts/blender-agent.mjs');
  const {readAgentTrace} = await import('../server/server-agent-trace.mjs');
  const {createBlenderRun} = await import('../server/server-blender-agent.mjs');
  const {createNewProject, packProject, unpackProject} = await import('../public/mgem-project.mjs');
  const {createNode, registerGraphDocument} = await import('../public/node-graph.mjs');
  const {encodeRgbaPng} = await import('../scripts/mask-and-ratio-guides.mjs');
  const {createHash} = await import('node:crypto');
  const hash = b => createHash('sha256').update(b).digest('hex');

  const img = encodeRgbaPng(16, 16, new Uint8Array(16 * 16 * 4).fill(220));
  const s90 = modelSettings({clayThreshold: 90, coloringThreshold: 90, materialThreshold: 90});
  const mesh = Buffer.alloc(80);
  mesh.write('Kaydara FBX Binary  \0');
  mesh.writeUInt32LE(7400, 23);
  const script = '# r18';

  // 1) P2-01-R: Policy saved ONLY inside `refine-<branchRun>/quality-<branchRun>.json` via real `prepareBranch` + `savePolicy`
  //    (with ZERO other formal signals in workspace) MUST mark stripped/no-FBX branch checkpoints as corrupt everywhere!
  const branchDir = await tempDir(t);
  const baseRun = randomUUID();
  const branchRun = randomUUID();
  const baseId = randomUUID();
  await fs.mkdir(path.join(branchDir, baseId), {recursive: true});
  await fs.writeFile(path.join(branchDir, baseId, 'receipt.json'), JSON.stringify({
    id: baseId, stage: 'clay', partId: 'fin', score: 92, createdBy: baseRun, createdAt: new Date().toISOString(),
  }));
  const {folder: refineFolder} = await prepareBranch(
    branchDir,
    branchRun,
    {checkpointId: baseId, partId: 'fin', sequence: ['clay', 'coloring']},
    {id: baseId, stage: 'clay', partId: 'fin'}
  );
  await savePolicy(refineFolder, branchRun, s90);

  const strippedBranchId = randomUUID();
  await fs.mkdir(path.join(branchDir, strippedBranchId), {recursive: true});
  await fs.writeFile(path.join(branchDir, strippedBranchId, 'receipt.json'), JSON.stringify({
    id: strippedBranchId, stage: 'clay', partId: 'fin', score: 97, createdBy: branchRun, createdAt: new Date().toISOString(),
  }));
  const strippedBranchRec = JSON.parse(await fs.readFile(path.join(branchDir, strippedBranchId, 'receipt.json'), 'utf8'));

  const qBranch = await resolveQuality(branchDir, strippedBranchRec, s90);
  assert.equal(qBranch.passed, false);
  assert.equal(qBranch.corruptAudit, true);
  assert.equal(qBranch.effectiveScore, null);
  const trBranch = await readAgentTrace(branchDir, s90);
  const stBranch = await agentCommand(branchDir, branchRun, 'status');
  assert.equal(trBranch.steps.find(s => s.id === strippedBranchId)?.score, null);
  assert.equal(stBranch.versions.find(v => v.id === strippedBranchId)?.score, null);
  const budgetBranch = await stageBudget(branchDir, branchRun, 'clay', 'fin', s90);
  assert.equal(budgetBranch.attempt, 1);
  assert.equal(budgetBranch.bestId, undefined);
  assert.equal(budgetBranch.bestScore, null);

  // 2) REG-P2-02: Shared-ancestor diamond DAG MUST enforce MAX_LINEAGE_NODES (256 passes, 257 & 258 reject)
  //    identically in BOTH `[longParent, shortParent]` AND `[shortParent, longParent]` parent orders!
  const sharedRoot = await tempDir(t);
  const sharedProjectPath = path.join(sharedRoot, 'r18-diamond.mgem');
  const tplProject = createNewProject({preset: 'standard_split'});
  tplProject.nodeGraph.nodes.push(createNode('agent_settings', 0, 0, {parts: 2}));
  const tplFiles = new Map();
  const tplSrc = tplProject.nodeGraph.nodes.find(n => n.type === 'source_image');
  tplSrc.data.image = await registerGraphDocument(tplProject, tplFiles, 'source.png', img, tplSrc.id);
  const tplBytes = (await packProject(tplProject, tplFiles)).bytes;
  await fs.writeFile(sharedProjectPath, tplBytes);
  const seedRun = await createBlenderRun({
    projectPath: sharedProjectPath, projectDir: sharedRoot, appRoot: process.cwd(), userMessage: 'build', locale: 'en', assertCurrent() {},
  });
  const wsDir = seedRun.env.MORPHOGEM_AGENT_DIR;
  await fs.writeFile(path.join(wsDir, 'img.png'), img);
  const buildSeen = new Map();
  const tplBom = await recordArtifact(wsDir, seedRun.run, {
    stage: 'bom',
    parts: [
      {id: 'wing_l', name: 'Left Wing'},
      {id: 'wing_r', name: 'Right Wing', mirrorOf: 'wing_l'},
    ],
  }, {seen: buildSeen});
  const sharedTailChain = [tplBom]; // index 0 -> length 1 (`tplBom`), index k -> length k + 1
  for (let i = 1; i < 247; i++) {
    const nextWv = await recordArtifact(wsDir, seedRun.run, {
      stage: 'whole_views', images: {front: 'img.png'},
    }, {parent: sharedTailChain[i - 1].id, baseDir: wsDir, seen: buildSeen});
    sharedTailChain.push(nextWv);
  }

  for (const longestLen of [256, 257, 258]) {
    for (const order of ['long_first', 'short_first']) {
      await fs.writeFile(sharedProjectPath, tplBytes);
      const blRun = await createBlenderRun({
        projectPath: sharedProjectPath, projectDir: sharedRoot, appRoot: process.cwd(), userMessage: 'build', locale: 'en', assertCurrent() {},
      });
      const rId = blRun.run;

      // Shared tail of `sharedLen` nodes (`sharedTailChain[sharedLen - 1]` down to `tplBom`).
      // Long path: `root` (1) -> `longChain` (10 nodes) -> `sharedHead` (`sharedLen` nodes) => total = 11 + sharedLen = longestLen!
      // Short path: `root` (1) -> `shortNode` (1) -> `sharedHead` (`sharedLen` nodes) => total = 2 + sharedLen!
      const sharedLen = longestLen - 11;
      const sharedHead = sharedTailChain[sharedLen - 1];

      const shortNode = await recordArtifact(wsDir, rId, {
        stage: 'whole_views', images: {front: 'img.png'},
      }, {parent: sharedHead.id, baseDir: wsDir, seen: buildSeen});

      let curLong = sharedHead;
      for (let i = 0; i < 10; i++) {
        curLong = await recordArtifact(wsDir, rId, {
          stage: 'whole_views', images: {front: 'img.png'},
        }, {parent: curLong.id, baseDir: wsDir, seen: buildSeen});
      }
      const longNode = curLong;

      const orderedParents = order === 'long_first' ? [longNode.id, shortNode.id] : [shortNode.id, longNode.id];
      const diamondWv = await recordArtifact(wsDir, rId, {
        stage: 'whole_views', images: {front: 'img.png'}, parents: orderedParents,
      }, {parent: orderedParents[0], baseDir: wsDir, seen: buildSeen});

      const writeWsMesh = async (id, extra) => {
        const f = path.join(wsDir, id);
        await fs.mkdir(f, {recursive: true});
        await fs.writeFile(path.join(f, 'model.fbx'), mesh);
        await fs.writeFile(path.join(f, 'build.py'), script);
        const rec = {
          id, faces: 6, sha256: hash(mesh), fingerprint: hash(id), resources: {'build.py': hash(script)},
          qualityProtocol: 2, evidenceHashes: {}, createdBy: rId, createdAt: new Date().toISOString(), ...extra,
        };
        await fs.writeFile(path.join(f, 'receipt.json'), JSON.stringify(rec));
        return rec;
      };

      // Seed a downstream `wing_l` clay under `diamondWv` so `resolveRoute` reaches `resolveUpstreamBomForRoute(wsDir, diamondWv)`!
      await writeWsMesh(randomUUID(), {
        stage: 'clay', partId: 'wing_l', partName: 'Left Wing', parent: diamondWv.id, score: 95,
      });
      const routeSpec = {checkpointId: diamondWv.id, partId: 'wing_l', sequence: ['whole_views', 'clay']};
      if (longestLen <= 256) {
        await resolveRoute(wsDir, routeSpec, diamondWv);
        assert.equal(routeSpec.partId, 'wing_l');
      } else {
        await assert.rejects(
          resolveRoute(wsDir, routeSpec, diamondWv),
          /Invalid BOM checkpoint/,
          `resolveRoute must reject longestLen=${longestLen} (${order})`
        );
      }

      // Now test `findSingleLineageBom`, `resolveQuality`, `qualityIssue`, and `finishTurn` on a mirror checkpoint
      // whose two 2D parents are `orderedParents` (`total length from mirrorClay to tplBom = longestLen`)!
      const primaryClay = await writeWsMesh(randomUUID(), {
        stage: 'clay', partId: 'wing_l', partName: 'Left Wing', parent: tplBom.id, score: 95,
      });
      const mirrorClay = await writeWsMesh(randomUUID(), {
        stage: 'clay', partId: 'wing_r', partName: 'Right Wing',
        parent: orderedParents[0],
        parents: [...orderedParents, primaryClay.id],
        mirroredFrom: primaryClay.id,
        score: 95,
      });
      const bomRes = await findSingleLineageBom(wsDir, mirrorClay, {excludeId: primaryClay.id, requireSigned: true});
      const asm = await writeWsMesh(randomUUID(), {
        stage: 'assembly', parent: primaryClay.id,
        components: [
          {id: primaryClay.id, partId: 'wing_l', partName: 'Left Wing'},
          {id: mirrorClay.id, partId: 'wing_r', partName: 'Right Wing'},
        ],
        score: 95,
      });
      await agentCommand(wsDir, rId, 'select', asm.id);
      if (longestLen <= 256) {
        const fin = await agentCommand(wsDir, rId, 'final');
        const {result: resTurn, publish} = await observeDelivery(blRun, sharedProjectPath);
        assert.equal(bomRes.ok, true, `findSingleLineageBom must pass 256 (${order})`);
        assert.equal(bomRes.bom?.id, tplBom.id);
        assert.equal((await resolveQuality(wsDir, mirrorClay, s90)).passed, true);
        assert.equal(await resolveQuality(wsDir, fin, s90), null);
        assert.equal(await qualityIssue(wsDir, fin, s90), null);
        assert.equal(resTurn.deliverable, true, `finishTurn must deliver 256 (${order})`);
        await publish();
        const {project: outP} = await unpackProject(await fs.readFile(sharedProjectPath));
        const cands = outP.nodeGraph.nodes.find(n => n.data?.agentAsset)?.data.candidates || [];
        assert.equal(cands.length, 1);
      } else {
        await assert.rejects(
          agentCommand(wsDir, rId, 'final'),
          /损坏|Corrupted/,
          `agentCommand final must reject ${longestLen} (${order})`
        );
        const fin = await writeWsMesh(randomUUID(), {
          stage: 'final', parent: asm.id, parents: [asm.id], components: asm.components, score: 95,
        });
        await fs.writeFile(path.join(wsDir, 'selected.json'), JSON.stringify({
          id: fin.id, run: rId, stage: 'final', fingerprint: fin.fingerprint,
        }));
        const resTurn = await blRun.finishTurn();
        const {project: outP} = await unpackProject(await fs.readFile(sharedProjectPath));
        const cands = outP.nodeGraph.nodes.find(n => n.data?.agentAsset)?.data.candidates || [];
        assert.equal(bomRes.ok, false, `findSingleLineageBom must reject ${longestLen} (${order})`);
        assert.equal((await resolveQuality(wsDir, mirrorClay, s90)).passed, false);
        assert.equal((await resolveQuality(wsDir, fin, s90)).passed, false);
        assert.ok(await qualityIssue(wsDir, fin, s90), `qualityIssue must reject ${longestLen} (${order})`);
        assert.equal(resTurn.deliverable, false, `finishTurn must reject ${longestLen} (${order})`);
        assert.equal(cands.length, 0);
      }
    }
  }
});

test('review #19 regressions: strict refine-<run>/quality-<run>.json run-ID & regular-file binding (P2-01), revised-BOM ancestor depth in resolveRoute (P2-02), and cumulative final+model 256/257/258 depth parity across quality/Trace/status/finishTurn (P2-03)', async t => {
  const {findSingleLineageBom, savePolicy} = await import('../scripts/agent-quality.mjs');
  const {recordArtifact} = await import('../scripts/agent-artifacts.mjs');
  const {resolveRoute} = await import('../scripts/agent-route.mjs');
  const {agentCommand} = await import('../scripts/blender-agent.mjs');
  const {readAgentTrace} = await import('../server/server-agent-trace.mjs');
  const {createBlenderRun} = await import('../server/server-blender-agent.mjs');
  const {createNewProject, packProject, unpackProject} = await import('../public/mgem-project.mjs');
  const {registerGraphDocument} = await import('../public/node-graph.mjs');
  const {encodeRgbaPng} = await import('../scripts/mask-and-ratio-guides.mjs');
  const {createHash} = await import('node:crypto');
  const hash = b => createHash('sha256').update(b).digest('hex');

  const img = encodeRgbaPng(16, 16, new Uint8Array(16 * 16 * 4).fill(220));
  const s90 = modelSettings({clayThreshold: 90, coloringThreshold: 90, materialThreshold: 90});
  const mesh = Buffer.alloc(80);
  mesh.write('Kaydara FBX Binary  \0');
  mesh.writeUInt32LE(7400, 23);
  const script = '# r19';

  // 1) P2-01: Misplaced `refine-A/quality-B.json` OR directory named `quality-B.json` MUST NOT taint legacy lightweight run B!
  const legDir = await tempDir(t);
  const runA = randomUUID();
  const runB = randomUUID();
  const legRecId = randomUUID();
  await fs.mkdir(path.join(legDir, legRecId), {recursive: true});
  const legRec = {
    id: legRecId, stage: 'clay', partId: 'fin', score: 92, createdBy: runB, createdAt: new Date().toISOString(),
  };
  await fs.writeFile(path.join(legDir, legRecId, 'receipt.json'), JSON.stringify(legRec));

  const {prepareBranch} = await import('../scripts/agent-refinement.mjs');
  await prepareBranch(
    legDir,
    runB,
    {checkpointId: legRecId, partId: 'fin', sequence: ['clay', 'coloring']},
    {id: legRecId, stage: 'clay', partId: 'fin'}
  );
  // Unrelated branch A has both its own valid policy AND a misplaced policy file named after runB + directories masquerading as policy files!
  await fs.mkdir(path.join(legDir, `refine-${runA}`), {recursive: true});
  await savePolicy(path.join(legDir, `refine-${runA}`), runB, s90);
  await savePolicy(path.join(legDir, `refine-${runA}`), runA, s90);
  await fs.mkdir(path.join(legDir, `quality-${runB}.json`), {recursive: true});
  await fs.mkdir(path.join(legDir, `refine-${runB}`, `quality-${runB}.json`), {recursive: true});

  assert.equal((await resolveQuality(legDir, legRec, s90)).effectiveScore, 92);
  assert.equal((await readAgentTrace(legDir, s90)).steps.find(s => s.id === legRecId)?.score, 92);
  assert.equal((await agentCommand(legDir, runB, 'status')).versions.find(v => v.id === legRecId)?.score, 92);

  // Once a real regular file `refine-<runB>/quality-<runB>.json` exists, runB becomes formal and rejects no-FBX legRec!
  await fs.rm(path.join(legDir, `refine-${runB}`, `quality-${runB}.json`), {recursive: true, force: true});
  await savePolicy(path.join(legDir, `refine-${runB}`), runB, s90);
  assert.equal((await resolveQuality(legDir, legRec, s90)).effectiveScore, null);
  assert.equal((await readAgentTrace(legDir, s90)).steps.find(s => s.id === legRecId)?.score, null);

  // 2) P2-02: 3 consecutive revised signed BOMs (`bom1 <- bom2 <- bom3`) + `whole_views` chain:
  //    resolveRoute AND findSingleLineageBom MUST agree on 256 (pass) vs 257/258/259 (reject)!
  const bomDir = await tempDir(t);
  const bomRun = randomUUID();
  await fs.writeFile(path.join(bomDir, 'img.png'), img);
  const seen2d = new Map();
  const bom1 = await recordArtifact(bomDir, bomRun, {
    stage: 'bom', parts: [{id: 'wing_l', name: 'Left Wing'}],
  }, {seen: seen2d});
  const bom2 = await recordArtifact(bomDir, bomRun, {
    stage: 'bom', parts: [{id: 'wing_l', name: 'Left Wing v2'}],
  }, {parent: bom1.id, seen: seen2d});
  const bom3 = await recordArtifact(bomDir, bomRun, {
    stage: 'bom', parts: [{id: 'wing_l', name: 'Left Wing v3'}],
  }, {parent: bom2.id, seen: seen2d});

  // `bom3` itself already has depth 3 (`bom3 -> bom2 -> bom1`). Build `whole_views` chain up to total depth 259!
  const wvByTotalDepth = new Map();
  let curWv = bom3;
  for (let totalDepth = 4; totalDepth <= 259; totalDepth++) {
    curWv = await recordArtifact(bomDir, bomRun, {
      stage: 'whole_views', images: {front: 'img.png'},
    }, {parent: curWv.id, baseDir: bomDir, seen: seen2d});
    if (totalDepth >= 256) wvByTotalDepth.set(totalDepth, curWv);
  }
  // Attach one downstream clay child under each tested whole_views head so resolveRoute reaches resolveUpstreamBomForRoute
  for (const [totalDepth, wvHead] of wvByTotalDepth.entries()) {
    const childId = randomUUID();
    const cf = path.join(bomDir, childId);
    await fs.mkdir(cf, {recursive: true});
    await fs.writeFile(path.join(cf, 'model.fbx'), mesh);
    await fs.writeFile(path.join(cf, 'build.py'), script);
    await fs.writeFile(path.join(cf, 'receipt.json'), JSON.stringify({
      id: childId, stage: 'clay', partId: 'wing_l', partName: 'Left Wing v3', parent: wvHead.id,
      faces: 6, sha256: hash(mesh), resources: {'build.py': hash(script)}, score: 95,
      createdBy: bomRun, createdAt: new Date().toISOString(),
    }));
    const singleRes = await findSingleLineageBom(bomDir, wvHead, {requireSigned: true});
    const spec = {checkpointId: wvHead.id, partId: 'wing_l', sequence: ['whole_views', 'clay']};
    if (totalDepth <= 256) {
      assert.equal(singleRes.ok, true, `findSingleLineageBom must pass totalDepth=${totalDepth}`);
      await resolveRoute(bomDir, spec, wvHead);
      assert.equal(spec.partId, 'wing_l');
    } else {
      assert.equal(singleRes.ok, false, `findSingleLineageBom must reject totalDepth=${totalDepth}`);
      await assert.rejects(
        resolveRoute(bomDir, spec, wvHead),
        /Invalid BOM checkpoint/,
        `resolveRoute must reject totalDepth=${totalDepth}`
      );
    }
  }

  // 3) P2-03: Real CLI `select -> final -> finishTurn()` cumulative depth parity:
  //    - totalDepth 256 (final + 255 model nodes): resolveQuality passed, Trace/status=95, finishTurn delivers!
  //    - totalDepth 257 (final + 256 model nodes): CLI `final` creates 257th node (or even if created), resolveQuality=failClosed,
  //      Trace/status=null, qualityIssue rejects, and finishTurn pauses without publishing!
  //    - totalDepth 258 (final on 257 model nodes): CLI `final` itself rejects!
  const projDir = await tempDir(t);
  const projectPath = path.join(projDir, 'r19-depth.mgem');
  const project = createNewProject({preset: 'blender_mcp_auto_pipeline'});
  const files = new Map();
  const srcNode = project.nodeGraph.nodes.find(n => n.type === 'source_image');
  srcNode.data.image = await registerGraphDocument(project, files, 'source.png', img, srcNode.id);
  const baseBytes = (await packProject(project, files)).bytes;
  await fs.writeFile(projectPath, baseBytes);

  const seedRun = await createBlenderRun({
    projectPath, projectDir: projDir, appRoot: process.cwd(), userMessage: 'build', locale: 'en', assertCurrent() {},
  });
  const wsDir = seedRun.env.MORPHOGEM_AGENT_DIR;
  const writeModel = async (id, extra) => {
    const f = path.join(wsDir, id);
    await fs.mkdir(f, {recursive: true});
    await fs.writeFile(path.join(f, 'model.fbx'), mesh);
    await fs.writeFile(path.join(f, 'build.py'), script);
    const rec = {
      id, faces: 6, sha256: hash(mesh), fingerprint: hash(id), resources: {'build.py': hash(script)},
      qualityProtocol: 2, evidenceHashes: {}, createdBy: seedRun.run, createdAt: new Date().toISOString(), ...extra,
    };
    await fs.writeFile(path.join(f, 'receipt.json'), JSON.stringify(rec));
    return rec;
  };

  // Build clay (node 1) + coloring chain up to 256 nodes + material heads at model chain lengths 255, 256, 257
  const rootClay = await writeModel(randomUUID(), {stage: 'clay', partId: '', score: 95});
  const colorChain = [rootClay]; // colorChain[0] has length 1 (`clay`); colorChain[k] has length k + 1
  for (let i = 1; i <= 255; i++) {
    const col = await writeModel(randomUUID(), {
      stage: 'coloring', partId: '', parent: colorChain[i - 1].id, score: 95,
    });
    colorChain.push(col);
  }
  // Material head with model-chain length = 255 (so adding `final` => totalDepth = 256!)
  const mat255 = await writeModel(randomUUID(), {stage: 'material', partId: '', parent: colorChain[253].id, score: 95});
  // Material head with model-chain length = 256 (passes on its own at 256, so CLI `final` creates totalDepth = 257!)
  const mat256 = await writeModel(randomUUID(), {stage: 'material', partId: '', parent: colorChain[254].id, score: 95});
  // Material head with model-chain length = 257 (already > 256, so CLI `final` rejects immediately!)
  const mat257 = await writeModel(randomUUID(), {stage: 'material', partId: '', parent: colorChain[255].id, score: 95});

  // Case 256 (final + 255 = 256): passes everything and publishes!
  await fs.writeFile(projectPath, baseBytes);
  const run256 = await createBlenderRun({
    projectPath, projectDir: projDir, appRoot: process.cwd(), userMessage: 'build', locale: 'en', assertCurrent() {},
  });
  await agentCommand(wsDir, run256.run, 'select', mat255.id);
  const fin256 = await agentCommand(wsDir, run256.run, 'final');
  assert.equal((await resolveQuality(wsDir, fin256, s90)).passed, true);
  assert.equal(await qualityIssue(wsDir, fin256, s90), null);
  assert.equal((await readAgentTrace(wsDir, s90)).steps.find(s => s.id === fin256.id)?.score, 95);
  assert.equal((await agentCommand(wsDir, run256.run, 'status')).versions.find(v => v.id === fin256.id)?.score, 95);
  const {result: res256, publish} = await observeDelivery(run256, projectPath);
  assert.equal(res256.deliverable, true);
  await publish();

  // Case 257 (final + 256 = 257): mat256 itself is 256 (valid), while adding final (257) is rejected by CLI `final`
  // AND any on-disk 257-deep `fin257` clears score to null in resolveQuality/Trace/status and pauses finishTurn!
  assert.equal((await resolveQuality(wsDir, mat256, s90)).passed, true);
  await fs.writeFile(projectPath, baseBytes);
  const run257 = await createBlenderRun({
    projectPath, projectDir: projDir, appRoot: process.cwd(), userMessage: 'build', locale: 'en', assertCurrent() {},
  });
  await agentCommand(wsDir, run257.run, 'select', mat256.id);
  await assert.rejects(agentCommand(wsDir, run257.run, 'final'), /损坏|Corrupted/);
  const fin257 = await writeModel(randomUUID(), {
    stage: 'final', partId: '', parent: mat256.id, parents: [mat256.id], createdBy: run257.run, score: 95,
  });
  await fs.writeFile(path.join(wsDir, 'selected.json'), JSON.stringify({
    id: fin257.id, run: run257.run, stage: 'final', fingerprint: fin257.fingerprint,
  }));
  const q257 = await resolveQuality(wsDir, fin257, s90);
  assert.equal(q257.passed, false);
  assert.equal(q257.effectiveScore, null);
  assert.ok(await qualityIssue(wsDir, fin257, s90));
  assert.equal((await readAgentTrace(wsDir, s90)).steps.find(s => s.id === fin257.id)?.score, null);
  assert.equal((await agentCommand(wsDir, run257.run, 'status')).versions.find(v => v.id === fin257.id)?.score, null);
  const res257 = await run257.finishTurn();
  assert.equal(res257.deliverable, false);
  assert.equal(res257.action, 'pause');
  const {project: out257} = await unpackProject(await fs.readFile(projectPath));
  assert.equal((out257.nodeGraph.nodes.find(n => n.data?.agentAsset)?.data.candidates || []).length, 0);

  // Case 258 (final on mat257): CLI `final` itself rejects!
  await agentCommand(wsDir, run257.run, 'select', mat257.id);
  await assert.rejects(agentCommand(wsDir, run257.run, 'final'), /损坏|Corrupted/);
});

test('review #20 regressions: CLI status rejects symlink/junction branch policy directories matching Trace (P2-01-R) and policy-independent CLI final/assemble/coloring depth reservation (P2-03-R)', async t => {
  const {beforeBuild, readPolicy, savePolicy} = await import('../scripts/agent-quality.mjs');
  const {prepareBranch} = await import('../scripts/agent-refinement.mjs');
  const {agentCommand} = await import('../scripts/blender-agent.mjs');
  const {readAgentTrace} = await import('../server/server-agent-trace.mjs');
  const {createHash} = await import('node:crypto');
  const hash = b => createHash('sha256').update(b).digest('hex');

  const mesh = Buffer.alloc(80);
  mesh.write('Kaydara FBX Binary  \0');
  mesh.writeUInt32LE(7400, 23);
  const script = '# r20';

  // 1) P2-01-R: clay=80, coloring=95, branch policy threshold=75, default threshold=90.
  //    Normal branch folder -> Trace=95, CLI status=95;
  //    Linked branch folder (junction/symlink) -> Trace=null AND CLI status=null (and readPolicy=null)!
  const root1 = await tempDir(t);
  const ws1 = path.join(root1, 'workspace');
  const extBranch = path.join(root1, 'external-branch');
  await fs.mkdir(ws1, {recursive: true});
  await fs.mkdir(extBranch, {recursive: true});
  const branchCreator = randomUUID();
  const observerRun = randomUUID();
  const s75 = modelSettings({clayThreshold: 75, coloringThreshold: 75, materialThreshold: 75});

  const write1 = async (id, extra) => {
    const f = path.join(ws1, id);
    await fs.mkdir(f, {recursive: true});
    await fs.writeFile(path.join(f, 'model.fbx'), mesh);
    await fs.writeFile(path.join(f, 'build.py'), script);
    const rec = {
      id, faces: 6, sha256: hash(mesh), fingerprint: hash(id), resources: {'build.py': hash(script)},
      qualityProtocol: 2, evidenceHashes: {}, createdBy: branchCreator, createdAt: new Date().toISOString(), ...extra,
    };
    await fs.writeFile(path.join(f, 'receipt.json'), JSON.stringify(rec));
    return rec;
  };
  const clay80 = await write1(randomUUID(), {stage: 'clay', partId: 'fin', partName: 'Fin', score: 80});
  const color95 = await write1(randomUUID(), {stage: 'coloring', partId: 'fin', partName: 'Fin', parent: clay80.id, score: 95});

  // Row 1: Real normal branch folder `refine-<branchCreator>` with policy 75 -> both Trace and CLI status score 95!
  const {folder: realBranchDir} = await prepareBranch(
    ws1,
    branchCreator,
    {checkpointId: clay80.id, partId: 'fin', sequence: ['clay', 'coloring']},
    clay80
  );
  await savePolicy(realBranchDir, branchCreator, s75);
  assert.equal((await readAgentTrace(ws1)).steps.find(s => s.id === color95.id)?.score, 95);
  assert.equal((await agentCommand(ws1, observerRun, 'status')).versions.find(v => v.id === color95.id)?.score, 95);

  // Row 2: Replace `refine-<branchCreator>` with a directory junction / symlink pointing to `extBranch` holding `quality-<branchCreator>.json`!
  await savePolicy(extBranch, branchCreator, s75);
  await fs.rm(realBranchDir, {recursive: true, force: true});
  await fs.symlink(extBranch, realBranchDir, 'junction');
  assert.equal(await readPolicy(realBranchDir, branchCreator), null);
  assert.equal((await readAgentTrace(ws1)).steps.find(s => s.id === color95.id)?.score, null);
  assert.equal((await agentCommand(ws1, observerRun, 'status')).versions.find(v => v.id === color95.id)?.score, null);

  // 2) P2-03-R:
  //    (A) Policy-free CLI `final` allows 256 (final + 255) and REJECTS 257 & 258 without creating orphan checkpoints!
  //    (B) Policy-enabled AND policy-free CLI `assemble` pre-check (and `beforeBuild`) reserves 1 slot so 257 is rejected before Blender!
  const ws2 = await tempDir(t);
  const runNoPolicy = randomUUID();
  const write2 = async (id, extra) => {
    const f = path.join(ws2, id);
    await fs.mkdir(f, {recursive: true});
    await fs.writeFile(path.join(f, 'model.fbx'), mesh);
    await fs.writeFile(path.join(f, 'build.py'), script);
    const rec = {
      id, faces: 6, sha256: hash(mesh), fingerprint: hash(id), resources: {'build.py': hash(script)},
      qualityProtocol: 2, evidenceHashes: {}, createdBy: runNoPolicy, createdAt: new Date().toISOString(), ...extra,
    };
    await fs.writeFile(path.join(f, 'receipt.json'), JSON.stringify(rec));
    return rec;
  };
  const cRoot = await write2(randomUUID(), {stage: 'clay', partId: 'p1', partName: 'P1', score: 95});
  const cNodes = [cRoot]; // cNodes[0] = depth 1; cNodes[k] = depth k + 1
  for (let i = 1; i <= 255; i++) {
    cNodes.push(await write2(randomUUID(), {
      stage: 'coloring', partId: 'p1', partName: 'P1', parent: cNodes[i - 1].id, score: 95,
    }));
  }
  const m255 = await write2(randomUUID(), {stage: 'material', partId: 'p1', partName: 'P1', parent: cNodes[253].id, score: 95}); // depth 255
  const m256 = await write2(randomUUID(), {stage: 'material', partId: 'p1', partName: 'P1', parent: cNodes[254].id, score: 95}); // depth 256
  const m257 = await write2(randomUUID(), {stage: 'material', partId: 'p1', partName: 'P1', parent: cNodes[255].id, score: 95}); // depth 257

  // (A) Policy-free CLI `final`: 256 succeeds; 257 and 258 reject!
  await agentCommand(ws2, runNoPolicy, 'select', m255.id);
  const finNoPol256 = await agentCommand(ws2, runNoPolicy, 'final');
  assert.equal(finNoPol256.stage, 'final');

  await agentCommand(ws2, runNoPolicy, 'select', m256.id);
  await assert.rejects(agentCommand(ws2, runNoPolicy, 'final'), /损坏|Corrupted/);

  await agentCommand(ws2, runNoPolicy, 'select', m257.id);
  await assert.rejects(agentCommand(ws2, runNoPolicy, 'final'), /损坏|Corrupted/);

  // (B1) `beforeBuild` on 256-deep `m256` rejects adding a 257th `material` revision, while 255-deep `m255` allows 256th!
  const s90 = modelSettings();
  assert.equal((await beforeBuild(ws2, runNoPolicy, 'material', 'p1', m255, s90, 'material')).target, 90);
  await assert.rejects(beforeBuild(ws2, runNoPolicy, 'material', 'p1', m256, s90, 'material'), /损坏|Corrupted/);

  // Clear the deliberately invalid 257-deep selection before resolving assembly views.
  await agentCommand(ws2, runNoPolicy, 'select', m255.id);
  // (B2) CLI `assemble` on 256-deep component `m256` (which would create 257-deep assembly) rejects BEFORE running Blender
  //      both WITH policy and WITHOUT policy, and leaves no orphan temp UUID directory behind!
  const fakeBlenderDir = await tempDir(t);
  const fakeBlender = path.join(fakeBlenderDir, process.platform === 'win32' ? 'blender.exe' : 'blender');
  await fs.writeFile(fakeBlender, process.platform === 'win32' ? 'MZ-not-a-valid-pe-stub' : '#!/bin/sh\nexit 99\n');
  if (process.platform !== 'win32') await fs.chmod(fakeBlender, 0o755);
  const prevBlenderEnv = process.env.BLENDER;
  await installShimPython(fakeBlender);
  process.env.BLENDER = fakeBlender;
  t.after(() => {
    if (prevBlenderEnv === undefined) delete process.env.BLENDER;
    else process.env.BLENDER = prevBlenderEnv;
  });

  const nonLockEntries = async d => (await fs.readdir(d)).filter(n => !/^\.(?:lock-|mglk-)/.test(n)).sort();
  await fs.writeFile(path.join(ws2, 'join-257.json'), JSON.stringify({parts: [{id: m256.id, position: [0, 0, 0]}]}));
  const entriesBefore = await nonLockEntries(ws2);
  // Without policy: must reject with Corrupted (NOT fake-blender spawn/exit error!) and clean up temp UUID folder!
  await assert.rejects(agentCommand(ws2, runNoPolicy, 'assemble', 'join-257.json'), /损坏|Corrupted/);
  assert.deepEqual(await nonLockEntries(ws2), entriesBefore);

  // With policy: must ALSO reject with Corrupted (NOT fake-blender spawn/exit error!) and clean up temp UUID folder!
  const runWithPolicy = randomUUID();
  await savePolicy(ws2, runWithPolicy, s90);
  const entriesBeforePol = await nonLockEntries(ws2);
  await assert.rejects(agentCommand(ws2, runWithPolicy, 'assemble', 'join-257.json'), /损坏|Corrupted/);
  assert.deepEqual(await nonLockEntries(ws2), entriesBeforePol);

  // Whereas 255-deep `m255` (+ assembly = 256) passes the depth precheck and reaches fake-blender execution!
  await fs.writeFile(path.join(ws2, 'join-256.json'), JSON.stringify({parts: [{id: m255.id, position: [0, 0, 0]}]}));
  await assert.rejects(
    agentCommand(ws2, runWithPolicy, 'assemble', 'join-256.json'),
    err => !/损坏|Corrupted|Configure Blender/i.test(err.message)
  );
});

test('review #21 regressions: low-score component never masks sibling structural/depth corruption in policy-free assemble/final (P2-01), policy-free material enforces coloring prerequisite (P2-02), and async select/copy failures roll back checkpoint folders without burning stageBudget (P2-03)', async t => {
  const {agentCommand} = await import('../scripts/blender-agent.mjs');
  const {createHash} = await import('node:crypto');
  const hash = b => createHash('sha256').update(b).digest('hex');

  const mesh = Buffer.alloc(80);
  mesh.write('Kaydara FBX Binary  \0');
  mesh.writeUInt32LE(7400, 23);
  const script = '# r21';

  const fakeBlenderDir = await tempDir(t);
  const fakeBlender = path.join(fakeBlenderDir, process.platform === 'win32' ? 'blender.exe' : 'blender');
  await fs.writeFile(fakeBlender, process.platform === 'win32' ? 'MZ-not-a-valid-pe-stub' : '#!/bin/sh\nexit 99\n');
  if (process.platform !== 'win32') await fs.chmod(fakeBlender, 0o755);
  const prevBlenderEnv = process.env.BLENDER;
  await installShimPython(fakeBlender);
  process.env.BLENDER = fakeBlender;
  t.after(() => {
    if (prevBlenderEnv === undefined) delete process.env.BLENDER;
    else process.env.BLENDER = prevBlenderEnv;
  });

  const ws = await tempDir(t);
  const run = randomUUID(); // NO policy file saved for `run`!
  const writeMesh = async (id, extra) => {
    const f = path.join(ws, id);
    await fs.mkdir(f, {recursive: true});
    await fs.writeFile(path.join(f, 'model.fbx'), mesh);
    await fs.writeFile(path.join(f, 'build.py'), script);
    const rec = {
      id, faces: 6, sha256: hash(mesh), fingerprint: hash(id), resources: {'build.py': hash(script)},
      qualityProtocol: 2, evidenceHashes: {}, createdBy: run, createdAt: new Date().toISOString(), ...extra,
    };
    await fs.writeFile(path.join(f, 'receipt.json'), JSON.stringify(rec));
    return rec;
  };

  // 1) P2-01: Policy-free `assemble` & `final` with `[lowScoreComp, corruptOrOverDepthComp]` MUST reject regardless of component order!
  const lowScorePartA = await writeMesh(randomUUID(), {stage: 'clay', partId: 'part_a', partName: 'Part A', score: 42});
  const rootB = await writeMesh(randomUUID(), {stage: 'clay', partId: 'part_b', partName: 'Part B', score: 95});
  const bChain = [rootB]; // bChain[0] = depth 1; bChain[k] = depth k + 1
  for (let i = 1; i <= 254; i++) {
    bChain.push(await writeMesh(randomUUID(), {
      stage: 'coloring', partId: 'part_b', partName: 'Part B', parent: bChain[i - 1].id, score: 95,
    }));
  }
  const partB255 = await writeMesh(randomUUID(), {stage: 'material', partId: 'part_b', partName: 'Part B', parent: bChain[253].id, score: 95}); // depth 255
  const partB256 = await writeMesh(randomUUID(), {stage: 'material', partId: 'part_b', partName: 'Part B', parent: bChain[254].id, score: 95}); // depth 256
  const partBTampered = await writeMesh(randomUUID(), {stage: 'clay', partId: 'part_b', partName: 'Part B', score: 95});
  await fs.writeFile(path.join(ws, partBTampered.id, 'build.py'), '# tampered-after-receipt');

  // 1a) Policy-free `assemble [lowScorePartA, partB256]` AND `[partB256, lowScorePartA]` MUST both reject with Corrupted!
  for (const [idx, pair] of [[[lowScorePartA.id, partB256.id], [partB256.id, lowScorePartA.id]].entries()][0] ? [[0, [lowScorePartA.id, partB256.id]], [1, [partB256.id, lowScorePartA.id]]] : []) {
    const jf = `join-order-${idx}.json`;
    await fs.writeFile(path.join(ws, jf), JSON.stringify({parts: pair.map(id => ({id, position: [0, 0, 0]}))}));
    await assert.rejects(agentCommand(ws, run, 'assemble', jf), /损坏|Corrupted/);
  }

  // 1b) Policy-free `final` on `assembly [lowScorePartA, partB255]` (final + assembly + 255 = 257) AND `assembly [lowScorePartA, partBTampered]` MUST reject!
  const asmWith255 = await writeMesh(randomUUID(), {
    stage: 'assembly', parent: lowScorePartA.id,
    components: [
      {id: lowScorePartA.id, partId: 'part_a', partName: 'Part A'},
      {id: partB255.id, partId: 'part_b', partName: 'Part B'},
    ],
    score: 95,
  });
  await agentCommand(ws, run, 'select', asmWith255.id);
  await assert.rejects(agentCommand(ws, run, 'final'), /损坏|Corrupted/);

  const asmWithTampered = await writeMesh(randomUUID(), {
    stage: 'assembly', parent: lowScorePartA.id,
    components: [
      {id: lowScorePartA.id, partId: 'part_a', partName: 'Part A'},
      {id: partBTampered.id, partId: 'part_b', partName: 'Part B'},
    ],
    score: 95,
  });
  await agentCommand(ws, run, 'select', asmWithTampered.id);
  await assert.rejects(agentCommand(ws, run, 'final'), /损坏|Corrupted/);

  // 2) P2-02: Policy-free `material` on whole-model `clay` OR `assembly` MUST reject with `first complete coloring`!
  const wholeClayOk = await writeMesh(randomUUID(), {stage: 'clay', partId: '', score: 95});
  await agentCommand(ws, run, 'select', wholeClayOk.id);
  await assert.rejects(agentCommand(ws, run, 'material'), /first complete coloring/);
  await assert.rejects(agentCommand(ws, run, 'build', 'material'), /first complete coloring/);

  const partBOk = await writeMesh(randomUUID(), {stage: 'clay', partId: 'part_b', partName: 'Part B', score: 95});
  const validAsm = await writeMesh(randomUUID(), {
    stage: 'assembly', parent: lowScorePartA.id,
    components: [
      {id: lowScorePartA.id, partId: 'part_a', partName: 'Part A'},
      {id: partBOk.id, partId: 'part_b', partName: 'Part B'},
    ],
    score: 95,
  });
  await agentCommand(ws, run, 'select', validAsm.id);
  await assert.rejects(agentCommand(ws, run, 'material'), /first complete coloring/);
  await assert.rejects(agentCommand(ws, run, 'build', 'material'), /first complete coloring/);

  // 3) P2-03: Failure during `final` copy OR `select()` (`selected.json` write failure) MUST clean up the newly created UUID directory
  //    so zero orphan checkpoint or receipt remains and `stageBudget.attempt` stays 0!
  const cleanDir = await tempDir(t);
  const cleanRun = randomUUID();
  const s90 = modelSettings();
  const seedClay = await (async () => {
    const id = randomUUID();
    const f = path.join(cleanDir, id);
    await fs.mkdir(f, {recursive: true});
    await fs.writeFile(path.join(f, 'model.fbx'), mesh);
    await fs.writeFile(path.join(f, 'build.py'), script);
    const rec = {
      id, stage: 'clay', partId: '', faces: 6, sha256: hash(mesh), fingerprint: hash(id),
      resources: {'build.py': hash(script)}, score: 95, createdBy: randomUUID(), createdAt: new Date().toISOString(),
    };
    await fs.writeFile(path.join(f, 'receipt.json'), JSON.stringify(rec));
    return rec;
  })();
  const nonLockClean = async () => (await fs.readdir(cleanDir)).filter(n => !/^\.(?:lock-|mglk-)/.test(n)).sort();
  await agentCommand(cleanDir, cleanRun, 'select', seedClay.id);
  const baselineEntries = await nonLockClean();

  // 3a) Simulate ENOSPC during `final` copy of `build.py` -> new final UUID folder MUST be deleted!
  const origCopyFile = fs.copyFile.bind(fs);
  let failCopyOnce = true;
  const copyMock = t.mock.method(fs, 'copyFile', async (src, dest, ...rest) => {
    if (failCopyOnce && typeof dest === 'string' && dest.endsWith('build.py') && !dest.includes(seedClay.id)) {
      failCopyOnce = false;
      const err = new Error('ENOSPC: no space left on device');
      err.code = 'ENOSPC';
      throw err;
    }
    return origCopyFile(src, dest, ...rest);
  });
  await assert.rejects(agentCommand(cleanDir, cleanRun, 'final'), /ENOSPC/);
  copyMock.mock.restore();
  assert.deepEqual(await nonLockClean(), baselineEntries);

  // 3b) Simulate failure writing `selected.json` inside `select()` after `receipt.json` was written (for `final` AND `record`) ->
  //     because `return await select(...)` is inside `try / catch`, the new checkpoint folder MUST be rolled back!
  const origRename = fs.rename.bind(fs);
  let failSelectedOnce = true;
  const renameMock = t.mock.method(fs, 'rename', async (src, dest, ...rest) => {
    if (failSelectedOnce && typeof dest === 'string' && path.basename(dest) === 'selected.json') {
      failSelectedOnce = false;
      const err = new Error('EACCES: selected.json locked');
      err.code = 'EACCES';
      throw err;
    }
    return origRename(src, dest, ...rest);
  });
  await assert.rejects(agentCommand(cleanDir, cleanRun, 'final'), /EACCES/);
  renameMock.mock.restore();
  assert.deepEqual(await nonLockClean(), baselineEntries);
  const finalBudgetAfterRollback = await stageBudget(cleanDir, cleanRun, 'clay', '', s90);
  assert.equal(finalBudgetAfterRollback.attempt, 0);
  assert.equal(finalBudgetAfterRollback.bestId, undefined);
});

test('review #22 regressions: post-assembly build coloring/material script rebuild rejected while FBX material succeeds (P2-02-R), and scoped assemble auto-mirror + material select failures roll back all created UUIDs with zero stageBudget leak (P2-03-R)', async t => {
  const {beforeBuild, savePolicy} = await import('../scripts/agent-quality.mjs');
  const {recordArtifact} = await import('../scripts/agent-artifacts.mjs');
  const {prepareBranch} = await import('../scripts/agent-refinement.mjs');
  const {agentCommand} = await import('../scripts/blender-agent.mjs');
  const {encodeRgbaPng} = await import('../scripts/mask-and-ratio-guides.mjs');
  const {execFile} = await import('node:child_process');
  const {promisify} = await import('node:util');
  const {createHash} = await import('node:crypto');
  const execFileAsync = promisify(execFile);
  const hash = b => createHash('sha256').update(b).digest('hex');

  const png = encodeRgbaPng(16, 16, new Uint8Array(16 * 16 * 4).fill(210));
  const mesh = Buffer.alloc(80);
  mesh.write('Kaydara FBX Binary  \0');
  mesh.writeUInt32LE(7400, 23);
  const script = '# r22';
  const s90 = modelSettings({clayThreshold: 90, coloringThreshold: 90, materialThreshold: 90});

  // Build a real executable `blender.exe` / `blender` shim delegating to a Node driver script so
  // `mirrorPartCheckpoint`, `agent_assembly.py`, and `lookdev_pipeline.py` run end-to-end without real Blender!
  const shimDir = await tempDir(t);
  const stateFile = path.join(shimDir, 'blender-mock-state.json');
  await fs.writeFile(stateFile, JSON.stringify({failAssemble: false}));
  const driverMjs = path.join(shimDir, 'mock-blender-driver.mjs');
  await fs.writeFile(driverMjs, [
    'import fs from "node:fs/promises";',
    'import path from "node:path";',
    `const state = JSON.parse(await fs.readFile(${JSON.stringify(stateFile)}, "utf8"));`,
    `const png = Buffer.from(${JSON.stringify(png.toString('base64'))}, "base64");`,
    ...blenderShimArgs,
    'const fbx = Buffer.alloc(80); fbx.write("Kaydara FBX Binary  \\0"); fbx.writeUInt32LE(7400, 23);',
    'if (pyScript === "agent_mirror_part.py") {',
    '  const outDir = tail[1];',
    '  await fs.writeFile(path.join(outDir, "model.fbx"), fbx);',
    '  await fs.writeFile(path.join(outDir, "mirror.json"), JSON.stringify({faces: 6}));',
    '} else if (pyScript === "agent_assembly.py") {',
    '  if (state.failAssemble) { console.error("Simulated agent_assembly failure"); process.exit(42); }',
    '  const outDir = tail[1];',
    '  await fs.writeFile(path.join(outDir, "model.fbx"), fbx);',
    '  await fs.writeFile(path.join(outDir, "assembly.json"), JSON.stringify({faces: 12, warnings: []}));',
    '} else if (pyScript === "lookdev_pipeline.py") {',
    '  const getOpt = k => { const i = tail.indexOf(k); return i >= 0 ? tail[i + 1] : ""; };',
    '  const outDir = getOpt("--out_dir");',
    '  const outFbx = getOpt("--out_fbx");',
    '  if (outFbx) await fs.writeFile(outFbx, fbx);',
    '  const views = (getOpt("--views") || "front,iso").split(",").filter(Boolean);',
    '  const rendered_views = {};',
    '  for (const v of views) {',
    '    const p = path.join(outDir, `render_${v}.png`);',
    '    await fs.writeFile(p, png);',
    '    rendered_views[v] = p;',
    '  }',
    '  await fs.writeFile(path.join(outDir, "blender_render_manifest.json"), JSON.stringify({rendered_views, projection: null}));',
    '} else if (pyScript === "agent_geometry.py") {',
    '  process.exit(1);', // optional part inspection falls back cleanly
    '}',
  ].join('\n'));

  const fakeBlender = path.join(shimDir, process.platform === 'win32' ? 'blender.exe' : 'blender');
  if (process.platform === 'win32') {
    const csFile = path.join(shimDir, 'BlenderShim.cs');
    await fs.writeFile(csFile, [
      'using System; using System.Diagnostics;',
      'class P { static int Main(string[] a) {',
      '  var psi = new ProcessStartInfo();',
      `  psi.FileName = ${JSON.stringify(process.execPath)};`,
      `  var args = "\\"" + ${JSON.stringify(driverMjs)}.Replace("\\\\", "\\\\\\\\") + "\\"";`,
      '  foreach (var s in a) args += " \\"" + s.Replace("\\"", "\\\\\\"") + "\\"";',
      '  psi.Arguments = args; psi.UseShellExecute = false;',
      '  var p = Process.Start(psi); p.WaitForExit(); return p.ExitCode;',
      '} }',
    ].join('\n'));
    await execFileAsync('C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe', ['/nologo', `/out:${fakeBlender}`, csFile]);
  } else {
    await fs.writeFile(fakeBlender, `#!/bin/sh\nexec "${process.execPath}" "${driverMjs}" "$@"\n`);
    await fs.chmod(fakeBlender, 0o755);
  }
  const prevBlender = process.env.BLENDER;
  await installShimPython(fakeBlender);
  process.env.BLENDER = fakeBlender;
  t.after(() => {
    if (prevBlender === undefined) delete process.env.BLENDER;
    else process.env.BLENDER = prevBlender;
  });

  // 1) P2-02-R: Post-assembly whole-model (`assembly -> coloring` with `components`) MUST reject `build coloring` and
  //    `build material` (both WITH and WITHOUT policy), while allowing `material` (`cmd === 'material'`) with intact `components`!
  const ws1 = await tempDir(t);
  const runNoPol = randomUUID();
  const runPol = randomUUID();
  await savePolicy(ws1, runPol, s90);
  await fs.writeFile(path.join(ws1, 'build.py'), '# draft');
  const write1 = async (id, extra) => {
    const f = path.join(ws1, id);
    await fs.mkdir(f, {recursive: true});
    await fs.writeFile(path.join(f, 'model.fbx'), mesh);
    await fs.writeFile(path.join(f, 'build.py'), script);
    const rec = {
      id, faces: 6, sha256: hash(mesh), fingerprint: hash(id), resources: {'build.py': hash(script)},
      qualityProtocol: 2, evidenceHashes: {}, createdBy: runNoPol, createdAt: new Date().toISOString(), ...extra,
    };
    await fs.writeFile(path.join(f, 'receipt.json'), JSON.stringify(rec));
    return rec;
  };
  const pA = await write1(randomUUID(), {stage: 'clay', partId: 'a', partName: 'A', score: 95});
  const pB = await write1(randomUUID(), {stage: 'clay', partId: 'b', partName: 'B', score: 95});
  const comps1 = [{id: pA.id, partId: 'a', partName: 'A'}, {id: pB.id, partId: 'b', partName: 'B'}];
  const asm1 = await write1(randomUUID(), {stage: 'assembly', parent: pA.id, components: comps1, score: 95});
  const postAsmCol = await write1(randomUUID(), {stage: 'coloring', partId: '', parent: asm1.id, components: comps1, score: 95});

  await assert.rejects(beforeBuild(ws1, runPol, 'coloring', '', postAsmCol, s90, 'build'), /Post-assembly|拼装后整模/);
  await assert.rejects(beforeBuild(ws1, runPol, 'material', '', postAsmCol, s90, 'build'), /Post-assembly|拼装后整模/);

  for (const rTest of [runNoPol, runPol]) {
    await agentCommand(ws1, rTest, 'select', postAsmCol.id);
    await assert.rejects(agentCommand(ws1, rTest, 'build', 'coloring'), /Post-assembly|拼装后整模/);
    await assert.rejects(agentCommand(ws1, rTest, 'build', 'material'), /Post-assembly|拼装后整模/);
  }

  // Legitimate `material` (`cmd === 'material'`) on `postAsmCol` succeeds and preserves `components`!
  await agentCommand(ws1, runNoPol, 'select', postAsmCol.id);
  const postAsmMat = await agentCommand(ws1, runNoPol, 'material');
  const postAsmMatRec = JSON.parse(await fs.readFile(path.join(ws1, postAsmMat.id, 'receipt.json'), 'utf8'));
  assert.deepEqual(postAsmMatRec.components, comps1);
  // Structure check passes (no `forged_model_components`; only unscored since no reference views in ws1)
  const matIssue = await qualityIssue(ws1, postAsmMatRec, s90);
  assert.equal(matIssue.corruptAudit, false);

  // 1b) P2-03 real `material` rollback when `selected.json` write fails: zero orphan UUID folder and `material` stageBudget.attempt === 0!
  const nonLockR22 = async d => (await fs.readdir(d)).filter(n => !/^\.(?:lock-|mglk-)/.test(n)).sort();
  const matFailRun = randomUUID();
  await agentCommand(ws1, matFailRun, 'select', postAsmCol.id);
  const beforeMatEntries = await nonLockR22(ws1);
  const origRename = fs.rename.bind(fs);
  let failMatSelect = true;
  const matRenameMock = t.mock.method(fs, 'rename', async (src, dest, ...rest) => {
    if (failMatSelect && typeof dest === 'string' && path.basename(dest) === 'selected.json') {
      failMatSelect = false;
      const err = new Error('EACCES: selected.json locked during material');
      err.code = 'EACCES';
      throw err;
    }
    return origRename(src, dest, ...rest);
  });
  await assert.rejects(agentCommand(ws1, matFailRun, 'material'), /EACCES/);
  matRenameMock.mock.restore();
  assert.deepEqual(await nonLockR22(ws1), beforeMatEntries);
  const matBudget = await stageBudget(ws1, matFailRun, 'material', '', s90);
  assert.equal(matBudget.attempt, 0);
  assert.equal(matBudget.bestId, undefined);

  // 2) P2-03-R: Scoped single-part branch `assemble` that auto-syncs `wing_r` via `mirrorPartCheckpoint` MUST roll back
  //    BOTH the assembly UUID folder AND the auto-synced mirror UUID folder whenever `agent_assembly.py` OR `select()` fails!
  const ws2 = await tempDir(t);
  const seedRun2 = randomUUID();
  const bom2 = await recordArtifact(ws2, seedRun2, {
    stage: 'bom',
    parts: [
      {id: 'wing_l', name: 'Left Wing'},
      {id: 'wing_r', name: 'Right Wing', mirrorOf: 'wing_l'},
    ],
  });
  const write2 = async (id, extra) => {
    const f = path.join(ws2, id);
    await fs.mkdir(f, {recursive: true});
    await fs.writeFile(path.join(f, 'model.fbx'), mesh);
    await fs.writeFile(path.join(f, 'build.py'), script);
    const rec = {
      id, faces: 6, sha256: hash(mesh), fingerprint: hash(id), resources: {'build.py': hash(script)},
      createdBy: seedRun2, createdAt: new Date().toISOString(), ...extra,
    };
    await fs.writeFile(path.join(f, 'receipt.json'), JSON.stringify(rec));
    return rec;
  };
  const oldL = await write2(randomUUID(), {stage: 'clay', partId: 'wing_l', partName: 'Left Wing', parent: bom2.id, score: 95});
  const oldR = await write2(randomUUID(), {stage: 'clay', partId: 'wing_r', partName: 'Right Wing', parent: bom2.id, mirroredFrom: oldL.id, score: 95});
  const oldComps = [
    {id: oldL.id, partId: 'wing_l', partName: 'Left Wing', position: [-1, 0, 0], rotation: [0, 0, 0], scale: 1},
    {id: oldR.id, partId: 'wing_r', partName: 'Right Wing', position: [1, 0, 0], rotation: [0, 0, 0], scale: 1},
  ];
  await write2(randomUUID(), {stage: 'assembly', parent: oldL.id, components: oldComps, score: 95});

  const branchRun = randomUUID();
  const branchSpec = {
    checkpointId: oldL.id,
    partId: 'wing_l',
    components: oldComps,
    sequence: ['clay', 'assembly'],
  };
  const {folder: branchDir} = await prepareBranch(ws2, branchRun, branchSpec, {...oldL, scriptPath: path.join(ws2, oldL.id, 'build.py')});
  await savePolicy(branchDir, branchRun, s90);
  const newL = await write2(randomUUID(), {
    stage: 'clay', partId: 'wing_l', partName: 'Left Wing', parent: oldL.id, score: 96, createdBy: branchRun,
  });
  await agentCommand(ws2, branchRun, 'select', newL.id);
  const ws2Baseline = await nonLockR22(ws2);

  // Failure 1 & Failure 2: `mirrorPartCheckpoint` succeeds, then `agent_assembly.py` fails -> 0 residual mirrors, attempt === 0!
  await fs.writeFile(stateFile, JSON.stringify({failAssemble: true}));
  const assemblyFailed = error => error.code === 'WORKER_FAILED' &&
    /Simulated agent_assembly failure/.test(error.stderr);
  for (let i = 0; i < 2; i++) {
    await assert.rejects(agentCommand(ws2, branchRun, 'assemble'), assemblyFailed);
    assert.deepEqual(await nonLockR22(ws2), ws2Baseline);
    const mirrorBudget = await stageBudget(ws2, branchRun, 'clay', 'wing_r', s90);
    assert.equal(mirrorBudget.attempt, 0);
    assert.equal(mirrorBudget.bestId, undefined);
  }

  // Failure 3: `mirrorPartCheckpoint` AND `agent_assembly.py` succeed, then `selected.json` write fails -> 0 residual mirrors, attempt === 0!
  await fs.writeFile(stateFile, JSON.stringify({failAssemble: false}));
  let failAsmSelect = true;
  const asmRenameMock = t.mock.method(fs, 'rename', async (src, dest, ...rest) => {
    if (failAsmSelect && typeof dest === 'string' && path.basename(dest) === 'selected.json') {
      failAsmSelect = false;
      const err = new Error('EACCES: branch selected.json locked');
      err.code = 'EACCES';
      throw err;
    }
    return origRename(src, dest, ...rest);
  });
  await assert.rejects(agentCommand(ws2, branchRun, 'assemble'), /EACCES/);
  asmRenameMock.mock.restore();
  assert.deepEqual(await nonLockR22(ws2), ws2Baseline);
  const mirrorBudgetAfterSelectFail = await stageBudget(ws2, branchRun, 'clay', 'wing_r', s90);
  assert.equal(mirrorBudgetAfterSelectFail.attempt, 0);
  assert.equal(mirrorBudgetAfterSelectFail.bestId, undefined);

  // Success: with faults cleared, scoped `assemble` auto-syncs `wing_r` AND commits assembly cleanly!
  const okAsm = await agentCommand(ws2, branchRun, 'assemble');
  assert.equal(okAsm.stage, 'assembly');
  const mirrorBudgetOk = await stageBudget(ws2, branchRun, 'clay', 'wing_r', s90);
  assert.equal(mirrorBudgetOk.attempt, 1);
  assert.ok(mirrorBudgetOk.bestId);
  for (const id of [okAsm.id, mirrorBudgetOk.bestId]) {
    const receipt = JSON.parse(await fs.readFile(path.join(ws2, id, 'receipt.json'), 'utf8'));
    assert.ok(Number.isInteger(receipt.durationMs) && receipt.durationMs >= 0);
  }

  // 3) Review #23 regressions:
  //    3a) P2-03-R-B: Transient EBUSY on `fs.rm(assemblyFolder)` during `assemble` rollback retries and deletes BOTH
  //        the assembly folder AND the auto-synced mirror folder while preserving the original assembly error!
  //        Even a persistent EBUSY (all retries exhausted) on `assemblyFolder` STILL deletes the auto-synced mirror folder
  //        and still throws the original assembly error!
  const ws2b = await tempDir(t);
  const seedRun2b = randomUUID();
  const bom2b = await recordArtifact(ws2b, seedRun2b, {
    stage: 'bom',
    parts: [
      {id: 'wing_l', name: 'Left Wing'},
      {id: 'wing_r', name: 'Right Wing', mirrorOf: 'wing_l'},
    ],
  });
  const write2b = async (id, extra) => {
    const f = path.join(ws2b, id);
    await fs.mkdir(f, {recursive: true});
    await fs.writeFile(path.join(f, 'model.fbx'), mesh);
    await fs.writeFile(path.join(f, 'build.py'), script);
    const rec = {
      id, faces: 6, sha256: hash(mesh), fingerprint: hash(id), resources: {'build.py': hash(script)},
      createdBy: seedRun2b, createdAt: new Date().toISOString(), ...extra,
    };
    await fs.writeFile(path.join(f, 'receipt.json'), JSON.stringify(rec));
    return rec;
  };
  const oldL2b = await write2b(randomUUID(), {stage: 'clay', partId: 'wing_l', partName: 'Left Wing', parent: bom2b.id, score: 95});
  const oldR2b = await write2b(randomUUID(), {stage: 'clay', partId: 'wing_r', partName: 'Right Wing', parent: bom2b.id, mirroredFrom: oldL2b.id, score: 95});
  const oldComps2b = [
    {id: oldL2b.id, partId: 'wing_l', partName: 'Left Wing', position: [-1, 0, 0], rotation: [0, 0, 0], scale: 1},
    {id: oldR2b.id, partId: 'wing_r', partName: 'Right Wing', position: [1, 0, 0], rotation: [0, 0, 0], scale: 1},
  ];
  await write2b(randomUUID(), {stage: 'assembly', parent: oldL2b.id, components: oldComps2b, score: 95});
  const branchRun2b = randomUUID();
  const {folder: branchDir2b} = await prepareBranch(
    ws2b,
    branchRun2b,
    {checkpointId: oldL2b.id, partId: 'wing_l', components: oldComps2b, sequence: ['clay', 'assembly']},
    {...oldL2b, scriptPath: path.join(ws2b, oldL2b.id, 'build.py')}
  );
  await savePolicy(branchDir2b, branchRun2b, s90);
  const newL2b = await write2b(randomUUID(), {
    stage: 'clay', partId: 'wing_l', partName: 'Left Wing', parent: oldL2b.id, score: 96, createdBy: branchRun2b,
  });
  await agentCommand(ws2b, branchRun2b, 'select', newL2b.id);
  const ws2bBaseline = await nonLockR22(ws2b);

  await fs.writeFile(stateFile, JSON.stringify({failAssemble: true}));
  const origRm = fs.rm.bind(fs);
  let ebusyOnce = true;
  const rmMock1 = t.mock.method(fs, 'rm', async (target, opts) => {
    if (ebusyOnce && typeof target === 'string' && target.startsWith(ws2b)) {
      ebusyOnce = false;
      const err = new Error('EBUSY: resource busy or locked');
      err.code = 'EBUSY';
      throw err;
    }
    return origRm(target, opts);
  });
  await assert.rejects(agentCommand(ws2b, branchRun2b, 'assemble'), assemblyFailed);
  rmMock1.mock.restore();
  assert.deepEqual(await nonLockR22(ws2b), ws2bBaseline);
  assert.equal((await stageBudget(ws2b, branchRun2b, 'clay', 'wing_r', s90)).attempt, 0);
  assert.equal((await stageBudget(ws2b, branchRun2b, 'clay', 'wing_r', s90)).bestId, undefined);

  // Persistent EBUSY on the first target (`assembly` folder) STILL cleans up the auto-synced mirror folder and preserves original error!
  let lockedTarget = '';
  const rmMock2 = t.mock.method(fs, 'rm', async (target, opts) => {
    if (typeof target === 'string' && target.startsWith(ws2b)) {
      if (!lockedTarget) lockedTarget = target;
      if (target === lockedTarget) {
        const err = new Error('EBUSY: persistent lock on assembly folder');
        err.code = 'EBUSY';
        throw err;
      }
    }
    return origRm(target, opts);
  });
  await assert.rejects(agentCommand(ws2b, branchRun2b, 'assemble'), assemblyFailed);
  rmMock2.mock.restore();
  assert.equal((await stageBudget(ws2b, branchRun2b, 'clay', 'wing_r', s90)).attempt, 0);
  assert.equal((await stageBudget(ws2b, branchRun2b, 'clay', 'wing_r', s90)).bestId, undefined);
  if (lockedTarget) await origRm(lockedTarget, {recursive: true, force: true});
  await fs.writeFile(stateFile, JSON.stringify({failAssemble: false}));

  //    3b) P2-03-R-A: Parallel mirror rollback (`runParallelParts`) on `placement.json` EACCES AND main-branch `selected.json` EACCES
  //        keeps `status.current.id === base.id` (no dangling deleted mirror ID!) and restores `branch.json` & `audited`!
  const {runParallelParts} = await import('../scripts/agent-parallel.mjs');
  const {resolveRoute} = await import('../scripts/agent-route.mjs');
  const png16 = encodeRgbaPng(16, 16, new Uint8Array(16 * 16 * 4).fill(255));
  const ws3 = await tempDir(t);
  await fs.writeFile(path.join(ws3, 'image.png'), png16);
  const parRun = randomUUID();
  const bom3 = await recordArtifact(ws3, parRun, {
    stage: 'bom',
    parts: [
      {id: 'wing_l', name: 'Left Wing'},
      {id: 'wing_r', name: 'Right Wing', mirrorOf: 'wing_l'},
    ],
  });
  await agentCommand(ws3, parRun, 'select', bom3.id);

  // Run 1: inject `placement.json` write failure (`EACCES`) on mirrored part `wing_r`!
  let capturedMirrorRunId = '';
  let failPlacementOnce = true;
  const placementRenameMock = t.mock.method(fs, 'rename', async (src, dest, ...rest) => {
    if (typeof dest === 'string' && path.basename(dest) === 'placement.json' && dest.includes('refine-')) {
      const m = /refine-([a-f0-9-]{36})/i.exec(dest);
      if (m && failPlacementOnce) {
        // Only fail on the 2nd part (`wing_r`, the mirrored part, since `wing_l` worker does not write placement.json here)
        capturedMirrorRunId = m[1];
        failPlacementOnce = false;
        const err = new Error('EACCES: placement.json write denied');
        err.code = 'EACCES';
        throw err;
      }
    }
    return origRename(src, dest, ...rest);
  });
  const auditedSet1 = new Set();
  await assert.rejects(
    runParallelParts({
      dir: ws3,
      draftDir: ws3,
      run: parRun,
      settings: {...s90, concurrency: 2, maxIterations: 2},
      assertCurrent() {},
      onState() {},
      audited: auditedSet1,
      execute: async ({part}) => {
        const pd = await recordArtifact(ws3, part.runId, {
          stage: 'part_design', partId: part.partId, partName: 'Left Wing', images: {design: 'image.png'},
        }, {parent: bom3.id, baseDir: ws3});
        await agentCommand(ws3, part.runId, 'select', pd.id);
        const pv = await recordArtifact(ws3, part.runId, {
          stage: 'part_views', partId: part.partId, partName: 'Left Wing', images: {front: 'image.png'},
        }, {parent: pd.id, baseDir: ws3});
        await agentCommand(ws3, part.runId, 'select', pv.id);
        let parentId = pv.id;
        for (const stg of ['clay', 'coloring', 'material']) {
          const id = randomUUID();
          const f = path.join(ws3, id);
          await fs.mkdir(f, {recursive: true});
          await fs.writeFile(path.join(f, 'model.fbx'), mesh);
          await fs.writeFile(path.join(f, 'build.py'), script);
          await fs.writeFile(path.join(f, 'receipt.json'), JSON.stringify({
            id, stage: stg, partId: part.partId, partName: 'Left Wing', parent: parentId, viewId: pv.id,
            faces: 6, sha256: hash(mesh), fingerprint: hash(id), resources: {'build.py': hash(script)},
            score: 95, createdBy: part.runId, createdAt: new Date().toISOString(),
          }));
          auditedSet1.add(id);
          await agentCommand(ws3, part.runId, 'select', id);
          parentId = id;
        }
      },
    }),
    /Assembly blocked.*wing_r.*EACCES/
  );
  placementRenameMock.mock.restore();
  assert.ok(capturedMirrorRunId);
  assert.equal(auditedSet1.size, 3, 'Rolled-back mirrored IDs must be purged from audited set!');
  const mirrorStatusAfterFail = await agentCommand(ws3, capturedMirrorRunId, 'status');
  assert.equal(mirrorStatusAfterFail.current?.id, bom3.id, 'Mirror branch selection must point back to base BOM, not deleted mirror!');
  for (const stg of ['clay', 'coloring', 'material']) {
    assert.equal((await stageBudget(ws3, capturedMirrorRunId, stg, 'wing_r', s90)).attempt, 0);
  }

  // Run 2: Replay branch `spec` (`bom -> clay -> assembly`) where post-fanout merge `draftDir/selected.json` write fails (`EACCES`) ->
  //        `branch.json` is restored, auto-created mirror checkpoint & `audited` entry are rolled back!
  const ws4 = await tempDir(t);
  const histRun = randomUUID();
  const bom4 = await recordArtifact(ws4, histRun, {
    stage: 'bom',
    parts: [
      {id: 'wing_l', name: 'Left Wing'},
      {id: 'wing_r', name: 'Right Wing', mirrorOf: 'wing_l'},
    ],
  });
  const write4 = async (id, extra) => {
    const f = path.join(ws4, id);
    await fs.mkdir(f, {recursive: true});
    await fs.writeFile(path.join(f, 'model.fbx'), mesh);
    await fs.writeFile(path.join(f, 'build.py'), script);
    const rec = {
      id, faces: 6, sha256: hash(mesh), fingerprint: hash(id), resources: {'build.py': hash(script)},
      createdBy: histRun, createdAt: new Date().toISOString(), ...extra,
    };
    await fs.writeFile(path.join(f, 'receipt.json'), JSON.stringify(rec));
    return rec;
  };
  const hL = await write4(randomUUID(), {stage: 'clay', partId: 'wing_l', partName: 'Left Wing', parent: bom4.id, score: 95});
  const hR = await write4(randomUUID(), {stage: 'clay', partId: 'wing_r', partName: 'Right Wing', parent: bom4.id, mirroredFrom: hL.id, score: 95});
  await write4(randomUUID(), {
    stage: 'assembly', parent: hL.id,
    components: [{id: hL.id, partId: 'wing_l', partName: 'Left Wing'}, {id: hR.id, partId: 'wing_r', partName: 'Right Wing'}],
    score: 95,
  });

  const replayRun = randomUUID();
  const replaySpec = {checkpointId: bom4.id, partId: '', sequence: ['bom', 'clay', 'assembly']};
  await resolveRoute(ws4, replaySpec, bom4);
  const {folder: replayDraft} = await prepareBranch(ws4, replayRun, replaySpec, bom4);
  // Advance replay cursor onto `bom4Rev` so parallel fan-out runs next
  const bom4Rev = await recordArtifact(ws4, replayRun, {
    stage: 'bom',
    parts: [
      {id: 'wing_l', name: 'Left Wing'},
      {id: 'wing_r', name: 'Right Wing', mirrorOf: 'wing_l'},
    ],
  }, {parent: bom4.id});
  await agentCommand(ws4, replayRun, 'select', bom4Rev.id);
  const origReplayBranchJson = await fs.readFile(path.join(replayDraft, 'branch.json'), 'utf8');
  const origReplaySelectedJson = await fs.readFile(path.join(replayDraft, 'selected.json'), 'utf8');

  let failMainSelectedOnce = true;
  let primaryBuiltId = '';
  const mainSelMock = t.mock.method(fs, 'rename', async (src, dest, ...rest) => {
    if (failMainSelectedOnce && dest === path.join(replayDraft, 'selected.json')) {
      failMainSelectedOnce = false;
      const err = new Error('EACCES: main draft selected.json write denied');
      err.code = 'EACCES';
      throw err;
    }
    return origRename(src, dest, ...rest);
  });
  const auditedSet2 = new Set();
  await assert.rejects(
    runParallelParts({
      dir: ws4,
      draftDir: replayDraft,
      run: replayRun,
      spec: replaySpec,
      settings: {...s90, concurrency: 2, maxIterations: 2},
      assertCurrent() {},
      onState() {},
      audited: auditedSet2,
      execute: async ({part}) => {
        const id = randomUUID();
        primaryBuiltId = id;
        const f = path.join(ws4, id);
        await fs.mkdir(f, {recursive: true});
        await fs.writeFile(path.join(f, 'model.fbx'), mesh);
        await fs.writeFile(path.join(f, 'build.py'), script);
        await fs.writeFile(path.join(f, 'receipt.json'), JSON.stringify({
          id, stage: 'clay', partId: part.partId, partName: 'Left Wing', parent: bom4Rev.id,
          faces: 6, sha256: hash(mesh), fingerprint: hash(id), resources: {'build.py': hash(script)},
          score: 95, createdBy: part.runId, createdAt: new Date().toISOString(),
        }));
        auditedSet2.add(id);
        await agentCommand(ws4, part.runId, 'select', id);
      },
    }),
    /EACCES: main draft selected\.json write denied/
  );
  mainSelMock.mock.restore();
  // `branch.json` and `selected.json` on `replayDraft` MUST be restored byte-identically,
  // and `auditedSet2` MUST NOT retain any rolled-back mirror ID (only primaryBuiltId)!
  assert.equal(await fs.readFile(path.join(replayDraft, 'branch.json'), 'utf8'), origReplayBranchJson);
  assert.equal(await fs.readFile(path.join(replayDraft, 'selected.json'), 'utf8'), origReplaySelectedJson);
  assert.deepEqual([...auditedSet2], [primaryBuiltId]);
});

test('review #24 regressions: snapshot read EACCES/EISDIR preservation without recursive file delete (P1-01), multi-mirror partial-failure full batch rollback (P2-01), and persistent-lock tombstone + cleanupErrors propagation (P2-02)', async t => {
  const {savePolicy} = await import('../scripts/agent-quality.mjs');
  const {recordArtifact} = await import('../scripts/agent-artifacts.mjs');
  const {agentCommand, checkpoint, removeDirSafe} = await import('../scripts/blender-agent.mjs');
  const {runParallelParts} = await import('../scripts/agent-parallel.mjs');
  const {readAgentTrace} = await import('../server/server-agent-trace.mjs');
  const {encodeRgbaPng} = await import('../scripts/mask-and-ratio-guides.mjs');
  const {execFile} = await import('node:child_process');
  const {promisify} = await import('node:util');
  const {createHash} = await import('node:crypto');
  const execFileAsync = promisify(execFile);
  const hash = b => createHash('sha256').update(b).digest('hex');

  const png = encodeRgbaPng(16, 16, new Uint8Array(16 * 16 * 4).fill(180));
  const mesh = Buffer.alloc(80);
  mesh.write('Kaydara FBX Binary  \0');
  mesh.writeUInt32LE(7400, 23);
  const script = '# r24';
  const s90 = modelSettings({clayThreshold: 90, coloringThreshold: 90, materialThreshold: 90});

  const shimDir = await tempDir(t);
  const driverMjs = path.join(shimDir, 'mock-blender-r24.mjs');
  await fs.writeFile(driverMjs, [
    'import fs from "node:fs/promises";',
    'import path from "node:path";',
    `const png = Buffer.from(${JSON.stringify(png.toString('base64'))}, "base64");`,
    ...blenderShimArgs,
    'const fbx = Buffer.alloc(80); fbx.write("Kaydara FBX Binary  \\0"); fbx.writeUInt32LE(7400, 23);',
    'if (pyScript === "agent_mirror_part.py") {',
    '  const outDir = tail[1];',
    '  await fs.writeFile(path.join(outDir, "model.fbx"), fbx);',
    '  await fs.writeFile(path.join(outDir, "mirror.json"), JSON.stringify({faces: 6}));',
    '} else if (pyScript === "lookdev_pipeline.py") {',
    '  const getOpt = k => { const i = tail.indexOf(k); return i >= 0 ? tail[i + 1] : ""; };',
    '  const outDir = getOpt("--out_dir");',
    '  const outFbx = getOpt("--out_fbx");',
    '  if (outFbx) await fs.writeFile(outFbx, fbx);',
    '  const views = (getOpt("--views") || "front,iso").split(",").filter(Boolean);',
    '  const rendered_views = {};',
    '  for (const v of views) {',
    '    const p = path.join(outDir, `render_${v}.png`);',
    '    await fs.writeFile(p, png);',
    '    rendered_views[v] = p;',
    '  }',
    '  await fs.writeFile(path.join(outDir, "blender_render_manifest.json"), JSON.stringify({rendered_views, projection: null}));',
    '} else {',
    '  process.exit(1);',
    '}',
  ].join('\n'));
  const fakeBlender = path.join(shimDir, process.platform === 'win32' ? 'blender.exe' : 'blender');
  if (process.platform === 'win32') {
    const csFile = path.join(shimDir, 'BlenderShimR24.cs');
    await fs.writeFile(csFile, [
      'using System; using System.Diagnostics;',
      'class P { static int Main(string[] a) {',
      '  var psi = new ProcessStartInfo();',
      `  psi.FileName = ${JSON.stringify(process.execPath)};`,
      `  var args = "\\"" + ${JSON.stringify(driverMjs)}.Replace("\\\\", "\\\\\\\\") + "\\"";`,
      '  foreach (var s in a) args += " \\"" + s.Replace("\\"", "\\\\\\"") + "\\"";',
      '  psi.Arguments = args; psi.UseShellExecute = false;',
      '  var p = Process.Start(psi); p.WaitForExit(); return p.ExitCode;',
      '} }',
    ].join('\n'));
    await execFileAsync('C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe', ['/nologo', `/out:${fakeBlender}`, csFile]);
  } else {
    await fs.writeFile(fakeBlender, `#!/bin/sh\nexec "${process.execPath}" "${driverMjs}" "$@"\n`);
    await fs.chmod(fakeBlender, 0o755);
  }
  const prevBlender = process.env.BLENDER;
  await installShimPython(fakeBlender);
  process.env.BLENDER = fakeBlender;
  t.after(() => {
    if (prevBlender === undefined) delete process.env.BLENDER;
    else process.env.BLENDER = prevBlender;
  });

  const buildPrimaryStages = async (dir, bomId, part, auditedSet) => {
    const pd = await recordArtifact(dir, part.runId, {
      stage: 'part_design', partId: part.partId, partName: part.partName, images: {design: 'image.png'},
    }, {parent: bomId, baseDir: dir});
    await agentCommand(dir, part.runId, 'select', pd.id);
    const pv = await recordArtifact(dir, part.runId, {
      stage: 'part_views', partId: part.partId, partName: part.partName, images: {front: 'image.png'},
    }, {parent: pd.id, baseDir: dir});
    await agentCommand(dir, part.runId, 'select', pv.id);
    let parentId = pv.id;
    for (const stg of ['clay', 'coloring', 'material']) {
      const id = randomUUID();
      const f = path.join(dir, id);
      await fs.mkdir(f, {recursive: true});
      await fs.writeFile(path.join(f, 'model.fbx'), mesh);
      await fs.writeFile(path.join(f, 'build.py'), script);
      await fs.writeFile(path.join(f, 'receipt.json'), JSON.stringify({
        id, stage: stg, partId: part.partId, partName: part.partName, parent: parentId, viewId: pv.id,
        faces: 6, sha256: hash(mesh), fingerprint: hash(id), resources: {'build.py': hash(script)},
        score: 95, createdBy: part.runId, createdAt: new Date().toISOString(),
      }));
      auditedSet.add(id);
      await agentCommand(dir, part.runId, 'select', id);
      parentId = id;
    }
  };

  // 0) Direct check of `removeDirSafe` explicit `ENOENT` handling and `40ms * (attempt + 1)` progressive backoff!
  const origRm = fs.rm.bind(fs);
  const origUnlink = fs.unlink.bind(fs);
  const origReadFile = fs.readFile.bind(fs);
  const origRename = fs.rename.bind(fs);

  let enoentMock = t.mock.method(fs, 'rm', async () => {
    const e = new Error('ENOENT');
    e.code = 'ENOENT';
    throw e;
  });
  assert.equal(await removeDirSafe(path.join(shimDir, 'nonexistent-enoent')), null);
  enoentMock.mock.restore();

  let rmAttempts = 0;
  const t0 = Date.now();
  const backoffMock = t.mock.method(fs, 'rm', async () => {
    rmAttempts++;
    const e = new Error('EBUSY');
    e.code = 'EBUSY';
    throw e;
  });
  const backoffErr = await removeDirSafe(path.join(shimDir, 'locked-backoff'));
  const elapsedMs = Date.now() - t0;
  backoffMock.mock.restore();
  assert.equal(rmAttempts, 3);
  assert.equal(backoffErr?.code, 'EBUSY');
  // 40ms + 80ms = 120ms progressive backoff (allow timer jitter >= 100ms)
  assert.ok(elapsedMs >= 100, `Expected >= 100ms progressive backoff (40ms + 80ms), got ${elapsedMs}ms`);

  // 1a) P1-01: Existing `join.json` snapshot hits `EACCES` OR `join-<run>.json` write fails -> existing `join.json` is NEVER deleted!
  const ws1 = await tempDir(t);
  await fs.writeFile(path.join(ws1, 'image.png'), png);
  const run1 = randomUUID();
  const bom1 = await recordArtifact(ws1, run1, {
    stage: 'bom',
    parts: [
      {id: 'wing_l', name: 'Left Wing'},
      {id: 'wing_r', name: 'Right Wing', mirrorOf: 'wing_l'},
    ],
  });
  await agentCommand(ws1, run1, 'select', bom1.id);
  const existingJoinPath = path.join(ws1, 'join.json');
  await fs.writeFile(existingJoinPath, '{"keepExistingJoin":true}');

  let failJoinReadOnce = true;
  const readJoinMock = t.mock.method(fs, 'readFile', async (target, ...rest) => {
    if (failJoinReadOnce && target === existingJoinPath) {
      failJoinReadOnce = false;
      const e = new Error('EACCES: cannot read join.json snapshot');
      e.code = 'EACCES';
      throw e;
    }
    return origReadFile(target, ...rest);
  });
  const aud1 = new Set();
  await assert.rejects(
    runParallelParts({
      dir: ws1, draftDir: ws1, run: run1,
      settings: {...s90, concurrency: 2, maxIterations: 2},
      assertCurrent() {}, onState() {}, audited: aud1,
      execute: ({part}) => buildPrimaryStages(ws1, bom1.id, part, aud1),
    }),
    /EACCES: cannot read join\.json snapshot/
  );
  readJoinMock.mock.restore();
  assert.equal(await fs.readFile(existingJoinPath, 'utf8'), '{"keepExistingJoin":true}');

  // Also when `join.json` snapshot succeeds, and `join-<run>.json` write fails -> untouched `join.json` stays intact!
  await agentCommand(ws1, run1, 'select', bom1.id);
  let failJoinRunOnce = true;
  const renameJoinRunMock = t.mock.method(fs, 'rename', async (src, dest, ...rest) => {
    if (failJoinRunOnce && dest === path.join(ws1, `join-${run1}.json`)) {
      failJoinRunOnce = false;
      const e = new Error('EACCES: join-run write denied');
      e.code = 'EACCES';
      throw e;
    }
    return origRename(src, dest, ...rest);
  });
  const aud1b = new Set();
  await assert.rejects(
    runParallelParts({
      dir: ws1, draftDir: ws1, run: run1,
      settings: {...s90, concurrency: 2, maxIterations: 2},
      assertCurrent() {}, onState() {}, audited: aud1b,
      execute: ({part}) => buildPrimaryStages(ws1, bom1.id, part, aud1b),
    }),
    /EACCES: join-run write denied/
  );
  renameJoinRunMock.mock.restore();
  assert.equal(await fs.readFile(existingJoinPath, 'utf8'), '{"keepExistingJoin":true}');

  // 1b) P1-01: `join.json` is a directory containing `nested.txt` -> rejected upfront AND directory + inner file survive untouched!
  await origUnlink(existingJoinPath);
  await fs.mkdir(existingJoinPath);
  await fs.writeFile(path.join(existingJoinPath, 'nested.txt'), 'survive-dir');
  const aud1c = new Set();
  await assert.rejects(
    runParallelParts({
      dir: ws1, draftDir: ws1, run: run1,
      settings: {...s90, concurrency: 2, maxIterations: 2},
      assertCurrent() {}, onState() {}, audited: aud1c,
      execute: ({part}) => buildPrimaryStages(ws1, bom1.id, part, aud1c),
    }),
    /Expected regular file at join\.json/
  );
  assert.equal(await fs.readFile(path.join(existingJoinPath, 'nested.txt'), 'utf8'), 'survive-dir');
  await origRm(existingJoinPath, {recursive: true, force: true});

  // 1c) P1-01: Mirror branch `selected.json` snapshot read fails (`EACCES`) -> `status.current.id` stays `bom1.id`!
  let failMirrorSnapOnce = true;
  let primaryRunId1d = '';
  let snapFailMirrorRun = '';
  const mirrorSnapMock = t.mock.method(fs, 'readFile', async (target, ...rest) => {
    if (failMirrorSnapOnce && typeof target === 'string' && path.basename(target) === 'selected.json' && target.includes('refine-')) {
      const m = /refine-([a-f0-9-]{36})/i.exec(target);
      if (m && primaryRunId1d && m[1] !== primaryRunId1d) {
        failMirrorSnapOnce = false;
        snapFailMirrorRun = m[1];
        const e = new Error('EACCES: mirror selected.json snapshot failed');
        e.code = 'EACCES';
        throw e;
      }
    }
    return origReadFile(target, ...rest);
  });
  const aud1d = new Set();
  await assert.rejects(
    runParallelParts({
      dir: ws1, draftDir: ws1, run: run1,
      settings: {...s90, concurrency: 2, maxIterations: 2},
      assertCurrent() {}, onState() {}, audited: aud1d,
      execute: ({part}) => {
        primaryRunId1d = part.runId;
        return buildPrimaryStages(ws1, bom1.id, part, aud1d);
      },
    }),
    /Assembly blocked.*wing_r.*EACCES/
  );
  mirrorSnapMock.mock.restore();
  assert.ok(snapFailMirrorRun);
  assert.equal((await agentCommand(ws1, snapFailMirrorRun, 'status')).current?.id, bom1.id);

  // 2) P2-01: Multi-mirror batch (1 primary `wing_l` + 2 mirrors `wing_r`, `wing_aux`):
  //    2nd mirror `wing_aux` fails on `placement.json` `EACCES` -> 1st mirror `wing_r` MUST ALSO roll back completely!
  const ws2 = await tempDir(t);
  await fs.writeFile(path.join(ws2, 'image.png'), png);
  const run2 = randomUUID();
  const bom2 = await recordArtifact(ws2, run2, {
    stage: 'bom',
    parts: [
      {id: 'wing_l', name: 'Left Wing'},
      {id: 'wing_r', name: 'Right Wing', mirrorOf: 'wing_l'},
      {id: 'wing_aux', name: 'Aux Wing', mirrorOf: 'wing_l'},
    ],
  });
  await agentCommand(ws2, run2, 'select', bom2.id);

  let placementWrites = 0;
  let capturedBatch2 = null;
  const multiMirrorRenameMock = t.mock.method(fs, 'rename', async (src, dest, ...rest) => {
    if (typeof dest === 'string' && path.basename(dest) === 'placement.json' && dest.includes('refine-')) {
      placementWrites++;
      if (placementWrites === 2) {
        const e = new Error('EACCES: 2nd mirror placement.json denied');
        e.code = 'EACCES';
        throw e;
      }
    }
    return origRename(src, dest, ...rest);
  });
  const aud2 = new Set();
  await assert.rejects(
    runParallelParts({
      dir: ws2, draftDir: ws2, run: run2,
      settings: {...s90, concurrency: 2, maxIterations: 2},
      assertCurrent() {},
      onState(b) { capturedBatch2 = b; },
      audited: aud2,
      execute: ({part}) => buildPrimaryStages(ws2, bom2.id, part, aud2),
    }),
    /Assembly blocked.*wing_aux.*EACCES/
  );
  multiMirrorRenameMock.mock.restore();
  assert.equal(placementWrites, 2);
  // Only `wing_l`'s 3 primary stages may remain in `aud2`! Both `wing_r` (mirror #1) and `wing_aux` (mirror #2) must have 0!
  assert.equal(aud2.size, 3);
  const wingRPart = capturedBatch2.parts.find(p => p.partId === 'wing_r');
  const wingAuxPart = capturedBatch2.parts.find(p => p.partId === 'wing_aux');
  assert.ok(wingRPart?.runId && wingAuxPart?.runId);
  assert.equal(wingRPart.headId, '');
  for (const [mRun, mId] of [[wingRPart.runId, 'wing_r'], [wingAuxPart.runId, 'wing_aux']]) {
    const st = await agentCommand(ws2, mRun, 'status');
    assert.equal(st.current?.id, bom2.id);
    assert.equal(st.versions.filter(v => v.partId === mId).length, 0);
    for (const stg of ['clay', 'coloring', 'material']) {
      const b = await stageBudget(ws2, mRun, stg, mId, s90);
      assert.equal(b.attempt, 0);
      assert.equal(b.bestId, undefined);
    }
  }

  // 3a) P2-02: `final` selection fails while newly created `final` folder AND `receipt.json` hit persistent `EBUSY` ->
  //     `err.cleanupErrors` is populated AND rolled-back `final` is tombstoned out of `status`, `Trace`, and `checkpoint()`!
  const ws3 = await tempDir(t);
  const run3 = randomUUID();
  await savePolicy(ws3, run3, s90);
  const writeMesh3 = async (id, extra) => {
    const f = path.join(ws3, id);
    await fs.mkdir(f, {recursive: true});
    await fs.writeFile(path.join(f, 'model.fbx'), mesh);
    await fs.writeFile(path.join(f, 'build.py'), script);
    const rec = {
      id, faces: 6, sha256: hash(mesh), fingerprint: hash(id), resources: {'build.py': hash(script)},
      createdBy: run3, createdAt: new Date().toISOString(), ...extra,
    };
    await fs.writeFile(path.join(f, 'receipt.json'), JSON.stringify(rec));
    return rec;
  };
  const c3 = await writeMesh3(randomUUID(), {stage: 'clay', score: 95});
  const col3 = await writeMesh3(randomUUID(), {stage: 'coloring', parent: c3.id, score: 95});
  const mat3 = await writeMesh3(randomUUID(), {stage: 'material', parent: col3.id, score: 95});
  await agentCommand(ws3, run3, 'select', mat3.id);

  let lockedFinalFolder = '';
  const finalSelMock = t.mock.method(fs, 'rename', async (src, dest, ...rest) => {
    if (dest === path.join(ws3, 'selected.json')) {
      const e = new Error('EACCES: final select write failed');
      e.code = 'EACCES';
      throw e;
    }
    return origRename(src, dest, ...rest);
  });
  const finalRmMock = t.mock.method(fs, 'rm', async (target, opts) => {
    if (typeof target === 'string' && target.startsWith(ws3) && ![c3.id, col3.id, mat3.id].includes(path.basename(target))) {
      lockedFinalFolder = target;
      const e = new Error('EBUSY: final folder locked');
      e.code = 'EBUSY';
      throw e;
    }
    return origRm(target, opts);
  });
  const finalUnlinkMock = t.mock.method(fs, 'unlink', async target => {
    if (lockedFinalFolder && typeof target === 'string' && target.startsWith(lockedFinalFolder)) {
      const e = new Error('EBUSY: final receipt.json locked');
      e.code = 'EBUSY';
      throw e;
    }
    return origUnlink(target);
  });
  let caughtFinalErr = null;
  try {
    await agentCommand(ws3, run3, 'final');
  } catch (e) {
    caughtFinalErr = e;
  }
  finalSelMock.mock.restore();
  finalRmMock.mock.restore();
  finalUnlinkMock.mock.restore();
  assert.ok(caughtFinalErr);
  assert.match(caughtFinalErr.message, /EACCES: final select write failed/);
  assert.ok(Array.isArray(caughtFinalErr.cleanupErrors) && caughtFinalErr.cleanupErrors.length === 1);
  assert.equal(caughtFinalErr.cleanupErrors[0].code, 'EBUSY');
  assert.ok(lockedFinalFolder);
  const lockedFinalId = path.basename(lockedFinalFolder);
  // Even though `receipt.json` is still physically inside `lockedFinalFolder`, tombstone hides it everywhere!
  const status3 = await agentCommand(ws3, run3, 'status');
  assert.equal(status3.versions.some(v => v.id === lockedFinalId || v.stage === 'final'), false);
  const trace3 = await readAgentTrace(ws3, s90);
  assert.equal(trace3.steps.some(s => s.id === lockedFinalId || s.stage === 'final'), false);
  await assert.rejects(checkpoint(ws3, lockedFinalId), /rolled back/i);

  // 3b) P2-02: Parallel mirror `placement.json` fails while mirror checkpoint folders hit persistent `EBUSY` ->
  //     `err.cleanupErrors` is propagated AND mirror `stageBudget.attempt === 0`, `bestId === undefined`!
  const ws4 = await tempDir(t);
  await fs.writeFile(path.join(ws4, 'image.png'), png);
  const run4 = randomUUID();
  const bom4 = await recordArtifact(ws4, run4, {
    stage: 'bom',
    parts: [
      {id: 'wing_l', name: 'Left Wing'},
      {id: 'wing_r', name: 'Right Wing', mirrorOf: 'wing_l'},
    ],
  });
  await agentCommand(ws4, run4, 'select', bom4.id);

  let mirrorRun4 = '';
  const mirrorPlaceMock4 = t.mock.method(fs, 'rename', async (src, dest, ...rest) => {
    if (typeof dest === 'string' && path.basename(dest) === 'placement.json' && dest.includes('refine-')) {
      const m = /refine-([a-f0-9-]{36})/i.exec(dest);
      if (m) mirrorRun4 = m[1];
      const e = new Error('EACCES: mirror placement locked');
      e.code = 'EACCES';
      throw e;
    }
    return origRename(src, dest, ...rest);
  });
  const mirrorRmMock4 = t.mock.method(fs, 'rm', async (target, opts) => {
    if (typeof target === 'string' && target.startsWith(ws4) && /^[a-f0-9-]{36}$/i.test(path.basename(target))) {
      const e = new Error('EBUSY: mirror checkpoint dir locked');
      e.code = 'EBUSY';
      throw e;
    }
    return origRm(target, opts);
  });
  const mirrorUnlinkMock4 = t.mock.method(fs, 'unlink', async target => {
    if (typeof target === 'string' && target.startsWith(ws4) && path.basename(target) === 'receipt.json') {
      const e = new Error('EBUSY: mirror receipt.json locked');
      e.code = 'EBUSY';
      throw e;
    }
    return origUnlink(target);
  });
  const aud4 = new Set();
  let caughtParErr4 = null;
  try {
    await runParallelParts({
      dir: ws4, draftDir: ws4, run: run4,
      settings: {...s90, concurrency: 2, maxIterations: 2},
      assertCurrent() {}, onState() {}, audited: aud4,
      execute: ({part}) => buildPrimaryStages(ws4, bom4.id, part, aud4),
    });
  } catch (e) {
    caughtParErr4 = e;
  }
  mirrorPlaceMock4.mock.restore();
  mirrorRmMock4.mock.restore();
  mirrorUnlinkMock4.mock.restore();
  assert.ok(caughtParErr4);
  assert.match(caughtParErr4.message, /Assembly blocked.*wing_r.*EACCES/);
  assert.ok(Array.isArray(caughtParErr4.cleanupErrors) && caughtParErr4.cleanupErrors.length === 3);
  assert.ok(caughtParErr4.cleanupErrors.every(e => e.code === 'EBUSY'));
  assert.ok(mirrorRun4);
  for (const stg of ['clay', 'coloring', 'material']) {
    const b = await stageBudget(ws4, mirrorRun4, stg, 'wing_r', s90);
    assert.equal(b.attempt, 0);
    assert.equal(b.bestId, undefined);
  }
  const st4 = await agentCommand(ws4, mirrorRun4, 'status');
  assert.equal(st4.versions.some(v => v.partId === 'wing_r'), false);

  // 3c) P2-02-R: Direct `readAgentTraceModel` and `readAgentTraceImage` MUST reject tombstoned `.rolled-back` checkpoints!
  const {readAgentTraceModel, readAgentTraceImage} = await import('../server/server-agent-trace.mjs');
  await fs.writeFile(path.join(lockedFinalFolder, 'render_front.png'), png);
  await assert.rejects(readAgentTraceModel(ws3, lockedFinalId), /Missing checkpoint/);
  await assert.rejects(readAgentTraceImage(ws3, lockedFinalId, 'render_front.png'), /Trace image unavailable/);
  for (const name of await fs.readdir(path.join(ws4, '.rolled-back'))) {
    await assert.rejects(readAgentTraceModel(ws4, name), /Missing checkpoint/);
    await assert.rejects(readAgentTraceImage(ws4, name, 'render_front.png'), /Trace image unavailable/);
  }

  // 4) P1-01-R: Concurrent writer saves `join.json` (both absent->new and existing->updated) BEFORE our `atomicWrite`
  //    fails on `rename` (`EACCES`) -> rollback MUST NOT delete or overwrite the concurrent writer's content!
  for (const initialExists of [false, true]) {
    const wsC = await tempDir(t);
    await fs.writeFile(path.join(wsC, 'image.png'), png);
    const runC = randomUUID();
    const bomC = await recordArtifact(wsC, runC, {
      stage: 'bom',
      parts: [
        {id: 'wing_l', name: 'Left Wing'},
        {id: 'wing_r', name: 'Right Wing', mirrorOf: 'wing_l'},
      ],
    });
    await agentCommand(wsC, runC, 'select', bomC.id);
    const joinC = path.join(wsC, 'join.json');
    if (initialExists) await fs.writeFile(joinC, '{"initial":true}');

    const concurrentPayload = JSON.stringify({concurrentSaved: initialExists ? 'updated' : 'created'});
    const concRenameMock = t.mock.method(fs, 'rename', async (src, dest, ...rest) => {
      if (dest === joinC) {
        await fs.writeFile(joinC, concurrentPayload);
        const e = new Error('EACCES: our join.json rename denied after concurrent save');
        e.code = 'EACCES';
        throw e;
      }
      return origRename(src, dest, ...rest);
    });
    const audC = new Set();
    await assert.rejects(
      runParallelParts({
        dir: wsC, draftDir: wsC, run: runC,
        settings: {...s90, concurrency: 2, maxIterations: 2},
        assertCurrent() {}, onState() {}, audited: audC,
        execute: ({part}) => buildPrimaryStages(wsC, bomC.id, part, audC),
      }),
      /EACCES: our join\.json rename denied/
    );
    concRenameMock.mock.restore();
    assert.equal(await fs.readFile(joinC, 'utf8'), concurrentPayload);
  }

  // 5) P2-01-R: Persistent `ENOSPC` starting when 2nd mirror begins -> 1st mirror checkpoints deleted,
  //    `cleanupErrors` contains `ENOSPC`, `status.current.id === bom.id` (no dangling deleted mirror!),
  //    and 1st mirror `status === 'failed'` with `headId === ''`!
  const ws5 = await tempDir(t);
  await fs.writeFile(path.join(ws5, 'image.png'), png);
  const run5 = randomUUID();
  const bom5 = await recordArtifact(ws5, run5, {
    stage: 'bom',
    parts: [
      {id: 'wing_l', name: 'Left Wing'},
      {id: 'wing_r', name: 'Right Wing', mirrorOf: 'wing_l'},
      {id: 'wing_aux', name: 'Aux Wing', mirrorOf: 'wing_l'},
    ],
  });
  await agentCommand(ws5, run5, 'select', bom5.id);

  let enospcActive = false;
  let batch5 = null;
  const origWriteFile5 = fs.writeFile.bind(fs);
  const enospcWriteMock = t.mock.method(fs, 'writeFile', async (target, data, ...rest) => {
    if (enospcActive && typeof target === 'string' && target.startsWith(ws5)) {
      const e = new Error('ENOSPC: no space left on device');
      e.code = 'ENOSPC';
      throw e;
    }
    return origWriteFile5(target, data, ...rest);
  });
  const aud5 = new Set();
  let caughtErr5 = null;
  try {
    await runParallelParts({
      dir: ws5, draftDir: ws5, run: run5,
      settings: {...s90, concurrency: 2, maxIterations: 2},
      assertCurrent() {},
      onState(b) {
        batch5 = b;
        const m1 = b.parts.find(p => p.partId === 'wing_r');
        const m2 = b.parts.find(p => p.partId === 'wing_aux');
        if (m1?.status === 'completed' && m2?.status === 'running') {
          enospcActive = true;
        }
      },
      audited: aud5,
      execute: ({part}) => buildPrimaryStages(ws5, bom5.id, part, aud5),
    });
  } catch (e) {
    caughtErr5 = e;
  }
  enospcWriteMock.mock.restore();
  assert.ok(caughtErr5);
  assert.match(caughtErr5.message, /Assembly blocked.*wing_aux.*ENOSPC/);
  assert.ok(Array.isArray(caughtErr5.cleanupErrors) && caughtErr5.cleanupErrors.some(e => e.code === 'ENOSPC'));
  const m1After = batch5.parts.find(p => p.partId === 'wing_r');
  assert.equal(m1After.status, 'failed');
  assert.equal(m1After.headId, '');
  const m1Status = await agentCommand(ws5, m1After.runId, 'status');
  assert.equal(m1Status.current?.id, bom5.id);
  assert.equal(m1Status.versions.some(v => v.partId === 'wing_r'), false);

  // 6) P1-01-R2: All 5 concurrent-save interleavings during rollback ownership check, restore write, ENOSPC fallback, and EBUSY unlink retry!
  const {resolveRoute} = await import('../scripts/agent-route.mjs');
  const {prepareBranch} = await import('../scripts/agent-refinement.mjs');
  const makeReplayRollbackFixture = async () => {
    const dir = await tempDir(t);
    const seedRun = randomUUID();
    const bom0 = await recordArtifact(dir, seedRun, {
      stage: 'bom',
      parts: [
        {id: 'wing_l', name: 'Left Wing'},
        {id: 'wing_r', name: 'Right Wing', mirrorOf: 'wing_l'},
      ],
    });
    const writeSeed = async (id, extra) => {
      const f = path.join(dir, id);
      await fs.mkdir(f, {recursive: true});
      await fs.writeFile(path.join(f, 'model.fbx'), mesh);
      await fs.writeFile(path.join(f, 'build.py'), script);
      const rec = {
        id, faces: 6, sha256: hash(mesh), fingerprint: hash(id), resources: {'build.py': hash(script)},
        createdBy: seedRun, createdAt: new Date().toISOString(), ...extra,
      };
      await fs.writeFile(path.join(f, 'receipt.json'), JSON.stringify(rec));
      return rec;
    };
    const sL = await writeSeed(randomUUID(), {stage: 'clay', partId: 'wing_l', partName: 'Left Wing', parent: bom0.id, score: 95});
    const sR = await writeSeed(randomUUID(), {stage: 'clay', partId: 'wing_r', partName: 'Right Wing', parent: bom0.id, mirroredFrom: sL.id, score: 95});
    await writeSeed(randomUUID(), {
      stage: 'assembly', parent: sL.id,
      components: [{id: sL.id, partId: 'wing_l', partName: 'Left Wing'}, {id: sR.id, partId: 'wing_r', partName: 'Right Wing'}],
      score: 95,
    });
    const rRun = randomUUID();
    const rSpec = {checkpointId: bom0.id, partId: '', sequence: ['bom', 'clay', 'assembly']};
    await resolveRoute(dir, rSpec, bom0);
    const {folder: draft} = await prepareBranch(dir, rRun, rSpec, bom0);
    const bomRev1 = await recordArtifact(dir, rRun, {
      stage: 'bom',
      parts: [{id: 'wing_l', name: 'Left Wing'}, {id: 'wing_r', name: 'Right Wing', mirrorOf: 'wing_l'}],
    }, {parent: bom0.id});
    const bomRev2 = await recordArtifact(dir, rRun, {
      stage: 'bom',
      parts: [{id: 'wing_l', name: 'Left Wing'}, {id: 'wing_r', name: 'Right Wing', mirrorOf: 'wing_l'}],
    }, {parent: bom0.id});
    await agentCommand(dir, rRun, 'select', bomRev1.id);
    return {dir, rRun, rSpec, draft, bomRev1, bomRev2, draftSelected: path.join(draft, 'selected.json'), joinRun: path.join(draft, `join-${rRun}.json`)};
  };

  const runReplayBuildClay = async (fx, aud) => runParallelParts({
    dir: fx.dir, draftDir: fx.draft, run: fx.rRun, spec: fx.rSpec,
    settings: {...s90, concurrency: 2, maxIterations: 2},
    assertCurrent() {}, onState() {}, audited: aud,
    execute: async ({part}) => {
      const id = randomUUID();
      const f = path.join(fx.dir, id);
      await fs.mkdir(f, {recursive: true});
      await fs.writeFile(path.join(f, 'model.fbx'), mesh);
      await fs.writeFile(path.join(f, 'build.py'), script);
      await fs.writeFile(path.join(f, 'receipt.json'), JSON.stringify({
        id, stage: 'clay', partId: part.partId, partName: 'Left Wing', parent: fx.bomRev1.id,
        faces: 6, sha256: hash(mesh), fingerprint: hash(id), resources: {'build.py': hash(script)},
        score: 95, createdBy: part.runId, createdAt: new Date().toISOString(),
      }));
      aud.add(id);
      await agentCommand(fx.dir, part.runId, 'select', id);
    },
  });

  // 6a) Row 2: Concurrent save (`bomRev2`) completes (even via raw disk write), then rollback ownership read hits `EACCES` ->
  //     new selection MUST NOT be deleted!
  {
    const fx = await makeReplayRollbackFixture();
    let inRollback = false;
    let failReadOnce = true;
    const mRen = t.mock.method(fs, 'rename', async (src, dest, ...rest) => {
      if (dest === fx.joinRun) {
        // Save valid bomRev2 selection directly to disk (simulating external process save) before failing join-run
        const rev2Payload = JSON.stringify({
          id: fx.bomRev2.id, run: fx.rRun, pathIds: [fx.bomRev2.id],
          stage: 'bom', fingerprint: fx.bomRev2.fingerprint, partId: '', partName: '', viewId: null,
        });
        await origWriteFile5(fx.draftSelected, rev2Payload);
        inRollback = true;
        const e = new Error('EACCES: join-run denied 6a');
        e.code = 'EACCES';
        throw e;
      }
      return origRename(src, dest, ...rest);
    });
    const fsSync6a = await import('node:fs');
    const origReadFileSync6a = fsSync6a.default.readFileSync.bind(fsSync6a.default);
    const mRead = t.mock.method(fs, 'readFile', async (target, ...rest) => {
      if (inRollback && failReadOnce && target === fx.draftSelected) {
        failReadOnce = false;
        const e = new Error('EACCES: rollback ownership read denied 6a');
        e.code = 'EACCES';
        throw e;
      }
      return origReadFile(target, ...rest);
    });
    const mReadSync = t.mock.method(fsSync6a.default, 'readFileSync', (target, ...rest) => {
      if (inRollback && failReadOnce && target === fx.draftSelected) {
        failReadOnce = false;
        const e = new Error('EACCES: rollback ownership read denied 6a');
        e.code = 'EACCES';
        throw e;
      }
      return origReadFileSync6a(target, ...rest);
    });
    let err6a = null;
    try { await runReplayBuildClay(fx, new Set()); } catch (e) { err6a = e; }
    mRen.mock.restore();
    mRead.mock.restore();
    mReadSync.mock.restore();
    assert.ok(err6a);
    assert.ok(Array.isArray(err6a.cleanupErrors) && err6a.cleanupErrors.some(e => /6a/.test(e.message)));
    assert.equal(JSON.parse(await fs.readFile(fx.draftSelected, 'utf8')).id, fx.bomRev2.id);
  }

  // Prepare a genuine CLI selection outside the rollback. The injection runs
  // under the file lease, where starting a new project transaction is forbidden.
  // Commit the saved bytes at that boundary to exercise the ownership recheck.
  const prepareSelectionWrite = async fx => {
    const {atomicWrite} = await import('../server/server-blender.mjs');
    await agentCommand(fx.dir, fx.rRun, 'select', fx.bomRev2.id);
    const bytes = await fs.readFile(fx.draftSelected);
    await agentCommand(fx.dir, fx.rRun, 'select', fx.bomRev1.id);
    return () => atomicWrite(fx.draftSelected, bytes);
  };

  // 6b) Row 3: Ownership check initially passes, THEN the competing selection commit completes
  //     during `.tmp-*` staging before restore rename -> new selection MUST NOT be overwritten by old `bomRev1` snapshot!
  {
    const fx = await makeReplayRollbackFixture();
    const commitRev2 = await prepareSelectionWrite(fx);
    let inRollback = false;
    let injectedConcurrentSelect = false;
    const mRen = t.mock.method(fs, 'rename', async (src, dest, ...rest) => {
      if (!inRollback && dest === fx.joinRun) {
        inRollback = true;
        const e = new Error('EACCES: join-run denied 6b');
        e.code = 'EACCES';
        throw e;
      }
      return origRename(src, dest, ...rest);
    });
    const mWrite = t.mock.method(fs, 'writeFile', async (target, data, ...rest) => {
      if (inRollback && !injectedConcurrentSelect && typeof target === 'string' &&
          path.dirname(target) === fx.draft && path.basename(target).startsWith('.tmp-')) {
        injectedConcurrentSelect = true;
        await commitRev2();
      }
      return origWriteFile5(target, data, ...rest);
    });
    await assert.rejects(runReplayBuildClay(fx, new Set()), /join-run denied 6b/);
    mRen.mock.restore();
    mWrite.mock.restore();
    assert.equal(injectedConcurrentSelect, true);
    assert.equal(JSON.parse(await fs.readFile(fx.draftSelected, 'utf8')).id, fx.bomRev2.id);
    assert.equal((await agentCommand(fx.dir, fx.rRun, 'status')).current?.id, fx.bomRev2.id);
  }

  // 6c) Row 4: Ownership check initially passes, THEN the competing selection commit completes AND restore `.tmp-*` write
  //     throws `ENOSPC` -> `unlinkOnWriteFailure` re-verifies ownership and MUST NOT delete `bomRev2`!
  {
    const fx = await makeReplayRollbackFixture();
    const commitRev2 = await prepareSelectionWrite(fx);
    let inRollback = false;
    let injectedEnospc = false;
    const mRen = t.mock.method(fs, 'rename', async (src, dest, ...rest) => {
      if (!inRollback && dest === fx.joinRun) {
        inRollback = true;
        const e = new Error('EACCES: join-run denied 6c');
        e.code = 'EACCES';
        throw e;
      }
      return origRename(src, dest, ...rest);
    });
    const mWrite = t.mock.method(fs, 'writeFile', async (target, data, ...rest) => {
      if (inRollback && !injectedEnospc && typeof target === 'string' &&
          path.dirname(target) === fx.draft && path.basename(target).startsWith('.tmp-')) {
        injectedEnospc = true;
        await commitRev2();
        const e = new Error('ENOSPC: restore tmp write failed 6c');
        e.code = 'ENOSPC';
        throw e;
      }
      return origWriteFile5(target, data, ...rest);
    });
    let err6c = null;
    try { await runReplayBuildClay(fx, new Set()); } catch (e) { err6c = e; }
    mRen.mock.restore();
    mWrite.mock.restore();
    assert.ok(err6c);
    assert.equal(injectedEnospc, true);
    assert.ok(Array.isArray(err6c.cleanupErrors) && err6c.cleanupErrors.some(e => e.code === 'ENOSPC'));
    assert.equal(JSON.parse(await fs.readFile(fx.draftSelected, 'utf8')).id, fx.bomRev2.id);
  }

  // 6d) Row 5: `join-<run>.json` first `fs.unlink` hits `EBUSY`, during which another writer saves new content ->
  //     retry re-verifies ownership and MUST NOT delete the new `join-<run>.json`!
  {
    const ws6d = await tempDir(t);
    await fs.writeFile(path.join(ws6d, 'image.png'), png);
    const run6d = randomUUID();
    const bom6d = await recordArtifact(ws6d, run6d, {
      stage: 'bom',
      parts: [{id: 'wing_l', name: 'Left Wing'}, {id: 'wing_r', name: 'Right Wing', mirrorOf: 'wing_l'}],
    });
    await agentCommand(ws6d, run6d, 'select', bom6d.id);
    const joinRun6d = path.join(ws6d, `join-${run6d}.json`);
    const joinMain6d = path.join(ws6d, 'join.json');

    let failJoinMain = true;
    let firstUnlinkBusy = true;
    const mRen = t.mock.method(fs, 'rename', async (src, dest, ...rest) => {
      if (failJoinMain && dest === joinMain6d) {
        failJoinMain = false;
        const e = new Error('EACCES: join.json denied 6d');
        e.code = 'EACCES';
        throw e;
      }
      return origRename(src, dest, ...rest);
    });
    const mUnlink = t.mock.method(fs, 'unlink', async target => {
      if (firstUnlinkBusy && target === joinRun6d) {
        firstUnlinkBusy = false;
        await origWriteFile5(joinRun6d, '{"concurrentJoinRun":true}');
        const e = new Error('EBUSY: first unlink busy 6d');
        e.code = 'EBUSY';
        throw e;
      }
      return origUnlink(target);
    });
    const aud6d = new Set();
    await assert.rejects(
      runParallelParts({
        dir: ws6d, draftDir: ws6d, run: run6d,
        settings: {...s90, concurrency: 2, maxIterations: 2},
        assertCurrent() {}, onState() {}, audited: aud6d,
        execute: ({part}) => buildPrimaryStages(ws6d, bom6d.id, part, aud6d),
      }),
      /join\.json denied 6d/
    );
    mRen.mock.restore();
    mUnlink.mock.restore();
    assert.equal(firstUnlinkBusy, false);
    assert.equal(await fs.readFile(joinRun6d, 'utf8'), '{"concurrentJoinRun":true}');
  }

  // 7a) P1-01-R3 Scenario A: Concurrent `select(bomRev2)` completes AFTER mirrors finish AND AFTER initial baseline check
  //     (specifically during `refinementProgress()` before `draftSelectedFile` commit lock is acquired) ->
  //     stale batch MUST abort with `Shared input changed` WITHOUT overwriting `bomRev2` or rolling back to `bomRev1`!
  {
    const fx = await makeReplayRollbackFixture();
    let mirrorsCompleted = false;
    let baselinePassedAfterMirrors = false;
    let injectedDuringProgress = false;
    const mRead = t.mock.method(fs, 'readFile', async (target, ...rest) => {
      const res = await origReadFile(target, ...rest);
      if (mirrorsCompleted && target === fx.draftSelected) baselinePassedAfterMirrors = true;
      if (baselinePassedAfterMirrors && !injectedDuringProgress && typeof target === 'string' && path.basename(target) === 'model.fbx') {
        injectedDuringProgress = true;
        await agentCommand(fx.dir, fx.rRun, 'select', fx.bomRev2.id);
      }
      return res;
    });
    const aud7a = new Set();
    await assert.rejects(
      runParallelParts({
        dir: fx.dir, draftDir: fx.draft, run: fx.rRun, spec: fx.rSpec,
        settings: {...s90, concurrency: 2, maxIterations: 2},
        assertCurrent() {},
        onState(b) {
          if (b.parts.find(p => p.partId === 'wing_r')?.status === 'completed') mirrorsCompleted = true;
        },
        audited: aud7a,
        execute: async ({part}) => {
          const id = randomUUID();
          const f = path.join(fx.dir, id);
          await fs.mkdir(f, {recursive: true});
          await fs.writeFile(path.join(f, 'model.fbx'), mesh);
          await fs.writeFile(path.join(f, 'build.py'), script);
          await fs.writeFile(path.join(f, 'receipt.json'), JSON.stringify({
            id, stage: 'clay', partId: part.partId, partName: 'Left Wing', parent: fx.bomRev1.id,
            faces: 6, sha256: hash(mesh), fingerprint: hash(id), resources: {'build.py': hash(script)},
            score: 95, createdBy: part.runId, createdAt: new Date().toISOString(),
          }));
          aud7a.add(id);
          await agentCommand(fx.dir, part.runId, 'select', id);
        },
      }),
      /Shared input changed while building parts/
    );
    mRead.mock.restore();
    assert.equal(mirrorsCompleted, true);
    assert.equal(injectedDuringProgress, true);
    assert.equal(JSON.parse(await fs.readFile(fx.draftSelected, 'utf8')).id, fx.bomRev2.id);
    assert.equal((await agentCommand(fx.dir, fx.rRun, 'status')).current?.id, fx.bomRev2.id);
  }

  // 7b) P1-01-R3 Scenario B & P2-02: Spawn a REAL separate OS Node child process (`child.pid !== process.pid`,
  //     zero shared memory / Maps / AsyncLocalStorage!) while paused right before rollback `fs.rename` and `fs.unlink`.
  //     Keep all assertions OUTSIDE production `try/catch` and assert `err.cleanupErrors === undefined`!
  {
    const {spawn} = await import('node:child_process');
    const blenderAgentUrl = new URL('../scripts/blender-agent.mjs', import.meta.url).href;
    const serverBlenderUrl = new URL('../server/server-blender.mjs', import.meta.url).href;

    const spawnExternalNode = code => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let stdout = '';
      let stderr = '';
      let exited = false;
      let exitCode = null;
      let onReady;
      const readyPromise = new Promise(resolve => { onReady = resolve; });
      child.stdout.on('data', chunk => {
        stdout += chunk.toString('utf8');
        if (stdout.includes('ENTERING_LOCK')) onReady();
      });
      child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
      const exitPromise = new Promise((resolve, reject) => {
        child.on('error', reject);
        child.on('exit', code => {
          exited = true;
          exitCode = code;
          onReady();
          resolve({code, stdout, stderr});
        });
      });
      return {child, readyPromise, exitPromise, hasExited: () => exited, getExitCode: () => exitCode};
    };

    const fx = await makeReplayRollbackFixture();
    let inRollback = false;
    let pausedRenameOnce = false;
    let procSelect = null;
    let childExitedWhileRenameLocked = null;
    const mRen = t.mock.method(fs, 'rename', async (src, dest, ...rest) => {
      if (!inRollback && dest === fx.joinRun) {
        inRollback = true;
        const e = new Error('EACCES: join-run denied 7b');
        e.code = 'EACCES';
        throw e;
      }
      if (inRollback && !pausedRenameOnce && dest === fx.draftSelected) {
        pausedRenameOnce = true;
        procSelect = spawnExternalNode([
          `import {agentCommand} from ${JSON.stringify(blenderAgentUrl)};`,
          'process.stdout.write("ENTERING_LOCK\\n");',
          `await agentCommand(${JSON.stringify(fx.dir)}, ${JSON.stringify(fx.rRun)}, "select", ${JSON.stringify(fx.bomRev2.id)});`,
          'process.stdout.write("DONE\\n");',
        ].join('\n'));
        await procSelect.readyPromise;
        await new Promise(resolve => setTimeout(resolve, 60));
        childExitedWhileRenameLocked = procSelect.hasExited();
      }
      return origRename(src, dest, ...rest);
    });
    let err7b1 = null;
    try { await runReplayBuildClay(fx, new Set()); } catch (e) { err7b1 = e; }
    mRen.mock.restore();
    assert.ok(err7b1 && /join-run denied 7b/.test(err7b1.message));
    assert.equal(err7b1.cleanupErrors, undefined, 'Zero swallowed assertion/cleanup errors allowed!');
    assert.ok(procSelect);
    assert.equal(childExitedWhileRenameLocked, false, 'Real child process MUST block on .lock-selected.json.lck during rollback rename!');
    const selRes = await procSelect.exitPromise;
    assert.equal(selRes.code, 0, selRes.stderr);
    assert.equal(JSON.parse(await fs.readFile(fx.draftSelected, 'utf8')).id, fx.bomRev2.id);

    // Real child process across rollback `fs.unlink` (`join-<run>.json`)!
    const ws7u = await tempDir(t);
    await fs.writeFile(path.join(ws7u, 'image.png'), png);
    const run7u = randomUUID();
    const bom7u = await recordArtifact(ws7u, run7u, {
      stage: 'bom',
      parts: [{id: 'wing_l', name: 'Left Wing'}, {id: 'wing_r', name: 'Right Wing', mirrorOf: 'wing_l'}],
    });
    await agentCommand(ws7u, run7u, 'select', bom7u.id);
    const joinRun7u = path.join(ws7u, `join-${run7u}.json`);
    const joinMain7u = path.join(ws7u, 'join.json');
    let failJoinMain7u = true;
    let pausedUnlinkOnce = false;
    let procUnlink = null;
    let childExitedWhileUnlinkLocked = null;
    const mRen7u = t.mock.method(fs, 'rename', async (src, dest, ...rest) => {
      if (failJoinMain7u && dest === joinMain7u) {
        failJoinMain7u = false;
        const e = new Error('EACCES: join.json denied 7b-unlink');
        e.code = 'EACCES';
        throw e;
      }
      return origRename(src, dest, ...rest);
    });
    const mUnlink7u = t.mock.method(fs, 'unlink', async target => {
      if (!pausedUnlinkOnce && target === joinRun7u) {
        pausedUnlinkOnce = true;
        procUnlink = spawnExternalNode([
          `import {atomicWrite} from ${JSON.stringify(serverBlenderUrl)};`,
          'process.stdout.write("ENTERING_LOCK\\n");',
          `await atomicWrite(${JSON.stringify(joinRun7u)}, '{"childProcessSaved":true}');`,
          'process.stdout.write("DONE\\n");',
        ].join('\n'));
        await procUnlink.readyPromise;
        await new Promise(resolve => setTimeout(resolve, 60));
        childExitedWhileUnlinkLocked = procUnlink.hasExited();
      }
      return origUnlink(target);
    });
    const aud7u = new Set();
    let err7b2 = null;
    try {
      await runParallelParts({
        dir: ws7u, draftDir: ws7u, run: run7u,
        settings: {...s90, concurrency: 2, maxIterations: 2},
        assertCurrent() {}, onState() {}, audited: aud7u,
        execute: ({part}) => buildPrimaryStages(ws7u, bom7u.id, part, aud7u),
      });
    } catch (e) { err7b2 = e; }
    mRen7u.mock.restore();
    mUnlink7u.mock.restore();
    assert.ok(err7b2 && /join\.json denied 7b-unlink/.test(err7b2.message));
    assert.equal(err7b2.cleanupErrors, undefined);
    assert.ok(procUnlink);
    assert.equal(childExitedWhileUnlinkLocked, false, 'Real child process MUST block on .lock-join-*.lck during rollback unlink!');
    const ulRes = await procUnlink.exitPromise;
    assert.equal(ulRes.code, 0, ulRes.stderr);
    assert.equal(await fs.readFile(joinRun7u, 'utf8'), '{"childProcessSaved":true}');
  }

  // 7c) P2-01 (Round 27): Failed `ENOSPC` concurrent `atomicWrite` followed by rollback restores `bomRev1`!
  {
    const {atomicWrite} = await import('../server/server-blender.mjs');
    const fx = await makeReplayRollbackFixture();
    let triggeredFailedWrite = false;
    let failTmpEnospcOnce = false;
    const mWrite = t.mock.method(fs, 'writeFile', async (target, data, ...rest) => {
      if (failTmpEnospcOnce && typeof target === 'string' && path.basename(target).startsWith('.tmp-')) {
        failTmpEnospcOnce = false;
        const e = new Error('ENOSPC: transient concurrent write failed 7c');
        e.code = 'ENOSPC';
        throw e;
      }
      return origWriteFile5(target, data, ...rest);
    });
    const mRen = t.mock.method(fs, 'rename', async (src, dest, ...rest) => {
      if (!triggeredFailedWrite && dest === fx.joinRun) {
        triggeredFailedWrite = true;
        failTmpEnospcOnce = true;
        await assert.rejects(atomicWrite(fx.draftSelected, '{"failedAttempt":true}'), /ENOSPC/);
        const e = new Error('EACCES: join-run denied 7c');
        e.code = 'EACCES';
        throw e;
      }
      return origRename(src, dest, ...rest);
    });
    await assert.rejects(runReplayBuildClay(fx, new Set()), /join-run denied 7c/);
    mWrite.mock.restore();
    mRen.mock.restore();
    assert.equal(triggeredFailedWrite, true);
    assert.equal(JSON.parse(await fs.readFile(fx.draftSelected, 'utf8')).id, fx.bomRev1.id);
    assert.equal((await agentCommand(fx.dir, fx.rRun, 'status')).current?.id, fx.bomRev1.id);
  }

  // 7d) Round 28 P1-01 & P1-02 & P2-01:
  //     - Pre-existing >30s regular file or >30s non-empty directory at `.lock-*.lck` is NEVER deleted!
  //     - Active lock >30s (held by live PID) is NEVER stolen as an orphan!
  //     - Rollback lock `EACCES` or `EBUSY` timeout NEVER performs lockless overwrite, NEVER overwrites original `join` error,
  //       records lock error in `cleanupErrors`, restores `branch.json`, and rolls back all mirrors & `audited`!
  {
    const {withFileWriteLock} = await import('../server/server-blender.mjs');
    const lockTestDir = await tempDir(t);
    const oldDate = new Date(Date.now() - 120000);

    // Pre-existing >30s regular file at lock path -> rejected with EEXIST, file untouched!
    const targetA = path.join(lockTestDir, 'a.json');
    const lockA = path.join(lockTestDir, '.lock-a.json.lck');
    await fs.writeFile(lockA, 'user-important-file');
    await fs.utimes(lockA, oldDate, oldDate);
    await assert.rejects(withFileWriteLock(targetA, async () => {}, {timeoutMs: 60}), /unrecognized file/);
    assert.equal(await fs.readFile(lockA, 'utf8'), 'user-important-file');

    // Pre-existing >30s non-empty directory at lock path -> rejected with EISDIR, directory & inner file untouched!
    const targetB = path.join(lockTestDir, 'b.json');
    const lockB = path.join(lockTestDir, '.lock-b.json.lck');
    await fs.mkdir(lockB);
    await fs.writeFile(path.join(lockB, 'keep.txt'), 'keep-inner-file');
    await fs.utimes(lockB, oldDate, oldDate);
    await assert.rejects(withFileWriteLock(targetB, async () => {}, {timeoutMs: 60}), /non-regular lock path/);
    assert.equal(await fs.readFile(path.join(lockB, 'keep.txt'), 'utf8'), 'keep-inner-file');

    // Active lock held by live PID whose mtime/createdAt is backdated by 120s -> NEVER stolen, times out cleanly with EBUSY!
    const targetC = path.join(lockTestDir, 'c.json');
    const lockC = path.join(lockTestDir, '.lock-c.json.lck');
    let releaseC;
    const heldReady = new Promise(resolve => {
      withFileWriteLock(targetC, async () => {
        await fs.utimes(lockC, oldDate, oldDate);
        resolve();
        await new Promise(r => { releaseC = r; });
      });
    });
    await heldReady;
    const isolatedSrv = await import(`../server/server-blender.mjs?lockcheck=${Date.now()}`);
    await assert.rejects(isolatedSrv.withFileWriteLock(targetC, async () => {}, {timeoutMs: 80}), {code: 'EBUSY'});
    releaseC();
    await new Promise(r => setTimeout(r, 20));

    // Rollback lock timeout (`EBUSY`) & `EACCES` on `selected.json` lock:
    // Preserves `bomRev2` (zero lockless overwrite!), preserves original `join` `EACCES`, populates `cleanupErrors`,
    // restores `branch.json`, and rolls back all mirrors & `audited`!
    const fx = await makeReplayRollbackFixture();
    const origBranchText = await fs.readFile(path.join(fx.draft, 'branch.json'), 'utf8');
    const prevLockTimeout = process.env.MORPHOGEM_FILE_LOCK_TIMEOUT_MS;
    const restoreLockTimeout = () => {
      if (prevLockTimeout === undefined) delete process.env.MORPHOGEM_FILE_LOCK_TIMEOUT_MS;
      else process.env.MORPHOGEM_FILE_LOCK_TIMEOUT_MS = prevLockTimeout;
    };
    let releaseExtLock = null;
    let inRollback7d = false;
    let lockedDuringRollback7d = false;
    const mRen = t.mock.method(fs, 'rename', async (src, dest, ...rest) => {
      if (!inRollback7d && dest === fx.joinRun) {
        inRollback7d = true;
        // Only the rollback contender should time out. Branch creation and
        // the external writer need their normal lock acquisition deadline.
        process.env.MORPHOGEM_FILE_LOCK_TIMEOUT_MS = '80';
        const e = new Error('EACCES: original join-run failure 7d');
        e.code = 'EACCES';
        throw e;
      }
      return origRename(src, dest, ...rest);
    });
    const origMkdir7d = fs.mkdir.bind(fs);
    const mMkdir7d = t.mock.method(fs, 'mkdir', async (target, ...rest) => {
      // Right as rollback enters `restoreFileSnapshot(fx.draftSelected)` (after commit lock was released!),
      // an external holder selects `bomRev2` and holds `.lock-selected.json.lck` past rollback's lock timeout!
      if (inRollback7d && !lockedDuringRollback7d &&
          target === path.join(fx.draft, '.lock-selected.json.lck')) {
        lockedDuringRollback7d = true;
        restoreLockTimeout(); // The rollback lock already captured its 80 ms deadline.
        await isolatedSrv.atomicWrite(fx.draftSelected, JSON.stringify({
          id: fx.bomRev2.id, run: fx.rRun, pathIds: [fx.bomRev2.id],
          stage: 'bom', fingerprint: fx.bomRev2.fingerprint, partId: '', partName: '', viewId: null,
        }));
        await new Promise(resolve => {
          isolatedSrv.withFileWriteLock(fx.draftSelected, async () => {
            resolve();
            await new Promise(r => { releaseExtLock = r; });
          });
        });
      }
      return origMkdir7d(target, ...rest);
    });
    const aud7d = new Set();
    let err7d = null;
    try {
      await runReplayBuildClay(fx, aud7d);
    } catch (e) {
      err7d = e;
    } finally {
      if (releaseExtLock) releaseExtLock();
      restoreLockTimeout();
      mRen.mock.restore();
      mMkdir7d.mock.restore();
      await new Promise(r => setTimeout(r, 20));
    }
    assert.ok(err7d);
    assert.match(err7d.message, /original join-run failure 7d/);
    assert.equal(lockedDuringRollback7d, true);
    assert.ok(Array.isArray(err7d.cleanupErrors) && err7d.cleanupErrors.some(e => e.code === 'EBUSY'));
    assert.equal(JSON.parse(await fs.readFile(fx.draftSelected, 'utf8')).id, fx.bomRev2.id);
    assert.equal(await fs.readFile(path.join(fx.draft, 'branch.json'), 'utf8'), origBranchText);
    assert.equal(aud7d.size, 1, 'Mirror audit tag MUST be purged even when selected.json lock timed out!');
    assert.equal(
      (await agentCommand(fx.dir, fx.rRun, 'status')).versions.some(v => v.partId === 'wing_r' && v.parent === fx.bomRev1.id),
      false,
      'Rolled-back mirror version under bomRev1 MUST NOT appear in CLI status!'
    );
    const wingRReceipts = (await fs.readdir(fx.dir)).filter(n => /^[a-f0-9-]{36}$/i.test(n));
    for (const id of wingRReceipts) {
      const r = JSON.parse(await fs.readFile(path.join(fx.dir, id, 'receipt.json'), 'utf8'));
      assert.notEqual(r.partId === 'wing_r' && r.parent === fx.bomRev1.id, true);
    }
  }
});

test('review #29 regressions: orphan lock multi-contender reclaim (P1-01), all-target-file merge lock baseline check (P1-02), cross-process same-content recommit preservation (P1-03), in-process queue timeout (P2-01), expired AsyncLocalStorage lease invalidation (P2-02), ENOSPC partial lockfile cleanup (P2-03), score range & demotion consistency bounds (P2-04), deleted selection Trace clear (P2-05), and stale metric rulers purge (P2-06)', async t => {
  const {withFileWriteLock, atomicWrite} = await import('../server/server-blender.mjs');
  const {agentCommand, ensureMetricRulers} = await import('../scripts/blender-agent.mjs');
  const {recordArtifact} = await import('../scripts/agent-artifacts.mjs');
  const {runParallelParts} = await import('../scripts/agent-parallel.mjs');
  const {readAgentTrace} = await import('../server/server-agent-trace.mjs');
  const {encodeRgbaPng} = await import('../scripts/mask-and-ratio-guides.mjs');
  const {execFile} = await import('node:child_process');
  const {promisify} = await import('node:util');
  const {createHash} = await import('node:crypto');
  const execFileAsync = promisify(execFile);
  const hash = b => createHash('sha256').update(b).digest('hex');

  const png = encodeRgbaPng(16, 16, new Uint8Array(16 * 16 * 4).fill(200));
  const mesh = Buffer.alloc(80);
  mesh.write('Kaydara FBX Binary  \0');
  mesh.writeUInt32LE(7400, 23);
  const script = '# r29';
  const s90 = modelSettings({clayThreshold: 90, coloringThreshold: 90, materialThreshold: 90});

  const origWriteFile = fs.writeFile.bind(fs);
  const origUnlink = fs.unlink.bind(fs);
  const origRename = fs.rename.bind(fs);
  const origReadFile = fs.readFile.bind(fs);

  // 1) P2-04: Out-of-range scores (<0 or >100) and unbacked `postDemotionScore` without `demotedViews` fail closed as `corruptAudit`!
  const validBlind80 = {proofVerified: true, agentScore: 80, rubric: {shape: 8, volume: 8, clean: 8}, weakest: 8};
  for (const [rec, aud] of [
    [{stage: 'clay', score: 108}, validBlind80],
    [{stage: 'clay', score: -1}, validBlind80],
    [{stage: 'clay', score: 40}, {...validBlind80, postDemotionScore: 100}],
    [{stage: 'clay', score: 98}, {...validBlind80, demotedViews: ['bottom'], postDemotionScore: 108}],
    [{stage: 'clay', score: 95, quality: {claySubscores: {geometryFitPct: 120, true3dStructurePct: 90}}}, validBlind80],
  ]) {
    const q = evaluateQuality(rec, aud, s90);
    assert.equal(q.corruptAudit, true);
    assert.equal(q.hardVeto, true);
    assert.equal(q.passed, false);
    assert.equal(q.effectiveScore, null);
    assert.equal(q.fusedScore, null);
  }

  // 2) P2-05: When selected checkpoint directory is physically deleted, `readAgentTrace` clears `selectedId` to `''` matching CLI `status`!
  {
    const wsTrace = await tempDir(t);
    const runT = randomUUID();
    const keepId = randomUUID();
    const deletedId = randomUUID();
    await fs.mkdir(path.join(wsTrace, keepId), {recursive: true});
    await fs.writeFile(path.join(wsTrace, keepId, 'receipt.json'), JSON.stringify({
      id: keepId, stage: 'clay', createdBy: runT, createdAt: new Date().toISOString(), faces: 6,
    }));
    await fs.writeFile(path.join(wsTrace, 'selected.json'), JSON.stringify({id: deletedId, run: runT, stage: 'coloring'}));
    const trace = await readAgentTrace(wsTrace, s90);
    assert.equal(trace.selectedId, '');
    const st = await agentCommand(wsTrace, runT, 'status');
    assert.equal(st.current, null);
  }

  // 3) P2-01 (in-process FIFO queue deadline): `timeoutMs: 25` MUST reject within <90ms even when waiting on same-process holder!
  {
    const dirL = await tempDir(t);
    const targetL = path.join(dirL, 'queue-timeout.json');
    let releaseHolder;
    const holderEntered = new Promise(resolve => {
      withFileWriteLock(targetL, async () => {
        resolve();
        await new Promise(r => { releaseHolder = r; });
      });
    });
    await holderEntered;
    const t0 = Date.now();
    let enteredSecond = false;
    await assert.rejects(
      withFileWriteLock(targetL, async () => { enteredSecond = true; }, {timeoutMs: 25}),
      {code: 'EBUSY'}
    );
    const elapsed = Date.now() - t0;
    assert.equal(enteredSecond, false);
    assert.ok(elapsed < 120, `In-process queue wait must respect timeoutMs=25, took ${elapsed}ms`);
    releaseHolder();
    await new Promise(r => setTimeout(r, 15));
  }

  // 4) P2-02 (AsyncLocalStorage lease invalidation): Delayed detached task spawned inside `withFileWriteLock`
  //    MUST NOT bypass mutual exclusion after the outer lock has released and another holder acquired it!
  {
    const dirA = await tempDir(t);
    const targetA = path.join(dirA, 'als-lease.json');
    let detachedPromise = null;
    let holder2Active = false;
    let overlapDetected = false;
    let releaseHolder2;

    await withFileWriteLock(targetA, async () => {
      // Spawn a detached timer inside `heldFileWriteKeys.run(...)` without awaiting it here!
      detachedPromise = new Promise(resolve => {
        setTimeout(() => {
          withFileWriteLock(targetA, async () => {
            if (holder2Active) overlapDetected = true;
          }).then(resolve, resolve);
        }, 40);
      });
    });

    const holder2Ready = new Promise(resolve => {
      withFileWriteLock(targetA, async () => {
        holder2Active = true;
        resolve();
        await new Promise(r => { releaseHolder2 = r; });
        holder2Active = false;
      });
    });
    await holder2Ready;
    await new Promise(r => setTimeout(r, 70));
    releaseHolder2();
    await detachedPromise;
    assert.equal(overlapDetected, false, 'Detached async task from expired lock scope MUST wait for current holder!');
  }

  // 5) P1-02 & P2-03 & Round 35 P1-01 (`fs.mkdir` + `fs.rmdir` zero-overwrite, zero-unlink lock acquisition):
  {
    const origMkdir = fs.mkdir.bind(fs);
    const origRmdir = fs.rmdir.bind(fs);
    const origRm = fs.rm.bind(fs);
    const dirE = await tempDir(t);

    // 5a) Pre-existing regular file at lock path + `EMFILE` on `fs.mkdir` -> file MUST survive untouched!
    const targetEmfile = path.join(dirE, 'emfile-target.json');
    const lockEmfile = path.join(dirE, '.lock-emfile-target.json.lck');
    await fs.writeFile(lockEmfile, 'preexisting-user-data');
    let failEmfileOnce = true;
    const mMkdirEmfile = t.mock.method(fs, 'mkdir', async (target, ...rest) => {
      if (failEmfileOnce && target === lockEmfile) {
        failEmfileOnce = false;
        const e = new Error('EMFILE: too many open files');
        e.code = 'EMFILE';
        throw e;
      }
      return origMkdir(target, ...rest);
    });
    await assert.rejects(withFileWriteLock(targetEmfile, async () => {}), {code: 'EMFILE'});
    mMkdirEmfile.mock.restore();
    assert.equal(await fs.readFile(lockEmfile, 'utf8'), 'preexisting-user-data');

    // 5b) Zero-delete flat leaf `fs.mkdir` ticket lock:
    const {resolveLockTicketPrefix} = await import('../server/server-blender.mjs');
    const infoCache = new Map();
    const ticketInfoFor = async (dirPath, base) => {
      const full = path.join(dirPath, base);
      if (!infoCache.has(full)) infoCache.set(full, await resolveLockTicketPrefix(full));
      return infoCache.get(full);
    };
    const isFlatKind = async (target, dirPath, base, kind) => {
      if (typeof target !== 'string') return false;
      const info = await ticketInfoFor(dirPath, base);
      return path.dirname(target) === info.shardDir && path.basename(target).startsWith(`${info.prefix}${kind}-`);
    };

    const targetE = path.join(dirE, 'enospc-lock.json');
    let failInnerMkdirOnce = true;
    const mMkdirEnospc = t.mock.method(fs, 'mkdir', async (target, ...rest) => {
      if (failInnerMkdirOnce && await isFlatKind(target, dirE, 'enospc-lock.json', 'acq')) {
        failInnerMkdirOnce = false;
        const e = new Error('ENOSPC: partial owner mkdir');
        e.code = 'ENOSPC';
        throw e;
      }
      return origMkdir(target, ...rest);
    });
    await assert.rejects(withFileWriteLock(targetE, async () => {}), {code: 'ENOSPC'});
    mMkdirEnospc.mock.restore();
    // Round 39 P2-02: Even from an isolated module / process while current PID remains alive, ticket #1 is not stranded!
    const isoAfterAcqFail = await import(`../server/server-blender.mjs?afterAcqFail=${Date.now()}`);
    globalThis[Symbol.for('morphogem.releasedFileLockTokens')]?.clear();
    let acquiredAfterRecovery = false;
    await isoAfterAcqFail.withFileWriteLock(targetE, async () => { acquiredAfterRecovery = true; }, {timeoutMs: 120});
    assert.equal(acquiredAfterRecovery, true);

    // Round 35 P1-01 Row 2: Replace `lockE2` with an ordinary file right when `acq-*` fails with `ENOSPC` -> file survives untouched!
    const targetE2 = path.join(dirE, 'enospc-replace.json');
    const lockE2 = path.join(dirE, '.lock-enospc-replace.json.lck');
    let failInner2 = true;
    const mMkdirReplace = t.mock.method(fs, 'mkdir', async (target, ...rest) => {
      if (failInner2 && await isFlatKind(target, dirE, 'enospc-replace.json', 'acq')) {
        failInner2 = false;
        await origRm(lockE2, {recursive: true, force: true});
        await origWriteFile(lockE2, 'unlocked-ordinary-file-at-lock');
        const e = new Error('ENOSPC: partial owner mkdir 2');
        e.code = 'ENOSPC';
        throw e;
      }
      return origMkdir(target, ...rest);
    });
    await assert.rejects(withFileWriteLock(targetE2, async () => {}), {code: 'ENOSPC'});
    mMkdirReplace.mock.restore();
    assert.equal(await fs.readFile(lockE2, 'utf8'), 'unlocked-ordinary-file-at-lock');
    await origRm(lockE2, {force: true});

    // Round 39 P2-01 & Round 40 P2-02: Replace ANY flat lock directory (`.lock-*`, `.lock-boot-*`, `.mglk-*-prep-*`,
    // `.mglk-*-seq-*`, `.mglk-*-seal-*`, `.mglk-*-acq-*`, `.mglk-*-rel-*`) immediately after its `fs.mkdir` on a
    // full successful write -> EVERY replacement user directory survives completely empty (`[]`) with unmodified timestamps!
    const wsFlatRep = await tempDir(t);
    const targetWin1Ok = path.join(wsFlatRep, 'p201-success-replace.json');
    const infoWin1 = await resolveLockTicketPrefix(targetWin1Ok);
    const customTimeSec = 1650000123;
    const replacedLeafDirs = new Map();
    const mWin1Ok = t.mock.method(fs, 'mkdir', async (target, ...rest) => {
      const r = await origMkdir(target, ...rest);
      const isTargetWorkspaceLeaf = (
        typeof target === 'string' &&
        path.dirname(target) === wsFlatRep &&
        /^\.lock-/.test(path.basename(target))
      );
      const isTargetLedgerLeaf = (
        typeof target === 'string' &&
        path.dirname(target) === infoWin1.shardDir &&
        path.basename(target).startsWith(infoWin1.prefix)
      );
      if ((isTargetWorkspaceLeaf || isTargetLedgerLeaf) && !replacedLeafDirs.has(target)) {
        await origRmdir(target);
        await origMkdir(target);
        await fs.utimes(target, customTimeSec, customTimeSec);
        replacedLeafDirs.set(target, await fs.lstat(target));
      }
      return r;
    });
    await atomicWrite(targetWin1Ok, '{"successWithoutModifyingUserDir":true}');
    mWin1Ok.mock.restore();
    assert.equal(await fs.readFile(targetWin1Ok, 'utf8'), '{"successWithoutModifyingUserDir":true}');
    assert.equal(replacedLeafDirs.size, 7, `Expected all 7 flat leaf directories tested, got ${replacedLeafDirs.size}`);
    for (const [leafPath, expectedSt] of replacedLeafDirs.entries()) {
      const afterSt = await fs.lstat(leafPath);
      assert.equal(afterSt.isDirectory(), true);
      assert.equal(afterSt.ino, expectedSt.ino, `Replaced leaf ${path.basename(leafPath)} MUST NOT be deleted!`);
      assert.deepEqual(await fs.readdir(leafPath), [], `Replaced leaf ${path.basename(leafPath)} MUST remain empty!`);
      assert.equal(Math.floor(afterSt.mtimeMs / 1000), customTimeSec, `Replaced leaf ${path.basename(leafPath)} mtime MUST NOT change!`);
    }

    // Round 40 P1-01 (strengthened for authoritative kernel-backed mutual exclusion, Round 47):
    // When replaceable flat tickets are wiped while Writer A holds the lock:
    // 1) Writer B remains strictly BLOCKED while Writer A is still active (`bEnteredWhileAActive === false`)!
    // 2) Even if a replacement `seq-000000000001` + `seal-000000000001` exists on disk when Writer A exits,
    //    Writer A's release detects ownership mismatch (`EEXIST`) and NEVER marks the replacement `seal-1` abandoned!
    // 3) Writer B enters only AFTER Writer A exits, and Writer C remains blocked while Writer B is active!
    const isoW1 = await import(`../server/server-blender.mjs?r40p1a=${Date.now()}`);
    const isoW2 = await import(`../server/server-blender.mjs?r40p1b=${Date.now() + 1}`);
    const isoW3 = await import(`../server/server-blender.mjs?r40p1c=${Date.now() + 2}`);
    const wsR40P1 = await tempDir(t);
    const targetR40P1 = path.join(wsR40P1, 'r40-p101.json');
    const infoR40P1 = await resolveLockTicketPrefix(targetR40P1);
    let notifyAIn;
    const aEntered = new Promise(r => { notifyAIn = r; });
    let releaseA;
    let aStillInside = false;
    const pWriterA = isoW1.withFileWriteLock(targetR40P1, async () => {
      aStillInside = true;
      notifyAIn();
      await new Promise(r => { releaseA = r; });
      aStillInside = false;
    });
    await aEntered;
    // Wipe A's replaceable flat tickets while A is still inside its callback!
    for (const name of await fs.readdir(infoR40P1.shardDir)) {
      if (name.startsWith(infoR40P1.prefix)) {
        await origRm(path.join(infoR40P1.shardDir, name), {recursive: true, force: true});
      }
    }
    let notifyBIn;
    const bEntered = new Promise(r => { notifyBIn = r; });
    let releaseB;
    let bEnteredWhileAActive = false;
    let bStillInside = false;
    let overlapBC = false;
    const pWriterB = isoW2.withFileWriteLock(targetR40P1, async () => {
      if (aStillInside) bEnteredWhileAActive = true;
      bStillInside = true;
      notifyBIn();
      await new Promise(r => { releaseB = r; });
      bStillInside = false;
    });
    await new Promise(r => setTimeout(r, 45));
    assert.equal(bEnteredWhileAActive, false, 'Authoritative lock MUST keep Writer B blocked while Writer A is active!');
    assert.equal(bStillInside, false);
    // Inject a replacement `seal-000000000001` before A releases to verify A NEVER stamps abandonment mtime on it!
    const repSeal1 = path.join(infoR40P1.shardDir, `${infoR40P1.prefix}seal-000000000001`);
    await origMkdir(repSeal1);
    // Trigger A's release -> A detects missing `acq` (`EEXIST`), leaves `repSeal1` untouched, and B enters on `seq-2`!
    releaseA();
    await assert.rejects(pWriterA, {code: 'EEXIST'});
    assert.notEqual(
      Math.floor((await fs.lstat(repSeal1)).mtimeMs / 1000),
      4250000000,
      'Release fallback after ownership mismatch MUST NEVER stamp abandonment mtime on replacement seal-1!'
    );
    await bEntered;
    assert.equal(bEnteredWhileAActive, false);
    const pWriterC = isoW3.withFileWriteLock(targetR40P1, async () => {
      if (bStillInside) overlapBC = true;
    });
    await new Promise(r => setTimeout(r, 70));
    releaseB();
    await Promise.all([pWriterB, pWriterC]);
    assert.equal(overlapBC, false, 'Release fallback after replacement MUST NEVER invalidate Writer B active lease!');

    // Round 40 P2-01: Real contender B loses `seq-1` (`EEXIST`) while winner A holds `seq-1`, persisting `drop-1`!
    // When winner A terminates abruptly before sealing (`acq` never created / simulated dead PID), contender C
    // recovers immediately EVEN WHILE losing contender B's PID (`process.pid`) remains alive!
    const wsR40Lose = await tempDir(t);
    const targetR40Lose = path.join(wsR40Lose, 'r40-loser-prep.json');
    const infoLose = await resolveLockTicketPrefix(targetR40Lose);
    await origMkdir(infoLose.bootDir);
    await origMkdir(infoLose.lockDir);
    // Simulate live winner (`process.pid` with an active token temporarily) so contender B loses `seq-1` and writes `drop-*`:
    const tempWinnerTok = randomUUID();
    const activeSetForLose = globalThis[Symbol.for('morphogem.activeFileLockTokens')];
    if (!globalThis[Symbol.for('morphogem.issuedFileLockTokens')]) {
      globalThis[Symbol.for('morphogem.issuedFileLockTokens')] = new Set();
    }
    const issuedSetForLose = globalThis[Symbol.for('morphogem.issuedFileLockTokens')];
    issuedSetForLose.add(tempWinnerTok);
    activeSetForLose.add(tempWinnerTok);
    await origMkdir(path.join(infoLose.shardDir, `${infoLose.prefix}prep-000000000001-${process.pid}_0-${tempWinnerTok}`));
    // Also force contender B into `tryClaimTicket(seq = 1)` by only creating `seq-1` inside `fs.mkdir(prep-1)` of B!
    let injectedWinnerSeq1 = false;
    const mInjectSeq1 = t.mock.method(fs, 'mkdir', async (target, ...rest) => {
      const r = await origMkdir(target, ...rest);
      if (!injectedWinnerSeq1 && typeof target === 'string' &&
          path.dirname(target) === infoLose.shardDir &&
          path.basename(target).startsWith(`${infoLose.prefix}prep-000000000001-${process.pid}_`) &&
          !target.endsWith(tempWinnerTok)) {
        injectedWinnerSeq1 = true;
        await origMkdir(path.join(infoLose.shardDir, `${infoLose.prefix}seq-000000000001`));
      }
      return r;
    });
    await assert.rejects(isoW1.withFileWriteLock(targetR40Lose, async () => {}, {timeoutMs: 35}), {code: 'EBUSY'});
    mInjectSeq1.mock.restore();
    assert.equal(injectedWinnerSeq1, true, 'Contender B must have raced on seq-1 and withdrawn via drop-1!');
    // Now winner A terminates abruptly (`tempWinnerTok` no longer active, and wipe in-memory released tokens to simulate separate process C!)
    activeSetForLose.delete(tempWinnerTok);
    globalThis[Symbol.for('morphogem.releasedFileLockTokens')]?.clear();
    // Contender B's PID (`process.pid`) is STILL ALIVE, yet contender C sees B's `drop-000000000001-*` on disk and recovers immediately!
    await isoW2.atomicWrite(targetR40Lose, '{"recoveredDespiteLiveLoser":true}');
    assert.equal(await fs.readFile(targetR40Lose, 'utf8'), '{"recoveredDespiteLiveLoser":true}');

    // Round 40 P2-03 & Round 41 P2-03:
    // 1) Round-39 inline V2 `.lock-<base>.lck/{mglk-v2, seq-1, acq-1, rel-1}` upgrades seamlessly!
    // 2) Round-40 sibling `.lock-<base>.lck` (empty) + `.mglk-tstore-<base>.lck/{mglk-v2, seq-1, acq-1, rel-1}`
    //    blocks while active and upgrades seamlessly once released!
    const wsR39Compat = await tempDir(t);
    const targetR39Compat = path.join(wsR39Compat, 'r39-upgraded.json');
    const lockR39Compat = path.join(wsR39Compat, '.lock-r39-upgraded.json.lck');
    const r39Tok = randomUUID();
    await origMkdir(lockR39Compat);
    await origMkdir(path.join(lockR39Compat, 'mglk-v2'));
    await origMkdir(path.join(lockR39Compat, 'seq-000000000001'));
    await origMkdir(path.join(lockR39Compat, `acq-000000000001-${process.pid}-${r39Tok}`));
    await origMkdir(path.join(lockR39Compat, `rel-000000000001-${process.pid}-${r39Tok}`));
    await isoW1.atomicWrite(targetR39Compat, '{"u":1}');
    await isoW2.atomicWrite(targetR39Compat, '{"u":2}');
    assert.equal(await fs.readFile(targetR39Compat, 'utf8'), '{"u":2}');

    const wsR40Compat = await tempDir(t);
    const targetR40Compat = path.join(wsR40Compat, 'r40-tstore-upgraded.json');
    const lockR40Compat = path.join(wsR40Compat, '.lock-r40-tstore-upgraded.json.lck');
    const tstoreR40Compat = path.join(wsR40Compat, '.mglk-tstore-r40-tstore-upgraded.json.lck');
    const r40LiveTok = randomUUID();
    const activeSetForR40 = globalThis[Symbol.for('morphogem.activeFileLockTokens')];
    activeSetForR40.add(r40LiveTok);
    await origMkdir(lockR40Compat);
    await origMkdir(tstoreR40Compat);
    await origMkdir(path.join(tstoreR40Compat, 'mglk-v2'));
    await origMkdir(path.join(tstoreR40Compat, 'seq-000000000001'));
    await origMkdir(path.join(tstoreR40Compat, `acq-000000000001-${process.pid}-${r40LiveTok}`));
    // While Round-40 ticket store is still active, contender blocks with `EBUSY`!
    await assert.rejects(isoW1.withFileWriteLock(targetR40Compat, async () => {}, {timeoutMs: 30}), {code: 'EBUSY'});
    // Once Round-40 writer releases (`rel-1`), two consecutive independent acquisitions upgrade & succeed!
    await origMkdir(path.join(tstoreR40Compat, `rel-000000000001-${process.pid}-${r40LiveTok}`));
    activeSetForR40.delete(r40LiveTok);
    await isoW1.atomicWrite(targetR40Compat, '{"r40":1}');
    await isoW2.atomicWrite(targetR40Compat, '{"r40":2}');
    assert.equal(await fs.readFile(targetR40Compat, 'utf8'), '{"r40":2}');

    // Round 41 P1-02, P2-01, P2-02 & P1-01:
    // - P1-02: Post-`acq` `fs.readdir` `EIO` MUST fail closed (never enter critical section) AND release `acq`!
    const origReaddirR41 = fs.readdir.bind(fs);
    const origLstatR41 = fs.lstat.bind(fs);
    const wsR41Eio = await tempDir(t);
    const targetP102 = path.join(wsR41Eio, 'r41-post-acq-eio.json');
    let acqP102Created = false;
    let failPostAcqReaddir = true;
    const mMkP102 = t.mock.method(fs, 'mkdir', async (target, ...rest) => {
      const r = await origMkdir(target, ...rest);
      if (await isFlatKind(target, wsR41Eio, 'r41-post-acq-eio.json', 'acq')) acqP102Created = true;
      return r;
    });
    const mRdP102 = t.mock.method(fs, 'readdir', async (target, ...rest) => {
      if (acqP102Created && failPostAcqReaddir && target === wsR41Eio) {
        failPostAcqReaddir = false;
        const e = new Error('EIO: post-acq directory read failed');
        e.code = 'EIO';
        throw e;
      }
      return origReaddirR41(target, ...rest);
    });
    let enteredOnPostAcqEio = false;
    await assert.rejects(isoW1.withFileWriteLock(targetP102, async () => { enteredOnPostAcqEio = true; }), {code: 'EIO'});
    mRdP102.mock.restore();
    mMkP102.mock.restore();
    assert.equal(enteredOnPostAcqEio, false, 'Post-acq readdir EIO MUST NEVER fail open into critical section!');
    globalThis[Symbol.for('morphogem.releasedFileLockTokens')]?.clear();
    await isoW2.atomicWrite(targetP102, '{"recoveredAfterPostAcqEio":true}');
    assert.equal(await fs.readFile(targetP102, 'utf8'), '{"recoveredAfterPostAcqEio":true}');

    // - P2-01: `fs.mkdir(acqDir)` succeeds then `fs.lstat(acqDir)` throws `EIO` -> publishes owner `rel-*` so ticket is NOT stranded!
    const targetP201AcqSt = path.join(wsR41Eio, 'r41-acq-lstat-eio.json');
    let failAcqLstatOnce = true;
    const mLsAcqEio = t.mock.method(fs, 'lstat', async (target, ...rest) => {
      if (failAcqLstatOnce && await isFlatKind(target, wsR41Eio, 'r41-acq-lstat-eio.json', 'acq')) {
        failAcqLstatOnce = false;
        const e = new Error('EIO: acq lstat failed');
        e.code = 'EIO';
        throw e;
      }
      return origLstatR41(target, ...rest);
    });
    await assert.rejects(isoW1.withFileWriteLock(targetP201AcqSt, async () => {}), {code: 'EIO'});
    mLsAcqEio.mock.restore();
    globalThis[Symbol.for('morphogem.releasedFileLockTokens')]?.clear();
    await isoW2.atomicWrite(targetP201AcqSt, '{"recoveredAfterAcqLstatEio":true}');
    assert.equal(await fs.readFile(targetP201AcqSt, 'utf8'), '{"recoveredAfterAcqLstatEio":true}');

    // - P2-02: Losing contender B's `fs.lstat(prepDir)` throws `EIO` (`prepStat === null`) -> B STILL persists `drop-*`!
    const wsLoseEio = await tempDir(t);
    const targetLoseEio = path.join(wsLoseEio, 'r41-prep-lstat-eio.json');
    const infoLoseEio = await resolveLockTicketPrefix(targetLoseEio);
    await origMkdir(infoLoseEio.bootDir);
    await origMkdir(infoLoseEio.lockDir);
    const winTokEio = randomUUID();
    issuedSetForLose.add(winTokEio);
    activeSetForR40.add(winTokEio);
    await origMkdir(path.join(wsLoseEio, `${infoLoseEio.prefix}prep-000000000001-${process.pid}_0-${winTokEio}`));
    let injectedSeqEio = false;
    const mMkLoseEio = t.mock.method(fs, 'mkdir', async (target, ...rest) => {
      const r = await origMkdir(target, ...rest);
      if (!injectedSeqEio && typeof target === 'string' && path.dirname(target) === wsLoseEio &&
          path.basename(target).startsWith(`${infoLoseEio.prefix}prep-000000000001-${process.pid}_`) &&
          !target.endsWith(winTokEio)) {
        injectedSeqEio = true;
        await origMkdir(path.join(wsLoseEio, `${infoLoseEio.prefix}seq-000000000001`));
      }
      return r;
    });
    let failPrepLstatOnce = true;
    const mLsPrepEio = t.mock.method(fs, 'lstat', async (target, ...rest) => {
      if (failPrepLstatOnce && typeof target === 'string' && path.dirname(target) === wsLoseEio &&
          path.basename(target).startsWith(`${infoLoseEio.prefix}prep-000000000001-${process.pid}_`) &&
          !target.endsWith(winTokEio)) {
        failPrepLstatOnce = false;
        const e = new Error('EIO: prep lstat failed on loser');
        e.code = 'EIO';
        throw e;
      }
      return origLstatR41(target, ...rest);
    });
    await assert.rejects(isoW1.withFileWriteLock(targetLoseEio, async () => {}, {timeoutMs: 35}), {code: 'EBUSY'});
    mLsPrepEio.mock.restore();
    mMkLoseEio.mock.restore();
    activeSetForR40.delete(winTokEio);
    globalThis[Symbol.for('morphogem.releasedFileLockTokens')]?.clear();
    await isoW2.atomicWrite(targetLoseEio, '{"recoveredDespitePrepLstatEio":true}');
    assert.equal(await fs.readFile(targetLoseEio, 'utf8'), '{"recoveredDespitePrepLstatEio":true}');

    // - P1-01: Two real OS Node processes with completely DIFFERENT `TEMP` / `TMP` / `TMPDIR` environment directories
    //   contending on the same workspace target file -> ZERO critical-section overlap!
    const {spawn: spawnDiffTmp} = await import('node:child_process');
    const srvUrlDiffTmp = new URL('../server/server-blender.mjs', import.meta.url).href;
    const wsDiffTmp = await tempDir(t);
    const tmpOne = await tempDir(t);
    const tmpTwo = await tempDir(t);
    const targetDiffTmp = path.join(wsDiffTmp, 'r41-diff-tmpdir.json');
    const flagDiffTmp = path.join(wsDiffTmp, 'a-inside.flag');
    const logDiffTmp = path.join(wsDiffTmp, 'diff-tmp-intervals.jsonl');
    const runChildWithCustomTmp = (who, customTmp, waitFlag) => new Promise((resolve, reject) => {
      const code = [
        'import fs from "node:fs/promises";',
        `const {withFileWriteLock} = await import(${JSON.stringify(srvUrlDiffTmp)});`,
        waitFlag ? `while (!(await fs.lstat(${JSON.stringify(flagDiffTmp)}).then(() => true, () => false))) await new Promise(r => setTimeout(r, 10));` : '',
        `await withFileWriteLock(${JSON.stringify(targetDiffTmp)}, async () => {`,
        '  const enter = Date.now();',
        !waitFlag ? `  await fs.writeFile(${JSON.stringify(flagDiffTmp)}, "1");` : '',
        '  await new Promise(r => setTimeout(r, 140));',
        '  const leave = Date.now();',
        `  await fs.appendFile(${JSON.stringify(logDiffTmp)}, JSON.stringify({who: ${JSON.stringify(who)}, enter, leave}) + "\\n");`,
        '});',
      ].join('\n');
      const cp = spawnDiffTmp(process.execPath, ['--input-type=module', '-e', code], {
        stdio: 'inherit',
        windowsHide: true,
        env: {...process.env, TEMP: customTmp, TMP: customTmp, TMPDIR: customTmp},
      });
      cp.on('error', reject);
      cp.on('exit', c => (c === 0 ? resolve() : reject(new Error(`diff-tmp child ${who} exited ${c}`))));
    });
    await Promise.all([
      runChildWithCustomTmp('A', tmpOne, false),
      runChildWithCustomTmp('B', tmpTwo, true),
    ]);
    const ivsDiffTmp = (await fs.readFile(logDiffTmp, 'utf8')).trim().split(/\r?\n/).map(l => JSON.parse(l));
    assert.equal(ivsDiffTmp.length, 2);
    const [dt0, dt1] = ivsDiffTmp.sort((a, b) => a.enter - b.enter);
    assert.ok(dt1.enter >= dt0.leave, `Different TEMP/TMP bypassed mutual exclusion: ${JSON.stringify(ivsDiffTmp)}`);

    // Round 42 P1-01, P1-02, P1-03 & P2-01:
    // - P1-01: Pre-existing `seal-000000000001` (with missing `prep-1`) + `fs.mkdir` on `rel-000000000001-0-*` failing with `EIO` ->
    //   contender MUST refuse sequence advancement (NEVER enter critical section or claim `seq-2`), and recover once `EIO` clears!
    const wsR42Abandon = await tempDir(t);
    const targetR42Abandon = path.join(wsR42Abandon, 'r42-abandon-eio.json');
    const infoR42Abandon = await resolveLockTicketPrefix(targetR42Abandon);
    await origMkdir(infoR42Abandon.bootDir);
    await origMkdir(infoR42Abandon.lockDir);
    await origMkdir(path.join(wsR42Abandon, `${infoR42Abandon.prefix}seq-000000000001`));
    await origMkdir(path.join(wsR42Abandon, `${infoR42Abandon.prefix}seal-000000000001`));
    const mFailAbortRel = t.mock.method(fs, 'mkdir', async (target, ...rest) => {
      if (typeof target === 'string' && path.dirname(target) === wsR42Abandon &&
          path.basename(target).startsWith(`${infoR42Abandon.prefix}rel-000000000001-0-`)) {
        const e = new Error('EIO: abort rel mkdir failed');
        e.code = 'EIO';
        throw e;
      }
      return origMkdir(target, ...rest);
    });
    let enteredWhileAbandonUndurable = false;
    await assert.rejects(
      isoW1.withFileWriteLock(targetR42Abandon, async () => { enteredWhileAbandonUndurable = true; }, {timeoutMs: 40}),
      {code: 'EBUSY'}
    );
    mFailAbortRel.mock.restore();
    assert.equal(enteredWhileAbandonUndurable, false, 'Undurable abandonment MUST NOT advance sequence!');
    assert.equal(await fs.lstat(path.join(wsR42Abandon, `${infoR42Abandon.prefix}seq-000000000002`)).then(() => true, () => false), false);
    await isoW2.atomicWrite(targetR42Abandon, '{"recoveredAfterAbortRelClears":true}');
    assert.equal(await fs.readFile(targetR42Abandon, 'utf8'), '{"recoveredAfterAbortRelClears":true}');

    // - P1-02: Two REAL Node `worker_threads` (`new Worker(...)`, sharing `process.pid` with separate `globalThis` isolates!)
    //   contending on the same target file -> ZERO critical-section overlap!
    const {Worker} = await import('node:worker_threads');
    const wsWorkers = await tempDir(t);
    const targetWorkers = path.join(wsWorkers, 'r42-worker-threads.json');
    const workerFlag = path.join(wsWorkers, 'w1-inside.flag');
    const workerLog = path.join(wsWorkers, 'worker-intervals.jsonl');
    const runWorkerLock = (who, waitFlag) => new Promise((resolve, reject) => {
      const wCode = [
        'import fs from "node:fs/promises";',
        `const {withFileWriteLock} = await import(${JSON.stringify(srvUrlDiffTmp)});`,
        waitFlag ? `while (!(await fs.lstat(${JSON.stringify(workerFlag)}).then(() => true, () => false))) await new Promise(r => setTimeout(r, 8));` : '',
        `await withFileWriteLock(${JSON.stringify(targetWorkers)}, async () => {`,
        '  const enter = Date.now();',
        !waitFlag ? `  await fs.writeFile(${JSON.stringify(workerFlag)}, "1");` : '',
        '  await new Promise(r => setTimeout(r, 120));',
        '  const leave = Date.now();',
        `  await fs.appendFile(${JSON.stringify(workerLog)}, JSON.stringify({who: ${JSON.stringify(who)}, pid: process.pid, enter, leave}) + "\\n");`,
        '});',
      ].join('\n');
      const w = new Worker(wCode, {eval: true});
      w.on('error', reject);
      w.on('exit', code => (code === 0 ? resolve() : reject(new Error(`worker ${who} exited ${code}`))));
    });
    await Promise.all([runWorkerLock('W1', false), runWorkerLock('W2', true)]);
    const wIvs = (await fs.readFile(workerLog, 'utf8')).trim().split(/\r?\n/).map(l => JSON.parse(l));
    assert.equal(wIvs.length, 2);
    assert.equal(wIvs[0].pid, process.pid);
    assert.equal(wIvs[1].pid, process.pid);
    const [w0, w1] = wIvs.sort((a, b) => a.enter - b.enter);
    assert.ok(w1.enter >= w0.leave, `Same-PID worker_threads overlapped: ${JSON.stringify(wIvs)}`);

    // - P1-03: Mixed-version Round-40 `.mglk-tstore-<base>.lck` race:
    //   1) Round-40 writer injects active `seq-2` + `acq-2` inside `.mglk-tstore-*` immediately before new writer's `prep` creation ->
    //      new writer loses bridge `seq-2` (`EEXIST`) and blocks (`EBUSY`) instead of entering concurrently!
    //   2) Once Round-40 `rel-2` is published, new writer holds an active bridge `acq-3` inside `.mglk-tstore-*` while inside its critical section!
    const wsR42Mix = await tempDir(t);
    const targetR42Mix = path.join(wsR42Mix, 'r42-mixed-tstore.json');
    const lockR42Mix = path.join(wsR42Mix, '.lock-r42-mixed-tstore.json.lck');
    const tstoreR42Mix = path.join(wsR42Mix, '.mglk-tstore-r42-mixed-tstore.json.lck');
    const tokMix1 = randomUUID();
    const tokMix2 = randomUUID();
    await origMkdir(lockR42Mix);
    await origMkdir(tstoreR42Mix);
    await origMkdir(path.join(tstoreR42Mix, 'mglk-v2'));
    await origMkdir(path.join(tstoreR42Mix, 'seq-000000000001'));
    await origMkdir(path.join(tstoreR42Mix, `acq-000000000001-${process.pid}-${tokMix1}`));
    await origMkdir(path.join(tstoreR42Mix, `rel-000000000001-${process.pid}-${tokMix1}`));
    let injectedLateLegacySeq2 = false;
    const mLateLegacy = t.mock.method(fs, 'mkdir', async (target, ...rest) => {
      if (!injectedLateLegacySeq2 && typeof target === 'string' &&
          path.dirname(target) === tstoreR42Mix && /^prep-000000000002-/.test(path.basename(target))) {
        injectedLateLegacySeq2 = true;
        await origMkdir(path.join(tstoreR42Mix, 'seq-000000000002'));
        await origMkdir(path.join(tstoreR42Mix, 'seal-000000000002'));
        await origMkdir(path.join(tstoreR42Mix, `acq-000000000002-${process.pid}-${tokMix2}`));
      }
      return origMkdir(target, ...rest);
    });
    await assert.rejects(isoW1.withFileWriteLock(targetR42Mix, async () => {}, {timeoutMs: 40}), {code: 'EBUSY'});
    mLateLegacy.mock.restore();
    assert.equal(injectedLateLegacySeq2, true, 'New writer must coordinate directly inside existing Round-40 tstore!');
    await origMkdir(path.join(tstoreR42Mix, `rel-000000000002-${process.pid}-${tokMix2}`));
    await isoW2.withFileWriteLock(targetR42Mix, async () => {
      const tstoreEntriesWhileHeld = await fs.readdir(tstoreR42Mix);
      assert.ok(tstoreEntriesWhileHeld.some(n => /^acq-000000000003-/.test(n)), 'Bridge acq-3 must exist while new writer holds lock!');
      assert.equal(tstoreEntriesWhileHeld.some(n => /^rel-000000000003-/.test(n)), false);
    });
    assert.ok((await fs.readdir(tstoreR42Mix)).some(n => /^rel-000000000003-/.test(n)), 'Bridge rel-3 must be published on release!');

    // - P2-01: Transient `EIO` / `EBUSY` on release-time `fs.lstat(acqDir)` retries and releases cleanly without stranding live-process ticket!
    const wsR42RelSt = await tempDir(t);
    const targetR42RelSt = path.join(wsR42RelSt, 'r42-release-lstat-eio.json');
    let enteredR42RelSt = false;
    let failRelLstatCount = 0;
    const mRelLstatEio = t.mock.method(fs, 'lstat', async (target, ...rest) => {
      if (enteredR42RelSt && failRelLstatCount < 2 && await isFlatKind(target, wsR42RelSt, 'r42-release-lstat-eio.json', 'acq')) {
        failRelLstatCount++;
        const e = new Error(failRelLstatCount === 1 ? 'EIO: transient release lstat' : 'EBUSY: transient release lstat');
        e.code = failRelLstatCount === 1 ? 'EIO' : 'EBUSY';
        throw e;
      }
      return origLstatR41(target, ...rest);
    });
    await isoW1.withFileWriteLock(targetR42RelSt, async () => {
      enteredR42RelSt = true;
      await fs.writeFile(targetR42RelSt, '{"step":1}');
    });
    mRelLstatEio.mock.restore();
    assert.equal(failRelLstatCount, 2);
    globalThis[Symbol.for('morphogem.releasedFileLockTokens')]?.clear();
    await isoW2.atomicWrite(targetR42RelSt, '{"step":2}');
    assert.equal(await fs.readFile(targetR42RelSt, 'utf8'), '{"step":2}');

    // Round 43 P1-01, P1-02, P2-01, P2-02 & P2-03:
    // - P1-01: Two separate JS contexts (`vm.SourceTextModule` with isolated `globalThis` registries) sharing the
    //   EXACT SAME `process.pid` AND `threadId = 0` contending on the same target file -> ZERO critical-section overlap!
    const wsVmCtx = await tempDir(t);
    const targetVmCtx = path.join(wsVmCtx, 'r43-vm-contexts.json');
    const vmChildScript = [
      'import vm from "node:vm";',
      'import fs from "node:fs/promises";',
      'import path from "node:path";',
      'import assert from "node:assert/strict";',
      'import {fileURLToPath} from "node:url";',
      `const srvPath = fileURLToPath(${JSON.stringify(srvUrlDiffTmp)});`,
      'const srvSource = await fs.readFile(srvPath, "utf8");',
      'const loadInIsolatedVmContext = async () => {',
      '  const ctx = vm.createContext({',
      '    process, console, setTimeout, clearTimeout, setInterval, clearInterval, performance, URL, Buffer, TextEncoder, TextDecoder,',
      '  });',
      `  const mod = new vm.SourceTextModule(srvSource, {identifier: srvPath, context: ctx, initializeImportMeta(meta) { meta.url = ${JSON.stringify(srvUrlDiffTmp)}; }});`,
      '  await mod.link(async (specifier) => {',
      '    const real = await import(specifier);',
      '    const exportNames = [...new Set([...Object.keys(real), "default"])];',
      '    return new vm.SyntheticModule(exportNames, function() {',
      '      for (const k of Object.keys(real)) this.setExport(k, real[k]);',
      '      if (!Object.keys(real).includes("default")) this.setExport("default", real.default ?? real);',
      '    }, {context: ctx});',
      '  });',
      '  await mod.evaluate();',
      '  return mod.namespace;',
      '};',
      'const ctxModA = await loadInIsolatedVmContext();',
      'const ctxModB = await loadInIsolatedVmContext();',
      'const ivs = [];',
      'let notifyAEntered;',
      'const aIn = new Promise(r => { notifyAEntered = r; });',
      `const pA = ctxModA.withFileWriteLock(${JSON.stringify(targetVmCtx)}, async () => {`,
      '  const enter = Date.now();',
      '  notifyAEntered();',
      '  await new Promise(r => setTimeout(r, 110));',
      '  ivs.push({who: "vmA", enter, leave: Date.now()});',
      '});',
      'await aIn;',
      `const pB = ctxModB.withFileWriteLock(${JSON.stringify(targetVmCtx)}, async () => {`,
      '  const enter = Date.now();',
      '  await new Promise(r => setTimeout(r, 40));',
      '  ivs.push({who: "vmB", enter, leave: Date.now()});',
      '});',
      'await Promise.all([pA, pB]);',
      'assert.equal(ivs.length, 2);',
      'const [v0, v1] = ivs.sort((a, b) => a.enter - b.enter);',
      'assert.ok(v1.enter >= v0.leave, "vm.SourceTextModule contexts overlapped: " + JSON.stringify(ivs));',
    ].join('\n');
    await new Promise((resolve, reject) => {
      const cp = spawnDiffTmp(process.execPath, ['--experimental-vm-modules', '--input-type=module', '-e', vmChildScript], {
        stdio: 'inherit',
        windowsHide: true,
      });
      cp.on('error', reject);
      cp.on('exit', c => (c === 0 ? resolve() : reject(new Error(`vm context child exited ${c}`))));
    });

    // - P1-02 & Round 44 P1-01:
    //   (A) Late initialization of `.mglk-tstore-<base>.lck` BEFORE seal (`fs.mkdir(lockDir)` window) is detected and bridged!
    //   (B) Once `.mglk-tstore-<base>.lck` is exclusively sealed via `flag: 'wx'` (`morphogem-flat-v3`), any late Round-40
    //       attempt to initialize `.mglk-tstore-<base>.lck` during `prep-*` or `fs.readdir(lockDir)` is kernel-blocked (`EEXIST`),
    //       and even forcible replacement during `fs.readdir(lockDir)` is caught by the final check!
    const wsLateInit = await tempDir(t);
    const targetLateInit = path.join(wsLateInit, 'r43-late-tstore-init.json');
    const tstoreLateInit = path.join(wsLateInit, '.mglk-tstore-r43-late-tstore-init.json.lck');
    const infoLateInit = await resolveLockTicketPrefix(targetLateInit);
    const lateLegacyTok = randomUUID();
    let injectedLateStoreInit = false;
    const mLateInit = t.mock.method(fs, 'mkdir', async (target, ...rest) => {
      const r = await origMkdir(target, ...rest);
      if (!injectedLateStoreInit && target === infoLateInit.lockDir) {
        injectedLateStoreInit = true;
        await origMkdir(tstoreLateInit);
        await origMkdir(path.join(tstoreLateInit, 'mglk-v2'));
        await origMkdir(path.join(tstoreLateInit, 'seq-000000000001'));
        await origMkdir(path.join(tstoreLateInit, 'seal-000000000001'));
        await origMkdir(path.join(tstoreLateInit, `acq-000000000001-${process.pid}-${lateLegacyTok}`));
      }
      return r;
    });
    let enteredDuringLateLegacy = false;
    await assert.rejects(
      isoW1.withFileWriteLock(targetLateInit, async () => { enteredDuringLateLegacy = true; }, {timeoutMs: 45}),
      {code: 'EBUSY'}
    );
    mLateInit.mock.restore();
    assert.equal(injectedLateStoreInit, true);
    assert.equal(enteredDuringLateLegacy, false, 'MUST NOT enter critical section when late legacy store initialized concurrently!');
    await origMkdir(path.join(tstoreLateInit, `rel-000000000001-${process.pid}-${lateLegacyTok}`));
    await isoW2.atomicWrite(targetLateInit, '{"afterLateLegacyRelease":true}');
    assert.equal(await fs.readFile(targetLateInit, 'utf8'), '{"afterLateLegacyRelease":true}');

    // Round 44 P1-01: During the final `fs.readdir(lockDir)` check, `.mglk-tstore-<base>.lck` is ALREADY kernel-sealed as a
    // regular file (`morphogem-flat-v3`), blocking `origMkdir(tstore)` with `EEXIST`; and even forcible replacement during
    // `fs.readdir(lockDir)` is caught before entering the critical section!
    const wsR44Final = await tempDir(t);
    const targetR44Final = path.join(wsR44Final, 'r44-final-recheck.json');
    const lockR44Final = path.join(wsR44Final, '.lock-r44-final-recheck.json.lck');
    const tstoreR44Final = path.join(wsR44Final, '.mglk-tstore-r44-final-recheck.json.lck');
    const r44FinalTok = randomUUID();
    let kernelBlockedLegacyMkdir = false;
    let forciblyInjectedDuringLockReaddir = false;
    const mR44FinalRd = t.mock.method(fs, 'readdir', async (target, ...rest) => {
      const res = await origReaddirR41(target, ...rest);
      if (!forciblyInjectedDuringLockReaddir && target === lockR44Final) {
        forciblyInjectedDuringLockReaddir = true;
        // Verify un-upgraded Round-40 `fs.mkdir(tstore)` is kernel-blocked (`EEXIST` on regular seal file)!
        try {
          await origMkdir(tstoreR44Final);
        } catch (e) {
          if (e?.code === 'EEXIST') kernelBlockedLegacyMkdir = true;
        }
        // Even if an adversary forcibly removes the seal file and injects an active V2 store during `fs.readdir(lockDir)`,
        // the final check catches it and refuses to enter!
        await origRm(tstoreR44Final, {recursive: true, force: true});
        await origMkdir(tstoreR44Final);
        await origMkdir(path.join(tstoreR44Final, 'mglk-v2'));
        await origMkdir(path.join(tstoreR44Final, 'seq-000000000001'));
        await origMkdir(path.join(tstoreR44Final, 'seal-000000000001'));
        await origMkdir(path.join(tstoreR44Final, `acq-000000000001-${process.pid}-${r44FinalTok}`));
      }
      return res;
    });
    let enteredR44Final = false;
    await assert.rejects(
      isoW1.withFileWriteLock(targetR44Final, async () => { enteredR44Final = true; }, {timeoutMs: 45}),
      {code: 'EBUSY'}
    );
    mR44FinalRd.mock.restore();
    assert.equal(kernelBlockedLegacyMkdir, true, 'Kernel seal file must block Round-40 tstore mkdir with EEXIST!');
    assert.equal(enteredR44Final, false);
    await origMkdir(path.join(tstoreR44Final, `rel-000000000001-${process.pid}-${r44FinalTok}`));
    await isoW2.atomicWrite(targetR44Final, '{"r44FinalRecovered":true}');
    assert.equal(await fs.readFile(targetR44Final, 'utf8'), '{"r44FinalRecovered":true}');

    // Round 44 P1-02: Replacing a bridged V2 container with ANOTHER initialized V2 store containing an active writer
    // while flat acquisition completes MUST prevent entering the callback (`entered = false`)!
    const wsR44BridgeSwap = await tempDir(t);
    const targetR44Swap = path.join(wsR44BridgeSwap, 'r44-bridge-swap.json');
    const lockR44Swap = path.join(wsR44BridgeSwap, '.lock-r44-bridge-swap.json.lck');
    const tstoreR44Swap = path.join(wsR44BridgeSwap, '.mglk-tstore-r44-bridge-swap.json.lck');
    const infoR44Swap = await resolveLockTicketPrefix(targetR44Swap);
    const swapOldTok = randomUUID();
    const swapActiveTok = randomUUID();
    await origMkdir(lockR44Swap);
    await origMkdir(tstoreR44Swap);
    await origMkdir(path.join(tstoreR44Swap, 'mglk-v2'));
    await origMkdir(path.join(tstoreR44Swap, 'seq-000000000001'));
    await origMkdir(path.join(tstoreR44Swap, `acq-000000000001-${process.pid}-${swapOldTok}`));
    await origMkdir(path.join(tstoreR44Swap, `rel-000000000001-${process.pid}-${swapOldTok}`));
    let swappedBridgeStore = false;
    const mSwapDuringFlat = t.mock.method(fs, 'mkdir', async (target, ...rest) => {
      const r = await origMkdir(target, ...rest);
      if (!swappedBridgeStore && typeof target === 'string' && path.dirname(target) === wsR44BridgeSwap &&
          path.basename(target).startsWith(`${infoR44Swap.prefix}acq-000000000001-`)) {
        swappedBridgeStore = true;
        await origRm(tstoreR44Swap, {recursive: true, force: true});
        await origMkdir(tstoreR44Swap);
        await origMkdir(path.join(tstoreR44Swap, 'mglk-v2'));
        await origMkdir(path.join(tstoreR44Swap, 'seq-000000000001'));
        await origMkdir(path.join(tstoreR44Swap, 'seal-000000000001'));
        await origMkdir(path.join(tstoreR44Swap, `acq-000000000001-${process.pid}-${swapActiveTok}`));
      }
      return r;
    });
    let enteredSwappedBridge = false;
    await assert.rejects(
      isoW1.withFileWriteLock(targetR44Swap, async () => { enteredSwappedBridge = true; }, {timeoutMs: 45}),
      {code: 'EBUSY'}
    );
    mSwapDuringFlat.mock.restore();
    assert.equal(swappedBridgeStore, true);
    assert.equal(enteredSwappedBridge, false, 'Replaced bridge container with active writer MUST NOT enter callback!');
    await origMkdir(path.join(tstoreR44Swap, `rel-000000000001-${process.pid}-${swapActiveTok}`));
    await isoW2.atomicWrite(targetR44Swap, '{"afterBridgeSwapRelease":true}');
    assert.equal(await fs.readFile(targetR44Swap, 'utf8'), '{"afterBridgeSwapRelease":true}');

    // - P2-01 (including Round 44 P2-01 cross-process AND legacy-bridge `Worker.terminate()` recovery!):
    //   Abrupt `Worker.terminate()` on Worker B while holding BOTH a legacy Round-40 bridge lock AND a flat lock ->
    //   Main Thread, a newly spawned Worker C, AND an independent separate OS Node Process D all reclaim immediately!
    const wsTermWorker = await tempDir(t);
    const targetTermWorker = path.join(wsTermWorker, 'r43-terminated-worker.json');
    const lockTermWorker = path.join(wsTermWorker, '.lock-r43-terminated-worker.json.lck');
    const tstoreTermWorker = path.join(wsTermWorker, '.mglk-tstore-r43-terminated-worker.json.lck');
    const seedTermTok = randomUUID();
    await origMkdir(lockTermWorker);
    await origMkdir(tstoreTermWorker);
    await origMkdir(path.join(tstoreTermWorker, 'mglk-v2'));
    await origMkdir(path.join(tstoreTermWorker, 'seq-000000000001'));
    await origMkdir(path.join(tstoreTermWorker, `acq-000000000001-${process.pid}-${seedTermTok}`));
    await origMkdir(path.join(tstoreTermWorker, `rel-000000000001-${process.pid}-${seedTermTok}`));
    const stuckWorker = new Worker([
      'import {parentPort} from "node:worker_threads";',
      `const {withFileWriteLock} = await import(${JSON.stringify(srvUrlDiffTmp)});`,
      `await withFileWriteLock(${JSON.stringify(targetTermWorker)}, async () => {`,
      '  const keepAlive = setInterval(() => {}, 1000);',
      '  void keepAlive;',
      '  parentPort.postMessage("locked");',
      '  await new Promise(() => {});',
      '});',
    ].join('\n'), {eval: true});
    await new Promise((resolve, reject) => {
      stuckWorker.once('message', msg => (msg === 'locked' ? resolve() : reject(new Error(`unexpected: ${msg}`))));
      stuckWorker.once('error', reject);
    });
    // While Worker B is alive, Main Thread blocks with `EBUSY`!
    await assert.rejects(isoW1.withFileWriteLock(targetTermWorker, async () => {}, {timeoutMs: 30}), {code: 'EBUSY'});
    // Abruptly kill Worker B via `Worker.terminate()` while `process.pid` stays alive!
    await stuckWorker.terminate();
    // FIRST verify an INDEPENDENT separate OS Node process (`spawnDiffTmp`, foreign PID!) reclaims BOTH the bridge
    // ticket AND the flat ticket immediately while our current `process.pid` remains alive!
    await new Promise((resolve, reject) => {
      const cpForeign = spawnDiffTmp(process.execPath, [
        '--input-type=module',
        '-e',
        `import {atomicWrite} from ${JSON.stringify(srvUrlDiffTmp)};\nawait atomicWrite(${JSON.stringify(targetTermWorker)}, '{"reclaimedByForeignProcess":true}');`,
      ], {stdio: 'inherit', windowsHide: true});
      cpForeign.on('error', reject);
      cpForeign.on('exit', c => (c === 0 ? resolve() : reject(new Error(`Foreign process exited ${c}`))));
    });
    assert.equal(await fs.readFile(targetTermWorker, 'utf8'), '{"reclaimedByForeignProcess":true}');
    // Main Thread AND a newly spawned Worker C also acquire immediately!
    await isoW1.atomicWrite(targetTermWorker, '{"reclaimedByMain":true}');
    await new Promise((resolve, reject) => {
      const wC = new Worker([
        `const {atomicWrite} = await import(${JSON.stringify(srvUrlDiffTmp)});`,
        `await atomicWrite(${JSON.stringify(targetTermWorker)}, '{"reclaimedByWorkerC":true}');`,
      ].join('\n'), {eval: true});
      wC.on('error', reject);
      wC.on('exit', c => (c === 0 ? resolve() : reject(new Error(`Worker C exited ${c}`))));
    });
    assert.equal(await fs.readFile(targetTermWorker, 'utf8'), '{"reclaimedByWorkerC":true}');

    // - P2-02: Persistent release-time `lstat` `EIO` (all 6 retries) + ONE transient `EBUSY` on fallback `rel-*` `mkdir` ->
    //   fallback `rel-*` retries independently, publishes `rel-*`, and subsequent independent worker acquires cleanly!
    const wsRelFallbackRetry = await tempDir(t);
    const targetRelFb = path.join(wsRelFallbackRetry, 'r43-rel-fallback-retry.json');
    let enteredRelFb = false;
    let failFallbackRelMkdirOnce = true;
    const mPersistRelLstat = t.mock.method(fs, 'lstat', async (target, ...rest) => {
      if (enteredRelFb && await isFlatKind(target, wsRelFallbackRetry, 'r43-rel-fallback-retry.json', 'acq')) {
        const e = new Error('EIO: persistent release lstat');
        e.code = 'EIO';
        throw e;
      }
      return origLstatR41(target, ...rest);
    });
    const mTransFallbackRelMk = t.mock.method(fs, 'mkdir', async (target, ...rest) => {
      if (enteredRelFb && failFallbackRelMkdirOnce &&
          await isFlatKind(target, wsRelFallbackRetry, 'r43-rel-fallback-retry.json', 'rel')) {
        failFallbackRelMkdirOnce = false;
        const e = new Error('EBUSY: transient fallback rel mkdir');
        e.code = 'EBUSY';
        throw e;
      }
      return origMkdir(target, ...rest);
    });
    await assert.rejects(
      isoW1.withFileWriteLock(targetRelFb, async () => { enteredRelFb = true; }),
      {code: 'EIO'}
    );
    mTransFallbackRelMk.mock.restore();
    mPersistRelLstat.mock.restore();
    assert.equal(failFallbackRelMkdirOnce, false, 'Fallback rel mkdir must have encountered transient EBUSY and retried!');
    globalThis[Symbol.for('morphogem.releasedFileLockTokens')]?.clear();
    await new Promise((resolve, reject) => {
      const wAfterFb = new Worker([
        `const {atomicWrite} = await import(${JSON.stringify(srvUrlDiffTmp)});`,
        `await atomicWrite(${JSON.stringify(targetRelFb)}, '{"workerAcquiredAfterPersistentLstatEio":true}');`,
      ].join('\n'), {eval: true});
      wAfterFb.on('error', reject);
      wAfterFb.on('exit', c => (c === 0 ? resolve() : reject(new Error(`wAfterFb exited ${c}`))));
    });
    assert.equal(await fs.readFile(targetRelFb, 'utf8'), '{"workerAcquiredAfterPersistentLstatEio":true}');

    // - P2-03: Replacing a verified V2 `.mglk-tstore-<base>.lck` directory with an empty user directory between probing
    //   and bridge planning/claiming MUST leave the replacement directory completely empty (`[]`) with zero entries created!
    const wsRepLegacy = await tempDir(t);
    const targetRepLegacy = path.join(wsRepLegacy, 'r43-replace-legacy-tstore.json');
    const lockRepLegacy = path.join(wsRepLegacy, '.lock-r43-replace-legacy-tstore.json.lck');
    const tstoreRepLegacy = path.join(wsRepLegacy, '.mglk-tstore-r43-replace-legacy-tstore.json.lck');
    const repLegacyTok = randomUUID();
    await origMkdir(lockRepLegacy);
    await origMkdir(tstoreRepLegacy);
    await origMkdir(path.join(tstoreRepLegacy, 'mglk-v2'));
    await origMkdir(path.join(tstoreRepLegacy, 'seq-000000000001'));
    await origMkdir(path.join(tstoreRepLegacy, `acq-000000000001-${process.pid}-${repLegacyTok}`));
    await origMkdir(path.join(tstoreRepLegacy, `rel-000000000001-${process.pid}-${repLegacyTok}`));
    let replacedBetweenProbeAndBridge = false;
    let tstoreReaddirCalls = 0;
    const mReplaceBetween = t.mock.method(fs, 'readdir', async (target, ...rest) => {
      const res = await origReaddirR41(target, ...rest);
      if (!replacedBetweenProbeAndBridge && target === tstoreRepLegacy) {
        tstoreReaddirCalls++;
        if (tstoreReaddirCalls === 1) {
          // Right after initial `inspectLegacyRound40TstoreDir` succeeds, replace `tstoreRepLegacy` with an empty directory!
          replacedBetweenProbeAndBridge = true;
          await origRm(tstoreRepLegacy, {recursive: true, force: true});
          await origMkdir(tstoreRepLegacy);
        }
      }
      return res;
    });
    await assert.rejects(
      isoW1.withFileWriteLock(targetRepLegacy, async () => {}, {timeoutMs: 2100}),
      {code: 'EISDIR'}
    );
    mReplaceBetween.mock.restore();
    assert.equal(replacedBetweenProbeAndBridge, true);
    assert.deepEqual(await fs.readdir(tstoreRepLegacy), [], 'Replacement empty legacy directory MUST remain completely empty!');

    // Round 44 P2-02 & P2-03:
    // - P2-02: Transient `EIO` on `fs.readdir(bridgeContainer)` during bridge release retries and publishes `rel-*`
    //   without throwing `EEXIST` or stranding the bridge lock!
    const wsR44BrRd = await tempDir(t);
    const targetR44BrRd = path.join(wsR44BrRd, 'r44-bridge-rel-eio.json');
    const lockR44BrRd = path.join(wsR44BrRd, '.lock-r44-bridge-rel-eio.json.lck');
    const tstoreR44BrRd = path.join(wsR44BrRd, '.mglk-tstore-r44-bridge-rel-eio.json.lck');
    const brRdTok = randomUUID();
    await origMkdir(lockR44BrRd);
    await origMkdir(tstoreR44BrRd);
    await origMkdir(path.join(tstoreR44BrRd, 'mglk-v2'));
    await origMkdir(path.join(tstoreR44BrRd, 'seq-000000000001'));
    await origMkdir(path.join(tstoreR44BrRd, `acq-000000000001-${process.pid}-${brRdTok}`));
    await origMkdir(path.join(tstoreR44BrRd, `rel-000000000001-${process.pid}-${brRdTok}`));
    let inR44BrCallback = false;
    let injectedBridgeRelReaddirEio = false;
    const mBridgeRelRdEio = t.mock.method(fs, 'readdir', async (target, ...rest) => {
      if (inR44BrCallback && !injectedBridgeRelReaddirEio && target === tstoreR44BrRd) {
        injectedBridgeRelReaddirEio = true;
        const e = new Error('EIO: transient bridge container readdir on release');
        e.code = 'EIO';
        throw e;
      }
      return origReaddirR41(target, ...rest);
    });
    await isoW1.withFileWriteLock(targetR44BrRd, async () => {
      inR44BrCallback = true;
      await fs.writeFile(targetR44BrRd, '{"br":1}');
    });
    mBridgeRelRdEio.mock.restore();
    assert.equal(injectedBridgeRelReaddirEio, true);
    await new Promise((resolve, reject) => {
      const wBrNext = new Worker([
        `const {atomicWrite} = await import(${JSON.stringify(srvUrlDiffTmp)});`,
        `await atomicWrite(${JSON.stringify(targetR44BrRd)}, '{"br":2}');`,
      ].join('\n'), {eval: true});
      wBrNext.on('error', reject);
      wBrNext.on('exit', c => (c === 0 ? resolve() : reject(new Error(`wBrNext exited ${c}`))));
    });
    assert.equal(await fs.readFile(targetR44BrRd, 'utf8'), '{"br":2}');

    // - P2-03: First abandonment-marker `mkdir` inside a legacy V2 container hits `EBUSY` while the legacy container
    //   is replaced with an empty directory -> retry revalidates container identity and leaves replacement completely empty (`[]`)!
    const wsR44RetryRep = await tempDir(t);
    const targetR44RetryRep = path.join(wsR44RetryRep, 'r44-retry-replace-empty.json');
    const lockR44RetryRep = path.join(wsR44RetryRep, '.lock-r44-retry-replace-empty.json.lck');
    const tstoreR44RetryRep = path.join(wsR44RetryRep, '.mglk-tstore-r44-retry-replace-empty.json.lck');
    await origMkdir(lockR44RetryRep);
    await origMkdir(tstoreR44RetryRep);
    await origMkdir(path.join(tstoreR44RetryRep, 'mglk-v2'));
    await origMkdir(path.join(tstoreR44RetryRep, 'seq-000000000001'));
    await origMkdir(path.join(tstoreR44RetryRep, 'seal-000000000001'));
    let replacedOnFirstAbortEbusy = false;
    const mAbortEbusyReplace = t.mock.method(fs, 'mkdir', async (target, ...rest) => {
      if (!replacedOnFirstAbortEbusy && typeof target === 'string' &&
          path.dirname(target) === tstoreR44RetryRep && /^rel-000000000001-0-/.test(path.basename(target))) {
        replacedOnFirstAbortEbusy = true;
        await origRm(tstoreR44RetryRep, {recursive: true, force: true});
        await origMkdir(tstoreR44RetryRep);
        const e = new Error('EBUSY: first abortRel mkdir');
        e.code = 'EBUSY';
        throw e;
      }
      return origMkdir(target, ...rest);
    });
    await assert.rejects(
      isoW1.withFileWriteLock(targetR44RetryRep, async () => {}, {timeoutMs: 2100}),
      {code: 'EISDIR'}
    );
    mAbortEbusyReplace.mock.restore();
    assert.equal(replacedOnFirstAbortEbusy, true);
    assert.deepEqual(await fs.readdir(tstoreR44RetryRep), [], 'Retry after EBUSY MUST NOT populate replaced empty directory!');

    // Round 45 P1-01, P1-02, P2-01, P2-02 & P2-03:
    // - P1-01: Late Round-39 inline V2 initialization inside `lockDir` during post-acquisition seal `lstat` is caught
    //   before entering the callback (`entered = false`)!
    const wsR45InlineLate = await tempDir(t);
    const targetR45Inline = path.join(wsR45InlineLate, 'r45-late-inline-v2.json');
    const lockR45Inline = path.join(wsR45InlineLate, '.lock-r45-late-inline-v2.json.lck');
    const tstoreR45Inline = path.join(wsR45InlineLate, '.mglk-tstore-r45-late-inline-v2.json.lck');
    const infoR45Inline = await resolveLockTicketPrefix(targetR45Inline);
    const r45InlineTok = randomUUID();
    let flatAcqR45Seen = false;
    let injectedInlineDuringPostSeal = false;
    const mTrackFlatAcqR45 = t.mock.method(fs, 'mkdir', async (target, ...rest) => {
      const r = await origMkdir(target, ...rest);
      if (typeof target === 'string' && path.dirname(target) === wsR45InlineLate &&
          path.basename(target).startsWith(`${infoR45Inline.prefix}acq-000000000001-`)) {
        flatAcqR45Seen = true;
      }
      return r;
    });
    const mInjectInlineOnSealLstat = t.mock.method(fs, 'lstat', async (target, ...rest) => {
      const st = await origLstatR41(target, ...rest);
      if (flatAcqR45Seen && !injectedInlineDuringPostSeal && target === tstoreR45Inline) {
        injectedInlineDuringPostSeal = true;
        await origMkdir(path.join(lockR45Inline, 'mglk-v2'));
        await origMkdir(path.join(lockR45Inline, 'seq-000000000001'));
        await origMkdir(path.join(lockR45Inline, 'seal-000000000001'));
        await origMkdir(path.join(lockR45Inline, `acq-000000000001-${process.pid}-${r45InlineTok}`));
      }
      return st;
    });
    let enteredR45Inline = false;
    await assert.rejects(
      isoW1.withFileWriteLock(targetR45Inline, async () => { enteredR45Inline = true; }, {timeoutMs: 45}),
      {code: 'EBUSY'}
    );
    mInjectInlineOnSealLstat.mock.restore();
    mTrackFlatAcqR45.mock.restore();
    assert.equal(injectedInlineDuringPostSeal, true);
    assert.equal(enteredR45Inline, false, 'Late Round-39 inline V2 ticket during post-check MUST NOT enter callback!');
    await origMkdir(path.join(lockR45Inline, `rel-000000000001-${process.pid}-${r45InlineTok}`));
    await isoW2.atomicWrite(targetR45Inline, '{"r45InlineRecovered":true}');
    assert.equal(await fs.readFile(targetR45Inline, 'utf8'), '{"r45InlineRecovered":true}');

    // - P1-02: Bridge container replaced with another active V2 store DURING post-acquisition `fs.readdir(lockDir)` ->
    //   caught by quiescent barrier before entering callback!
    const wsR45SwapLate = await tempDir(t);
    const targetR45Swap = path.join(wsR45SwapLate, 'r45-bridge-swap-during-lock-readdir.json');
    const lockR45Swap = path.join(wsR45SwapLate, '.lock-r45-bridge-swap-during-lock-readdir.json.lck');
    const tstoreR45Swap = path.join(wsR45SwapLate, '.mglk-tstore-r45-bridge-swap-during-lock-readdir.json.lck');
    const infoR45Swap = await resolveLockTicketPrefix(targetR45Swap);
    const r45OldTok = randomUUID();
    const r45LiveTok = randomUUID();
    await origMkdir(lockR45Swap);
    await origMkdir(tstoreR45Swap);
    await origMkdir(path.join(tstoreR45Swap, 'mglk-v2'));
    await origMkdir(path.join(tstoreR45Swap, 'seq-000000000001'));
    await origMkdir(path.join(tstoreR45Swap, `acq-000000000001-${process.pid}-${r45OldTok}`));
    await origMkdir(path.join(tstoreR45Swap, `rel-000000000001-${process.pid}-${r45OldTok}`));
    let flatAcqR45SwapDone = false;
    let swappedDuringLockReaddir = false;
    const mTrackSwapAcq = t.mock.method(fs, 'mkdir', async (target, ...rest) => {
      const r = await origMkdir(target, ...rest);
      if (typeof target === 'string' && path.dirname(target) === wsR45SwapLate &&
          path.basename(target).startsWith(`${infoR45Swap.prefix}acq-000000000001-`)) {
        flatAcqR45SwapDone = true;
      }
      return r;
    });
    const mSwapOnLockRd = t.mock.method(fs, 'readdir', async (target, ...rest) => {
      const res = await origReaddirR41(target, ...rest);
      if (flatAcqR45SwapDone && !swappedDuringLockReaddir && target === lockR45Swap) {
        swappedDuringLockReaddir = true;
        await origRm(tstoreR45Swap, {recursive: true, force: true});
        await origMkdir(tstoreR45Swap);
        await origMkdir(path.join(tstoreR45Swap, 'mglk-v2'));
        await origMkdir(path.join(tstoreR45Swap, 'seq-000000000001'));
        await origMkdir(path.join(tstoreR45Swap, 'seal-000000000001'));
        await origMkdir(path.join(tstoreR45Swap, `acq-000000000001-${process.pid}-${r45LiveTok}`));
      }
      return res;
    });
    let enteredR45Swap = false;
    await assert.rejects(
      isoW1.withFileWriteLock(targetR45Swap, async () => { enteredR45Swap = true; }, {timeoutMs: 45}),
      {code: 'EBUSY'}
    );
    mSwapOnLockRd.mock.restore();
    mTrackSwapAcq.mock.restore();
    assert.equal(swappedDuringLockReaddir, true);
    assert.equal(enteredR45Swap, false, 'Bridge replacement during final lockDir readdir MUST NOT enter callback!');
    await origMkdir(path.join(tstoreR45Swap, `rel-000000000001-${process.pid}-${r45LiveTok}`));
    await isoW2.atomicWrite(targetR45Swap, '{"r45SwapRecovered":true}');
    assert.equal(await fs.readFile(targetR45Swap, 'utf8'), '{"r45SwapRecovered":true}');

    // - P2-01: Transient `EMFILE` during worker beacon initialization retries (never caches `null`!) and publishes
    //   beacon-tagged tickets so `Worker.terminate()` is immediately reclaimed by Main Thread, new Worker, AND foreign OS process!
    const wsR45BeaconEmfile = await tempDir(t);
    const targetR45Beacon = path.join(wsR45BeaconEmfile, 'r45-beacon-emfile.json');
    const lockR45Beacon = path.join(wsR45BeaconEmfile, '.lock-r45-beacon-emfile.json.lck');
    const tstoreR45Beacon = path.join(wsR45BeaconEmfile, '.mglk-tstore-r45-beacon-emfile.json.lck');
    const r45SeedTok = randomUUID();
    await origMkdir(lockR45Beacon);
    await origMkdir(tstoreR45Beacon);
    await origMkdir(path.join(tstoreR45Beacon, 'mglk-v2'));
    await origMkdir(path.join(tstoreR45Beacon, 'seq-000000000001'));
    await origMkdir(path.join(tstoreR45Beacon, `acq-000000000001-${process.pid}-${r45SeedTok}`));
    await origMkdir(path.join(tstoreR45Beacon, `rel-000000000001-${process.pid}-${r45SeedTok}`));
    const emfileWorker = new Worker([
      'import net from "node:net";',
      'import {parentPort} from "node:worker_threads";',
      'const origCreateServer = net.createServer.bind(net);',
      'let failBeaconOnce = true;',
      'net.createServer = (...args) => {',
      '  if (failBeaconOnce) {',
      '    failBeaconOnce = false;',
      '    const e = new Error("EMFILE: injected beacon init failure");',
      '    e.code = "EMFILE";',
      '    throw e;',
      '  }',
      '  return origCreateServer(...args);',
      '};',
      `const {withFileWriteLock} = await import(${JSON.stringify(srvUrlDiffTmp)});`,
      `await withFileWriteLock(${JSON.stringify(targetR45Beacon)}, async () => {`,
      '  setInterval(() => {}, 1000);',
      '  parentPort.postMessage("locked_after_beacon_retry");',
      '  await new Promise(() => {});',
      '});',
    ].join('\n'), {eval: true});
    await new Promise((resolve, reject) => {
      emfileWorker.once('message', m => (m === 'locked_after_beacon_retry' ? resolve() : reject(new Error(String(m)))));
      emfileWorker.once('error', reject);
    });
    await emfileWorker.terminate();
    await new Promise((resolve, reject) => {
      const cpRec = spawnDiffTmp(process.execPath, [
        '--input-type=module',
        '-e',
        `import {atomicWrite} from ${JSON.stringify(srvUrlDiffTmp)};\nawait atomicWrite(${JSON.stringify(targetR45Beacon)}, '{"reclaimedAfterBeaconEmfile":true}');`,
      ], {stdio: 'inherit', windowsHide: true});
      cpRec.on('error', reject);
      cpRec.on('exit', c => (c === 0 ? resolve() : reject(new Error(`cpRec exited ${c}`))));
    });
    assert.equal(await fs.readFile(targetR45Beacon, 'utf8'), '{"reclaimedAfterBeaconEmfile":true}');

    // - P2-02: Persistent bridge `readdir` `EIO` + fallback `rel-*` `EBUSY` while container is replaced with an empty directory ->
    //   next retry detects replaced empty container via `lstat` / `acqDir` continuity and creates ZERO entries in replacement!
    const wsR45FbRep = await tempDir(t);
    const targetR45FbRep = path.join(wsR45FbRep, 'r45-fb-replace-empty.json');
    const lockR45FbRep = path.join(wsR45FbRep, '.lock-r45-fb-replace-empty.json.lck');
    const tstoreR45FbRep = path.join(wsR45FbRep, '.mglk-tstore-r45-fb-replace-empty.json.lck');
    const fbSeedTok = randomUUID();
    await origMkdir(lockR45FbRep);
    await origMkdir(tstoreR45FbRep);
    await origMkdir(path.join(tstoreR45FbRep, 'mglk-v2'));
    await origMkdir(path.join(tstoreR45FbRep, 'seq-000000000001'));
    await origMkdir(path.join(tstoreR45FbRep, `acq-000000000001-${process.pid}-${fbSeedTok}`));
    await origMkdir(path.join(tstoreR45FbRep, `rel-000000000001-${process.pid}-${fbSeedTok}`));
    let inR45FbCallback = false;
    let replacedOnFallbackEbusy = false;
    const mPersistBridgeRdEio = t.mock.method(fs, 'readdir', async (target, ...rest) => {
      if (inR45FbCallback && !replacedOnFallbackEbusy && target === tstoreR45FbRep) {
        const e = new Error('EIO: persistent bridge readdir on release');
        e.code = 'EIO';
        throw e;
      }
      return origReaddirR41(target, ...rest);
    });
    const mFbMkdirEbusyReplace = t.mock.method(fs, 'mkdir', async (target, ...rest) => {
      if (inR45FbCallback && !replacedOnFallbackEbusy && typeof target === 'string' &&
          path.dirname(target) === tstoreR45FbRep && /^rel-000000000002-/.test(path.basename(target))) {
        replacedOnFallbackEbusy = true;
        await origRm(tstoreR45FbRep, {recursive: true, force: true});
        await origMkdir(tstoreR45FbRep);
        const e = new Error('EBUSY: first fallback bridge rel mkdir');
        e.code = 'EBUSY';
        throw e;
      }
      return origMkdir(target, ...rest);
    });
    await assert.rejects(
      isoW1.withFileWriteLock(targetR45FbRep, async () => { inR45FbCallback = true; }),
      {code: 'EIO'}
    );
    mFbMkdirEbusyReplace.mock.restore();
    mPersistBridgeRdEio.mock.restore();
    assert.equal(replacedOnFallbackEbusy, true);
    assert.deepEqual(await fs.readdir(tstoreR45FbRep), [], 'Fallback retry MUST NOT populate replaced empty directory!');

    // - P2-03: `ENOSPC` injected right after exclusive `{flag: 'wx'}` seal file creation leaves an empty 0-byte seal file ->
    //   after fault clears, two consecutive independent acquisition attempts BOTH succeed without `EEXIST`!
    const wsR45SealEnospc = await tempDir(t);
    const targetR45Seal = path.join(wsR45SealEnospc, 'r45-seal-enospc.json');
    const tstoreR45Seal = path.join(wsR45SealEnospc, '.mglk-tstore-r45-seal-enospc.json.lck');
    let failSealWriteOnce = true;
    const mSealEnospc = t.mock.method(fs, 'writeFile', async (target, data, opts, ...rest) => {
      if (failSealWriteOnce && target === tstoreR45Seal && opts?.flag === 'wx') {
        failSealWriteOnce = false;
        // Simulate exclusive file creation succeeding (`0` bytes) followed by write `ENOSPC`!
        await origWriteFile(tstoreR45Seal, '', {flag: 'wx'});
        const e = new Error('ENOSPC: interrupted seal content write');
        e.code = 'ENOSPC';
        throw e;
      }
      return origWriteFile(target, data, opts, ...rest);
    });
    await assert.rejects(isoW1.atomicWrite(targetR45Seal, '{"s":0}'), {code: 'ENOSPC'});
    mSealEnospc.mock.restore();
    assert.equal((await fs.lstat(tstoreR45Seal)).size, 0);
    await isoW1.atomicWrite(targetR45Seal, '{"s":1}');
    await isoW2.atomicWrite(targetR45Seal, '{"s":2}');
    assert.equal(await fs.readFile(targetR45Seal, 'utf8'), '{"s":2}');

    // Round 46 / Round 47 complete closure regressions:
    // 1) `r46-inline-final-async-hook.json` (P1-01): Inline Round-39 V2 activation during the VERY LAST asynchronous
    //    observation in `acquireCrossProcessFileLock` (after `fs.readdir(lockDir)` already resolved!) is caught by
    //    `verifyAdmissionSync` immediately adjacent to callback entry (`entered = false`)!
    {
      const wsR46Inline = await tempDir(t);
      const targetR46Inline = path.join(wsR46Inline, 'r46-inline-final-async-hook.json');
      const lockR46Inline = path.join(wsR46Inline, '.lock-r46-inline-final-async-hook.json.lck');
      const tstoreR46Inline = path.join(wsR46Inline, '.mglk-tstore-r46-inline-final-async-hook.json.lck');
      const bootR46Inline = (await resolveLockTicketPrefix(targetR46Inline)).bootDir;
      const infoR46Inline = await resolveLockTicketPrefix(targetR46Inline);
      const r46InlineTok = randomUUID();
      let flatAcqR46Seen = false;
      let lockRdAfterFlatSeen = false;
      let injectedOnFinalAsyncHook = false;
      const mTrackFlatR46 = t.mock.method(fs, 'mkdir', async (target, ...rest) => {
        const r = await origMkdir(target, ...rest);
        if (typeof target === 'string' && path.dirname(target) === wsR46Inline &&
            path.basename(target).startsWith(`${infoR46Inline.prefix}acq-000000000001-`)) {
          flatAcqR46Seen = true;
        }
        return r;
      });
      const mDelayTstoreAndInjectLast = t.mock.method(fs, 'lstat', async (target, ...rest) => {
        if (flatAcqR46Seen && !injectedOnFinalAsyncHook && (target === tstoreR46Inline || target === bootR46Inline)) {
          // Ensure `fs.readdir(lockR46Inline)` finishes FIRST, then inject inline V2 on the very last `lstat`!
          await new Promise(r => setTimeout(r, 8));
          const st = await origLstatR41(target, ...rest);
          if (lockRdAfterFlatSeen && !injectedOnFinalAsyncHook && target === bootR46Inline) {
            injectedOnFinalAsyncHook = true;
            await origMkdir(path.join(lockR46Inline, 'mglk-v2'));
            await origMkdir(path.join(lockR46Inline, 'seq-000000000001'));
            await origMkdir(path.join(lockR46Inline, 'seal-000000000001'));
            await origMkdir(path.join(lockR46Inline, `acq-000000000001-${process.pid}-${r46InlineTok}`));
          }
          return st;
        }
        return origLstatR41(target, ...rest);
      });
      const mTrackLockRdR46 = t.mock.method(fs, 'readdir', async (target, ...rest) => {
        const res = await origReaddirR41(target, ...rest);
        if (flatAcqR46Seen && target === lockR46Inline) {
          lockRdAfterFlatSeen = true;
        }
        return res;
      });
      let enteredR46Inline = false;
      await assert.rejects(
        isoW1.withFileWriteLock(targetR46Inline, async () => { enteredR46Inline = true; }, {timeoutMs: 55}),
        {code: 'EBUSY'}
      );
      mTrackLockRdR46.mock.restore();
      mDelayTstoreAndInjectLast.mock.restore();
      mTrackFlatR46.mock.restore();
      assert.equal(injectedOnFinalAsyncHook, true, 'Must inject on the very last async observation after lockDir readdir!');
      assert.equal(enteredR46Inline, false, 'Synchronous final admission MUST block callback entry!');
      await origMkdir(path.join(lockR46Inline, `rel-000000000001-${process.pid}-${r46InlineTok}`));
      await isoW2.atomicWrite(targetR46Inline, '{"r46InlineClosed":true}');
      assert.equal(await fs.readFile(targetR46Inline, 'utf8'), '{"r46InlineClosed":true}');
    }

    // 2) `r46-bridge-final-async-hook.json` (P1-02): Bridge replacement with an active V2 store during the VERY LAST
    //    asynchronous `fs.readdir(lockDir)` (after bridge continuity check already resolved!) is caught by
    //    `verifyAdmissionSync` immediately adjacent to callback entry (`entered = false`)!
    {
      const wsR46Bridge = await tempDir(t);
      const targetR46Bridge = path.join(wsR46Bridge, 'r46-bridge-final-async-hook.json');
      const lockR46Bridge = path.join(wsR46Bridge, '.lock-r46-bridge-final-async-hook.json.lck');
      const tstoreR46Bridge = path.join(wsR46Bridge, '.mglk-tstore-r46-bridge-final-async-hook.json.lck');
      const infoR46Bridge = await resolveLockTicketPrefix(targetR46Bridge);
      const seedBrTok = randomUUID();
      const activeBrTok = randomUUID();
      await origMkdir(lockR46Bridge);
      await origMkdir(tstoreR46Bridge);
      await origMkdir(path.join(tstoreR46Bridge, 'mglk-v2'));
      await origMkdir(path.join(tstoreR46Bridge, 'seq-000000000001'));
      await origMkdir(path.join(tstoreR46Bridge, `acq-000000000001-${process.pid}-${seedBrTok}`));
      await origMkdir(path.join(tstoreR46Bridge, `rel-000000000001-${process.pid}-${seedBrTok}`));
      let flatAcqBrSeen = false;
      let swappedOnFinalLockRd = false;
      const mTrackBrFlat = t.mock.method(fs, 'mkdir', async (target, ...rest) => {
        const r = await origMkdir(target, ...rest);
        if (typeof target === 'string' && path.dirname(target) === wsR46Bridge &&
            path.basename(target).startsWith(`${infoR46Bridge.prefix}acq-000000000001-`)) {
          flatAcqBrSeen = true;
        }
        return r;
      });
      const mDelayLockRdAndSwapLast = t.mock.method(fs, 'readdir', async (target, ...rest) => {
        if (flatAcqBrSeen && !swappedOnFinalLockRd && target === lockR46Bridge) {
          // Delay `fs.readdir(lockDir)` so parallel bridge continuity check finishes FIRST, then swap bridge store!
          await new Promise(r => setTimeout(r, 12));
          const res = await origReaddirR41(target, ...rest);
          swappedOnFinalLockRd = true;
          await origRm(tstoreR46Bridge, {recursive: true, force: true});
          await origMkdir(tstoreR46Bridge);
          await origMkdir(path.join(tstoreR46Bridge, 'mglk-v2'));
          await origMkdir(path.join(tstoreR46Bridge, 'seq-000000000001'));
          await origMkdir(path.join(tstoreR46Bridge, 'seal-000000000001'));
          await origMkdir(path.join(tstoreR46Bridge, `acq-000000000001-${process.pid}-${activeBrTok}`));
          return res;
        }
        return origReaddirR41(target, ...rest);
      });
      let enteredR46Bridge = false;
      await assert.rejects(
        isoW1.withFileWriteLock(targetR46Bridge, async () => { enteredR46Bridge = true; }, {timeoutMs: 55}),
        {code: 'EBUSY'}
      );
      mDelayLockRdAndSwapLast.mock.restore();
      mTrackBrFlat.mock.restore();
      assert.equal(swappedOnFinalLockRd, true);
      assert.equal(enteredR46Bridge, false, 'Synchronous final admission MUST block callback entry after bridge swap!');
      await origMkdir(path.join(tstoreR46Bridge, `rel-000000000001-${process.pid}-${activeBrTok}`));
      await isoW2.atomicWrite(targetR46Bridge, '{"r46BridgeClosed":true}');
      assert.equal(await fs.readFile(targetR46Bridge, 'utf8'), '{"r46BridgeClosed":true}');
    }

    // 3) `r46-beacon-runtime-emfile.json` & `r46-beacon-runtime-error-repeat.json` (NEW-P1-03):
    //    Injected post-listen runtime `EMFILE` and repeated runtime errors (`ENFILE`, `ECONNABORTED`, `EIO`) NEVER close
    //    a functioning beacon server or produce unhandled errors; the exact same `beaconId` remains reachable and an
    //    independent OS process blocks with `EBUSY` while the worker is inside its callback!
    {
      const wsR46Rt = await tempDir(t);
      const targetR46Rt = path.join(wsR46Rt, 'r46-beacon-runtime-emfile.json');
      const targetR46Rep = path.join(wsR46Rt, 'r46-beacon-runtime-error-repeat.json');
      await fs.writeFile(targetR46Rep, '{"repeat":true}');
      let releaseRtWorker = null;
      const rtWorker = new Worker([
        'import net from "node:net";',
        'import {parentPort, threadId} from "node:worker_threads";',
        `const {withFileWriteLock, ensureCurrentThreadBeacon} = await import(${JSON.stringify(srvUrlDiffTmp)});`,
        'const probeAddr = addr => new Promise(res => {',
        '  const s = net.connect(addr);',
        '  s.once("connect", () => { s.destroy(); res(true); });',
        '  s.once("error", () => { s.destroy(); res(false); });',
        '});',
        `await withFileWriteLock(${JSON.stringify(targetR46Rt)}, async () => {`,
        '  const rec = await process[Symbol.for("morphogem.threadLockBeacons")].get(threadId);',
        '  const origBeaconId = rec.beaconId;',
        '  const origSrv = rec.srv;',
        '  // Single post-listen EMFILE runtime error:',
        '  rec.srv.emit("error", Object.assign(new Error("EMFILE: runtime accept"), {code: "EMFILE"}));',
        '  const listeningAfterEmfile = rec.srv.listening;',
        '  const reachableAfterEmfile = await probeAddr(rec.addr);',
        '  // Repeated runtime errors:',
        '  for (const code of ["EMFILE", "ENFILE", "ECONNABORTED", "EIO", "EMFILE"]) {',
        '    rec.srv.emit("error", Object.assign(new Error("runtime " + code), {code}));',
        '  }',
        '  const listeningAfterRepeat = rec.srv.listening;',
        '  const reachableAfterRepeat = await probeAddr(rec.addr);',
        '  const currentBeaconId = await ensureCurrentThreadBeacon();',
        '  parentPort.postMessage({',
        '    origBeaconId, currentBeaconId, sameServer: rec.srv === origSrv,',
        '    listeningAfterEmfile, reachableAfterEmfile, listeningAfterRepeat, reachableAfterRepeat,',
        '  });',
        '  await new Promise(res => parentPort.once("message", res));',
        '});',
      ].join('\n'), {eval: true});
      const rtReport = await new Promise((resolve, reject) => {
        rtWorker.once('message', resolve);
        rtWorker.once('error', reject);
      });
      assert.equal(rtReport.listeningAfterEmfile, true, 'Post-listen EMFILE MUST NOT close functioning beacon server!');
      assert.equal(rtReport.reachableAfterEmfile, true, 'Beacon pipe MUST remain reachable after post-listen EMFILE!');
      assert.equal(rtReport.listeningAfterRepeat, true, 'Repeated runtime errors MUST NOT close beacon server!');
      assert.equal(rtReport.reachableAfterRepeat, true);
      assert.equal(rtReport.sameServer, true);
      assert.equal(rtReport.currentBeaconId, rtReport.origBeaconId);

      // Independent OS process MUST remain blocked (`EBUSY`) while `rtWorker` is still inside its callback!
      const foreignBlockedCode = await new Promise((resolve, reject) => {
        const cp = spawnDiffTmp(process.execPath, [
          '--input-type=module',
          '-e',
          `import {withFileWriteLock} from ${JSON.stringify(srvUrlDiffTmp)};\ntry { await withFileWriteLock(${JSON.stringify(targetR46Rt)}, async () => {}, {timeoutMs: 50}); process.exit(2); } catch (e) { process.exit(e?.code === 'EBUSY' ? 0 : 3); }`,
        ], {stdio: 'inherit', windowsHide: true});
        cp.on('error', reject);
        cp.on('exit', resolve);
      });
      assert.equal(foreignBlockedCode, 0, 'Independent OS process MUST block with EBUSY while worker holds lock!');
      releaseRtWorker = () => rtWorker.postMessage('release');
      releaseRtWorker();
      await new Promise((resolve, reject) => {
        rtWorker.once('exit', c => (c === 0 ? resolve() : reject(new Error(`rtWorker exited ${c}`))));
        rtWorker.once('error', reject);
      });
    }

    // 4) `r46-beacon-recovery-single-flight.json`: Concurrent `ensureCurrentThreadBeacon()` calls after unexpected
    //    listener close share ONE single-flight recovery operation and preserve the original `beaconId` and `addr`!
    {
      const wsR46Sf = await tempDir(t);
      const targetR46Sf = path.join(wsR46Sf, 'r46-beacon-recovery-single-flight.json');
      await fs.writeFile(targetR46Sf, '{"sf":true}');
      const sfReport = await new Promise((resolve, reject) => {
        const sfWorker = new Worker([
          'import net from "node:net";',
          'import {parentPort, threadId} from "node:worker_threads";',
          `const {ensureCurrentThreadBeacon} = await import(${JSON.stringify(srvUrlDiffTmp)});`,
          'const initialId = await ensureCurrentThreadBeacon();',
          'const rec = await process[Symbol.for("morphogem.threadLockBeacons")].get(threadId);',
          'const origAddr = rec.addr;',
          'const origCreateServer = net.createServer.bind(net);',
          'let recoveryServerCreates = 0;',
          'net.createServer = (...args) => {',
          '  recoveryServerCreates++;',
          '  const s = origCreateServer(...args);',
          '  const origListen = s.listen.bind(s);',
          '  s.listen = (...lArgs) => { setTimeout(() => origListen(...lArgs), 15); return s; };',
          '  return s;',
          '};',
          '// Close current listener and immediately fire 4 concurrent callers while single-flight recovery is in-flight:',
          'await new Promise(res => rec.srv.close(res));',
          'const sawInFlightPromise = Boolean(rec.recoveryPromise);',
          'const [id1, id2, id3, id4] = await Promise.all([',
          '  ensureCurrentThreadBeacon(),',
          '  ensureCurrentThreadBeacon(),',
          '  ensureCurrentThreadBeacon(),',
          '  ensureCurrentThreadBeacon(),',
          ']);',
          'const probeOk = await new Promise(res => {',
          '  const s = net.connect(rec.addr);',
          '  s.once("connect", () => { s.destroy(); res(true); });',
          '  s.once("error", () => { s.destroy(); res(false); });',
          '});',
          'parentPort.postMessage({',
          '  initialId, ids: [id1, id2, id3, id4], recoveryServerCreates, sawInFlightPromise,',
          '  sameAddr: rec.addr === origAddr, listening: rec.srv.listening, probeOk,',
          '});',
        ].join('\n'), {eval: true});
        sfWorker.once('message', resolve);
        sfWorker.once('error', reject);
      });
      assert.deepEqual(sfReport.ids, [sfReport.initialId, sfReport.initialId, sfReport.initialId, sfReport.initialId]);
      assert.equal(sfReport.sawInFlightPromise, true, 'recoveryPromise must be active when concurrent callers join!');
      assert.equal(sfReport.recoveryServerCreates, 1, 'Concurrent beacon recovery MUST share one single-flight operation!');
      assert.equal(sfReport.sameAddr, true);
      assert.equal(sfReport.listening, true);
      assert.equal(sfReport.probeOk, true);
    }

    // 5) `r46-beacon-unavailable-live-holder.json` & `r46-authoritative-worker-termination.json`:
    //    - Temporary/genuine beacon unavailability (`ENOENT`) while a live Worker holds the callback CANNOT admit an
    //      actual independent OS process (`0` overlap, `EBUSY`)!
    //    - Abrupt `Worker.terminate()` on a Worker holding authoritative ownership + legacy bridge + flat tickets
    //      (even with a dead beacon!) immediately releases authoritative ownership for an independent OS process!
    {
      const wsR46Auth = await tempDir(t);
      const customForeignTmp = await tempDir(t);
      const targetUnavail = path.join(wsR46Auth, 'r46-beacon-unavailable-live-holder.json');
      const liveOutageWorker = new Worker([
        'import net from "node:net";',
        'import fs from "node:fs/promises";',
        'import {parentPort, threadId} from "node:worker_threads";',
        `const {withFileWriteLock} = await import(${JSON.stringify(srvUrlDiffTmp)});`,
        `await withFileWriteLock(${JSON.stringify(targetUnavail)}, async () => {`,
        '  const rec = await process[Symbol.for("morphogem.threadLockBeacons")].get(threadId);',
        '  const origCreateServer = net.createServer.bind(net);',
        '  // Block beacon recovery with EMFILE and forcibly close the beacon pipe while staying alive in callback!',
        '  net.createServer = () => { const e = new Error("EMFILE: outage"); e.code = "EMFILE"; throw e; };',
        '  await new Promise(res => rec.srv.close(res));',
        '  const probeErrCode = await new Promise(res => {',
        '    const s = net.connect(rec.addr);',
        '    s.once("connect", () => { s.destroy(); res("CONNECTED"); });',
        '    s.once("error", e => { s.destroy(); res(e?.code || "ERR"); });',
        '  });',
        '  parentPort.postMessage({ready: true, probeErrCode});',
        '  await new Promise(res => parentPort.once("message", res));',
        '  net.createServer = origCreateServer;',
        `  await fs.writeFile(${JSON.stringify(targetUnavail)}, '{"writtenByLiveWorker":true}');`,
        '});',
      ].join('\n'), {eval: true});
      const outageMsg = await new Promise((resolve, reject) => {
        liveOutageWorker.once('message', resolve);
        liveOutageWorker.once('error', reject);
      });
      assert.equal(outageMsg.ready, true);
      assert.ok(outageMsg.probeErrCode === 'ENOENT' || outageMsg.probeErrCode === 'ECONNREFUSED');

      // Actual independent OS process with different TEMP/TMP attempts acquisition while beacon is dead (`ENOENT`)
      // and Worker is STILL LIVE inside callback -> MUST block with `EBUSY` (`exit 0`, never enters callback)!
      const foreignAttemptWhileLive = await new Promise((resolve, reject) => {
        const cp = spawnDiffTmp(process.execPath, [
          '--input-type=module',
          '-e',
          [
            `import {withFileWriteLock} from ${JSON.stringify(srvUrlDiffTmp)};`,
            'let entered = false;',
            'try {',
            `  await withFileWriteLock(${JSON.stringify(targetUnavail)}, async () => { entered = true; }, {timeoutMs: 65});`,
            '  process.exit(entered ? 10 : 11);',
            '} catch (e) {',
            '  process.exit(!entered && e?.code === "EBUSY" ? 0 : 12);',
            '}',
          ].join('\n'),
        ], {
          stdio: 'inherit',
          windowsHide: true,
          env: {...process.env, TEMP: customForeignTmp, TMP: customForeignTmp, TMPDIR: customForeignTmp},
        });
        cp.on('error', reject);
        cp.on('exit', resolve);
      });
      assert.equal(foreignAttemptWhileLive, 0, 'Beacon outage MUST NOT admit independent OS process during live callback!');

      // Release live worker cleanly -> independent OS process now acquires & commits!
      liveOutageWorker.postMessage('finish');
      await new Promise((resolve, reject) => {
        liveOutageWorker.once('exit', c => (c === 0 ? resolve() : reject(new Error(`liveOutageWorker exited ${c}`))));
        liveOutageWorker.once('error', reject);
      });
      assert.equal(await fs.readFile(targetUnavail, 'utf8'), '{"writtenByLiveWorker":true}');

      // Now test `r46-authoritative-worker-termination.json` with BOTH legacy Round-40 bridge + flat tickets + different TEMP/TMP!
      const targetAuthTerm = path.join(wsR46Auth, 'r46-authoritative-worker-termination.json');
      const lockAuthTerm = path.join(wsR46Auth, '.lock-r46-authoritative-worker-termination.json.lck');
      const tstoreAuthTerm = path.join(wsR46Auth, '.mglk-tstore-r46-authoritative-worker-termination.json.lck');
      const authSeedTok = randomUUID();
      await origMkdir(lockAuthTerm);
      await origMkdir(tstoreAuthTerm);
      await origMkdir(path.join(tstoreAuthTerm, 'mglk-v2'));
      await origMkdir(path.join(tstoreAuthTerm, 'seq-000000000001'));
      await origMkdir(path.join(tstoreAuthTerm, `acq-000000000001-${process.pid}-${authSeedTok}`));
      await origMkdir(path.join(tstoreAuthTerm, `rel-000000000001-${process.pid}-${authSeedTok}`));
      const termAuthWorker = new Worker([
        'import {parentPort} from "node:worker_threads";',
        `const {withFileWriteLock} = await import(${JSON.stringify(srvUrlDiffTmp)});`,
        `await withFileWriteLock(${JSON.stringify(targetAuthTerm)}, async () => {`,
        '  setInterval(() => {}, 1000);',
        '  parentPort.postMessage("authoritative_locked");',
        '  await new Promise(() => {});',
        '});',
      ].join('\n'), {eval: true});
      await new Promise((resolve, reject) => {
        termAuthWorker.once('message', m => (m === 'authoritative_locked' ? resolve() : reject(new Error(String(m)))));
        termAuthWorker.once('error', reject);
      });
      await termAuthWorker.terminate();
      await new Promise((resolve, reject) => {
        const cp = spawnDiffTmp(process.execPath, [
          '--input-type=module',
          '-e',
          `import {atomicWrite} from ${JSON.stringify(srvUrlDiffTmp)};\nawait atomicWrite(${JSON.stringify(targetAuthTerm)}, '{"reclaimedAfterAuthoritativeTerminate":true}');`,
        ], {
          stdio: 'inherit',
          windowsHide: true,
          env: {...process.env, TEMP: customForeignTmp, TMP: customForeignTmp, TMPDIR: customForeignTmp},
        });
        cp.on('error', reject);
        cp.on('exit', c => (c === 0 ? resolve() : reject(new Error(`cp exited ${c}`))));
      });
      assert.equal(await fs.readFile(targetAuthTerm, 'utf8'), '{"reclaimedAfterAuthoritativeTerminate":true}');
    }

    // Round 47 boundary closure regressions (`P1-01`, `P1-02`, `P1-03`, `P2-01`, `P2-02`):
    // - R47-P1-01: Destination starting as a final-component symbolic link replaced mid-callback via `atomicWriteUnlocked`
    //   (`fs.rename`) preserves authoritative `(canonicalParent, basename)` + referent kernel mutex exclusion even during
    //   beacon outage, AND non-`ENOENT` ancestor resolution errors (`EACCES`) fail closed!
    {
      const fsSyncMod = (await import('node:fs')).default;
      const {
        resolveAuthoritativeTargetMutexKeysSync,
        safeUnlinkOwnedUnixSocketSync,
        reclaimDeadPosixSocketIfRefused,
      } = await import('../server/server-blender.mjs');
      const wsR47Sym = await tempDir(t);
      const foreignTmpR47 = await tempDir(t);
      const referentPath = path.join(wsR47Sym, 'r47-referent.json');
      const destLinkPath = path.join(wsR47Sym, 'r47-p101-symlink-target-replace.json');
      await fs.writeFile(referentPath, '{"initialReferent":true}');

      // Non-`ENOENT` ancestor resolution failure (`EACCES`) MUST fail closed instead of falling back!
      const origRealpathNative = fsSyncMod.realpathSync.native;
      fsSyncMod.realpathSync.native = target => {
        if (target === wsR47Sym) {
          const e = new Error('EACCES: ancestor realpath denied');
          e.code = 'EACCES';
          throw e;
        }
        return origRealpathNative(target);
      };
      try {
        assert.throws(() => resolveAuthoritativeTargetMutexKeysSync(destLinkPath), {code: 'EACCES'});
      } finally {
        fsSyncMod.realpathSync.native = origRealpathNative;
      }

      // Create a real final-component symlink if permitted by OS privileges, otherwise simulate final-component symlink
      // inside the live Worker before `atomicWriteUnlocked` replaces `destLinkPath` with an ordinary file!
      let realFileSymlinkCreated = false;
      try {
        await fs.symlink(referentPath, destLinkPath, 'file');
        realFileSymlinkCreated = true;
      } catch {
        realFileSymlinkCreated = false;
      }

      const symHoldWorker = new Worker([
        'import net from "node:net";',
        'import fsSync from "node:fs";',
        'import {parentPort, threadId} from "node:worker_threads";',
        `const {withFileWriteLock, atomicWriteUnlocked} = await import(${JSON.stringify(srvUrlDiffTmp)});`,
        `const dest = ${JSON.stringify(destLinkPath)};`,
        `const ref = ${JSON.stringify(referentPath)};`,
        `const hasRealLink = ${JSON.stringify(realFileSymlinkCreated)};`,
        'const origLstatSync = fsSync.lstatSync.bind(fsSync);',
        'const origReadlinkSync = fsSync.readlinkSync.bind(fsSync);',
        'const origRealpathNat = fsSync.realpathSync.native;',
        'let simulateLinkBeforeReplace = !hasRealLink;',
        'if (!hasRealLink) {',
        '  fsSync.lstatSync = (p, ...r) => {',
        '    if (simulateLinkBeforeReplace && p === dest) {',
        '      const st = origLstatSync(ref, ...r);',
        '      return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {isSymbolicLink: () => true, isFile: () => false});',
        '    }',
        '    return origLstatSync(p, ...r);',
        '  };',
        '  fsSync.readlinkSync = (p, ...r) => (simulateLinkBeforeReplace && p === dest) ? ref : origReadlinkSync(p, ...r);',
        '  fsSync.realpathSync.native = (p, ...r) => (simulateLinkBeforeReplace && p === dest) ? origRealpathNat(ref, ...r) : origRealpathNat(p, ...r);',
        '}',
        'await withFileWriteLock(dest, async () => {',
        '  simulateLinkBeforeReplace = false;',
        '  fsSync.lstatSync = origLstatSync;',
        '  fsSync.readlinkSync = origReadlinkSync;',
        '  fsSync.realpathSync.native = origRealpathNat;',
        '  // Replace symlink destination with a regular file via atomicWriteUnlocked (fs.rename) while still inside callback!',
        '  await atomicWriteUnlocked(dest, Buffer.from(\'{"replacedRegularFile":true}\'));',
        '  // Simulate beacon outage while callback remains active!',
        '  const rec = await process[Symbol.for("morphogem.threadLockBeacons")].get(threadId);',
        '  const origCreate = net.createServer.bind(net);',
        '  net.createServer = () => { const e = new Error("EMFILE"); e.code = "EMFILE"; throw e; };',
        '  await new Promise(res => rec.srv.close(res));',
        '  parentPort.postMessage("replaced_and_holding");',
        '  await new Promise(res => parentPort.once("message", res));',
        '  net.createServer = origCreate;',
        '});',
      ].join('\n'), {eval: true});

      t.after(() => symHoldWorker.terminate().catch(() => {}));
      await new Promise((resolve, reject) => {
        symHoldWorker.once('message', m => (m === 'replaced_and_holding' ? resolve() : reject(new Error(String(m)))));
        symHoldWorker.once('error', reject);
      });
      assert.equal((await fs.lstat(destLinkPath)).isSymbolicLink(), false, 'Destination must now be an ordinary file!');

      // Independent OS processes contending on `destLinkPath` AND on `referentPath` MUST BOTH block with `EBUSY`!
      for (const contendTarget of [destLinkPath, referentPath]) {
        const code = await new Promise((resolve, reject) => {
          const cp = spawnDiffTmp(process.execPath, [
            '--input-type=module',
            '-e',
            `import {withFileWriteLock} from ${JSON.stringify(srvUrlDiffTmp)};\nlet entered = false;\ntry { await withFileWriteLock(${JSON.stringify(contendTarget)}, async () => { entered = true; }, {timeoutMs: 65}); process.exit(entered ? 20 : 21); } catch (e) { process.exit(!entered && e?.code === 'EBUSY' ? 0 : 22); }`,
          ], {
            stdio: 'inherit',
            windowsHide: true,
            env: {...process.env, TEMP: foreignTmpR47, TMP: foreignTmpR47, TMPDIR: foreignTmpR47},
          });
          cp.on('error', reject);
          cp.on('exit', resolve);
        });
        assert.equal(code, 0, `Contender on ${path.basename(contendTarget)} MUST block with EBUSY across symlink replacement!`);
      }

      symHoldWorker.postMessage('done');
      await new Promise((resolve, reject) => {
        symHoldWorker.once('exit', c => (c === 0 ? resolve() : reject(new Error(`symHoldWorker exited ${c}`))));
        symHoldWorker.once('error', reject);
      });

      // - R47-P1-02: Bridged inline V2 container rejects concurrently introduced live V1 `mglk1-<pid>-<token>` owner
      //   during flat acquisition (`entered = false`, `EBUSY`), and bridges cleanly once V1 owner is dead!
      const wsR47BrV1 = await tempDir(t);
      const targetR47BrV1 = path.join(wsR47BrV1, 'r47-p102-bridged-inline-v1-owner.json');
      const lockR47BrV1 = path.join(wsR47BrV1, '.lock-r47-p102-bridged-inline-v1-owner.json.lck');
      const infoR47BrV1 = await resolveLockTicketPrefix(targetR47BrV1);
      const seedInlineTok = randomUUID();
      const liveInjectedV1Tok = randomUUID();
      await origMkdir(lockR47BrV1);
      await origMkdir(path.join(lockR47BrV1, 'mglk-v2'));
      await origMkdir(path.join(lockR47BrV1, 'seq-000000000001'));
      await origMkdir(path.join(lockR47BrV1, `acq-000000000001-${process.pid}-${seedInlineTok}`));
      await origMkdir(path.join(lockR47BrV1, `rel-000000000001-${process.pid}-${seedInlineTok}`));
      activeSetForR40.add(liveInjectedV1Tok);
      let injectedLiveV1IntoBridged = false;
      const liveV1Dir = path.join(lockR47BrV1, `mglk1-${process.pid}-${liveInjectedV1Tok}`);
      const mInjectV1OnFlatAcq = t.mock.method(fs, 'mkdir', async (target, ...rest) => {
        const r = await origMkdir(target, ...rest);
        if (!injectedLiveV1IntoBridged && typeof target === 'string' && path.dirname(target) === wsR47BrV1 &&
            path.basename(target).startsWith(`${infoR47BrV1.prefix}acq-000000000001-`)) {
          injectedLiveV1IntoBridged = true;
          await origMkdir(liveV1Dir);
        }
        return r;
      });
      let enteredWithBridgedV1 = false;
      await assert.rejects(
        isoW1.withFileWriteLock(targetR47BrV1, async () => { enteredWithBridgedV1 = true; }, {timeoutMs: 55}),
        {code: 'EBUSY'}
      );
      mInjectV1OnFlatAcq.mock.restore();
      assert.equal(injectedLiveV1IntoBridged, true);
      assert.equal(enteredWithBridgedV1, false, 'Bridged inline V2 container MUST reject newly introduced live V1 owner!');
      // Replace live V1 owner with a dead-PID V1 owner alongside the inline V2 tickets -> subsequent writes bridge & succeed!
      activeSetForR40.delete(liveInjectedV1Tok);
      await origRm(liveV1Dir, {recursive: true, force: true});
      await origMkdir(path.join(lockR47BrV1, `mglk1-99999994-${randomUUID()}`));
      await isoW2.atomicWrite(targetR47BrV1, '{"recoveredAfterV1OwnerDied":true}');
      assert.equal(await fs.readFile(targetR47BrV1, 'utf8'), '{"recoveredAfterV1OwnerDied":true}');

      // - R47-P1-03: macOS/BSD socket cleanup & dead-socket reclamation NEVER delete replacement files, directories,
      //   mismatched/zero-inode sockets, or pre-existing aged reclaim-guard directories!
      const wsR47Posix = await tempDir(t);
      const fakeSockPath = path.join(wsR47Posix, 'km-simulated.sock');
      const agedGuardDir = path.join(wsR47Posix, 'km-rec-simulated.lck');
      await fs.writeFile(fakeSockPath, 'replacement-ordinary-file');
      await origMkdir(agedGuardDir);
      const sixtySecAgo = Math.floor((Date.now() - 60000) / 1000);
      await fs.utimes(agedGuardDir, sixtySecAgo, sixtySecAgo);

      const expectedBoundSockStat = {
        dev: 77,
        ino: 123456,
        uid: typeof process.getuid === 'function' ? process.getuid() : 0,
        isSymbolicLink: () => false,
        isSocket: () => true,
      };
      // 1) Real regular file on disk at `fakeSockPath` -> `safeUnlinkOwnedUnixSocketSync` MUST return `false` and preserve file!
      assert.equal(safeUnlinkOwnedUnixSocketSync(fakeSockPath, expectedBoundSockStat), false);
      assert.equal(await fs.readFile(fakeSockPath, 'utf8'), 'replacement-ordinary-file');
      // 2) Different-inode socket or `ino = 0` socket -> MUST refuse unlink!
      let simulatedUnlinks = 0;
      for (const badCurSt of [
        {...expectedBoundSockStat, ino: 999999},
        {...expectedBoundSockStat, ino: 0},
        {...expectedBoundSockStat, isSocket: () => false},
        {...expectedBoundSockStat, isSymbolicLink: () => true},
      ]) {
        assert.equal(
          safeUnlinkOwnedUnixSocketSync(fakeSockPath, expectedBoundSockStat, {
            statFn: () => badCurSt,
            unlinkFn: () => { simulatedUnlinks++; },
          }),
          false
        );
      }
      assert.equal(simulatedUnlinks, 0);
      // 3) Aged pre-existing guard directory (>60s old!) -> `reclaimDeadPosixSocketIfRefused` MUST NOT rmdir it or unlink!
      let guardRmdirCalls = 0;
      const agedRes = await reclaimDeadPosixSocketIfRefused(fakeSockPath, agedGuardDir, {
        forcePosix: true,
        probeRefusedFn: async () => true,
        statFn: p => (p === fakeSockPath ? expectedBoundSockStat : fsSyncMod.lstatSync(p)),
        unlinkFn: () => { simulatedUnlinks++; },
        rmdirFn: () => { guardRmdirCalls++; },
      });
      assert.equal(agedRes, false);
      assert.equal(simulatedUnlinks, 0);
      assert.equal(guardRmdirCalls, 0);
      assert.equal((await fs.lstat(agedGuardDir)).isDirectory(), true, 'Aged pre-existing guard directory MUST survive untouched!');
      await origRmdir(agedGuardDir);
      // 4) Verified dead socket (`isSocket`, matching `dev` & `ino > 0`, free guard) -> unlinks socket & removes owned guard!
      const cleanRes = await reclaimDeadPosixSocketIfRefused(fakeSockPath, agedGuardDir, {
        forcePosix: true,
        probeRefusedFn: async () => true,
        statFn: p => (p === fakeSockPath ? expectedBoundSockStat : fsSyncMod.lstatSync(p)),
        unlinkFn: () => { simulatedUnlinks++; },
      });
      assert.equal(cleanRes, true);
      assert.equal(simulatedUnlinks, 1);
      assert.equal(await fs.lstat(agedGuardDir).then(() => true, () => false), false);

      // - R47-P2-01: Exhausted 6-attempt `EMFILE` beacon recovery rejects ALL concurrent callers consistently (never 7th
      //   createServer during wave 1!) AND preserves the original `beaconId` when attempt #7 subsequently succeeds!
      const p201Report = await new Promise((resolve, reject) => {
        const w = new Worker([
          'import net from "node:net";',
          'import {parentPort, threadId} from "node:worker_threads";',
          `const {ensureCurrentThreadBeacon} = await import(${JSON.stringify(srvUrlDiffTmp)});`,
          'const origId = await ensureCurrentThreadBeacon();',
          'const rec = await process[Symbol.for("morphogem.threadLockBeacons")].get(threadId);',
          'const origAddr = rec.addr;',
          'const origCreate = net.createServer.bind(net);',
          'let attempts = 0;',
          'net.createServer = (...args) => {',
          '  attempts++;',
          '  if (attempts <= 6) {',
          '    const e = new Error("EMFILE: wave1 #" + attempts);',
          '    e.code = "EMFILE";',
          '    throw e;',
          '  }',
          '  return origCreate(...args);',
          '};',
          'await new Promise(res => rec.srv.close(res));',
          'const wave1 = await Promise.allSettled([',
          '  ensureCurrentThreadBeacon(),',
          '  ensureCurrentThreadBeacon(),',
          '  ensureCurrentThreadBeacon(),',
          '  ensureCurrentThreadBeacon(),',
          ']);',
          'const attemptsAfterWave1 = attempts;',
          'const recoveredId = await ensureCurrentThreadBeacon();',
          'parentPort.postMessage({',
          '  origId, recoveredId, attemptsAfterWave1, totalAttempts: attempts,',
          '  wave1Outcomes: wave1.map(r => r.status === "rejected" ? r.reason?.code : r.value),',
          '  sameAddr: rec.addr === origAddr, listening: rec.srv.listening,',
          '});',
        ].join('\n'), {eval: true});
        w.once('message', resolve);
        w.once('error', reject);
      });
      assert.deepEqual(p201Report.wave1Outcomes, ['EMFILE', 'EMFILE', 'EMFILE', 'EMFILE']);
      assert.equal(p201Report.attemptsAfterWave1, 6, 'Wave 1 MUST NOT mint a 7th fresh beacon initialization!');
      assert.equal(p201Report.totalAttempts, 7);
      assert.equal(p201Report.recoveredId, p201Report.origId, 'Subsequent recovery MUST preserve original beaconId!');
      assert.equal(p201Report.sameAddr, true);
      assert.equal(p201Report.listening, true);

      // - R47-P2-02: Standalone top-level-await Node CLI process (`spawn`, ZERO `setInterval` keepalive!) awaiting
      //   `ensureCurrentThreadBeacon()` across a transient `EMFILE` recovery backoff timer MUST keep the event loop
      //   alive until recovery completes (`exit 0`, zero `Detected unsettled top-level await` warning)!
      const topLevelCliRes = await new Promise((resolve, reject) => {
        const cliCode = [
          'import net from "node:net";',
          `const {ensureCurrentThreadBeacon} = await import(${JSON.stringify(srvUrlDiffTmp)});`,
          'const origId = await ensureCurrentThreadBeacon({requireBeacon: true});',
          'const rec = await process[Symbol.for("morphogem.threadLockBeacons")].get(0);',
          'const origCreate = net.createServer.bind(net);',
          'let failOnce = true;',
          'net.createServer = (...args) => {',
          '  if (failOnce) {',
          '    failOnce = false;',
          '    const e = new Error("EMFILE: transient top-level await recovery");',
          '    e.code = "EMFILE";',
          '    throw e;',
          '  }',
          '  return origCreate(...args);',
          '};',
          'await new Promise(res => rec.srv.close(res));',
          'const recoveredId = await ensureCurrentThreadBeacon({requireBeacon: true});',
          'if (recoveredId !== origId || !rec.srv?.listening) process.exit(42);',
          'console.log("TOP_LEVEL_OK:" + recoveredId);',
        ].join('\n');
        const cp = spawnDiffTmp(process.execPath, ['--input-type=module', '-e', cliCode], {
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
        let out = '';
        let errOut = '';
        cp.stdout.on('data', d => { out += d; });
        cp.stderr.on('data', d => { errOut += d; });
        cp.on('error', reject);
        cp.on('exit', code => resolve({code, out: out.trim(), errOut}));
      });
      assert.equal(topLevelCliRes.code, 0, `Standalone top-level await CLI exited ${topLevelCliRes.code}: ${topLevelCliRes.errOut}`);
      assert.match(topLevelCliRes.out, /^TOP_LEVEL_OK:[a-f0-9]{8}$/);
      assert.doesNotMatch(topLevelCliRes.errOut, /Detected unsettled top-level await/i);

      // Round 48 closure regressions (`P1-01-R`, `P1-03-R`, `P2-03`, `P2-04`, `P2-05`):
      // - R48-P1-01-R: Symlink retargeting (`link.json -> X` retargeted to `link.json -> Y`) while Writer B is blocked
      //   waiting on Writer A MUST cause Writer B to revalidate, unwind `{link.json, X}`, and acquire `{link.json, Y}`
      //   so an independent OS process Writer C contending on `Y` directly blocks with `EBUSY` (`0` overlap)!
      {
        const wsRetarget = await tempDir(t);
        const linkPath = path.join(wsRetarget, 'r48-retarget-link.json');
        const targetX = path.join(wsRetarget, 'r48-x.json');
        const targetY = path.join(wsRetarget, 'r48-y.json');
        const linkStateFile = path.join(wsRetarget, 'sim-link-target.txt');
        await fs.writeFile(targetX, '{"x":1}');
        await fs.writeFile(targetY, '{"y":1}');
        await fs.writeFile(linkStateFile, targetX);

        const symlinkHookSnippet = [
          'import fsSync from "node:fs";',
          `const linkP = ${JSON.stringify(linkPath)};`,
          `const stateP = ${JSON.stringify(linkStateFile)};`,
          'const origLstat = fsSync.lstatSync.bind(fsSync);',
          'const origReadlink = fsSync.readlinkSync.bind(fsSync);',
          'const origRealNat = fsSync.realpathSync.native;',
          'fsSync.lstatSync = (p, ...r) => {',
          '  if (p === linkP) {',
          '    const curTarget = fsSync.readFileSync(stateP, "utf8").trim();',
          '    const st = origLstat(curTarget, ...r);',
          '    return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {isSymbolicLink: () => true, isFile: () => false});',
          '  }',
          '  return origLstat(p, ...r);',
          '};',
          'fsSync.readlinkSync = (p, ...r) => p === linkP ? fsSync.readFileSync(stateP, "utf8").trim() : origReadlink(p, ...r);',
          'fsSync.realpathSync.native = (p, ...r) => p === linkP ? origRealNat(fsSync.readFileSync(stateP, "utf8").trim(), ...r) : origRealNat(p, ...r);',
        ].join('\n');

        const workerA = new Worker([
          'import fs from "node:fs/promises";',
          'import {parentPort} from "node:worker_threads";',
          symlinkHookSnippet,
          `const {withFileWriteLock} = await import(${JSON.stringify(srvUrlDiffTmp)});`,
          `await withFileWriteLock(${JSON.stringify(linkPath)}, async () => {`,
          '  parentPort.postMessage("A_entered_on_X");',
          '  await new Promise(res => parentPort.once("message", res));',
          `  await fs.writeFile(${JSON.stringify(linkStateFile)}, ${JSON.stringify(targetY)});`,
          '  parentPort.postMessage("A_retargeted_to_Y");',
          '});',
        ].join('\n'), {eval: true});
        t.after(() => workerA.terminate().catch(() => {}));
        await new Promise((resolve, reject) => {
          workerA.once('message', m => (m === 'A_entered_on_X' ? resolve() : reject(new Error(String(m)))));
          workerA.once('error', reject);
        });

        // Launch Worker B while `link.json -> X` is held by Worker A: B initially resolves `{link.json, X}` and waits!
        // Launch Worker B with an explicit backend-agnostic kernel-mutex contention barrier (`Round 50 P2-01`,
        // working identically across Windows Named Pipes, Linux Abstract Sockets, AND macOS/BSD/`MORPHOGEM_FORCE_POSIX_IPC=1`)!
        let bEnteredPromiseResolve;
        const bEnteredPromise = new Promise(r => { bEnteredPromiseResolve = r; });
        const workerB = new Worker([
          'import net from "node:net";',
          'import {parentPort, threadId} from "node:worker_threads";',
          symlinkHookSnippet,
          'let reportedKernelBlock = false;',
          'globalThis[Symbol.for("morphogem.onKernelMutexContention")] = () => {',
          '  if (!reportedKernelBlock) {',
          '    reportedKernelBlock = true;',
          '    parentPort.postMessage("B_blocked_on_kernel_mutex");',
          '  }',
          '};',
          `const {withFileWriteLock} = await import(${JSON.stringify(srvUrlDiffTmp)});`,
          `await withFileWriteLock(${JSON.stringify(linkPath)}, async () => {`,
          '  delete globalThis[Symbol.for("morphogem.onKernelMutexContention")];',
          '  const rec = await process[Symbol.for("morphogem.threadLockBeacons")].get(threadId);',
          '  const origCreate = net.createServer.bind(net);',
          '  net.createServer = () => { const e = new Error("EMFILE"); e.code = "EMFILE"; throw e; };',
          '  await new Promise(res => rec.srv.close(res));',
          '  parentPort.postMessage("B_entered_after_retarget");',
          '  await new Promise(res => parentPort.once("message", res));',
          '  net.createServer = origCreate;',
          '});',
        ].join('\n'), {eval: true});
        t.after(() => workerB.terminate().catch(() => {}));
        workerB.on('message', m => {
          if (m === 'B_entered_after_retarget') bEnteredPromiseResolve();
        });
        await new Promise((resolve, reject) => {
          const guardTimer = setTimeout(() => reject(new Error('Timed out waiting for Worker B kernel contention barrier')), 4000);
          workerB.on('message', function onMsg(m) {
            if (m === 'B_blocked_on_kernel_mutex') {
              clearTimeout(guardTimer);
              workerB.off('message', onMsg);
              resolve();
            }
          });
          workerB.once('error', err => { clearTimeout(guardTimer); reject(err); });
        });

        // Deterministic barrier passed: Worker B already resolved `{link.json, X}` and blocked on kernel mutex;
        // now A retargets `link.json -> Y` BEFORE releasing!
        workerA.postMessage('retarget_and_release');
        await new Promise((resolve, reject) => {
          workerA.once('exit', c => (c === 0 ? resolve() : reject(new Error(`workerA exited ${c}`))));
          workerA.once('error', reject);
        });
        await bEnteredPromise;

        // While B holds `link.json` (which now targets `Y`), an independent OS process C contending on `Y` MUST block (`EBUSY`)!
        const cOnYExitCode = await new Promise((resolve, reject) => {
          const cp = spawnDiffTmp(process.execPath, [
            '--input-type=module',
            '-e',
            `import {withFileWriteLock} from ${JSON.stringify(srvUrlDiffTmp)};\nlet entered = false;\ntry { await withFileWriteLock(${JSON.stringify(targetY)}, async () => { entered = true; }, {timeoutMs: 65}); process.exit(entered ? 30 : 31); } catch (e) { process.exit(!entered && e?.code === 'EBUSY' ? 0 : 32); }`,
          ], {
            stdio: 'inherit',
            windowsHide: true,
            env: {...process.env, TEMP: foreignTmpR47, TMP: foreignTmpR47, TMPDIR: foreignTmpR47},
          });
          cp.on('error', reject);
          cp.on('exit', resolve);
        });
        assert.equal(cOnYExitCode, 0, 'Writer C on retargeted referent Y MUST block with EBUSY while Writer B holds link -> Y!');

        workerB.postMessage('finish_B');
        await new Promise((resolve, reject) => {
          workerB.once('exit', c => (c === 0 ? resolve() : reject(new Error(`workerB exited ${c}`))));
          workerB.once('error', reject);
        });
      }

      // - R48-P1-03-R: End-to-end actual server closure lifecycle under `MORPHOGEM_FORCE_POSIX_IPC=1` (`AF_INET` loopback
      //   TCP mutex & beacon + `rmdirSync`-only slot directories):
      //   1) Enforces cross-process mutual exclusion (`EBUSY`).
      //   2) Replacing the active `prep-*` coordination pathname with an ordinary file BEFORE actual `server.close()`
      //      NEVER deletes the replacement file during release!
      //   3) Abrupt `Worker.terminate()` under `MORPHOGEM_FORCE_POSIX_IPC=1` immediately releases authoritative ownership
      //      for an independent OS process while leaving the replacement ordinary file intact!
      {
        const {getPosixIpcSlotDirForTargetSync} = await import('../server/server-blender.mjs');
        const wsPosixLive = await tempDir(t);
        const posixOtherTmp = await tempDir(t);
        const targetPosixLive = path.join(wsPosixLive, 'r48-posix-live-server-close.json');
        const slotContainerDir = getPosixIpcSlotDirForTargetSync(targetPosixLive);
        t.after(() => origRm(slotContainerDir, {recursive: true, force: true}).catch(() => {}));
        const posixEnv1 = {
          ...process.env,
          MORPHOGEM_FORCE_POSIX_IPC: '1',
          TEMP: foreignTmpR47,
          TMP: foreignTmpR47,
          TMPDIR: foreignTmpR47,
        };
        const posixEnv2 = {
          ...process.env,
          MORPHOGEM_FORCE_POSIX_IPC: '1',
          TEMP: posixOtherTmp,
          TMP: posixOtherTmp,
          TMPDIR: posixOtherTmp,
        };

        // Pre-seed completed slot `seq = 1` (`win-1`, `seal-1`, `done-1`) BEFORE `cpHolder` acquires `seq = 2` so we
        // can also exercise a distinct-sequence post-claim Dekker conflict (`initial readdirSync` hiding active `seq = 2`
        // while `seq = 1` is completed -> contender claims `seq = 2` or `seq = 1`? When `cpHolder` holds `seq = 3` and
        // `win-2`/`seal-2`/`done-2` is hidden so contender claims a fresh un-occupied `seq`? Better: pre-seed `seq = 1`
        // done, let `cpHolder` acquire `seq = 3` by seeding `done-2` then removing `win-2`/`seal-2`/`done-2` after `cpHolder`
        // locks `seq = 3`, so contender's stale initial `readdirSync` returning `[win-1, seal-1, done-1]` actually claims
        // fresh `win-2` + `seal-2` and is caught specifically by the post-claim Dekker scan observing active `seq = 3`!)
        await origMkdir(slotContainerDir, {recursive: true});
        for (const sName of [
          'win-000000000001', 'seal-000000000001', 'done-000000000001',
          'win-000000000002', 'seal-000000000002', 'done-000000000002',
        ]) {
          await origMkdir(path.join(slotContainerDir, sName));
        }

        // Spawn Child Process 1 under `MORPHOGEM_FORCE_POSIX_IPC=1` holding `withFileWriteLock(targetPosixLive)` on `seq = 3`:
        const cpHolder = spawnDiffTmp(process.execPath, [
          '--input-type=module',
          '-e',
          [
            `import {withFileWriteLock} from ${JSON.stringify(srvUrlDiffTmp)};`,
            `await withFileWriteLock(${JSON.stringify(targetPosixLive)}, async () => {`,
            '  console.log("POSIX_HOLDER_LOCKED");',
            '  await new Promise(res => process.stdin.once("data", res));',
            '});',
            'console.log("POSIX_HOLDER_RELEASED");',
          ].join('\n'),
        ], {stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true, env: posixEnv1});

        t.after(() => { try { cpHolder.kill(); } catch {} });
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('Timed out waiting for POSIX_HOLDER_LOCKED')), 4000);
          let out = '';
          const onData = d => {
            out += d.toString('utf8');
            if (out.includes('POSIX_HOLDER_LOCKED')) {
              clearTimeout(timer);
              cpHolder.stdout.off('data', onData);
              resolve();
            }
          };
          cpHolder.stdout.on('data', onData);
          cpHolder.once('error', err => { clearTimeout(timer); reject(err); });
        });

        // Free slot #2 markers while `cpHolder` holds active slot #3 so a stale initial `readdirSync` seeing only slot #1
        // allows `cp2` to genuinely claim `win-000000000002` + `seal-000000000002` and hit the post-claim Dekker conflict!
        for (const s2 of ['win-000000000002', 'seal-000000000002', 'done-000000000002']) {
          await origRmdir(path.join(slotContainerDir, s2));
        }

        // Contending Child Process 2 (via symlink alias, different TEMP/TMP/TMPDIR, injected `ECONNRESET`,
        // injected truncated `"mgkm1:"` + EOF greeting (`P1-04`), AND distinct-sequence post-claim Dekker conflict (`P2-05`)!)
        // MUST still block with `EBUSY` (`0` overlap)!
        const aliasPosixPath = path.join(wsPosixLive, 'r48-posix-alias.json');
        const posixContendCode = await new Promise((resolve, reject) => {
          const cp2Script = [
            'import net from "node:net";',
            'import fsSync from "node:fs";',
            'import {EventEmitter} from "node:events";',
            `const slotDir = ${JSON.stringify(slotContainerDir)};`,
            `const aliasP = ${JSON.stringify(aliasPosixPath)};`,
            `const realP = ${JSON.stringify(targetPosixLive)};`,
            'const origLs = fsSync.lstatSync.bind(fsSync);',
            'const origRl = fsSync.readlinkSync.bind(fsSync);',
            'const origRp = fsSync.realpathSync.native;',
            'fsSync.lstatSync = (p, ...r) => p === aliasP ? {isSymbolicLink: () => true, isDirectory: () => false, isFile: () => false} : origLs(p, ...r);',
            'fsSync.readlinkSync = (p, ...r) => p === aliasP ? realP : origRl(p, ...r);',
            'fsSync.realpathSync.native = (p, ...r) => p === aliasP ? realP : origRp(p, ...r);',
            'const origConnect = net.connect.bind(net);',
            'let probeFaultStep = 0;',
            'net.connect = (...args) => {',
            '  probeFaultStep++;',
            '  if (probeFaultStep === 1) {',
            '    const s = new EventEmitter(); s.destroy = () => {};',
            '    process.nextTick(() => s.emit("error", Object.assign(new Error("ECONNRESET"), {code: "ECONNRESET"})));',
            '    return s;',
            '  }',
            '  if (probeFaultStep === 2 || probeFaultStep === 3) {',
            '    // Truncated / malformed greeting followed by EOF on accepted connection (Round 49 P1-04):',
            '    const s = new EventEmitter(); s.destroy = () => {};',
            '    process.nextTick(() => { s.emit("connect"); s.emit("data", Buffer.from("mgkm1:")); s.emit("end"); });',
            '    return s;',
            '  }',
            '  return origConnect(...args);',
            '};',
            'const origRdSync = fsSync.readdirSync.bind(fsSync);',
            'let staleSeq1OnlyOnce = true;',
            'fsSync.readdirSync = (p, ...r) => {',
            '  if (staleSeq1OnlyOnce && p === slotDir) {',
            '    staleSeq1OnlyOnce = false;',
            '    return ["win-000000000001", "seal-000000000001", "done-000000000001"];',
            '  }',
            '  return origRdSync(p, ...r);',
            '};',
            `const {withFileWriteLock} = await import(${JSON.stringify(srvUrlDiffTmp)});`,
            'try {',
            '  await withFileWriteLock(aliasP, async () => {}, {timeoutMs: 95});',
            '  process.exit(40);',
            '} catch (e) {',
            '  process.exit(e?.code === "EBUSY" ? 0 : 41);',
            '}',
          ].join('\n');
          const cp2 = spawnDiffTmp(process.execPath, ['--input-type=module', '-e', cp2Script], {
            stdio: 'inherit',
            windowsHide: true,
            env: posixEnv2,
          });
          cp2.on('error', reject);
          cp2.on('exit', resolve);
        });
        assert.equal(posixContendCode, 0, 'POSIX TCP coordination MUST enforce EBUSY across diff TEMP, truncated greeting & Dekker conflict!');

        // Locate the active `prep-000000000003-*` directory inside `slotContainerDir` and replace
        // that exact pathname with an ordinary file BEFORE `cpHolder` releases and executes actual `server.close()`!
        const slotEntries = await fs.readdir(slotContainerDir);
        const activePrepName = slotEntries.find(n => /^prep-000000000003-/.test(n));
        assert.ok(activePrepName, `Expected active prep-* entry in ${slotContainerDir}`);
        const replacedPrepFile = path.join(slotContainerDir, activePrepName);
        await origRmdir(replacedPrepFile);
        await fs.writeFile(replacedPrepFile, 'SURVIVES_ACTUAL_SERVER_CLOSE');

        // Release `cpHolder` so actual `server.close()` runs!
        cpHolder.stdin.end('release\n');
        await new Promise((resolve, reject) => {
          cpHolder.once('exit', c => (c === 0 ? resolve() : reject(new Error(`cpHolder exited ${c}`))));
          cpHolder.once('error', reject);
        });
        assert.equal(
          await fs.readFile(replacedPrepFile, 'utf8'),
          'SURVIVES_ACTUAL_SERVER_CLOSE',
          'Actual server.close() MUST NEVER unlink a replacement regular file!'
        );

        // Now verify `Worker.terminate()` inside a `MORPHOGEM_FORCE_POSIX_IPC=1` host process immediately releases
        // both POSIX TCP mutex & POSIX TCP beacon for an independent OS process while preserving `replacedPrepFile`!
        const posixWorkerTermCode = await new Promise((resolve, reject) => {
          const hostScript = [
            'import {Worker} from "node:worker_threads";',
            'import {spawn} from "node:child_process";',
            `const srvUrl = ${JSON.stringify(srvUrlDiffTmp)};`,
            `const target = ${JSON.stringify(targetPosixLive)};`,
            'const w = new Worker([',
            '  "import {parentPort} from \\"node:worker_threads\\";",',
            '  `const {withFileWriteLock} = await import(${JSON.stringify(srvUrl)});`,',
            '  `await withFileWriteLock(${JSON.stringify(target)}, async () => { setInterval(() => {}, 1000); parentPort.postMessage("held"); await new Promise(() => {}); });`',
            '].join("\\n"), {eval: true});',
            'await new Promise((res, rej) => { w.once("message", res); w.once("error", rej); });',
            'await w.terminate();',
            'await new Promise((res, rej) => {',
            '  const cp = spawn(process.execPath, ["--input-type=module", "-e", `import {atomicWrite} from ${JSON.stringify(srvUrl)}; await atomicWrite(${JSON.stringify(target)}, \'{"posixTermReclaimed":true}\');`], {stdio: "inherit", windowsHide: true, env: process.env});',
            '  cp.on("error", rej);',
            '  cp.on("exit", c => c === 0 ? res() : rej(new Error("reclaim child " + c)));',
            '});',
          ].join('\n');
          const cpHost = spawnDiffTmp(process.execPath, ['--input-type=module', '-e', hostScript], {
            stdio: 'inherit',
            windowsHide: true,
            env: posixEnv2,
          });
          cpHost.on('error', reject);
          cpHost.on('exit', resolve);
        });
        assert.equal(posixWorkerTermCode, 0);
        assert.equal(await fs.readFile(targetPosixLive, 'utf8'), '{"posixTermReclaimed":true}');
        assert.equal(await fs.readFile(replacedPrepFile, 'utf8'), 'SURVIVES_ACTUAL_SERVER_CLOSE');
      }

      // - R48-P2-03: Concurrent cold-start beacon initialization failure (6 `EMFILE`s) propagates consistently to ALL
      //   4 concurrent callers (6 `createServer` calls, 0 listening servers!), and subsequent Wave-2 initialization
      //   creates exactly 1 single-flight beacon shared by all Wave-2 callers!
      {
        const coldStartReport = await new Promise((resolve, reject) => {
          const w = new Worker([
            'import net from "node:net";',
            'import {parentPort, threadId} from "node:worker_threads";',
            'const origCreate = net.createServer.bind(net);',
            'let createCalls = 0;',
            'const liveServers = new Set();',
            'net.createServer = (...args) => {',
            '  createCalls++;',
            '  if (createCalls <= 6) {',
            '    const e = new Error("EMFILE: cold start #" + createCalls);',
            '    e.code = "EMFILE";',
            '    throw e;',
            '  }',
            '  const s = origCreate(...args);',
            '  s.on("listening", () => liveServers.add(s));',
            '  s.on("close", () => liveServers.delete(s));',
            '  return s;',
            '};',
            `const {ensureCurrentThreadBeacon} = await import(${JSON.stringify(srvUrlDiffTmp)});`,
            'const wave1 = await Promise.allSettled([',
            '  ensureCurrentThreadBeacon(),',
            '  ensureCurrentThreadBeacon(),',
            '  ensureCurrentThreadBeacon(),',
            '  ensureCurrentThreadBeacon(),',
            ']);',
            'const callsAfterWave1 = createCalls;',
            'const liveAfterWave1 = liveServers.size;',
            'const wave2 = await Promise.all([',
            '  ensureCurrentThreadBeacon(),',
            '  ensureCurrentThreadBeacon(),',
            '  ensureCurrentThreadBeacon(),',
            '  ensureCurrentThreadBeacon(),',
            ']);',
            'const rec = await process[Symbol.for("morphogem.threadLockBeacons")].get(threadId);',
            'parentPort.postMessage({',
            '  wave1Codes: wave1.map(r => r.status === "rejected" ? r.reason?.code : r.value),',
            '  callsAfterWave1, liveAfterWave1, totalCalls: createCalls, liveAfterWave2: liveServers.size,',
            '  wave2, registeredId: rec?.beaconId,',
            '});',
          ].join('\n'), {eval: true});
          w.once('message', resolve);
          w.once('error', reject);
        });
        assert.deepEqual(coldStartReport.wave1Codes, ['EMFILE', 'EMFILE', 'EMFILE', 'EMFILE']);
        assert.equal(coldStartReport.callsAfterWave1, 6, 'Cold-start failure MUST NOT fall through into extra server creations!');
        assert.equal(coldStartReport.liveAfterWave1, 0);
        assert.equal(coldStartReport.totalCalls, 7);
        assert.equal(coldStartReport.liveAfterWave2, 1, 'Wave 2 MUST leave exactly ONE listening beacon server!');
        assert.deepEqual(coldStartReport.wave2, [
          coldStartReport.registeredId,
          coldStartReport.registeredId,
          coldStartReport.registeredId,
          coldStartReport.registeredId,
        ]);
      }

      // - R48-P2-04: Transient & persistent `statFn` `EIO` after `mkdirFn(reclaimGuardPath)` NEVER permanently strands
      //   POSIX reclamation, and orphaned dead-PID `mgrec1-<deadPid>-*` protocol guards recover safely while unrelated
      //   pre-existing directories remain 100% untouched!
      {
        const wsP204 = await tempDir(t);
        const sockP204 = path.join(wsP204, 'stale.sock');
        const guardP204 = path.join(wsP204, 'reclaim.lck');
        const fakeSockSt = {
          dev: 88,
          ino: 654321,
          uid: typeof process.getuid === 'function' ? process.getuid() : 0,
          isSymbolicLink: () => false,
          isSocket: () => true,
        };
        let unlinkedCount = 0;

        // (a) Single transient `EIO` on `statFn(guardP204)` right after `mkdirFn` -> retries & succeeds on call #1!
        let failGuardStatOnce = true;
        const resTrans = await reclaimDeadPosixSocketIfRefused(sockP204, guardP204, {
          forcePosix: true,
          probeRefusedFn: async () => true,
          statFn: p => {
            if (p === sockP204) return fakeSockSt;
            if (p === guardP204 && failGuardStatOnce) {
              failGuardStatOnce = false;
              const e = new Error('EIO: transient guard stat');
              e.code = 'EIO';
              throw e;
            }
            return fsSyncMod.lstatSync(p);
          },
          unlinkFn: () => { unlinkedCount++; },
        });
        assert.equal(resTrans, true);
        assert.equal(unlinkedCount, 1);
        assert.equal(await fs.lstat(guardP204).then(() => true, () => false), false);

        // (b) Persistent `EIO` across all 4 retries on `statFn(guardP204)` -> returns `false`, cleans up newly created
        //     guard directory, and immediately succeeds on the very next call once `EIO` clears!
        const resPersist = await reclaimDeadPosixSocketIfRefused(sockP204, guardP204, {
          forcePosix: true,
          probeRefusedFn: async () => true,
          statFn: p => {
            if (p === sockP204) return fakeSockSt;
            if (p === guardP204) {
              const e = new Error('EIO: persistent guard stat');
              e.code = 'EIO';
              throw e;
            }
            return fsSyncMod.lstatSync(p);
          },
          unlinkFn: () => { unlinkedCount++; },
        });
        assert.equal(resPersist, false);
        assert.equal(await fs.lstat(guardP204).then(() => true, () => false), false, 'Guard MUST NOT be stranded after stat EIO!');
        const resAfterPersist = await reclaimDeadPosixSocketIfRefused(sockP204, guardP204, {
          forcePosix: true,
          probeRefusedFn: async () => true,
          statFn: p => (p === sockP204 ? fakeSockSt : fsSyncMod.lstatSync(p)),
          unlinkFn: () => { unlinkedCount++; },
        });
        assert.equal(resAfterPersist, true);
        assert.equal(unlinkedCount, 2);

        // (c) Dead-PID orphaned protocol guard (`mgrec1-99999995-deadbeefcafe`) is safely reclaimed, while an unrelated
        //     non-empty user directory is NEVER deleted!
        await origMkdir(guardP204);
        await origMkdir(path.join(guardP204, 'mgrec1-99999995-deadbeefcafe'));
        const resDeadOrphan = await reclaimDeadPosixSocketIfRefused(sockP204, guardP204, {
          forcePosix: true,
          probeRefusedFn: async () => true,
          statFn: p => (p === sockP204 ? fakeSockSt : fsSyncMod.lstatSync(p)),
          unlinkFn: () => { unlinkedCount++; },
        });
        assert.equal(resDeadOrphan, true);
        assert.equal(unlinkedCount, 3);
        assert.equal(await fs.lstat(guardP204).then(() => true, () => false), false);

        await origMkdir(guardP204);
        await fs.writeFile(path.join(guardP204, 'unrelated-user.txt'), 'keep');
        const resUnrelated = await reclaimDeadPosixSocketIfRefused(sockP204, guardP204, {
          forcePosix: true,
          probeRefusedFn: async () => true,
          statFn: p => (p === sockP204 ? fakeSockSt : fsSyncMod.lstatSync(p)),
          unlinkFn: () => { unlinkedCount++; },
        });
        assert.equal(resUnrelated, false);
        assert.equal(await fs.readFile(path.join(guardP204, 'unrelated-user.txt'), 'utf8'), 'keep');
      }

      // - R48-P2-05: Detached background beacon recovery (`onUnexpectedClose` / `scheduleBeaconRecovery` setup exception)
      //   converts setup & runtime `EIO` faults into controlled `{ok: false}` failures without `UnhandledPromiseRejection`!
      {
        const bgExitCode = await new Promise((resolve, reject) => {
          const bgCode = [
            'import net from "node:net";',
            'process.on("unhandledRejection", () => process.exit(99));',
            'process.on("uncaughtException", () => process.exit(98));',
            `const {ensureCurrentThreadBeacon, scheduleBeaconRecovery} = await import(${JSON.stringify(srvUrlDiffTmp)});`,
            'await ensureCurrentThreadBeacon({requireBeacon: true});',
            'const rec = await process[Symbol.for("morphogem.threadLockBeacons")].get(0);',
            'const resSetupFail = await scheduleBeaconRecovery(rec, {',
            '  setupHook: () => { const e = new Error("EIO: IPC dir setup failure"); e.code = "EIO"; throw e; },',
            '});',
            'if (resSetupFail.ok !== false || resSetupFail.error?.code !== "EIO" || rec.lastError?.code !== "EIO") process.exit(97);',
            'net.createServer = () => { const e = new Error("EIO: detached bg recovery failure"); e.code = "EIO"; throw e; };',
            'rec.srv.close();',
            'await new Promise(r => setTimeout(r, 260));',
            'if (rec.state !== "closed" || rec.lastError?.code !== "EIO") process.exit(96);',
          ].join('\n');
          const cp = spawnDiffTmp(process.execPath, ['--input-type=module', '-e', bgCode], {
            stdio: 'inherit',
            windowsHide: true,
            env: {...process.env, MORPHOGEM_FORCE_POSIX_IPC: '1'},
          });
          cp.on('error', reject);
          cp.on('exit', resolve);
        });
        assert.equal(bgExitCode, 0, `Detached background recovery fault subprocess exited ${bgExitCode}`);
      }

      // Round 49 full-tree QA closure regressions (`P1-01`, `P1-02`, `P1-03`, `P1-05`, `P1-08`, `P2-01`, `P2-02`):
      {
        const {withCliSlot} = await import('../scripts/agent-image.mjs');
        const {createBlenderRun} = await import('../server/server-blender-agent.mjs');
        const {createNewProject, packProject} = await import('../public/mgem-project.mjs');
        const {createNode, registerGraphDocument} = await import('../public/node-graph.mjs');

        // 1) R49-P1-01: Relative symlink `..\created.json` under an aliased parent directory (`alias -> real/dir`)
        //    resolves against the canonical physical parent `real/dir` (`-> real/created.json`) even when `created.json`
        //    does not exist yet!
        const wsRelAlias = await tempDir(t);
        const realParent = path.join(wsRelAlias, 'real', 'dir');
        const aliasParent = path.join(wsRelAlias, 'alias');
        await origMkdir(realParent, {recursive: true});
        const aliasLinkFile = path.join(aliasParent, 'link.json');
        const realLinkFile = path.join(realParent, 'link.json');
        const expectedPhysicalDest = path.join(wsRelAlias, 'real', 'created.json');
        const origLstat49 = fsSyncMod.lstatSync.bind(fsSyncMod);
        const origReadlink49 = fsSyncMod.readlinkSync.bind(fsSyncMod);
        const origRealNat49 = fsSyncMod.realpathSync.native;
        fsSyncMod.lstatSync = (p, ...r) => {
          if (p === aliasParent || p === aliasLinkFile || p === realLinkFile) {
            return {isSymbolicLink: () => true, isDirectory: () => false, isFile: () => false};
          }
          return origLstat49(p, ...r);
        };
        fsSyncMod.readlinkSync = (p, ...r) => {
          if (p === aliasParent) return realParent;
          if (p === aliasLinkFile || p === realLinkFile) return path.join('..', 'created.json');
          return origReadlink49(p, ...r);
        };
        fsSyncMod.realpathSync.native = (p, ...r) => {
          if (p === aliasParent) return origRealNat49(realParent, ...r);
          return origRealNat49(p, ...r);
        };
        try {
          const keysViaAlias = resolveAuthoritativeTargetMutexKeysSync(aliasLinkFile);
          const keysViaPhysical = resolveAuthoritativeTargetMutexKeysSync(expectedPhysicalDest);
          assert.equal(keysViaPhysical.length, 1);
          assert.ok(
            keysViaAlias.includes(keysViaPhysical[0]),
            `Relative symlink under aliased parent MUST include ${keysViaPhysical[0]}, got ${JSON.stringify(keysViaAlias)}`
          );
        } finally {
          fsSyncMod.lstatSync = origLstat49;
          fsSyncMod.readlinkSync = origReadlink49;
          fsSyncMod.realpathSync.native = origRealNat49;
        }

        // 2) R49-P1-02 & R49-P1-03:
        //    - Retargeting `link -> Y` DURING the final synchronous `readdirSync(lockDir)` inside `verifyAdmissionSync`
        //      is caught by the final Step-6 key check before callback entry (`entered = false`, `EBUSY`)!
        //    - Retargeting `link -> Y` while an outer `withFileWriteLock(link)` lease is active rejects a nested
        //      reentrant `withFileWriteLock(link)` call (`retargetedDuringLease === true`)!
        const wsAdm = await tempDir(t);
        const linkAdm = path.join(wsAdm, 'r49-adm-link.json');
        const lockAdm = path.join(wsAdm, '.lock-r49-adm-link.json.lck');
        const admX = path.join(wsAdm, 'adm-x.json');
        const admY = path.join(wsAdm, 'adm-y.json');
        await fs.writeFile(admX, '{"x":1}');
        await fs.writeFile(admY, '{"y":1}');
        let curAdmTarget = admX;
        const origRdSync49 = fsSyncMod.readdirSync.bind(fsSyncMod);
        fsSyncMod.lstatSync = (p, ...r) => {
          if (p === linkAdm) return {isSymbolicLink: () => true, isDirectory: () => false, isFile: () => false};
          return origLstat49(p, ...r);
        };
        fsSyncMod.readlinkSync = (p, ...r) => (p === linkAdm ? curAdmTarget : origReadlink49(p, ...r));
        fsSyncMod.realpathSync.native = (p, ...r) => (p === linkAdm ? origRealNat49(curAdmTarget, ...r) : origRealNat49(p, ...r));
        let releaseYHolder = null;
        const yHeldReady = new Promise(res => {
          isoW2.withFileWriteLock(admY, async () => {
            res();
            await new Promise(r => { releaseYHolder = r; });
          });
        });
        await yHeldReady;
        let retargetedDuringSyncAdmission = false;
        fsSyncMod.readdirSync = (p, ...r) => {
          const res = origRdSync49(p, ...r);
          if (!retargetedDuringSyncAdmission && p === lockAdm) {
            retargetedDuringSyncAdmission = true;
            curAdmTarget = admY;
          }
          return res;
        };
        let enteredLateAdm = false;
        try {
          await assert.rejects(
            isoW1.withFileWriteLock(linkAdm, async () => { enteredLateAdm = true; }, {timeoutMs: 55}),
            {code: 'EBUSY'}
          );
          assert.equal(retargetedDuringSyncAdmission, true);
          assert.equal(enteredLateAdm, false, 'Final synchronous Step-6 key check MUST catch retargeting during Step 5!');

          // Now test R49-P1-03 reentrant lock rejection when `linkAdm` is retargeted to `admY` (held by `isoW2`)!
          curAdmTarget = admX;
          let nestedErr = null;
          await isoW1.withFileWriteLock(linkAdm, async () => {
            curAdmTarget = admY;
            try {
              await isoW1.withFileWriteLock(linkAdm, async () => {});
            } catch (e) {
              nestedErr = e;
            }
          });
          assert.ok(nestedErr && nestedErr.code === 'EBUSY' && nestedErr.retargetedDuringLease === true);
        } finally {
          fsSyncMod.readdirSync = origRdSync49;
          fsSyncMod.lstatSync = origLstat49;
          fsSyncMod.readlinkSync = origReadlink49;
          fsSyncMod.realpathSync.native = origRealNat49;
          if (releaseYHolder) releaseYHolder();
          await new Promise(r => setTimeout(r, 15));
        }

        // 3) R49-P1-05: `withCliSlot` serializes concurrent image CLI contenders with zero overlap and clean timeout!
        const wsImgSlot = await tempDir(t);
        let activeCli = 0;
        let maxActiveCli = 0;
        await Promise.all([1, 2, 3].map(() => withCliSlot({id: 'codex', bin: 'codex-test'}, async () => {
          activeCli++;
          if (activeCli > maxActiveCli) maxActiveCli = activeCli;
          await new Promise(r => setTimeout(r, 25));
          activeCli--;
        }, {slotDir: wsImgSlot, timeoutMs: 2000})));
        assert.equal(maxActiveCli, 1, 'withCliSlot MUST serialize concurrent image CLI executions!');

        // 4) R49-P2-01: Mixed cold-start `ensureCurrentThreadBeacon({requireBeacon: false})` + `{requireBeacon: true}`
        //    under 6 `EMFILE` failures resolves optional caller to `null` while rejecting mandatory caller with `EMFILE`!
        const mixedColdReport = await new Promise((resolve, reject) => {
          const w = new Worker([
            'import net from "node:net";',
            'import {parentPort} from "node:worker_threads";',
            'let calls = 0;',
            'net.createServer = () => { calls++; const e = new Error("EMFILE #" + calls); e.code = "EMFILE"; throw e; };',
            `const {ensureCurrentThreadBeacon} = await import(${JSON.stringify(srvUrlDiffTmp)});`,
            'const [optRes, reqRes] = await Promise.allSettled([',
            '  ensureCurrentThreadBeacon({requireBeacon: false}),',
            '  ensureCurrentThreadBeacon({requireBeacon: true}),',
            ']);',
            'parentPort.postMessage({',
            '  calls,',
            '  opt: optRes.status === "fulfilled" ? optRes.value : optRes.reason?.code,',
            '  req: reqRes.status === "rejected" ? reqRes.reason?.code : reqRes.value,',
            '});',
          ].join('\n'), {eval: true});
          w.once('message', resolve);
          w.once('error', reject);
        });
        assert.equal(mixedColdReport.calls, 6);
        assert.equal(mixedColdReport.opt, null);
        assert.equal(mixedColdReport.req, 'EMFILE');

        // 5) R49-P2-02: Integer-scaled 70/30 score fusion rounds `0.70 * 95.5 + 0.30 * 77 = 89.95` to `90.0` (`passed = true` at target 90)!
        const qExact90 = evaluateQuality(
          {stage: 'clay', score: 95.5, quality: {claySubscores: {geometryFitPct: 92, true3dStructurePct: 90}}},
          {
            schemaVersion: 2,
            proofVerified: true,
            agentScore: 77,
            rubric: {shape: 8, volume: 7, clean: 8},
            weakest: 7,
          },
          s90
        );
        assert.equal(qExact90.fusedScore, 90);
        assert.equal(qExact90.effectiveScore, 90);
        assert.equal(qExact90.passed, true);

        // 6) R49-P1-08: Ordinary repairable quality vetoes (`flatExtrusionVeto`, `rubricVeto`, `majorDefectVeto`) block
        //    publication (`deliverable: false`) while keeping `retryQuality: true` (`action !== 'pause'`) within budget,
        //    whereas genuine `corruptAudit` still forces `action: 'pause'` and `retryQuality: false`!
        const proj49 = await tempDir(t);
        const projPath49 = path.join(proj49, 'r49-p108.mgem');
        const project49 = createNewProject({preset: 'standard_split'});
        project49.nodeGraph.nodes.push(createNode('agent_settings', 0, 0, {parts: 1, maxIterations: 3}));
        const files49 = new Map();
        const srcNode49 = project49.nodeGraph.nodes.find(n => n.type === 'source_image');
        srcNode49.data.image = await registerGraphDocument(project49, files49, 'source.png', png, srcNode49.id);
        await fs.writeFile(projPath49, (await packProject(project49, files49)).bytes);
        const bl49 = await createBlenderRun({
          projectPath: projPath49, projectDir: proj49, appRoot: process.cwd(), userMessage: 'build', locale: 'en', assertCurrent() {},
        });
        const ws49 = bl49.env.MORPHOGEM_AGENT_DIR;
        const vetoAttempt1Id = randomUUID();
        await fs.mkdir(path.join(ws49, vetoAttempt1Id), {recursive: true});
        await fs.writeFile(path.join(ws49, vetoAttempt1Id, 'model.fbx'), mesh);
        await fs.writeFile(path.join(ws49, vetoAttempt1Id, 'build.py'), script);
        const vetoFp = hash(vetoAttempt1Id);
        await fs.writeFile(path.join(ws49, vetoAttempt1Id, 'receipt.json'), JSON.stringify({
          id: vetoAttempt1Id, stage: 'clay', partId: '', faces: 6, sha256: hash(mesh), fingerprint: vetoFp,
          resources: {'build.py': hash(script)}, flatExtrusionVeto: true, score: 92,
          createdBy: bl49.run, createdAt: new Date().toISOString(),
        }));
        await fs.writeFile(path.join(ws49, 'selected.json'), JSON.stringify({
          id: vetoAttempt1Id, run: bl49.run, stage: 'clay', fingerprint: vetoFp,
        }));
        const obsVeto1 = await bl49.finishTurn();
        assert.equal(obsVeto1.deliverable, false, 'Hard-vetoed checkpoint MUST NEVER publish!');
        assert.notEqual(obsVeto1.action, 'pause', 'Attempt 1/3 repairable flatExtrusionVeto MUST NOT prematurely pause!');
        assert.equal(obsVeto1.retryQuality, true, 'Attempt 1/3 repairable veto MUST keep retryQuality=true!');

        // 7) R49-P1-06: Studio worker rollback verifies BOTH `build.py` and `selected.json` baselines under ordered locks,
        //    AND compensates `build.py` back to pre-audit baseline if `selected.json` publication fails!
        {
          const {createStudioWorkers} = await import('../scripts/agent-studio-workers.mjs');
          const {savePolicy} = await import('../scripts/agent-quality.mjs');
          const wsSw = await tempDir(t);
          const runSw = randomUUID();
          await savePolicy(wsSw, runSw, s90);
          const writeSwCheckpoint = async (id, parent, pyCode, score) => {
            const f = path.join(wsSw, id);
            await fs.mkdir(f, {recursive: true});
            await fs.writeFile(path.join(f, 'model.fbx'), mesh);
            await fs.writeFile(path.join(f, 'build.py'), pyCode);
            const fp = hash(id);
            await fs.writeFile(path.join(f, 'receipt.json'), JSON.stringify({
              id, parent, stage: 'clay', partId: '', faces: 6, sha256: hash(mesh), fingerprint: fp,
              resources: {'build.py': hash(Buffer.from(pyCode, 'utf8'))}, score,
              createdBy: runSw, createdAt: new Date().toISOString(),
            }));
            return {id, fp};
          };
          const cpBest = await writeSwCheckpoint(randomUUID(), null, '# best-v1\n', 88);
          const cpReg1 = await writeSwCheckpoint(randomUUID(), cpBest.id, '# regressed-v2\n', 72);
          const cpReg2 = await writeSwCheckpoint(randomUUID(), cpBest.id, '# regressed-v3\n', 70);

          let stepMode = 'best';
          const sw = createStudioWorkers({
            dir: wsSw,
            locale: 'en',
            assertCurrent() {},
            log() {},
            invoke: async ({env}) => {
              if (env.MORPHOGEM_AGENT_ROLE === 'builder') {
                const cur = stepMode === 'best' ? cpBest : (stepMode === 'reg_race' ? cpReg1 : cpReg2);
                const pyTxt = stepMode === 'best' ? '# best-v1\n' : (stepMode === 'reg_race' ? '# regressed-v2\n' : '# regressed-v3\n');
                await atomicWrite(path.join(wsSw, 'build.py'), pyTxt);
                await atomicWrite(path.join(wsSw, 'selected.json'), JSON.stringify({
                  id: cur.id, run: runSw, stage: 'clay', fingerprint: cur.fp,
                }));
                return {conversationId: 'conv-sw', response: 'built'};
              }
              if (stepMode === 'reg_race') {
                // Concurrent external edit to `build.py` during audit!
                await atomicWrite(path.join(wsSw, 'build.py'), '# user-concurrent-edit\n');
              }
              return {
                conversationId: 'conv-aud',
                response: 'Needs repair\n<!-- MORPHOGEM_AUDIT_JSON {"shapeScore":8,"shapePass":true,"rejectedViews":[]} -->',
              };
            },
          });

          // Seed best checkpoint into tracker:
          await sw.work({partId: '', folder: wsSw, prompt: 't1', env: {MORPHOGEM_AGENT_RUN: runSw}});
          // (a) Concurrent `build.py` edit during audit -> refuses rollback without clobbering user edit!
          stepMode = 'reg_race';
          await assert.rejects(
            sw.work({partId: '', folder: wsSw, prompt: 't2', env: {MORPHOGEM_AGENT_RUN: runSw}}),
            /Builder draft script changed during audit/
          );
          assert.equal(await fs.readFile(path.join(wsSw, 'build.py'), 'utf8'), '# user-concurrent-edit\n');

          // (b) `selected.json` rename failure during rollback -> compensates `build.py` back to `# regressed-v3\n`!
          stepMode = 'reg_comp';
          let failSelRollbackOnce = true;
          const mFailSelRb = t.mock.method(fs, 'rename', async (src, dest, ...rest) => {
            if (failSelRollbackOnce && dest === path.join(wsSw, 'selected.json') &&
                (await origReadFile(src, 'utf8')).includes(cpBest.id)) {
              failSelRollbackOnce = false;
              const e = new Error('EACCES: selected.json rollback denied');
              e.code = 'EACCES';
              throw e;
            }
            return origRename(src, dest, ...rest);
          });
          await assert.rejects(
            sw.work({partId: '', folder: wsSw, prompt: 't3', env: {MORPHOGEM_AGENT_RUN: runSw}}),
            /selected\.json rollback denied/
          );
          mFailSelRb.mock.restore();
          assert.equal(failSelRollbackOnce, false);
          assert.equal(
            await fs.readFile(path.join(wsSw, 'build.py'), 'utf8'),
            '# regressed-v3\n',
            'Failed selected.json rollback MUST compensate build.py back to its pre-rollback baseline!'
          );
          assert.equal(JSON.parse(await fs.readFile(path.join(wsSw, 'selected.json'), 'utf8')).id, cpReg2.id);
        }

        // 8) R49-P1-07: `ensureViewGate` + `--demote-json` + `ensureMetricRulers` stamp monotonic `gate_revision` + `trusted_hash`
        //    and invalidate stale `rulers.json` / `hull_slices.json` whenever `gate_revision` advances!
        {
          const {ensureViewGate} = await import('../scripts/blender-agent.mjs');
          const {findVisionLauncher} = await import('../server/server-blender.mjs');
          const pyBin = await findVisionLauncher();
          const wsGateRev = await tempDir(t);
          const imgGateRev = path.join(wsGateRev, 'ortho.png');
          await runFixturePython(pyBin, [
            '-c',
            'import sys; from PIL import Image, ImageDraw; im = Image.new("RGBA", (64, 64), (255, 255, 255, 255)); ImageDraw.Draw(im).rectangle([16, 16, 47, 47], fill=(40, 50, 60, 255)); im.save(sys.argv[1])',
            imgGateRev,
          ]);
          const runGateRev = randomUUID();
          const pvGateRev = await recordArtifact(wsGateRev, runGateRev, {
            stage: 'part_views',
            partId: 'partRev',
            partName: 'Part Rev',
            images: {front: 'ortho.png', left: 'ortho.png', top: 'ortho.png'},
          }, {baseDir: wsGateRev});
          const refsGateRev = {front: imgGateRev, left: imgGateRev, top: imgGateRev};
          const gateV1 = await ensureViewGate(wsGateRev, pvGateRev.id, 'partRev', refsGateRev);
          assert.equal(gateV1?.gate_revision, 1);
          const rulersV1 = await ensureMetricRulers(wsGateRev, gateV1, pvGateRev.id, 'partRev');
          assert.equal(rulersV1?.ok, true);
          assert.equal(rulersV1?.gate_revision, 1);

          // Demote `top` via `agent_view_gate.py --demote-json` -> `gate_revision` MUST advance to 2 and `ensureMetricRulers`
          // MUST regenerate `rulers.json` & `hull_slices.json` bound to `gate_revision === 2`!
          const demoteJson = path.join(gateV1.gateDir, 'demote-top.json');
          await fs.writeFile(demoteJson, JSON.stringify({rejected_views: [{view: 'top', reason: 'audit_occlusion'}]}));
          await runFixturePython(pyBin, [
            '-B', path.join(process.cwd(), 'atomic_blender_mcp', 'agent_view_gate.py'),
            '--out-dir', gateV1.gateDir, '--demote-json', demoteJson,
          ]);
          const gateV2 = JSON.parse(await fs.readFile(gateV1.gatePath, 'utf8'));
          assert.equal(gateV2.gate_revision, 2, 'Demotion MUST advance gate_revision from 1 to 2!');
          assert.notEqual(gateV2.trusted_hash, gateV1.trusted_hash);
          const rulersV2 = await ensureMetricRulers(wsGateRev, {...gateV2, gatePath: gateV1.gatePath, gateDir: gateV1.gateDir}, pvGateRev.id, 'partRev');
          assert.equal(rulersV2?.ok, true);
          assert.equal(rulersV2?.gate_revision, 2);
          assert.notEqual(rulersV2?.frame_hash, rulersV1?.frame_hash, 'Advanced gate_revision MUST bypass stale rulers cache!');
          const slicesV2 = JSON.parse(await fs.readFile(path.join(gateV1.gateDir, 'hull_slices.json'), 'utf8'));
          assert.equal(slicesV2.gate_revision, 2);
        }

        // 9) R49-P2-04: `runParallelParts` cancellation firing while blocked waiting on the final commit lock MUST abort
        //    before publishing `join-<run>.json` or `join.json`!
        {
          const wsCancel = await tempDir(t);
          await fs.writeFile(path.join(wsCancel, 'image.png'), png);
          const runCancel = randomUUID();
          const bomCancel = await recordArtifact(wsCancel, runCancel, {
            stage: 'bom',
            parts: [{id: 'part_a', name: 'Part A'}, {id: 'part_b', name: 'Part B'}],
          });
          await agentCommand(wsCancel, runCancel, 'select', bomCancel.id);
          const joinMainCancel = path.join(wsCancel, 'join.json');
          const joinRunCancel = path.join(wsCancel, `join-${runCancel}.json`);
          let cancelledWhileWaitingLock = false;
          let externalHoldPromise = null;
          let completedPartsCount = 0;
          const audCancel = new Set();
          await assert.rejects(
            runParallelParts({
              dir: wsCancel,
              draftDir: wsCancel,
              run: runCancel,
              settings: {...s90, concurrency: 2, maxIterations: 2},
              assertCurrent() {
                if (cancelledWhileWaitingLock) throw new Error('Run cancelled while waiting on commit lock');
              },
              onState() {},
              audited: audCancel,
              execute: async ({part}) => {
                const pd = await recordArtifact(wsCancel, part.runId, {
                  stage: 'part_design', partId: part.partId, partName: part.partName, images: {design: 'image.png'},
                }, {parent: bomCancel.id, baseDir: wsCancel});
                await agentCommand(wsCancel, part.runId, 'select', pd.id);
                const pv = await recordArtifact(wsCancel, part.runId, {
                  stage: 'part_views', partId: part.partId, partName: part.partName, images: {front: 'image.png'},
                }, {parent: pd.id, baseDir: wsCancel});
                await agentCommand(wsCancel, part.runId, 'select', pv.id);
                let parentId = pv.id;
                for (const stg of ['clay', 'coloring', 'material']) {
                  const id = randomUUID();
                  const f = path.join(wsCancel, id);
                  await fs.mkdir(f, {recursive: true});
                  await fs.writeFile(path.join(f, 'model.fbx'), mesh);
                  await fs.writeFile(path.join(f, 'build.py'), script);
                  await fs.writeFile(path.join(f, 'receipt.json'), JSON.stringify({
                    id, stage: stg, partId: part.partId, partName: part.partName, parent: parentId, viewId: pv.id,
                    faces: 6, sha256: hash(mesh), fingerprint: hash(id), resources: {'build.py': hash(script)},
                    score: 95, createdBy: part.runId, createdAt: new Date().toISOString(),
                  }));
                  audCancel.add(id);
                  await agentCommand(wsCancel, part.runId, 'select', id);
                  parentId = id;
                }
                completedPartsCount++;
                if (completedPartsCount === 2) {
                  // Acquire `join.json` lock externally and wait for `lockHeldReady` BEFORE returning from 2nd part,
                  // so `runParallelParts` passes pre-lock `assertCurrent()` and blocks specifically on `withOrderedFileWriteLocks`!
                  let markHeld;
                  const heldReady = new Promise(r => { markHeld = r; });
                  externalHoldPromise = isoW2.withFileWriteLock(joinMainCancel, async () => {
                    markHeld();
                    await new Promise(r => setTimeout(r, 60));
                    cancelledWhileWaitingLock = true;
                  });
                  await heldReady;
                }
              },
            }),
            /Run cancelled while waiting on commit lock/
          );
          if (externalHoldPromise) await externalHoldPromise;
          assert.equal(await fs.lstat(joinMainCancel).then(() => true, () => false), false, 'Cancelled batch MUST NOT publish join.json!');
          assert.equal(await fs.lstat(joinRunCancel).then(() => true, () => false), false, 'Cancelled batch MUST NOT publish join-<run>.json!');
        }

        // Round 50 closure regressions (`P1-01`..`P1-05` & `P2-01`..`P2-03`):
        {
          const {atomicWriteUnlocked, getPosixIpcSlotDirForTargetSync} = await import('../server/server-blender.mjs');
          const {captureCheckpointViewGateSnapshot, ensureViewGate} = await import('../scripts/blender-agent.mjs');
          const {createStudioWorkers, syncCommittedViewGateForAudit} = await import('../scripts/agent-studio-workers.mjs');
          const {savePolicy} = await import('../scripts/agent-quality.mjs');
          const {readAgentTraceImage} = await import('../server/server-agent-trace.mjs');
          const {findVisionLauncher} = await import('../server/server-blender.mjs');

          // 1) R50-P1-01 & R51-P2-01: In-flight reentrant `atomicWrite` inside `Promise.all([atomicWrite(...), Promise.reject(...)])`
          //    tracks actual settlement (`nestedWriteSettled`) across an explicit contention barrier so Writer B NEVER enters
          //    while Writer A's nested operation is still unsettled, AND expired-lease `atomicWriteUnlocked` fails closed!
          const wsR50Lease = await tempDir(t);
          const targetR50Lease = path.join(wsR50Lease, 'r50-p101-inflight-lease.json');
          let releaseNestedPause;
          const nestedPausedAtTmp = new Promise(r => { releaseNestedPause = r; });
          let resumeNestedTmpWrite;
          const nestedResumeGate = new Promise(r => { resumeNestedTmpWrite = r; });
          let pauseNestedTmpOnce = true;
          let nestedWriteSettled = false;
          const mWritePauseTmp = t.mock.method(fs, 'writeFile', async (target, data, ...rest) => {
            const r = await origWriteFile(target, data, ...rest);
            if (pauseNestedTmpOnce && typeof target === 'string' &&
                path.dirname(target) === wsR50Lease && path.basename(target).startsWith('.tmp-') &&
                String(data) === '{"writer":"A_late"}') {
              pauseNestedTmpOnce = false;
              releaseNestedPause();
              await nestedResumeGate;
            }
            return r;
          });
          let expiredUnlockedPromise = null;
          let siblingRejected = false;
          const writerAPromise = isoW1.withFileWriteLock(targetR50Lease, async () => {
            setTimeout(() => {
              expiredUnlockedPromise = isoW1.atomicWriteUnlocked(targetR50Lease, Buffer.from('{"writer":"A_expired_unlocked"}'));
              expiredUnlockedPromise.catch(() => {});
            }, 90);
            await Promise.all([
              isoW1.atomicWrite(targetR50Lease, '{"writer":"A_late"}').finally(() => {
                nestedWriteSettled = true;
              }),
              nestedPausedAtTmp.then(() => {
                siblingRejected = true;
                return Promise.reject(new Error('sibling_branch_failed'));
              }),
            ]);
          });
          await nestedPausedAtTmp;
          // Yield microtasks so `Promise.all` rejects and outer `withFileWriteLock` enters `finally` draining `lease.inFlight`:
          await Promise.resolve();
          await Promise.resolve();
          assert.equal(siblingRejected, true);
          assert.equal(nestedWriteSettled, false, 'Nested write MUST still be in-flight at barrier!');

          let writerBEnteredCallback = false;
          let settledAtWriterBEntry = false;
          let markBContended;
          const bContendedBarrier = new Promise(r => { markBContended = r; });
          globalThis[Symbol.for('morphogem.onKernelMutexContention')] = info => {
            if (info?.baseName === path.basename(targetR50Lease)) markBContended();
          };
          const writerBPromise = isoW2.withFileWriteLock(targetR50Lease, async () => {
            writerBEnteredCallback = true;
            settledAtWriterBEntry = nestedWriteSettled;
            await isoW2.atomicWrite(targetR50Lease, '{"writer":"B_newer"}');
          });
          try {
            await bContendedBarrier;
          } finally {
            delete globalThis[Symbol.for('morphogem.onKernelMutexContention')];
          }
          // Deterministic assertion BEFORE resuming A's nested write: Writer B contended on the lock
          // while A's outer `Promise.all` already rejected, yet Writer B has NOT entered its callback!
          assert.equal(writerBEnteredCallback, false, 'Writer B MUST block while Writer A nested write is unsettled!');
          assert.equal(nestedWriteSettled, false);

          resumeNestedTmpWrite();
          await assert.rejects(writerAPromise, /sibling_branch_failed/);
          await writerBPromise;
          mWritePauseTmp.mock.restore();
          assert.equal(settledAtWriterBEntry, true, 'Writer A nested write MUST have settled before Writer B entered!');
          assert.equal(
            await fs.readFile(targetR50Lease, 'utf8'),
            '{"writer":"B_newer"}',
            'Writer A in-flight reentrant write MUST settle before Writer B acquires and commits newer content!'
          );
          await new Promise(r => setTimeout(r, 85));
          assert.ok(expiredUnlockedPromise);
          await assert.rejects(expiredUnlockedPromise, err => err?.code === 'EBUSY' && err?.leaseExpiredBeforeCommit === true);
          assert.equal(await fs.readFile(targetR50Lease, 'utf8'), '{"writer":"B_newer"}');

          // 2) R50-P1-02:
          //    (a) Compound relative symlink `link -> bridge/../new` where `bridge -> /data/inner` and `/data/new` is absent
          //        resolves component-by-component to `/data/new` (NOT `/work/new`)!
          //    (b) 32-link AND 40-link chains ending in an absent destination include the final physical destination!
          //    (c) >64-link chain / cycle fails closed with `{code: 'ELOOP'}`!
          const wsR50Sym = await tempDir(t);
          const workDir50 = path.join(wsR50Sym, 'work');
          const dataInner50 = path.join(wsR50Sym, 'data', 'inner');
          await origMkdir(workDir50, {recursive: true});
          await origMkdir(dataInner50, {recursive: true});
          const linkCompound = path.join(workDir50, 'link.json');
          const bridgeLink = path.join(workDir50, 'bridge');
          const decoyWorkNew = path.join(workDir50, 'new.json');
          const decoyTarget = path.join(wsR50Sym, 'decoy.json');
          const expectedDataNew = path.join(wsR50Sym, 'data', 'new.json');

          const chainDir50 = path.join(wsR50Sym, 'chain');
          await origMkdir(chainDir50, {recursive: true});
          const chainLinks40 = Array.from({length: 40}, (_, idx) => path.join(chainDir50, `hop-${idx}.json`));
          const chainFinalAbsent = path.join(chainDir50, 'final-absent-after-40-hops.json');
          const cycleA = path.join(chainDir50, 'cycle-a.json');
          const cycleB = path.join(chainDir50, 'cycle-b.json');

          const origLs50 = fsSyncMod.lstatSync.bind(fsSyncMod);
          const origRl50 = fsSyncMod.readlinkSync.bind(fsSyncMod);
          const simSymlinks50 = new Map([
            [linkCompound, 'bridge/../new.json'],
            [bridgeLink, dataInner50],
            [decoyWorkNew, decoyTarget],
            [cycleA, 'cycle-b.json'],
            [cycleB, 'cycle-a.json'],
          ]);
          for (let i = 0; i < chainLinks40.length; i++) {
            simSymlinks50.set(chainLinks40[i], i + 1 < chainLinks40.length ? path.basename(chainLinks40[i + 1]) : path.basename(chainFinalAbsent));
          }
          fsSyncMod.lstatSync = (p, ...r) => {
            if (simSymlinks50.has(p)) {
              return {isSymbolicLink: () => true, isDirectory: () => false, isFile: () => false};
            }
            return origLs50(p, ...r);
          };
          fsSyncMod.readlinkSync = (p, ...r) => (simSymlinks50.has(p) ? simSymlinks50.get(p) : origRl50(p, ...r));
          try {
            const compoundKeys = resolveAuthoritativeTargetMutexKeysSync(linkCompound);
            const expectedNewKeys = resolveAuthoritativeTargetMutexKeysSync(expectedDataNew);
            const decoyKeys = resolveAuthoritativeTargetMutexKeysSync(decoyTarget);
            assert.equal(expectedNewKeys.length, 1);
            assert.ok(
              compoundKeys.includes(expectedNewKeys[0]),
              `Compound bridge/../new.json MUST resolve to ${expectedNewKeys[0]}, got ${JSON.stringify(compoundKeys)}`
            );
            assert.equal(
              compoundKeys.includes(decoyKeys[0]),
              false,
              'Component-order traversal MUST NOT touch lexically-collapsed /work/new.json decoy!'
            );

            // Both 32-hop (`chainLinks40[8]`) and 40-hop (`chainLinks40[0]`) chains ending in absent `chainFinalAbsent` MUST include `chainFinalAbsent`!
            const expectedFinalKeys = resolveAuthoritativeTargetMutexKeysSync(chainFinalAbsent);
            const keys32Hops = resolveAuthoritativeTargetMutexKeysSync(chainLinks40[8]);
            const keys40Hops = resolveAuthoritativeTargetMutexKeysSync(chainLinks40[0]);
            assert.ok(keys32Hops.includes(expectedFinalKeys[0]), '32-link chain ending in absent file MUST include final target!');
            assert.ok(keys40Hops.includes(expectedFinalKeys[0]), '40-link chain ending in absent file MUST include final target!');

            // Cycle / >64-hop chain MUST fail closed with `ELOOP`!
            assert.throws(() => resolveAuthoritativeTargetMutexKeysSync(cycleA), {code: 'ELOOP'});
          } finally {
            fsSyncMod.lstatSync = origLs50;
            fsSyncMod.readlinkSync = origRl50;
          }

          // 3) R50-P1-03: In-place manual edit to `build.py` (preserving inode & process-local commitToken!) right before
          //    `selected.json` rename fails MUST NOT be overwritten by rollback compensation, and records `cleanupErrors`!
          {
            const wsInPlace = await tempDir(t);
            const runInPlace = randomUUID();
            await savePolicy(wsInPlace, runInPlace, s90);
            const mkSwCp = async (id, parent, pyCode, sc) => {
              const f = path.join(wsInPlace, id);
              await fs.mkdir(f, {recursive: true});
              await fs.writeFile(path.join(f, 'model.fbx'), mesh);
              await fs.writeFile(path.join(f, 'build.py'), pyCode);
              const fp = hash(id);
              await fs.writeFile(path.join(f, 'receipt.json'), JSON.stringify({
                id, parent, stage: 'clay', partId: '', faces: 6, sha256: hash(mesh), fingerprint: fp,
                resources: {'build.py': hash(Buffer.from(pyCode, 'utf8'))}, score: sc,
                createdBy: runInPlace, createdAt: new Date().toISOString(),
              }));
              return {id, fp};
            };
            const bestCp = await mkSwCp(randomUUID(), null, '#best\n', 89);
            const regCp = await mkSwCp(randomUUID(), bestCp.id, '#current\n', 71);
            let turnIdx = 0;
            const swInPlace = createStudioWorkers({
              dir: wsInPlace,
              locale: 'en',
              assertCurrent() {},
              log() {},
              invoke: async ({env}) => {
                if (env.MORPHOGEM_AGENT_ROLE === 'builder') {
                  turnIdx++;
                  const cp = turnIdx === 1 ? bestCp : regCp;
                  const txt = turnIdx === 1 ? '#best\n' : '#current\n';
                  await atomicWrite(path.join(wsInPlace, 'build.py'), txt);
                  await atomicWrite(path.join(wsInPlace, 'selected.json'), JSON.stringify({
                    id: cp.id, run: runInPlace, stage: 'clay', fingerprint: cp.fp,
                  }));
                  return {conversationId: 'c-ip', response: 'built'};
                }
                return {
                  conversationId: 'c-aud',
                  response: 'Regressed\n<!-- MORPHOGEM_AUDIT_JSON {"shapeScore":8,"shapePass":true,"rejectedViews":[]} -->',
                };
              },
            });
            await swInPlace.work({partId: '', folder: wsInPlace, prompt: '1', env: {MORPHOGEM_AGENT_RUN: runInPlace}});
            let injectedInPlaceEdit = false;
            const mInPlaceSelFail = t.mock.method(fs, 'rename', async (src, dest, ...rest) => {
              if (!injectedInPlaceEdit && dest === path.join(wsInPlace, 'selected.json') &&
                  (await origReadFile(src, 'utf8')).includes(bestCp.id)) {
                injectedInPlaceEdit = true;
                // In-place external manual edit preserving inode AND process-local `commitToken`!
                await origWriteFile(path.join(wsInPlace, 'build.py'), '#manual edit\n');
                const e = new Error('EACCES: selected.json rename failed after in-place manual edit');
                e.code = 'EACCES';
                throw e;
              }
              return origRename(src, dest, ...rest);
            });
            let caughtInPlaceErr = null;
            try {
              await swInPlace.work({partId: '', folder: wsInPlace, prompt: '2', env: {MORPHOGEM_AGENT_RUN: runInPlace}});
            } catch (e) {
              caughtInPlaceErr = e;
            }
            mInPlaceSelFail.mock.restore();
            assert.ok(caughtInPlaceErr && /rename failed after in-place manual edit/.test(caughtInPlaceErr.message));
            assert.equal(
              await fs.readFile(path.join(wsInPlace, 'build.py'), 'utf8'),
              '#manual edit\n',
              'In-place manual edit MUST survive failed rollback compensation untouched!'
            );
            assert.ok(
              Array.isArray(caughtInPlaceErr.cleanupErrors) &&
              caughtInPlaceErr.cleanupErrors.some(e => /Preserved intervening modification/.test(e.message))
            );
          }

          // 4) R50-P1-04, R50-P1-05, R50-P2-02, R50-P2-03:
          //    - Two sequential audits demoting `top` then `left` evaluate strictly against the COMPLETE committed
          //      trusted-view set `['front']` (`front=80, top=100, left=60` + blind `90` -> script `80`, fused `83`, `passed = false`!),
          //      AND `resolveQuality` dynamically projects earlier audits onto the committed gate!
          //    - Full `agent_view_gate.py` regeneration preserves monotonic `gate_revision` (`1 -> 2 -> 3`, never `1 -> 2 -> 1`)!
          //    - `readAgentTrace` & `readAgentTraceImage(..., 'rulers.png')` reject mismatched revision-1 rulers while revision 2 is active!
          //    - `captureCheckpointViewGateSnapshot` isolates checkpoint-local gate + rulers from concurrent demotions!
          {
            const pyBin50 = await findVisionLauncher();
            const wsMultiDemote = await tempDir(t);
            const imgOrtho50 = path.join(wsMultiDemote, 'box64.png');
            await runFixturePython(pyBin50, [
              '-c',
              'import sys; from PIL import Image, ImageDraw; im = Image.new("RGBA", (64, 64), (255, 255, 255, 255)); ImageDraw.Draw(im).rectangle([14, 14, 49, 49], fill=(35, 45, 55, 255)); im.save(sys.argv[1])',
              imgOrtho50,
            ]);
            const runMD = randomUUID();
            await savePolicy(wsMultiDemote, runMD, s90);
            const pvMD = await recordArtifact(wsMultiDemote, runMD, {
              stage: 'part_views',
              partId: 'turret',
              partName: 'Turret',
              images: {front: 'box64.png', top: 'box64.png', left: 'box64.png'},
            }, {baseDir: wsMultiDemote});
            const refsMD = {front: imgOrtho50, top: imgOrtho50, left: imgOrtho50};
            const gateInitial = await ensureViewGate(wsMultiDemote, pvMD.id, 'turret', refsMD);
            assert.equal(gateInitial.gate_revision, 1);
            const rulersRev1 = await ensureMetricRulers(wsMultiDemote, gateInitial, pvMD.id, 'turret');
            assert.equal(rulersRev1?.ok, true);
            assert.equal(rulersRev1?.gate_revision, 1);
            assert.ok((await readAgentTraceImage(wsMultiDemote, pvMD.id, 'rulers.png')).length > 33);

            // Capture immutable checkpoint-local snapshot BEFORE Audit A demotes `top` (`R50-P1-05`):
            const snapCpFolder = path.join(wsMultiDemote, randomUUID());
            await fs.mkdir(snapCpFolder, {recursive: true});
            const snapBeforeDemote = await captureCheckpointViewGateSnapshot({
              dir: wsMultiDemote,
              viewId: pvMD.id,
              partId: 'turret',
              refs: refsMD,
              checkpointFolder: snapCpFolder,
            });
            assert.equal(snapBeforeDemote.gate?.gate_revision, 1);
            assert.equal(snapBeforeDemote.rulers?.gate_revision, 1);
            assert.ok(snapBeforeDemote.gate?.gatePath.startsWith(snapCpFolder));
            assert.ok(snapBeforeDemote.rulers?.rulersPath.startsWith(snapCpFolder));

            // Demote `top` on disk WITHOUT regenerating rulers yet -> `view_gate.json` is revision 2 while `rulers.json` is revision 1:
            // `readAgentTrace` and `readAgentTraceImage(..., 'rulers.png')` MUST reject stale revision-1 rulers (`R50-P2-03`)!
            const demoteTopFile = path.join(gateInitial.gateDir, 'demote-top-only.json');
            await fs.writeFile(demoteTopFile, JSON.stringify({rejected_views: [{view: 'top', reason: 'audit_a_top_rejected'}]}));
            await runFixturePython(pyBin50, [
              '-B', path.join(process.cwd(), 'atomic_blender_mcp', 'agent_view_gate.py'),
              '--out-dir', gateInitial.gateDir, '--demote-json', demoteTopFile,
            ]);
            const traceStaleRulers = await readAgentTrace(wsMultiDemote, s90);
            assert.equal(traceStaleRulers.steps.find(s => s.id === pvMD.id)?.metricRulers, undefined);
            await assert.rejects(
              readAgentTraceImage(wsMultiDemote, pvMD.id, 'rulers.png'),
              /Trace image unavailable/,
              'Stale revision-1 rulers.png MUST be rejected while view_gate.json is at revision 2!'
            );
            // Meanwhile, Build A's immutable checkpoint-local snapshot (`R50-P1-05`) STILL has revision 1 intact!
            const localSnapGateDisk = JSON.parse(await fs.readFile(snapBeforeDemote.gate.gatePath, 'utf8'));
            assert.equal(localSnapGateDisk.gate_revision, 1);
            assert.deepEqual(localSnapGateDisk.trusted_geometry_views.sort(), ['front', 'left', 'top']);

            // Now Audit B evaluates a checkpoint whose `diagnostics.json` had `front=80, top=100, left=60` and rejects `left` (`R50-P1-04`):
            const cpBId = randomUUID();
            const cpBDir = path.join(wsMultiDemote, cpBId);
            await fs.mkdir(cpBDir, {recursive: true});
            await fs.writeFile(path.join(cpBDir, 'model.fbx'), mesh);
            await fs.writeFile(path.join(cpBDir, 'build.py'), script);
            const diagBBytes = Buffer.from(JSON.stringify({
              score: 80,
              flat_extrusion_veto: false,
              details: [
                {view: 'front', clay_gate_pct: 80, geometry_fit_pct: 88, true_3d_structure_pct: 86, sil_match_6px_pct: 90, sil_match_3px_pct: 86, hd95_px: 12},
                {view: 'top', clay_gate_pct: 100, geometry_fit_pct: 96, true_3d_structure_pct: 94, sil_match_6px_pct: 98, sil_match_3px_pct: 96, hd95_px: 4},
                {view: 'left', clay_gate_pct: 60, geometry_fit_pct: 70, true_3d_structure_pct: 72, sil_match_6px_pct: 75, sil_match_3px_pct: 70, hd95_px: 28},
              ],
            }), 'utf8');
            await fs.writeFile(path.join(cpBDir, 'diagnostics.json'), diagBBytes);
            const cpBRec = {
              id: cpBId,
              stage: 'clay',
              partId: 'turret',
              partName: 'Turret',
              parent: pvMD.id,
              viewId: pvMD.id,
              faces: 6,
              sha256: hash(mesh),
              fingerprint: hash(cpBId),
              resources: {'build.py': hash(script)},
              evidenceHashes: {'diagnostics.json': hash(diagBBytes)},
              qualityProtocol: 2,
              score: 80,
              createdBy: runMD,
              createdAt: new Date().toISOString(),
            };
            await fs.writeFile(path.join(cpBDir, 'receipt.json'), JSON.stringify(cpBRec));

            // Run Audit B via `createStudioWorkers` rejecting ONLY `left` (while `top` was ALREADY rejected by Audit A!):
            const swAuditB = createStudioWorkers({
              dir: wsMultiDemote,
              locale: 'en',
              assertCurrent() {},
              log() {},
              invoke: async ({env}) => {
                if (env.MORPHOGEM_AGENT_ROLE === 'builder') {
                  await atomicWrite(path.join(wsMultiDemote, 'build.py'), script);
                  await atomicWrite(path.join(wsMultiDemote, 'selected.json'), JSON.stringify({
                    id: cpBId, run: runMD, stage: 'clay', partId: 'turret', partName: 'Turret', viewId: pvMD.id, fingerprint: cpBRec.fingerprint,
                  }));
                  return {conversationId: 'cb', response: 'built'};
                }
                return {
                  conversationId: 'ca',
                  response: 'Left view inverted\n<!-- MORPHOGEM_AUDIT_JSON {"shapeScore":9,"shapePass":true,"rejectedViews":[{"view":"left","reason":"audit_b_left_rejected"}]} -->',
                };
              },
            });
            await swAuditB.work({partId: 'turret', folder: wsMultiDemote, prompt: 'b', env: {MORPHOGEM_AGENT_RUN: runMD}});
            const persistedAuditB = JSON.parse(await fs.readFile(path.join(wsMultiDemote, `audit-${cpBId}.json`), 'utf8'));
            assert.deepEqual(persistedAuditB.committedTrustedViews, ['front']);
            assert.deepEqual(persistedAuditB.evaluatedViews, ['front'], 'Audit B MUST exclude previously rejected top view as well as left!');
            assert.equal(persistedAuditB.postDemotionScore, 80);
            assert.equal(persistedAuditB.gateRevision, 3);

            // Verify with a verified blind score of 90 (`{shape: 9, volume: 9, clean: 9}`):
            // `0.70 * 80 + 0.30 * 90 = 83 < 90` and `scoringBase = 80 < scriptFloor (84)` -> `passed === false`!
            const qWithBlind90 = evaluateQuality(cpBRec, {
              ...persistedAuditB,
              schemaVersion: 2,
              proofVerified: true,
              agentScore: 90,
              rubric: {shape: 9, volume: 9, clean: 9},
              weakest: 9,
              vetoReasons: undefined,
            }, s90);
            assert.equal(qWithBlind90.scoringBase, 80);
            assert.equal(qWithBlind90.fusedScore, 83);
            assert.equal(qWithBlind90.passed, false, 'Checkpoint MUST fail script floor when evaluated on committed trusted view [front]!');

            // After Audit B regenerated revision-3 rulers, `readAgentTraceImage` serves revision-3 `rulers.png` again!
            assert.ok((await readAgentTraceImage(wsMultiDemote, pvMD.id, 'rulers.png')).length > 33);

            // Full `agent_view_gate.py --refs` regeneration on the same `--out-dir` MUST advance `gate_revision`
            // from `3` to `4` (NEVER resetting to `1`, `R50-P2-02`)!
            await runFixturePython(pyBin50, [
              '-B', path.join(process.cwd(), 'atomic_blender_mcp', 'agent_view_gate.py'),
              '--refs', path.join(gateInitial.gateDir, 'refs-input.json'),
              '--out-dir', gateInitial.gateDir,
              '--part-id', 'turret',
            ]);
            const gateAfterFullRegen = JSON.parse(await fs.readFile(gateInitial.gatePath, 'utf8'));
            assert.equal(gateAfterFullRegen.gate_revision, 4, 'Full gate regeneration MUST preserve monotonic gate_revision (3 -> 4)!');
          }

          // 5) R50-P2-01: Run the symlink-retarget contention barrier (`onKernelMutexContention`) inside a subprocess
          //    with `MORPHOGEM_FORCE_POSIX_IPC=1` to prove deterministic behavior on the POSIX TCP coordination backend!
          {
            const wsPosixBarrier = await tempDir(t);
            const targetPosixB = path.join(wsPosixBarrier, 'r50-posix-barrier.json');
            const slotPosixB = getPosixIpcSlotDirForTargetSync(targetPosixB);
            t.after(() => origRm(slotPosixB, {recursive: true, force: true}).catch(() => {}));
            const posixBarrierExit = await new Promise((resolve, reject) => {
              const script50 = [
                'import {Worker} from "node:worker_threads";',
                `const srvUrl = ${JSON.stringify(srvUrlDiffTmp)};`,
                `const target = ${JSON.stringify(targetPosixB)};`,
                'const {withFileWriteLock} = await import(srvUrl);',
                'let releaseA;',
                'const aReady = new Promise(res => {',
                '  withFileWriteLock(target, async () => {',
                '    res();',
                '    await new Promise(r => { releaseA = r; });',
                '  });',
                '});',
                'await aReady;',
                'const w = new Worker([',
                '  "import {parentPort} from \\"node:worker_threads\\";",',
                '  "let sent = false;",',
                '  "globalThis[Symbol.for(\\"morphogem.onKernelMutexContention\\")] = info => {",',
                '  "  if (!sent) { sent = true; parentPort.postMessage({contended: true, backend: info.backend}); }",',
                '  "};",',
                '  `const {withFileWriteLock} = await import(${JSON.stringify(srvUrl)});`,',
                '  `await withFileWriteLock(${JSON.stringify(target)}, async () => { parentPort.postMessage({acquired: true}); });`',
                '].join("\\n"), {eval: true});',
                'const firstMsg = await new Promise((res, rej) => { w.once("message", res); w.once("error", rej); });',
                'if (!firstMsg.contended || firstMsg.backend !== "posix-tcp") process.exit(51);',
                'releaseA();',
                'const secondMsg = await new Promise((res, rej) => { w.once("message", res); w.once("error", rej); });',
                'if (!secondMsg.acquired) process.exit(52);',
                'await new Promise((res, rej) => { w.once("exit", c => c === 0 ? res() : rej(new Error("w " + c))); });',
              ].join('\n');
              const cp = spawnDiffTmp(process.execPath, ['--input-type=module', '-e', script50], {
                stdio: 'inherit',
                windowsHide: true,
                env: {...process.env, MORPHOGEM_FORCE_POSIX_IPC: '1'},
              });
              cp.on('error', reject);
              cp.on('exit', resolve);
            });
            assert.equal(posixBarrierExit, 0, 'Backend-agnostic contention hook MUST fire deterministically on POSIX TCP backend!');
          }

          // Round 51 closure regressions (`P1-01`..`P1-07`, `P2-02`..`P2-04`):
          {
            const pyBin51 = await findVisionLauncher();

            // 1) R51-P1-01: Reentrant `withFileWriteLock` invokes its callback synchronously with ZERO microtask boundary
            //    so a queued microtask retargeting `link -> Y` CANNOT run between `isTargetCoveredByLeaseSync` and callback entry!
            const wsR51Re = await tempDir(t);
            const r51Link = path.join(wsR51Re, 'r51-reentrant-link.json');
            const r51X = path.join(wsR51Re, 'r51-x.json');
            const r51Y = path.join(wsR51Re, 'r51-y.json');
            await fs.writeFile(r51X, '{"x":1}');
            await fs.writeFile(r51Y, '{"y":1}');
            let curR51Target = r51X;
            const origLs51 = fsSyncMod.lstatSync.bind(fsSyncMod);
            const origRl51 = fsSyncMod.readlinkSync.bind(fsSyncMod);
            const origRp51 = fsSyncMod.realpathSync.native;
            fsSyncMod.lstatSync = (p, ...r) => (p === r51Link ? {isSymbolicLink: () => true, isDirectory: () => false, isFile: () => false} : origLs51(p, ...r));
            fsSyncMod.readlinkSync = (p, ...r) => (p === r51Link ? curR51Target : origRl51(p, ...r));
            fsSyncMod.realpathSync.native = (p, ...r) => (p === r51Link ? origRp51(curR51Target, ...r) : origRp51(p, ...r));
            try {
              await isoW1.withFileWriteLock(r51Link, async () => {
                let targetObservedAtCallbackEntry = '';
                queueMicrotask(() => { curR51Target = r51Y; });
                const pNested = isoW1.withFileWriteLock(r51Link, async () => {
                  targetObservedAtCallbackEntry = curR51Target;
                });
                // Because `fn` entered synchronously BEFORE `queueMicrotask` ran, `targetObservedAtCallbackEntry` is ALREADY `r51X`!
                assert.equal(targetObservedAtCallbackEntry, r51X, 'Reentrant callback MUST enter synchronously before queued microtask!');
                await pNested;
              });
            } finally {
              fsSyncMod.lstatSync = origLs51;
              fsSyncMod.readlinkSync = origRl51;
              fsSyncMod.realpathSync.native = origRp51;
            }

            // 2) R51-P1-02: POSIX path traversal treats literal backslashes (`\`) as valid filename characters, NOT directory separators!
            const origPlatformDesc = Object.getOwnPropertyDescriptor(process, 'platform');
            Object.defineProperty(process, 'platform', {value: 'linux', configurable: true});
            fsSyncMod.lstatSync = p => {
              if (p === '/a/name\\link') return {isSymbolicLink: () => true, isDirectory: () => false, isFile: () => false};
              if (p === '/a') return {isSymbolicLink: () => false, isDirectory: () => true, isFile: () => false};
              const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e;
            };
            fsSyncMod.readlinkSync = p => (p === '/a/name\\link' ? '/a/data.json' : '');
            fsSyncMod.realpathSync.native = p => {
              if (p === '/' || p === '/a') return p;
              const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e;
            };
            try {
              const keysBackslashLink = resolveAuthoritativeTargetMutexKeysSync('/a/name\\link');
              const keysDataJson = resolveAuthoritativeTargetMutexKeysSync('/a/data.json');
              assert.deepEqual(keysDataJson, ['/a/data.json']);
              assert.deepEqual(keysBackslashLink, ['/a/data.json', '/a/name\\link']);
            } finally {
              if (origPlatformDesc) Object.defineProperty(process, 'platform', origPlatformDesc);
              fsSyncMod.lstatSync = origLs51;
              fsSyncMod.readlinkSync = origRl51;
              fsSyncMod.realpathSync.native = origRp51;
            }

            // 3) R51-P1-03: In-place manual edit injected DURING `fs.lstat` of the temporary compensation file `.tmp-*`
            //    MUST still be caught immediately before `fs.rename`, preserving the manual edit AND attaching `cleanupErrors`!
            {
              const wsTmpEdit = await tempDir(t);
              const runTmpEdit = randomUUID();
              await savePolicy(wsTmpEdit, runTmpEdit, s90);
              const mkCp51 = async (id, parent, pyCode, sc) => {
                const f = path.join(wsTmpEdit, id);
                await fs.mkdir(f, {recursive: true});
                await fs.writeFile(path.join(f, 'model.fbx'), mesh);
                await fs.writeFile(path.join(f, 'build.py'), pyCode);
                const fp = hash(id);
                await fs.writeFile(path.join(f, 'receipt.json'), JSON.stringify({
                  id, parent, stage: 'clay', partId: '', faces: 6, sha256: hash(mesh), fingerprint: fp,
                  resources: {'build.py': hash(Buffer.from(pyCode, 'utf8'))}, score: sc,
                  createdBy: runTmpEdit, createdAt: new Date().toISOString(),
                }));
                return {id, fp};
              };
              const best51 = await mkCp51(randomUUID(), null, '#best51\n', 89);
              const reg51 = await mkCp51(randomUUID(), best51.id, '#current51\n', 71);
              let turn51 = 0;
              const sw51 = createStudioWorkers({
                dir: wsTmpEdit, locale: 'en', assertCurrent() {}, log() {},
                invoke: async ({env}) => {
                  if (env.MORPHOGEM_AGENT_ROLE === 'builder') {
                    turn51++;
                    const cp = turn51 === 1 ? best51 : reg51;
                    await atomicWrite(path.join(wsTmpEdit, 'build.py'), turn51 === 1 ? '#best51\n' : '#current51\n');
                    await atomicWrite(path.join(wsTmpEdit, 'selected.json'), JSON.stringify({
                      id: cp.id, run: runTmpEdit, stage: 'clay', fingerprint: cp.fp,
                    }));
                    return {conversationId: 'c51', response: 'built'};
                  }
                  return {
                    conversationId: 'a51',
                    response: 'Regressed\n<!-- MORPHOGEM_AUDIT_JSON {"shapeScore":8,"shapePass":true,"rejectedViews":[]} -->',
                  };
                },
              });
              await sw51.work({partId: '', folder: wsTmpEdit, prompt: '1', env: {MORPHOGEM_AGENT_RUN: runTmpEdit}});

              let selFailedForComp = false;
              let editedDuringTmpLstat = false;
              const origLstat51Async = fs.lstat.bind(fs);
              const mRenSel51 = t.mock.method(fs, 'rename', async (src, dest, ...rest) => {
                if (!selFailedForComp && dest === path.join(wsTmpEdit, 'selected.json') &&
                    (await origReadFile(src, 'utf8')).includes(best51.id)) {
                  selFailedForComp = true;
                  const e = new Error('EACCES: selected.json failed triggering compensation');
                  e.code = 'EACCES';
                  throw e;
                }
                return origRename(src, dest, ...rest);
              });
              const mLstatTmp51 = t.mock.method(fs, 'lstat', async (target, ...rest) => {
                const st = await origLstat51Async(target, ...rest);
                if (selFailedForComp && !editedDuringTmpLstat && typeof target === 'string' &&
                    path.dirname(target) === wsTmpEdit && path.basename(target).startsWith('.tmp-')) {
                  editedDuringTmpLstat = true;
                  await origWriteFile(path.join(wsTmpEdit, 'build.py'), '#manual edit during tmp lstat\n');
                }
                return st;
              });
              let errTmpEdit = null;
              try {
                await sw51.work({partId: '', folder: wsTmpEdit, prompt: '2', env: {MORPHOGEM_AGENT_RUN: runTmpEdit}});
              } catch (e) {
                errTmpEdit = e;
              }
              mLstatTmp51.mock.restore();
              mRenSel51.mock.restore();
              assert.equal(editedDuringTmpLstat, true);
              assert.equal(
                await fs.readFile(path.join(wsTmpEdit, 'build.py'), 'utf8'),
                '#manual edit during tmp lstat\n',
                'Manual edit during compensation tmp lstat MUST NOT be overwritten!'
              );
              assert.ok(
                Array.isArray(errTmpEdit?.cleanupErrors) &&
                errTmpEdit.cleanupErrors.some(e => /Preserved intervening modification/.test(e.message)),
                'Compensation abort during tmp lstat MUST attach cleanupErrors!'
              );
            }

            // 4) R51-P1-04 & R51-P1-05 & R51-P1-06:
            //    - P1-04: Full gate regeneration restoring `top` clears obsolete `postDemotionScore: 100` (`scoringBase = 70`,
            //      blind `90` -> `fusedScore = 76`, `passed = false`)!
            //    - P1-05: Corrupt persisted audits (`gateRevision: 0`, `committedTrustedViews: ['invalid']`, `postDemotionScore: 999`,
            //      contradictory `blind_major_defect`) remain `corruptAudit === true, passed === false` across gate reprojection!
            //    - P1-06: Repair tracker refreshes historical best (`88 -> 76` after demotion) BEFORE `tracker.observe`, so new
            //      candidate scoring `86` wins (`rolledBack === false`)!
            {
              const wsR51Gate = await tempDir(t);
              const img51 = path.join(wsR51Gate, 'b64.png');
              await runFixturePython(pyBin51, [
                '-c',
                'import sys; from PIL import Image, ImageDraw; im = Image.new("RGBA", (64, 64), (255, 255, 255, 255)); ImageDraw.Draw(im).rectangle([14, 14, 49, 49], fill=(35, 45, 55, 255)); im.save(sys.argv[1])',
                img51,
              ]);
              const run51G = randomUUID();
              await savePolicy(wsR51Gate, run51G, s90);
              const pv51G = await recordArtifact(wsR51Gate, run51G, {
                stage: 'part_views', partId: 'hull51', partName: 'Hull 51',
                images: {front: 'b64.png', top: 'b64.png'},
              }, {baseDir: wsR51Gate});
              const gate51 = await ensureViewGate(wsR51Gate, pv51G.id, 'hull51', {front: img51, top: img51});
              assert.equal(gate51.gate_revision, 1);

              // Create Checkpoint 1 (`front=100, top=40` -> raw `70`) with demoted `top` (`postDemotionScore = 100`) at rev 2:
              const demTop51 = path.join(gate51.gateDir, 'dem51.json');
              await fs.writeFile(demTop51, JSON.stringify({rejected_views: [{view: 'top', reason: 'bad_top'}]}));
              await runFixturePython(pyBin51, ['-B', path.join(process.cwd(), 'atomic_blender_mcp', 'agent_view_gate.py'), '--out-dir', gate51.gateDir, '--demote-json', demTop51]);
              const gateRev2 = JSON.parse(await fs.readFile(gate51.gatePath, 'utf8'));
              assert.equal(gateRev2.gate_revision, 2);

              const cpRestoreId = randomUUID();
              const cpRestoreDir = path.join(wsR51Gate, cpRestoreId);
              await fs.mkdir(cpRestoreDir, {recursive: true});
              await fs.writeFile(path.join(cpRestoreDir, 'model.fbx'), mesh);
              await fs.writeFile(path.join(cpRestoreDir, 'build.py'), script);
              const diagRestoreBytes = Buffer.from(JSON.stringify({
                score: 70,
                flat_extrusion_veto: false,
                details: [
                  {view: 'front', clay_gate_pct: 100, geometry_fit_pct: 96, true_3d_structure_pct: 94, sil_match_6px_pct: 98, sil_match_3px_pct: 96, hd95_px: 4},
                  {view: 'top', clay_gate_pct: 40, geometry_fit_pct: 55, true_3d_structure_pct: 60, sil_match_6px_pct: 60, sil_match_3px_pct: 55, hd95_px: 35},
                ],
              }), 'utf8');
              await fs.writeFile(path.join(cpRestoreDir, 'diagnostics.json'), diagRestoreBytes);
              const cpRestoreRec = {
                id: cpRestoreId, stage: 'clay', partId: 'hull51', partName: 'Hull 51', parent: pv51G.id, viewId: pv51G.id,
                faces: 6, sha256: hash(mesh), fingerprint: hash(cpRestoreId), resources: {'build.py': hash(script)},
                evidenceHashes: {'diagnostics.json': hash(diagRestoreBytes)}, qualityProtocol: 2, score: 70,
                createdBy: run51G, createdAt: new Date().toISOString(),
              };
              await fs.writeFile(path.join(cpRestoreDir, 'receipt.json'), JSON.stringify(cpRestoreRec));
              await fs.writeFile(path.join(wsR51Gate, `audit-${cpRestoreId}.json`), JSON.stringify({
                id: cpRestoreId, stage: 'clay', partId: 'hull51', schemaVersion: 2, proofVerified: true,
                agentScore: 90, rubric: {shape: 9, volume: 9, clean: 9}, weakest: 9,
                demotedViews: [{view: 'top', reason: 'bad_top'}], postDemotionScore: 100,
                claySubscores: {geometryFitPct: 96, true3dStructurePct: 94},
                gateRevision: 2, gateTrustedHash: gateRev2.trusted_hash, committedTrustedViews: ['front'],
              }));
              // At rev 2 (top demoted), `resolveQuality` passes (`0.70*100 + 0.30*90 = 97`):
              const qAtRev2 = await resolveQuality(wsR51Gate, cpRestoreRec, s90);
              assert.equal(qAtRev2.fusedScore, 97);
              assert.equal(qAtRev2.passed, true);

              // Now full gate regeneration restores `top` to trusted at rev 3 (`R51-P1-04`):
              await runFixturePython(pyBin51, [
                '-B', path.join(process.cwd(), 'atomic_blender_mcp', 'agent_view_gate.py'),
                '--refs', path.join(gate51.gateDir, 'refs-input.json'), '--out-dir', gate51.gateDir, '--part-id', 'hull51',
              ]);
              const qAfterRestore = await resolveQuality(wsR51Gate, cpRestoreRec, s90);
              assert.equal(qAfterRestore.scoringBase, 70, 'Restored gate MUST clear obsolete postDemotionScore=100 and recover 70!');
              assert.equal(qAfterRestore.fusedScore, 76);
              assert.equal(qAfterRestore.passed, false);

              // R51-P1-05: Test ALL FOUR corrupt persisted audit probes across gate reprojection (rev 3 -> rev 4 demotion)!
              await runFixturePython(pyBin51, ['-B', path.join(process.cwd(), 'atomic_blender_mcp', 'agent_view_gate.py'), '--out-dir', gate51.gateDir, '--demote-json', demTop51]);
              for (const corruptFieldOverlay of [
                {gateRevision: 0},
                {committedTrustedViews: ['invalid']},
                {demotedViews: [{view: 'top'}], postDemotionScore: 999},
                {majorDefectVeto: false, vetoReasons: ['blind_major_defect']},
              ]) {
                await fs.writeFile(path.join(wsR51Gate, `audit-${cpRestoreId}.json`), JSON.stringify({
                  id: cpRestoreId, stage: 'clay', partId: 'hull51', schemaVersion: 2, proofVerified: true,
                  agentScore: 90, rubric: {shape: 9, volume: 9, clean: 9}, weakest: 9,
                  claySubscores: {geometryFitPct: 96, true3dStructurePct: 94},
                  ...corruptFieldOverlay,
                }));
                const qCorruptProbe = await resolveQuality(wsR51Gate, cpRestoreRec, s90);
                assert.equal(qCorruptProbe.corruptAudit, true, `Corrupt audit ${JSON.stringify(corruptFieldOverlay)} MUST remain corrupt after gate reprojection!`);
                assert.equal(qCorruptProbe.passed, false);
              }

              // R51-P1-06: Repair tracker refreshes historical best (`88 -> 76` after `top` demotion) so new candidate `86` is kept!
              const wsTracker51 = await tempDir(t);
              const runTr51 = randomUUID();
              await savePolicy(wsTracker51, runTr51, s90);
              const pvTr51 = await recordArtifact(wsTracker51, runTr51, {
                stage: 'part_views', partId: 'arm51', partName: 'Arm 51',
                images: {front: 'b64.png', top: 'b64.png'},
              }, {baseDir: wsR51Gate});
              await fs.copyFile(img51, path.join(wsTracker51, 'b64.png'));
              const gateTr = await ensureViewGate(wsTracker51, pvTr51.id, 'arm51', {front: img51, top: img51});
              const mkDiagCp = async (id, parent, pyTxt, frontSc, topSc) => {
                const rawAvg = Math.round(((frontSc + topSc) / 2) * 10) / 10;
                const d = path.join(wsTracker51, id);
                await fs.mkdir(d, {recursive: true});
                await fs.writeFile(path.join(d, 'model.fbx'), mesh);
                await fs.writeFile(path.join(d, 'build.py'), pyTxt);
                const dBytes = Buffer.from(JSON.stringify({
                  score: rawAvg, flat_extrusion_veto: false,
                  details: [
                    {view: 'front', clay_gate_pct: frontSc, geometry_fit_pct: 90, true_3d_structure_pct: 88, sil_match_6px_pct: 92, sil_match_3px_pct: 89, hd95_px: 8},
                    {view: 'top', clay_gate_pct: topSc, geometry_fit_pct: 90, true_3d_structure_pct: 88, sil_match_6px_pct: 92, sil_match_3px_pct: 89, hd95_px: 8},
                  ],
                }), 'utf8');
                await fs.writeFile(path.join(d, 'diagnostics.json'), dBytes);
                const fp = hash(id);
                await fs.writeFile(path.join(d, 'receipt.json'), JSON.stringify({
                  id, parent, stage: 'clay', partId: 'arm51', partName: 'Arm 51', viewId: pvTr51.id,
                  faces: 6, sha256: hash(mesh), fingerprint: fp, resources: {'build.py': hash(Buffer.from(pyTxt, 'utf8'))},
                  evidenceHashes: {'diagnostics.json': hash(dBytes)}, qualityProtocol: 2, score: rawAvg,
                  createdBy: runTr51, createdAt: new Date().toISOString(),
                }));
                return {id, fp};
              };
              // cpOldBest: front=76, top=100 -> historical avg = 88 (drops to 76 once `top` is demoted!)
              // cpNewBetter: front=86, top=86 -> current score = 86 (`86 > 76`!)
              const cpOldBest = await mkDiagCp(randomUUID(), pvTr51.id, '#old-76-100\n', 76, 100);
              const cpNewBetter = await mkDiagCp(randomUUID(), cpOldBest.id, '#new-86\n', 86, 86);
              let trStep = 0;
              const swTr51 = createStudioWorkers({
                dir: wsTracker51, locale: 'en', assertCurrent() {}, log() {},
                invoke: async ({env}) => {
                  if (env.MORPHOGEM_AGENT_ROLE === 'builder') {
                    trStep++;
                    const cur = trStep === 1 ? cpOldBest : cpNewBetter;
                    await atomicWrite(path.join(wsTracker51, 'build.py'), trStep === 1 ? '#old-76-100\n' : '#new-86\n');
                    await atomicWrite(path.join(wsTracker51, 'selected.json'), JSON.stringify({
                      id: cur.id, run: runTr51, stage: 'clay', partId: 'arm51', partName: 'Arm 51', viewId: pvTr51.id, fingerprint: cur.fp,
                    }));
                    return {conversationId: 'ctr', response: 'built'};
                  }
                  const rejectTopOnTurn2 = trStep === 2 ? '[{"view":"top","reason":"top_occluded"}]' : '[]';
                  return {
                    conversationId: 'atr',
                    response: `Review\n<!-- MORPHOGEM_AUDIT_JSON {"shapeScore":8,"shapePass":true,"rejectedViews":${rejectTopOnTurn2}} -->`,
                  };
                },
              });
              void gateTr;
              const turn1Res = await swTr51.work({partId: 'arm51', folder: wsTracker51, prompt: '1', env: {MORPHOGEM_AGENT_RUN: runTr51}});
              assert.equal(turn1Res.rolledBack, false);
              const turn2Res = await swTr51.work({partId: 'arm51', folder: wsTracker51, prompt: '2', env: {MORPHOGEM_AGENT_RUN: runTr51}});
              assert.equal(turn2Res.rolledBack, false, 'New candidate scoring 86 MUST NOT roll back to historical 88 whose current score is 76!');
              assert.equal(JSON.parse(await fs.readFile(path.join(wsTracker51, 'selected.json'), 'utf8')).id, cpNewBetter.id);
              assert.equal(await fs.readFile(path.join(wsTracker51, 'build.py'), 'utf8'), '#new-86\n');

              // 5) R51-P1-07: Injected `fs.copyFile` failure on required trusted `aligned_path` MUST reject snapshot creation,
              //    and optional preview copy failure MUST strip mutable live `view-gates/<viewId>` paths!
              const origCopy51 = fs.copyFile.bind(fs);
              const snapFailFolder = path.join(wsR51Gate, randomUUID());
              await fs.mkdir(snapFailFolder, {recursive: true});
              const mCopyTrustedFail = t.mock.method(fs, 'copyFile', async (src, dst, ...rest) => {
                if (typeof dst === 'string' && dst.startsWith(snapFailFolder) && path.basename(dst) === 'ref_front.png') {
                  const e = new Error('EIO: simulated trusted aligned_path copy failure');
                  e.code = 'EIO';
                  throw e;
                }
                return origCopy51(src, dst, ...rest);
              });
              await assert.rejects(
                captureCheckpointViewGateSnapshot({
                  dir: wsR51Gate, viewId: pv51G.id, partId: 'hull51',
                  refs: {front: img51, top: img51}, checkpointFolder: snapFailFolder,
                }),
                /trusted aligned_path copy failure/
              );
              mCopyTrustedFail.mock.restore();

              const snapOptFolder = path.join(wsR51Gate, randomUUID());
              await fs.mkdir(snapOptFolder, {recursive: true});
              const mCopyOptFail = t.mock.method(fs, 'copyFile', async (src, dst, ...rest) => {
                if (typeof dst === 'string' && dst.startsWith(snapOptFolder) &&
                    (path.basename(dst) === 'rulers.png' || path.basename(dst) === 'view_gate_board.png' || path.basename(dst) === 'ref_top.png')) {
                  const e = new Error('EIO: optional preview copy failed');
                  e.code = 'EIO';
                  throw e;
                }
                return origCopy51(src, dst, ...rest);
              });
              const optSnap = await captureCheckpointViewGateSnapshot({
                dir: wsR51Gate, viewId: pv51G.id, partId: 'hull51',
                refs: {front: img51, top: img51}, checkpointFolder: snapOptFolder,
              });
              mCopyOptFail.mock.restore();
              assert.equal(optSnap.gate.board_path, '');
              assert.equal(optSnap.gate.views.top.aligned_path, undefined, 'Failed optional rejected-view copy MUST NOT retain live gateDir path!');
              assert.equal(optSnap.rulers.paths.rulers_png, undefined, 'Failed optional rulers.png copy MUST NOT retain live gateDir path!');
              assert.equal(optSnap.rulers.paths.visual_hull_obj, undefined);

              // 6) R51-P2-02: Transient read error on existing `view_gate.json` MUST abort replacement instead of resetting `gate_revision` to 1!
              const prevGateRevBeforeErr = JSON.parse(await fs.readFile(gate51.gatePath, 'utf8')).gate_revision;
              await assert.rejects(
                runFixturePython(pyBin51, [
                  '-c',
                  [
                    'import sys; from pathlib import Path',
                    'sys.path.insert(0, str(Path.cwd() / "atomic_blender_mcp"))',
                    'import agent_view_gate as avg',
                    'orig_rt = Path.read_text',
                    'target = Path(sys.argv[1]).resolve()',
                    'def fail_rt(self, *a, **kw):',
                    '  if self.resolve() == target: raise PermissionError("EACCES: transient lock on view_gate.json")',
                    '  return orig_rt(self, *a, **kw)',
                    'Path.read_text = fail_rt',
                    'avg._save(target, {"views": {}, "repair_views": []})',
                  ].join('\n'),
                  gate51.gatePath,
                ]),
                /PermissionError/
              );
              assert.equal(
                JSON.parse(await fs.readFile(gate51.gatePath, 'utf8')).gate_revision,
                prevGateRevBeforeErr,
                'Transient read failure MUST NOT overwrite existing view_gate.json or reset gate_revision!'
              );

              // 7) R51-P2-03 & R51-P2-04:
              //    - Complex 160x160 multi-component disconnected silhouette producing a >131 KiB `rulers.json` is accepted by Trace!
              //    - Replacing `rulers.png` forces Python cache miss & regeneration!
              //    - Missing `rulers_png_sha256` or missing `trusted_views` is rejected by Trace!
              const wsComb = await tempDir(t);
              const imgComb = path.join(wsComb, 'comb160.png');
              await runFixturePython(pyBin51, [
                '-c',
                [
                  'import sys; from PIL import Image',
                  'im = Image.new("RGBA", (160, 160), (0, 0, 0, 0))',
                  'for x in range(0, 160, 4):',
                  '  for y in range(0, 160, 4):',
                  '    im.putpixel((x, y), (25, 35, 45, 255))',
                  'im.putpixel((159, 159), (25, 35, 45, 255))',
                  'im.save(sys.argv[1])',
                ].join('\n'),
                imgComb,
              ]);
              const runComb = randomUUID();
              const pvComb = await recordArtifact(wsComb, runComb, {
                stage: 'part_views', partId: 'grille', partName: 'Grille',
                images: {front: 'comb160.png', left: 'comb160.png', top: 'comb160.png'},
              }, {baseDir: wsComb});
              const gateCombDir = path.join(wsComb, 'view-gates', pvComb.id);
              const gateCombPath = path.join(gateCombDir, 'view_gate.json');
              await fs.mkdir(gateCombDir, {recursive: true});
              const combImgDigest = hash(await fs.readFile(imgComb));
              const combTrustedHash = hash(Buffer.from(JSON.stringify([
                ['front', 'trusted', 'trusted', combImgDigest],
                ['left', 'trusted', 'trusted', combImgDigest],
                ['top', 'trusted', 'trusted', combImgDigest],
              ]), 'utf8'));
              const gateComb = {
                schema_version: 1,
                algo_version: 2,
                gate_revision: 1,
                trusted_hash: combTrustedHash,
                trusted_geometry_views: ['front', 'left', 'top'],
                trusted_projection_views: ['front', 'left', 'top'],
                views: {
                  front: {geometry: 'trusted', projection: 'trusted', aligned_path: imgComb},
                  left: {geometry: 'trusted', projection: 'trusted', aligned_path: imgComb},
                  top: {geometry: 'trusted', projection: 'trusted', aligned_path: imgComb},
                },
                gatePath: gateCombPath,
                gateDir: gateCombDir,
              };
              await fs.writeFile(gateCombPath, JSON.stringify(gateComb, null, 2));
              const rulersComb = await ensureMetricRulers(wsComb, gateComb, pvComb.id, 'grille');
              assert.equal(rulersComb?.ok, true);
              const rulersJsonStat = await fs.stat(rulersComb.rulersPath);
              assert.ok(rulersJsonStat.size > 131072, `Expected >128 KiB disconnected-interval rulers.json, got ${rulersJsonStat.size} bytes`);
              const traceComb = await readAgentTrace(wsComb, s90);
              assert.ok(traceComb.steps.find(s => s.id === pvComb.id)?.metricRulers, 'Trace MUST accept >128 KiB valid disconnected-interval rulers.json!');
              assert.ok((await readAgentTraceImage(wsComb, pvComb.id, 'rulers.png')).length > 33);

              // Corrupt `rulers.png` with a different valid PNG -> Trace rejects immediately AND Python cache misses & regenerates!
              await fs.writeFile(path.join(gateComb.gateDir, 'rulers.png'), png);
              await assert.rejects(readAgentTraceImage(wsComb, pvComb.id, 'rulers.png'), /Trace image unavailable/);
              const pyRegenOut = await runFixturePython(pyBin51, [
                '-B', path.join(process.cwd(), 'atomic_blender_mcp', 'agent_metric_rulers.py'),
                '--view-gate', gateComb.gatePath, '--out-dir', gateComb.gateDir, '--part-id', 'grille',
                '--scale-source', 'estimated_default', '--origin-mode', 'bottom_center', '--size-m', '1',
              ]);
              const regenParsed = JSON.parse(pyRegenOut.stdout.trim());
              assert.equal(regenParsed.ok, true);
              assert.equal(regenParsed.cached, undefined, 'Replaced rulers.png MUST miss Python cache and regenerate!');
              assert.ok((await readAgentTraceImage(wsComb, pvComb.id, 'rulers.png')).length > 100);

              // Strip `rulers_png_sha256` or `trusted_views` from `rulers.json` -> Trace MUST reject both!
              const fullCombRulers = JSON.parse(await fs.readFile(rulersComb.rulersPath, 'utf8'));
              for (const omitKey of ['rulers_png_sha256', 'trusted_views']) {
                const stripped = {...fullCombRulers};
                delete stripped[omitKey];
                await fs.writeFile(rulersComb.rulersPath, JSON.stringify(stripped));
                await assert.rejects(
                  readAgentTraceImage(wsComb, pvComb.id, 'rulers.png'),
                  /Trace image unavailable/,
                  `Missing ${omitKey} MUST be rejected by Trace!`
                );
              }
              await fs.writeFile(rulersComb.rulersPath, JSON.stringify(fullCombRulers));

              // Round 52 closure regressions (`P1-01`..`P1-06` & `P2-01`..`P2-03`):
              // 1) R52-P2-03: Placing a different `rulers.png` inside `<viewCheckpoint>/rulers.png` MUST NOT bypass
              //    the verified `view-gates/<viewId>/rulers.png` digest binding, while mesh checkpoints STILL serve
              //    their own independent `<meshCheckpoint>/rulers.png` snapshot!
              const unverifiedRoguePng = png;
              await fs.writeFile(path.join(wsComb, pvComb.id, 'rulers.png'), unverifiedRoguePng);
              const servedViewRulers = await readAgentTraceImage(wsComb, pvComb.id, 'rulers.png');
              assert.equal(
                hash(servedViewRulers),
                fullCombRulers.rulers_png_sha256,
                'Gate-backed view checkpoint MUST serve only digest-verified gate rulers.png, never rogue local PNG!'
              );
              const meshCpR52 = randomUUID();
              await fs.mkdir(path.join(wsComb, meshCpR52), {recursive: true});
              await fs.writeFile(path.join(wsComb, meshCpR52, 'model.fbx'), mesh);
              await fs.writeFile(path.join(wsComb, meshCpR52, 'build.py'), script);
              await fs.writeFile(path.join(wsComb, meshCpR52, 'rulers.png'), unverifiedRoguePng);
              await fs.writeFile(path.join(wsComb, meshCpR52, 'receipt.json'), JSON.stringify({
                id: meshCpR52, stage: 'clay', partId: 'grille', partName: 'Grille', parent: pvComb.id, viewId: pvComb.id,
                faces: 6, sha256: hash(mesh), fingerprint: hash(meshCpR52), resources: {'build.py': hash(script)},
                score: 92, createdBy: runComb, createdAt: new Date().toISOString(),
              }));
              const servedMeshRulers = await readAgentTraceImage(wsComb, meshCpR52, 'rulers.png');
              assert.equal(hash(servedMeshRulers), hash(unverifiedRoguePng), 'Mesh checkpoint MUST serve its own local rulers.png snapshot!');

              // 2) R52-P1-01 & R52-P1-02:
              //    - R52-P1-01: Queued microtask edit inside final synchronous `fsSync.readFileSync` check runs AFTER
              //      `fs.rename` initiates (zero microtask boundary between synchronous verifier and `fs.rename`)!
              //    - R52-P1-02: Weak-inode (`ino = 0`) rollback compensation without intervening edit SUCCEEDS cleanly
              //      back to `#weak-current\n` without falsely reporting an intervening modification!
              const wsR52Comp = await tempDir(t);
              const runR52Comp = randomUUID();
              await savePolicy(wsR52Comp, runR52Comp, s90);
              const mkR52Cp = async (id, parent, pyTxt, sc) => {
                const f = path.join(wsR52Comp, id);
                await fs.mkdir(f, {recursive: true});
                await fs.writeFile(path.join(f, 'model.fbx'), mesh);
                await fs.writeFile(path.join(f, 'build.py'), pyTxt);
                const fp = hash(id);
                await fs.writeFile(path.join(f, 'receipt.json'), JSON.stringify({
                  id, parent, stage: 'clay', partId: '', faces: 6, sha256: hash(mesh), fingerprint: fp,
                  resources: {'build.py': hash(Buffer.from(pyTxt, 'utf8'))}, score: sc,
                  createdBy: runR52Comp, createdAt: new Date().toISOString(),
                }));
                return {id, fp};
              };
              const cpWBest = await mkR52Cp(randomUUID(), null, '#weak-best\n', 89);
              const cpWReg1 = await mkR52Cp(randomUUID(), cpWBest.id, '#weak-current\n', 70);
              const cpWReg2 = await mkR52Cp(randomUUID(), cpWBest.id, '#microtask-current\n', 69);
              let mode52 = 'seed';
              const swR52 = createStudioWorkers({
                dir: wsR52Comp, locale: 'en', assertCurrent() {}, log() {},
                invoke: async ({env}) => {
                  if (env.MORPHOGEM_AGENT_ROLE === 'builder') {
                    const cp = mode52 === 'seed' ? cpWBest : (mode52 === 'weak' ? cpWReg1 : cpWReg2);
                    const txt = mode52 === 'seed' ? '#weak-best\n' : (mode52 === 'weak' ? '#weak-current\n' : '#microtask-current\n');
                    await atomicWrite(path.join(wsR52Comp, 'build.py'), txt);
                    await atomicWrite(path.join(wsR52Comp, 'selected.json'), JSON.stringify({
                      id: cp.id, run: runR52Comp, stage: 'clay', fingerprint: cp.fp,
                    }));
                    return {conversationId: 'c52', response: 'built'};
                  }
                  return {
                    conversationId: 'a52',
                    response: 'Regressed\n<!-- MORPHOGEM_AUDIT_JSON {"shapeScore":8,"shapePass":true,"rejectedViews":[]} -->',
                  };
                },
              });
              await swR52.work({partId: '', folder: wsR52Comp, prompt: 'seed', env: {MORPHOGEM_AGENT_RUN: runR52Comp}});

              // Test R52-P1-02: Weak-inode (`ino = 0`, frozen timestamps) compensation WITHOUT intervening edit!
              mode52 = 'weak';
              const origAsyncLs52 = fs.lstat.bind(fs);
              const origSyncLs52 = fsSyncMod.lstatSync.bind(fsSyncMod);
              const fixedWeakTs = 1700000123000;
              const draftBuild52 = path.join(wsR52Comp, 'build.py');
              const mWeakAsync52 = t.mock.method(fs, 'lstat', async (target, ...rest) => {
                const st = await origAsyncLs52(target, ...rest);
                if (typeof target === 'string' && path.dirname(target) === wsR52Comp &&
                    (target === draftBuild52 || path.basename(target).startsWith('.tmp-')) && st.isFile()) {
                  return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
                    ino: 0, mtimeMs: fixedWeakTs, ctimeMs: fixedWeakTs, birthtimeMs: fixedWeakTs,
                  });
                }
                return st;
              });
              fsSyncMod.lstatSync = (p, ...r) => {
                const st = origSyncLs52(p, ...r);
                if (p === draftBuild52 && st.isFile()) {
                  return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
                    ino: 0, mtimeMs: fixedWeakTs, ctimeMs: fixedWeakTs, birthtimeMs: fixedWeakTs,
                  });
                }
                return st;
              };
              let failWeakSelOnce = true;
              const mFailWeakSel = t.mock.method(fs, 'rename', async (src, dest, ...rest) => {
                if (failWeakSelOnce && dest === path.join(wsR52Comp, 'selected.json') &&
                    (await origReadFile(src, 'utf8')).includes(cpWBest.id)) {
                  failWeakSelOnce = false;
                  const e = new Error('EACCES: weak selected.json failed');
                  e.code = 'EACCES';
                  throw e;
                }
                return origRename(src, dest, ...rest);
              });
              let weakCompErr = null;
              try {
                await swR52.work({partId: '', folder: wsR52Comp, prompt: 'weak', env: {MORPHOGEM_AGENT_RUN: runR52Comp}});
              } catch (e) {
                weakCompErr = e;
              } finally {
                fsSyncMod.lstatSync = origSyncLs52;
                mWeakAsync52.mock.restore();
                mFailWeakSel.mock.restore();
              }
              assert.ok(weakCompErr && /weak selected\.json failed/.test(weakCompErr.message));
              assert.equal(
                await fs.readFile(draftBuild52, 'utf8'),
                '#weak-current\n',
                'Weak-inode compensation without intervening edit MUST restore #weak-current!'
              );
              assert.equal(weakCompErr.cleanupErrors, undefined, 'Clean weak-inode compensation MUST NOT report false cleanupErrors!');

              // Test R52-P1-01: On reliable-inode FS, a microtask queued during final synchronous `readFileSync`
              // CANNOT run before `fs.rename(tmp, draftBuild52)` initiates!
              mode52 = 'micro';
              let failMicroSel = false;
              let renameStartedBeforeMicrotask = false;
              let microtaskRan = false;
              const origSyncRf52 = fsSyncMod.readFileSync.bind(fsSyncMod);
              let readCountDuringComp = 0;
              fsSyncMod.readFileSync = (p, ...r) => {
                const res = origSyncRf52(p, ...r);
                if (failMicroSel && p === draftBuild52) {
                  readCountDuringComp++;
                  if (readCountDuringComp === 2) {
                    // Final synchronous verification right before `fs.rename`: queue a microtask!
                    queueMicrotask(() => { microtaskRan = true; });
                  }
                }
                return res;
              };
              const mMicroRen = t.mock.method(fs, 'rename', async (src, dest, ...rest) => {
                if (!failMicroSel && dest === path.join(wsR52Comp, 'selected.json') &&
                    (await origReadFile(src, 'utf8')).includes(cpWBest.id)) {
                  failMicroSel = true;
                  const e = new Error('EACCES: micro selected.json failed');
                  e.code = 'EACCES';
                  throw e;
                }
                if (failMicroSel && dest === draftBuild52) {
                  renameStartedBeforeMicrotask = !microtaskRan;
                }
                return origRename(src, dest, ...rest);
              });
              try {
                await assert.rejects(
                  swR52.work({partId: '', folder: wsR52Comp, prompt: 'micro', env: {MORPHOGEM_AGENT_RUN: runR52Comp}}),
                  /micro selected\.json failed/
                );
              } finally {
                fsSyncMod.readFileSync = origSyncRf52;
                mMicroRen.mock.restore();
              }
              assert.equal(renameStartedBeforeMicrotask, true, 'fs.rename MUST start synchronously before any queued microtask!');

              // 3) R52-P1-03, R52-P1-04, R52-P1-05, R52-P1-06:
              //    - P1-03: `EIO` on `view_gate.json` or `diagnostics.json` for a gate-bound audit FAILS CLOSED (`passed = false`)!
              //    - P1-04: View (`left = 40` in `advisory_details`) restored BEFORE initial audit scores `70` (`passed = false`)!
              //    - P1-05: Demotion injected mid-refresh during `priorEntries` loop re-evaluates BOTH current (`86 -> 72`)
              //      and historical (`88 -> 80`) against Rev 2 and rolls back to `80`!
              //    - P1-06: Incomplete trusted-view diagnostics (advisory entry lacking numeric score OR missing required view)
              //      fail closed (`scoringBase = null`, `passed = false`)!
              {
                // P1-03: Inject `EIO` reading `view_gate.json` and `diagnostics.json` on `cpRestoreRec` (at restored rev 3):
                await runFixturePython(pyBin51, [
                  '-B', path.join(process.cwd(), 'atomic_blender_mcp', 'agent_view_gate.py'),
                  '--refs', path.join(gate51.gateDir, 'refs-input.json'), '--out-dir', gate51.gateDir, '--part-id', 'hull51',
                ]);
                await fs.writeFile(path.join(wsR51Gate, `audit-${cpRestoreId}.json`), JSON.stringify({
                  id: cpRestoreId, stage: 'clay', partId: 'hull51', schemaVersion: 2, proofVerified: true,
                  agentScore: 90, rubric: {shape: 9, volume: 9, clean: 9}, weakest: 9,
                  demotedViews: [{view: 'top', reason: 'bad_top'}], postDemotionScore: 100,
                  claySubscores: {geometryFitPct: 96, true3dStructurePct: 94},
                  gateRevision: 2, gateTrustedHash: gateRev2.trusted_hash, committedTrustedViews: ['front'],
                }));
                for (const faultTarget of [gate51.gatePath, path.join(cpRestoreDir, 'diagnostics.json')]) {
                  const mEio = t.mock.method(fs, 'readFile', async (target, ...rest) => {
                    if (target === faultTarget) {
                      const e = new Error('EIO: simulated disk read failure');
                      e.code = 'EIO';
                      throw e;
                    }
                    return origReadFile(target, ...rest);
                  });
                  const qFault = await resolveQuality(wsR51Gate, cpRestoreRec, s90);
                  mEio.mock.restore();
                  assert.equal(qFault.corruptAudit, true, `EIO on ${path.basename(faultTarget)} MUST fail closed!`);
                  assert.equal(qFault.passed, false);
                }

                // P1-04: Checkpoint built with `details: [front=100]` (`receipt.score = 100`) and `advisory_details: [top=40]`,
                // while gate already restored `['front', 'top']` BEFORE audit -> initial audit MUST score `70` and FAIL!
                const cpRestoredPreAudit = randomUUID();
                const cpRpaDir = path.join(wsR51Gate, cpRestoredPreAudit);
                await fs.mkdir(cpRpaDir, {recursive: true});
                await fs.writeFile(path.join(cpRpaDir, 'model.fbx'), mesh);
                await fs.writeFile(path.join(cpRpaDir, 'build.py'), script);
                const rpaDiagBytes = Buffer.from(JSON.stringify({
                  score: 100, flat_extrusion_veto: false,
                  details: [{view: 'front', clay_gate_pct: 100, geometry_fit_pct: 96, true_3d_structure_pct: 94}],
                  advisory_details: [{view: 'top', clay_gate_pct: 40, geometry_fit_pct: 55, true_3d_structure_pct: 60}],
                }), 'utf8');
                await fs.writeFile(path.join(cpRpaDir, 'diagnostics.json'), rpaDiagBytes);
                const rpaFp = hash(cpRestoredPreAudit);
                const rpaRec = {
                  id: cpRestoredPreAudit, stage: 'clay', partId: 'hull51', partName: 'Hull 51', parent: pv51G.id, viewId: pv51G.id,
                  faces: 6, sha256: hash(mesh), fingerprint: rpaFp, resources: {'build.py': hash(script)},
                  evidenceHashes: {'diagnostics.json': hash(rpaDiagBytes)}, qualityProtocol: 2, score: 100,
                  createdBy: run51G, createdAt: new Date().toISOString(),
                };
                await fs.writeFile(path.join(cpRpaDir, 'receipt.json'), JSON.stringify(rpaRec));
                const swPreRestored = createStudioWorkers({
                  dir: wsR51Gate, locale: 'en', assertCurrent() {}, log() {},
                  invoke: async ({env}) => {
                    if (env.MORPHOGEM_AGENT_ROLE === 'builder') {
                      await atomicWrite(path.join(wsR51Gate, 'build.py'), script);
                      await atomicWrite(path.join(wsR51Gate, 'selected.json'), JSON.stringify({
                        id: cpRestoredPreAudit, run: run51G, stage: 'clay', partId: 'hull51', partName: 'Hull 51', viewId: pv51G.id, fingerprint: rpaFp,
                      }));
                      return {conversationId: 'crpa', response: 'built'};
                    }
                    return {
                      conversationId: 'arpa',
                      response: 'Top weak\n<!-- MORPHOGEM_AUDIT_JSON {"shapeScore":9,"shapePass":true,"rejectedViews":[]} -->',
                    };
                  },
                });
                await swPreRestored.work({partId: 'hull51', folder: wsR51Gate, prompt: 'rpa', env: {MORPHOGEM_AGENT_RUN: run51G}});
                const audRpa = JSON.parse(await fs.readFile(path.join(wsR51Gate, `audit-${cpRestoredPreAudit}.json`), 'utf8'));
                assert.equal(audRpa.reconciledScriptScore, 70, 'Initial audit MUST include restored advisory view top=40 -> 70!');
                assert.equal(audRpa.passed, false);
                const qRpaResolved = await resolveQuality(wsR51Gate, rpaRec, s90);
                assert.equal(qRpaResolved.scoringBase, 70);
                assert.equal(qRpaResolved.passed, false);

                // P1-06: Incomplete trusted-view diagnostics (restored advisory without numeric score OR missing `top`) -> `scoringBase = null, passed = false`!
                for (const incompleteDiag of [
                  {score: 100, details: [{view: 'front', clay_gate_pct: 100}], advisory_details: [{view: 'top', metrics: {}}]},
                  {score: 100, details: [{view: 'front', clay_gate_pct: 100}, {view: 'left', clay_gate_pct: 95}]},
                ]) {
                  const incId = randomUUID();
                  const incDir = path.join(wsR51Gate, incId);
                  await fs.mkdir(incDir, {recursive: true});
                  await fs.writeFile(path.join(incDir, 'model.fbx'), mesh);
                  await fs.writeFile(path.join(incDir, 'build.py'), script);
                  const incBytes = Buffer.from(JSON.stringify(incompleteDiag), 'utf8');
                  await fs.writeFile(path.join(incDir, 'diagnostics.json'), incBytes);
                  const incRec = {
                    id: incId, stage: 'clay', partId: 'hull51', partName: 'Hull 51', parent: pv51G.id, viewId: pv51G.id,
                    faces: 6, sha256: hash(mesh), fingerprint: hash(incId), resources: {'build.py': hash(script)},
                    evidenceHashes: {'diagnostics.json': hash(incBytes)}, qualityProtocol: 2, score: 100,
                    createdBy: run51G, createdAt: new Date().toISOString(),
                  };
                  await fs.writeFile(path.join(incDir, 'receipt.json'), JSON.stringify(incRec));
                  await fs.writeFile(path.join(wsR51Gate, `audit-${incId}.json`), JSON.stringify({
                    id: incId, stage: 'clay', partId: 'hull51', schemaVersion: 2, proofVerified: true,
                    agentScore: 90, rubric: {shape: 9, volume: 9, clean: 9}, weakest: 9,
                    demotedViews: [{view: 'top', reason: 'old'}], postDemotionScore: 100,
                    gateRevision: 2, gateTrustedHash: gateRev2.trusted_hash, committedTrustedViews: ['front'],
                  }));
                  const qInc = await resolveQuality(wsR51Gate, incRec, s90);
                  assert.equal(qInc.scoringBase, null, 'Incomplete trusted-view diagnostics MUST return null scoringBase!');
                  assert.equal(qInc.passed, false);
                }

                // P1-05: Demotion injected mid-refresh during historical lineage refresh (`previousBest: 88 -> 80`,
                // `current: 86 -> 72`) MUST re-evaluate BOTH on Rev 2 and roll back to `previousBest` (`80 > 72`)!
                const wsMidDem = await tempDir(t);
                const runMid = randomUUID();
                await savePolicy(wsMidDem, runMid, s90);
                await fs.copyFile(img51, path.join(wsMidDem, 'b64.png'));
                const pvMid = await recordArtifact(wsMidDem, runMid, {
                  stage: 'part_views', partId: 'leg52', partName: 'Leg 52',
                  images: {front: 'b64.png', top: 'b64.png'},
                }, {baseDir: wsMidDem});
                const gateMid = await ensureViewGate(wsMidDem, pvMid.id, 'leg52', {front: img51, top: img51});
                const mkMidCp = async (id, parent, pyCode, frontSc, topSc) => {
                  const avg = Math.round(((frontSc + topSc) / 2) * 10) / 10;
                  const d = path.join(wsMidDem, id);
                  await fs.mkdir(d, {recursive: true});
                  await fs.writeFile(path.join(d, 'model.fbx'), mesh);
                  await fs.writeFile(path.join(d, 'build.py'), pyCode);
                  const db = Buffer.from(JSON.stringify({
                    score: avg, flat_extrusion_veto: false,
                    details: [
                      {view: 'front', clay_gate_pct: frontSc, geometry_fit_pct: 90, true_3d_structure_pct: 88},
                      {view: 'top', clay_gate_pct: topSc, geometry_fit_pct: 90, true_3d_structure_pct: 88},
                    ],
                  }), 'utf8');
                  await fs.writeFile(path.join(d, 'diagnostics.json'), db);
                  const fp = hash(id);
                  await fs.writeFile(path.join(d, 'receipt.json'), JSON.stringify({
                    id, parent, stage: 'clay', partId: 'leg52', partName: 'Leg 52', viewId: pvMid.id,
                    faces: 6, sha256: hash(mesh), fingerprint: fp, resources: {'build.py': hash(Buffer.from(pyCode, 'utf8'))},
                    evidenceHashes: {'diagnostics.json': hash(db)}, qualityProtocol: 2, score: avg,
                    createdBy: runMid, createdAt: new Date().toISOString(),
                  }));
                  return {id, fp};
                };
                // prevBest: front=80, top=96 -> Rev 1 = 88, Rev 2 (top demoted) = 80
                // curCand:  front=72, top=100 -> Rev 1 = 86, Rev 2 (top demoted) = 72
                const prevBestMid = await mkMidCp(randomUUID(), pvMid.id, '#prev-88-to-80\n', 80, 96);
                const curCandMid = await mkMidCp(randomUUID(), prevBestMid.id, '#cur-86-to-72\n', 72, 100);
                let midTurn = 0;
                const swMid = createStudioWorkers({
                  dir: wsMidDem, locale: 'en', assertCurrent() {}, log() {},
                  invoke: async ({env}) => {
                    if (env.MORPHOGEM_AGENT_ROLE === 'builder') {
                      midTurn++;
                      const cp = midTurn === 1 ? prevBestMid : curCandMid;
                      await atomicWrite(path.join(wsMidDem, 'build.py'), midTurn === 1 ? '#prev-88-to-80\n' : '#cur-86-to-72\n');
                      await atomicWrite(path.join(wsMidDem, 'selected.json'), JSON.stringify({
                        id: cp.id, run: runMid, stage: 'clay', partId: 'leg52', partName: 'Leg 52', viewId: pvMid.id, fingerprint: cp.fp,
                      }));
                      return {conversationId: 'cmid', response: 'built'};
                    }
                    return {
                      conversationId: 'amid',
                      response: 'Ok\n<!-- MORPHOGEM_AUDIT_JSON {"shapeScore":8,"shapePass":true,"rejectedViews":[]} -->',
                    };
                  },
                });
                await swMid.work({partId: 'leg52', folder: wsMidDem, prompt: 'm1', env: {MORPHOGEM_AGENT_RUN: runMid}});
                // Inject a `top` demotion right when `prevBestMid/receipt.json` is read during Turn 2's `priorEntries` refresh!
                const origGateMidObj = JSON.parse(await fs.readFile(gateMid.gatePath, 'utf8'));
                const frontMidDigest = hash(await fs.readFile(origGateMidObj.views.front.aligned_path));
                const topMidDigest = hash(await fs.readFile(origGateMidObj.views.top.aligned_path));
                const demMidTrustedHash = hash(Buffer.from(JSON.stringify([
                  ['front', 'trusted', 'trusted', frontMidDigest],
                  ['top', 'rejected', 'rejected', topMidDigest],
                ]), 'utf8'));
                const demMidJson = JSON.stringify({
                  ...origGateMidObj,
                  gate_revision: 2,
                  trusted_hash: demMidTrustedHash,
                  trusted_geometry_views: ['front'],
                  trusted_projection_views: ['front'],
                  views: {
                    front: {...origGateMidObj.views.front, geometry: 'trusted', projection: 'trusted'},
                    top: {...origGateMidObj.views.top, geometry: 'rejected', projection: 'rejected', reason: 'injected_mid_refresh'},
                  },
                });
                let injectedMidRefresh = false;
                const prevReceiptFile = path.join(wsMidDem, prevBestMid.id, 'receipt.json');
                const mInjectMid = t.mock.method(fs, 'readFile', async (target, ...rest) => {
                  if (!injectedMidRefresh && target === prevReceiptFile) {
                    injectedMidRefresh = true;
                    await origWriteFile(gateMid.gatePath, demMidJson);
                  }
                  return origReadFile(target, ...rest);
                });
                const midTurn2Res = await swMid.work({partId: 'leg52', folder: wsMidDem, prompt: 'm2', env: {MORPHOGEM_AGENT_RUN: runMid}});
                mInjectMid.mock.restore();
                assert.equal(injectedMidRefresh, true);
                assert.equal(midTurn2Res.rolledBack, true, 'Both candidates at Rev 2 (80 vs 72) MUST roll back to prevBest (80)!');
                assert.equal(JSON.parse(await fs.readFile(path.join(wsMidDem, 'selected.json'), 'utf8')).id, prevBestMid.id);
              }

              // 4) R52-P2-01 & R52-P2-02:
              //    - P2-01: Python `agent_diagnostics.py` rejects trusted view with omitted/null/empty `aligned_path` or missing view record!
              //    - P2-02: Python `agent_view_gate.py` rejects explicit `"gate_revision": null` without resetting revision!
              await runFixturePython(pyBin51, [
                '-c',
                [
                  'import json, sys, tempfile; from pathlib import Path',
                  'sys.path.insert(0, str(Path.cwd() / "atomic_blender_mcp"))',
                  'import agent_diagnostics as ad, agent_view_gate as avg',
                  'd = Path(tempfile.mkdtemp())',
                  'img = Path(sys.argv[1])',
                  'for bad_gate in [',
                  '  {"trusted_geometry_views": ["front"], "views": {"front": {"geometry": "trusted"}}},',
                  '  {"trusted_geometry_views": ["front"], "views": {"front": {"geometry": "trusted", "aligned_path": None}}},',
                  '  {"trusted_geometry_views": ["front"], "views": {"front": {"geometry": "trusted", "aligned_path": "  "}}},',
                  '  {"trusted_geometry_views": ["front"], "views": {}},',
                  ']:',
                  '  ok = False',
                  '  try: ad.diagnose({"front": str(img)}, {"front": str(img)}, "clay", d, view_gate=bad_gate)',
                  '  except ValueError: ok = True',
                  '  assert ok, f"Expected ValueError for {bad_gate}"',
                  'gf = d / "view_gate.json"',
                  'gf.write_text(json.dumps({"gate_revision": None, "views": {}}), encoding="utf8")',
                  'ok_null = False',
                  'try: avg._save(gf, {"views": {}, "repair_views": []})',
                  'except ValueError: ok_null = True',
                  'assert ok_null, "Explicit null gate_revision MUST raise ValueError"',
                  'assert json.loads(gf.read_text(encoding="utf8"))["gate_revision"] is None',
                ].join('\n'),
                imgComb,
              ]);

              // Round 53 closure regressions (`P1-01`..`P1-07` & `P2-01`):
              {
                const {readVerifiedCommitStamp} = await import('../server/server-blender.mjs');

                // 1) R53-P1-01 & R53-P2-01:
                //    - `{ok: false}` verdict in `atomicWriteUnlocked` MUST abort replacement (never treated as truthy!)
                //      and roll back the prepared commit stamp!
                //    - Exceptions from `verifyBeforeRename` (`EIO`) and `fs.rename` (`EACCES`) on weak-inode filesystems
                //      MUST roll back the prepared commit stamp (both with an existing prior stamp AND without any prior stamp)!
                const wsR53Stamp = await tempDir(t);
                const origAsyncLs53 = fs.lstat.bind(fs);
                const origSyncLs53 = fsSyncMod.lstatSync.bind(fsSyncMod);
                const fixedTs53 = 1700000456000;
                const mWeak53 = t.mock.method(fs, 'lstat', async (target, ...rest) => {
                  const st = await origAsyncLs53(target, ...rest);
                  if (typeof target === 'string' && path.dirname(target) === wsR53Stamp &&
                      !path.basename(target).startsWith('.cstamp-') && !path.basename(target).startsWith('.lock-') &&
                      st.isFile()) {
                    return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
                      ino: 0, mtimeMs: fixedTs53, ctimeMs: fixedTs53, birthtimeMs: fixedTs53,
                    });
                  }
                  return st;
                });
                try {
                  // (a) No prior stamp (`brandNewFile`): `verifyBeforeRename` throws `EIO` after stamp prepared -> stamp rolled back to `''`!
                  const brandNewWeak = path.join(wsR53Stamp, 'brand-new-weak53.json');
                  await assert.rejects(
                    withFileWriteLock(brandNewWeak, () => atomicWriteUnlocked(brandNewWeak, Buffer.from('{"a":1}'), {
                      verifyBeforeRename: ({phase}) => {
                        if (phase === 'pre_rename') {
                          const e = new Error('EIO: verifier threw after stamp prep');
                          e.code = 'EIO';
                          throw e;
                        }
                        return true;
                      },
                    })),
                    /verifier threw after stamp prep/
                  );
                  assert.equal(await readVerifiedCommitStamp(brandNewWeak), '', 'Prepared stamp without prior stamp MUST clean up to empty!');
                  assert.equal(await origAsyncLs53(brandNewWeak).then(() => true, () => false), false);

                  // (b) Existing prior stamp `T1`: `{ok: false}`, `verifyBeforeRename` throwing `EIO`, and `fs.rename` throwing `EACCES`
                  //     ALL preserve `{"seed":1}` AND preserve original stamp `T1`!
                  const existingWeak = path.join(wsR53Stamp, 'existing-weak53.json');
                  await atomicWrite(existingWeak, '{"seed":1}');
                  const stampT1 = await readVerifiedCommitStamp(existingWeak);
                  assert.match(stampT1, /^[a-f0-9-]{36}$/i);

                  // `{ok: false}` negative object verdict:
                  const negObjRes = await withFileWriteLock(existingWeak, () => atomicWriteUnlocked(existingWeak, Buffer.from('{"bad":2}'), {
                    verifyBeforeRename: ({phase}) => (phase === 'pre_rename' ? {ok: false} : {ok: true}),
                  }));
                  assert.equal(negObjRes.committed, false, '{ok: false} object verdict MUST NOT commit!');
                  assert.equal(await fs.readFile(existingWeak, 'utf8'), '{"seed":1}');
                  assert.equal(await readVerifiedCommitStamp(existingWeak), stampT1);

                  // `fs.rename` throwing `EACCES`:
                  let failRen53 = true;
                  const mFailRen53 = t.mock.method(fs, 'rename', async (src, dst, ...rest) => {
                    if (failRen53 && dst === existingWeak) {
                      failRen53 = false;
                      const e = new Error('EACCES: weak rename denied');
                      e.code = 'EACCES';
                      throw e;
                    }
                    return origRename(src, dst, ...rest);
                  });
                  await assert.rejects(atomicWrite(existingWeak, '{"bad":3}'), /weak rename denied/);
                  mFailRen53.mock.restore();
                  assert.equal(await fs.readFile(existingWeak, 'utf8'), '{"seed":1}');
                  assert.equal(await readVerifiedCommitStamp(existingWeak), stampT1, 'Failed fs.rename MUST restore previous commit stamp T1!');
                } finally {
                  mWeak53.mock.restore();
                }

                // (c) End-to-end `createStudioWorkers` weak-inode compensation with stamp read failure + manual edit (`R53-P1-01`)
                //     AND weak-inode unlink compensation with synchronous `finalSyncCheck` before `fs.unlink` (`R53-P1-02`):
                const wsSw53 = await tempDir(t);
                const runSw53 = randomUUID();
                await savePolicy(wsSw53, runSw53, s90);
                const mkSw53 = async (id, parent, pyCode, sc) => {
                  const d = path.join(wsSw53, id);
                  await fs.mkdir(d, {recursive: true});
                  await fs.writeFile(path.join(d, 'model.fbx'), mesh);
                  await fs.writeFile(path.join(d, 'build.py'), pyCode);
                  const fp = hash(id);
                  await fs.writeFile(path.join(d, 'receipt.json'), JSON.stringify({
                    id, parent, stage: 'clay', partId: '', faces: 6, sha256: hash(mesh), fingerprint: fp,
                    resources: {'build.py': hash(Buffer.from(pyCode, 'utf8'))}, score: sc,
                    createdBy: runSw53, createdAt: new Date().toISOString(),
                  }));
                  return {id, fp};
                };
                const cpBest53 = await mkSw53(randomUUID(), null, '#best53\n', 89);
                const cpReg53A = await mkSw53(randomUUID(), cpBest53.id, '#reg53a\n', 70);
                const cpReg53B = await mkSw53(randomUUID(), cpBest53.id, '#reg53b\n', 68);
                let step53 = 0;
                const sw53 = createStudioWorkers({
                  dir: wsSw53, locale: 'en', assertCurrent() {}, log() {},
                  invoke: async ({env}) => {
                    if (env.MORPHOGEM_AGENT_ROLE === 'builder') {
                      step53++;
                      const cp = step53 === 1 ? cpBest53 : (step53 === 2 ? cpReg53A : cpReg53B);
                      if (step53 <= 2) {
                        await atomicWrite(path.join(wsSw53, 'build.py'), step53 === 1 ? '#best53\n' : '#reg53a\n');
                      } else {
                        // Step 3: `build.py` does NOT exist on disk when builder finishes -> tests unlink compensation (`R53-P1-02`)!
                        await fs.rm(path.join(wsSw53, 'build.py'), {force: true});
                      }
                      await atomicWrite(path.join(wsSw53, 'selected.json'), JSON.stringify({
                        id: cp.id, run: runSw53, stage: 'clay', fingerprint: cp.fp,
                      }));
                      return {conversationId: 'c53', response: 'built'};
                    }
                    return {
                      conversationId: 'a53',
                      response: 'Regressed\n<!-- MORPHOGEM_AUDIT_JSON {"shapeScore":8,"shapePass":true,"rejectedViews":[]} -->',
                    };
                  },
                });
                await sw53.work({partId: '', folder: wsSw53, prompt: '1', env: {MORPHOGEM_AGENT_RUN: runSw53}});

                const draftPy53 = path.join(wsSw53, 'build.py');
                const stampDirPy53 = path.join(wsSw53, '.cstamp-build.py.tok');
                const mWeakSw53 = t.mock.method(fs, 'lstat', async (target, ...rest) => {
                  const st = await origAsyncLs53(target, ...rest);
                  if (typeof target === 'string' && path.dirname(target) === wsSw53 &&
                      (target === draftPy53 || path.basename(target).startsWith('.tmp-')) && st.isFile()) {
                    return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
                      ino: 0, mtimeMs: fixedTs53, ctimeMs: fixedTs53, birthtimeMs: fixedTs53,
                    });
                  }
                  return st;
                });
                fsSyncMod.lstatSync = (p, ...r) => {
                  const st = origSyncLs53(p, ...r);
                  if (p === draftPy53 && st.isFile()) {
                    return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
                      ino: 0, mtimeMs: fixedTs53, ctimeMs: fixedTs53, birthtimeMs: fixedTs53,
                    });
                  }
                  return st;
                };
                let failSel53A = false;
                let injectedStampFail53 = false;
                const origReaddir53 = fs.readdir.bind(fs);
                const mRen53A = t.mock.method(fs, 'rename', async (src, dst, ...rest) => {
                  if (!failSel53A && dst === path.join(wsSw53, 'selected.json') &&
                      (await origReadFile(src, 'utf8')).includes(cpBest53.id)) {
                    failSel53A = true;
                    const e = new Error('EACCES: sel53A failed');
                    e.code = 'EACCES';
                    throw e;
                  }
                  return origRename(src, dst, ...rest);
                });
                let stampReadsAfterSelFail = 0;
                const mRd53A = t.mock.method(fs, 'readdir', async (target, ...rest) => {
                  if (failSel53A && target === stampDirPy53) {
                    stampReadsAfterSelFail++;
                    // #1 readOptionalFileSnapshot, #2 initial matchesRestoredScriptCommit, #3 pre_stamp,
                    // #4 writeVerifiedCommitStamp, #5 final pre_rename readVerifiedCommitStamp -> fail #5 (`{ok: false}`)!
                    if (stampReadsAfterSelFail === 5 && !injectedStampFail53) {
                      injectedStampFail53 = true;
                      await origWriteFile(draftPy53, '#manual edit on {ok:false}\n');
                      const e = new Error('EIO: final stamp read failed');
                      e.code = 'EIO';
                      throw e;
                    }
                  }
                  return origReaddir53(target, ...rest);
                });
                let err53A = null;
                try {
                  await sw53.work({partId: '', folder: wsSw53, prompt: '2', env: {MORPHOGEM_AGENT_RUN: runSw53}});
                } catch (e) {
                  err53A = e;
                } finally {
                  mRd53A.mock.restore();
                  mRen53A.mock.restore();
                }
                assert.equal(injectedStampFail53, true);
                assert.equal(
                  await fs.readFile(draftPy53, 'utf8'),
                  '#manual edit on {ok:false}\n',
                  'Negative {ok: false} verdict MUST preserve manual edit!'
                );
                assert.ok(
                  Array.isArray(err53A?.cleanupErrors) &&
                  err53A.cleanupErrors.some(e => /Preserved intervening modification/.test(e.message))
                );

                // R53-P1-02: Weak-inode unlink compensation runs `finalSyncCheck` synchronously right before `fs.unlink`!
                let failSel53B = false;
                let unlinkStartedBeforeMicro = false;
                let microQueuedInUnlinkRan = false;
                const origRfSync53 = fsSyncMod.readFileSync.bind(fsSyncMod);
                let syncReads53B = 0;
                fsSyncMod.readFileSync = (p, ...r) => {
                  const res = origRfSync53(p, ...r);
                  if (failSel53B && p === draftPy53) {
                    syncReads53B++;
                    if (syncReads53B === 2) {
                      queueMicrotask(() => { microQueuedInUnlinkRan = true; });
                    }
                  }
                  return res;
                };
                const mRen53B = t.mock.method(fs, 'rename', async (src, dst, ...rest) => {
                  if (!failSel53B && dst === path.join(wsSw53, 'selected.json') &&
                      (await origReadFile(src, 'utf8')).includes(cpBest53.id)) {
                    failSel53B = true;
                    const e = new Error('EACCES: sel53B failed');
                    e.code = 'EACCES';
                    throw e;
                  }
                  return origRename(src, dst, ...rest);
                });
                const mUnlink53B = t.mock.method(fs, 'unlink', async (target, ...rest) => {
                  if (failSel53B && target === draftPy53) {
                    unlinkStartedBeforeMicro = !microQueuedInUnlinkRan;
                  }
                  return origUnlink(target, ...rest);
                });
                try {
                  await assert.rejects(
                    sw53.work({partId: '', folder: wsSw53, prompt: '3', env: {MORPHOGEM_AGENT_RUN: runSw53}}),
                    /sel53B failed/
                  );
                } finally {
                  fsSyncMod.readFileSync = origRfSync53;
                  fsSyncMod.lstatSync = origSyncLs53;
                  mWeakSw53.mock.restore();
                  mRen53B.mock.restore();
                  mUnlink53B.mock.restore();
                }
                assert.equal(unlinkStartedBeforeMicro, true, 'Weak-inode fs.unlink MUST start synchronously before queued microtask!');

                // 2) R53-P1-03: `selected.json` modified to a third valid checkpoint during historical lineage refresh
                //    MUST be preserved (never overwritten with historical best)!
                {
                  const wsSelRace = await tempDir(t);
                  const runSelRace = randomUUID();
                  await savePolicy(wsSelRace, runSelRace, s90);
                  const mkSelCp = async (id, parent, pyCode, sc) => {
                    const d = path.join(wsSelRace, id);
                    await fs.mkdir(d, {recursive: true});
                    await fs.writeFile(path.join(d, 'model.fbx'), mesh);
                    await fs.writeFile(path.join(d, 'build.py'), pyCode);
                    const fp = hash(id);
                    await fs.writeFile(path.join(d, 'receipt.json'), JSON.stringify({
                      id, parent, stage: 'clay', partId: '', faces: 6, sha256: hash(mesh), fingerprint: fp,
                      resources: {'build.py': hash(Buffer.from(pyCode, 'utf8'))}, score: sc,
                      createdBy: runSelRace, createdAt: new Date().toISOString(),
                    }));
                    return {id, fp};
                  };
                  const cpSel1 = await mkSelCp(randomUUID(), null, '#sel-best\n', 88);
                  const cpSel2 = await mkSelCp(randomUUID(), cpSel1.id, '#sel-reg\n', 71);
                  const cpSel3 = await mkSelCp(randomUUID(), cpSel1.id, '#sel-third\n', 93);
                  let selStep = 0;
                  const swSelRace = createStudioWorkers({
                    dir: wsSelRace, locale: 'en', assertCurrent() {}, log() {},
                    invoke: async ({env}) => {
                      if (env.MORPHOGEM_AGENT_ROLE === 'builder') {
                        selStep++;
                        const cp = selStep === 1 ? cpSel1 : cpSel2;
                        await atomicWrite(path.join(wsSelRace, 'build.py'), selStep === 1 ? '#sel-best\n' : '#sel-reg\n');
                        await atomicWrite(path.join(wsSelRace, 'selected.json'), JSON.stringify({
                          id: cp.id, run: runSelRace, stage: 'clay', fingerprint: cp.fp,
                        }));
                        return {conversationId: 'csel', response: 'built'};
                      }
                      return {
                        conversationId: 'asel',
                        response: 'Regressed\n<!-- MORPHOGEM_AUDIT_JSON {"shapeScore":8,"shapePass":true,"rejectedViews":[]} -->',
                      };
                    },
                  });
                  await swSelRace.work({partId: '', folder: wsSelRace, prompt: '1', env: {MORPHOGEM_AGENT_RUN: runSelRace}});
                  let mutatedSelDuringRefresh = false;
                  const cpSel1ReceiptPath = path.join(wsSelRace, cpSel1.id, 'receipt.json');
                  const mSelDuringRefresh = t.mock.method(fs, 'readFile', async (target, ...rest) => {
                    if (!mutatedSelDuringRefresh && target === cpSel1ReceiptPath) {
                      mutatedSelDuringRefresh = true;
                      await origWriteFile(
                        path.join(wsSelRace, 'selected.json'),
                        JSON.stringify({id: cpSel3.id, run: runSelRace, stage: 'clay', fingerprint: cpSel3.fp})
                      );
                    }
                    return origReadFile(target, ...rest);
                  });
                  await assert.rejects(
                    swSelRace.work({partId: '', folder: wsSelRace, prompt: '2', env: {MORPHOGEM_AGENT_RUN: runSelRace}}),
                    /Checkpoint changed during audit/
                  );
                  mSelDuringRefresh.mock.restore();
                  assert.equal(mutatedSelDuringRefresh, true);
                  assert.equal(
                    JSON.parse(await fs.readFile(path.join(wsSelRace, 'selected.json'), 'utf8')).id,
                    cpSel3.id,
                    'Intervening selection change during historical refresh MUST NOT be overwritten!'
                  );
                }

                // 3) R53-P1-04, R53-P1-05, R53-P1-06, R53-P1-07:
                {
                  const wsR53Gate = await tempDir(t);
                  const runR53G = randomUUID();
                  await savePolicy(wsR53Gate, runR53G, s90);
                  await fs.copyFile(img51, path.join(wsR53Gate, 'b64.png'));
                  const pv53 = await recordArtifact(wsR53Gate, runR53G, {
                    stage: 'part_views', partId: 'pod53', partName: 'Pod 53',
                    images: {front: 'b64.png', left: 'b64.png'},
                  }, {baseDir: wsR53Gate});
                  const gate53 = await ensureViewGate(wsR53Gate, pv53.id, 'pod53', {front: img51, left: img51});
                  assert.equal(gate53.gate_revision, 1);

                  // R53-P1-04: Transient `diagnostics.json` read failure after `checkpoint()` during initial audit
                  // MUST fail closed (`corruptAudit: true, passed: false`, never persisting `100, passed`)!
                  const cpDiagFailId = randomUUID();
                  const cpDiagFailDir = path.join(wsR53Gate, cpDiagFailId);
                  await fs.mkdir(cpDiagFailDir, {recursive: true});
                  await fs.writeFile(path.join(cpDiagFailDir, 'model.fbx'), mesh);
                  await fs.writeFile(path.join(cpDiagFailDir, 'build.py'), script);
                  const diagFailBytes = Buffer.from(JSON.stringify({
                    score: 100, flat_extrusion_veto: false,
                    details: [{view: 'front', clay_gate_pct: 100}],
                    advisory_details: [{view: 'left', clay_gate_pct: 40}],
                    gate_binding: {gate_revision: 1, trusted_hash: gate53.trusted_hash},
                  }), 'utf8');
                  const diagFailFile = path.join(cpDiagFailDir, 'diagnostics.json');
                  await fs.writeFile(diagFailFile, diagFailBytes);
                  const dfFp = hash(cpDiagFailId);
                  const dfRec = {
                    id: cpDiagFailId, stage: 'clay', partId: 'pod53', partName: 'Pod 53', parent: pv53.id, viewId: pv53.id,
                    faces: 6, sha256: hash(mesh), fingerprint: dfFp, resources: {'build.py': hash(script)},
                    evidenceHashes: {'diagnostics.json': hash(diagFailBytes)}, qualityProtocol: 2, score: 100,
                    createdBy: runR53G, createdAt: new Date().toISOString(),
                  };
                  await fs.writeFile(path.join(cpDiagFailDir, 'receipt.json'), JSON.stringify(dfRec));
                  let diagReads53 = 0;
                  const mDiagTransientFail = t.mock.method(fs, 'readFile', async (target, ...rest) => {
                    if (target === diagFailFile) {
                      diagReads53++;
                      // Read #1 is `checkpoint()`; Read #2 is `verifyRootCheckpointFiles()` -> fail Read #2!
                      if (diagReads53 === 2) {
                        const e = new Error('EIO: transient diagnostics read failure');
                        e.code = 'EIO';
                        throw e;
                      }
                    }
                    return origReadFile(target, ...rest);
                  });
                  const swDiagFail = createStudioWorkers({
                    dir: wsR53Gate, locale: 'en', assertCurrent() {}, log() {},
                    invoke: async ({env}) => {
                      if (env.MORPHOGEM_AGENT_ROLE === 'builder') {
                        await atomicWrite(path.join(wsR53Gate, 'build.py'), script);
                        await atomicWrite(path.join(wsR53Gate, 'selected.json'), JSON.stringify({
                          id: cpDiagFailId, run: runR53G, stage: 'clay', partId: 'pod53', partName: 'Pod 53', viewId: pv53.id, fingerprint: dfFp,
                        }));
                        return {conversationId: 'cdf', response: 'built'};
                      }
                      return {
                        conversationId: 'adf',
                        response: 'Ok\n<!-- MORPHOGEM_AUDIT_JSON {"shapeScore":9,"shapePass":true,"rejectedViews":[]} -->',
                      };
                    },
                  });
                  await swDiagFail.work({partId: 'pod53', folder: wsR53Gate, prompt: 'df', env: {MORPHOGEM_AGENT_RUN: runR53G}});
                  mDiagTransientFail.mock.restore();
                  const audDf = JSON.parse(await fs.readFile(path.join(wsR53Gate, `audit-${cpDiagFailId}.json`), 'utf8'));
                  assert.equal(audDf.corruptAudit, true, 'Unavailable hashed diagnostics.json during initial audit MUST fail closed!');
                  assert.equal(audDf.passed, false);
                  assert.equal((await resolveQuality(wsR53Gate, dfRec, s90)).passed, false);

                  // R53-P1-05(a): Single-shot `EIO` on first `view_gate.json` read during audit requesting `rejectedViews: [{view: 'front'}]`
                  // (`front=100, left=84`) retries, applies the demotion, and persists `84, passed: false` (NOT `92, passed: true`)!
                  const cpDemEioId = randomUUID();
                  const cpDemEioDir = path.join(wsR53Gate, cpDemEioId);
                  await fs.mkdir(cpDemEioDir, {recursive: true});
                  await fs.writeFile(path.join(cpDemEioDir, 'model.fbx'), mesh);
                  await fs.writeFile(path.join(cpDemEioDir, 'build.py'), script);
                  const demEioDiagBytes = Buffer.from(JSON.stringify({
                    score: 92, flat_extrusion_veto: false,
                    details: [
                      {view: 'front', clay_gate_pct: 100, geometry_fit_pct: 95, true_3d_structure_pct: 92},
                      {view: 'left', clay_gate_pct: 84, geometry_fit_pct: 88, true_3d_structure_pct: 86},
                    ],
                  }), 'utf8');
                  await fs.writeFile(path.join(cpDemEioDir, 'diagnostics.json'), demEioDiagBytes);
                  const demEioFp = hash(cpDemEioId);
                  await fs.writeFile(path.join(cpDemEioDir, 'receipt.json'), JSON.stringify({
                    id: cpDemEioId, stage: 'clay', partId: 'pod53', partName: 'Pod 53', parent: pv53.id, viewId: pv53.id,
                    faces: 6, sha256: hash(mesh), fingerprint: demEioFp, resources: {'build.py': hash(script)},
                    evidenceHashes: {'diagnostics.json': hash(demEioDiagBytes)}, qualityProtocol: 2, score: 92,
                    createdBy: runR53G, createdAt: new Date().toISOString(),
                  }));
                  let failFirstGateRead53 = true;
                  const mGateEioOnce = t.mock.method(fs, 'readFile', async (target, ...rest) => {
                    if (failFirstGateRead53 && target === gate53.gatePath) {
                      failFirstGateRead53 = false;
                      const e = new Error('EIO: transient first gate read error');
                      e.code = 'EIO';
                      throw e;
                    }
                    return origReadFile(target, ...rest);
                  });
                  const swDemEio = createStudioWorkers({
                    dir: wsR53Gate, locale: 'en', assertCurrent() {}, log() {},
                    invoke: async ({env}) => {
                      if (env.MORPHOGEM_AGENT_ROLE === 'builder') {
                        await atomicWrite(path.join(wsR53Gate, 'build.py'), script);
                        await atomicWrite(path.join(wsR53Gate, 'selected.json'), JSON.stringify({
                          id: cpDemEioId, run: runR53G, stage: 'clay', partId: 'pod53', partName: 'Pod 53', viewId: pv53.id, fingerprint: demEioFp,
                        }));
                        return {conversationId: 'cde', response: 'built'};
                      }
                      return {
                        conversationId: 'ade',
                        response: 'Front bad\n<!-- MORPHOGEM_AUDIT_JSON {"shapeScore":9,"shapePass":true,"rejectedViews":[{"view":"front","reason":"front_bad"}]} -->',
                      };
                    },
                  });
                  await swDemEio.work({partId: 'pod53', folder: wsR53Gate, prompt: 'de', env: {MORPHOGEM_AGENT_RUN: runR53G}});
                  mGateEioOnce.mock.restore();
                  assert.equal(failFirstGateRead53, false);
                  const audDemEio = JSON.parse(await fs.readFile(path.join(wsR53Gate, `audit-${cpDemEioId}.json`), 'utf8'));
                  assert.equal(audDemEio.postDemotionScore, 84, 'Transient gate EIO MUST retry and apply front demotion -> 84!');
                  assert.equal(audDemEio.passed, false);

                  // R53-P1-06: Existing audit record without `gateReconcileVersion: 2` at matching `(gateRevision, gateTrustedHash)`
                  // MUST NOT take the shortcut when `advisory_details` has restored `front=40` (`[front=40, left=100]` -> `70, failed`)!
                  await runFixturePython(pyBin51, [
                    '-B', path.join(process.cwd(), 'atomic_blender_mcp', 'agent_view_gate.py'),
                    '--refs', path.join(gate53.gateDir, 'refs-input.json'), '--out-dir', gate53.gateDir, '--part-id', 'pod53',
                  ]);
                  const restoredGate53 = JSON.parse(await fs.readFile(gate53.gatePath, 'utf8'));
                  const cpOldBoundId = randomUUID();
                  const cpOldBoundDir = path.join(wsR53Gate, cpOldBoundId);
                  await fs.mkdir(cpOldBoundDir, {recursive: true});
                  await fs.writeFile(path.join(cpOldBoundDir, 'model.fbx'), mesh);
                  await fs.writeFile(path.join(cpOldBoundDir, 'build.py'), script);
                  const oldBoundDiagBytes = Buffer.from(JSON.stringify({
                    score: 100, flat_extrusion_veto: false,
                    details: [{view: 'left', clay_gate_pct: 100, geometry_fit_pct: 95, true_3d_structure_pct: 92}],
                    advisory_details: [{view: 'front', clay_gate_pct: 40, geometry_fit_pct: 55, true_3d_structure_pct: 60}],
                    gate_binding: {gate_revision: restoredGate53.gate_revision, trusted_hash: restoredGate53.trusted_hash},
                  }), 'utf8');
                  await fs.writeFile(path.join(cpOldBoundDir, 'diagnostics.json'), oldBoundDiagBytes);
                  const oldBoundRec = {
                    id: cpOldBoundId, stage: 'clay', partId: 'pod53', partName: 'Pod 53', parent: pv53.id, viewId: pv53.id,
                    faces: 6, sha256: hash(mesh), fingerprint: hash(cpOldBoundId), resources: {'build.py': hash(script)},
                    evidenceHashes: {'diagnostics.json': hash(oldBoundDiagBytes)}, qualityProtocol: 2, score: 100,
                    createdBy: runR53G, createdAt: new Date().toISOString(),
                  };
                  await fs.writeFile(path.join(cpOldBoundDir, 'receipt.json'), JSON.stringify(oldBoundRec));
                  // Write an unversioned pre-R53 audit claiming matching `gateRevision` & `gateTrustedHash` without `reconciledScriptScore`:
                  await fs.writeFile(path.join(wsR53Gate, `audit-${cpOldBoundId}.json`), JSON.stringify({
                    id: cpOldBoundId, stage: 'clay', partId: 'pod53', schemaVersion: 2, proofVerified: true,
                    agentScore: 90, rubric: {shape: 9, volume: 9, clean: 9}, weakest: 9,
                    gateRevision: restoredGate53.gate_revision,
                    gateTrustedHash: restoredGate53.trusted_hash,
                    committedTrustedViews: ['front', 'left'],
                  }));
                  const qOldBound = await resolveQuality(wsR53Gate, oldBoundRec, s90);
                  assert.equal(qOldBound.scoringBase, 70, 'Unversioned audit MUST bypass shortcut and reconcile to 70!');
                  assert.equal(qOldBound.fusedScore, 76);
                  assert.equal(qOldBound.passed, false);

                  // R53-P1-07: Malformed `view_gate.json` schemas MUST fail closed (`corruptAudit: true, passed: false`)!
                  for (const badGate53 of [
                    {...restoredGate53, trusted_geometry_views: ['left', 'invalid']},
                    {...restoredGate53, trusted_geometry_views: ['left', null]},
                    {...restoredGate53, gate_revision: null},
                  ]) {
                    await fs.writeFile(gate53.gatePath, JSON.stringify(badGate53));
                    const qBadGate = await resolveQuality(wsR53Gate, oldBoundRec, s90);
                    assert.equal(qBadGate.corruptAudit, true, `Malformed gate ${JSON.stringify(badGate53.trusted_geometry_views)}/${badGate53.gate_revision} MUST fail closed!`);
                    assert.equal(qBadGate.passed, false);
                  }

                  // R53-P1-05(b): Missing `view_gate.json` when checkpoint `diagnostics.json` contains `gate_binding` MUST fail closed!
                  await fs.rm(gate53.gatePath, {force: true});
                  await fs.writeFile(path.join(wsR53Gate, `audit-${cpOldBoundId}.json`), JSON.stringify({
                    id: cpOldBoundId, stage: 'clay', partId: 'pod53', schemaVersion: 2, proofVerified: true,
                    agentScore: 90, rubric: {shape: 9, volume: 9, clean: 9}, weakest: 9,
                  }));
                  const qMissingBoundGate = await resolveQuality(wsR53Gate, oldBoundRec, s90);
                  assert.equal(qMissingBoundGate.corruptAudit, true, 'Missing view_gate.json on gate-bound diagnostics MUST fail closed!');
                  assert.equal(qMissingBoundGate.passed, false);
                }
              }
            }
          }
        }
      }
    }

    // Round 39 P2-03: Interruption immediately after initial `.lock-<base>.lck` `mkdir` (leaving ordinary empty `.lock-<base>.lck`) ->
    // subsequent independent acquisitions recover cleanly without `EISDIR`!
    const targetIntContainer = path.join(dirE, 'interrupted-container-init.json');
    const lockIntContainer = path.join(dirE, '.lock-interrupted-container-init.json.lck');
    let abortAfterLockMkdir = true;
    const mAbortContainer = t.mock.method(fs, 'mkdir', async (target, ...rest) => {
      const r = await origMkdir(target, ...rest);
      if (abortAfterLockMkdir && target === lockIntContainer) {
        abortAfterLockMkdir = false;
        const crash = new Error('Simulated termination immediately after container mkdir');
        crash.code = 'ECANCELED';
        throw crash;
      }
      return r;
    });
    await assert.rejects(atomicWrite(targetIntContainer, '{"ic":1}'), /Simulated termination/);
    mAbortContainer.mock.restore();
    assert.deepEqual(await fs.readdir(lockIntContainer), []);
    const isoCont1 = await import(`../server/server-blender.mjs?contInit1=${Date.now()}`);
    const isoCont2 = await import(`../server/server-blender.mjs?contInit2=${Date.now() + 1}`);
    await isoCont1.atomicWrite(targetIntContainer, '{"ic":2}');
    await isoCont2.atomicWrite(targetIntContainer, '{"ic":3}');
    assert.equal(await fs.readFile(targetIntContainer, 'utf8'), '{"ic":3}');

    // Round 39 P2-04:
    // 1) Weak directory inode support (`ino === 0` on ALL files AND directories!) succeeds across consecutive writes!
    // 2) Nested `.cstamp-*.tok` lock-release failure before outer `fs.rename` NEVER sets `err.committed = true` on uncommitted target write!
    const origLstatP204 = fs.lstat.bind(fs);
    const wsZeroDirIno = await tempDir(t);
    const targetZeroDir = path.join(wsZeroDirIno, 'weak-dir-ino.json');
    const infoZeroDir = await resolveLockTicketPrefix(targetZeroDir);
    const mZeroAllIno = t.mock.method(fs, 'lstat', async (target, ...rest) => {
      const st = await origLstatP204(target, ...rest);
      if (typeof target === 'string' && (target.startsWith(wsZeroDirIno) || target.startsWith(infoZeroDir.ledgerRoot))) {
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {ino: 0});
      }
      return st;
    });
    await atomicWrite(targetZeroDir, '{"z":1}');
    await atomicWrite(targetZeroDir, '{"z":2}');
    assert.equal(await fs.readFile(targetZeroDir, 'utf8'), '{"z":2}');

    const targetUncomm = path.join(wsZeroDirIno, 'uncommitted-stamp-fail.json');
    const mFailStampRel = t.mock.method(fs, 'mkdir', async (target, ...rest) => {
      if (await isFlatKind(target, wsZeroDirIno, '.cstamp-uncommitted-stamp-fail.json.tok', 'rel')) {
        const e = new Error('EBUSY: nested stamp release failed');
        e.code = 'EBUSY';
        throw e;
      }
      return origMkdir(target, ...rest);
    });
    let nestedStampErr = null;
    try {
      await atomicWrite(targetUncomm, '{"neverCommitted":true}');
    } catch (e) {
      nestedStampErr = e;
    }
    mFailStampRel.mock.restore();
    mZeroAllIno.mock.restore();
    assert.ok(nestedStampErr && nestedStampErr.code === 'EBUSY');
    assert.notEqual(nestedStampErr.committed, true, 'Nested stamp lock failure before outer rename MUST NOT set committed=true!');
    assert.equal(await origLstatP204(targetUncomm).then(() => true, () => false), false);

    // 5c) Round 30 P2-01: Disk lock creation finishing AFTER `timeoutMs` expires releases lock and throws `EBUSY`!
    const targetSlow = path.join(dirE, 'slow-open.json');
    const lockSlow = path.join(dirE, '.lock-slow-open.json.lck');
    let slowOnce = true;
    const mMkdirSlow = t.mock.method(fs, 'mkdir', async (target, ...rest) => {
      if (slowOnce && target === lockSlow) {
        slowOnce = false;
        await new Promise(r => setTimeout(r, 55));
      }
      return origMkdir(target, ...rest);
    });
    let enteredSlow = false;
    await assert.rejects(withFileWriteLock(targetSlow, async () => { enteredSlow = true; }, {timeoutMs: 20}), {code: 'EBUSY'});
    mMkdirSlow.mock.restore();
    assert.equal(enteredSlow, false);
    await atomicWrite(targetSlow, '{"afterTimeout":true}');
    assert.equal(await fs.readFile(targetSlow, 'utf8'), '{"afterTimeout":true}');

    // 5d) Release retry, persistent release recovery, real cross-process >2.1s paused `seq-1`, and tombstone `EACCES` ancestor preservation:
    const targetTransRel = path.join(dirE, 'transient-release.json');
    let failRelOnce = true;
    const mMkdirTransRel = t.mock.method(fs, 'mkdir', async (target, ...rest) => {
      if (failRelOnce && await isFlatKind(target, dirE, 'transient-release.json', 'rel')) {
        failRelOnce = false;
        const e = new Error('EBUSY: transient rel mkdir');
        e.code = 'EBUSY';
        throw e;
      }
      return origMkdir(target, ...rest);
    });
    await atomicWrite(targetTransRel, '{"step":1}');
    mMkdirTransRel.mock.restore();
    assert.equal(failRelOnce, false);
    await atomicWrite(targetTransRel, '{"step":2}');
    await atomicWrite(targetTransRel, '{"step":3}');
    assert.equal(await fs.readFile(targetTransRel, 'utf8'), '{"step":3}');

    // Persistent `EBUSY` across all 6 bounded retries during `rel-*` creation -> surfaces `EBUSY`, then recovers on subsequent writes!
    const targetPersRel = path.join(dirE, 'persistent-release.json');
    const mMkdirPersRel = t.mock.method(fs, 'mkdir', async (target, ...rest) => {
      if (await isFlatKind(target, dirE, 'persistent-release.json', 'rel')) {
        const e = new Error('EBUSY: persistent rel mkdir');
        e.code = 'EBUSY';
        throw e;
      }
      return origMkdir(target, ...rest);
    });
    await assert.rejects(atomicWrite(targetPersRel, '{"p":1}'), {code: 'EBUSY'});
    mMkdirPersRel.mock.restore();
    await atomicWrite(targetPersRel, '{"p":2}');
    await atomicWrite(targetPersRel, '{"p":3}');
    assert.equal(await fs.readFile(targetPersRel, 'utf8'), '{"p":3}');

    // `ENOSPC` during `rel-*` creation + simulated abrupt termination (wiping in-memory state!) ->
    // two subsequent independent module instances BOTH acquire cleanly without `EISDIR`!
    const targetEnospcRel = path.join(dirE, 'enospc-interrupted-release.json');
    const mEnospcRel = t.mock.method(fs, 'mkdir', async (target, ...rest) => {
      if (await isFlatKind(target, dirE, 'enospc-interrupted-release.json', 'rel')) {
        const e = new Error('ENOSPC: rel entry creation failed');
        e.code = 'ENOSPC';
        throw e;
      }
      return origMkdir(target, ...rest);
    });
    await assert.rejects(atomicWrite(targetEnospcRel, '{"er":1}'), {code: 'ENOSPC'});
    mEnospcRel.mock.restore();
    globalThis[Symbol.for('morphogem.releasedFileLockTokens')]?.clear();
    const isoRec1 = await import(`../server/server-blender.mjs?intRel1=${Date.now()}`);
    const isoRec2 = await import(`../server/server-blender.mjs?intRel2=${Date.now() + 1}`);
    await isoRec1.atomicWrite(targetEnospcRel, '{"er":2}');
    await isoRec2.atomicWrite(targetEnospcRel, '{"er":3}');
    assert.equal(await fs.readFile(targetEnospcRel, 'utf8'), '{"er":3}');

    // Second writer contending continuously during first writer's release NEVER causes first writer to throw `EEXIST`!
    const targetRelRace = path.join(dirE, 'release-contention.json');
    let activeRelRace = 0;
    let maxRelRace = 0;
    await Promise.all(Array.from({length: 6}, (_, idx) => (idx % 2 === 0 ? isoRec1 : isoRec2).withFileWriteLock(targetRelRace, async () => {
      activeRelRace++;
      if (activeRelRace > maxRelRace) maxRelRace = activeRelRace;
      await new Promise(r => setTimeout(r, 12));
      activeRelRace--;
    })));
    assert.equal(maxRelRace, 1);

    // Abrupt crash (`SIGKILL`) of dead PID right after `seq-000000000001` before `seal-*`/`acq-*` recovers cleanly!
    const targetCrashInit = path.join(dirE, 'crash-mid-init.json');
    const infoCrash = await resolveLockTicketPrefix(targetCrashInit);
    await origMkdir(infoCrash.bootDir);
    await origMkdir(infoCrash.lockDir);
    await origMkdir(path.join(infoCrash.shardDir, `${infoCrash.prefix}prep-000000000001-99999991-${randomUUID()}`));
    await origMkdir(path.join(infoCrash.shardDir, `${infoCrash.prefix}seq-000000000001`));
    await atomicWrite(targetCrashInit, '{"recoveredCrashInit":true}');
    assert.equal(await fs.readFile(targetCrashInit, 'utf8'), '{"recoveredCrashInit":true}');

    // Round 39 P1-01: REAL separate OS Node process (`spawn`) creates `seq-000000000001` and pauses 2,150ms (>2s!)
    // before `seal-*` / `acq-*` while parent process contends -> ZERO critical-section overlap!
    const {spawn: spawnLockChild} = await import('node:child_process');
    const srvUrlForChild = new URL('../server/server-blender.mjs', import.meta.url).href;
    const targetCrossProc = path.join(dirE, 'cross-proc-2s-pause.json');
    const readyFlagFile = path.join(dirE, 'child-seq1-created.flag');
    const logIntervalsFile = path.join(dirE, 'intervals.jsonl');
    const childPauseScript = [
      'import fs from "node:fs/promises";',
      'import path from "node:path";',
      'const origMkdir = fs.mkdir.bind(fs);',
      'let paused = false;',
      'fs.mkdir = async (target, ...rest) => {',
      '  const r = await origMkdir(target, ...rest);',
      '  if (!paused && typeof target === "string" && /-seq-000000000001$/.test(path.basename(target))) {',
      '    paused = true;',
      `    await fs.writeFile(${JSON.stringify(readyFlagFile)}, "1");`,
      '    await new Promise(res => setTimeout(res, 2150));',
      '  }',
      '  return r;',
      '};',
      `const {withFileWriteLock} = await import(${JSON.stringify(srvUrlForChild)});`,
      `await withFileWriteLock(${JSON.stringify(targetCrossProc)}, async () => {`,
      '  const enter = Date.now();',
      '  await new Promise(res => setTimeout(res, 120));',
      '  const leave = Date.now();',
      `  await fs.appendFile(${JSON.stringify(logIntervalsFile)}, JSON.stringify({who: "A", enter, leave}) + "\\n");`,
      '});',
    ].join('\n');
    const childDone = new Promise((resolve, reject) => {
      const cp = spawnLockChild(process.execPath, ['--input-type=module', '-e', childPauseScript], {stdio: 'inherit', windowsHide: true});
      cp.on('error', reject);
      cp.on('exit', code => (code === 0 ? resolve() : reject(new Error(`pause child exited ${code}`))));
    });
    while (!(await fs.lstat(readyFlagFile).then(() => true, () => false))) {
      await new Promise(r => setTimeout(r, 15));
    }
    const parentDone = isoRec1.withFileWriteLock(targetCrossProc, async () => {
      const enter = Date.now();
      await new Promise(r => setTimeout(r, 80));
      const leave = Date.now();
      await fs.appendFile(logIntervalsFile, JSON.stringify({who: 'B', enter, leave}) + '\n');
    });
    await Promise.all([childDone, parentDone]);
    const intervals = (await fs.readFile(logIntervalsFile, 'utf8')).trim().split(/\r?\n/).map(l => JSON.parse(l));
    assert.equal(intervals.length, 2);
    const [iv0, iv1] = intervals.sort((a, b) => a.enter - b.enter);
    assert.ok(iv1.enter >= iv0.leave, `Cross-process mutual exclusion violated: ${JSON.stringify(intervals)}`);

    // Round 37 P2-02 & Round 38 P1-01 & Round 39 P1-03:
    const wsP202 = await tempDir(t);
    await fs.writeFile(path.join(wsP202, 'image.png'), png);
    const runP202 = randomUUID();
    await fs.writeFile(path.join(wsP202, 'bom.json'), JSON.stringify({
      stage: 'bom',
      parts: [{id: 'hull', name: 'Hull'}],
    }));
    const origBom202 = await agentCommand(wsP202, runP202, 'record', 'bom.json');
    let relSelAttempts = 0;
    const mRel202 = t.mock.method(fs, 'mkdir', async (target, ...rest) => {
      if (await isFlatKind(target, wsP202, 'selected.json', 'rel')) {
        relSelAttempts++;
        const e = new Error('EBUSY: post-commit selected lock release');
        e.code = 'EBUSY';
        throw e;
      }
      return origMkdir(target, ...rest);
    });
    await fs.writeFile(path.join(wsP202, 'wv.json'), JSON.stringify({
      stage: 'whole_views',
      images: {front: 'image.png'},
    }));
    let recErr202 = null;
    try {
      await agentCommand(wsP202, runP202, 'record', 'wv.json');
    } catch (e) {
      recErr202 = e;
    }
    const attemptsOnInitialRelease = relSelAttempts;
    mRel202.mock.restore();
    assert.ok(recErr202 && recErr202.code === 'EBUSY');
    assert.equal(recErr202.lockReleaseFailedAfterCommit, true);
    assert.ok(attemptsOnInitialRelease >= 6, `Expected >= 6 release attempts, got ${attemptsOnInitialRelease}`);
    assert.equal(await fs.lstat(path.join(wsP202, origBom202.id, 'receipt.json')).then(s => s.isFile(), () => false), true);
    const selDisk202 = JSON.parse(await fs.readFile(path.join(wsP202, 'selected.json'), 'utf8'));
    assert.equal(
      await fs.lstat(path.join(wsP202, selDisk202.id, 'receipt.json')).then(s => s.isFile(), () => false),
      true,
      'selected.json MUST NEVER reference a deleted checkpoint!'
    );
    await fs.writeFile(path.join(wsP202, 'pd.json'), JSON.stringify({
      stage: 'part_design',
      partId: 'hull',
      partName: 'Hull',
      images: {design: 'image.png'},
    }));
    const nextRec202 = await agentCommand(wsP202, runP202, 'record', 'pd.json');
    assert.equal(nextRec202.stage, 'part_design');

    // Round 38 P1-01: Concurrent `agentCommand(..., 'record')` across two independent module instances!
    const isoAgentA = await import(`../scripts/blender-agent.mjs?concRecA=${Date.now()}`);
    const isoAgentB = await import(`../scripts/blender-agent.mjs?concRecB=${Date.now() + 1}`);
    const wsConc = await tempDir(t);
    const runConc = randomUUID();
    await fs.writeFile(path.join(wsConc, 'bomA.json'), JSON.stringify({
      stage: 'bom',
      parts: [{id: 'hull', name: 'Hull v1'}],
    }));
    await fs.writeFile(path.join(wsConc, 'bomB.json'), JSON.stringify({
      stage: 'bom',
      parts: [{id: 'hull', name: 'Hull v2'}],
    }));
    let failFirstConcRel = 0;
    const mConcRel = t.mock.method(fs, 'mkdir', async (target, ...rest) => {
      if (failFirstConcRel < 6 && await isFlatKind(target, wsConc, 'selected.json', 'rel') &&
          /-rel-000000000001-/.test(path.basename(target))) {
        failFirstConcRel++;
        const e = new Error('EBUSY: writer A post-commit release failure');
        e.code = 'EBUSY';
        throw e;
      }
      return origMkdir(target, ...rest);
    });
    const [resConcA, resConcB] = await Promise.allSettled([
      isoAgentA.agentCommand(wsConc, runConc, 'record', 'bomA.json'),
      isoAgentB.agentCommand(wsConc, runConc, 'record', 'bomB.json'),
    ]);
    mConcRel.mock.restore();
    assert.ok(resConcA.status === 'fulfilled' || resConcB.status === 'fulfilled');
    const curSelConc = JSON.parse(await fs.readFile(path.join(wsConc, 'selected.json'), 'utf8'));
    const verifiedHead = await isoAgentA.checkpoint(wsConc, curSelConc.id);
    assert.equal(verifiedHead.id, curSelConc.id);
    if (verifiedHead.parent) {
      const verifiedParent = await isoAgentA.checkpoint(wsConc, verifiedHead.parent);
      assert.equal(verifiedParent.id, verifiedHead.parent, 'Selected checkpoint parent MUST exist intact on disk!');
    }

    // Round 39 P1-03: Unselected committed child BOM referencing parent A + `EACCES` on `.rolled-back/<childId>` lookup ->
    // `collectWorkspaceReferencedCheckpoints` MUST report `unverifiable: true` and retain parent A!
    const wsTombErr = await tempDir(t);
    const runTombErr = randomUUID();
    const bomParentT = await recordArtifact(wsTombErr, runTombErr, {stage: 'bom', parts: [{id: 'hull', name: 'Hull P'}]});
    const bomChildT = await recordArtifact(wsTombErr, runTombErr, {stage: 'bom', parts: [{id: 'hull', name: 'Hull C'}]}, {parent: bomParentT.id});
    const origLstatTomb = fs.lstat.bind(fs);
    const tombChildPath = path.join(wsTombErr, '.rolled-back', bomChildT.id);
    const mLstatTombEacces = t.mock.method(fs, 'lstat', async (target, ...rest) => {
      if (target === tombChildPath) {
        const e = new Error('EACCES: tombstone directory unreadable');
        e.code = 'EACCES';
        throw e;
      }
      return origLstatTomb(target, ...rest);
    });
    const refTombRes = await isoAgentA.collectWorkspaceReferencedCheckpoints(wsTombErr, [bomParentT.id]);
    mLstatTombEacces.mock.restore();
    assert.equal(refTombRes.unverifiable, true, 'Tombstone lookup EACCES MUST mark reachability unverifiable!');
    assert.equal(refTombRes.reachable.has(bomParentT.id), true);
    assert.equal((await isoAgentA.checkpoint(wsTombErr, bomChildT.id)).parent, bomParentT.id);

    // Unknown pre-existing EMPTY user directory at `.lock-unknown-empty.json.lck` is NEVER deleted or modified!
    const targetUnknownEmpty = path.join(dirE, 'unknown-empty.json');
    const lockUnknownEmpty = path.join(dirE, '.lock-unknown-empty.json.lck');
    await origMkdir(lockUnknownEmpty);
    await assert.rejects(withFileWriteLock(targetUnknownEmpty, async () => {}, {timeoutMs: 2150}), {code: 'EISDIR'});
    assert.equal(await fs.lstat(lockUnknownEmpty).then(st => st.isDirectory(), () => false), true);
    assert.deepEqual(await fs.readdir(lockUnknownEmpty), []);
  }

  // 6) P1-01 (Orphan lock multi-contender reclamation & stuck dead `.reclaim-*.lck` conservative EBUSY):
  {
    const origRmdir6 = fs.rmdir.bind(fs);
    const iso1 = await import(`../server/server-blender.mjs?reclaimA=${Date.now()}`);
    const iso2 = await import(`../server/server-blender.mjs?reclaimB=${Date.now() + 1}`);
    const dirR = await tempDir(t);
    const targetR = path.join(dirR, 'orphan-race.json');
    const lockR = path.join(dirR, '.lock-orphan-race.json.lck');
    await fs.mkdir(lockR);
    await fs.mkdir(path.join(lockR, `mglk1-99999991-${randomUUID()}`));

    let pauseFirstLockRmdir = true;
    let activeInCritical = 0;
    let maxConcurrentInCritical = 0;
    const mRmdirR = t.mock.method(fs, 'rmdir', async target => {
      if (pauseFirstLockRmdir && target === lockR) {
        pauseFirstLockRmdir = false;
        await new Promise(r => setTimeout(r, 45));
      }
      return origRmdir6(target);
    });
    const runContender = mod => mod.withFileWriteLock(targetR, async () => {
      activeInCritical++;
      if (activeInCritical > maxConcurrentInCritical) maxConcurrentInCritical = activeInCritical;
      await new Promise(r => setTimeout(r, 35));
      activeInCritical--;
    });
    await Promise.all([runContender(iso1), runContender(iso2)]);
    mRmdirR.mock.restore();
    assert.equal(maxConcurrentInCritical, 1, 'At most ONE contender may hold the lock after orphan reclamation!');

    // When BOTH main lock AND `.reclaim-*.lck` guard were left by a dead process, contenders NEVER delete `.reclaim-*.lck`
    // without owning it and conservatively fail with `EBUSY`!
    const targetStuck = path.join(dirR, 'stuck-guard.json');
    const lockStuck = path.join(dirR, '.lock-stuck-guard.json.lck');
    const reclaimStuck = path.join(dirR, '.reclaim-stuck-guard.json.lck');
    for (const f of [lockStuck, reclaimStuck]) {
      await fs.mkdir(f);
      await fs.mkdir(path.join(f, `mglk1-99999992-${randomUUID()}`));
    }
    const resStuck = await Promise.allSettled([
      iso1.withFileWriteLock(targetStuck, async () => 'ok', {timeoutMs: 40}),
      iso2.withFileWriteLock(targetStuck, async () => 'ok', {timeoutMs: 40}),
    ]);
    assert.ok(resStuck.every(r => r.status === 'rejected' && r.reason?.code === 'EBUSY'));
  }

  // 6b) Round 30 P2-03 & Round 31 P2-01:
  //     - Empty `audit.claySubscores = {}` or contradicting `audit.claySubscores` without `demotedViews` -> `corruptAudit = true`!
  //     - Partial `receipt.quality.claySubscores = {geometryFitPct: 95}` + `audit.claySubscores = {geometryFitPct: 95, true3dStructurePct: 30}`
  //       merges per-field and enforces `claySubscoreVeto = true, passed = false`!
  for (const badAuditSub of [{}, {geometryFitPct: 96, true3dStructurePct: 95}]) {
    const qSubMask = evaluateQuality(
      {stage: 'clay', score: 98, quality: {claySubscores: {geometryFitPct: 50, true3dStructurePct: 30}}},
      {...validBlind80, claySubscores: badAuditSub},
      s90
    );
    assert.equal(qSubMask.corruptAudit, true);
    assert.equal(qSubMask.hardVeto, true);
    assert.equal(qSubMask.passed, false);
    assert.equal(qSubMask.effectiveScore, null);
  }
  const qPartialMerged = evaluateQuality(
    {stage: 'clay', score: 98, quality: {claySubscores: {geometryFitPct: 95}}},
    {...validBlind80, claySubscores: {geometryFitPct: 95, true3dStructurePct: 30}},
    s90
  );
  assert.equal(qPartialMerged.claySubscoreVeto, true);
  assert.equal(qPartialMerged.hardVeto, true);
  assert.equal(qPartialMerged.passed, false);

  // 7) P1-02 & P1-03:
  //    - P1-02: Concurrent update to `join.json` before final merge commit aborts stale merge (`Shared input changed`) without overwriting `join.json`!
  //    - P1-03: Isolated module instance re-commits identical bytes to `join-<run>.json` before `join.json` fails -> rollback preserves re-committed file!
  {
    const shimDir = await tempDir(t);
    const driverMjs = path.join(shimDir, 'mock-blender-r29.mjs');
    await fs.writeFile(driverMjs, [
      'import fs from "node:fs/promises";',
      'import path from "node:path";',
      `const png = Buffer.from(${JSON.stringify(png.toString('base64'))}, "base64");`,
      ...blenderShimArgs,
      'const fbx = Buffer.alloc(80); fbx.write("Kaydara FBX Binary  \\0"); fbx.writeUInt32LE(7400, 23);',
      'if (pyScript === "agent_mirror_part.py") {',
      '  await fs.writeFile(path.join(tail[1], "model.fbx"), fbx);',
      '  await fs.writeFile(path.join(tail[1], "mirror.json"), JSON.stringify({faces: 6}));',
      '} else if (pyScript === "lookdev_pipeline.py") {',
      '  const getOpt = k => { const i = tail.indexOf(k); return i >= 0 ? tail[i + 1] : ""; };',
      '  const outDir = getOpt("--out_dir");',
      '  const views = (getOpt("--views") || "front,iso").split(",").filter(Boolean);',
      '  const rendered_views = {};',
      '  for (const v of views) { const p = path.join(outDir, `render_${v}.png`); await fs.writeFile(p, png); rendered_views[v] = p; }',
      '  await fs.writeFile(path.join(outDir, "blender_render_manifest.json"), JSON.stringify({rendered_views, projection: null}));',
      '} else { process.exit(1); }',
    ].join('\n'));
    const fakeBlender = path.join(shimDir, process.platform === 'win32' ? 'blender.exe' : 'blender');
    if (process.platform === 'win32') {
      const csFile = path.join(shimDir, 'BlenderShimR29.cs');
      await fs.writeFile(csFile, [
        'using System; using System.Diagnostics;',
        'class P { static int Main(string[] a) {',
        '  var psi = new ProcessStartInfo();',
        `  psi.FileName = ${JSON.stringify(process.execPath)};`,
        `  var args = "\\"" + ${JSON.stringify(driverMjs)}.Replace("\\\\", "\\\\\\\\") + "\\"";`,
        '  foreach (var s in a) args += " \\"" + s.Replace("\\"", "\\\\\\"") + "\\"";',
        '  psi.Arguments = args; psi.UseShellExecute = false;',
        '  var p = Process.Start(psi); p.WaitForExit(); return p.ExitCode;',
        '} }',
      ].join('\n'));
      await execFileAsync('C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe', ['/nologo', `/out:${fakeBlender}`, csFile]);
    } else {
      await fs.writeFile(fakeBlender, `#!/bin/sh\nexec "${process.execPath}" "${driverMjs}" "$@"\n`);
      await fs.chmod(fakeBlender, 0o755);
    }
    const prevBlender = process.env.BLENDER;
    await installShimPython(fakeBlender);
    process.env.BLENDER = fakeBlender;
    t.after(() => {
      if (prevBlender === undefined) delete process.env.BLENDER;
      else process.env.BLENDER = prevBlender;
    });

    const buildStages = async (dir, bomId, part, aud) => {
      const pd = await recordArtifact(dir, part.runId, {
        stage: 'part_design', partId: part.partId, partName: part.partName, images: {design: 'image.png'},
      }, {parent: bomId, baseDir: dir});
      await agentCommand(dir, part.runId, 'select', pd.id);
      const pv = await recordArtifact(dir, part.runId, {
        stage: 'part_views', partId: part.partId, partName: part.partName, images: {front: 'image.png'},
      }, {parent: pd.id, baseDir: dir});
      await agentCommand(dir, part.runId, 'select', pv.id);
      let parentId = pv.id;
      for (const stg of ['clay', 'coloring', 'material']) {
        const id = randomUUID();
        const f = path.join(dir, id);
        await fs.mkdir(f, {recursive: true});
        await fs.writeFile(path.join(f, 'model.fbx'), mesh);
        await fs.writeFile(path.join(f, 'build.py'), script);
        await fs.writeFile(path.join(f, 'receipt.json'), JSON.stringify({
          id, stage: stg, partId: part.partId, partName: part.partName, parent: parentId, viewId: pv.id,
          faces: 6, sha256: hash(mesh), fingerprint: hash(id), resources: {'build.py': hash(script)},
          score: 95, createdBy: part.runId, createdAt: new Date().toISOString(),
        }));
        aud.add(id);
        await agentCommand(dir, part.runId, 'select', id);
        parentId = id;
      }
    };

    // P1-02: Concurrent `join.json` save after initial snapshot -> merge aborts with `Shared input changed`, preserving `join.json`!
    const wsJ = await tempDir(t);
    await fs.writeFile(path.join(wsJ, 'image.png'), png);
    const runJ = randomUUID();
    const bomJ = await recordArtifact(wsJ, runJ, {
      stage: 'bom',
      parts: [{id: 'wing_l', name: 'Left Wing'}, {id: 'wing_r', name: 'Right Wing', mirrorOf: 'wing_l'}],
    });
    await agentCommand(wsJ, runJ, 'select', bomJ.id);
    const joinMainJ = path.join(wsJ, 'join.json');
    const audJ = new Set();
    let mirrorsDoneJ = false;
    await assert.rejects(
      runParallelParts({
        dir: wsJ, draftDir: wsJ, run: runJ,
        settings: {...s90, concurrency: 2, maxIterations: 2},
        assertCurrent() {},
        onState(b) {
          if (!mirrorsDoneJ && b.parts.find(p => p.partId === 'wing_r')?.status === 'completed') {
            mirrorsDoneJ = true;
          }
        },
        audited: audJ,
        execute: async ({part}) => {
          await buildStages(wsJ, bomJ.id, part, audJ);
          // Concurrent user/tool writes custom placement to `join.json` while batch is building!
          await atomicWrite(joinMainJ, '{"customTransforms":true}');
        },
      }),
      /Shared input changed while building parts/
    );
    assert.equal(await fs.readFile(joinMainJ, 'utf8'), '{"customTransforms":true}');

    // P2-02 (Round 30): Even if an existing `join.json` is atomically re-saved with IDENTICAL bytes during build,
    // `matchesSnap` detects the changed inode/stat and aborts stale merge (`Shared input changed`)!
    const wsJSame = await tempDir(t);
    await fs.writeFile(path.join(wsJSame, 'image.png'), png);
    const runJSame = randomUUID();
    const bomJSame = await recordArtifact(wsJSame, runJSame, {
      stage: 'bom',
      parts: [{id: 'wing_l', name: 'Left Wing'}, {id: 'wing_r', name: 'Right Wing', mirrorOf: 'wing_l'}],
    });
    await agentCommand(wsJSame, runJSame, 'select', bomJSame.id);
    const joinMainJSame = path.join(wsJSame, 'join.json');
    await atomicWrite(joinMainJSame, '{"sameBytesExternal":true}');
    const audJSame = new Set();
    await assert.rejects(
      runParallelParts({
        dir: wsJSame, draftDir: wsJSame, run: runJSame,
        settings: {...s90, concurrency: 2, maxIterations: 2},
        assertCurrent() {}, onState() {}, audited: audJSame,
        execute: async ({part}) => {
          await buildStages(wsJSame, bomJSame.id, part, audJSame);
          await new Promise(r => setTimeout(r, 15));
          // Re-save IDENTICAL bytes via atomicWrite (changing inode & mtime)!
          await atomicWrite(joinMainJSame, '{"sameBytesExternal":true}');
        },
      }),
      /Shared input changed while building parts/
    );
    assert.equal(await fs.readFile(joinMainJSame, 'utf8'), '{"sameBytesExternal":true}');

    // P1-03a: Real OS child `node` process (`spawn`, zero shared memory or globalThis!) atomically re-commits
    //         IDENTICAL bytes to `join-<run>.json` after main commit lock releases and before rollback acquires lock ->
    //         rollback detects changed `ino`/`mtimeMs` and MUST NOT delete the child process's file!
    const {spawn} = await import('node:child_process');
    const serverBlenderUrl = new URL('../server/server-blender.mjs', import.meta.url).href;
    const wsS = await tempDir(t);
    await fs.writeFile(path.join(wsS, 'image.png'), png);
    const runS = randomUUID();
    const bomS = await recordArtifact(wsS, runS, {
      stage: 'bom',
      parts: [{id: 'wing_l', name: 'Left Wing'}, {id: 'wing_r', name: 'Right Wing', mirrorOf: 'wing_l'}],
    });
    await agentCommand(wsS, runS, 'select', bomS.id);
    const joinRunS = path.join(wsS, `join-${runS}.json`);
    const joinMainS = path.join(wsS, 'join.json');
    let failMainOnceS = true;
    let recommittedByChild = false;
    let expectedBytesS = '';
    const mRenS = t.mock.method(fs, 'rename', async (src, dest, ...rest) => {
      if (failMainOnceS && dest === joinMainS) {
        failMainOnceS = false;
        const e = new Error('EACCES: join.json denied after join-run commit');
        e.code = 'EACCES';
        throw e;
      }
      return origRename(src, dest, ...rest);
    });
    const origMkdirS = fs.mkdir.bind(fs);
    const lockJoinRunS = path.join(wsS, `.lock-join-${runS}.json.lck`);
    const mMkdirS = t.mock.method(fs, 'mkdir', async (target, ...rest) => {
      // Right before rollback acquires `.lock-join-<run>.json.lck` (after commit multi-lock was released!),
      // run a REAL separate OS child process that atomically re-saves the EXACT SAME bytes!
      if (!failMainOnceS && !recommittedByChild && target === lockJoinRunS) {
        recommittedByChild = true;
        expectedBytesS = await origReadFile(joinRunS, 'utf8');
        await new Promise((resolve, reject) => {
          const cp = spawn(process.execPath, [
            '--input-type=module',
            '-e',
            `import {atomicWrite} from ${JSON.stringify(serverBlenderUrl)};\nawait atomicWrite(${JSON.stringify(joinRunS)}, ${JSON.stringify(expectedBytesS)});`,
          ], {stdio: 'inherit', windowsHide: true});
          cp.on('error', reject);
          cp.on('exit', code => code === 0 ? resolve() : reject(new Error(`child exited ${code}`)));
        });
      }
      return origMkdirS(target, ...rest);
    });
    const audS = new Set();
    await assert.rejects(
      runParallelParts({
        dir: wsS, draftDir: wsS, run: runS,
        settings: {...s90, concurrency: 2, maxIterations: 2},
        assertCurrent() {}, onState() {}, audited: audS,
        execute: ({part}) => buildStages(wsS, bomS.id, part, audS),
      }),
      /join\.json denied after join-run commit/
    );
    mRenS.mock.restore();
    mMkdirS.mock.restore();
    assert.equal(recommittedByChild, true);
    assert.equal(await fs.readFile(joinRunS, 'utf8'), expectedBytesS, 'Real child process same-content re-commit MUST NOT be deleted!');

    // P1-03b: Post-commit `fs.lstat` failure (`EACCES`) on `join-<run>.json` makes commit identity unverifiable ->
    //         rollback MUST refuse destructive deletion AND record `EACCES` in `err.cleanupErrors`!
    const origLstat = fs.lstat.bind(fs);
    const wsStatFail = await tempDir(t);
    await fs.writeFile(path.join(wsStatFail, 'image.png'), png);
    const runSF = randomUUID();
    const bomSF = await recordArtifact(wsStatFail, runSF, {
      stage: 'bom',
      parts: [{id: 'wing_l', name: 'Left Wing'}, {id: 'wing_r', name: 'Right Wing', mirrorOf: 'wing_l'}],
    });
    await agentCommand(wsStatFail, runSF, 'select', bomSF.id);
    const joinRunSF = path.join(wsStatFail, `join-${runSF}.json`);
    const joinMainSF = path.join(wsStatFail, 'join.json');
    let joinRunRenamedSF = false;
    let failLstatPostCommitOnce = true;
    const mRenSF = t.mock.method(fs, 'rename', async (src, dest, ...rest) => {
      if (dest === joinRunSF) {
        const r = await origRename(src, dest, ...rest);
        joinRunRenamedSF = true;
        return r;
      }
      if (dest === joinMainSF) {
        const e = new Error('EACCES: join.json denied SF');
        e.code = 'EACCES';
        throw e;
      }
      return origRename(src, dest, ...rest);
    });
    const mLstatSF = t.mock.method(fs, 'lstat', async (target, ...rest) => {
      if (joinRunRenamedSF && failLstatPostCommitOnce && target === joinRunSF) {
        failLstatPostCommitOnce = false;
        const e = new Error('EACCES: post-commit lstat failed');
        e.code = 'EACCES';
        throw e;
      }
      return origLstat(target, ...rest);
    });
    const audSF = new Set();
    let errSF = null;
    try {
      await runParallelParts({
        dir: wsStatFail, draftDir: wsStatFail, run: runSF,
        settings: {...s90, concurrency: 2, maxIterations: 2},
        assertCurrent() {}, onState() {}, audited: audSF,
        execute: ({part}) => buildStages(wsStatFail, bomSF.id, part, audSF),
      });
    } catch (e) { errSF = e; }
    mRenSF.mock.restore();
    mLstatSF.mock.restore();
    assert.ok(errSF && /join\.json denied SF/.test(errSF.message));
    assert.ok(Array.isArray(errSF.cleanupErrors) && errSF.cleanupErrors.some(e => /post-commit lstat failed/.test(e.message)));
    assert.equal(await origLstat(joinRunSF).then(() => true, () => false), true, 'Unverifiable file must NOT be deleted!');

    // Round 39 P1-02: Individual per-mirror failure path (`placement.json` write fails after mirror checkpoints are created)
    // racing concurrently with `agentCommand(..., 'select', mirrorId)` -> coordinated under `withWorkspaceCheckpointLock`
    // so `selected.json` NEVER references a deleted mirror checkpoint!
    const isoSelAgent = await import(`../scripts/blender-agent.mjs?indMirSel=${Date.now()}`);
    const wsIndM = await tempDir(t);
    await fs.writeFile(path.join(wsIndM, 'image.png'), png);
    const runIndM = randomUUID();
    const bomIndM = await recordArtifact(wsIndM, runIndM, {
      stage: 'bom',
      parts: [{id: 'wing_l', name: 'Left Wing'}, {id: 'wing_r', name: 'Right Wing', mirrorOf: 'wing_l'}],
    });
    await agentCommand(wsIndM, runIndM, 'select', bomIndM.id);
    let capturedMirrorId = '';
    let concurrentSelectPromise = null;
    let failMirrorPlacementOnce = true;
    const mRenIndM = t.mock.method(fs, 'rename', async (src, dest, ...rest) => {
      const r = await origRename(src, dest, ...rest);
      if (typeof dest === 'string' && dest.startsWith(wsIndM) && path.basename(dest) === 'receipt.json') {
        const rec = JSON.parse(await origReadFile(dest, 'utf8'));
        if (rec.partId === 'wing_r' && rec.stage === 'material') {
          capturedMirrorId = rec.id;
        }
      }
      return r;
    });
    const mRenFailPlace = t.mock.method(fs, 'rename', async (src, dest, ...rest) => {
      if (failMirrorPlacementOnce && typeof dest === 'string' &&
          dest.startsWith(wsIndM) && path.basename(dest) === 'placement.json' && dest.includes('refine-')) {
        failMirrorPlacementOnce = false;
        if (capturedMirrorId) {
          // Launch concurrent `select` right as individual mirror fails and enters `rollbackMirrorRecord`!
          concurrentSelectPromise = isoSelAgent.agentCommand(wsIndM, runIndM, 'select', capturedMirrorId).catch(e => e);
        }
        const e = new Error('EACCES: individual mirror placement denied');
        e.code = 'EACCES';
        throw e;
      }
      return mRenIndM(src, dest, ...rest);
    });
    const audIndM = new Set();
    await assert.rejects(
      runParallelParts({
        dir: wsIndM, draftDir: wsIndM, run: runIndM,
        settings: {...s90, concurrency: 2, maxIterations: 2},
        assertCurrent() {}, onState() {}, audited: audIndM,
        execute: ({part}) => buildStages(wsIndM, bomIndM.id, part, audIndM),
      }),
      /Assembly blocked/
    );
    if (concurrentSelectPromise) await concurrentSelectPromise;
    mRenFailPlace.mock.restore();
    mRenIndM.mock.restore();
    const curSelIndM = JSON.parse(await fs.readFile(path.join(wsIndM, 'selected.json'), 'utf8'));
    const verifiedSelIndM = await isoSelAgent.checkpoint(wsIndM, curSelIndM.id);
    assert.equal(verifiedSelIndM.id, curSelIndM.id, 'selected.json after concurrent individual mirror rollback MUST resolve without ENOENT!');
  }

  // 8) P2-06 & Round 30 P2-04: `ensureMetricRulers` purges stale outputs when trusted views vanish, AND if persistent `EBUSY`
  //    blocks unlinking old `rulers.json`/`rulers.png`, `.rulers-invalid` hides them from BOTH `readAgentTrace` & `readAgentTraceImage`!
  {
    const {readAgentTraceImage} = await import('../server/server-agent-trace.mjs');
    const wsR = await tempDir(t);
    await fs.writeFile(path.join(wsR, 'image.png'), png);
    const runR = randomUUID();
    const pvR = await recordArtifact(wsR, runR, {
      stage: 'part_views', partId: 'partA', partName: 'Part A', images: {front: 'image.png'},
    }, {baseDir: wsR});
    const gateDir = path.join(wsR, 'view-gates', pvR.id);
    await fs.mkdir(gateDir, {recursive: true});
    const frontPath = path.join(gateDir, 'front.png');
    await fs.writeFile(frontPath, png);
    const gatePath = path.join(gateDir, 'view_gate.json');
    await fs.writeFile(gatePath, JSON.stringify({
      views: {front: {geometry: 'trusted', aligned_path: 'front.png'}},
      trusted_geometry_views: ['front'],
    }));
    const firstRulers = await ensureMetricRulers(wsR, {gatePath, gateDir, trusted_geometry_views: ['front']}, pvR.id, 'partA');
    assert.equal(firstRulers?.ok, true);
    const traceBefore = await readAgentTrace(wsR, s90);
    const stepBefore = traceBefore.steps.find(s => s.id === pvR.id);
    assert.ok(stepBefore?.metricRulers);
    assert.ok(stepBefore?.images.includes('rulers.png'));
    assert.ok((await readAgentTraceImage(wsR, pvR.id, 'rulers.png')).length > 33);

    // Demote all trusted views (`trusted_geometry_views: []`) while `rulers.json` & `rulers.png` hit persistent `EBUSY`!
    await fs.writeFile(gatePath, JSON.stringify({
      views: {front: {geometry: 'rejected', aligned_path: 'front.png'}},
      trusted_geometry_views: [],
    }));
    const mUnlinkBusy = t.mock.method(fs, 'unlink', async target => {
      if (typeof target === 'string' && target.startsWith(gateDir) && /rulers\.(json|png)$/.test(target)) {
        const e = new Error('EBUSY: stale rulers locked');
        e.code = 'EBUSY';
        throw e;
      }
      return origUnlink(target);
    });
    const lockedRes = await ensureMetricRulers(wsR, {gatePath, gateDir, trusted_geometry_views: []}, pvR.id, 'partA');
    mUnlinkBusy.mock.restore();
    assert.equal(lockedRes, null);
    assert.equal(await fs.lstat(path.join(gateDir, '.rulers-invalid')).then(() => true, () => false), true);
    const traceAfterLocked = await readAgentTrace(wsR, s90);
    const stepAfterLocked = traceAfterLocked.steps.find(s => s.id === pvR.id);
    assert.equal(stepAfterLocked?.metricRulers, undefined);
    assert.equal(stepAfterLocked?.images.includes('rulers.png'), false);
    await assert.rejects(readAgentTraceImage(wsR, pvR.id, 'rulers.png'), /Trace image unavailable/);

    // Once lock clears, normal purge physically removes the stale files too!
    await origUnlink(frontPath);
    const secondRulers = await ensureMetricRulers(wsR, {gatePath, gateDir, trusted_geometry_views: ['front']}, pvR.id, 'partA');
    assert.equal(secondRulers, null);
    for (const staleName of ['rulers.json', 'rulers.png', 'hull_slices.json']) {
      assert.equal(await fs.lstat(path.join(gateDir, staleName)).then(() => true, () => false), false, `${staleName} must be purged!`);
    }
  }

  // 9) Round 31 P1-01: Weak filesystem identity (`ino = 0`, frozen `mtimeMs` / `ctimeMs`) simulation:
  //    - Same-content re-commit on rollback is conservatively preserved (refuses destructive delete + records `cleanupErrors`)!
  //    - Same-content external `atomicWrite` on merge baseline (`join.json`) is detected via `commitToken` and rejected!
  {
    const origLstat9 = fs.lstat.bind(fs);
    const isoWeakWriter = await import(`../server/server-blender.mjs?weakfs=${Date.now()}`);
    const wsW = await tempDir(t);
    await fs.writeFile(path.join(wsW, 'image.png'), png);
    const runW = randomUUID();
    const bomW = await recordArtifact(wsW, runW, {
      stage: 'bom',
      parts: [{id: 'wing_l', name: 'Left Wing'}, {id: 'wing_r', name: 'Right Wing', mirrorOf: 'wing_l'}],
    });
    await agentCommand(wsW, runW, 'select', bomW.id);
    const joinRunW = path.join(wsW, `join-${runW}.json`);
    const joinMainW = path.join(wsW, 'join.json');

    const buildWeak = async (dir, bomId, part, aud) => {
      const pd = await recordArtifact(dir, part.runId, {
        stage: 'part_design', partId: part.partId, partName: part.partName, images: {design: 'image.png'},
      }, {parent: bomId, baseDir: dir});
      await agentCommand(dir, part.runId, 'select', pd.id);
      const pv = await recordArtifact(dir, part.runId, {
        stage: 'part_views', partId: part.partId, partName: part.partName, images: {front: 'image.png'},
      }, {parent: pd.id, baseDir: dir});
      await agentCommand(dir, part.runId, 'select', pv.id);
      let parentId = pv.id;
      for (const stg of ['clay', 'coloring', 'material']) {
        const id = randomUUID();
        const f = path.join(dir, id);
        await fs.mkdir(f, {recursive: true});
        await fs.writeFile(path.join(f, 'model.fbx'), mesh);
        await fs.writeFile(path.join(f, 'build.py'), script);
        await fs.writeFile(path.join(f, 'receipt.json'), JSON.stringify({
          id, stage: stg, partId: part.partId, partName: part.partName, parent: parentId, viewId: pv.id,
          faces: 6, sha256: hash(mesh), fingerprint: hash(id), resources: {'build.py': hash(script)},
          score: 95, createdBy: part.runId, createdAt: new Date().toISOString(),
        }));
        aud.add(id);
        await agentCommand(dir, part.runId, 'select', id);
        parentId = id;
      }
    };

    // Mock BOTH `fs.lstat` and `fsSync.lstatSync` on merge/selection JSON & `.tmp-*` files in `wsW`
    // to simulate a weak filesystem returning `ino = 0` and fixed timestamps!
    const fsSyncW = (await import('node:fs')).default;
    const origLstatSyncW = fsSyncW.lstatSync.bind(fsSyncW);
    const fixedTs = 1700000000000;
    const isWeakJsonOrTmpW = target => (
      typeof target === 'string' && target.startsWith(wsW) &&
      (/(?:selected|branch|placement|join(?:-[a-f0-9-]+)?)\.json$/i.test(path.basename(target)) ||
       /^\.tmp-/.test(path.basename(target)))
    );
    const mWeakLstat = t.mock.method(fs, 'lstat', async (target, ...rest) => {
      const st = await origLstat9(target, ...rest);
      if (isWeakJsonOrTmpW(target) && st.isFile()) {
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
          ino: 0,
          mtimeMs: fixedTs,
          ctimeMs: fixedTs,
          birthtimeMs: fixedTs,
        });
      }
      return st;
    });
    const mWeakLstatSync = t.mock.method(fsSyncW, 'lstatSync', (target, ...rest) => {
      const st = origLstatSyncW(target, ...rest);
      if (isWeakJsonOrTmpW(target) && st.isFile()) {
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
          ino: 0,
          mtimeMs: fixedTs,
          ctimeMs: fixedTs,
          birthtimeMs: fixedTs,
        });
      }
      return st;
    });

    const {spawn: spawnWeak} = await import('node:child_process');
    const serverBlenderWeakUrl = new URL('../server/server-blender.mjs', import.meta.url).href;
    const runChildWeakAtomicWriteOn = (targetJsonPath, payloadStr) => new Promise((resolve, reject) => {
      const childCode = [
        'import fs from "node:fs/promises";',
        'const orig = fs.lstat.bind(fs);',
        `const fixedTs = ${fixedTs};`,
        'fs.lstat = async (t, ...r) => {',
        '  const st = await orig(t, ...r);',
        '  if (typeof t === "string" && (/\\.json$/i.test(t) || /\\.tmp-/.test(t)) && st.isFile()) {',
        '    return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {ino: 0, mtimeMs: fixedTs, ctimeMs: fixedTs, birthtimeMs: fixedTs});',
        '  }',
        '  return st;',
        '};',
        `const {atomicWrite} = await import(${JSON.stringify(serverBlenderWeakUrl)});`,
        `await atomicWrite(${JSON.stringify(targetJsonPath)}, ${JSON.stringify(payloadStr)});`,
      ].join('\n');
      const cp = spawnWeak(process.execPath, ['--input-type=module', '-e', childCode], {stdio: 'inherit', windowsHide: true});
      cp.on('error', reject);
      cp.on('exit', code => code === 0 ? resolve() : reject(new Error(`weak child exited ${code}`)));
    });
    const runChildWeakAtomicWrite = payloadStr => runChildWeakAtomicWriteOn(joinMainW, payloadStr);

    // 9a) Owned weak-FS rollback (`Round 59 P1-03`): uncontended `join-<run>.json` verified via `.cstamp-*` is cleanly rolled back!
    let failJoinMainWOwned = true;
    const mRenWOwned = t.mock.method(fs, 'rename', async (src, dest, ...rest) => {
      if (failJoinMainWOwned && dest === joinMainW) {
        failJoinMainWOwned = false;
        const e = new Error('EACCES: weak-fs join.json denied (owned)');
        e.code = 'EACCES';
        throw e;
      }
      return origRename(src, dest, ...rest);
    });
    const audWOwned = new Set();
    await assert.rejects(
      runParallelParts({
        dir: wsW, draftDir: wsW, run: runW,
        settings: {...s90, concurrency: 2, maxIterations: 2},
        assertCurrent() {}, onState() {}, audited: audWOwned,
        execute: ({part}) => buildWeak(wsW, bomW.id, part, audWOwned),
      }),
      /weak-fs join\.json denied \(owned\)/
    );
    mRenWOwned.mock.restore();
    assert.equal(await origLstat9(joinRunW).then(() => true, () => false), false, 'Owned weak-FS join-<run>.json MUST be rolled back cleanly!');

    // 9b) Cross-process same-content re-commit on weak-FS (`Round 31 P1-01` & `Round 59 P1-03`):
    //     Real separate OS child process re-commits IDENTICAL bytes to `joinRunW` before rollback acquires lock ->
    //     rollback detects changed disk commit stamp, preserves `joinRunW`, and reports `inode identity` in `cleanupErrors`!
    await agentCommand(wsW, runW, 'select', bomW.id);
    let failJoinMainW = true;
    let weakChildRecommitted = false;
    const origMkdirW = fs.mkdir.bind(fs);
    const lockJoinRunW = path.join(wsW, `.lock-join-${runW}.json.lck`);
    const mRenW = t.mock.method(fs, 'rename', async (src, dest, ...rest) => {
      if (failJoinMainW && dest === joinMainW) {
        failJoinMainW = false;
        const e = new Error('EACCES: weak-fs join.json denied');
        e.code = 'EACCES';
        throw e;
      }
      return origRename(src, dest, ...rest);
    });
    const mMkdirW = t.mock.method(fs, 'mkdir', async (target, ...rest) => {
      if (!failJoinMainW && !weakChildRecommitted && target === lockJoinRunW) {
        weakChildRecommitted = true;
        const sameBytes = await origReadFile(joinRunW, 'utf8');
        await runChildWeakAtomicWriteOn(joinRunW, sameBytes);
      }
      return origMkdirW(target, ...rest);
    });
    const audW = new Set();
    let errW = null;
    try {
      await runParallelParts({
        dir: wsW, draftDir: wsW, run: runW,
        settings: {...s90, concurrency: 2, maxIterations: 2},
        assertCurrent() {}, onState() {}, audited: audW,
        execute: ({part}) => buildWeak(wsW, bomW.id, part, audW),
      });
    } catch (e) { errW = e; }
    mMkdirW.mock.restore();
    mRenW.mock.restore();
    assert.equal(weakChildRecommitted, true);
    assert.ok(errW && /weak-fs join\.json denied/.test(errW.message));
    assert.ok(Array.isArray(errW.cleanupErrors) && errW.cleanupErrors.some(e => /inode identity/.test(e.message)));
    assert.equal(await origLstat9(joinRunW).then(() => true, () => false), true, 'Cross-process same-content weak-FS re-commit must NOT be deleted!');
    await origUnlink(joinRunW);

    // Under the SAME `ino = 0, fixedTs` weak-FS mock, a REAL separate OS child `node` process (`spawn`, zero shared
    // memory or `globalThis`!) re-saving identical bytes to `join.json` during build MUST be detected via persistent
    // `.cstamp-join.json.tok` and rejected with `Shared input changed`!

    await runChildWeakAtomicWrite('{"weakSame":1}');
    await agentCommand(wsW, runW, 'select', bomW.id);
    const audW2 = new Set();
    await assert.rejects(
      runParallelParts({
        dir: wsW, draftDir: wsW, run: runW,
        settings: {...s90, concurrency: 2, maxIterations: 2},
        assertCurrent() {}, onState() {}, audited: audW2,
        execute: async ({part}) => {
          await buildWeak(wsW, bomW.id, part, audW2);
          await runChildWeakAtomicWrite('{"weakSame":1}');
        },
      }),
      /Shared input changed while building parts/
    );
    mWeakLstatSync.mock.restore();
    mWeakLstat.mock.restore();
    assert.equal(await fs.readFile(joinMainW, 'utf8'), '{"weakSame":1}');

    // Round 33 P1-01 & P2-01:
    // - Pre-existing non-stamp regular file at `.cstamp-join.json.tok` is NEVER overwritten or deleted (even under ENOSPC)!
    // - Stamp write failure (`ENOSPC` / `EBUSY`) fails BEFORE replacing `join.json`!
    // - Post-rename `lstat` `EACCES` on weak-FS STILL updates `.cstamp-join.json.tok` ahead of rename and detects re-save!
    const wsStamp = await tempDir(t);
    const targetStampFile = path.join(wsStamp, 'join.json');
    const cstampPath = path.join(wsStamp, '.cstamp-join.json.tok');
    await fs.writeFile(targetStampFile, '{"v":1}');
    await fs.writeFile(cstampPath, 'preexisting-user-regular-file');
    const mWeakStamp = t.mock.method(fs, 'lstat', async (target, ...rest) => {
      const st = await origLstat9(target, ...rest);
      if (target === targetStampFile && st.isFile()) {
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
          ino: 0, mtimeMs: fixedTs, ctimeMs: fixedTs, birthtimeMs: fixedTs,
        });
      }
      return st;
    });
    await assert.rejects(atomicWrite(targetStampFile, '{"v":2}'), /unrecognized file at commit stamp path/);
    assert.equal(await fs.readFile(cstampPath, 'utf8'), 'preexisting-user-regular-file');
    assert.equal(await fs.readFile(targetStampFile, 'utf8'), '{"v":1}');

    // Remove user file so valid commit stamp directory is created, then simulate stamp `mkdir` `ENOSPC` -> neither stamp nor target replaced!
    const {readVerifiedCommitStamp} = await import('../server/server-blender.mjs');
    const origMkdir9 = fs.mkdir.bind(fs);
    const origRm9 = fs.rm.bind(fs);
    await origUnlink(cstampPath);
    await atomicWrite(targetStampFile, '{"v":1}');
    const validStampBefore = await readVerifiedCommitStamp(targetStampFile);
    assert.match(validStampBefore, /^[a-f0-9-]{36}$/i);
    const mStampEnospc = t.mock.method(fs, 'mkdir', async (target, ...rest) => {
      if (typeof target === 'string' && path.dirname(target) === cstampPath && /^mgcs1-/.test(path.basename(target))) {
        const e = new Error('ENOSPC: cstamp mkdir failed');
        e.code = 'ENOSPC';
        throw e;
      }
      return origMkdir9(target, ...rest);
    });
    await assert.rejects(atomicWrite(targetStampFile, '{"v":2}'), /ENOSPC: cstamp mkdir failed/);
    mStampEnospc.mock.restore();
    assert.equal(await readVerifiedCommitStamp(targetStampFile), validStampBefore);
    assert.equal(await fs.readFile(targetStampFile, 'utf8'), '{"v":1}');

    // Post-rename `lstat` `EACCES` on weak-FS: pre-rename stamp ALREADY updated `.cstamp-join.json.tok`!
    let targetRenamedOnce = false;
    const mRenPost = t.mock.method(fs, 'rename', async (src, dest, ...rest) => {
      const r = await origRename(src, dest, ...rest);
      if (dest === targetStampFile) targetRenamedOnce = true;
      return r;
    });
    mWeakStamp.mock.restore();
    const mWeakPostEacces = t.mock.method(fs, 'lstat', async (target, ...rest) => {
      if (target === targetStampFile && targetRenamedOnce) {
        targetRenamedOnce = false;
        const e = new Error('EACCES: post-rename lstat');
        e.code = 'EACCES';
        throw e;
      }
      const st = await origLstat9(target, ...rest);
      if (target === targetStampFile && st.isFile()) {
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
          ino: 0, mtimeMs: fixedTs, ctimeMs: fixedTs, birthtimeMs: fixedTs,
        });
      }
      return st;
    });
    await atomicWrite(targetStampFile, '{"v":1}');
    mRenPost.mock.restore();
    mWeakPostEacces.mock.restore();
    const validStampAfter = await readVerifiedCommitStamp(targetStampFile);
    assert.notEqual(validStampAfter, validStampBefore, 'Pre-rename commit stamp must advance even when post-rename lstat hits EACCES!');

    // Round 34 & Round 35 P1-01 Row 1:
    // Unlocked writer replaces `cstampPath` with an ordinary file AFTER verification and RIGHT BEFORE `mgcs1-*` `fs.mkdir` ->
    // `fs.mkdir` refuses (`ENOTDIR`), ordinary file is NEVER overwritten, and `targetStampFile` stays `'{"v":1}'`!
    const mWeakRace = t.mock.method(fs, 'lstat', async (target, ...rest) => {
      const st = await origLstat9(target, ...rest);
      if (target === targetStampFile && st.isFile()) {
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
          ino: 0, mtimeMs: fixedTs, ctimeMs: fixedTs, birthtimeMs: fixedTs,
        });
      }
      return st;
    });
    let injectedOrdinaryAtStamp = false;
    const mMkdirRace = t.mock.method(fs, 'mkdir', async (target, ...rest) => {
      if (!injectedOrdinaryAtStamp && typeof target === 'string' &&
          path.dirname(target) === cstampPath && /^mgcs1-/.test(path.basename(target))) {
        injectedOrdinaryAtStamp = true;
        await origRm9(cstampPath, {recursive: true, force: true});
        await origWriteFile(cstampPath, 'concurrent-ordinary-user-file');
      }
      return origMkdir9(target, ...rest);
    });
    await assert.rejects(atomicWrite(targetStampFile, '{"v":3}'), /unrecognized file at commit stamp path/);
    mMkdirRace.mock.restore();
    assert.equal(injectedOrdinaryAtStamp, true);
    assert.equal(await fs.readFile(cstampPath, 'utf8'), 'concurrent-ordinary-user-file');
    assert.equal(await fs.readFile(targetStampFile, 'utf8'), '{"v":1}');

    // Selective post-rename `ino = 0` on brand-new `newWeakTarget`: post-rename stamp fails while concurrent save
    // updated `newWeakTarget` -> concurrent save MUST survive and `err.cleanupErrors` MUST record rollback refusal!
    const newWeakTarget = path.join(wsStamp, 'brand-new-weak.json');
    const newWeakStamp = path.join(wsStamp, '.cstamp-brand-new-weak.json.lck-dummy');
    void newWeakStamp;
    await fs.writeFile(path.join(wsStamp, '.cstamp-brand-new-weak.json.tok'), 'occupy-post-stamp');
    const mSelectiveWeak = t.mock.method(fs, 'lstat', async (target, ...rest) => {
      const st = await origLstat9(target, ...rest);
      if (target === newWeakTarget && st.isFile()) {
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
          ino: 0, mtimeMs: fixedTs, ctimeMs: fixedTs, birthtimeMs: fixedTs,
        });
      }
      return st;
    });
    const mRenConcurrentSave = t.mock.method(fs, 'rename', async (src, dest, ...rest) => {
      const r = await origRename(src, dest, ...rest);
      if (dest === newWeakTarget) {
        // Simulate another writer saving newer content right after rename before post-stamp check!
        await origWriteFile(newWeakTarget, '{"concurrentSavedNew":true}');
      }
      return r;
    });
    let postStampCaught = null;
    try {
      await atomicWrite(newWeakTarget, '{"initialAttempt":true}');
    } catch (e) {
      postStampCaught = e;
    }
    mRenConcurrentSave.mock.restore();
    mSelectiveWeak.mock.restore();
    mWeakRace.mock.restore();
    assert.ok(postStampCaught && /unrecognized file at commit stamp path/.test(postStampCaught.message));
    assert.ok(Array.isArray(postStampCaught.cleanupErrors) && postStampCaught.cleanupErrors.some(e => /inode identity/.test(e.message)));
    assert.equal(await fs.readFile(newWeakTarget, 'utf8'), '{"concurrentSavedNew":true}');
  }
});

test('review #30 regressions (Round 54): initial rollback build.py race (P1-01), loose-ref gateKey (P1-02), ungated demotion resolution (P1-03), complete gate schema (P1-04), and commit-stamp/verdict invariants (P2-01..P2-03)', async t => {
  const {createHash} = await import('node:crypto');
  const {execFile} = await import('node:child_process');
  const {promisify} = await import('node:util');
  const execFileAsync = promisify(execFile);
  const {
    atomicWrite,
    atomicWriteUnlocked,
    findVisionLauncher,
    readVerifiedCommitStamp,
    resolveLockTicketPrefix,
  } = await import('../server/server-blender.mjs');
  const {
    captureCheckpointViewGateSnapshot,
    checkpoint,
    ensureViewGate,
    removeFileSafe,
  } = await import('../scripts/blender-agent.mjs');
  const {recordArtifact} = await import('../scripts/agent-artifacts.mjs');
  const {createStudioWorkers} = await import('../scripts/agent-studio-workers.mjs');
  const {savePolicy, validateCommittedGateSchema} = await import('../scripts/agent-quality.mjs');

  const hash = b => createHash('sha256').update(b).digest('hex');
  const s90 = modelSettings({clayThreshold: 90, coloringThreshold: 90, materialThreshold: 90});
  const mesh = Buffer.alloc(80);
  mesh.write('Kaydara FBX Binary  \0');
  mesh.writeUInt32LE(7400, 23);
  const script = '# r54\n';

  const pyBin = await findVisionLauncher();
  const pngDir = await tempDir(t);
  const img64 = path.join(pngDir, 'box64.png');
  await runFixturePython(pyBin, [
    '-c',
    'import sys; from PIL import Image, ImageDraw; im = Image.new("RGBA", (64, 64), (255, 255, 255, 255)); ImageDraw.Draw(im).rectangle([12, 10, 51, 53], fill=(40, 60, 90, 255)); im.save(sys.argv[1])',
    img64,
  ]);

  // 1) R54-P1-01: External `build.py` edit occurring DURING initial rollback temp-file preparation
  //    MUST abort rollback (`Builder draft script changed during audit`) and NEVER overwrite the manual edit!
  {
    const wsP101 = await tempDir(t);
    const runP101 = randomUUID();
    await savePolicy(wsP101, runP101, s90);
    const mkCp = async (id, parent, pyCode, sc) => {
      const d = path.join(wsP101, id);
      await fs.mkdir(d, {recursive: true});
      await fs.writeFile(path.join(d, 'model.fbx'), mesh);
      await fs.writeFile(path.join(d, 'build.py'), pyCode);
      const fp = hash(id);
      await fs.writeFile(path.join(d, 'receipt.json'), JSON.stringify({
        id, parent, stage: 'clay', partId: '', faces: 6, sha256: hash(mesh), fingerprint: fp,
        resources: {'build.py': hash(Buffer.from(pyCode, 'utf8'))}, score: sc,
        createdBy: runP101, createdAt: new Date().toISOString(),
      }));
      return {id, fp};
    };
    const cpBest = await mkCp(randomUUID(), null, '#best-v1\n', 89);
    const cpWorse = await mkCp(randomUUID(), cpBest.id, '#worse-v2\n', 72);
    let step = 0;
    const sw = createStudioWorkers({
      dir: wsP101, locale: 'en', assertCurrent() {}, log() {},
      invoke: async ({env}) => {
        if (env.MORPHOGEM_AGENT_ROLE === 'builder') {
          step++;
          const cp = step === 1 ? cpBest : cpWorse;
          await atomicWrite(path.join(wsP101, 'build.py'), step === 1 ? '#best-v1\n' : '#worse-v2\n');
          await atomicWrite(path.join(wsP101, 'selected.json'), JSON.stringify({
            id: cp.id, run: runP101, stage: 'clay', fingerprint: cp.fp,
          }));
          return {conversationId: 'cb54', response: 'built'};
        }
        return {
          conversationId: 'ca54',
          response: 'Regressed\n<!-- MORPHOGEM_AUDIT_JSON {"shapeScore":8,"shapePass":true,"rejectedViews":[]} -->',
        };
      },
    });
    await sw.work({partId: '', folder: wsP101, prompt: '1', env: {MORPHOGEM_AGENT_RUN: runP101}});

    const origWriteFile = fs.writeFile.bind(fs);
    const draftPy = path.join(wsP101, 'build.py');
    let injectedDuringRollbackTmp = false;
    const mWriteTmp = t.mock.method(fs, 'writeFile', async (target, data, ...rest) => {
      const r = await origWriteFile(target, data, ...rest);
      if (!injectedDuringRollbackTmp && typeof target === 'string' &&
          path.dirname(target) === wsP101 && /^\.tmp-/.test(path.basename(target)) &&
          Buffer.isBuffer(data) && data.toString('utf8') === '#best-v1\n') {
        injectedDuringRollbackTmp = true;
        await origWriteFile(draftPy, '#manual-edit-during-initial-rollback-tmp\n');
      }
      return r;
    });
    try {
      await assert.rejects(
        sw.work({partId: '', folder: wsP101, prompt: '2', env: {MORPHOGEM_AGENT_RUN: runP101}}),
        /Builder draft script changed during audit/
      );
    } finally {
      mWriteTmp.mock.restore();
    }
    assert.equal(injectedDuringRollbackTmp, true);
    assert.equal(
      await fs.readFile(draftPy, 'utf8'),
      '#manual-edit-during-initial-rollback-tmp\n',
      'Initial rollback MUST NOT overwrite an intervening manual build.py edit!'
    );
    assert.equal(
      JSON.parse(await fs.readFile(path.join(wsP101, 'selected.json'), 'utf8')).id,
      cpWorse.id,
      'selected.json must remain unrolled when initial build.py restoration aborts!'
    );
  }

  // 2) R54-P1-02: Loose-reference checkpoints (`viewId: null`, whole-model `refs.json` -> `view-gates/loose-<hash>`)
  //    MUST succeed in BOTH `createStudioWorkers.work()` and `resolveQuality()` (both with persisted `gateKey` AND pre-fix legacy receipts)!
  {
    const wsLoose = await tempDir(t);
    const runLoose = randomUUID();
    await savePolicy(wsLoose, runLoose, s90);
    await fs.copyFile(img64, path.join(wsLoose, 'ref_front.png'));
    await fs.copyFile(img64, path.join(wsLoose, 'ref_left.png'));
    const looseRefs = {
      front: path.join(wsLoose, 'ref_front.png'),
      left: path.join(wsLoose, 'ref_left.png'),
    };
    await fs.writeFile(path.join(wsLoose, 'refs.json'), JSON.stringify({front: 'ref_front.png', left: 'ref_left.png'}));

    const snapFolder = path.join(wsLoose, randomUUID());
    await fs.mkdir(snapFolder, {recursive: true});
    const snapRes = await captureCheckpointViewGateSnapshot({
      dir: wsLoose, viewId: null, partId: '', refs: looseRefs, checkpointFolder: snapFolder,
    });
    assert.match(snapRes.gateKey, /^loose-[0-9a-f]{16}$/);
    const looseGate = await ensureViewGate(wsLoose, null, '', looseRefs);
    assert.equal(path.basename(looseGate.gateDir), snapRes.gateKey);

    const mkLooseCp = async ({withExplicitGateKey, withRefsFile}) => {
      const id = randomUUID();
      const d = path.join(wsLoose, id);
      await fs.mkdir(d, {recursive: true});
      await fs.writeFile(path.join(d, 'model.fbx'), mesh);
      await fs.writeFile(path.join(d, 'build.py'), script);
      if (withRefsFile) {
        await fs.writeFile(path.join(d, 'refs.json'), JSON.stringify(looseRefs));
      }
      const diagBytes = Buffer.from(JSON.stringify({
        score: 92, flat_extrusion_veto: false,
        details: [
          {view: 'front', clay_gate_pct: 94, geometry_fit_pct: 94, true_3d_structure_pct: 90},
          {view: 'left', clay_gate_pct: 90, geometry_fit_pct: 90, true_3d_structure_pct: 88},
        ],
        gate_binding: {gate_revision: looseGate.gate_revision, trusted_hash: looseGate.trusted_hash},
      }), 'utf8');
      await fs.writeFile(path.join(d, 'diagnostics.json'), diagBytes);
      const fp = hash(id);
      const rec = {
        id, stage: 'clay', partId: '', viewId: null,
        ...(withExplicitGateKey ? {gateKey: snapRes.gateKey} : {}),
        faces: 6, sha256: hash(mesh), fingerprint: fp, resources: {'build.py': hash(script)},
        evidenceHashes: {'diagnostics.json': hash(diagBytes)}, qualityProtocol: 2, score: 92,
        createdBy: runLoose, createdAt: new Date().toISOString(),
      };
      await fs.writeFile(path.join(d, 'receipt.json'), JSON.stringify(rec));
      return {rec, fp};
    };

    const cpWithGateKey = await mkLooseCp({withExplicitGateKey: true, withRefsFile: true});
    assert.equal((await checkpoint(wsLoose, cpWithGateKey.rec.id)).gateKey, snapRes.gateKey);
    // Also test pre-fix loose checkpoint without `gateKey` AND after removing workspace `refs.json`!
    const cpLegacyLoose = await mkLooseCp({withExplicitGateKey: false, withRefsFile: false});
    await fs.rm(path.join(wsLoose, 'refs.json'), {force: true});

    for (const item of [cpWithGateKey, cpLegacyLoose]) {
      const swLoose = createStudioWorkers({
        dir: wsLoose, locale: 'en', assertCurrent() {}, log() {},
        invoke: async ({env}) => {
          if (env.MORPHOGEM_AGENT_ROLE === 'builder') {
            await atomicWrite(path.join(wsLoose, 'build.py'), script);
            await atomicWrite(path.join(wsLoose, 'selected.json'), JSON.stringify({
              id: item.rec.id, run: runLoose, stage: 'clay', partId: '', viewId: null, fingerprint: item.fp,
            }));
            return {conversationId: 'cLoose', response: 'built'};
          }
          return {
            conversationId: 'aLoose',
            response: 'Good\n<!-- MORPHOGEM_AUDIT_JSON {"shapeScore":9,"shapePass":true,"rejectedViews":[]} -->',
          };
        },
      });
      await swLoose.work({partId: '', folder: wsLoose, prompt: 'loose', env: {MORPHOGEM_AGENT_RUN: runLoose}});
      const audLoose = JSON.parse(await fs.readFile(path.join(wsLoose, `audit-${item.rec.id}.json`), 'utf8'));
      assert.notEqual(audLoose.corruptAudit, true, 'Loose-reference checkpoint MUST NOT be marked corruptAudit!');
      assert.equal(audLoose.gateBound, true);
      assert.equal(audLoose.passed, true);
      const qLoose = await resolveQuality(wsLoose, item.rec, s90);
      assert.equal(qLoose.corruptAudit, false);
      assert.equal(qLoose.passed, true);
      assert.equal(qLoose.effectiveScore, 92);
    }
  }

  // 3) R54-P1-03: Ungated checkpoint WITH a valid `viewId` and audit-rejected weak view (`100` pass on initial audit)
  //    MUST remain `100, passed: true` on subsequent `resolveQuality()` (never `corrupt_audit_record`)!
  {
    const wsUngated = await tempDir(t);
    const runUngated = randomUUID();
    await savePolicy(wsUngated, runUngated, s90);
    await fs.copyFile(img64, path.join(wsUngated, 'v.png'));
    const pvUngated = await recordArtifact(wsUngated, runUngated, {
      stage: 'part_views', partId: 'fin54', partName: 'Fin 54', images: {front: 'v.png', left: 'v.png'},
    }, {baseDir: wsUngated});
    const cpUngatedId = randomUUID();
    const cpUngatedDir = path.join(wsUngated, cpUngatedId);
    await fs.mkdir(cpUngatedDir, {recursive: true});
    await fs.writeFile(path.join(cpUngatedDir, 'model.fbx'), mesh);
    await fs.writeFile(path.join(cpUngatedDir, 'build.py'), script);
    const ungatedDiagBytes = Buffer.from(JSON.stringify({
      score: 80, flat_extrusion_veto: false,
      details: [
        {view: 'front', clay_gate_pct: 100, geometry_fit_pct: 96, true_3d_structure_pct: 92},
        {view: 'left', clay_gate_pct: 60, geometry_fit_pct: 62, true_3d_structure_pct: 65},
      ],
    }), 'utf8');
    await fs.writeFile(path.join(cpUngatedDir, 'diagnostics.json'), ungatedDiagBytes);
    const ungatedFp = hash(cpUngatedId);
    const ungatedRec = {
      id: cpUngatedId, stage: 'clay', partId: 'fin54', partName: 'Fin 54', parent: pvUngated.id, viewId: pvUngated.id,
      faces: 6, sha256: hash(mesh), fingerprint: ungatedFp, resources: {'build.py': hash(script)},
      evidenceHashes: {'diagnostics.json': hash(ungatedDiagBytes)}, qualityProtocol: 2, score: 80,
      createdBy: runUngated, createdAt: new Date().toISOString(),
    };
    await fs.writeFile(path.join(cpUngatedDir, 'receipt.json'), JSON.stringify(ungatedRec));
    const swUngated = createStudioWorkers({
      dir: wsUngated, locale: 'en', assertCurrent() {}, log() {},
      invoke: async ({env}) => {
        if (env.MORPHOGEM_AGENT_ROLE === 'builder') {
          await atomicWrite(path.join(wsUngated, 'build.py'), script);
          await atomicWrite(path.join(wsUngated, 'selected.json'), JSON.stringify({
            id: cpUngatedId, run: runUngated, stage: 'clay', partId: 'fin54', partName: 'Fin 54', viewId: pvUngated.id, fingerprint: ungatedFp,
          }));
          return {conversationId: 'cUng', response: 'built'};
        }
        return {
          conversationId: 'aUng',
          response: 'Left broken\n<!-- MORPHOGEM_AUDIT_JSON {"shapeScore":9,"shapePass":true,"rejectedViews":[{"view":"left","reason":"mirror_flip"}]} -->',
        };
      },
    });
    await swUngated.work({partId: 'fin54', folder: wsUngated, prompt: 'ung', env: {MORPHOGEM_AGENT_RUN: runUngated}});
    const audUngated = JSON.parse(await fs.readFile(path.join(wsUngated, `audit-${cpUngatedId}.json`), 'utf8'));
    assert.equal(audUngated.gateBound, false);
    assert.equal(audUngated.postDemotionScore, 100);
    assert.equal(audUngated.passed, true);

    const qUngatedAfter = await resolveQuality(wsUngated, ungatedRec, s90);
    assert.equal(qUngatedAfter.corruptAudit, false, 'Subsequent resolveQuality MUST NOT mark ungated demotion corrupt!');
    assert.equal(qUngatedAfter.passed, true);
    assert.equal(qUngatedAfter.effectiveScore, 100);
  }

  // 4) R54-P1-04: Incomplete `view_gate.json` schemas (missing `views` map or inconsistent `projection` declarations)
  //    MUST fail closed in `validateCommittedGateSchema`, initial worker audit, AND `resolveQuality()`!
  {
    const wsP104 = await tempDir(t);
    const runP104 = randomUUID();
    await savePolicy(wsP104, runP104, s90);
    await fs.copyFile(img64, path.join(wsP104, 'v.png'));
    const pvP104 = await recordArtifact(wsP104, runP104, {
      stage: 'part_views', partId: 'turret54', partName: 'Turret 54', images: {front: 'v.png', left: 'v.png'},
    }, {baseDir: wsP104});
    const fullGate = await ensureViewGate(wsP104, pvP104.id, 'turret54', {front: img64, left: img64});

    const missingViewsGate = {...fullGate};
    delete missingViewsGate.views;
    delete missingViewsGate.gatePath;
    delete missingViewsGate.gateDir;
    assert.equal(validateCommittedGateSchema(missingViewsGate).ok, false);

    const inconsistentProjGate = {
      ...fullGate,
      trusted_projection_views: ['front'],
      views: {
        ...fullGate.views,
        left: {...fullGate.views.left, projection: 'trusted'},
      },
    };
    assert.equal(validateCommittedGateSchema(inconsistentProjGate).ok, false);

    // Write `missingViewsGate` on disk (`front = 100, left = 84`) and run initial audit rejecting `front`:
    await fs.writeFile(fullGate.gatePath, JSON.stringify(missingViewsGate));
    const cpNoViewsId = randomUUID();
    const cpNoViewsDir = path.join(wsP104, cpNoViewsId);
    await fs.mkdir(cpNoViewsDir, {recursive: true});
    await fs.writeFile(path.join(cpNoViewsDir, 'model.fbx'), mesh);
    await fs.writeFile(path.join(cpNoViewsDir, 'build.py'), script);
    const noViewsDiagBytes = Buffer.from(JSON.stringify({
      score: 92, flat_extrusion_veto: false,
      details: [
        {view: 'front', clay_gate_pct: 100, geometry_fit_pct: 95, true_3d_structure_pct: 92},
        {view: 'left', clay_gate_pct: 84, geometry_fit_pct: 88, true_3d_structure_pct: 86},
      ],
      gate_binding: {gate_revision: fullGate.gate_revision, trusted_hash: fullGate.trusted_hash},
    }), 'utf8');
    await fs.writeFile(path.join(cpNoViewsDir, 'diagnostics.json'), noViewsDiagBytes);
    const nvFp = hash(cpNoViewsId);
    const nvRec = {
      id: cpNoViewsId, stage: 'clay', partId: 'turret54', partName: 'Turret 54', parent: pvP104.id, viewId: pvP104.id,
      faces: 6, sha256: hash(mesh), fingerprint: nvFp, resources: {'build.py': hash(script)},
      evidenceHashes: {'diagnostics.json': hash(noViewsDiagBytes)}, qualityProtocol: 2, score: 92,
      createdBy: runP104, createdAt: new Date().toISOString(),
    };
    await fs.writeFile(path.join(cpNoViewsDir, 'receipt.json'), JSON.stringify(nvRec));
    const swNoViews = createStudioWorkers({
      dir: wsP104, locale: 'en', assertCurrent() {}, log() {},
      invoke: async ({env}) => {
        if (env.MORPHOGEM_AGENT_ROLE === 'builder') {
          await atomicWrite(path.join(wsP104, 'build.py'), script);
          await atomicWrite(path.join(wsP104, 'selected.json'), JSON.stringify({
            id: cpNoViewsId, run: runP104, stage: 'clay', partId: 'turret54', partName: 'Turret 54', viewId: pvP104.id, fingerprint: nvFp,
          }));
          return {conversationId: 'cNv', response: 'built'};
        }
        return {
          conversationId: 'aNv',
          response: 'Reject front\n<!-- MORPHOGEM_AUDIT_JSON {"shapeScore":9,"shapePass":true,"rejectedViews":[{"view":"front","reason":"bad_front"}]} -->',
        };
      },
    });
    await swNoViews.work({partId: 'turret54', folder: wsP104, prompt: 'nv', env: {MORPHOGEM_AGENT_RUN: runP104}});
    const audNoViews = JSON.parse(await fs.readFile(path.join(wsP104, `audit-${cpNoViewsId}.json`), 'utf8'));
    assert.equal(audNoViews.corruptAudit, true, 'Missing views map on current-format gate MUST fail closed on initial audit!');
    assert.equal(audNoViews.passed, false);
    const qNoViews = await resolveQuality(wsP104, nvRec, s90);
    assert.equal(qNoViews.corruptAudit, true);
    assert.equal(qNoViews.passed, false);
  }

  // 5) R54-P2-01, R54-P2-02, R54-P2-03:
  {
    const wsP2 = await tempDir(t);
    const origLstat = fs.lstat.bind(fs);
    const origMkdir = fs.mkdir.bind(fs);
    const fixedTs = 1700000000000;
    const mWeak = t.mock.method(fs, 'lstat', async (target, ...rest) => {
      const st = await origLstat(target, ...rest);
      if (typeof target === 'string' && target.startsWith(wsP2) && st.isFile()) {
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
          ino: 0, mtimeMs: fixedTs, ctimeMs: fixedTs, birthtimeMs: fixedTs,
        });
      }
      return st;
    });

    const infoCache = new Map();
    const isFlatKind = async (target, dirPath, base, kind) => {
      if (typeof target !== 'string') return false;
      const full = path.join(dirPath, base);
      if (!infoCache.has(full)) infoCache.set(full, await resolveLockTicketPrefix(full));
      const info = infoCache.get(full);
      return path.dirname(target) === info.shardDir && path.basename(target).startsWith(`${info.prefix}${kind}-`);
    };

    // R54-P2-01: Commit-stamp lock release fails across all 6 attempts -> uncommitted stamp entry IS rolled back!
    const targetRelFail = path.join(wsP2, 'stamp-rel-fail.json');
    await atomicWrite(targetRelFail, '{"v":1}');
    const prevStamp = await readVerifiedCommitStamp(targetRelFail);
    assert.match(prevStamp, /^[0-9a-f-]{36}$/i);

    let stampRelFails = 0;
    const mFail6Rel = t.mock.method(fs, 'mkdir', async (target, ...rest) => {
      if (stampRelFails < 6 && await isFlatKind(target, wsP2, '.cstamp-stamp-rel-fail.json.tok', 'rel')) {
        stampRelFails++;
        const e = new Error('EACCES: commit-stamp lock release denied');
        e.code = 'EACCES';
        throw e;
      }
      return origMkdir(target, ...rest);
    });
    await assert.rejects(atomicWrite(targetRelFail, '{"v":2}'), {code: 'EACCES'});
    mFail6Rel.mock.restore();
    assert.equal(stampRelFails, 6);
    assert.equal(await fs.readFile(targetRelFail, 'utf8'), '{"v":1}');
    assert.equal(
      await readVerifiedCommitStamp(targetRelFail),
      prevStamp,
      'Previous commit stamp MUST be restored when commit-stamp lock release fails!'
    );

    // Also verify persistent EACCES across rollback release too attaches cleanupErrors while still rolling back the stamp!
    const mFailAllRel = t.mock.method(fs, 'mkdir', async (target, ...rest) => {
      if (await isFlatKind(target, wsP2, '.cstamp-stamp-rel-fail.json.tok', 'rel')) {
        const e = new Error('EACCES: persistent stamp lock release denied');
        e.code = 'EACCES';
        throw e;
      }
      return origMkdir(target, ...rest);
    });
    let persErr = null;
    try {
      await atomicWrite(targetRelFail, '{"v":3}');
    } catch (e) {
      persErr = e;
    } finally {
      mFailAllRel.mock.restore();
    }
    assert.equal(persErr?.code, 'EACCES');
    assert.ok(Array.isArray(persErr?.cleanupErrors) && persErr.cleanupErrors.length > 0);
    assert.equal(await fs.readFile(targetRelFail, 'utf8'), '{"v":1}');
    assert.equal(await readVerifiedCommitStamp(targetRelFail), prevStamp);

    // R54-P2-02: Pre-existing empty `.cstamp-preempty.json.tok` directory MUST NOT be removed on stamp rollback!
    const targetPreEmpty = path.join(wsP2, 'preempty.json');
    const preEmptyStampDir = path.join(wsP2, '.cstamp-preempty.json.tok');
    await origMkdir(preEmptyStampDir);
    const rejPreEmpty = await atomicWriteUnlocked(targetPreEmpty, Buffer.from('{"x":1}'), {
      verifyBeforeRename: ({phase}) => (phase === 'pre_rename' ? {ok: false} : {ok: true}),
    });
    assert.equal(rejPreEmpty.committed, false);
    assert.equal(
      await origLstat(preEmptyStampDir).then(s => s.isDirectory(), () => false),
      true,
      'Pre-existing empty .cstamp-*.tok directory MUST be preserved!'
    );
    assert.deepEqual(await fs.readdir(preEmptyStampDir), []);

    // Whereas a newly-created `.cstamp-newdir.json.tok` directory IS removed on rollback:
    const targetNewStamp = path.join(wsP2, 'newdir.json');
    const newStampDir = path.join(wsP2, '.cstamp-newdir.json.tok');
    const rejNewDir = await atomicWriteUnlocked(targetNewStamp, Buffer.from('{"x":1}'), {
      verifyBeforeRename: ({phase}) => (phase === 'pre_rename' ? {ok: false} : {ok: true}),
    });
    assert.equal(rejNewDir.committed, false);
    assert.equal(await origLstat(newStampDir).then(() => true, () => false), false);

    mWeak.mock.restore();

    // R54-P2-03: Inherited `ok` / non-plain prototype verdicts MUST be rejected in BOTH `atomicWriteUnlocked` and `removeFileSafe`!
    const targetProto = path.join(wsP2, 'proto-guard.json');
    await fs.writeFile(targetProto, '{"orig":true}');
    class NonPlainOk {
      constructor() {
        this.ok = true;
      }
    }
    for (const badVerdict of [
      Object.create({ok: true}),
      new NonPlainOk(),
      Object.assign(Object.create({finalSyncCheck: () => true}), {ok: true}),
    ]) {
      const res = await atomicWriteUnlocked(targetProto, Buffer.from('{"overwritten":true}'), {
        verifyBeforeRename: () => badVerdict,
      });
      assert.equal(res.committed, false, 'Inherited or non-plain verdict MUST NOT authorize replacement!');
      assert.equal(await fs.readFile(targetProto, 'utf8'), '{"orig":true}');
    }

    await removeFileSafe(targetProto, {
      verifyBeforeAttempt: () => Object.create({abort: false}),
    });
    assert.equal(
      await fs.readFile(targetProto, 'utf8'),
      '{"orig":true}',
      'Inherited abort:false verdict MUST NOT authorize file deletion!'
    );
  }
});

test('review #31 regressions (Round 55): legacy loose-gate provenance (P1-01), loose-gate repair lineage isolation (P1-02), receipt gate revalidation during audit (P1-03), and stamp parent directory ownership (P2-01)', async t => {
  const {createHash} = await import('node:crypto');
  const {execFile} = await import('node:child_process');
  const {promisify} = await import('node:util');
  const execFileAsync = promisify(execFile);
  const {
    atomicWrite,
    atomicWriteUnlocked,
    findVisionLauncher,
  } = await import('../server/server-blender.mjs');
  const {ensureViewGate} = await import('../scripts/blender-agent.mjs');
  const {createStudioWorkers} = await import('../scripts/agent-studio-workers.mjs');
  const {savePolicy} = await import('../scripts/agent-quality.mjs');

  const hash = b => createHash('sha256').update(b).digest('hex');
  const s90 = modelSettings({clayThreshold: 90, coloringThreshold: 90, materialThreshold: 90});
  const mesh = Buffer.alloc(80);
  mesh.write('Kaydara FBX Binary  \0');
  mesh.writeUInt32LE(7400, 23);
  const script = '# r55\n';

  const pyBin = await findVisionLauncher();
  const imgDir = await tempDir(t);
  const imgA = path.join(imgDir, 'imgA.png');
  const imgB = path.join(imgDir, 'imgB.png');
  await runFixturePython(pyBin, [
    '-c',
    [
      'import sys; from PIL import Image, ImageDraw',
      'a = Image.new("RGBA", (64, 64), (255, 255, 255, 255)); ImageDraw.Draw(a).rectangle([10, 8, 53, 55], fill=(35, 65, 95, 255)); a.save(sys.argv[1])',
      'b = Image.new("RGBA", (64, 64), (255, 255, 255, 255)); ImageDraw.Draw(b).rectangle([16, 14, 47, 49], fill=(115, 45, 55, 255)); b.save(sys.argv[2])',
    ].join('; '),
    imgA,
    imgB,
  ]);

  // 1) R55-P1-01: Legacy loose-reference checkpoint (`viewId: null`, no `gateKey` in receipt) MUST establish gate identity
  //    from trustworthy checkpoint provenance (`gate_binding`), rejecting unrelated gates and mutable `refs.json` drift while
  //    preserving legitimate subsequent demotions of the original gate!
  {
    const wsP101 = await tempDir(t);
    const runP101 = randomUUID();
    await savePolicy(wsP101, runP101, s90);
    const refFront = path.join(wsP101, 'ref_front.png');
    const refLeft = path.join(wsP101, 'ref_left.png');
    await fs.copyFile(imgA, refFront);
    await fs.copyFile(imgA, refLeft);
    await fs.writeFile(path.join(wsP101, 'refs.json'), JSON.stringify({front: 'ref_front.png', left: 'ref_left.png'}));

    const gateOrig = await ensureViewGate(wsP101, null, '', {front: refFront, left: refLeft});
    const gateOrigKey = path.basename(gateOrig.gateDir);

    // Create a second unrelated loose gate from different reference images (`imgB`) where `left` is demoted (`trusted = ['front']`):
    await fs.copyFile(imgB, refFront);
    await fs.copyFile(imgB, refLeft);
    const gateUnrelated = await ensureViewGate(wsP101, null, '', {front: refFront, left: refLeft});
    const gateUnrelatedKey = path.basename(gateUnrelated.gateDir);
    assert.notEqual(gateOrigKey, gateUnrelatedKey);
    const demUnrelFile = path.join(gateUnrelated.gateDir, 'demote-left.json');
    await fs.writeFile(demUnrelFile, JSON.stringify({rejected_views: [{view: 'left', reason: 'bad_left'}]}));
    await runFixturePython(pyBin, [
      '-B', path.join(process.cwd(), 'atomic_blender_mcp', 'agent_view_gate.py'),
      '--out-dir', gateUnrelated.gateDir, '--demote-json', demUnrelFile,
    ]);
    await fs.rm(demUnrelFile, {force: true});

    // Build legacy checkpoint bound to `gateOrig` (`front = 100, left = 40` -> script 70, blind 90 -> fused 76, Failed):
    const cpLegId = randomUUID();
    const cpLegDir = path.join(wsP101, cpLegId);
    await fs.mkdir(cpLegDir, {recursive: true});
    await fs.writeFile(path.join(cpLegDir, 'model.fbx'), mesh);
    await fs.writeFile(path.join(cpLegDir, 'build.py'), script);
    // Notice `<id>/refs.json` and `<dir>/refs.json` point to `ref_front.png` / `ref_left.png`, which NOW hold `imgB` (`gateUnrelated`)!
    await fs.writeFile(path.join(cpLegDir, 'refs.json'), JSON.stringify({front: refFront, left: refLeft}));
    const legDiagBytes = Buffer.from(JSON.stringify({
      score: 70, flat_extrusion_veto: false,
      details: [
        {view: 'front', clay_gate_pct: 100, geometry_fit_pct: 96, true_3d_structure_pct: 92},
        {view: 'left', clay_gate_pct: 40, geometry_fit_pct: 52, true_3d_structure_pct: 58},
      ],
      gate_binding: {gate_revision: gateOrig.gate_revision, trusted_hash: gateOrig.trusted_hash},
    }), 'utf8');
    await fs.writeFile(path.join(cpLegDir, 'diagnostics.json'), legDiagBytes);
    const cpLegRec = {
      id: cpLegId, stage: 'clay', partId: '', viewId: null,
      faces: 6, sha256: hash(mesh), fingerprint: hash(cpLegId), resources: {'build.py': hash(script)},
      evidenceHashes: {'diagnostics.json': hash(legDiagBytes)}, qualityProtocol: 2, score: 70,
      createdBy: runP101, createdAt: new Date().toISOString(),
    };
    await fs.writeFile(path.join(cpLegDir, 'receipt.json'), JSON.stringify(cpLegRec));
    await fs.writeFile(path.join(wsP101, `audit-${cpLegId}.json`), JSON.stringify({
      id: cpLegId, schemaVersion: 2, proofVerified: true,
      agentScore: 90, rubric: {shape: 9, volume: 9, clean: 9}, weakest: 9,
    }));

    // Scenario A: References changed to `gateUnrelated` while `gateOrig` remains available -> MUST resolve `gateOrig` (`76, Failed`, NOT `97, Passed`)!
    const qChangedRefs = await resolveQuality(wsP101, cpLegRec, s90);
    assert.equal(qChangedRefs.corruptAudit, false);
    assert.equal(qChangedRefs.fusedScore, 76);
    assert.equal(qChangedRefs.passed, false);

    // Scenario B: Legitimate subsequent demotion of `gateOrig` itself (`left` rejected -> `gate_revision = 2` on same aligned images) -> MUST succeed (`97, Passed`)!
    const demOrigFile = path.join(gateOrig.gateDir, 'demote-orig-left.json');
    await fs.writeFile(demOrigFile, JSON.stringify({rejected_views: [{view: 'left', reason: 'audit_rejected'}]}));
    await runFixturePython(pyBin, [
      '-B', path.join(process.cwd(), 'atomic_blender_mcp', 'agent_view_gate.py'),
      '--out-dir', gateOrig.gateDir, '--demote-json', demOrigFile,
    ]);
    await fs.rm(demOrigFile, {force: true});
    const qLegitDemotion = await resolveQuality(wsP101, cpLegRec, s90);
    assert.equal(qLegitDemotion.corruptAudit, false);
    assert.equal(qLegitDemotion.scoringBase, 100);
    assert.equal(qLegitDemotion.fusedScore, 97);
    assert.equal(qLegitDemotion.passed, true);

    // Scenario C: Delete `gateOrig` so ONLY `gateUnrelated` remains available -> MUST fail closed (`corruptAudit: true, passed: false`, NOT `97, Passed`)!
    await fs.rm(gateOrig.gateDir, {recursive: true, force: true});
    const qOnlyUnrelated = await resolveQuality(wsP101, cpLegRec, s90);
    assert.equal(qOnlyUnrelated.corruptAudit, true, 'Sole unrelated loose gate MUST NOT turn a failed checkpoint into passing!');
    assert.equal(qOnlyUnrelated.passed, false);
    assert.equal(qOnlyUnrelated.effectiveScore, null);
  }

  // 2) R55-P1-02: Repair history MUST isolate different loose-reference gates (never rolling back across gate boundaries)
  //    while still rolling back regressions within the SAME loose-reference gate!
  {
    const wsP102 = await tempDir(t);
    const runP102 = randomUUID();
    await savePolicy(wsP102, runP102, s90);
    const gateA = await ensureViewGate(wsP102, null, '', {front: imgA, left: imgA});
    const gateB = await ensureViewGate(wsP102, null, '', {front: imgB, left: imgB});
    const gateKeyA = path.basename(gateA.gateDir);
    const gateKeyB = path.basename(gateB.gateDir);
    assert.notEqual(gateKeyA, gateKeyB);

    const mkLooseAttempt = async (parent, gateObj, gKey, pyCode, sc) => {
      const id = randomUUID();
      const d = path.join(wsP102, id);
      await fs.mkdir(d, {recursive: true});
      await fs.writeFile(path.join(d, 'model.fbx'), mesh);
      await fs.writeFile(path.join(d, 'build.py'), pyCode);
      const diagBytes = Buffer.from(JSON.stringify({
        score: sc, flat_extrusion_veto: false,
        details: [
          {view: 'front', clay_gate_pct: sc, geometry_fit_pct: sc, true_3d_structure_pct: sc},
          {view: 'left', clay_gate_pct: sc, geometry_fit_pct: sc, true_3d_structure_pct: sc},
        ],
        gate_binding: {gate_revision: gateObj.gate_revision, trusted_hash: gateObj.trusted_hash},
      }), 'utf8');
      await fs.writeFile(path.join(d, 'diagnostics.json'), diagBytes);
      const fp = hash(id);
      await fs.writeFile(path.join(d, 'receipt.json'), JSON.stringify({
        id, parent, stage: 'clay', partId: '', viewId: null, gateKey: gKey,
        faces: 6, sha256: hash(mesh), fingerprint: fp,
        resources: {'build.py': hash(Buffer.from(pyCode, 'utf8'))},
        evidenceHashes: {'diagnostics.json': hash(diagBytes)}, qualityProtocol: 2, score: sc,
        createdBy: runP102, createdAt: new Date().toISOString(),
      }));
      return {id, fp, pyCode};
    };

    const cpA = await mkLooseAttempt(null, gateA, gateKeyA, '#gateA-96\n', 96);
    const cpB = await mkLooseAttempt(cpA.id, gateB, gateKeyB, '#gateB-89\n', 89);
    const cpC = await mkLooseAttempt(cpB.id, gateB, gateKeyB, '#gateB-74\n', 74);

    let turnIdx = 0;
    const attempts = [cpA, cpB, cpC];
    const sw102 = createStudioWorkers({
      dir: wsP102, locale: 'en', assertCurrent() {}, log() {},
      invoke: async ({env}) => {
        if (env.MORPHOGEM_AGENT_ROLE === 'builder') {
          const cur = attempts[turnIdx++];
          await atomicWrite(path.join(wsP102, 'build.py'), cur.pyCode);
          await atomicWrite(path.join(wsP102, 'selected.json'), JSON.stringify({
            id: cur.id, run: runP102, stage: 'clay', partId: '', viewId: null, fingerprint: cur.fp,
          }));
          return {conversationId: 'cb102', response: 'built'};
        }
        return {
          conversationId: 'ca102',
          response: 'Audit\n<!-- MORPHOGEM_AUDIT_JSON {"shapeScore":9,"shapePass":true,"rejectedViews":[]} -->',
        };
      },
    });

    const r1 = await sw102.work({partId: '', folder: wsP102, prompt: '1', env: {MORPHOGEM_AGENT_RUN: runP102}});
    assert.equal(r1.rolledBack, false);

    // Turn 2 (`cpB` on `gateKeyB`, score 89 < 96 of `cpA` on `gateKeyA`): MUST NOT cross gate boundary into `cpA`!
    const r2 = await sw102.work({partId: '', folder: wsP102, prompt: '2', env: {MORPHOGEM_AGENT_RUN: runP102}});
    assert.equal(r2.rolledBack, false, 'Checkpoint B on gate B MUST NOT roll back to checkpoint A on gate A!');
    assert.equal(await fs.readFile(path.join(wsP102, 'build.py'), 'utf8'), '#gateB-89\n');
    assert.equal(JSON.parse(await fs.readFile(path.join(wsP102, 'selected.json'), 'utf8')).id, cpB.id);

    // Turn 3 (`cpC` on `gateKeyB`, score 74 < 89 of `cpB` on `gateKeyB`): MUST roll back to `cpB` (never `cpA`)!
    const r3 = await sw102.work({partId: '', folder: wsP102, prompt: '3', env: {MORPHOGEM_AGENT_RUN: runP102}});
    assert.equal(r3.rolledBack, true);
    assert.equal(await fs.readFile(path.join(wsP102, 'build.py'), 'utf8'), '#gateB-89\n');
    assert.equal(JSON.parse(await fs.readFile(path.join(wsP102, 'selected.json'), 'utf8')).id, cpB.id);
  }

  // 3) R55-P1-03: Receipt `gateKey` mutated during audit callback MUST fail checkpoint revalidation
  //    (`Checkpoint changed during audit`) without mutating the old gate or persisting an audit against the wrong gate!
  {
    const wsP103 = await tempDir(t);
    const runP103 = randomUUID();
    await savePolicy(wsP103, runP103, s90);
    const gate100 = await ensureViewGate(wsP103, null, '', {front: imgA, left: imgA});
    const gate70 = await ensureViewGate(wsP103, null, '', {front: imgB, left: imgB});
    const key100 = path.basename(gate100.gateDir);
    const key70 = path.basename(gate70.gateDir);
    // On `gate100`, demote `left` ahead of time so only `front` (`100`) is trusted, whereas `gate70` trusts `front` (`100`) + `left` (`40`) = `70`:
    const demLeft100 = path.join(gate100.gateDir, 'dem100.json');
    await fs.writeFile(demLeft100, JSON.stringify({rejected_views: [{view: 'left', reason: 'pre_demoted'}]}));
    await runFixturePython(pyBin, [
      '-B', path.join(process.cwd(), 'atomic_blender_mcp', 'agent_view_gate.py'),
      '--out-dir', gate100.gateDir, '--demote-json', demLeft100,
    ]);
    await fs.rm(demLeft100, {force: true});
    const gate100RevBefore = JSON.parse(await fs.readFile(gate100.gatePath, 'utf8')).gate_revision;

    const cp103Id = randomUUID();
    const cp103Dir = path.join(wsP103, cp103Id);
    await fs.mkdir(cp103Dir, {recursive: true});
    await fs.writeFile(path.join(cp103Dir, 'model.fbx'), mesh);
    await fs.writeFile(path.join(cp103Dir, 'build.py'), script);
    const diag103Bytes = Buffer.from(JSON.stringify({
      score: 100, flat_extrusion_veto: false,
      details: [{view: 'front', clay_gate_pct: 100, geometry_fit_pct: 96, true_3d_structure_pct: 92}],
      advisory_details: [{view: 'left', clay_gate_pct: 40, geometry_fit_pct: 52, true_3d_structure_pct: 58}],
      gate_binding: {gate_revision: gate100RevBefore, trusted_hash: JSON.parse(await fs.readFile(gate100.gatePath, 'utf8')).trusted_hash},
    }), 'utf8');
    await fs.writeFile(path.join(cp103Dir, 'diagnostics.json'), diag103Bytes);
    const fp103 = hash(cp103Id);
    const rec103 = {
      id: cp103Id, stage: 'clay', partId: '', viewId: null, gateKey: key100,
      faces: 6, sha256: hash(mesh), fingerprint: fp103, resources: {'build.py': hash(script)},
      evidenceHashes: {'diagnostics.json': hash(diag103Bytes)}, qualityProtocol: 2, score: 100,
      createdBy: runP103, createdAt: new Date().toISOString(),
    };
    const rec103File = path.join(cp103Dir, 'receipt.json');
    await fs.writeFile(rec103File, JSON.stringify(rec103));

    const sw103 = createStudioWorkers({
      dir: wsP103, locale: 'en', assertCurrent() {}, log() {},
      invoke: async ({env}) => {
        if (env.MORPHOGEM_AGENT_ROLE === 'builder') {
          await atomicWrite(path.join(wsP103, 'build.py'), script);
          await atomicWrite(path.join(wsP103, 'selected.json'), JSON.stringify({
            id: cp103Id, run: runP103, stage: 'clay', partId: '', viewId: null, fingerprint: fp103,
          }));
          return {conversationId: 'cb103', response: 'built'};
        }
        // Mutate ONLY `receipt.json`'s `gateKey` from `key100` to `key70` during the audit callback!
        await fs.writeFile(rec103File, JSON.stringify({...rec103, gateKey: key70}));
        return {
          conversationId: 'ca103',
          response: 'Audit\n<!-- MORPHOGEM_AUDIT_JSON {"shapeScore":9,"shapePass":true,"rejectedViews":[]} -->',
        };
      },
    });
    await assert.rejects(
      sw103.work({partId: '', folder: wsP103, prompt: '103', env: {MORPHOGEM_AGENT_RUN: runP103}}),
      /Checkpoint changed during audit/
    );
    assert.equal(
      await fs.lstat(path.join(wsP103, `audit-${cp103Id}.json`)).then(() => true, () => false),
      false,
      'Worker MUST NOT persist an audit record when receipt gateKey changed during audit!'
    );
    const updatedRec103 = JSON.parse(await fs.readFile(rec103File, 'utf8'));
    const q103 = await resolveQuality(wsP103, updatedRec103, s90);
    assert.equal(q103.passed, false);
  }

  // 4) R55-P2-01: Prepared-stamp rollback MUST verify parent directory inode ownership BEFORE removing any stamp entry
  //    or empty directory, and MUST preserve replacement directories when inode identity is unavailable or birth timestamps are zero!
  {
    const wsP201 = await tempDir(t);
    const origLstat = fs.lstat.bind(fs);
    const origMkdir = fs.mkdir.bind(fs);
    const origRm = fs.rm.bind(fs);
    const fixedTs = 1700000000000;

    // Probe A: Pre-existing stamp directory replaced with a DIFFERENT directory inode containing the exact same `mgcs1-*` entry name!
    const targetSwap = path.join(wsP201, 'swap-parent.json');
    const stampSwapDir = path.join(wsP201, '.cstamp-swap-parent.json.tok');
    await origMkdir(stampSwapDir);
    const origStampIno = (await origLstat(stampSwapDir)).ino;
    assert.ok(origStampIno > 0);

    const mWeakFileOnly = t.mock.method(fs, 'lstat', async (target, ...rest) => {
      const st = await origLstat(target, ...rest);
      if (typeof target === 'string' && target.startsWith(wsP201) && st.isFile()) {
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
          ino: 0, mtimeMs: fixedTs, ctimeMs: fixedTs, birthtimeMs: fixedTs,
        });
      }
      return st;
    });

    let replacementDirIno = 0;
    let swappedEntryPath = '';
    const stampSwapAsideDir = path.join(wsP201, '.cstamp-swap-parent-aside.tok');
    const origRenameP201 = fs.rename.bind(fs);
    const resSwap = await atomicWriteUnlocked(targetSwap, Buffer.from('{"s":1}'), {
      verifyBeforeRename: async ({phase, preparedCommitToken}) => {
        if (phase !== 'pre_rename') return {ok: true};
        const entryName = `mgcs1-000000000001-${preparedCommitToken}`;
        // Rename the original directory aside so its inode remains allocated and CANNOT be reused (`Round 56 P2-02`)!
        await origRenameP201(stampSwapDir, stampSwapAsideDir);
        await origMkdir(stampSwapDir);
        replacementDirIno = (await origLstat(stampSwapDir)).ino;
        swappedEntryPath = path.join(stampSwapDir, entryName);
        await origMkdir(swappedEntryPath);
        return {ok: false};
      },
    });
    mWeakFileOnly.mock.restore();
    assert.equal(resSwap.committed, false);
    assert.ok(Array.isArray(resSwap.cleanupErrors) && resSwap.cleanupErrors.length > 0);
    assert.notEqual(replacementDirIno, origStampIno);
    assert.equal(
      await origLstat(swappedEntryPath).then(s => s.isDirectory(), () => false),
      true,
      'Rollback MUST NOT remove an entry from a replacement parent directory with a different inode!'
    );
    await origRm(stampSwapAsideDir, {recursive: true, force: true});

    // Probe B: Unavailable inode identity (`ino: 0` on ALL files AND directories) and zero birth timestamps (`birthtimeMs: 0`)
    // with an unrelated empty replacement directory -> rollback MUST preserve the replacement directory!
    const targetZero = path.join(wsP201, 'zero-ino-dir.json');
    const stampZeroDir = path.join(wsP201, '.cstamp-zero-ino-dir.json.tok');
    const mZeroAll = t.mock.method(fs, 'lstat', async (target, ...rest) => {
      const st = await origLstat(target, ...rest);
      if (typeof target === 'string' && target.startsWith(wsP201)) {
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
          ino: 0, dev: 0, mtimeMs: 0, ctimeMs: 0, birthtimeMs: 0,
        });
      }
      return st;
    });
    const resZero = await atomicWriteUnlocked(targetZero, Buffer.from('{"z":1}'), {
      verifyBeforeRename: async ({phase}) => {
        if (phase !== 'pre_rename') return {ok: true};
        await origRm(stampZeroDir, {recursive: true, force: true});
        await origMkdir(stampZeroDir);
        return {ok: false};
      },
    });
    mZeroAll.mock.restore();
    assert.equal(resZero.committed, false);
    assert.ok(Array.isArray(resZero.cleanupErrors) && resZero.cleanupErrors.length > 0);
    assert.equal(
      await origLstat(stampZeroDir).then(s => s.isDirectory(), () => false),
      true,
      'Rollback MUST preserve replacement directory when reliable directory inode ownership cannot be established!'
    );
  }
});

test('review #32 regressions (Round 56): ambiguous legacy gate tie-break rejection (P1-01), live trusted_hash verification (P1-02), re-audit legacy gate preservation (P1-03), historical rollback gate revalidation (P1-04), nested receipt.quality veto revalidation (P1-05), transactional tracker rollback on audit EIO (P1-06), and unsealed prepared commit stamps (P2-01)', async t => {
  const {createHash} = await import('node:crypto');
  const {execFile} = await import('node:child_process');
  const {promisify} = await import('node:util');
  const execFileAsync = promisify(execFile);
  const {
    atomicWrite,
    atomicWriteUnlocked,
    findVisionLauncher,
    readVerifiedCommitStamp,
  } = await import('../server/server-blender.mjs');
  const {ensureViewGate} = await import('../scripts/blender-agent.mjs');
  const {createStudioWorkers} = await import('../scripts/agent-studio-workers.mjs');
  const {savePolicy} = await import('../scripts/agent-quality.mjs');

  const hash = b => createHash('sha256').update(b).digest('hex');
  const s90 = modelSettings({clayThreshold: 90, coloringThreshold: 90, materialThreshold: 90});
  const mesh = Buffer.alloc(80);
  mesh.write('Kaydara FBX Binary  \0');
  mesh.writeUInt32LE(7400, 23);
  const script = '# r56\n';

  const pyBin = await findVisionLauncher();
  const imgDir = await tempDir(t);
  const img1 = path.join(imgDir, 'img1.png');
  const img1Meta = path.join(imgDir, 'img1_meta.png');
  const img2 = path.join(imgDir, 'img2.png');
  await runFixturePython(pyBin, [
    '-c',
    [
      'import sys; from PIL import Image, ImageDraw, PngImagePlugin',
      'a = Image.new("RGBA", (64, 64), (255, 255, 255, 255)); ImageDraw.Draw(a).rectangle([10, 8, 53, 55], fill=(35, 65, 95, 255))',
      'a.save(sys.argv[1])',
      'meta = PngImagePlugin.PngInfo(); meta.add_text("Comment", "metadata-only-difference")',
      'a.save(sys.argv[2], pnginfo=meta)',
      'b = Image.new("RGBA", (64, 64), (255, 255, 255, 255)); ImageDraw.Draw(b).rectangle([16, 14, 47, 49], fill=(120, 45, 55, 255)); b.save(sys.argv[3])',
    ].join('; '),
    img1,
    img1Meta,
    img2,
  ]);
  assert.notEqual(hash(await fs.readFile(img1)), hash(await fs.readFile(img1Meta)));

  // 1) R56-P1-01: Two loose gates producing identical aligned images (different source file metadata hashes, different demotions)
  //    MUST fail closed on legacy ambiguity rather than flipping between 76/Failed and 97/Passed via mutable `refs.json`!
  {
    const ws101 = await tempDir(t);
    const run101 = randomUUID();
    await savePolicy(ws101, run101, s90);
    const refF = path.join(ws101, 'ref_front.png');
    const refL = path.join(ws101, 'ref_left.png');
    await fs.copyFile(img1, refF);
    await fs.copyFile(img1, refL);
    const g1 = await ensureViewGate(ws101, null, '', {front: refF, left: refL});

    await fs.copyFile(img1Meta, refF);
    await fs.copyFile(img1Meta, refL);
    const g2 = await ensureViewGate(ws101, null, '', {front: refF, left: refL});
    assert.notEqual(path.basename(g1.gateDir), path.basename(g2.gateDir));
    const demG2 = path.join(g2.gateDir, 'dem.json');
    await fs.writeFile(demG2, JSON.stringify({rejected_views: [{view: 'left', reason: 'demoted'}]}));
    await runFixturePython(pyBin, [
      '-B', path.join(process.cwd(), 'atomic_blender_mcp', 'agent_view_gate.py'),
      '--out-dir', g2.gateDir, '--demote-json', demG2,
    ]);
    await fs.rm(demG2, {force: true});

    const cpAmbId = randomUUID();
    const cpAmbDir = path.join(ws101, cpAmbId);
    await fs.mkdir(cpAmbDir, {recursive: true});
    await fs.writeFile(path.join(cpAmbDir, 'model.fbx'), mesh);
    await fs.writeFile(path.join(cpAmbDir, 'build.py'), script);
    await fs.writeFile(path.join(cpAmbDir, 'refs.json'), JSON.stringify({front: refF, left: refL}));
    const ambDiag = Buffer.from(JSON.stringify({
      score: 70, flat_extrusion_veto: false,
      details: [
        {view: 'front', clay_gate_pct: 100, geometry_fit_pct: 96, true_3d_structure_pct: 92},
        {view: 'left', clay_gate_pct: 40, geometry_fit_pct: 52, true_3d_structure_pct: 58},
      ],
      gate_binding: {gate_revision: g1.gate_revision, trusted_hash: g1.trusted_hash},
    }), 'utf8');
    await fs.writeFile(path.join(cpAmbDir, 'diagnostics.json'), ambDiag);
    const ambRec = {
      id: cpAmbId, stage: 'clay', partId: '', viewId: null,
      faces: 6, sha256: hash(mesh), fingerprint: hash(cpAmbId), resources: {'build.py': hash(script)},
      evidenceHashes: {'diagnostics.json': hash(ambDiag)}, qualityProtocol: 2, score: 70,
      createdBy: run101, createdAt: new Date().toISOString(),
    };
    await fs.writeFile(path.join(cpAmbDir, 'receipt.json'), JSON.stringify(ambRec));
    await fs.writeFile(path.join(ws101, `audit-${cpAmbId}.json`), JSON.stringify({
      id: cpAmbId, schemaVersion: 2, proofVerified: true,
      agentScore: 90, rubric: {shape: 9, volume: 9, clean: 9}, weakest: 9,
    }));

    const qAmbChanged = await resolveQuality(ws101, ambRec, s90);
    assert.equal(qAmbChanged.corruptAudit, true, 'Ambiguous legacy loose-gate matches MUST fail closed!');
    assert.equal(qAmbChanged.passed, false);
  }

  // 2) R56-P1-02: Modifying `trusted_geometry_views` / `views` states while retaining original `trusted_hash` & `gate_revision`
  //    MUST fail closed (never turning 76/Failed into 97/Passed via exact-hash shortcut)!
  {
    const ws102 = await tempDir(t);
    const run102 = randomUUID();
    await savePolicy(ws102, run102, s90);
    const gOrig = await ensureViewGate(ws102, null, '', {front: img1, left: img1});
    const cpId = randomUUID();
    const cpDir = path.join(ws102, cpId);
    await fs.mkdir(cpDir, {recursive: true});
    await fs.writeFile(path.join(cpDir, 'model.fbx'), mesh);
    await fs.writeFile(path.join(cpDir, 'build.py'), script);
    const diagBytes = Buffer.from(JSON.stringify({
      score: 70, flat_extrusion_veto: false,
      details: [
        {view: 'front', clay_gate_pct: 100, geometry_fit_pct: 96, true_3d_structure_pct: 92},
        {view: 'left', clay_gate_pct: 40, geometry_fit_pct: 52, true_3d_structure_pct: 58},
      ],
      gate_binding: {gate_revision: gOrig.gate_revision, trusted_hash: gOrig.trusted_hash},
    }), 'utf8');
    await fs.writeFile(path.join(cpDir, 'diagnostics.json'), diagBytes);
    const rec = {
      id: cpId, stage: 'clay', partId: '', viewId: null,
      faces: 6, sha256: hash(mesh), fingerprint: hash(cpId), resources: {'build.py': hash(script)},
      evidenceHashes: {'diagnostics.json': hash(diagBytes)}, qualityProtocol: 2, score: 70,
      createdBy: run102, createdAt: new Date().toISOString(),
    };
    await fs.writeFile(path.join(cpDir, 'receipt.json'), JSON.stringify(rec));
    await fs.writeFile(path.join(ws102, `audit-${cpId}.json`), JSON.stringify({
      id: cpId, schemaVersion: 2, proofVerified: true,
      agentScore: 90, rubric: {shape: 9, volume: 9, clean: 9}, weakest: 9,
    }));
    const qOrig = await resolveQuality(ws102, rec, s90);
    assert.equal(qOrig.fusedScore, 76);
    assert.equal(qOrig.passed, false);

    // Tamper `view_gate.json` consistently (`left -> rejected`, `trusted_geometry_views -> ['front']`) while keeping `trusted_hash` & `gate_revision`!
    const rawGateObj = JSON.parse(await fs.readFile(gOrig.gatePath, 'utf8'));
    const forgedExactHashGate = {
      ...rawGateObj,
      trusted_geometry_views: ['front'],
      trusted_projection_views: ['front'],
      views: {
        ...rawGateObj.views,
        left: {...rawGateObj.views.left, geometry: 'rejected', projection: 'rejected', reason: 'forged'},
      },
    };
    await fs.writeFile(gOrig.gatePath, JSON.stringify(forgedExactHashGate));
    const qForged = await resolveQuality(ws102, rec, s90);
    assert.equal(qForged.corruptAudit, true, 'Inconsistent gate contents retaining stale trusted_hash MUST fail closed!');
    assert.equal(qForged.passed, false);
  }

  // 3) R56-P1-03: Re-auditing a legacy checkpoint whose gate provenance exists EXCLUSIVELY in `audit-<id>.json`
  //    MUST preserve `gateBound: true` and its gate evaluation (`80, Failed`, never overwriting with ungated `90, Passed`)!
  {
    const ws103 = await tempDir(t);
    const run103 = randomUUID();
    await savePolicy(ws103, run103, s90);
    const g103 = await ensureViewGate(ws103, null, '', {front: img1, left: img1});
    const demF = path.join(g103.gateDir, 'dem-front.json');
    await fs.writeFile(demF, JSON.stringify({rejected_views: [{view: 'front', reason: 'bad_front'}]}));
    await runFixturePython(pyBin, [
      '-B', path.join(process.cwd(), 'atomic_blender_mcp', 'agent_view_gate.py'),
      '--out-dir', g103.gateDir, '--demote-json', demF,
    ]);
    await fs.rm(demF, {force: true});
    const g103Demoted = JSON.parse(await fs.readFile(g103.gatePath, 'utf8'));

    const cpId = randomUUID();
    const cpDir = path.join(ws103, cpId);
    await fs.mkdir(cpDir, {recursive: true});
    await fs.writeFile(path.join(cpDir, 'model.fbx'), mesh);
    await fs.writeFile(path.join(cpDir, 'build.py'), script);
    // Legacy `diagnostics.json` has NO `gate_binding` (`score: 90` from `[front=100, left=80]`), while `audit-<id>.json` binds to `g103Demoted` (`left=80` only!):
    const diagBytes = Buffer.from(JSON.stringify({
      score: 90, flat_extrusion_veto: false,
      details: [
        {view: 'front', clay_gate_pct: 100, geometry_fit_pct: 96, true_3d_structure_pct: 92},
        {view: 'left', clay_gate_pct: 80, geometry_fit_pct: 84, true_3d_structure_pct: 82},
      ],
    }), 'utf8');
    await fs.writeFile(path.join(cpDir, 'diagnostics.json'), diagBytes);
    const fp = hash(cpId);
    const rec = {
      id: cpId, stage: 'clay', partId: '', viewId: null,
      faces: 6, sha256: hash(mesh), fingerprint: fp, resources: {'build.py': hash(script)},
      evidenceHashes: {'diagnostics.json': hash(diagBytes)}, qualityProtocol: 2, score: 90,
      createdBy: run103, createdAt: new Date().toISOString(),
    };
    await fs.writeFile(path.join(cpDir, 'receipt.json'), JSON.stringify(rec));
    await fs.writeFile(path.join(ws103, `audit-${cpId}.json`), JSON.stringify({
      id: cpId, schemaVersion: 2, gateBound: true,
      gateRevision: g103Demoted.gate_revision,
      gateTrustedHash: g103Demoted.trusted_hash,
      committedTrustedViews: ['left'],
      evaluatedViews: ['left'],
      gateReconcileVersion: 2,
      demotedViews: [{view: 'front', reason: 'bad_front'}],
      postDemotionScore: 80,
      shapeScore: 9, shapePass: true, shapeVeto: false,
      passed: false, effectiveScore: 80,
    }));
    assert.equal((await resolveQuality(ws103, rec, s90)).effectiveScore, 80);
    assert.equal((await resolveQuality(ws103, rec, s90)).passed, false);

    const sw103 = createStudioWorkers({
      dir: ws103, locale: 'en', assertCurrent() {}, log() {},
      invoke: async ({env}) => {
        if (env.MORPHOGEM_AGENT_ROLE === 'builder') {
          await atomicWrite(path.join(ws103, 'build.py'), script);
          await atomicWrite(path.join(ws103, 'selected.json'), JSON.stringify({
            id: cpId, run: run103, stage: 'clay', partId: '', viewId: null, fingerprint: fp,
          }));
          return {conversationId: 'cb103r56', response: 'built'};
        }
        return {
          conversationId: 'ca103r56',
          response: 'Re-audit\n<!-- MORPHOGEM_AUDIT_JSON {"shapeScore":9,"shapePass":true,"rejectedViews":[]} -->',
        };
      },
    });
    await sw103.work({partId: '', folder: ws103, prompt: 'reaudit', env: {MORPHOGEM_AGENT_RUN: run103}});
    const reAudited = JSON.parse(await fs.readFile(path.join(ws103, `audit-${cpId}.json`), 'utf8'));
    assert.equal(reAudited.gateBound, true, 'Re-audit MUST NOT erase legacy audit gate binding!');
    assert.equal(reAudited.effectiveScore, 80);
    assert.equal(reAudited.passed, false);
    assert.equal((await resolveQuality(ws103, rec, s90)).passed, false);
  }

  // 4) R56-P1-04: Historical rollback candidate changing its receipt `gateKey` DURING quality refresh (before preload/rollback)
  //    MUST be evicted and NEVER rolled back to!
  {
    const ws104 = await tempDir(t);
    const run104 = randomUUID();
    await savePolicy(ws104, run104, s90);
    const gA = await ensureViewGate(ws104, null, '', {front: img1, left: img1});
    const gB = await ensureViewGate(ws104, null, '', {front: img2, left: img2});
    const keyA = path.basename(gA.gateDir);
    const keyB = path.basename(gB.gateDir);

    const mkHistCp = async (parent, gObj, gKey, pyCode, sc) => {
      const id = randomUUID();
      const d = path.join(ws104, id);
      await fs.mkdir(d, {recursive: true});
      await fs.writeFile(path.join(d, 'model.fbx'), mesh);
      await fs.writeFile(path.join(d, 'build.py'), pyCode);
      const db = Buffer.from(JSON.stringify({
        score: sc, flat_extrusion_veto: false,
        details: [
          {view: 'front', clay_gate_pct: sc, geometry_fit_pct: sc, true_3d_structure_pct: sc},
          {view: 'left', clay_gate_pct: sc, geometry_fit_pct: sc, true_3d_structure_pct: sc},
        ],
        gate_binding: {gate_revision: gObj.gate_revision, trusted_hash: gObj.trusted_hash},
      }), 'utf8');
      await fs.writeFile(path.join(d, 'diagnostics.json'), db);
      const fp = hash(id);
      const rec = {
        id, parent, stage: 'clay', partId: '', viewId: null, gateKey: gKey,
        faces: 6, sha256: hash(mesh), fingerprint: fp, resources: {'build.py': hash(Buffer.from(pyCode, 'utf8'))},
        evidenceHashes: {'diagnostics.json': hash(db)}, qualityProtocol: 2, score: sc,
        createdBy: run104, createdAt: new Date().toISOString(),
      };
      await fs.writeFile(path.join(d, 'receipt.json'), JSON.stringify(rec));
      return {id, fp, pyCode, rec, recFile: path.join(d, 'receipt.json')};
    };

    const histBest = await mkHistCp(null, gA, keyA, '#hist-95\n', 95);
    const curWorse = await mkHistCp(histBest.id, gA, keyA, '#cur-78\n', 78);
    let step104 = 0;
    const sw104 = createStudioWorkers({
      dir: ws104, locale: 'en', assertCurrent() {}, log() {},
      invoke: async ({env}) => {
        if (env.MORPHOGEM_AGENT_ROLE === 'builder') {
          const c = step104++ === 0 ? histBest : curWorse;
          await atomicWrite(path.join(ws104, 'build.py'), c.pyCode);
          await atomicWrite(path.join(ws104, 'selected.json'), JSON.stringify({
            id: c.id, run: run104, stage: 'clay', partId: '', viewId: null, fingerprint: c.fp,
          }));
          return {conversationId: 'cb104', response: 'built'};
        }
        return {
          conversationId: 'ca104',
          response: 'Audit\n<!-- MORPHOGEM_AUDIT_JSON {"shapeScore":9,"shapePass":true,"rejectedViews":[]} -->',
        };
      },
    });
    await sw104.work({partId: '', folder: ws104, prompt: '1', env: {MORPHOGEM_AGENT_RUN: run104}});

    // Mutate `histBest`'s receipt `gateKey` to `keyB` right when `resolveQuality` reads `audit-<histBest.id>.json` during refresh!
    const origRf104 = fs.readFile.bind(fs);
    const origWf104 = fs.writeFile.bind(fs);
    const histAuditFile = path.join(ws104, `audit-${histBest.id}.json`);
    let histAuditReads = 0;
    const mMutateHist = t.mock.method(fs, 'readFile', async (target, ...rest) => {
      const res = await origRf104(target, ...rest);
      if (target === histAuditFile) {
        histAuditReads++;
        // Read #1 is `entryAudit`; Read #2 is inside `resolveQuality(dir, latestRec, policy)` -> mutate `gateKey` right here!
        if (histAuditReads === 2) {
          await origWf104(histBest.recFile, JSON.stringify({...histBest.rec, gateKey: keyB}));
        }
      }
      return res;
    });
    const turn2Res = await sw104.work({partId: '', folder: ws104, prompt: '2', env: {MORPHOGEM_AGENT_RUN: run104}});
    mMutateHist.mock.restore();
    assert.ok(histAuditReads >= 2);
    assert.equal(turn2Res.rolledBack, false, 'Historical candidate that switched gates mid-refresh MUST NOT win rollback!');
    assert.equal(await fs.readFile(path.join(ws104, 'build.py'), 'utf8'), '#cur-78\n');
    assert.equal(JSON.parse(await fs.readFile(path.join(ws104, 'selected.json'), 'utf8')).id, curWorse.id);
  }

  // 5) R56-P1-05: Mutating nested `receipt.quality.referenceHullVeto: true` during audit callback
  //    MUST fail checkpoint revalidation (`Checkpoint changed during audit`)!
  {
    const ws105 = await tempDir(t);
    const run105 = randomUUID();
    await savePolicy(ws105, run105, s90);
    const cpId = randomUUID();
    const cpDir = path.join(ws105, cpId);
    await fs.mkdir(cpDir, {recursive: true});
    await fs.writeFile(path.join(cpDir, 'model.fbx'), mesh);
    await fs.writeFile(path.join(cpDir, 'build.py'), script);
    const fp = hash(cpId);
    const rec = {
      id: cpId, stage: 'clay', partId: '', faces: 6, sha256: hash(mesh), fingerprint: fp,
      resources: {'build.py': hash(script)}, score: 96,
      quality: {target: 90, attempt: 1, limit: 5, passed: false},
      createdBy: run105, createdAt: new Date().toISOString(),
    };
    const recFile = path.join(cpDir, 'receipt.json');
    await fs.writeFile(recFile, JSON.stringify(rec));

    const sw105 = createStudioWorkers({
      dir: ws105, locale: 'en', assertCurrent() {}, log() {},
      invoke: async ({env}) => {
        if (env.MORPHOGEM_AGENT_ROLE === 'builder') {
          await atomicWrite(path.join(ws105, 'build.py'), script);
          await atomicWrite(path.join(ws105, 'selected.json'), JSON.stringify({
            id: cpId, run: run105, stage: 'clay', partId: '', fingerprint: fp,
          }));
          return {conversationId: 'cb105', response: 'built'};
        }
        await fs.writeFile(recFile, JSON.stringify({
          ...rec,
          quality: {...rec.quality, referenceHullVeto: true},
        }));
        return {
          conversationId: 'ca105',
          response: 'Audit\n<!-- MORPHOGEM_AUDIT_JSON {"shapeScore":9,"shapePass":true,"rejectedViews":[]} -->',
        };
      },
    });
    await assert.rejects(
      sw105.work({partId: '', folder: ws105, prompt: '105', env: {MORPHOGEM_AGENT_RUN: run105}}),
      /Checkpoint changed during audit/
    );
    assert.equal(await fs.lstat(path.join(ws105, `audit-${cpId}.json`)).then(() => true, () => false), false);
    const q105 = await resolveQuality(ws105, JSON.parse(await fs.readFile(recFile, 'utf8')), s90);
    assert.equal(q105.passed, false);
    assert.ok(q105.vetoReasons.includes('reference_hull_copied'));
  }

  // 6) R56-P1-06: Failed audit persistence (`EIO` writing `audit-<id>.json`) MUST roll back in-memory `tracker` state
  //    so retrying the same candidate with a shape veto restores the historical best (`rolledBack: true`)!
  {
    const ws106 = await tempDir(t);
    const run106 = randomUUID();
    await savePolicy(ws106, run106, s90);
    const mkCp106 = async (parent, pyCode, sc) => {
      const id = randomUUID();
      const d = path.join(ws106, id);
      await fs.mkdir(d, {recursive: true});
      await fs.writeFile(path.join(d, 'model.fbx'), mesh);
      await fs.writeFile(path.join(d, 'build.py'), pyCode);
      const fp = hash(id);
      await fs.writeFile(path.join(d, 'receipt.json'), JSON.stringify({
        id, parent, stage: 'clay', partId: '', faces: 6, sha256: hash(mesh), fingerprint: fp,
        resources: {'build.py': hash(Buffer.from(pyCode, 'utf8'))}, score: sc,
        createdBy: run106, createdAt: new Date().toISOString(),
      }));
      return {id, fp, pyCode};
    };
    const cp89 = await mkCp106(null, '#hist-89\n', 89);
    const cp96 = await mkCp106(cp89.id, '#cand-96\n', 96);

    let activeCp = cp89;
    let nextAuditShape = {shapeScore: 9, shapePass: true};
    const sw106 = createStudioWorkers({
      dir: ws106, locale: 'en', assertCurrent() {}, log() {},
      invoke: async ({env}) => {
        if (env.MORPHOGEM_AGENT_ROLE === 'builder') {
          await atomicWrite(path.join(ws106, 'build.py'), activeCp.pyCode);
          await atomicWrite(path.join(ws106, 'selected.json'), JSON.stringify({
            id: activeCp.id, run: run106, stage: 'clay', partId: '', fingerprint: activeCp.fp,
          }));
          return {conversationId: 'cb106', response: 'built'};
        }
        return {
          conversationId: 'ca106',
          response: `Audit\n<!-- MORPHOGEM_AUDIT_JSON ${JSON.stringify({...nextAuditShape, rejectedViews: []})} -->`,
        };
      },
    });

    // Establish historical best scoring 89:
    await sw106.work({partId: '', folder: ws106, prompt: '1', env: {MORPHOGEM_AGENT_RUN: run106}});

    // Evaluate candidate scoring 96, injecting `EIO` on `audit-${cp96.id}.json` rename!
    activeCp = cp96;
    nextAuditShape = {shapeScore: 9, shapePass: true};
    const origRename106 = fs.rename.bind(fs);
    const targetAudit96 = path.join(ws106, `audit-${cp96.id}.json`);
    let failAuditOnce = true;
    const mFailAudit = t.mock.method(fs, 'rename', async (src, dst, ...rest) => {
      if (failAuditOnce && dst === targetAudit96) {
        failAuditOnce = false;
        const e = new Error('EIO: audit write failed');
        e.code = 'EIO';
        throw e;
      }
      return origRename106(src, dst, ...rest);
    });
    await assert.rejects(
      sw106.work({partId: '', folder: ws106, prompt: '2-fail', env: {MORPHOGEM_AGENT_RUN: run106}}),
      /EIO: audit write failed/
    );
    mFailAudit.mock.restore();
    assert.equal(sw106.audited.has(cp96.id), false);

    // Retry the SAME candidate `cp96` with a definitive shape veto (`shapeScore: 4, shapePass: false`) -> MUST roll back to `cp89`!
    nextAuditShape = {shapeScore: 4, shapePass: false};
    const retryRes = await sw106.work({partId: '', folder: ws106, prompt: '2-retry', env: {MORPHOGEM_AGENT_RUN: run106}});
    assert.equal(retryRes.rolledBack, true, 'Retried vetoed candidate after failed audit write MUST roll back to historical 89!');
    assert.equal(await fs.readFile(path.join(ws106, 'build.py'), 'utf8'), '#hist-89\n');
    assert.equal(JSON.parse(await fs.readFile(path.join(ws106, 'selected.json'), 'utf8')).id, cp89.id);
  }

  // 7) R56-P2-01: Aborted writes (`committed: false`) under zero directory inode OR `EIO` capturing new entry identity
  //    MUST preserve the original committed stamp in `readVerifiedCommitStamp()` AND report incomplete rollback in `cleanupErrors`!
  {
    const wsP201 = await tempDir(t);
    const origLstat = fs.lstat.bind(fs);
    const fixedTs = 1700000000000;

    // Case A: Zero directory inode (`ino: 0` on ALL files and directories):
    const targetZero = path.join(wsP201, 'zero-dir-stamp.json');
    const mZeroAll = t.mock.method(fs, 'lstat', async (target, ...rest) => {
      const st = await origLstat(target, ...rest);
      if (typeof target === 'string' && target.startsWith(wsP201)) {
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
          ino: 0, dev: 0, mtimeMs: fixedTs, ctimeMs: fixedTs, birthtimeMs: 0,
        });
      }
      return st;
    });
    await atomicWrite(targetZero, '{"v":1}');
    const origStampZero = await readVerifiedCommitStamp(targetZero);
    assert.match(origStampZero, /^[0-9a-f-]{36}$/i);

    const abortedZero = await atomicWriteUnlocked(targetZero, Buffer.from('{"v":2}'), {
      verifyBeforeRename: ({phase}) => (phase === 'pre_rename' ? {ok: false} : {ok: true}),
    });
    assert.equal(abortedZero.committed, false);
    assert.equal(await fs.readFile(targetZero, 'utf8'), '{"v":1}');
    assert.equal(
      await readVerifiedCommitStamp(targetZero),
      origStampZero,
      'Unsealed prepared stamp under zero directory inode MUST NOT replace original committed stamp!'
    );
    assert.ok(
      Array.isArray(abortedZero.cleanupErrors) && abortedZero.cleanupErrors.length > 0,
      'Incomplete stamp rollback under zero directory inode MUST report cleanupErrors!'
    );
    mZeroAll.mock.restore();

    // Case B: `EIO` capturing new entry identity (`fs.lstat` on newly-created `mgcs1-000000000002-*` inside `writeVerifiedCommitStamp`):
    const targetEntryEio = path.join(wsP201, 'entry-eio.json');
    const stampEntryEioDir = path.join(wsP201, '.cstamp-entry-eio.json.tok');
    const mWeakFile = t.mock.method(fs, 'lstat', async (target, ...rest) => {
      if (typeof target === 'string' && path.dirname(target) === stampEntryEioDir && /^mgcs1-000000000002-/.test(path.basename(target))) {
        const e = new Error('EIO: entry lstat capture failed');
        e.code = 'EIO';
        throw e;
      }
      const st = await origLstat(target, ...rest);
      if (typeof target === 'string' && target.startsWith(wsP201) && st.isFile()) {
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
          ino: 0, mtimeMs: fixedTs, ctimeMs: fixedTs, birthtimeMs: fixedTs,
        });
      }
      return st;
    });
    await atomicWrite(targetEntryEio, '{"v":1}');
    const origStampEio = await readVerifiedCommitStamp(targetEntryEio);
    assert.match(origStampEio, /^[0-9a-f-]{36}$/i);

    const abortedEio = await atomicWriteUnlocked(targetEntryEio, Buffer.from('{"v":2}'), {
      verifyBeforeRename: ({phase}) => (phase === 'pre_rename' ? {ok: false} : {ok: true}),
    });
    mWeakFile.mock.restore();
    assert.equal(abortedEio.committed, false);
    assert.equal(await fs.readFile(targetEntryEio, 'utf8'), '{"v":1}');
    assert.equal(
      await readVerifiedCommitStamp(targetEntryEio),
      origStampEio,
      'Unverifiable prepared stamp entry on EIO MUST NOT become authoritative committed token!'
    );
    assert.ok(
      Array.isArray(abortedEio.cleanupErrors) && abortedEio.cleanupErrors.some(e => e?.code === 'EIO'),
      'EIO capturing prepared entry identity MUST be reported in cleanupErrors!'
    );
  }
});

test('review #33 regressions (Round 57): evolved live trusted_hash verification (P1-01), legacy gate I/O ambiguity fail-closed (P1-02), zero-microtask weak-inode rename (P1-03), historical audit snapshot revalidation (P1-04), preloaded script SHA-256 verification (P1-05), locked audit publication & transient snapshot EIO (P1-06), post-commit audit release preservation (P1-07), failed rename unsealed stamp (P2-01), and selection compensation cleanupErrors (P2-02)', async t => {
  const {createHash} = await import('node:crypto');
  const {execFile} = await import('node:child_process');
  const {promisify} = await import('node:util');
  const fsSyncMod = (await import('node:fs')).default;
  const execFileAsync = promisify(execFile);
  const {
    atomicWrite,
    atomicWriteUnlocked,
    findVisionLauncher,
    readVerifiedCommitStamp,
    resolveLockTicketPrefix,
  } = await import('../server/server-blender.mjs');
  const {ensureViewGate} = await import('../scripts/blender-agent.mjs');
  const {createStudioWorkers} = await import('../scripts/agent-studio-workers.mjs');
  const {savePolicy} = await import('../scripts/agent-quality.mjs');

  const hash = b => createHash('sha256').update(b).digest('hex');
  const s90 = modelSettings({clayThreshold: 90, coloringThreshold: 90, materialThreshold: 90});
  const mesh = Buffer.alloc(80);
  mesh.write('Kaydara FBX Binary  \0');
  mesh.writeUInt32LE(7400, 23);
  const script = '# r57\n';

  const pyBin = await findVisionLauncher();
  const imgDir = await tempDir(t);
  const img1 = path.join(imgDir, 'img1.png');
  const img1Meta = path.join(imgDir, 'img1_meta.png');
  const imgCorrupt = path.join(imgDir, 'img_corrupt.png');
  await runFixturePython(pyBin, [
    '-c',
    [
      'import sys; from PIL import Image, ImageDraw, PngImagePlugin',
      'a = Image.new("RGBA", (64, 64), (255, 255, 255, 255)); ImageDraw.Draw(a).rectangle([10, 8, 53, 55], fill=(35, 65, 95, 255))',
      'a.save(sys.argv[1])',
      'meta = PngImagePlugin.PngInfo(); meta.add_text("Comment", "r57-meta")',
      'a.save(sys.argv[2], pnginfo=meta)',
      'c = Image.new("RGBA", (64, 64), (255, 255, 255, 255)); ImageDraw.Draw(c).rectangle([18, 18, 45, 45], fill=(180, 30, 30, 255)); c.save(sys.argv[3])',
    ].join('; '),
    img1,
    img1Meta,
    imgCorrupt,
  ]);

  // 1) R57-P1-01: Evolved gate (`gate_revision: 2` after legitimate demotion) whose aligned image is subsequently corrupted
  //    MUST fail closed in BOTH `resolveQuality()` AND `createStudioWorkers.work()`!
  {
    const ws101 = await tempDir(t);
    const run101 = randomUUID();
    await savePolicy(ws101, run101, s90);
    const gate = await ensureViewGate(ws101, null, '', {front: img1, left: img1});
    const gateKey = path.basename(gate.gateDir);

    const cpId = randomUUID();
    const cpDir = path.join(ws101, cpId);
    await fs.mkdir(cpDir, {recursive: true});
    await fs.writeFile(path.join(cpDir, 'model.fbx'), mesh);
    await fs.writeFile(path.join(cpDir, 'build.py'), script);
    const diagBytes = Buffer.from(JSON.stringify({
      score: 70, flat_extrusion_veto: false,
      details: [
        {view: 'front', clay_gate_pct: 100, geometry_fit_pct: 96, true_3d_structure_pct: 92},
        {view: 'left', clay_gate_pct: 40, geometry_fit_pct: 52, true_3d_structure_pct: 58},
      ],
      gate_binding: {gate_revision: gate.gate_revision, trusted_hash: gate.trusted_hash},
    }), 'utf8');
    await fs.writeFile(path.join(cpDir, 'diagnostics.json'), diagBytes);
    const fp = hash(cpId);
    const rec = {
      id: cpId, stage: 'clay', partId: '', viewId: null, gateKey,
      faces: 6, sha256: hash(mesh), fingerprint: fp, resources: {'build.py': hash(script)},
      evidenceHashes: {'diagnostics.json': hash(diagBytes)}, qualityProtocol: 2, score: 70,
      createdBy: run101, createdAt: new Date().toISOString(),
    };
    await fs.writeFile(path.join(cpDir, 'receipt.json'), JSON.stringify(rec));

    // Legitimately demote `left` to advance `gate_revision` to 2 (changing `trusted_hash` from `gate.trusted_hash`):
    const demFile = path.join(gate.gateDir, 'dem.json');
    await fs.writeFile(demFile, JSON.stringify({rejected_views: [{view: 'left', reason: 'bad_left'}]}));
    await runFixturePython(pyBin, [
      '-B', path.join(process.cwd(), 'atomic_blender_mcp', 'agent_view_gate.py'),
      '--out-dir', gate.gateDir, '--demote-json', demFile,
    ]);
    await fs.rm(demFile, {force: true});
    const evolvedGate = JSON.parse(await fs.readFile(gate.gatePath, 'utf8'));
    assert.equal(evolvedGate.gate_revision, 2);

    // Corrupt `front`'s aligned PNG on disk AFTER the legitimate demotion:
    await fs.copyFile(imgCorrupt, evolvedGate.views.front.aligned_path);

    const qCorruptEvolved = await resolveQuality(ws101, rec, s90);
    assert.equal(qCorruptEvolved.corruptAudit, true, 'resolveQuality MUST verify evolved live trusted_hash!');
    assert.equal(qCorruptEvolved.passed, false);

    const sw101 = createStudioWorkers({
      dir: ws101, locale: 'en', assertCurrent() {}, log() {},
      invoke: async ({env}) => {
        if (env.MORPHOGEM_AGENT_ROLE === 'builder') {
          await atomicWrite(path.join(ws101, 'build.py'), script);
          await atomicWrite(path.join(ws101, 'selected.json'), JSON.stringify({
            id: cpId, run: run101, stage: 'clay', partId: '', viewId: null, fingerprint: fp,
          }));
          return {conversationId: 'cb101r57', response: 'built'};
        }
        return {
          conversationId: 'ca101r57',
          response: 'Audit\n<!-- MORPHOGEM_AUDIT_JSON {"shapeScore":9,"shapePass":true,"rejectedViews":[]} -->',
        };
      },
    });
    await sw101.work({partId: '', folder: ws101, prompt: '101', env: {MORPHOGEM_AGENT_RUN: run101}});
    const persistedAud = JSON.parse(await fs.readFile(path.join(ws101, `audit-${cpId}.json`), 'utf8'));
    assert.equal(persistedAud.corruptAudit, true, 'Worker MUST ALSO reject evolved gate with corrupted aligned image!');
    assert.equal(persistedAud.passed, false);
  }

  // 2) R57-P1-02: Persistent `EIO` on one of two ambiguous matching legacy loose gates MUST fail closed
  //    (never turning ambiguous provenance into `97, Passed`), while single-shot `EIO` retries and ALSO fails closed!
  {
    const ws102 = await tempDir(t);
    const run102 = randomUUID();
    await savePolicy(ws102, run102, s90);
    const refF = path.join(ws102, 'ref_front.png');
    const refL = path.join(ws102, 'ref_left.png');
    await fs.copyFile(img1, refF);
    await fs.copyFile(img1, refL);
    const g1 = await ensureViewGate(ws102, null, '', {front: refF, left: refL});

    await fs.copyFile(img1Meta, refF);
    await fs.copyFile(img1Meta, refL);
    const g2 = await ensureViewGate(ws102, null, '', {front: refF, left: refL});
    const dem2 = path.join(g2.gateDir, 'dem2.json');
    await fs.writeFile(dem2, JSON.stringify({rejected_views: [{view: 'left', reason: 'demoted'}]}));
    await runFixturePython(pyBin, [
      '-B', path.join(process.cwd(), 'atomic_blender_mcp', 'agent_view_gate.py'),
      '--out-dir', g2.gateDir, '--demote-json', dem2,
    ]);
    await fs.rm(dem2, {force: true});

    const cpId = randomUUID();
    const cpDir = path.join(ws102, cpId);
    await fs.mkdir(cpDir, {recursive: true});
    await fs.writeFile(path.join(cpDir, 'model.fbx'), mesh);
    await fs.writeFile(path.join(cpDir, 'build.py'), script);
    const diagBytes = Buffer.from(JSON.stringify({
      score: 70, flat_extrusion_veto: false,
      details: [
        {view: 'front', clay_gate_pct: 100, geometry_fit_pct: 96, true_3d_structure_pct: 92},
        {view: 'left', clay_gate_pct: 40, geometry_fit_pct: 52, true_3d_structure_pct: 58},
      ],
      gate_binding: {gate_revision: g1.gate_revision, trusted_hash: g1.trusted_hash},
    }), 'utf8');
    await fs.writeFile(path.join(cpDir, 'diagnostics.json'), diagBytes);
    const rec = {
      id: cpId, stage: 'clay', partId: '', viewId: null,
      faces: 6, sha256: hash(mesh), fingerprint: hash(cpId), resources: {'build.py': hash(script)},
      evidenceHashes: {'diagnostics.json': hash(diagBytes)}, qualityProtocol: 2, score: 70,
      createdBy: run102, createdAt: new Date().toISOString(),
    };
    await fs.writeFile(path.join(cpDir, 'receipt.json'), JSON.stringify(rec));
    await fs.writeFile(path.join(ws102, `audit-${cpId}.json`), JSON.stringify({
      id: cpId, schemaVersion: 2, proofVerified: true,
      agentScore: 90, rubric: {shape: 9, volume: 9, clean: 9}, weakest: 9,
    }));

    const origRf = fs.readFile.bind(fs);
    const mEioG1 = t.mock.method(fs, 'readFile', async (target, ...rest) => {
      if (target === g1.gatePath) {
        const e = new Error('EIO: original gate unreadable');
        e.code = 'EIO';
        throw e;
      }
      return origRf(target, ...rest);
    });
    const qWithEio = await resolveQuality(ws102, rec, s90);
    mEioG1.mock.restore();
    assert.equal(qWithEio.corruptAudit, true, 'Unreadable candidate gate MUST NOT resolve ambiguity to passing!');
    assert.equal(qWithEio.passed, false);
  }

  // 3) R57-P1-03 & R57-P2-01:
  //    - Weak-inode `finalSyncCheck()` runs with ZERO async/microtask boundary before `fs.rename()`!
  //    - Failed `fs.rename()` under zero directory inodes NEVER leaves an authoritative commit stamp!
  {
    const ws103 = await tempDir(t);
    const origLstat = fs.lstat.bind(fs);
    const origRename = fs.rename.bind(fs);
    const fixedTs = 1700000000000;

    const targetWeak = path.join(ws103, 'weak-zero-boundary.json');
    await fs.writeFile(targetWeak, '{"v":1}');
    const mWeakFiles = t.mock.method(fs, 'lstat', async (target, ...rest) => {
      const st = await origLstat(target, ...rest);
      if (typeof target === 'string' && target.startsWith(ws103) && st.isFile()) {
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
          ino: 0, mtimeMs: fixedTs, ctimeMs: fixedTs, birthtimeMs: fixedTs,
        });
      }
      return st;
    });
    await atomicWrite(targetWeak, '{"v":1}');
    let microtaskRanBeforeRename = false;
    let renameSawZeroBoundary = false;
    const mRenCheck = t.mock.method(fs, 'rename', async (src, dst, ...rest) => {
      if (dst === targetWeak) {
        renameSawZeroBoundary = !microtaskRanBeforeRename;
      }
      return origRename(src, dst, ...rest);
    });
    const wRes = await atomicWriteUnlocked(targetWeak, Buffer.from('{"v":2}'), {
      verifyBeforeRename: ({phase}) => {
        if (phase !== 'pre_rename') return {ok: true};
        return {
          ok: true,
          finalSyncCheck: () => {
            queueMicrotask(() => { microtaskRanBeforeRename = true; });
            return true;
          },
        };
      },
    });
    mRenCheck.mock.restore();
    mWeakFiles.mock.restore();
    assert.equal(wRes.committed, true);
    assert.equal(renameSawZeroBoundary, true, 'Weak-inode fs.rename MUST start synchronously before queued microtask!');

    // R57-P2-01: Zero directory inodes + `EIO` injected on `fs.rename()` -> original stamp preserved!
    const targetFailRen = path.join(ws103, 'zero-dir-rename-eio.json');
    const mZeroDirs = t.mock.method(fs, 'lstat', async (target, ...rest) => {
      const st = await origLstat(target, ...rest);
      if (typeof target === 'string' && target.startsWith(ws103)) {
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
          ino: 0, dev: 0, mtimeMs: fixedTs, ctimeMs: fixedTs, birthtimeMs: 0,
        });
      }
      return st;
    });
    await atomicWrite(targetFailRen, '{"v":1}');
    const stampBeforeFailRen = await readVerifiedCommitStamp(targetFailRen);
    assert.match(stampBeforeFailRen, /^[0-9a-f-]{36}$/i);

    const mFailRen = t.mock.method(fs, 'rename', async (src, dst, ...rest) => {
      if (dst === targetFailRen) {
        const e = new Error('EIO: destination rename failed');
        e.code = 'EIO';
        throw e;
      }
      return origRename(src, dst, ...rest);
    });
    let renErr = null;
    try {
      await atomicWrite(targetFailRen, '{"v":2}');
    } catch (e) {
      renErr = e;
    } finally {
      mFailRen.mock.restore();
      mZeroDirs.mock.restore();
    }
    assert.equal(renErr?.code, 'EIO');
    assert.ok(Array.isArray(renErr?.cleanupErrors) && renErr.cleanupErrors.some(e => e?.code === 'EPERM'));
    assert.equal(await fs.readFile(targetFailRen, 'utf8'), '{"v":1}');
    assert.equal(
      await readVerifiedCommitStamp(targetFailRen),
      stampBeforeFailRen,
      'Failed destination rename MUST NOT publish an authoritative commit token!'
    );
  }

  // 4) R57-P1-04 & R57-P1-05:
  //    - Historical audit gaining a `shapeVeto` mid-refresh MUST re-evaluate as vetoed and NOT win rollback over non-vetoed `89`!
  //    - Preloaded historical `build.py` temporarily swapped during preload read and restored before final check MUST be rejected by SHA-256!
  {
    const ws104 = await tempDir(t);
    const run104 = randomUUID();
    await savePolicy(ws104, run104, s90);
    const mkCp = async (parent, pyCode, sc) => {
      const id = randomUUID();
      const d = path.join(ws104, id);
      await fs.mkdir(d, {recursive: true});
      await fs.writeFile(path.join(d, 'model.fbx'), mesh);
      await fs.writeFile(path.join(d, 'build.py'), pyCode);
      const fp = hash(id);
      await fs.writeFile(path.join(d, 'receipt.json'), JSON.stringify({
        id, parent, stage: 'clay', partId: '', faces: 6, sha256: hash(mesh), fingerprint: fp,
        resources: {'build.py': hash(Buffer.from(pyCode, 'utf8'))}, score: sc,
        createdBy: run104, createdAt: new Date().toISOString(),
      }));
      return {id, fp, pyCode, scriptFile: path.join(d, 'build.py')};
    };

    const cpA96 = await mkCp(null, '#a96\n', 96);
    const cpB89 = await mkCp(cpA96.id, '#b89\n', 89);
    const cpC72 = await mkCp(cpB89.id, '#c72\n', 72);
    let step = 0;
    const seq = [cpA96, cpB89, cpC72];
    const sw104 = createStudioWorkers({
      dir: ws104, locale: 'en', assertCurrent() {}, log() {},
      invoke: async ({env}) => {
        if (env.MORPHOGEM_AGENT_ROLE === 'builder') {
          const cur = seq[step++];
          await atomicWrite(path.join(ws104, 'build.py'), cur.pyCode);
          await atomicWrite(path.join(ws104, 'selected.json'), JSON.stringify({
            id: cur.id, run: run104, stage: 'clay', partId: '', fingerprint: cur.fp,
          }));
          return {conversationId: 'cb104r57', response: 'built'};
        }
        return {
          conversationId: 'ca104r57',
          response: 'Audit\n<!-- MORPHOGEM_AUDIT_JSON {"shapeScore":9,"shapePass":true,"rejectedViews":[]} -->',
        };
      },
    });
    await sw104.work({partId: '', folder: ws104, prompt: '1', env: {MORPHOGEM_AGENT_RUN: run104}});

    // R57-P1-04: Inject a valid `shapeVeto` into `audit-${cpA96.id}.json` right during `resolveQuality`'s read of `audit-${cpA96.id}.json`!
    const origRf = fs.readFile.bind(fs);
    const origWf = fs.writeFile.bind(fs);
    const audAFile = path.join(ws104, `audit-${cpA96.id}.json`);
    let injectedVetoOnA = false;
    let audAReads = 0;
    const mInjectVeto = t.mock.method(fs, 'readFile', async (target, ...rest) => {
      const res = await origRf(target, ...rest);
      if (!injectedVetoOnA && target === audAFile) {
        audAReads++;
        // Read #1 is `entryAuditSnap`; Read #2 is inside `resolveQuality` -> mutate `audit-${cpA96.id}.json` right here!
        if (audAReads === 2) {
          injectedVetoOnA = true;
          const prevAud = JSON.parse(await origRf(audAFile, 'utf8'));
          delete prevAud.vetoReasons;
          await origWf(audAFile, JSON.stringify({
            ...prevAud,
            shapeScore: 4,
            shapePass: false,
            shapeVeto: true,
            hardVeto: true,
            passed: false,
          }));
        }
      }
      return res;
    });
    const resTurn2 = await sw104.work({partId: '', folder: ws104, prompt: '2', env: {MORPHOGEM_AGENT_RUN: run104}});
    mInjectVeto.mock.restore();
    assert.equal(injectedVetoOnA, true);
    assert.equal((await resolveQuality(ws104, await fs.readFile(path.join(ws104, cpA96.id, 'receipt.json'), 'utf8').then(JSON.parse), s90)).corruptAudit, false);
    assert.equal(resTurn2.rolledBack, false, 'Newly shape-vetoed historical candidate 96 MUST NOT beat non-vetoed 89!');
    assert.equal(JSON.parse(await fs.readFile(path.join(ws104, 'selected.json'), 'utf8')).id, cpB89.id);

    // R57-P1-05: On Turn 3 (`cpC72` rolling back to `cpB89`), return `#interim\n` ONLY on preload's `readVerifiedCheckpointScriptBytes` read!
    let injectedInterim = false;
    const mSwapPreload = t.mock.method(fs, 'readFile', async (target, ...rest) => {
      if (target === cpB89.scriptFile && !injectedInterim &&
          String(new Error().stack || '').includes('readVerifiedCheckpointScriptBytes')) {
        injectedInterim = true;
        return Buffer.from('#interim\n', 'utf8');
      }
      return origRf(target, ...rest);
    });
    const resTurn3 = await sw104.work({partId: '', folder: ws104, prompt: '3', env: {MORPHOGEM_AGENT_RUN: run104}});
    mSwapPreload.mock.restore();
    assert.equal(injectedInterim, true);
    assert.equal(resTurn3.rolledBack, true);
    assert.equal(
      await fs.readFile(path.join(ws104, 'build.py'), 'utf8'),
      '#b89\n',
      'Unverified #interim preload buffer MUST be rejected in favor of hash-verified #b89!'
    );
  }

  // 5) R57-P1-06, R57-P1-07, R57-P2-02:
  //    - Transient `EIO` reading existing `audit-<id>.json` retries cleanly; persistent `EIO` preserves existing audit!
  //    - Intervening edit to `audit-<id>.json` during replacement preparation aborts without overwriting!
  //    - Post-commit lock-release failure (`lockReleaseFailedAfterCommit: true, committed: true`) on audit write preserves committed rollback & tracker!
  //    - Pre-commit audit failure with changed `selected.json` preserves changed selection AND reports `cleanupErrors`!
  {
    const ws106 = await tempDir(t);
    const run106 = randomUUID();
    await savePolicy(ws106, run106, s90);
    const mkSimple = async (parent, pyCode, sc) => {
      const id = randomUUID();
      const d = path.join(ws106, id);
      await fs.mkdir(d, {recursive: true});
      await fs.writeFile(path.join(d, 'model.fbx'), mesh);
      await fs.writeFile(path.join(d, 'build.py'), pyCode);
      const fp = hash(id);
      await fs.writeFile(path.join(d, 'receipt.json'), JSON.stringify({
        id, parent, stage: 'clay', partId: '', faces: 6, sha256: hash(mesh), fingerprint: fp,
        resources: {'build.py': hash(Buffer.from(pyCode, 'utf8'))}, score: sc,
        createdBy: run106, createdAt: new Date().toISOString(),
      }));
      return {id, fp, pyCode};
    };

    const cpA = await mkSimple(null, '#cpA-91\n', 91);
    const cpB = await mkSimple(cpA.id, '#cpB-75\n', 75);
    const cpC = await mkSimple(cpA.id, '#cpC-74\n', 74);

    // Subtest A (P1-06): Persistent `EIO` reading existing `audit-${cpA.id}.json` MUST preserve original audit untouched!
    const audAPath = path.join(ws106, `audit-${cpA.id}.json`);
    const origAudAJson = JSON.stringify({
      id: cpA.id, schemaVersion: 2, shapeScore: 9, shapePass: true, shapeVeto: false, passed: true, effectiveScore: 91,
    });
    await fs.writeFile(audAPath, origAudAJson);

    let activeBuild = cpA;
    const sw106 = createStudioWorkers({
      dir: ws106, locale: 'en', assertCurrent() {}, log() {},
      invoke: async ({env}) => {
        if (env.MORPHOGEM_AGENT_ROLE === 'builder') {
          await atomicWrite(path.join(ws106, 'build.py'), activeBuild.pyCode);
          await atomicWrite(path.join(ws106, 'selected.json'), JSON.stringify({
            id: activeBuild.id, run: run106, stage: 'clay', partId: '', fingerprint: activeBuild.fp,
          }));
          return {conversationId: 'cb106r57', response: 'built'};
        }
        return {
          conversationId: 'ca106r57',
          response: 'Audit\n<!-- MORPHOGEM_AUDIT_JSON {"shapeScore":9,"shapePass":true,"rejectedViews":[]} -->',
        };
      },
    });

    const origRf = fs.readFile.bind(fs);
    const origWf = fs.writeFile.bind(fs);
    const mPersAudEio = t.mock.method(fs, 'readFile', async (target, ...rest) => {
      if (target === audAPath) {
        const e = new Error('EIO: existing audit unreadable');
        e.code = 'EIO';
        throw e;
      }
      return origRf(target, ...rest);
    });
    await assert.rejects(
      sw106.work({partId: '', folder: ws106, prompt: 'eio', env: {MORPHOGEM_AGENT_RUN: run106}}),
      /EIO: existing audit unreadable/
    );
    mPersAudEio.mock.restore();
    assert.equal(await fs.readFile(audAPath, 'utf8'), origAudAJson, 'Existing audit MUST NOT be overwritten on snapshot EIO!');

    // Subtest B (P1-06): Intervening edit writing a shape-veto audit during replacement audit `.tmp-*` write MUST NOT be overwritten!
    let injectedInterveningAudit = false;
    const interveningAudJson = JSON.stringify({
      id: cpA.id, schemaVersion: 2, shapeScore: 3, shapePass: false, shapeVeto: true, hardVeto: true, passed: false,
    });
    const mInterveneAud = t.mock.method(fs, 'writeFile', async (target, data, ...rest) => {
      const r = await origWf(target, data, ...rest);
      if (!injectedInterveningAudit && typeof target === 'string' &&
          path.dirname(target) === ws106 && /^\.tmp-/.test(path.basename(target)) &&
          Buffer.isBuffer(data) && data.toString('utf8').includes(`"id":"${cpA.id}"`)) {
        injectedInterveningAudit = true;
        await origWf(audAPath, interveningAudJson);
      }
      return r;
    });
    await assert.rejects(
      sw106.work({partId: '', folder: ws106, prompt: 'race-aud', env: {MORPHOGEM_AGENT_RUN: run106}}),
      /Checkpoint changed during audit/
    );
    mInterveneAud.mock.restore();
    assert.equal(injectedInterveningAudit, true);
    assert.equal(await fs.readFile(audAPath, 'utf8'), interveningAudJson, 'Intervening audit edit MUST be preserved!');

    // Restore clean `cpA` and audit `cpA` normally to establish `cpA` (`91`) in `tracker`:
    await fs.rm(audAPath, {force: true});
    await sw106.work({partId: '', folder: ws106, prompt: 'cleanA', env: {MORPHOGEM_AGENT_RUN: run106}});

    // Subtest C (P2-02): Pre-commit audit `EIO` on rolled-back `cpB` + intervening `selected.json` modification before compensation ->
    // MUST preserve intervening `selected.json` AND report incomplete compensation in `err.cleanupErrors`!
    activeBuild = cpB;
    const origRename = fs.rename.bind(fs);
    const audBPath = path.join(ws106, `audit-${cpB.id}.json`);
    const selPath = path.join(ws106, 'selected.json');
    let failedAudBOnce = false;
    const mFailAudBSelChanged = t.mock.method(fs, 'rename', async (src, dst, ...rest) => {
      if (!failedAudBOnce && dst === audBPath) {
        failedAudBOnce = true;
        await origWf(selPath, JSON.stringify({id: cpC.id, run: run106, stage: 'clay', partId: '', fingerprint: cpC.fp}));
        const e = new Error('EIO: audit B pre-commit failed');
        e.code = 'EIO';
        throw e;
      }
      return origRename(src, dst, ...rest);
    });
    let errP202 = null;
    try {
      await sw106.work({partId: '', folder: ws106, prompt: 'B-fail', env: {MORPHOGEM_AGENT_RUN: run106}});
    } catch (e) {
      errP202 = e;
    } finally {
      mFailAudBSelChanged.mock.restore();
    }
    assert.equal(errP202?.code, 'EIO');
    assert.equal(JSON.parse(await fs.readFile(selPath, 'utf8')).id, cpC.id, 'Intervening selected.json edit MUST be preserved!');
    assert.ok(
      Array.isArray(errP202?.cleanupErrors) &&
      errP202.cleanupErrors.some(e => /selected\.json/.test(e.message)),
      'Incomplete selected.json compensation MUST be reported in err.cleanupErrors!'
    );

    // Subtest D (P1-07): Post-commit lock-release failure (`EBUSY` on `audit-${cpC.id}.json`'s `rel-*` ticket after `audit` committed!)
    // on rolled-back `cpC` MUST preserve the committed rollback (`selected.json = cpA`, `build.py = #cpA-91`, `audit.rolledBack = true`)!
    activeBuild = cpC;
    const infoCache = new Map();
    const isFlatKind = async (target, dirPath, base, kind) => {
      if (typeof target !== 'string') return false;
      const full = path.join(dirPath, base);
      if (!infoCache.has(full)) infoCache.set(full, await resolveLockTicketPrefix(full));
      const info = infoCache.get(full);
      return path.dirname(target) === info.shardDir && path.basename(target).startsWith(`${info.prefix}${kind}-`);
    };
    const origMkdir = fs.mkdir.bind(fs);
    const audCBase = `audit-${cpC.id}.json`;
    const mFailPostCommitRel = t.mock.method(fs, 'mkdir', async (target, ...rest) => {
      if (await isFlatKind(target, ws106, audCBase, 'rel')) {
        const e = new Error('EBUSY: post-commit audit lock release failed');
        e.code = 'EBUSY';
        throw e;
      }
      return origMkdir(target, ...rest);
    });
    let postCommitErr = null;
    try {
      await sw106.work({partId: '', folder: ws106, prompt: 'C-postcommit', env: {MORPHOGEM_AGENT_RUN: run106}});
    } catch (e) {
      postCommitErr = e;
    } finally {
      mFailPostCommitRel.mock.restore();
      fsSyncMod; // keep ref
    }
    assert.equal(postCommitErr?.code, 'EBUSY');
    const committedAudC = JSON.parse(await fs.readFile(path.join(ws106, audCBase), 'utf8'));
    assert.equal(committedAudC.rolledBack, true);
    assert.equal(committedAudC.bestId, cpA.id);
    assert.equal(
      JSON.parse(await fs.readFile(selPath, 'utf8')).id,
      cpA.id,
      'Post-commit release failure MUST NOT compensate selected.json away from committed rollback!'
    );
    assert.equal(
      await fs.readFile(path.join(ws106, 'build.py'), 'utf8'),
      '#cpA-91\n',
      'Post-commit release failure MUST NOT compensate build.py away from committed rollback!'
    );
    assert.equal(sw106.audited.has(cpC.id), true);
  }
});

test('review #34 regressions (Round 58): post-rename stamp-seal recovery, immutable historical receipt identity, locked/revalidated best audit during rollback, monotonic gate revision & hash provenance, and UTF-8 BOM audit/gate snapshots', async t => {
  const {createHash} = await import('node:crypto');
  const fsSyncMod = (await import('node:fs')).default;
  const {
    atomicWrite,
    getFileCommitToken,
    getFileWriteCommitSeq,
    readVerifiedCommitStamp,
  } = await import('../server/server-blender.mjs');
  const {createStudioWorkers} = await import('../scripts/agent-studio-workers.mjs');
  const {savePolicy} = await import('../scripts/agent-quality.mjs');
  const hash = b => createHash('sha256').update(b).digest('hex');
  const mesh = Buffer.alloc(80);
  mesh.write('Kaydara FBX Binary  \0');
  mesh.writeUInt32LE(7400, 23);
  const s90 = modelSettings({clayThreshold: 90, coloringThreshold: 88, materialThreshold: 85});

  const computeTestGateTrustedHash = async (gateDir, viewsObj) => {
    const rows = [];
    for (const [vName, vInfo] of Object.entries(viewsObj).sort(([a], [b]) => (a < b ? -1 : (a > b ? 1 : 0)))) {
      const p = path.isAbsolute(vInfo.aligned_path) ? vInfo.aligned_path : path.join(gateDir, vInfo.aligned_path);
      rows.push([vName, vInfo.geometry, vInfo.projection, hash(await fs.readFile(p))]);
    }
    return hash(Buffer.from(JSON.stringify(rows), 'utf8'));
  };

  // 1) R58-P1-01: Weak-inode post-rename stamp-sealing `EIO` (`committed` `mkdir` fails AFTER `fs.rename` replaced `abs`):
  //    - Direct `atomicWriteUnlocked`: `err.committed === true`, `err.postRenameStampFailed === true`, `commitSeq` bumped,
  //      stale in-memory `getFileCommitToken` invalidated to `''`, prior sealed disk stamp preserved!
  //    - Worker rollback destinations (`build.py`, `selected.json`, `audit-<id>.json`):
  //      * `build.py` post-rename seal `EIO` -> compensates `build.py` back to `[selected=B, script=#B, audit-B=absent]` & restores tracker!
  //      * `selected.json` post-rename seal `EIO` -> compensates `selected.json` & `build.py` back to `[selected=B, script=#B, audit-B=absent]` & restores tracker!
  //      * `audit-B.json` post-rename seal `EIO` -> preserves committed rollback `[selected=A, script=#A, audit-B={rolledBack:true,bestId:A}]`!
  {
    const ws108 = await tempDir(t);
    const origLstat = fs.lstat.bind(fs);
    const origLstatSync = fsSyncMod.lstatSync.bind(fsSyncMod);
    const origMkdir = fs.mkdir.bind(fs);
    const fixedTs = 1700000500000;

    const mWeakAll = t.mock.method(fs, 'lstat', async (target, ...rest) => {
      const st = await origLstat(target, ...rest);
      if (typeof target === 'string' && target.startsWith(ws108) && st.isFile()) {
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
          ino: 0, mtimeMs: fixedTs, ctimeMs: fixedTs, birthtimeMs: fixedTs,
        });
      }
      return st;
    });
    const mWeakAllSync = t.mock.method(fsSyncMod, 'lstatSync', (target, ...rest) => {
      const st = origLstatSync(target, ...rest);
      if (typeof target === 'string' && target.startsWith(ws108) && st.isFile()) {
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
          ino: 0, mtimeMs: fixedTs, ctimeMs: fixedTs, birthtimeMs: fixedTs,
        });
      }
      return st;
    });

    try {
      // Subtest 1A: Direct `atomicWriteUnlocked` post-rename seal `EIO`
      const directFile = path.join(ws108, 'direct-post-rename-seal.json');
      await atomicWrite(directFile, '{"v":1}');
      const seqBefore = getFileWriteCommitSeq(directFile);
      const tokBefore = getFileCommitToken(directFile);
      const diskBefore = await readVerifiedCommitStamp(directFile);
      assert.match(tokBefore, /^[0-9a-f-]{36}$/i);
      assert.equal(diskBefore, tokBefore);

      let injectedDirectSealEio = false;
      const mDirectSeal = t.mock.method(fs, 'mkdir', async (target, ...rest) => {
        if (!injectedDirectSealEio && typeof target === 'string' &&
            target.includes(`.cstamp-${path.basename(directFile)}.tok`) &&
            path.basename(target) === 'committed') {
          injectedDirectSealEio = true;
          const e = new Error('EIO: post-rename direct stamp seal failed');
          e.code = 'EIO';
          throw e;
        }
        return origMkdir(target, ...rest);
      });
      let directErr = null;
      try {
        await atomicWrite(directFile, '{"v":2}');
      } catch (e) {
        directErr = e;
      } finally {
        mDirectSeal.mock.restore();
      }
      assert.equal(injectedDirectSealEio, true);
      assert.equal(directErr?.code, 'EIO');
      assert.equal(directErr?.committed, true);
      assert.equal(directErr?.postRenameStampFailed, true);
      assert.equal(directErr?.committedResult?.stampCommitted, false);
      assert.equal(await fs.readFile(directFile, 'utf8'), '{"v":2}');
      assert.ok(getFileWriteCommitSeq(directFile) > seqBefore, 'commitSeq MUST advance once fs.rename replaced target!');
      assert.equal(getFileCommitToken(directFile), '', 'Stale in-memory commitToken MUST be invalidated on post-rename seal failure!');
      assert.equal(await readVerifiedCommitStamp(directFile), diskBefore);

      // Subtest 1B: Worker rollback destinations under weak-inode post-rename seal `EIO`
      const run108 = randomUUID();
      await savePolicy(ws108, run108, s90);
      const mkCp108 = async (parent, pyCode, sc) => {
        const id = randomUUID();
        const d = path.join(ws108, id);
        await fs.mkdir(d, {recursive: true});
        await fs.writeFile(path.join(d, 'model.fbx'), mesh);
        await fs.writeFile(path.join(d, 'build.py'), pyCode);
        const fp = hash(id);
        await fs.writeFile(path.join(d, 'receipt.json'), JSON.stringify({
          id, parent, stage: 'clay', partId: '', faces: 6, sha256: hash(mesh), fingerprint: fp,
          resources: {'build.py': hash(Buffer.from(pyCode, 'utf8'))}, score: sc,
          createdBy: run108, createdAt: new Date().toISOString(),
        }));
        return {id, fp, pyCode};
      };
      const cpA = await mkCp108(null, '#cpA-93\n', 93);
      const cpB = await mkCp108(cpA.id, '#cpB-75\n', 75);
      const cpC = await mkCp108(cpA.id, '#cpC-74\n', 74);

      let activeCp = cpA;
      const sw108 = createStudioWorkers({
        dir: ws108, locale: 'en', assertCurrent() {}, log() {},
        invoke: async ({env}) => {
          if (env.MORPHOGEM_AGENT_ROLE === 'builder') {
            await atomicWrite(path.join(ws108, 'build.py'), activeCp.pyCode);
            await atomicWrite(path.join(ws108, 'selected.json'), JSON.stringify({
              id: activeCp.id, run: run108, stage: 'clay', partId: '', fingerprint: activeCp.fp,
            }));
            return {conversationId: 'cb108r58', response: 'built'};
          }
          return {
            conversationId: 'ca108r58',
            response: 'Audit\n<!-- MORPHOGEM_AUDIT_JSON {"shapeScore":9,"shapePass":true,"rejectedViews":[]} -->',
          };
        },
      });
      await sw108.work({partId: '', folder: ws108, prompt: 'A', env: {MORPHOGEM_AGENT_RUN: run108}});

      // Destination #1: `build.py` post-rename seal `EIO` during rollback of `cpB` -> compensates back to `cpB`!
      activeCp = cpB;
      let hitBuildSeal = false;
      const mBuildSeal = t.mock.method(fs, 'mkdir', async (target, ...rest) => {
        if (!hitBuildSeal && typeof target === 'string' &&
            target.includes('.cstamp-build.py.tok') && path.basename(target) === 'committed' &&
            (await fs.readFile(path.join(ws108, 'build.py'), 'utf8').catch(() => '')) === cpA.pyCode) {
          hitBuildSeal = true;
          const e = new Error('EIO: build.py post-rename seal failed');
          e.code = 'EIO';
          throw e;
        }
        return origMkdir(target, ...rest);
      });
      await assert.rejects(
        sw108.work({partId: '', folder: ws108, prompt: 'B-script-seal', env: {MORPHOGEM_AGENT_RUN: run108}}),
        /EIO: build\.py post-rename seal failed/
      );
      mBuildSeal.mock.restore();
      assert.equal(hitBuildSeal, true);
      assert.equal(await fs.readFile(path.join(ws108, 'build.py'), 'utf8'), cpB.pyCode, 'build.py MUST compensate back to cpB!');
      assert.equal(JSON.parse(await fs.readFile(path.join(ws108, 'selected.json'), 'utf8')).id, cpB.id);
      assert.equal(await fs.stat(path.join(ws108, `audit-${cpB.id}.json`)).then(() => true, () => false), false);

      // Destination #2: `selected.json` post-rename seal `EIO` during rollback of `cpB` -> compensates BOTH `selected.json` & `build.py` back to `cpB`!
      let hitSelSeal = false;
      const mSelSeal = t.mock.method(fs, 'mkdir', async (target, ...rest) => {
        if (!hitSelSeal && typeof target === 'string' &&
            target.includes('.cstamp-selected.json.tok') && path.basename(target) === 'committed' &&
            (await fs.readFile(path.join(ws108, 'selected.json'), 'utf8').catch(() => '')).includes(cpA.id)) {
          hitSelSeal = true;
          const e = new Error('EIO: selected.json post-rename seal failed');
          e.code = 'EIO';
          throw e;
        }
        return origMkdir(target, ...rest);
      });
      await assert.rejects(
        sw108.work({partId: '', folder: ws108, prompt: 'B-sel-seal', env: {MORPHOGEM_AGENT_RUN: run108}}),
        /EIO: selected\.json post-rename seal failed/
      );
      mSelSeal.mock.restore();
      assert.equal(hitSelSeal, true);
      assert.equal(await fs.readFile(path.join(ws108, 'build.py'), 'utf8'), cpB.pyCode, 'build.py MUST compensate back to cpB!');
      assert.equal(JSON.parse(await fs.readFile(path.join(ws108, 'selected.json'), 'utf8')).id, cpB.id, 'selected.json MUST compensate back to cpB!');
      assert.equal(await fs.stat(path.join(ws108, `audit-${cpB.id}.json`)).then(() => true, () => false), false);

      // Destination #3: `audit-${cpC.id}.json` post-rename seal `EIO` -> preserves committed rollback `[selected=A, script=A, audit-C=rolledBack]`!
      activeCp = cpC;
      let hitAudSeal = false;
      const mAudSeal = t.mock.method(fs, 'mkdir', async (target, ...rest) => {
        if (!hitAudSeal && typeof target === 'string' &&
            target.includes(`.cstamp-audit-${cpC.id}.json.tok`) && path.basename(target) === 'committed') {
          hitAudSeal = true;
          const e = new Error('EIO: audit post-rename seal failed');
          e.code = 'EIO';
          throw e;
        }
        return origMkdir(target, ...rest);
      });
      await assert.rejects(
        sw108.work({partId: '', folder: ws108, prompt: 'C-aud-seal', env: {MORPHOGEM_AGENT_RUN: run108}}),
        /EIO: audit post-rename seal failed/
      );
      mAudSeal.mock.restore();
      assert.equal(hitAudSeal, true);
      assert.equal(await fs.readFile(path.join(ws108, 'build.py'), 'utf8'), cpA.pyCode, 'Committed rollback build.py MUST be preserved!');
      assert.equal(JSON.parse(await fs.readFile(path.join(ws108, 'selected.json'), 'utf8')).id, cpA.id, 'Committed rollback selected.json MUST be preserved!');
      const audC = JSON.parse(await fs.readFile(path.join(ws108, `audit-${cpC.id}.json`), 'utf8'));
      assert.equal(audC.rolledBack, true);
      assert.equal(audC.bestId, cpA.id);
      assert.equal(sw108.audited.has(cpC.id), true);
    } finally {
      mWeakAllSync.mock.restore();
      mWeakAll.mock.restore();
    }
  }

  // 2) R58-P1-02: Mutating a historical receipt's immutable identity (`partId`, `createdBy`, or `fingerprint`)
  //    between completed worker turns MUST exclude that historical candidate from rollback!
  {
    for (const mutatedField of ['partId', 'createdBy', 'fingerprint']) {
      const ws109 = await tempDir(t);
      const run109 = randomUUID();
      await savePolicy(ws109, run109, s90);
      const mkCp109 = async (parent, pyCode, sc) => {
        const id = randomUUID();
        const d = path.join(ws109, id);
        await fs.mkdir(d, {recursive: true});
        await fs.writeFile(path.join(d, 'model.fbx'), mesh);
        await fs.writeFile(path.join(d, 'build.py'), pyCode);
        const fp = hash(id);
        const recPath = path.join(d, 'receipt.json');
        await fs.writeFile(recPath, JSON.stringify({
          id, parent, stage: 'clay', partId: 'hull', faces: 6, sha256: hash(mesh), fingerprint: fp,
          resources: {'build.py': hash(Buffer.from(pyCode, 'utf8'))}, score: sc,
          createdBy: run109, createdAt: new Date().toISOString(),
        }));
        return {id, fp, pyCode, recPath};
      };
      const cpA95 = await mkCp109(null, '#hull-95\n', 95);
      const cpB82 = await mkCp109(cpA95.id, '#hull-82\n', 82);
      let cur = cpA95;
      const sw109 = createStudioWorkers({
        dir: ws109, locale: 'en', assertCurrent() {}, log() {},
        invoke: async ({env}) => {
          if (env.MORPHOGEM_AGENT_ROLE === 'builder') {
            await atomicWrite(path.join(ws109, 'build.py'), cur.pyCode);
            await atomicWrite(path.join(ws109, 'selected.json'), JSON.stringify({
              id: cur.id, run: run109, stage: 'clay', partId: 'hull', fingerprint: cur.fp,
            }));
            return {conversationId: 'cb109r58', response: 'built'};
          }
          return {
            conversationId: 'ca109r58',
            response: 'Audit\n<!-- MORPHOGEM_AUDIT_JSON {"shapeScore":9,"shapePass":true,"rejectedViews":[]} -->',
          };
        },
      });
      await sw109.work({partId: 'hull', folder: ws109, prompt: '1', env: {MORPHOGEM_AGENT_RUN: run109}});

      // Tamper with `cpA95`'s receipt on disk between turns:
      const tamperedRec = JSON.parse(await fs.readFile(cpA95.recPath, 'utf8'));
      if (mutatedField === 'partId') tamperedRec.partId = 'other_part';
      else if (mutatedField === 'createdBy') tamperedRec.createdBy = randomUUID();
      else tamperedRec.fingerprint = hash('forged-fp');
      await fs.writeFile(cpA95.recPath, JSON.stringify(tamperedRec));

      // Point `cpB82.parent` to `null` when `partId`/`createdBy` changed so `lineage()` itself stays valid while `tracker` still holds `cpA95`:
      const recB = JSON.parse(await fs.readFile(cpB82.recPath, 'utf8'));
      recB.parent = null;
      await fs.writeFile(cpB82.recPath, JSON.stringify(recB));

      cur = cpB82;
      const res2 = await sw109.work({partId: 'hull', folder: ws109, prompt: '2', env: {MORPHOGEM_AGENT_RUN: run109}});
      assert.equal(res2.rolledBack, false, `Mutated historical receipt field ${mutatedField} MUST exclude cpA95 from rollback!`);
      assert.equal(JSON.parse(await fs.readFile(path.join(ws109, 'selected.json'), 'utf8')).id, cpB82.id);
    }
  }

  // 3) R58-P1-03: Injecting a valid `shapeVeto` into winning historical candidate A's `audit-${A.id}.json`
  //    right during rollback `build.py` `.tmp-*` preparation MUST abort rollback, retry & re-evaluate A as vetoed,
  //    and keep non-vetoed candidate B (`89`, `rolledBack: false`)!
  {
    const ws110 = await tempDir(t);
    const run110 = randomUUID();
    await savePolicy(ws110, run110, s90);
    const mkCp110 = async (parent, pyCode, sc) => {
      const id = randomUUID();
      const d = path.join(ws110, id);
      await fs.mkdir(d, {recursive: true});
      await fs.writeFile(path.join(d, 'model.fbx'), mesh);
      await fs.writeFile(path.join(d, 'build.py'), pyCode);
      const fp = hash(id);
      await fs.writeFile(path.join(d, 'receipt.json'), JSON.stringify({
        id, parent, stage: 'clay', partId: '', faces: 6, sha256: hash(mesh), fingerprint: fp,
        resources: {'build.py': hash(Buffer.from(pyCode, 'utf8'))}, score: sc,
        createdBy: run110, createdAt: new Date().toISOString(),
      }));
      return {id, fp, pyCode};
    };
    const cpA95 = await mkCp110(null, '#a95-win\n', 95);
    const cpB89 = await mkCp110(cpA95.id, '#b89-keep\n', 89);
    let cur = cpA95;
    const sw110 = createStudioWorkers({
      dir: ws110, locale: 'en', assertCurrent() {}, log() {},
      invoke: async ({env}) => {
        if (env.MORPHOGEM_AGENT_ROLE === 'builder') {
          await atomicWrite(path.join(ws110, 'build.py'), cur.pyCode);
          await atomicWrite(path.join(ws110, 'selected.json'), JSON.stringify({
            id: cur.id, run: run110, stage: 'clay', partId: '', fingerprint: cur.fp,
          }));
          return {conversationId: 'cb110r58', response: 'built'};
        }
        return {
          conversationId: 'ca110r58',
          response: 'Audit\n<!-- MORPHOGEM_AUDIT_JSON {"shapeScore":9,"shapePass":true,"rejectedViews":[]} -->',
        };
      },
    });
    await sw110.work({partId: '', folder: ws110, prompt: '1', env: {MORPHOGEM_AGENT_RUN: run110}});

    cur = cpB89;
    const audAPath = path.join(ws110, `audit-${cpA95.id}.json`);
    const origWf = fs.writeFile.bind(fs);
    const origRf = fs.readFile.bind(fs);
    let injectedDuringRollbackTmp = false;
    const mInjectVetoDuringRollback = t.mock.method(fs, 'writeFile', async (target, data, ...rest) => {
      const r = await origWf(target, data, ...rest);
      if (!injectedDuringRollbackTmp && typeof target === 'string' &&
          path.dirname(target) === ws110 && /^\.tmp-/.test(path.basename(target)) &&
          Buffer.isBuffer(data) && data.toString('utf8') === cpA95.pyCode) {
        injectedDuringRollbackTmp = true;
        const prevAud = JSON.parse(await origRf(audAPath, 'utf8'));
        delete prevAud.vetoReasons;
        await origWf(audAPath, JSON.stringify({
          ...prevAud,
          shapeScore: 3,
          shapePass: false,
          shapeVeto: true,
          hardVeto: true,
          passed: false,
        }));
      }
      return r;
    });
    const resB = await sw110.work({partId: '', folder: ws110, prompt: '2', env: {MORPHOGEM_AGENT_RUN: run110}});
    mInjectVetoDuringRollback.mock.restore();
    assert.equal(injectedDuringRollbackTmp, true);
    assert.equal(resB.rolledBack, false, 'Mid-rollback shapeVeto on historical best MUST prevent rollback and keep cpB89!');
    assert.equal(await fs.readFile(path.join(ws110, 'build.py'), 'utf8'), cpB89.pyCode);
    assert.equal(JSON.parse(await fs.readFile(path.join(ws110, 'selected.json'), 'utf8')).id, cpB89.id);
    const audB = JSON.parse(await fs.readFile(path.join(ws110, `audit-${cpB89.id}.json`), 'utf8'));
    assert.equal(audB.rolledBack, false);
    assert.equal(audB.bestId, cpB89.id);
  }

  // 4) R58-P1-04 & R58-P2-01:
  //    - Explicit `gateKey` AND UUID `viewId` checkpoints reject regressed `gate_revision` (restoring older rev 2 over rev 3)
  //      and contradictory `trusted_hash` at unchanged `gate_revision: 3` in BOTH `resolveQuality` and `createStudioWorkers.work`!
  //    - Leading UTF-8 BOM (`\uFEFF`) on `audit-<id>.json`, `view_gate.json`, and `diagnostics.json` is accepted cleanly!
  {
    const ws111 = await tempDir(t);
    const run111 = randomUUID();
    await savePolicy(ws111, run111, s90);
    const viewId = randomUUID();
    const gateDir = path.join(ws111, 'view-gates', viewId);
    await fs.mkdir(path.join(gateDir, 'aligned'), {recursive: true});
    await fs.writeFile(path.join(gateDir, 'aligned', 'front.png'), Buffer.from('PNG_R58_FRONT'));
    await fs.writeFile(path.join(gateDir, 'aligned', 'left.png'), Buffer.from('PNG_R58_LEFT'));

    const rev2Views = {
      front: {geometry: 'trusted', projection: 'trusted', aligned_path: 'aligned/front.png'},
      left: {geometry: 'rejected', projection: 'rejected', reason: 'old_demote', aligned_path: 'aligned/left.png'},
    };
    const rev2Hash = await computeTestGateTrustedHash(gateDir, rev2Views);
    const rev2Gate = {
      schema_version: 1, algo_version: 2, gate_revision: 2, trusted_hash: rev2Hash,
      trusted_geometry_views: ['front'], trusted_projection_views: ['front'],
      warnings: [], repair_views: [], closure_error_pct: 0.4, geometry_ceiling: 98, needs_view_repair: false,
      views: rev2Views,
    };

    const rev3Views = {
      front: {geometry: 'trusted', projection: 'trusted', aligned_path: 'aligned/front.png'},
      left: {geometry: 'trusted', projection: 'trusted', aligned_path: 'aligned/left.png'},
    };
    const rev3Hash = await computeTestGateTrustedHash(gateDir, rev3Views);
    const rev3Gate = {
      schema_version: 1, algo_version: 2, gate_revision: 3, trusted_hash: rev3Hash,
      trusted_geometry_views: ['front', 'left'], trusted_projection_views: ['front', 'left'],
      warnings: [], repair_views: [], closure_error_pct: 0.4, geometry_ceiling: 98, needs_view_repair: false,
      views: rev3Views,
    };

    // Write rev3 gate with leading UTF-8 BOM (`R58-P2-01`)!
    const gatePath = path.join(gateDir, 'view_gate.json');
    await fs.writeFile(gatePath, '\uFEFF' + JSON.stringify(rev3Gate));

    const cpId = randomUUID();
    const cpDir = path.join(ws111, cpId);
    await fs.mkdir(cpDir, {recursive: true});
    await fs.writeFile(path.join(cpDir, 'model.fbx'), mesh);
    const pyCode = '#r58-gate-rev3\n';
    await fs.writeFile(path.join(cpDir, 'build.py'), pyCode);
    const diagBytes = Buffer.from('\uFEFF' + JSON.stringify({
      score: 76, flat_extrusion_veto: false,
      details: [
        {view: 'front', clay_gate_pct: 98, geometry_fit_pct: 96, true_3d_structure_pct: 94, sil_match_6px_pct: 97, sil_match_3px_pct: 95, hd95_px: 4},
        {view: 'left', clay_gate_pct: 54, geometry_fit_pct: 55, true_3d_structure_pct: 80, sil_match_6px_pct: 60, sil_match_3px_pct: 50, hd95_px: 25},
      ],
      gate_binding: {gate_revision: 3, trusted_hash: rev3Hash},
    }), 'utf8');
    await fs.writeFile(path.join(cpDir, 'diagnostics.json'), diagBytes);
    const fp = hash(cpId);
    const rec = {
      id: cpId, stage: 'clay', partId: '', viewId, gateKey: viewId,
      faces: 6, sha256: hash(mesh), fingerprint: fp,
      resources: {'build.py': hash(Buffer.from(pyCode, 'utf8'))},
      evidenceHashes: {'diagnostics.json': hash(diagBytes)},
      qualityProtocol: 2, score: 76,
      createdBy: run111, createdAt: new Date().toISOString(),
    };
    await fs.writeFile(path.join(cpDir, 'receipt.json'), '\uFEFF' + JSON.stringify(rec));

    // Write BOM-prefixed valid audit at rev 3 (`R58-P2-01`) -> fails threshold cleanly (`corruptAudit: false, passed: false`):
    const audPath = path.join(ws111, `audit-${cpId}.json`);
    const validRev3Audit = {
      id: cpId, schemaVersion: 2, proofVerified: true,
      agentScore: 95, rubric: {shape: 10, volume: 9, clean: 9}, weakest: 9,
      gateBound: true, gateRevision: 3, gateTrustedHash: rev3Hash,
      committedTrustedViews: ['front', 'left'], evaluatedViews: ['front', 'left'],
      gateReconcileVersion: 2,
    };
    await fs.writeFile(audPath, '\uFEFF' + JSON.stringify(validRev3Audit));
    const qBomOk = await resolveQuality(ws111, rec, s90);
    assert.equal(qBomOk.corruptAudit, false, 'BOM-prefixed audit/gate/diagnostics MUST NOT be rejected as corrupt!');
    assert.equal(qBomOk.passed, false);

    // Also verify worker re-audit accepts BOM-prefixed existing `audit-${cpId}.json` cleanly:
    const sw111 = createStudioWorkers({
      dir: ws111, locale: 'en', assertCurrent() {}, log() {},
      invoke: async ({env}) => {
        if (env.MORPHOGEM_AGENT_ROLE === 'builder') {
          await atomicWrite(path.join(ws111, 'build.py'), pyCode);
          await atomicWrite(path.join(ws111, 'selected.json'), JSON.stringify({
            id: cpId, run: run111, stage: 'clay', partId: '', viewId, fingerprint: fp,
          }));
          return {conversationId: 'cb111r58', response: 'built'};
        }
        return {
          conversationId: 'ca111r58',
          response: 'Audit\n<!-- MORPHOGEM_AUDIT_JSON {"shapeScore":9,"shapePass":true,"rejectedViews":[{"view":"left","reason":"try_demote"}]} -->',
        };
      },
    });

    // Now restore the older valid `gate_revision: 2` (`front`-only = 98!) over `gatePath` (`R58-P1-04`):
    await fs.writeFile(gatePath, JSON.stringify(rev2Gate));
    const qRegressed = await resolveQuality(ws111, rec, s90);
    assert.equal(qRegressed.corruptAudit, true, 'Older revision-2 gate restored over revision-3 checkpoint MUST fail closed!');
    assert.equal(qRegressed.passed, false);

    // Re-running worker audit (even with two trusted views + `rejectedViews: [{view: 'left'}]`) MUST ALSO fail closed without staging demotion or bumping rev2 -> rev3!
    await fs.writeFile(gatePath, JSON.stringify({...rev3Gate, gate_revision: 2}));
    let demoteStageWrites111 = 0;
    const origRen111 = fs.rename.bind(fs);
    const mSpyDemote111 = t.mock.method(fs, 'rename', async (src, dst, ...rest) => {
      if (typeof dst === 'string' && path.basename(dst).startsWith('audit-demote-')) {
        demoteStageWrites111++;
      }
      return origRen111(src, dst, ...rest);
    });
    await sw111.work({partId: '', folder: ws111, prompt: 'regressed-gate', env: {MORPHOGEM_AGENT_RUN: run111}});
    mSpyDemote111.mock.restore();
    assert.equal(demoteStageWrites111, 0, 'Regressed gate MUST NEVER stage audit-demote-*.json or call agent_view_gate.py!');
    const qAfterWorkerOnRegressed = await resolveQuality(ws111, rec, s90);
    assert.equal(qAfterWorkerOnRegressed.corruptAudit, true, 'Worker audit on regressed gate MUST fail closed!');
    assert.equal(qAfterWorkerOnRegressed.passed, false);
    assert.equal(JSON.parse(await fs.readFile(gatePath, 'utf8')).gate_revision, 2, 'Regressed gate MUST NOT be mutated forward!');

    // Contradictory `trusted_hash` at unchanged `gate_revision: 3` MUST ALSO fail closed!
    await fs.writeFile(audPath, '\uFEFF' + JSON.stringify(validRev3Audit));
    await fs.writeFile(gatePath, JSON.stringify({...rev2Gate, gate_revision: 3}));
    const qContradictHash = await resolveQuality(ws111, rec, s90);
    assert.equal(qContradictHash.corruptAudit, true, 'Contradictory trusted_hash at identical gate_revision MUST fail closed!');
    assert.equal(qContradictHash.passed, false);
  }
});

test('review #35 regressions (Round 59): post-seal stamp-lock release recovery (P1-01), sync selection rollback checks (P1-02), parallel post-rename stamp rollback (P1-03), strict diagnostics gate_binding validation (P1-04), refreshed compensation baselines on tx retry (P2-01), and tied-score earliest-best rollback (P2-02)', async t => {
  const {createHash} = await import('node:crypto');
  const fsSyncMod = (await import('node:fs')).default;
  const {
    atomicWrite,
    getFileCommitToken,
    readVerifiedCommitStamp,
    resolveLockTicketPrefix,
  } = await import('../server/server-blender.mjs');
  const {agentCommand} = await import('../scripts/blender-agent.mjs');
  const {recordArtifact} = await import('../scripts/agent-artifacts.mjs');
  const {runParallelParts} = await import('../scripts/agent-parallel.mjs');
  const {createStudioWorkers} = await import('../scripts/agent-studio-workers.mjs');
  const {savePolicy} = await import('../scripts/agent-quality.mjs');
  const {encodeRgbaPng} = await import('../scripts/mask-and-ratio-guides.mjs');
  const hash = b => createHash('sha256').update(b).digest('hex');
  const png = encodeRgbaPng(16, 16, new Uint8Array(16 * 16 * 4).fill(185));
  const mesh = Buffer.alloc(80);
  mesh.write('Kaydara FBX Binary  \0');
  mesh.writeUInt32LE(7400, 23);
  const s90 = modelSettings({clayThreshold: 90, coloringThreshold: 88, materialThreshold: 85});

  const computeTestGateTrustedHash = async (gateDir, viewsObj) => {
    const rows = [];
    for (const [vName, vInfo] of Object.entries(viewsObj).sort(([a], [b]) => (a < b ? -1 : (a > b ? 1 : 0)))) {
      const p = path.isAbsolute(vInfo.aligned_path) ? vInfo.aligned_path : path.join(gateDir, vInfo.aligned_path);
      rows.push([vName, vInfo.geometry, vInfo.projection, hash(await fs.readFile(p))]);
    }
    return hash(Buffer.from(JSON.stringify(rows), 'utf8'));
  };

  // 1) R59-P1-01: Post-seal internal `.cstamp-*.tok` lock-release `EBUSY` (seal `committed` WAS created on disk!)
  //    MUST mark `stampCommitted: true` + live `commitToken` so worker rollback compensates `build.py` and `selected.json`
  //    cleanly back to `cpB` with ZERO split state and ZERO bogus `Preserved intervening modification` error!
  {
    const ws112 = await tempDir(t);
    const run112 = randomUUID();
    await savePolicy(ws112, run112, s90);
    const origLstat = fs.lstat.bind(fs);
    const origLstatSync = fsSyncMod.lstatSync.bind(fsSyncMod);
    const origMkdir = fs.mkdir.bind(fs);
    const fixedTs = 1700000900000;

    const infoCache = new Map();
    const isStampRelTicket = async (target, dirPath, stampBase) => {
      if (typeof target !== 'string') return false;
      const full = path.join(dirPath, stampBase);
      if (!infoCache.has(full)) infoCache.set(full, await resolveLockTicketPrefix(full));
      const info = infoCache.get(full);
      return path.dirname(target) === info.shardDir && path.basename(target).startsWith(`${info.prefix}rel-`);
    };

    const mWeak = t.mock.method(fs, 'lstat', async (target, ...rest) => {
      const st = await origLstat(target, ...rest);
      if (typeof target === 'string' && target.startsWith(ws112) && st.isFile()) {
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
          ino: 0, mtimeMs: fixedTs, ctimeMs: fixedTs, birthtimeMs: fixedTs,
        });
      }
      return st;
    });
    const mWeakSync = t.mock.method(fsSyncMod, 'lstatSync', (target, ...rest) => {
      const st = origLstatSync(target, ...rest);
      if (typeof target === 'string' && target.startsWith(ws112) && st.isFile()) {
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
          ino: 0, mtimeMs: fixedTs, ctimeMs: fixedTs, birthtimeMs: fixedTs,
        });
      }
      return st;
    });

    try {
      const mkCp = async (parent, pyCode, sc) => {
        const id = randomUUID();
        const d = path.join(ws112, id);
        await fs.mkdir(d, {recursive: true});
        await fs.writeFile(path.join(d, 'model.fbx'), mesh);
        await fs.writeFile(path.join(d, 'build.py'), pyCode);
        const fp = hash(id);
        await fs.writeFile(path.join(d, 'receipt.json'), JSON.stringify({
          id, parent, stage: 'clay', partId: '', faces: 6, sha256: hash(mesh), fingerprint: fp,
          resources: {'build.py': hash(Buffer.from(pyCode, 'utf8'))}, score: sc,
          createdBy: run112, createdAt: new Date().toISOString(),
        }));
        return {id, fp, pyCode};
      };
      const cpA = await mkCp(null, '#r59-A-94\n', 94);
      const cpB = await mkCp(cpA.id, '#r59-B-76\n', 76);
      let active = cpA;
      const sw112 = createStudioWorkers({
        dir: ws112, locale: 'en', assertCurrent() {}, log() {},
        invoke: async ({env}) => {
          if (env.MORPHOGEM_AGENT_ROLE === 'builder') {
            await atomicWrite(path.join(ws112, 'build.py'), active.pyCode);
            await atomicWrite(path.join(ws112, 'selected.json'), JSON.stringify({
              id: active.id, run: run112, stage: 'clay', partId: '', fingerprint: active.fp,
            }));
            return {conversationId: 'cb112r59', response: 'built'};
          }
          return {
            conversationId: 'ca112r59',
            response: 'Audit\n<!-- MORPHOGEM_AUDIT_JSON {"shapeScore":9,"shapePass":true,"rejectedViews":[]} -->',
          };
        },
      });
      await sw112.work({partId: '', folder: ws112, prompt: 'A', env: {MORPHOGEM_AGENT_RUN: run112}});

      // Row 1: `build.py` seal succeeds (`committed` created), then `.cstamp-build.py.tok` lock release throws `EBUSY`!
      active = cpB;
      let sawBuildSealed = false;
      let failedBuildRelTarget = '';
      const mBuildPostSealRel = t.mock.method(fs, 'mkdir', async (target, ...rest) => {
        if (sawBuildSealed && await isStampRelTicket(target, ws112, '.cstamp-build.py.tok')) {
          if (!failedBuildRelTarget) failedBuildRelTarget = target;
          if (target === failedBuildRelTarget) {
            const e = new Error('EBUSY: post-seal build.py stamp lock release failed');
            e.code = 'EBUSY';
            throw e;
          }
        }
        const r = await origMkdir(target, ...rest);
        if (!sawBuildSealed && typeof target === 'string' &&
            target.includes('.cstamp-build.py.tok') && path.basename(target) === 'committed' &&
            (await fs.readFile(path.join(ws112, 'build.py'), 'utf8').catch(() => '')) === cpA.pyCode) {
          sawBuildSealed = true;
        }
        return r;
      });
      let errRow1 = null;
      try {
        await sw112.work({partId: '', folder: ws112, prompt: 'B-row1', env: {MORPHOGEM_AGENT_RUN: run112}});
      } catch (e) {
        errRow1 = e;
      } finally {
        mBuildPostSealRel.mock.restore();
      }
      assert.ok(failedBuildRelTarget.length > 0);
      assert.equal(errRow1?.code, 'EBUSY');
      assert.equal(
        Array.isArray(errRow1?.cleanupErrors) && errRow1.cleanupErrors.some(e => /Preserved intervening modification/.test(e.message)),
        false,
        'Post-seal stamp-lock release MUST NOT falsely claim intervening modification!'
      );
      assert.equal(await fs.readFile(path.join(ws112, 'build.py'), 'utf8'), cpB.pyCode, 'build.py MUST compensate back to cpB!');
      assert.equal(JSON.parse(await fs.readFile(path.join(ws112, 'selected.json'), 'utf8')).id, cpB.id);
      assert.equal(await fs.stat(path.join(ws112, `audit-${cpB.id}.json`)).then(() => true, () => false), false);

      // Row 2: `selected.json` seal succeeds (`committed` created), then `.cstamp-selected.json.tok` lock release throws `EBUSY`!
      let sawSelSealed = false;
      let failedSelRelTarget = '';
      const mSelPostSealRel = t.mock.method(fs, 'mkdir', async (target, ...rest) => {
        if (sawSelSealed && await isStampRelTicket(target, ws112, '.cstamp-selected.json.tok')) {
          if (!failedSelRelTarget) failedSelRelTarget = target;
          if (target === failedSelRelTarget) {
            const e = new Error('EBUSY: post-seal selected.json stamp lock release failed');
            e.code = 'EBUSY';
            throw e;
          }
        }
        const r = await origMkdir(target, ...rest);
        if (!sawSelSealed && typeof target === 'string' &&
            target.includes('.cstamp-selected.json.tok') && path.basename(target) === 'committed' &&
            (await fs.readFile(path.join(ws112, 'selected.json'), 'utf8').catch(() => '')).includes(cpA.id)) {
          sawSelSealed = true;
        }
        return r;
      });
      let errRow2 = null;
      try {
        await sw112.work({partId: '', folder: ws112, prompt: 'B-row2', env: {MORPHOGEM_AGENT_RUN: run112}});
      } catch (e) {
        errRow2 = e;
      } finally {
        mSelPostSealRel.mock.restore();
      }
      assert.ok(failedSelRelTarget.length > 0);
      assert.equal(errRow2?.code, 'EBUSY');
      assert.equal(
        Array.isArray(errRow2?.cleanupErrors) && errRow2.cleanupErrors.some(e => /Preserved intervening modification/.test(e.message)),
        false
      );
      assert.equal(await fs.readFile(path.join(ws112, 'build.py'), 'utf8'), cpB.pyCode, 'build.py MUST compensate back to cpB!');
      assert.equal(JSON.parse(await fs.readFile(path.join(ws112, 'selected.json'), 'utf8')).id, cpB.id, 'selected.json MUST compensate back to cpB!');
      assert.equal(getFileCommitToken(path.join(ws112, 'selected.json')), await readVerifiedCommitStamp(path.join(ws112, 'selected.json')));
    } finally {
      mWeakSync.mock.restore();
      mWeak.mock.restore();
    }
  }

  // 2) R59-P1-02: `rollbackCreatedCheckpointsSafely` MUST run synchronous `finalSyncCheck` before `fs.rename` / `fs.unlink`
  //    so a microtask modifying `selected.json` right after the async stamp read is NEVER overwritten or deleted!
  {
    for (const hadPriorSelected of [true, false]) {
      const ws113 = await tempDir(t);
      const run113 = randomUUID();
      await fs.writeFile(path.join(ws113, 'img.png'), png);
      const origLstat = fs.lstat.bind(fs);
      const origLstatSync = fsSyncMod.lstatSync.bind(fsSyncMod);
      const origMkdir = fs.mkdir.bind(fs);
      const origReaddir = fs.readdir.bind(fs);
      const origWf = fs.writeFile.bind(fs);
      const fixedTs = 1700001200000;

      const mWeak = t.mock.method(fs, 'lstat', async (target, ...rest) => {
        const st = await origLstat(target, ...rest);
        if (typeof target === 'string' && target.startsWith(ws113) && st.isFile() &&
            (path.basename(target) === 'selected.json' || /^\.tmp-/.test(path.basename(target)))) {
          return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
            ino: 0, mtimeMs: fixedTs, ctimeMs: fixedTs, birthtimeMs: fixedTs,
          });
        }
        return st;
      });
      const mWeakSync = t.mock.method(fsSyncMod, 'lstatSync', (target, ...rest) => {
        const st = origLstatSync(target, ...rest);
        if (typeof target === 'string' && target.startsWith(ws113) && st.isFile() &&
            (path.basename(target) === 'selected.json' || /^\.tmp-/.test(path.basename(target)))) {
          return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
            ino: 0, mtimeMs: fixedTs, ctimeMs: fixedTs, birthtimeMs: fixedTs,
          });
        }
        return st;
      });

      try {
        const selFile = path.join(ws113, 'selected.json');
        const manualId = randomUUID();
        if (hadPriorSelected) {
          const priorBom = await recordArtifact(ws113, run113, {
            stage: 'bom', parts: [{id: 'p1', name: 'P1'}],
          });
          await agentCommand(ws113, run113, 'select', priorBom.id);
        }
        await fs.writeFile(path.join(ws113, 'manifest.json'), JSON.stringify({
          stage: 'part_design', partId: 'p1', partName: 'P1', images: {design: 'img.png'},
        }));

        let injectedSealFail = false;
        let sawInitialOwnershipSyncCheck = false;
        let sawCompStampPrepared = false;
        let scheduledPostVerdictMutation = false;
        let injectedMicroEdit = false;
        let compDestRenameAttempted = false;
        let compUnlinkAttempted = false;
        const origRename = fs.rename.bind(fs);
        const origUnlink = fs.unlink.bind(fs);
        const origReadFileSync = fsSyncMod.readFileSync.bind(fsSyncMod);
        const selStampDir = path.join(ws113, '.cstamp-selected.json.tok');
        const mTrackSyncRead = t.mock.method(fsSyncMod, 'readFileSync', (target, ...rest) => {
          const buf = origReadFileSync(target, ...rest);
          if (injectedSealFail && target === selFile) {
            sawInitialOwnershipSyncCheck = true;
          }
          return buf;
        });
        const mFailSelSeal = t.mock.method(fs, 'mkdir', async (target, ...rest) => {
          if (!injectedSealFail && typeof target === 'string' &&
              target.includes('.cstamp-selected.json.tok') && path.basename(target) === 'committed') {
            injectedSealFail = true;
            const e = new Error('EIO: record select seal failed');
            e.code = 'EIO';
            throw e;
          }
          const r = await origMkdir(target, ...rest);
          if (injectedSealFail && typeof target === 'string' &&
              path.dirname(target) === selStampDir && /^mgcs1-/.test(path.basename(target))) {
            sawCompStampPrepared = true;
          }
          return r;
        });
        const mTrackRen = t.mock.method(fs, 'rename', async (src, dst, ...rest) => {
          if (injectedMicroEdit && dst === selFile) {
            compDestRenameAttempted = true;
          }
          return origRename(src, dst, ...rest);
        });
        const mTrackUnlink = t.mock.method(fs, 'unlink', async (target, ...rest) => {
          if (injectedMicroEdit && target === selFile) {
            compUnlinkAttempted = true;
          }
          return origUnlink(target, ...rest);
        });
        // Schedule a 2-hop microtask right as the FINAL `lstat(.../committed)` inside `readVerifiedCommitStamp` settles
        // (`Round 61 P2-04`): Hop 1 runs when `readVerifiedCommitStamp` resolves into `verifyComp`/`verifyBeforeUnlink`
        // (returning `{ok:true,finalSyncCheck}` / `{abort:false,finalSyncCheck}`); Hop 2 runs AFTER the async callback
        // has ALREADY returned and IMMEDIATELY BEFORE `finalSyncCheck()` executes synchronously!
        const mWeakPostVerdict = t.mock.method(fs, 'lstat', async (target, ...rest) => {
          const isFinalSealProbe = Boolean(
            injectedSealFail &&
            !scheduledPostVerdictMutation &&
            typeof target === 'string' &&
            target.startsWith(selStampDir) &&
            path.basename(target) === 'committed' &&
            (hadPriorSelected ? sawCompStampPrepared : sawInitialOwnershipSyncCheck)
          );
          try {
            const st = await origLstat(target, ...rest);
            if (isFinalSealProbe && hadPriorSelected) {
              scheduledPostVerdictMutation = true;
              queueMicrotask(() => queueMicrotask(() => {
                injectedMicroEdit = true;
                fsSyncMod.writeFileSync(selFile, JSON.stringify({id: manualId, run: run113, stage: 'clay', manual: true}));
              }));
            }
            if (typeof target === 'string' && target.startsWith(ws113) && st.isFile() &&
                (path.basename(target) === 'selected.json' || /^\.tmp-/.test(path.basename(target)))) {
              return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
                ino: 0, mtimeMs: fixedTs, ctimeMs: fixedTs, birthtimeMs: fixedTs,
              });
            }
            return st;
          } catch (err) {
            if (isFinalSealProbe && !hadPriorSelected && err?.code === 'ENOENT') {
              scheduledPostVerdictMutation = true;
              queueMicrotask(() => queueMicrotask(() => {
                injectedMicroEdit = true;
                fsSyncMod.writeFileSync(selFile, JSON.stringify({id: manualId, run: run113, stage: 'clay', manual: true}));
              }));
            }
            throw err;
          }
        });
        await assert.rejects(
          agentCommand(ws113, run113, 'record', 'manifest.json'),
          /EIO: record select seal failed/
        );
        mWeakPostVerdict.mock.restore();
        mTrackUnlink.mock.restore();
        mTrackRen.mock.restore();
        mFailSelSeal.mock.restore();
        mTrackSyncRead.mock.restore();
        assert.equal(injectedSealFail, true);
        assert.equal(injectedMicroEdit, true);
        assert.equal(compDestRenameAttempted, false, 'finalSyncCheck MUST block fs.rename after final async stamp read!');
        assert.equal(compUnlinkAttempted, false, 'finalSyncCheck MUST block fs.unlink after final async stamp read!');
        assert.equal(
          JSON.parse(await fs.readFile(selFile, 'utf8')).id,
          manualId,
          `Manual selected.json edit (hadPrior=${hadPriorSelected}) MUST survive rollback!`
        );
      } finally {
        mWeakSync.mock.restore();
        mWeak.mock.restore();
      }
    }
  }

  // 3) R59-P1-03: `runParallelParts` post-rename stamp seal `EIO` on `join.json` under weak inode (`ino === 0`)
  //    MUST register `join.json` in `touchedMainFiles` and roll back BOTH `join.json` and `join-<run>.json` cleanly!
  {
    const ws114 = await tempDir(t);
    const run114 = randomUUID();
    await fs.writeFile(path.join(ws114, 'image.png'), png);
    const bom114 = await recordArtifact(ws114, run114, {
      stage: 'bom',
      parts: [{id: 'leg_l', name: 'Left Leg'}, {id: 'leg_r', name: 'Right Leg'}],
    });
    await agentCommand(ws114, run114, 'select', bom114.id);

    const buildStages114 = async (part, audSet) => {
      const pd = await recordArtifact(ws114, part.runId, {
        stage: 'part_design', partId: part.partId, partName: part.partName, images: {design: 'image.png'},
      }, {parent: bom114.id, baseDir: ws114});
      await agentCommand(ws114, part.runId, 'select', pd.id);
      const pv = await recordArtifact(ws114, part.runId, {
        stage: 'part_views', partId: part.partId, partName: part.partName, images: {front: 'image.png'},
      }, {parent: pd.id, baseDir: ws114});
      await agentCommand(ws114, part.runId, 'select', pv.id);
      let parentId = pv.id;
      for (const st of ['clay', 'coloring', 'material']) {
        const id = randomUUID();
        const d = path.join(ws114, id);
        await fs.mkdir(d, {recursive: true});
        const py = `# ${part.partId} ${st}\n`;
        await fs.writeFile(path.join(d, 'model.fbx'), mesh);
        await fs.writeFile(path.join(d, 'build.py'), py);
        const fp = hash(`${id}:${st}`);
        await fs.writeFile(path.join(d, 'receipt.json'), JSON.stringify({
          id, parent: parentId, viewId: pv.id, stage: st, partId: part.partId, partName: part.partName,
          faces: 6, sha256: hash(mesh), fingerprint: fp, resources: {'build.py': hash(Buffer.from(py, 'utf8'))},
          score: 95, createdBy: part.runId, createdAt: new Date().toISOString(),
        }));
        audSet.add(id);
        await agentCommand(ws114, part.runId, 'select', id);
        parentId = id;
      }
    };

    const origLstat = fs.lstat.bind(fs);
    const origLstatSync = fsSyncMod.lstatSync.bind(fsSyncMod);
    const origMkdir = fs.mkdir.bind(fs);
    const fixedTs = 1700001500000;
    const isWeakTarget114 = target => (
      typeof target === 'string' && target.startsWith(ws114) &&
      (/^(?:join(?:-[a-f0-9-]+)?|selected|branch|placement)\.json$/i.test(path.basename(target)) ||
       /^\.tmp-/.test(path.basename(target)))
    );
    const mWeak = t.mock.method(fs, 'lstat', async (target, ...rest) => {
      const st = await origLstat(target, ...rest);
      if (isWeakTarget114(target) && st.isFile()) {
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
          ino: 0, mtimeMs: fixedTs, ctimeMs: fixedTs, birthtimeMs: fixedTs,
        });
      }
      return st;
    });
    const mWeakSync = t.mock.method(fsSyncMod, 'lstatSync', (target, ...rest) => {
      const st = origLstatSync(target, ...rest);
      if (isWeakTarget114(target) && st.isFile()) {
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
          ino: 0, mtimeMs: fixedTs, ctimeMs: fixedTs, birthtimeMs: fixedTs,
        });
      }
      return st;
    });

    let hitJoinSealEio = false;
    const mJoinSeal = t.mock.method(fs, 'mkdir', async (target, ...rest) => {
      if (!hitJoinSealEio && typeof target === 'string' &&
          target.includes('.cstamp-join.json.tok') && path.basename(target) === 'committed') {
        hitJoinSealEio = true;
        const e = new Error('EIO: join.json post-rename seal failed');
        e.code = 'EIO';
        throw e;
      }
      return origMkdir(target, ...rest);
    });
    try {
      const aud114 = new Set();
      await assert.rejects(
        runParallelParts({
          dir: ws114, draftDir: ws114, run: run114,
          settings: {...s90, concurrency: 2, maxIterations: 2},
          assertCurrent() {}, onState() {}, audited: aud114,
          execute: ({part}) => buildStages114(part, aud114),
        }),
        /EIO: join\.json post-rename seal failed/
      );
      assert.equal(hitJoinSealEio, true);
      assert.equal(await fs.stat(path.join(ws114, 'join.json')).then(() => true, () => false), false, 'join.json MUST be rolled back after post-rename seal failure!');
      assert.equal(await fs.stat(path.join(ws114, `join-${run114}.json`)).then(() => true, () => false), false, 'join-<run>.json MUST ALSO be rolled back!');
    } finally {
      mJoinSeal.mock.restore();
      mWeakSync.mock.restore();
      mWeak.mock.restore();
    }
  }

  // 4) R59-P1-04: Malformed or incomplete `diagnostics.json` `gate_binding` metadata (`gate_revision: "3"`,
  //    `trusted_hash: "bad"`, incomplete `{gate_revision: 3}`, empty `{}`) MUST fail closed (`corruptAudit: true, passed: false`)!
  {
    const ws115 = await tempDir(t);
    const run115 = randomUUID();
    await savePolicy(ws115, run115, s90);
    const viewId = randomUUID();
    const gateDir = path.join(ws115, 'view-gates', viewId);
    await fs.mkdir(path.join(gateDir, 'aligned'), {recursive: true});
    await fs.writeFile(path.join(gateDir, 'aligned', 'front.png'), Buffer.from('PNG_R59_FRONT'));
    await fs.writeFile(path.join(gateDir, 'aligned', 'left.png'), Buffer.from('PNG_R59_LEFT'));

    const rev2Views = {
      front: {geometry: 'trusted', projection: 'trusted', aligned_path: 'aligned/front.png'},
      left: {geometry: 'rejected', projection: 'rejected', reason: 'demoted', aligned_path: 'aligned/left.png'},
    };
    const rev2Hash = await computeTestGateTrustedHash(gateDir, rev2Views);
    const rev2Gate = {
      schema_version: 1, algo_version: 2, gate_revision: 2, trusted_hash: rev2Hash,
      trusted_geometry_views: ['front'], trusted_projection_views: ['front'], views: rev2Views,
    };
    const rev3ConflictGate = {...rev2Gate, gate_revision: 3};

    for (const [badGateBinding, liveGate] of [
      [{gate_revision: '3', trusted_hash: 'a'.repeat(64)}, rev2Gate],
      [{gate_revision: 3, trusted_hash: 'bad'}, rev3ConflictGate],
      [{gate_revision: 3}, rev3ConflictGate],
      [{}, rev2Gate],
    ]) {
      await fs.writeFile(path.join(gateDir, 'view_gate.json'), JSON.stringify(liveGate));
      const cpId = randomUUID();
      const cpDir = path.join(ws115, cpId);
      await fs.mkdir(cpDir, {recursive: true});
      await fs.writeFile(path.join(cpDir, 'model.fbx'), mesh);
      const pyCode = '#r59-bad-gb\n';
      await fs.writeFile(path.join(cpDir, 'build.py'), pyCode);
      const diagBytes = Buffer.from(JSON.stringify({
        score: 76, flat_extrusion_veto: false,
        details: [
          {view: 'front', clay_gate_pct: 98, geometry_fit_pct: 96, true_3d_structure_pct: 94},
          {view: 'left', clay_gate_pct: 54, geometry_fit_pct: 55, true_3d_structure_pct: 80},
        ],
        gate_binding: badGateBinding,
      }), 'utf8');
      await fs.writeFile(path.join(cpDir, 'diagnostics.json'), diagBytes);
      const fp = hash(cpId);
      const rec = {
        id: cpId, stage: 'clay', partId: '', viewId, gateKey: viewId,
        faces: 6, sha256: hash(mesh), fingerprint: fp,
        resources: {'build.py': hash(Buffer.from(pyCode, 'utf8'))},
        evidenceHashes: {'diagnostics.json': hash(diagBytes)},
        qualityProtocol: 2, score: 76,
        createdBy: run115, createdAt: new Date().toISOString(),
      };
      await fs.writeFile(path.join(cpDir, 'receipt.json'), JSON.stringify(rec));
      await fs.writeFile(path.join(ws115, `audit-${cpId}.json`), JSON.stringify({
        id: cpId, schemaVersion: 2, proofVerified: true,
        agentScore: 95, rubric: {shape: 10, volume: 9, clean: 9}, weakest: 9,
      }));
      const qRes = await resolveQuality(ws115, rec, s90);
      assert.equal(qRes.corruptAudit, true, `Malformed gate_binding ${JSON.stringify(badGateBinding)} MUST fail closed!`);
      assert.equal(qRes.passed, false);

      await fs.rm(path.join(ws115, `audit-${cpId}.json`), {force: true});
      const sw115 = createStudioWorkers({
        dir: ws115, locale: 'en', assertCurrent() {}, log() {},
        invoke: async ({env}) => {
          if (env.MORPHOGEM_AGENT_ROLE === 'builder') {
            await atomicWrite(path.join(ws115, 'build.py'), pyCode);
            await atomicWrite(path.join(ws115, 'selected.json'), JSON.stringify({
              id: cpId, run: run115, stage: 'clay', partId: '', viewId, fingerprint: fp,
            }));
            return {conversationId: 'cb115', response: 'built'};
          }
          return {
            conversationId: 'ca115',
            response: 'Audit\n<!-- MORPHOGEM_AUDIT_JSON {"shapeScore":9,"shapePass":true,"rejectedViews":[]} -->',
          };
        },
      });
      await sw115.work({partId: '', folder: ws115, prompt: 'gb', env: {MORPHOGEM_AGENT_RUN: run115}});
      const qAfterSw = await resolveQuality(ws115, rec, s90);
      assert.equal(qAfterSw.corruptAudit, true);
      assert.equal(qAfterSw.passed, false);
    }
  }

  // 5) R59-P2-01 & R59-P2-02:
  //    - P2-01: Historical audit mutating during `selected.json` `.tmp-*` write (while historical A still wins!)
  //      AND during final `audit-C.json` `.tmp-*` write refreshes compensation baselines so tx retry succeeds cleanly!
  //    - P2-02: Exact tie-score rollback (`95` vs `95`) retains earliest best `cpA` cleanly without spurious retry or failure!
  {
    const ws116 = await tempDir(t);
    const run116 = randomUUID();
    await savePolicy(ws116, run116, s90);
    const mkCp = async (parent, pyCode, sc) => {
      const id = randomUUID();
      const d = path.join(ws116, id);
      await fs.mkdir(d, {recursive: true});
      await fs.writeFile(path.join(d, 'model.fbx'), mesh);
      await fs.writeFile(path.join(d, 'build.py'), pyCode);
      const fp = hash(id);
      await fs.writeFile(path.join(d, 'receipt.json'), JSON.stringify({
        id, parent, stage: 'clay', partId: '', faces: 6, sha256: hash(mesh), fingerprint: fp,
        resources: {'build.py': hash(Buffer.from(pyCode, 'utf8'))}, score: sc,
        createdBy: run116, createdAt: new Date().toISOString(),
      }));
      return {id, fp, pyCode};
    };
    const cpA95 = await mkCp(null, '#tie-A-95\n', 95);
    const cpBTie95 = await mkCp(cpA95.id, '#tie-B-95\n', 95);
    const cpC82 = await mkCp(cpA95.id, '#reg-C-82\n', 82);
    const cpD81 = await mkCp(cpA95.id, '#reg-D-81\n', 81);

    let active = cpA95;
    const sw116 = createStudioWorkers({
      dir: ws116, locale: 'en', assertCurrent() {}, log() {},
      invoke: async ({env}) => {
        if (env.MORPHOGEM_AGENT_ROLE === 'builder') {
          await atomicWrite(path.join(ws116, 'build.py'), active.pyCode);
          await atomicWrite(path.join(ws116, 'selected.json'), JSON.stringify({
            id: active.id, run: run116, stage: 'clay', partId: '', fingerprint: active.fp,
          }));
          return {conversationId: 'cb116r59', response: 'built'};
        }
        return {
          conversationId: 'ca116r59',
          response: 'Audit\n<!-- MORPHOGEM_AUDIT_JSON {"shapeScore":9,"shapePass":true,"rejectedViews":[]} -->',
        };
      },
    });
    await sw116.work({partId: '', folder: ws116, prompt: '1', env: {MORPHOGEM_AGENT_RUN: run116}});

    // P2-02: Tied score `95` vs `95` MUST roll back cleanly to earliest best `cpA95` and complete `audit-${cpBTie95.id}.json`!
    active = cpBTie95;
    const resTie = await sw116.work({partId: '', folder: ws116, prompt: '2-tie', env: {MORPHOGEM_AGENT_RUN: run116}});
    assert.equal(resTie.rolledBack, true, 'Exact tie MUST retain earliest historical best cpA95!');
    assert.equal(await fs.readFile(path.join(ws116, 'build.py'), 'utf8'), cpA95.pyCode);
    assert.equal(JSON.parse(await fs.readFile(path.join(ws116, 'selected.json'), 'utf8')).id, cpA95.id);
    const audTie = JSON.parse(await fs.readFile(path.join(ws116, `audit-${cpBTie95.id}.json`), 'utf8'));
    assert.equal(audTie.rolledBack, true);
    assert.equal(audTie.bestId, cpA95.id);

    // P2-01 Case A: Historical `audit-${cpA95.id}.json` mutates during `selected.json` `.tmp-*` write (while `cpA95` STILL wins!)
    active = cpC82;
    const audAPath = path.join(ws116, `audit-${cpA95.id}.json`);
    const origWf = fs.writeFile.bind(fs);
    const origRf = fs.readFile.bind(fs);
    let mutatedDuringSelTmp = false;
    const mSelTmp = t.mock.method(fs, 'writeFile', async (target, data, ...rest) => {
      const r = await origWf(target, data, ...rest);
      if (!mutatedDuringSelTmp && typeof target === 'string' &&
          path.dirname(target) === ws116 && /^\.tmp-/.test(path.basename(target)) &&
          Buffer.isBuffer(data) && data.toString('utf8').includes(`"id":"${cpA95.id}"`) &&
          !data.toString('utf8').includes('"critique"')) {
        mutatedDuringSelTmp = true;
        const prevAud = JSON.parse(await origRf(audAPath, 'utf8'));
        await origWf(audAPath, JSON.stringify({...prevAud, critique: 'Updated note while still 95'}));
      }
      return r;
    });
    const resC = await sw116.work({partId: '', folder: ws116, prompt: '3-sel-retry', env: {MORPHOGEM_AGENT_RUN: run116}});
    mSelTmp.mock.restore();
    assert.equal(mutatedDuringSelTmp, true);
    assert.equal(resC.rolledBack, true);
    assert.equal(await fs.readFile(path.join(ws116, 'build.py'), 'utf8'), cpA95.pyCode);
    assert.equal(JSON.parse(await fs.readFile(path.join(ws116, 'selected.json'), 'utf8')).id, cpA95.id);
    assert.equal(JSON.parse(await fs.readFile(path.join(ws116, `audit-${cpC82.id}.json`), 'utf8')).rolledBack, true);

    // P2-01 Case B: Historical `audit-${cpA95.id}.json` mutates during final `audit-${cpD81.id}.json` `.tmp-*` write!
    active = cpD81;
    let mutatedDuringFinalAuditTmp = false;
    const mFinalAudTmp = t.mock.method(fs, 'writeFile', async (target, data, ...rest) => {
      const r = await origWf(target, data, ...rest);
      if (!mutatedDuringFinalAuditTmp && typeof target === 'string' &&
          path.dirname(target) === ws116 && /^\.tmp-/.test(path.basename(target)) &&
          Buffer.isBuffer(data) && data.toString('utf8').includes(`"id":"${cpD81.id}"`)) {
        mutatedDuringFinalAuditTmp = true;
        const prevAud = JSON.parse(await origRf(audAPath, 'utf8'));
        await origWf(audAPath, JSON.stringify({...prevAud, critique: 'Updated note during final audit tmp'}));
      }
      return r;
    });
    const resD = await sw116.work({partId: '', folder: ws116, prompt: '4-aud-retry', env: {MORPHOGEM_AGENT_RUN: run116}});
    mFinalAudTmp.mock.restore();
    assert.equal(mutatedDuringFinalAuditTmp, true);
    assert.equal(resD.rolledBack, true);
    assert.equal(await fs.readFile(path.join(ws116, 'build.py'), 'utf8'), cpA95.pyCode);
    assert.equal(JSON.parse(await fs.readFile(path.join(ws116, 'selected.json'), 'utf8')).id, cpA95.id);
    assert.equal(JSON.parse(await fs.readFile(path.join(ws116, `audit-${cpD81.id}.json`), 'utf8')).rolledBack, true);
  }
});

test('review #36 regressions (Round 60): residual commit-stamp baseline after delete (P1-01), corrupt diagnostics blocking shared gate demotion (P1-02), explicit null or omitted current gate_binding fail-closed (P1-03), and per-target verifyBeforeRename during parallel publish (P1-04)', async t => {
  const {createHash} = await import('node:crypto');
  const fsSyncMod = (await import('node:fs')).default;
  const {
    atomicWrite,
    readVerifiedCommitStamp,
  } = await import('../server/server-blender.mjs');
  const {agentCommand} = await import('../scripts/blender-agent.mjs');
  const {recordArtifact} = await import('../scripts/agent-artifacts.mjs');
  const {runParallelParts} = await import('../scripts/agent-parallel.mjs');
  const {createStudioWorkers} = await import('../scripts/agent-studio-workers.mjs');
  const {savePolicy} = await import('../scripts/agent-quality.mjs');
  const {encodeRgbaPng} = await import('../scripts/mask-and-ratio-guides.mjs');
  const hash = b => createHash('sha256').update(b).digest('hex');
  const png = encodeRgbaPng(16, 16, new Uint8Array(16 * 16 * 4).fill(185));
  const mesh = Buffer.alloc(80);
  mesh.write('Kaydara FBX Binary  \0');
  mesh.writeUInt32LE(7400, 23);
  const s90 = modelSettings({clayThreshold: 90, coloringThreshold: 88, materialThreshold: 85});

  const computeTestGateTrustedHash = async (gateDir, viewsObj) => {
    const rows = [];
    for (const [vName, vInfo] of Object.entries(viewsObj).sort(([a], [b]) => (a < b ? -1 : (a > b ? 1 : 0)))) {
      const p = path.isAbsolute(vInfo.aligned_path) ? vInfo.aligned_path : path.join(gateDir, vInfo.aligned_path);
      rows.push([vName, vInfo.geometry, vInfo.projection, hash(await fs.readFile(p))]);
    }
    return hash(Buffer.from(JSON.stringify(rows), 'utf8'));
  };

  // 1) R60-P1-01 & R60-P1-04:
  //    - P1-01(a): Weak-inode `selected.json` written once, deleted while `.cstamp-selected.json.tok` remains,
  //      followed by failed `record` (`EIO` on new `selected.json` seal) -> compensation recognizes residual disk stamp
  //      and cleanly unlinks `selected.json` + rolls back the created checkpoint!
  //    - P1-01(b): Weak-inode `join.json` written once, deleted while `.cstamp-join.json.tok` remains,
  //      followed by failed `runParallelParts` (`EIO` on new `join.json` seal) -> BOTH `join.json` and `join-<run>.json`
  //      are cleanly rolled back!
  //    - P1-04: Intervening external write (`{"manual":true}`) to `join.json` right during `join-<run>.json` rename
  //      is caught by `join.json`'s per-target `verifyBeforeRename`, preserving `{"manual":true}`, rolling back `join-<run>.json`,
  //      and rejecting with `Shared input changed while building parts`!
  {
    // Subtest 1A: `selected.json` residual `.cstamp-selected.json.tok` after delete
    const ws117 = await tempDir(t);
    const run117 = randomUUID();
    await fs.writeFile(path.join(ws117, 'img.png'), png);
    const origLstat = fs.lstat.bind(fs);
    const origLstatSync = fsSyncMod.lstatSync.bind(fsSyncMod);
    const origMkdir = fs.mkdir.bind(fs);
    const fixedTs = 1700002100000;
    const isWeakSel117 = target => (
      typeof target === 'string' && target.startsWith(ws117) &&
      (path.basename(target) === 'selected.json' || /^\.tmp-/.test(path.basename(target)))
    );
    const mWeak117 = t.mock.method(fs, 'lstat', async (target, ...rest) => {
      const st = await origLstat(target, ...rest);
      if (isWeakSel117(target) && st.isFile()) {
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
          ino: 0, mtimeMs: fixedTs, ctimeMs: fixedTs, birthtimeMs: fixedTs,
        });
      }
      return st;
    });
    const mWeakSync117 = t.mock.method(fsSyncMod, 'lstatSync', (target, ...rest) => {
      const st = origLstatSync(target, ...rest);
      if (isWeakSel117(target) && st.isFile()) {
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
          ino: 0, mtimeMs: fixedTs, ctimeMs: fixedTs, birthtimeMs: fixedTs,
        });
      }
      return st;
    });

    try {
      const selPath117 = path.join(ws117, 'selected.json');
      const seedBom = await recordArtifact(ws117, run117, {stage: 'bom', parts: [{id: 'p1', name: 'P1'}]});
      await agentCommand(ws117, run117, 'select', seedBom.id);
      const residualSelTok = await readVerifiedCommitStamp(selPath117);
      assert.match(residualSelTok, /^[0-9a-f-]{36}$/i);
      // Delete `selected.json` while leaving `.cstamp-selected.json.tok` intact!
      await fs.unlink(selPath117);
      assert.equal(await readVerifiedCommitStamp(selPath117), residualSelTok);

      await fs.writeFile(path.join(ws117, 'manifest.json'), JSON.stringify({
        stage: 'part_design', partId: 'p1', partName: 'P1', images: {design: 'img.png'},
      }));
      let failedRecordSelSeal = false;
      const mFailRecSeal = t.mock.method(fs, 'mkdir', async (target, ...rest) => {
        if (!failedRecordSelSeal && typeof target === 'string' &&
            target.includes('.cstamp-selected.json.tok') && path.basename(target) === 'committed') {
          failedRecordSelSeal = true;
          const e = new Error('EIO: residual-stamp record select seal failed');
          e.code = 'EIO';
          throw e;
        }
        return origMkdir(target, ...rest);
      });
      await assert.rejects(
        agentCommand(ws117, run117, 'record', 'manifest.json'),
        /EIO: residual-stamp record select seal failed/
      );
      mFailRecSeal.mock.restore();
      assert.equal(failedRecordSelSeal, true);
      assert.equal(
        await fs.stat(selPath117).then(() => true, () => false),
        false,
        'selected.json MUST be unlinked cleanly even when residual .cstamp-selected.json.tok existed prior to record!'
      );
    } finally {
      mWeakSync117.mock.restore();
      mWeak117.mock.restore();
    }

    // Subtest 1B (`P1-01`) & Subtest 1C (`P1-04`): `runParallelParts` residual `join.json` stamp + intervening write during publish
    const ws118 = await tempDir(t);
    const run118 = randomUUID();
    await fs.writeFile(path.join(ws118, 'image.png'), png);
    const bom118 = await recordArtifact(ws118, run118, {
      stage: 'bom',
      parts: [{id: 'arm_l', name: 'Left Arm'}, {id: 'arm_r', name: 'Right Arm'}],
    });
    const buildStages118 = async (part, audSet) => {
      const pd = await recordArtifact(ws118, part.runId, {
        stage: 'part_design', partId: part.partId, partName: part.partName, images: {design: 'image.png'},
      }, {parent: bom118.id, baseDir: ws118});
      await agentCommand(ws118, part.runId, 'select', pd.id);
      const pv = await recordArtifact(ws118, part.runId, {
        stage: 'part_views', partId: part.partId, partName: part.partName, images: {front: 'image.png'},
      }, {parent: pd.id, baseDir: ws118});
      await agentCommand(ws118, part.runId, 'select', pv.id);
      let parentId = pv.id;
      for (const st of ['clay', 'coloring', 'material']) {
        const id = randomUUID();
        const d = path.join(ws118, id);
        await fs.mkdir(d, {recursive: true});
        const py = `# ${part.partId} ${st}\n`;
        await fs.writeFile(path.join(d, 'model.fbx'), mesh);
        await fs.writeFile(path.join(d, 'build.py'), py);
        const fp = hash(`${id}:${st}`);
        await fs.writeFile(path.join(d, 'receipt.json'), JSON.stringify({
          id, parent: parentId, viewId: pv.id, stage: st, partId: part.partId, partName: part.partName,
          faces: 6, sha256: hash(mesh), fingerprint: fp, resources: {'build.py': hash(Buffer.from(py, 'utf8'))},
          score: 95, createdBy: part.runId, createdAt: new Date().toISOString(),
        }));
        audSet.add(id);
        await agentCommand(ws118, part.runId, 'select', id);
        parentId = id;
      }
    };

    const isWeak118 = target => (
      typeof target === 'string' && target.startsWith(ws118) &&
      (/^(?:join(?:-[a-f0-9-]+)?|selected|branch|placement)\.json$/i.test(path.basename(target)) ||
       /^\.tmp-/.test(path.basename(target)))
    );
    const mWeak118 = t.mock.method(fs, 'lstat', async (target, ...rest) => {
      const st = await origLstat(target, ...rest);
      if (isWeak118(target) && st.isFile()) {
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
          ino: 0, mtimeMs: fixedTs, ctimeMs: fixedTs, birthtimeMs: fixedTs,
        });
      }
      return st;
    });
    const mWeakSync118 = t.mock.method(fsSyncMod, 'lstatSync', (target, ...rest) => {
      const st = origLstatSync(target, ...rest);
      if (isWeak118(target) && st.isFile()) {
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
          ino: 0, mtimeMs: fixedTs, ctimeMs: fixedTs, birthtimeMs: fixedTs,
        });
      }
      return st;
    });

    try {
      const joinMain118 = path.join(ws118, 'join.json');
      const joinRun118 = path.join(ws118, `join-${run118}.json`);
      // Create and delete `join.json` so `.cstamp-join.json.tok` holds a residual sealed token!
      await atomicWrite(joinMain118, '{"oldJoin":true}');
      const residualJoinTok = await readVerifiedCommitStamp(joinMain118);
      assert.match(residualJoinTok, /^[0-9a-f-]{36}$/i);
      await fs.unlink(joinMain118);
      assert.equal(await readVerifiedCommitStamp(joinMain118), residualJoinTok);

      await agentCommand(ws118, run118, 'select', bom118.id);
      let hitJoinSeal118 = false;
      const mFailJoinSeal118 = t.mock.method(fs, 'mkdir', async (target, ...rest) => {
        if (!hitJoinSeal118 && typeof target === 'string' &&
            target.includes('.cstamp-join.json.tok') && path.basename(target) === 'committed') {
          hitJoinSeal118 = true;
          const e = new Error('EIO: residual join.json post-rename seal failed');
          e.code = 'EIO';
          throw e;
        }
        return origMkdir(target, ...rest);
      });
      const aud118A = new Set();
      let err118A = null;
      try {
        await runParallelParts({
          dir: ws118, draftDir: ws118, run: run118,
          settings: {...s90, concurrency: 2, maxIterations: 2},
          assertCurrent() {}, onState() {}, audited: aud118A,
          execute: ({part}) => buildStages118(part, aud118A),
        });
      } catch (e) {
        err118A = e;
      } finally {
        mFailJoinSeal118.mock.restore();
      }
      assert.equal(hitJoinSeal118, true);
      assert.match(String(err118A?.message || ''), /EIO: residual join\.json post-rename seal failed/);
      assert.equal(
        Array.isArray(err118A?.cleanupErrors) && err118A.cleanupErrors.some(e => /Preserved intervening modification/.test(e.message)),
        false,
        'Residual .cstamp-join.json.tok MUST NOT be misclassified as an intervening modification!'
      );
      assert.equal(await fs.stat(joinMain118).then(() => true, () => false), false, 'join.json MUST be unlinked cleanly!');
      assert.equal(await fs.stat(joinRun118).then(() => true, () => false), false, 'join-<run>.json MUST be unlinked cleanly!');

      // Subtest 1C (`P1-04`): Write `{"manual":true}` to `join.json` right during `join-<run>.json` rename ->
      // per-target `verifyBeforeRename` on `join.json` aborts publication, preserves `{"manual":true}`, and rolls back `join-<run>.json`!
      await agentCommand(ws118, run118, 'select', bom118.id);
      const origRename = fs.rename.bind(fs);
      const origWf = fs.writeFile.bind(fs);
      let injectedManualJoin = false;
      const mInjectBetweenCommits = t.mock.method(fs, 'rename', async (src, dst, ...rest) => {
        const r = await origRename(src, dst, ...rest);
        if (!injectedManualJoin && dst === joinRun118) {
          injectedManualJoin = true;
          await origWf(joinMain118, '{"manual":true}');
        }
        return r;
      });
      const aud118B = new Set();
      await assert.rejects(
        runParallelParts({
          dir: ws118, draftDir: ws118, run: run118,
          settings: {...s90, concurrency: 2, maxIterations: 2},
          assertCurrent() {}, onState() {}, audited: aud118B,
          execute: ({part}) => buildStages118(part, aud118B),
        }),
        /Shared input changed while building parts/
      );
      mInjectBetweenCommits.mock.restore();
      assert.equal(injectedManualJoin, true);
      assert.equal(await fs.readFile(joinMain118, 'utf8'), '{"manual":true}', 'Intervening manual join.json MUST NOT be overwritten!');
      assert.equal(await fs.stat(joinRun118).then(() => true, () => false), false, 'Earlier join-<run>.json MUST be rolled back!');
    } finally {
      mWeakSync118.mock.restore();
      mWeak118.mock.restore();
    }
  }

  // 2) R60-P1-02 & R60-P1-03:
  //    - P1-02: Checkpoint with corrupt `diagnostics.json` (`gate_revision: "3"`) + auditor returning `rejectedViews: [{view: "left"}]`
  //      MUST NEVER invoke `agent_view_gate.py --demote-json` or mutate shared `view_gate.json`!
  //    - P1-03: Explicit `gate_binding: null` AND completely omitted `gate_binding` on a current-format `gateKey`-bound checkpoint
  //      MUST fail closed (`corruptAudit: true, passed: false`) in BOTH `resolveQuality()` and `createStudioWorkers.work()`!
  {
    const ws119 = await tempDir(t);
    const run119 = randomUUID();
    await savePolicy(ws119, run119, s90);
    const viewId = randomUUID();
    const gateDir = path.join(ws119, 'view-gates', viewId);
    await fs.mkdir(path.join(gateDir, 'aligned'), {recursive: true});
    await fs.writeFile(path.join(gateDir, 'aligned', 'front.png'), Buffer.from('PNG_R60_FRONT'));
    await fs.writeFile(path.join(gateDir, 'aligned', 'left.png'), Buffer.from('PNG_R60_LEFT'));

    const rev2Views = {
      front: {geometry: 'trusted', projection: 'trusted', aligned_path: 'aligned/front.png'},
      left: {geometry: 'rejected', projection: 'rejected', reason: 'old_demoted', aligned_path: 'aligned/left.png'},
    };
    const rev2Hash = await computeTestGateTrustedHash(gateDir, rev2Views);
    const rev2Gate = {
      schema_version: 1, algo_version: 2, gate_revision: 2, trusted_hash: rev2Hash,
      trusted_geometry_views: ['front'], trusted_projection_views: ['front'],
      warnings: [], repair_views: [], closure_error_pct: 0.4, geometry_ceiling: 98, needs_view_repair: false,
      views: rev2Views,
    };

    const rev3Views = {
      front: {geometry: 'trusted', projection: 'trusted', aligned_path: 'aligned/front.png'},
      left: {geometry: 'trusted', projection: 'trusted', aligned_path: 'aligned/left.png'},
    };
    const rev3Hash = await computeTestGateTrustedHash(gateDir, rev3Views);
    const rev3Gate = {
      schema_version: 1, algo_version: 2, gate_revision: 3, trusted_hash: rev3Hash,
      trusted_geometry_views: ['front', 'left'], trusted_projection_views: ['front', 'left'],
      warnings: [], repair_views: [], closure_error_pct: 0.4, geometry_ceiling: 98, needs_view_repair: false,
      views: rev3Views,
    };
    const gatePath = path.join(gateDir, 'view_gate.json');

    // P1-02: Shared `rev3Gate` has TWO trusted views (`['front', 'left']`). Corrupt diagnostics (`gate_revision: "3"`)
    // + `rejectedViews: [{view: "left"}]` MUST NEVER stage `audit-demote-*.json` or mutate shared `view_gate.json`!
    await fs.writeFile(gatePath, JSON.stringify(rev3Gate));
    let demoteStageWrites119 = 0;
    const origRen119 = fs.rename.bind(fs);
    const mSpyDemote119 = t.mock.method(fs, 'rename', async (src, dst, ...rest) => {
      if (typeof dst === 'string' && path.basename(dst).startsWith('audit-demote-')) {
        demoteStageWrites119++;
      }
      return origRen119(src, dst, ...rest);
    });
    const cpCorruptDiagId = randomUUID();
    const cpCorruptDiagDir = path.join(ws119, cpCorruptDiagId);
    await fs.mkdir(cpCorruptDiagDir, {recursive: true});
    await fs.writeFile(path.join(cpCorruptDiagDir, 'model.fbx'), mesh);
    const pyCode = '#r60-p102\n';
    await fs.writeFile(path.join(cpCorruptDiagDir, 'build.py'), pyCode);
    const badDiagBytes = Buffer.from(JSON.stringify({
      score: 76, flat_extrusion_veto: false,
      details: [
        {view: 'front', clay_gate_pct: 98, geometry_fit_pct: 96, true_3d_structure_pct: 94},
        {view: 'left', clay_gate_pct: 54, geometry_fit_pct: 55, true_3d_structure_pct: 80},
      ],
      gate_binding: {gate_revision: '3', trusted_hash: rev3Hash},
    }), 'utf8');
    await fs.writeFile(path.join(cpCorruptDiagDir, 'diagnostics.json'), badDiagBytes);
    const fpBad = hash(cpCorruptDiagId);
    await fs.writeFile(path.join(cpCorruptDiagDir, 'receipt.json'), JSON.stringify({
      id: cpCorruptDiagId, stage: 'clay', partId: '', viewId, gateKey: viewId,
      faces: 6, sha256: hash(mesh), fingerprint: fpBad,
      resources: {'build.py': hash(Buffer.from(pyCode, 'utf8'))},
      evidenceHashes: {'diagnostics.json': hash(badDiagBytes)},
      qualityProtocol: 2, score: 76,
      createdBy: run119, createdAt: new Date().toISOString(),
    }));
    const swCorrupt = createStudioWorkers({
      dir: ws119, locale: 'en', assertCurrent() {}, log() {},
      invoke: async ({env}) => {
        if (env.MORPHOGEM_AGENT_ROLE === 'builder') {
          await atomicWrite(path.join(ws119, 'build.py'), pyCode);
          await atomicWrite(path.join(ws119, 'selected.json'), JSON.stringify({
            id: cpCorruptDiagId, run: run119, stage: 'clay', partId: '', viewId, fingerprint: fpBad,
          }));
          return {conversationId: 'cb119a', response: 'built'};
        }
        return {
          conversationId: 'ca119a',
          response: 'Demote left\n<!-- MORPHOGEM_AUDIT_JSON {"shapeScore":9,"shapePass":true,"rejectedViews":[{"view":"left","reason":"bad_left"}]} -->',
        };
      },
    });
    await swCorrupt.work({partId: '', folder: ws119, prompt: 'p102', env: {MORPHOGEM_AGENT_RUN: run119}});
    mSpyDemote119.mock.restore();
    assert.equal(demoteStageWrites119, 0, 'Corrupt diagnostics MUST NEVER stage audit-demote-*.json or call agent_view_gate.py!');
    const gateAfterCorrupt = JSON.parse(await fs.readFile(gatePath, 'utf8'));
    assert.equal(gateAfterCorrupt.gate_revision, 3, 'Corrupt diagnostics MUST NOT demote or bump shared view_gate.json!');
    assert.deepEqual(gateAfterCorrupt.trusted_geometry_views, ['front', 'left'], 'Shared view_gate.json trusted views MUST stay intact!');
    assert.equal(JSON.parse(await fs.readFile(path.join(ws119, `audit-${cpCorruptDiagId}.json`), 'utf8')).corruptAudit, true);

    // P1-03: Both explicit `gate_binding: null` AND completely omitted `gate_binding` on a `gateKey`-bound checkpoint
    // MUST fail closed (`corruptAudit: true, passed: false`) against BOTH `rev3Gate` and restored `rev2Gate`!
    for (const includeExplicitNull of [true, false]) {
      for (const activeGate of [rev3Gate, rev2Gate]) {
        await fs.writeFile(gatePath, JSON.stringify(activeGate));
        const cpId = randomUUID();
        const cpDir = path.join(ws119, cpId);
        await fs.mkdir(cpDir, {recursive: true});
        await fs.writeFile(path.join(cpDir, 'model.fbx'), mesh);
        await fs.writeFile(path.join(cpDir, 'build.py'), pyCode);
        const diagPayload = {
          score: 76, flat_extrusion_veto: false,
          details: [
            {view: 'front', clay_gate_pct: 98, geometry_fit_pct: 96, true_3d_structure_pct: 94},
            {view: 'left', clay_gate_pct: 54, geometry_fit_pct: 55, true_3d_structure_pct: 80},
          ],
          ...(includeExplicitNull ? {gate_binding: null} : {}),
        };
        const db = Buffer.from(JSON.stringify(diagPayload), 'utf8');
        await fs.writeFile(path.join(cpDir, 'diagnostics.json'), db);
        const fp = hash(cpId);
        const rec = {
          id: cpId, stage: 'clay', partId: '', viewId, gateKey: viewId,
          faces: 6, sha256: hash(mesh), fingerprint: fp,
          resources: {'build.py': hash(Buffer.from(pyCode, 'utf8'))},
          evidenceHashes: {'diagnostics.json': hash(db)},
          qualityProtocol: 2, score: 76,
          createdBy: run119, createdAt: new Date().toISOString(),
        };
        await fs.writeFile(path.join(cpDir, 'receipt.json'), JSON.stringify(rec));
        await fs.writeFile(path.join(ws119, `audit-${cpId}.json`), JSON.stringify({
          id: cpId, schemaVersion: 2, proofVerified: true,
          agentScore: 95, rubric: {shape: 10, volume: 9, clean: 9}, weakest: 9,
        }));
        const q = await resolveQuality(ws119, rec, s90);
        assert.equal(q.corruptAudit, true, `gate_binding (explicitNull=${includeExplicitNull}, rev=${activeGate.gate_revision}) MUST fail closed!`);
        assert.equal(q.passed, false);

        await fs.rm(path.join(ws119, `audit-${cpId}.json`), {force: true});
        const sw = createStudioWorkers({
          dir: ws119, locale: 'en', assertCurrent() {}, log() {},
          invoke: async ({env}) => {
            if (env.MORPHOGEM_AGENT_ROLE === 'builder') {
              await atomicWrite(path.join(ws119, 'build.py'), pyCode);
              await atomicWrite(path.join(ws119, 'selected.json'), JSON.stringify({
                id: cpId, run: run119, stage: 'clay', partId: '', viewId, fingerprint: fp,
              }));
              return {conversationId: 'cb119b', response: 'built'};
            }
            return {
              conversationId: 'ca119b',
              response: 'Audit\n<!-- MORPHOGEM_AUDIT_JSON {"shapeScore":9,"shapePass":true,"rejectedViews":[]} -->',
            };
          },
        });
        await sw.work({partId: '', folder: ws119, prompt: 'p103', env: {MORPHOGEM_AGENT_RUN: run119}});
        const qSw = await resolveQuality(ws119, rec, s90);
        assert.equal(qSw.corruptAudit, true);
        assert.equal(qSw.passed, false);
      }
    }
  }
});

test('review #37 regressions (Round 61): missing current diagnostics & audit-backed missing gate_binding (P1-01), aligned reference pixel change across gate revision bump (P1-02), derived audit score re-verification on shortcut (P1-03), post-rename external inode replacement ownership loss (P1-04), complete per-view waiver metrics (P1-05), BOM in parallel/trace/artifacts (P2-01), live gate hash check in rulers/trace (P2-02), and part-scoped RepairTracker rollback (P2-03)', async t => {
  const {createHash} = await import('node:crypto');
  const {execFile} = await import('node:child_process');
  const {promisify} = await import('node:util');
  const execFileAsync = promisify(execFile);
  const {
    atomicWrite,
    atomicWriteUnlocked,
    findVisionLauncher,
    getFileCommitToken,
  } = await import('../server/server-blender.mjs');
  const {agentCommand, ensureMetricRulers, ensureViewGate} = await import('../scripts/blender-agent.mjs');
  const {artifactCheckpoint, recordArtifact} = await import('../scripts/agent-artifacts.mjs');
  const {runParallelParts} = await import('../scripts/agent-parallel.mjs');
  const {createRepairTracker} = await import('../scripts/agent-repair.mjs');
  const {createStudioWorkers} = await import('../scripts/agent-studio-workers.mjs');
  const {projectDiagnosticsToTrustedSet, savePolicy} = await import('../scripts/agent-quality.mjs');
  const {readAgentTrace} = await import('../server/server-agent-trace.mjs');
  const hash = b => createHash('sha256').update(b).digest('hex');
  const mesh = Buffer.alloc(80);
  mesh.write('Kaydara FBX Binary  \0');
  mesh.writeUInt32LE(7400, 23);
  const s90 = modelSettings({clayThreshold: 90, coloringThreshold: 88, materialThreshold: 85});

  const pyBin = await findVisionLauncher();
  const imgDir = await tempDir(t);
  const imgA = path.join(imgDir, 'imgA.png');
  const imgB = path.join(imgDir, 'imgB.png');
  await runFixturePython(pyBin, [
    '-c',
    [
      'import sys; from PIL import Image, ImageDraw',
      'a = Image.new("RGBA", (64, 64), (255, 255, 255, 255)); ImageDraw.Draw(a).rectangle([10, 8, 53, 55], fill=(35, 65, 95, 255)); a.save(sys.argv[1])',
      'b = Image.new("RGBA", (64, 64), (255, 255, 255, 255)); ImageDraw.Draw(b).rectangle([16, 14, 48, 50], fill=(175, 45, 35, 255)); b.save(sys.argv[2])',
    ].join('; '),
    imgA,
    imgB,
  ]);

  // 1) R61-P1-01, R61-P1-02, R61-P1-03 & R61-P2-04:
  //    - Positive control: real `ensureViewGate` fixture executes Python `--demote-json` cleanly (`demoteStageWrites === 1`)!
  //    - P1-01(a): `gateKey`-bound checkpoint completely missing `diagnostics.json` (and no `evidenceHashes['diagnostics.json']` or `auditRequired`)
  //      fails closed (`corruptAudit: true, passed: false`) AND never invokes `--demote-json` (`demoteStageWrites === 0`)!
  //    - P1-01(b): `gateKey`-bound checkpoint omitting `gate_binding` in `diagnostics.json` fails closed EVEN WHEN `audit-<id>.json`
  //      carries valid `(gateRevision, gateTrustedHash)`!
  //    - P1-02: Modifying an aligned PNG's pixels and regenerating `view_gate.json` at `gate_revision: 2` with a valid new `trusted_hash`
  //      and identical `trusted_geometry_views: ['front', 'left']` fails closed (`corruptAudit: true, passed: false`)!
  //    - P1-03: Audit matching `(gateReconcileVersion: 2, gateRevision, gateTrustedHash, committedTrustedViews, evaluatedViews)`
  //      with tampered `postDemotionScore: 99` (while `diagnostics.json` yields `60`) fails closed (`corruptAudit: true, passed: false`)!
  {
    const ws120 = await tempDir(t);
    const run120 = randomUUID();
    await savePolicy(ws120, run120, s90);
    await fs.copyFile(imgA, path.join(ws120, 'ref_f.png'));
    await fs.copyFile(imgA, path.join(ws120, 'ref_l.png'));
    const pv120 = await recordArtifact(ws120, run120, {
      stage: 'part_views', partId: 'turret', partName: 'Turret',
      images: {front: 'ref_f.png', left: 'ref_l.png'},
    }, {baseDir: ws120});
    const gate120 = await ensureViewGate(ws120, pv120.id, 'turret', {
      front: path.join(ws120, pv120.id, pv120.images.front),
      left: path.join(ws120, pv120.id, pv120.images.left),
    });
    assert.equal(gate120.gate_revision, 1);

    const origRen120 = fs.rename.bind(fs);
    let demoteStageWrites = 0;
    const mSpyDemote = t.mock.method(fs, 'rename', async (src, dst, ...rest) => {
      if (typeof dst === 'string' && path.basename(dst).startsWith('audit-demote-')) {
        demoteStageWrites++;
      }
      return origRen120(src, dst, ...rest);
    });

    // P1-01(a): Missing `diagnostics.json` altogether on `gateKey`-bound checkpoint -> fails closed & `demoteStageWrites === 0`!
    const cpNoDiagId = randomUUID();
    const cpNoDiagDir = path.join(ws120, cpNoDiagId);
    await fs.mkdir(cpNoDiagDir, {recursive: true});
    const pyCode = '#r61-turret\n';
    await fs.writeFile(path.join(cpNoDiagDir, 'model.fbx'), mesh);
    await fs.writeFile(path.join(cpNoDiagDir, 'build.py'), pyCode);
    const fpNoDiag = hash(cpNoDiagId);
    const recNoDiag = {
      id: cpNoDiagId, stage: 'clay', partId: 'turret', partName: 'Turret', parent: pv120.id,
      viewId: pv120.id, gateKey: pv120.id,
      faces: 6, sha256: hash(mesh), fingerprint: fpNoDiag,
      resources: {'build.py': hash(Buffer.from(pyCode, 'utf8'))},
      qualityProtocol: 2, score: 96,
      createdBy: run120, createdAt: new Date().toISOString(),
    };
    await fs.writeFile(path.join(cpNoDiagDir, 'receipt.json'), JSON.stringify(recNoDiag));
    const qNoDiag = await resolveQuality(ws120, recNoDiag, s90);
    assert.equal(qNoDiag.corruptAudit, true, 'Missing diagnostics.json on gateKey-bound checkpoint MUST fail closed!');
    assert.equal(qNoDiag.passed, false);

    let activeCp = {id: cpNoDiagId, fp: fpNoDiag};
    const sw120 = createStudioWorkers({
      dir: ws120, locale: 'en', assertCurrent() {}, log() {},
      invoke: async ({env}) => {
        if (env.MORPHOGEM_AGENT_ROLE === 'builder') {
          await atomicWrite(path.join(ws120, 'build.py'), pyCode);
          await atomicWrite(path.join(ws120, 'selected.json'), JSON.stringify({
            id: activeCp.id, run: run120, stage: 'clay', partId: 'turret', partName: 'Turret', viewId: pv120.id, fingerprint: activeCp.fp,
          }));
          return {conversationId: 'cb120', response: 'built'};
        }
        return {
          conversationId: 'ca120',
          response: 'Demote left\n<!-- MORPHOGEM_AUDIT_JSON {"shapeScore":9,"shapePass":true,"rejectedViews":[{"view":"left","reason":"bad_left"}]} -->',
        };
      },
    });
    await sw120.work({partId: 'turret', folder: ws120, prompt: 'no-diag', env: {MORPHOGEM_AGENT_RUN: run120}});
    assert.equal(demoteStageWrites, 0, 'Missing diagnostics MUST NEVER invoke agent_view_gate.py --demote-json!');
    assert.equal(JSON.parse(await fs.readFile(gate120.gatePath, 'utf8')).gate_revision, 1);

    // P1-01(b): Present `diagnostics.json` omitting `gate_binding` on `gateKey`-bound checkpoint WITH historical audit provenance -> STILL fails closed!
    const cpOmitGbId = randomUUID();
    const cpOmitGbDir = path.join(ws120, cpOmitGbId);
    await fs.mkdir(cpOmitGbDir, {recursive: true});
    await fs.writeFile(path.join(cpOmitGbDir, 'model.fbx'), mesh);
    await fs.writeFile(path.join(cpOmitGbDir, 'build.py'), pyCode);
    const omitGbBytes = Buffer.from(JSON.stringify({
      score: 96, flat_extrusion_veto: false,
      details: [
        {view: 'front', clay_gate_pct: 96, geometry_fit_pct: 95, true_3d_structure_pct: 93},
        {view: 'left', clay_gate_pct: 96, geometry_fit_pct: 95, true_3d_structure_pct: 93},
      ],
    }), 'utf8');
    await fs.writeFile(path.join(cpOmitGbDir, 'diagnostics.json'), omitGbBytes);
    const recOmitGb = {
      ...recNoDiag, id: cpOmitGbId, fingerprint: hash(cpOmitGbId),
      evidenceHashes: {'diagnostics.json': hash(omitGbBytes)},
    };
    await fs.writeFile(path.join(cpOmitGbDir, 'receipt.json'), JSON.stringify(recOmitGb));
    await fs.writeFile(path.join(ws120, `audit-${cpOmitGbId}.json`), JSON.stringify({
      id: cpOmitGbId, stage: 'clay', partId: 'turret', schemaVersion: 2, proofVerified: true,
      agentScore: 95, rubric: {shape: 10, volume: 9, clean: 9}, weakest: 9,
      gateBound: true, gateRevision: 1, gateTrustedHash: gate120.trusted_hash,
      committedTrustedViews: ['front', 'left'], evaluatedViews: ['front', 'left'],
      gateReconcileVersion: 2,
    }));
    const qOmitWithHistAudit = await resolveQuality(ws120, recOmitGb, s90);
    assert.equal(qOmitWithHistAudit.corruptAudit, true, 'gateKey-bound checkpoint omitting gate_binding MUST fail closed even with historical audit!');
    assert.equal(qOmitWithHistAudit.passed, false);

    // Positive control (`P2-04`): Valid `diagnostics.json` with `gate_binding` DOES execute Python `--demote-json` (`rev 1 -> 2`, `demoteStageWrites === 1`),
    // AND tampering `postDemotionScore: 99` on the resulting reconciled audit (`P1-03`) fails closed!
    const cpValidId = randomUUID();
    const cpValidDir = path.join(ws120, cpValidId);
    await fs.mkdir(cpValidDir, {recursive: true});
    await fs.writeFile(path.join(cpValidDir, 'model.fbx'), mesh);
    await fs.writeFile(path.join(cpValidDir, 'build.py'), pyCode);
    const validDiagBytes = Buffer.from(JSON.stringify({
      score: 70, flat_extrusion_veto: false,
      details: [
        {view: 'front', clay_gate_pct: 60, geometry_fit_pct: 70, true_3d_structure_pct: 80},
        {view: 'left', clay_gate_pct: 80, geometry_fit_pct: 85, true_3d_structure_pct: 88},
      ],
      gate_binding: {gate_revision: 1, trusted_hash: gate120.trusted_hash},
    }), 'utf8');
    await fs.writeFile(path.join(cpValidDir, 'diagnostics.json'), validDiagBytes);
    const fpValid = hash(cpValidId);
    const recValid = {
      ...recNoDiag, id: cpValidId, fingerprint: fpValid, score: 70,
      evidenceHashes: {'diagnostics.json': hash(validDiagBytes)},
    };
    await fs.writeFile(path.join(cpValidDir, 'receipt.json'), JSON.stringify(recValid));
    activeCp = {id: cpValidId, fp: fpValid};
    await sw120.work({partId: 'turret', folder: ws120, prompt: 'valid-demote', env: {MORPHOGEM_AGENT_RUN: run120}});
    mSpyDemote.mock.restore();
    assert.equal(demoteStageWrites, 1, 'Positive control MUST invoke Python --demote-json once!');
    const gateAfterDemote = JSON.parse(await fs.readFile(gate120.gatePath, 'utf8'));
    assert.equal(gateAfterDemote.gate_revision, 2);
    assert.deepEqual(gateAfterDemote.trusted_geometry_views, ['front']);

    // P1-03: Tamper `postDemotionScore` from `60` -> `99` on `audit-${cpValidId}.json` while keeping matching `(gateRevision: 2, gateTrustedHash, gateReconcileVersion: 2)`:
    const audValidPath = path.join(ws120, `audit-${cpValidId}.json`);
    const persistedValidAud = JSON.parse(await fs.readFile(audValidPath, 'utf8'));
    assert.equal(persistedValidAud.postDemotionScore, 60);
    await fs.writeFile(audValidPath, JSON.stringify({
      ...persistedValidAud,
      proofVerified: true, agentScore: 95, rubric: {shape: 10, volume: 9, clean: 9}, weakest: 9,
      postDemotionScore: 99,
    }));
    const qTamperedDerived = await resolveQuality(ws120, recValid, s90);
    assert.equal(qTamperedDerived.corruptAudit, true, 'Tampered postDemotionScore: 99 on shortcut MUST fail closed!');
    assert.equal(qTamperedDerived.passed, false);

    // P1-02: Checkpoint built at rev 1 (`96`) -> modify `front.png` pixels and regenerate `view_gate.json` at rev 3 with new valid `trusted_hash`
    // and identical `trusted_geometry_views: ['front', 'left']` -> MUST fail closed (`corruptAudit: true, passed: false`)!
    const cpImgChangeId = randomUUID();
    const cpImgChangeDir = path.join(ws120, cpImgChangeId);
    await fs.mkdir(cpImgChangeDir, {recursive: true});
    await fs.writeFile(path.join(cpImgChangeDir, 'model.fbx'), mesh);
    await fs.writeFile(path.join(cpImgChangeDir, 'build.py'), pyCode);
    const imgChangeDiagBytes = Buffer.from(JSON.stringify({
      score: 96, flat_extrusion_veto: false,
      details: [
        {view: 'front', clay_gate_pct: 96, geometry_fit_pct: 95, true_3d_structure_pct: 94},
        {view: 'left', clay_gate_pct: 96, geometry_fit_pct: 95, true_3d_structure_pct: 94},
      ],
      gate_binding: {gate_revision: 1, trusted_hash: gate120.trusted_hash},
    }), 'utf8');
    await fs.writeFile(path.join(cpImgChangeDir, 'diagnostics.json'), imgChangeDiagBytes);
    const recImgChange = {
      ...recNoDiag, id: cpImgChangeId, fingerprint: hash(cpImgChangeId), score: 96,
      evidenceHashes: {'diagnostics.json': hash(imgChangeDiagBytes)},
    };
    await fs.writeFile(path.join(cpImgChangeDir, 'receipt.json'), JSON.stringify(recImgChange));
    await fs.writeFile(path.join(ws120, `audit-${cpImgChangeId}.json`), JSON.stringify({
      id: cpImgChangeId, stage: 'clay', partId: 'turret', schemaVersion: 2, proofVerified: true,
      agentScore: 95, rubric: {shape: 10, volume: 9, clean: 9}, weakest: 9,
    }));

    // Replace `front` reference with `imgB` (different pixels!) and regenerate `view_gate.json` via `agent_view_gate.py` (advancing `gate_revision` -> 3 with valid new `trusted_hash`!):
    const newRefsInput = path.join(gate120.gateDir, 'refs-input.json');
    await fs.writeFile(newRefsInput, JSON.stringify({front: imgB, left: imgA}));
    await runFixturePython(pyBin, [
      '-B', path.join(process.cwd(), 'atomic_blender_mcp', 'agent_view_gate.py'),
      '--refs', newRefsInput, '--out-dir', gate120.gateDir, '--part-id', 'turret',
    ]);
    const regeneratedGate = JSON.parse(await fs.readFile(gate120.gatePath, 'utf8'));
    assert.equal(regeneratedGate.gate_revision, 3);
    assert.deepEqual(regeneratedGate.trusted_geometry_views, ['front', 'left']);
    const qAfterAlignedPixelChange = await resolveQuality(ws120, recImgChange, s90);
    assert.equal(qAfterAlignedPixelChange.corruptAudit, true, 'Modified aligned PNG across gate revision bump MUST NOT reuse stale 96 score!');
    assert.equal(qAfterAlignedPixelChange.passed, false);
  }

  // 2) R61-P1-04: Post-rename external replacement (`tmpSt.ino = 123`, post-rename `st.ino = 456`)
  //    MUST mark `ownershipLostAfterRename: true`, clear `commitToken`, and prevent subsequent rollback from touching the external file!
  {
    const ws121 = await tempDir(t);
    const target121 = path.join(ws121, 'external-replace-after-rename.json');
    const otherFile = path.join(ws121, 'external-source.json');
    await fs.writeFile(otherFile, '{"externalOwner":true}');
    const origRename = fs.rename.bind(fs);
    let replacedBetweenRenameAndLstat = false;
    const mRenExt = t.mock.method(fs, 'rename', async (src, dst, ...rest) => {
      const r = await origRename(src, dst, ...rest);
      if (!replacedBetweenRenameAndLstat && dst === target121) {
        replacedBetweenRenameAndLstat = true;
        // Unlocked external writer atomically replaces `target121` with `otherFile` (different inode!) before `fs.lstat(abs)` runs!
        await origRename(otherFile, target121);
      }
      return r;
    });
    const wMeta = await atomicWriteUnlocked(target121, Buffer.from('{"ourBytes":1}', 'utf8'));
    mRenExt.mock.restore();
    assert.equal(replacedBetweenRenameAndLstat, true);
    assert.equal(wMeta.committed, true);
    assert.equal(wMeta.ownershipLostAfterRename, true);
    assert.equal(wMeta.stat, null, 'External writer inode MUST NEVER be claimed as our stat!');
    assert.equal(wMeta.commitToken, '');
    assert.equal(getFileCommitToken(target121), '');
    assert.equal(await fs.readFile(target121, 'utf8'), '{"externalOwner":true}');

    // Also verify identical-byte-length external replacement (`14` bytes vs `14` bytes — tests exact 64-bit BigInt NTFS MFT inode comparison!):
    const target121SameLen = path.join(ws121, 'external-replace-same-len.json');
    const otherSameLen = path.join(ws121, 'external-source-same-len.json');
    await fs.writeFile(otherSameLen, '{"extOwner":1}');
    let replacedSameLen = false;
    const mRenSameLen = t.mock.method(fs, 'rename', async (src, dst, ...rest) => {
      const r = await origRename(src, dst, ...rest);
      if (!replacedSameLen && dst === target121SameLen) {
        replacedSameLen = true;
        await origRename(otherSameLen, target121SameLen);
      }
      return r;
    });
    const wMetaSame = await atomicWriteUnlocked(target121SameLen, Buffer.from('{"ourBytes":1}', 'utf8'));
    mRenSameLen.mock.restore();
    assert.equal(replacedSameLen, true);
    assert.equal(wMetaSame.ownershipLostAfterRename, true, '64-bit NTFS BigInt inode check MUST detect same-length post-rename replacement!');
    assert.equal(wMetaSame.stat, null);
    assert.equal(wMetaSame.commitToken, '');
    assert.equal(await fs.readFile(target121SameLen, 'utf8'), '{"extOwner":1}');
  }

  // 3) R61-P1-05: Micro-perspective waiver MUST require complete per-view metrics across ALL trusted views
  //    (`sil_match_6px_pct`, `sil_match_3px_pct`, `hd95_px`, `true_3d_structure_pct` for clay; `sil_match_6px_pct` & `core_delta_e` for coloring/material)!
  {
    const partialClayProj = projectDiagnosticsToTrustedSet({
      details: [
        {view: 'front', clay_gate_pct: 86.5, geometry_fit_pct: 88, true_3d_structure_pct: 86, sil_match_6px_pct: 96, sil_match_3px_pct: 93.5, hd95_px: 8},
        {view: 'left', clay_gate_pct: 86.5, geometry_fit_pct: 88, true_3d_structure_pct: 86, sil_match_6px_pct: 95},
      ],
    }, 'clay', ['front', 'left']);
    assert.equal(partialClayProj.waiverEvidence.minor_projection_mismatch, false, 'Missing hd95_px/sil_match_3px_pct on one clay view MUST disable waiver!');
    const qPartialClay = evaluateQuality(
      {stage: 'clay', score: 86.5},
      {
        proofVerified: true, agentScore: 95, rubric: {shape: 10, volume: 9, clean: 9}, weakest: 9,
        claySubscores: partialClayProj.claySubscores,
        waiverEvidence: partialClayProj.waiverEvidence,
      },
      s90
    );
    assert.equal(qPartialClay.waiverApplied, false);
    assert.equal(qPartialClay.passed, false);

    const partialColorProj = projectDiagnosticsToTrustedSet({
      details: [
        {view: 'front', metrics: {overall_pct: 86, sil_match_6px_pct: 95, core_delta_e: 4.2}},
        {view: 'left', metrics: {overall_pct: 86, sil_match_6px_pct: 95}},
      ],
    }, 'coloring', ['front', 'left']);
    assert.equal(partialColorProj.waiverEvidence.minor_projection_mismatch, false, 'Missing core_delta_e on one coloring view MUST disable waiver!');

    // Also verify Python `_waiver_evidence` directly:
    const {stdout: pyWaiverOut} = await runFixturePython(pyBin, [
      '-c',
      [
        'import json; from atomic_blender_mcp.agent_diagnostics import _waiver_evidence',
        'c = _waiver_evidence("clay", [{"view":"front","sil_match_6px_pct":96,"sil_match_3px_pct":94,"hd95_px":7,"true_3d_structure_pct":86},{"view":"left","sil_match_6px_pct":95,"true_3d_structure_pct":86}], False)',
        'p = _waiver_evidence("coloring", [{"view":"front","sil_match_6px_pct":95,"core_delta_e":4.0},{"view":"left","sil_match_6px_pct":95}], False)',
        'print(json.dumps({"clay": c["minor_projection_mismatch"], "color": p["minor_projection_mismatch"]}))',
      ].join('; '),
    ]);
    assert.deepEqual(JSON.parse(pyWaiverOut.trim()), {clay: false, color: false});
  }

  // 4) R61-P2-01, R61-P2-02 & R61-P2-03:
  //    - P2-01: BOM-prefixed 2D `receipt.json` (`artifactCheckpoint`), `view_gate.json` (`runParallelParts` preflight), and `selected.json` / `rulers.json` (`readAgentTrace`)!
  //    - P2-02: Modifying an aligned PNG without updating `view_gate.json` `trusted_hash` forces `ensureViewGate` regeneration,
  //      blocks `ensureMetricRulers` / `agent_metric_rulers.py`, and hides stale `metricRulers` in `readAgentTrace`!
  //    - P2-03: `RepairTracker` `snapshotPartState` / `restorePartState` preserves concurrent sibling parts' session updates!
  {
    // P2-03: Sibling part session isolation across rollback
    const tr = createRepairTracker({minGain: 0.8});
    tr.remember('partA', 'conv-A-1');
    const snapA = tr.snapshotPartState('partA');
    // Concurrent sibling `partB` finishes builder turn and updates its session while `partA` is inside its audit transaction:
    tr.remember('partB', 'conv-B-fresh');
    tr.observe({id: randomUUID(), partId: 'partB', stage: 'clay', score: 94}, {id: 'b'}, 'linB', {passed: true});
    // `partA` mutates and then fails its audit write, rolling back `partA`:
    tr.remember('partA', 'conv-A-mutated');
    tr.observe({id: randomUUID(), partId: 'partA', stage: 'clay', score: 70}, {id: 'a'}, 'linA', {passed: false});
    tr.restorePartState('partA', snapA);
    assert.equal(tr.conversation('partA'), 'conv-A-1');
    assert.equal(tr.peekBest({partId: 'partA', stage: 'clay', lineageKey: 'linA'}), null);
    assert.equal(tr.conversation('partB'), 'conv-B-fresh', 'Sibling partB session MUST survive partA rollback!');
    assert.ok(tr.peekBest({partId: 'partB', stage: 'clay', lineageKey: 'linB'}), 'Sibling partB history MUST survive partA rollback!');

    // P2-01 & P2-02: Artifact BOM receipt, Trace + Rulers live gate hash check, and Parallel preflight BOM `view_gate.json`
    const ws122 = await tempDir(t);
    const run122 = randomUUID();
    await fs.copyFile(imgA, path.join(ws122, 'f.png'));
    await fs.copyFile(imgA, path.join(ws122, 'l.png'));
    const bom122 = await recordArtifact(ws122, run122, {
      stage: 'bom', parts: [{id: 'p1', name: 'Part 1'}, {id: 'p2', name: 'Part 2'}],
    });
    // Prepend UTF-8 BOM to 2D artifact `receipt.json` and verify `artifactCheckpoint()` accepts it (`P2-01`):
    const bomRecFile = path.join(ws122, bom122.id, 'receipt.json');
    await fs.writeFile(bomRecFile, '\uFEFF' + await fs.readFile(bomRecFile, 'utf8'));
    const verifiedBomWithUtf8Bom = await artifactCheckpoint(ws122, bom122.id);
    assert.equal(verifiedBomWithUtf8Bom.id, bom122.id);

    const pv122 = await recordArtifact(ws122, run122, {
      stage: 'part_views', partId: 'p1', partName: 'Part 1', images: {front: 'f.png', left: 'l.png'},
    }, {parent: bom122.id, baseDir: ws122});
    const gate122 = await ensureViewGate(ws122, pv122.id, 'p1', {
      front: path.join(ws122, pv122.id, pv122.images.front),
      left: path.join(ws122, pv122.id, pv122.images.left),
    });
    const rulers122 = await ensureMetricRulers(ws122, gate122, pv122.id, 'p1');
    assert.equal(rulers122?.ok, true);

    // Prepend UTF-8 BOM to `selected.json`, `view_gate.json`, and `rulers.json` -> `readAgentTrace` accepts all three (`P2-01`)!
    await agentCommand(ws122, run122, 'select', pv122.id);
    for (const jf of [
      path.join(ws122, 'selected.json'),
      gate122.gatePath,
      path.join(gate122.gateDir, 'rulers.json'),
    ]) {
      await fs.writeFile(jf, '\uFEFF' + await fs.readFile(jf, 'utf8'));
    }
    const traceBomOk = await readAgentTrace(ws122, s90);
    assert.equal(traceBomOk.selectedId, pv122.id);
    assert.ok(traceBomOk.steps.find(s => s.id === pv122.id)?.metricRulers, 'BOM-prefixed gate & rulers MUST be visible in Trace!');

    // P2-02: Replace `front` aligned PNG on disk with `imgB` WITHOUT updating `view_gate.json` `trusted_hash`:
    const origTrustedHash122 = gate122.trusted_hash;
    await fs.copyFile(imgB, gate122.views.front.aligned_path);
    // 1) `readAgentTrace` hides `metricRulers` & `rulers.png` immediately!
    const traceStale = await readAgentTrace(ws122, s90);
    const pvStepStale = traceStale.steps.find(s => s.id === pv122.id);
    assert.equal(pvStepStale?.metricRulers, undefined, 'Trace MUST reject rulers when live aligned PNG mismatches gate trusted_hash!');
    assert.equal(pvStepStale?.images.includes('rulers.png'), false);
    // 2) `ensureMetricRulers` refuses & purges stale `rulers.json`!
    const rulersOnStaleGate = await ensureMetricRulers(ws122, gate122, pv122.id, 'p1');
    assert.equal(rulersOnStaleGate, null);
    assert.equal(await fs.stat(path.join(gate122.gateDir, 'rulers.json')).then(() => true, () => false), false);
    // 3) `ensureViewGate` detects stale live `trusted_hash` and regenerates a fresh `view_gate.json` instead of reusing stale!
    const refreshedGate122 = await ensureViewGate(ws122, pv122.id, 'p1', {
      front: path.join(ws122, pv122.id, pv122.images.front),
      left: path.join(ws122, pv122.id, pv122.images.left),
    });
    assert.equal(refreshedGate122.trusted_hash, origTrustedHash122);

    // P2-01 in `runParallelParts`: BOM-prefixed `view_gate.json` with `needs_view_repair: true` MUST trigger `BLUEPRINT PREFLIGHT CONFLICT`!
    await agentCommand(ws122, run122, 'select', bom122.id);
    const seenFeedbacks = [];
    await assert.rejects(
      runParallelParts({
        dir: ws122, draftDir: ws122, run: run122,
        settings: {...s90, concurrency: 1, maxIterations: 1},
        assertCurrent() {}, onState() {}, audited: new Set(),
        execute: async ({part, sequence, feedback}) => {
          seenFeedbacks.push({partId: part.partId, sequence, feedback});
          if (part.partId === 'p1' && !feedback) {
            const pd = await recordArtifact(ws122, part.runId, {
              stage: 'part_design', partId: 'p1', partName: 'Part 1', images: {design: 'f.png'},
            }, {parent: bom122.id, baseDir: ws122});
            await agentCommand(ws122, part.runId, 'select', pd.id);
            const pv = await recordArtifact(ws122, part.runId, {
              stage: 'part_views', partId: 'p1', partName: 'Part 1', images: {front: 'f.png', left: 'l.png'},
            }, {parent: pd.id, baseDir: ws122});
            await agentCommand(ws122, part.runId, 'select', pv.id);
            const gDir = path.join(ws122, 'view-gates', pv.id);
            await fs.mkdir(gDir, {recursive: true});
            await fs.writeFile(path.join(gDir, 'view_gate.json'), '\uFEFF' + JSON.stringify({
              schema_version: 1, algo_version: 2, needs_view_repair: true,
              warnings: ['bom_preflight_conflict'], repair_views: ['left'], closure_error_pct: 22.5,
            }));
            return {attemptId: pv.id};
          }
          throw new Error('stop_after_preflight');
        },
      }),
      /Assembly blocked/
    );
    assert.ok(
      seenFeedbacks.some(f => f.feedback.includes('BLUEPRINT PREFLIGHT CONFLICT') && f.feedback.includes('bom_preflight_conflict')),
      'BOM-prefixed view_gate.json MUST trigger preflight conflict repair in runParallelParts!'
    );
  }
});

test('review #38 regressions (Round 62): waiver re-verification without demotion (P1-01), missing gate & diagnostics on gateKey checkpoint (P1-02), empty diagnostics blocking gate demotion (P1-03), multi-file abort on ownershipLostAfterRename (P1-04), deterministic 64-bit BigInt inode precision & EIO/ENOENT handling (P1-05 & P2-03), single-read rulers image digest & per-view cache sha256 (P1-06 & P2-02), and CWD-independent diagnose aligned_path resolution (P2-01)', async t => {
  const {createHash} = await import('node:crypto');
  const {execFile} = await import('node:child_process');
  const {promisify} = await import('node:util');
  const execFileAsync = promisify(execFile);
  const {
    atomicWrite,
    atomicWriteUnlocked,
    findVisionLauncher,
    getFileCommitToken,
  } = await import('../server/server-blender.mjs');
  const {agentCommand, ensureMetricRulers, ensureViewGate} = await import('../scripts/blender-agent.mjs');
  const {recordArtifact} = await import('../scripts/agent-artifacts.mjs');
  const {createStudioWorkers} = await import('../scripts/agent-studio-workers.mjs');
  const {savePolicy} = await import('../scripts/agent-quality.mjs');
  const {readAgentTrace} = await import('../server/server-agent-trace.mjs');
  const hash = b => createHash('sha256').update(b).digest('hex');
  const mesh = Buffer.alloc(80);
  mesh.write('Kaydara FBX Binary  \0');
  mesh.writeUInt32LE(7400, 23);
  const s90 = modelSettings({clayThreshold: 90, coloringThreshold: 88, materialThreshold: 85});

  const pyBin = await findVisionLauncher();
  const imgDir = await tempDir(t);
  const imgA = path.join(imgDir, 'imgA62.png');
  const imgB = path.join(imgDir, 'imgB62.png');
  await runFixturePython(pyBin, [
    '-c',
    [
      'import sys; from PIL import Image, ImageDraw',
      'a = Image.new("RGBA", (64, 64), (255, 255, 255, 255)); ImageDraw.Draw(a).rectangle([10, 8, 53, 55], fill=(35, 65, 95, 255)); a.save(sys.argv[1])',
      'b = Image.new("RGBA", (64, 64), (255, 255, 255, 255)); ImageDraw.Draw(b).rectangle([14, 12, 49, 51], fill=(155, 45, 40, 255)); b.save(sys.argv[2])',
    ].join('; '),
    imgA,
    imgB,
  ]);

  // 1) R62-P1-01, R62-P1-02 & R62-P1-03:
  {
    const ws123 = await tempDir(t);
    const run123 = randomUUID();
    await savePolicy(ws123, run123, s90);
    await fs.copyFile(imgA, path.join(ws123, 'f.png'));
    await fs.copyFile(imgA, path.join(ws123, 'l.png'));
    const pv123 = await recordArtifact(ws123, run123, {
      stage: 'part_views', partId: 'core', partName: 'Core',
      images: {front: 'f.png', left: 'l.png'},
    }, {baseDir: ws123});
    const gate123 = await ensureViewGate(ws123, pv123.id, 'core', {
      front: path.join(ws123, pv123.id, pv123.images.front),
      left: path.join(ws123, pv123.id, pv123.images.left),
    });

    // P1-01: `primaryMatchesTrusted === true` (no view demotion), `diagnostics.json` lacks `sil_match_3px_pct`/`hd95_px`
    // (`score = 86.5`, `agentScore = 95`, `fusedScore = 89.1`), and audit falsely sets `minor_projection_mismatch: true` -> MUST fail closed!
    const cpWId = randomUUID();
    const cpWDir = path.join(ws123, cpWId);
    await fs.mkdir(cpWDir, {recursive: true});
    const pyCode = '#r62-core\n';
    await fs.writeFile(path.join(cpWDir, 'model.fbx'), mesh);
    await fs.writeFile(path.join(cpWDir, 'build.py'), pyCode);
    const wDiagBytes = Buffer.from(JSON.stringify({
      score: 86.5, flat_extrusion_veto: false,
      details: [
        {view: 'front', clay_gate_pct: 86.5, geometry_fit_pct: 88, true_3d_structure_pct: 86, sil_match_6px_pct: 95},
        {view: 'left', clay_gate_pct: 86.5, geometry_fit_pct: 88, true_3d_structure_pct: 86, sil_match_6px_pct: 95},
      ],
      gate_binding: {gate_revision: 1, trusted_hash: gate123.trusted_hash},
    }), 'utf8');
    await fs.writeFile(path.join(cpWDir, 'diagnostics.json'), wDiagBytes);
    const recW = {
      id: cpWId, stage: 'clay', partId: 'core', partName: 'Core', parent: pv123.id,
      viewId: pv123.id, gateKey: pv123.id,
      faces: 6, sha256: hash(mesh), fingerprint: hash(cpWId),
      resources: {'build.py': hash(Buffer.from(pyCode, 'utf8'))},
      evidenceHashes: {'diagnostics.json': hash(wDiagBytes)},
      qualityProtocol: 2, score: 86.5,
      createdBy: run123, createdAt: new Date().toISOString(),
    };
    await fs.writeFile(path.join(cpWDir, 'receipt.json'), JSON.stringify(recW));
    await fs.writeFile(path.join(ws123, `audit-${cpWId}.json`), JSON.stringify({
      id: cpWId, stage: 'clay', partId: 'core', schemaVersion: 2, proofVerified: true,
      agentScore: 95, rubric: {shape: 10, volume: 9, clean: 9}, weakest: 9,
      gateBound: true, gateRevision: 1, gateTrustedHash: gate123.trusted_hash,
      committedTrustedViews: ['front', 'left'], evaluatedViews: ['front', 'left'],
      gateReconcileVersion: 2,
      claySubscores: {geometryFitPct: 88, true3dStructurePct: 86},
      waiverEvidence: {minor_projection_mismatch: true, mean_true_3d_structure_pct: 86},
    }));
    const qBadWaiver = await resolveQuality(ws123, recW, s90);
    assert.equal(qBadWaiver.corruptAudit, true, 'Contradictory waiverEvidence when primaryMatchesTrusted===true MUST fail closed!');
    assert.equal(qBadWaiver.waiverApplied, false);
    assert.equal(qBadWaiver.passed, false);

    // P1-02: Explicit `gateKey` checkpoint where BOTH `view_gate.json` AND `diagnostics.json` are missing -> MUST fail closed!
    const missingGateKey = randomUUID();
    const cpBothMissId = randomUUID();
    const cpBothMissDir = path.join(ws123, cpBothMissId);
    await fs.mkdir(cpBothMissDir, {recursive: true});
    await fs.writeFile(path.join(cpBothMissDir, 'model.fbx'), mesh);
    await fs.writeFile(path.join(cpBothMissDir, 'build.py'), pyCode);
    const recBothMiss = {
      id: cpBothMissId, stage: 'clay', partId: 'core', partName: 'Core', parent: pv123.id,
      viewId: missingGateKey, gateKey: missingGateKey,
      faces: 6, sha256: hash(mesh), fingerprint: hash(cpBothMissId),
      resources: {'build.py': hash(Buffer.from(pyCode, 'utf8'))},
      qualityProtocol: 2, score: 96,
      createdBy: run123, createdAt: new Date().toISOString(),
    };
    await fs.writeFile(path.join(cpBothMissDir, 'receipt.json'), JSON.stringify(recBothMiss));
    const qBothMiss = await resolveQuality(ws123, recBothMiss, s90);
    assert.equal(qBothMiss.corruptAudit, true, 'Explicit gateKey checkpoint missing both gate & diagnostics MUST fail closed!');
    assert.equal(qBothMiss.passed, false);

    // P1-03: Empty `details: []` in `diagnostics.json` MUST NOT invoke `--demote-json` or mutate shared `view_gate.json`!
    const cpEmptyDiagId = randomUUID();
    const cpEmptyDiagDir = path.join(ws123, cpEmptyDiagId);
    await fs.mkdir(cpEmptyDiagDir, {recursive: true});
    await fs.writeFile(path.join(cpEmptyDiagDir, 'model.fbx'), mesh);
    await fs.writeFile(path.join(cpEmptyDiagDir, 'build.py'), pyCode);
    const emptyDiagBytes = Buffer.from(JSON.stringify({
      score: 96, flat_extrusion_veto: false,
      details: [],
      gate_binding: {gate_revision: 1, trusted_hash: gate123.trusted_hash},
    }), 'utf8');
    await fs.writeFile(path.join(cpEmptyDiagDir, 'diagnostics.json'), emptyDiagBytes);
    const fpEmpty = hash(cpEmptyDiagId);
    await fs.writeFile(path.join(cpEmptyDiagDir, 'receipt.json'), JSON.stringify({
      ...recW, id: cpEmptyDiagId, fingerprint: fpEmpty,
      evidenceHashes: {'diagnostics.json': hash(emptyDiagBytes)},
    }));
    let demoteRenames123 = 0;
    const origRen123 = fs.rename.bind(fs);
    const mSpyRen123 = t.mock.method(fs, 'rename', async (src, dst, ...rest) => {
      if (typeof dst === 'string' && path.basename(dst).startsWith('audit-demote-')) {
        demoteRenames123++;
      }
      return origRen123(src, dst, ...rest);
    });
    const sw123 = createStudioWorkers({
      dir: ws123, locale: 'en', assertCurrent() {}, log() {},
      invoke: async ({env}) => {
        if (env.MORPHOGEM_AGENT_ROLE === 'builder') {
          await atomicWrite(path.join(ws123, 'build.py'), pyCode);
          await atomicWrite(path.join(ws123, 'selected.json'), JSON.stringify({
            id: cpEmptyDiagId, run: run123, stage: 'clay', partId: 'core', partName: 'Core', viewId: pv123.id, fingerprint: fpEmpty,
          }));
          return {conversationId: 'cb123', response: 'built'};
        }
        return {
          conversationId: 'ca123',
          response: 'Reject left\n<!-- MORPHOGEM_AUDIT_JSON {"shapeScore":9,"shapePass":true,"rejectedViews":[{"view":"left","reason":"bad_left"}]} -->',
        };
      },
    });
    await sw123.work({partId: 'core', folder: ws123, prompt: 'empty-diag', env: {MORPHOGEM_AGENT_RUN: run123}});
    mSpyRen123.mock.restore();
    assert.equal(demoteRenames123, 0, 'Empty diagnostics details:[] MUST NEVER trigger demotion!');
    assert.equal(JSON.parse(await fs.readFile(gate123.gatePath, 'utf8')).gate_revision, 1);
    assert.equal(JSON.parse(await fs.readFile(path.join(ws123, `audit-${cpEmptyDiagId}.json`), 'utf8')).corruptAudit, true);
  }

  // 2) R62-P1-04, R62-P1-05 & R62-P2-03:
  //    - Deterministic `Number`-colliding 64-bit `BigInt` inodes (`9007199254740992n` vs `9007199254740993n`)!
  //    - Pre-rename `tmp` `{bigint: true}` `EIO` aborts before rename; post-rename `abs` `{bigint: true}` `EIO` & post-rename `ENOENT`
  //      mark `ownershipLostAfterRename: true` without publishing `commitToken`!
  //    - Worker multi-file rollback stops on `selected.json` `ownershipLostAfterRename: true`, preserving external `selected.json`,
  //      skipping `audit-<id>.json`, and compensating `build.py` back to `#B`!
  {
    const ws124 = await tempDir(t);
    const origLstat = fs.lstat.bind(fs);
    const collidingNumIno = 9007199254740992; // Number(9007199254740992n) === Number(9007199254740993n)

    // Case A: `Number` inodes match (`9007199254740992`), `BigInt` inodes differ (`9007199254740992n` vs `9007199254740993n`)!
    const fCollide = path.join(ws124, 'bigint-collide.json');
    const mCollide = t.mock.method(fs, 'lstat', async (target, opts, ...rest) => {
      const st = await origLstat(target, opts, ...rest);
      if (typeof target === 'string' && target.startsWith(ws124) && st.isFile()) {
        const isTmp = path.basename(target).startsWith('.tmp-');
        if (opts?.bigint === true) {
          return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
            ino: isTmp ? 9007199254740992n : 9007199254740993n,
          });
        }
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {ino: collidingNumIno});
      }
      return st;
    });
    const resCollide = await atomicWriteUnlocked(fCollide, Buffer.from('{"x":1}', 'utf8'));
    mCollide.mock.restore();
    assert.equal(resCollide.ownershipLostAfterRename, true);
    assert.equal(resCollide.commitToken, '');
    assert.equal(getFileCommitToken(fCollide), '');

    // Case B: Pre-rename `tmp` `{bigint: true}` `EIO` -> aborts BEFORE `fs.rename`!
    const fPreBigEio = path.join(ws124, 'pre-bigint-eio.json');
    await fs.writeFile(fPreBigEio, '{"orig":true}');
    const mPreBigEio = t.mock.method(fs, 'lstat', async (target, opts, ...rest) => {
      if (typeof target === 'string' && path.basename(target).startsWith('.tmp-') && opts?.bigint === true) {
        const e = new Error('EIO: tmp bigint lstat failed');
        e.code = 'EIO';
        throw e;
      }
      const st = await origLstat(target, opts, ...rest);
      if (typeof target === 'string' && path.basename(target).startsWith('.tmp-')) {
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {ino: collidingNumIno});
      }
      return st;
    });
    await assert.rejects(atomicWriteUnlocked(fPreBigEio, Buffer.from('{"new":1}', 'utf8')), /EIO: tmp bigint lstat failed/);
    mPreBigEio.mock.restore();
    assert.equal(await fs.readFile(fPreBigEio, 'utf8'), '{"orig":true}');

    // Case C: Post-rename `abs` `{bigint: true}` `EIO` -> `ownershipLostAfterRename: true, postRenameIdentityUnverified: true, commitToken: ''`!
    const fPostBigEio = path.join(ws124, 'post-bigint-eio.json');
    const mPostBigEio = t.mock.method(fs, 'lstat', async (target, opts, ...rest) => {
      if (target === fPostBigEio && opts?.bigint === true) {
        const e = new Error('EIO: abs bigint lstat failed');
        e.code = 'EIO';
        throw e;
      }
      const st = await origLstat(target, opts, ...rest);
      if (typeof target === 'string' && target.startsWith(ws124) && st.isFile()) {
        if (opts?.bigint === true) {
          return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {ino: 9007199254740992n});
        }
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {ino: collidingNumIno});
      }
      return st;
    });
    const resPostBigEio = await atomicWriteUnlocked(fPostBigEio, Buffer.from('{"new":2}', 'utf8'));
    mPostBigEio.mock.restore();
    assert.equal(resPostBigEio.ownershipLostAfterRename, true);
    assert.equal(resPostBigEio.postRenameIdentityUnverified, true);
    assert.equal(resPostBigEio.commitToken, '');
    assert.equal(getFileCommitToken(fPostBigEio), '');

    // Case D: Post-rename `abs` vanished (`ENOENT`) immediately after `fs.rename` -> `ownershipLostAfterRename: true, commitToken: ''`!
    const fVanished = path.join(ws124, 'post-rename-vanished.json');
    const origRename = fs.rename.bind(fs);
    const mVanish = t.mock.method(fs, 'rename', async (src, dst, ...rest) => {
      const r = await origRename(src, dst, ...rest);
      if (dst === fVanished) await fs.unlink(fVanished);
      return r;
    });
    const resVanish = await atomicWriteUnlocked(fVanished, Buffer.from('{"v":1}', 'utf8'));
    mVanish.mock.restore();
    assert.equal(resVanish.ownershipLostAfterRename, true);
    assert.equal(resVanish.commitToken, '');
    assert.equal(getFileCommitToken(fVanished), '');

    // Case E (`P1-04`): Worker multi-file rollback when `selected.json` loses ownership right after `fs.rename` ->
    // aborts BEFORE writing `audit-B.json`, preserves external `selected.json`, and compensates `build.py` back to `#B`!
    const run124 = randomUUID();
    await savePolicy(ws124, run124, s90);
    const mkCp124 = async (parent, pyCode, sc) => {
      const id = randomUUID();
      const d = path.join(ws124, id);
      await fs.mkdir(d, {recursive: true});
      await fs.writeFile(path.join(d, 'model.fbx'), mesh);
      await fs.writeFile(path.join(d, 'build.py'), pyCode);
      const fp = hash(id);
      await fs.writeFile(path.join(d, 'receipt.json'), JSON.stringify({
        id, parent, stage: 'clay', partId: '', faces: 6, sha256: hash(mesh), fingerprint: fp,
        resources: {'build.py': hash(Buffer.from(pyCode, 'utf8'))}, score: sc,
        createdBy: run124, createdAt: new Date().toISOString(),
      }));
      return {id, fp, pyCode};
    };
    const cpA = await mkCp124(null, '#w62-A-94\n', 94);
    const cpB = await mkCp124(cpA.id, '#w62-B-75\n', 75);
    const cpExt = await mkCp124(cpA.id, '#w62-ext\n', 96);
    let cur124 = cpA;
    const sw124 = createStudioWorkers({
      dir: ws124, locale: 'en', assertCurrent() {}, log() {},
      invoke: async ({env}) => {
        if (env.MORPHOGEM_AGENT_ROLE === 'builder') {
          await atomicWrite(path.join(ws124, 'build.py'), cur124.pyCode);
          await atomicWrite(path.join(ws124, 'selected.json'), JSON.stringify({
            id: cur124.id, run: run124, stage: 'clay', partId: '', fingerprint: cur124.fp,
          }));
          return {conversationId: 'cb124', response: 'built'};
        }
        return {
          conversationId: 'ca124',
          response: 'Audit\n<!-- MORPHOGEM_AUDIT_JSON {"shapeScore":9,"shapePass":true,"rejectedViews":[]} -->',
        };
      },
    });
    await sw124.work({partId: '', folder: ws124, prompt: '1', env: {MORPHOGEM_AGENT_RUN: run124}});

    cur124 = cpB;
    const extSelStaging = path.join(ws124, 'ext-sel-staging.json');
    const extSelJson = JSON.stringify({id: cpExt.id, run: run124, stage: 'clay', partId: '', fingerprint: cpExt.fp, external: true});
    await fs.writeFile(extSelStaging, extSelJson);
    const selPath124 = path.join(ws124, 'selected.json');
    let replacedSelAfterRename = false;
    const mReplaceSel = t.mock.method(fs, 'rename', async (src, dst, ...rest) => {
      const r = await origRename(src, dst, ...rest);
      if (!replacedSelAfterRename && dst === selPath124 &&
          (await fs.readFile(selPath124, 'utf8')).includes(cpA.id)) {
        replacedSelAfterRename = true;
        await origRename(extSelStaging, selPath124);
      }
      return r;
    });
    await assert.rejects(
      sw124.work({partId: '', folder: ws124, prompt: '2', env: {MORPHOGEM_AGENT_RUN: run124}}),
      /replaced externally/
    );
    mReplaceSel.mock.restore();
    assert.equal(replacedSelAfterRename, true);
    assert.equal(JSON.parse(await fs.readFile(selPath124, 'utf8')).id, cpExt.id, 'External selected.json MUST survive untouched!');
    assert.equal(await fs.readFile(path.join(ws124, 'build.py'), 'utf8'), cpB.pyCode, 'Owned build.py MUST compensate back to cpB!');
    assert.equal(await fs.stat(path.join(ws124, `audit-${cpB.id}.json`)).then(() => true, () => false), false, 'audit-B.json MUST NOT be committed!');
  }

  // 3) R62-P1-06, R62-P2-01 & R62-P2-02:
  //    - `generate_metric_rulers` reads each aligned PNG ONLY ONCE (atomic bytes + sha256) AND rejects cached `rulers.json` missing `views[tv].sha256`!
  //    - `readAgentTrace` hides `metricRulers` & `rulers.png` when `rulers.json` lacks `views[tv].sha256`!
  //    - `agent_diagnostics.diagnose()` called from an unrelated CWD resolves relative `"aligned/front.png"` against `view_gate.json`'s parent directory!
  {
    const ws125 = await tempDir(t);
    const run125 = randomUUID();
    await fs.copyFile(imgA, path.join(ws125, 'f.png'));
    const pv125 = await recordArtifact(ws125, run125, {
      stage: 'part_views', partId: 'fin', partName: 'Fin', images: {front: 'f.png'},
    }, {baseDir: ws125});
    const gate125 = await ensureViewGate(ws125, pv125.id, 'fin', {
      front: path.join(ws125, pv125.id, pv125.images.front),
    });
    const rulers125 = await ensureMetricRulers(ws125, gate125, pv125.id, 'fin');
    assert.equal(rulers125?.ok, true);

    // P2-02 in Trace: Delete `views.front.sha256` from `rulers.json` -> `readAgentTrace` MUST reject incomplete `rulers.json`!
    const rulersJsonPath = path.join(gate125.gateDir, 'rulers.json');
    const tamperedRulers = JSON.parse(await fs.readFile(rulersJsonPath, 'utf8'));
    delete tamperedRulers.views.front.sha256;
    await fs.writeFile(rulersJsonPath, JSON.stringify(tamperedRulers));
    const traceMissingViewSha = await readAgentTrace(ws125, s90);
    assert.equal(
      traceMissingViewSha.steps.find(s => s.id === pv125.id)?.metricRulers,
      undefined,
      'Trace MUST hide metricRulers when views.front.sha256 is missing!'
    );

    // P2-02 & P1-06 & P2-01 in Python:
    const {stdout: pyCheckOut} = await runFixturePython(pyBin, [
      '-c',
      [
        'import json, os, pathlib, sys, tempfile',
        'from atomic_blender_mcp.agent_metric_rulers import generate_metric_rulers',
        'from atomic_blender_mcp.agent_diagnostics import diagnose',
        'gate_path = pathlib.Path(sys.argv[1]); out_dir = gate_path.parent; img_b = pathlib.Path(sys.argv[2])',
        // 1) P2-02: Missing `views.front.sha256` in cached `rulers.json` MUST miss cache (`cached != True`) and restore `sha256`:
        'r_regen = generate_metric_rulers(gate_path, out_dir, part_id="fin")',
        'cache_missed = (r_regen.get("cached") is not True) and (len(r_regen["views"]["front"]["sha256"]) == 64)',
        // 2) P1-06: Monkeypatch `Path.read_bytes` so a second read of `aligned_refs/ref_front.png` would return `img_b` bytes;
        //    verify `read_count == 1` and `ok == True`:
        'orig_rb = pathlib.Path.read_bytes; b_bytes = orig_rb(img_b); counts = {"n": 0}',
        'target_aligned = pathlib.Path(json.loads(gate_path.read_text(encoding="utf-8-sig"))["views"]["front"]["aligned_path"]).resolve()',
        'def _patched_rb(self):',
        '    if self.resolve() == target_aligned:',
        '        counts["n"] += 1',
        '        return orig_rb(self) if counts["n"] == 1 else b_bytes',
        '    return orig_rb(self)',
        'pathlib.Path.read_bytes = _patched_rb',
        'r_single = generate_metric_rulers(gate_path, out_dir, part_id="fin", force=True)',
        'pathlib.Path.read_bytes = orig_rb',
        // 3) P2-01: Rewrite a relative `aligned_path` gate in a temp folder and call `diagnose()` from `tempfile.gettempdir()`:
        'rel_dir = pathlib.Path(tempfile.mkdtemp()); (rel_dir / "sub").mkdir(); rel_png = rel_dir / "sub" / "front.png"; rel_png.write_bytes(orig_rb(target_aligned))',
        'rel_gate = {"schema_version":1,"algo_version":2,"gate_revision":1,"trusted_hash":"a"*64,"trusted_geometry_views":["front"],"trusted_projection_views":["front"],"views":{"front":{"geometry":"trusted","projection":"trusted","aligned_path":"sub/front.png"}}}',
        'rel_gate_file = rel_dir / "view_gate.json"; rel_gate_file.write_text(json.dumps(rel_gate), encoding="utf-8")',
        'prev_cwd = os.getcwd(); os.chdir(tempfile.gettempdir())',
        'try:',
        '    d_res = diagnose({}, {"front": str(rel_png)}, "clay", rel_dir / "diag_out", view_gate=rel_gate_file)',
        'finally:',
        '    os.chdir(prev_cwd)',
        'print(json.dumps({"cache_missed": cache_missed, "read_count": counts["n"], "single_ok": r_single.get("ok"), "has_aligned_hash": len(d_res["gate_binding"]["aligned_hashes"]["front"]) == 64}))',
      ].join('\n'),
      gate125.gatePath,
      imgB,
    ]);
    assert.deepEqual(JSON.parse(pyCheckOut.trim()), {
      cache_missed: true,
      read_count: 1,
      single_ok: true,
      has_aligned_hash: true,
    });
  }
});
