import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import zlib from 'node:zlib';

import {createNewProject, packProject, unpackProject} from '../public/mgem-project.mjs';
import {evaluateStyle, styleFields} from '../public/style-policy.mjs';
import {
  AGY_MASTER_SESSION_META,
  AGY_SESSION_STAGES,
  AGY_STAGE_IDS,
  ensureNodeGraph,
  getNode,
  registerGraphDocument,
  selectAgyStageExecution,
  resolveAgySessionStage,
  getViewKeysForNode,
  computeViewsSignature,
  frontSignature,
  auditReferenceSignature,
  resolvePartBlueprint,
  nodeInputStamp,
  confirmClayAssemblyAndAdvanceToColoring,
} from '../public/node-graph.mjs';
import {
  GOAL_COMPLETE_MARKER,
  GOAL_WAITING_USER_MARKER,
  buildStageSessionPrompt,
  buildGraphStatusSummary,
  buildMasterSessionPrompt,
  computeLockedNodesForStage,
} from '../public/node-graph-prompts.mjs';
import {encodeRgbaPng} from '../scripts/mask-and-ratio-guides.mjs';
import {startMorphoGemServer} from '../server.mjs';
import {findBlender, findVisionPython} from '../server-blender.mjs';
import {
  parseAgyModelsOutput,
  getModelEmbeddedEffort,
  modelDisallowsEffortFlag,
  sanitizeAgyModelEffortPair,
  resolveEffectiveAgyModelConfig,
} from '../server-agy-cli.mjs';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const CLI_PATH = path.join(REPO_ROOT, 'scripts', 'node-graph-cli.mjs');
const BLENDER_OPS_CLI_PATH = path.join(REPO_ROOT, 'scripts', 'blender-ops-cli.mjs');
const DISPATCH_CLI_PATH = path.join(REPO_ROOT, 'scripts', 'agy-dispatch-cli.mjs');

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==',
  'base64'
);

function buildSolidBoxPng(size = 64, rgb = [80, 150, 220]) {
  const pad = Math.floor(size / 6);
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    const rowOff = y * (size * 4 + 1);
    raw[rowOff] = 0; // filter none
    const inY = y >= pad && y < size - pad;
    for (let x = 0; x < size; x++) {
      const pxOff = rowOff + 1 + x * 4;
      const inside = inY && x >= pad && x < size - pad;
      raw[pxOff] = inside ? rgb[0] : 0;
      raw[pxOff + 1] = inside ? rgb[1] : 0;
      raw[pxOff + 2] = inside ? rgb[2] : 0;
      raw[pxOff + 3] = inside ? 255 : 0;
    }
  }
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[i] = c >>> 0;
  }
  const crc32 = buf => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const t = Buffer.from(type, 'ascii');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
const PNG_BOX_64 = buildSolidBoxPng(64, [72, 148, 224]);
const JP_KR_REGEX = /[\u3040-\u30ff\uac00-\ud7af]/;
const PERSONAL_DRIVE_REGEX = /[A-Za-z]:\\+(MorphoGem|Model_Blender|AI_Tripo)/i;

function buildMockAgyCliSource() {
  return `
import fs from 'node:fs/promises';
import fsSync from 'node:fs';

const args = process.argv.slice(2);
const logFile = process.env.MORPHOGEM_AGY_LOG || '';

if (args.includes('--version')) {
  console.log('agy 2.6.0-mock');
  process.exit(0);
}
if (args[0] === 'login' && args.includes('--status')) {
  console.log('Authenticated as mock@morphogem.local');
  process.exit(0);
}
if (args[0] === 'models') {
  console.log('gemini-2.5-pro\\tGemini 2.5 Pro');
  console.log('gemini-2.5-flash\\tGemini 2.5 Flash');
  process.exit(0);
}

let rawIn = '';
for await (const chunk of process.stdin) {
  rawIn += chunk.toString('utf8');
}
let promptText = rawIn;
try {
  const firstLine = rawIn.split(/\\r?\\n/).find(l => l.trim());
  const parsed = JSON.parse(firstLine || '{}');
  if (parsed?.message?.content) promptText = parsed.message.content;
} catch {}

const convIdx = args.indexOf('--conversation');
const convArg = convIdx >= 0 ? (args[convIdx + 1] || '') : '';
let seq = 1;
const seqFile = logFile ? logFile + '.seq' : '';
if (seqFile) {
  try { seq = Number(fsSync.readFileSync(seqFile, 'utf8')) + 1; } catch {}
  fsSync.writeFileSync(seqFile, String(seq), 'utf8');
}
const convId = convArg || ('mock-conv-' + seq + '-' + Math.random().toString(36).slice(2, 7));

if (logFile) {
  await fs.appendFile(logFile, JSON.stringify({args, convArg, convId, promptSnippet: promptText.slice(0, 600)}) + '\\n', 'utf8');
}

if (promptText.includes('__SLOW_STOP_TEST__')) {
  process.stdout.write(JSON.stringify({event: 'init', conversation_id: convId}) + '\\n');
  setTimeout(() => process.exit(0), 20000);
  await new Promise(r => setTimeout(r, 20000));
  process.exit(0);
}

process.stdout.write(JSON.stringify({event: 'init', conversation_id: convId}) + '\\n');
await new Promise(r => setTimeout(r, 20));
process.stdout.write(JSON.stringify({
  event: 'step_update',
  step_update: {step_index: 1, step_type: 'tool', tool_name: 'run_command', state: 'DONE', duration_seconds: 0.04}
}) + '\\n');
process.stdout.write(JSON.stringify({
  event: 'step_update',
  step_update: {step_index: 2, step_type: 'agent_response', text_delta: 'Mock agy turn ok ', state: 'ACTIVE'}
}) + '\\n');
process.stdout.write(JSON.stringify({
  event: 'result',
  result: {
    conversation_id: convId,
    status: 'SUCCESS',
    response: 'Mock agy completed for ' + convId,
    usage: {input_tokens: 110, output_tokens: 40, total_tokens: 150}
  }
}) + '\\n');
`;
}

async function setupSamplePipelineProject(tmpDir) {
  const proj = createNewProject({locale: 'zh-CN', preset: 'blender_mcp_auto_pipeline'});
  const files = new Map();
  const g = ensureNodeGraph(proj);

  const src = g.nodes.find(n => n.type === 'source_image');
  src.data.image = await registerGraphDocument(proj, files, 'concept.png', PNG_1X1, 'source');
  src.data.image.width = 512;
  src.data.image.height = 512;

  const autoSplit = g.nodes.find(n => n.type === 'auto_split');
  const designs = g.nodes.filter(n => n.type === 'part_design');
  const views = g.nodes.filter(n => n.type === 'part_views' || n.type === 'balance_views');
  const models = g.nodes.filter(n => n.type === 'blender_model');
  const scorers = g.nodes.filter(n => n.type === 'model_scorer');
  const clayAsm = g.nodes.find(n => n.type === 'clay_assembly');

  return {proj, files, g, src, autoSplit, designs, views, models, scorers, clayAsm};
}

test('5-stage agy CLI routing & isolated prompts contain zero cross-app MCP / JP-KR / hardcoded paths', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mgem-agy-prompts-'));
  try {
    const {proj, files, g, autoSplit, designs, views, models, scorers, clayAsm} = await setupSamplePipelineProject(tmp);
    assert.deepEqual(AGY_STAGE_IDS, ['split', 'views', 'clay', 'uv_coloring', 'scoring']);
    assert.equal(AGY_SESSION_STAGES.length, 5);

    assert.equal(resolveAgySessionStage(g, [autoSplit.id]), 'split');
    assert.equal(resolveAgySessionStage(g, [designs[0].id]), 'split');
    assert.equal(resolveAgySessionStage(g, [views[0].id]), 'views');
    assert.equal(resolveAgySessionStage(g, [models[0].id]), 'clay');
    assert.equal(resolveAgySessionStage(g, [clayAsm.id]), 'clay');
    models[0].params.stage = 'coloring';
    assert.equal(resolveAgySessionStage(g, [models[0].id]), 'uv_coloring');
    models[0].params.stage = 'material';
    assert.equal(resolveAgySessionStage(g, [models[0].id]), 'uv_coloring');
    models[0].params.stage = 'clay';
    assert.equal(resolveAgySessionStage(g, [scorers[0].id]), 'scoring');

    // Stage progression checks (Views-First: whole_views -> confirm -> split -> split_audit -> confirm -> part_views -> clay)
    const bal = views.find(n => n.type === 'balance_views');
    const partViews = views.filter(n => n.type === 'part_views');
    const selWhole = selectAgyStageExecution(g, null);
    assert.equal(selWhole.stage, 'views');
    assert.equal(selWhole.subStage, 'whole_views');
    assert.deepEqual(selWhole.targets.map(n => n.id), [bal.id]);

    for (const k of getViewKeysForNode(bal)) {
      bal.data.views[k] = await registerGraphDocument(proj, files, `${bal.id}_${k}.png`, PNG_1X1, `${bal.id}-${k}`);
    }
    bal.data.completedStamp = nodeInputStamp(g, bal.id);
    const selWholeAudit = selectAgyStageExecution(g, null);
    assert.equal(selWholeAudit.stage, 'scoring');
    assert.equal(selWholeAudit.subStage, 'views_audit');

    const visual = {cross_view_alignment: 91, mirror_orientation: 91, design_fidelity: 91, ortho_purity: 91, detail_albedo_consistency: 91};
    const style = keys => evaluateStyle(keys, Object.fromEntries(keys.map(k => [k, Object.fromEntries(styleFields.map(f => [f,94]))])));
    bal.data.frontAudit = {signature:frontSignature(g,bal), passed:true, style:style(['front'])};
    bal.data.viewsAudit = {score: 91, passed: true, viewsSignature: computeViewsSignature(bal), defects: [],
      frontSignature:bal.data.frontAudit.signature, quantScore:91, style:style(getViewKeysForNode(bal)),
      referenceSignature: auditReferenceSignature(g, bal), dimensionScores: visual,
      viewEvidence: Object.fromEntries(getViewKeysForNode(bal).map(k => [k, `${k} contour matched`]))};
    const selWholeConfirm = selectAgyStageExecution(g, null);
    assert.equal(selWholeConfirm.stage, 'views');
    assert.equal(selWholeConfirm.subStage, 'await_confirm');

    bal.data.confirmed = true;
    const selSplit = selectAgyStageExecution(g, null);
    assert.equal(selSplit.stage, 'split');
    assert.equal(selSplit.subStage, 'auto_split');

    autoSplit.data.bomParts = [{partId: 'head', partName: 'Head', surfaceType: 'organic', symmetryX: true, viewCount: 4}];
    autoSplit.data.completedStamp = nodeInputStamp(g, autoSplit.id);
    for (const d of designs) {
      d.data.image = await registerGraphDocument(proj, files, `${d.id}.png`, PNG_1X1, d.id);
      d.data.completedStamp = nodeInputStamp(g, d.id);
    }
    const selSplitAudit = selectAgyStageExecution(g, null);
    assert.equal(selSplitAudit.stage, 'scoring');
    assert.equal(selSplitAudit.subStage, 'split_audit');

    for (const d of designs) {
      d.data.splitAudit = {score: 90, threshold: 85, passed: true, imageSha256: d.data.image.sha256, defects: [],
        referenceSignature: auditReferenceSignature(g, d), style:style(['candidate']),
        dimensionScores: {anti_hallucination: 90, topology_layout: 90, proportion_silhouette: 90, assembly_isolation: 90, style_albedo: 90}};
      d.data.confirmed = true;
    }
    const selViews = selectAgyStageExecution(g, null);
    assert.equal(selViews.stage, 'views');
    assert.equal(selViews.subStage, 'views');

    for (const pv of partViews) {
      for (const k of getViewKeysForNode(pv)) {
        pv.data.views[k] = await registerGraphDocument(proj, files, `${pv.id}_${k}.png`, PNG_1X1, `${pv.id}-${k}`);
      }
      pv.data.completedStamp = nodeInputStamp(g, pv.id);
    }
    const selPartViewsAudit = selectAgyStageExecution(g, null);
    assert.equal(selPartViewsAudit.stage, 'scoring');
    assert.equal(selPartViewsAudit.subStage, 'views_audit');

    const viewsAuditPromptZh = buildStageSessionPrompt({
      stage: 'scoring',
      subStage: 'views_audit',
      appRoot: REPO_ROOT,
      project: proj,
      projectPath: path.join(tmp, 'sample.mgem'),
      projectDir: tmp,
      targetNodeIds: [partViews[0].id],
      locale: 'zh-CN',
    });
    assert.ok(viewsAuditPromptZh.includes('write-views-audit'));
    assert.ok(viewsAuditPromptZh.includes('SIDE_MIRROR_NOT_FLIPPED'));
    assert.ok(!JP_KR_REGEX.test(viewsAuditPromptZh));
    assert.ok(!PERSONAL_DRIVE_REGEX.test(viewsAuditPromptZh));

    for (const pv of partViews) {
      pv.data.viewsAudit = {
        score: 92, threshold: 85, passed: true, viewsSignature: computeViewsSignature(pv), defects: [],
        blueprintSignature: resolvePartBlueprint(g, pv)?.signature,
        dimensionScores: {...visual, whole_model_consistency: 92}, quantScore:92, style:style(getViewKeysForNode(pv)),
      };
    }
    const selClay = selectAgyStageExecution(g, null);
    assert.equal(selClay.stage, 'clay');

    // Verify all 5 stage prompts (+ whole_views & split_audit sub-stages) & locks in zh-CN + en
    const stageTargets = {
      split: [autoSplit.id],
      views: [partViews[0].id],
      clay: [models[0].id],
      uv_coloring: [models[0].id],
      scoring: [scorers[0].id],
    };
    const splitAuditPromptZh = buildStageSessionPrompt({
      stage: 'scoring',
      subStage: 'split_audit',
      appRoot: REPO_ROOT,
      project: proj,
      projectPath: path.join(tmp, 'sample.mgem'),
      projectDir: tmp,
      targetNodeIds: [designs[0].id],
      locale: 'zh-CN',
    });
    assert.ok(splitAuditPromptZh.includes('write-split-audit'));
    assert.ok(splitAuditPromptZh.includes('HALLUCINATED_BASE'));
    assert.ok(!JP_KR_REGEX.test(splitAuditPromptZh));
    models[0].params.stage = 'coloring';
    const mgemPath = path.join(tmp, 'sample.mgem');

    for (const stageId of AGY_STAGE_IDS) {
      const lockInfo = computeLockedNodesForStage(g, stageId, stageTargets[stageId]);
      assert.ok(lockInfo.lockedNodeIds.length >= 1, `Stage ${stageId} must lock relevant nodes`);

      for (const loc of ['zh-CN', 'en']) {
        const prompt = buildStageSessionPrompt({
          stage: stageId,
          appRoot: REPO_ROOT,
          project: proj,
          projectPath: mgemPath,
          projectDir: tmp,
          targetNodeIds: stageTargets[stageId],
          locale: loc,
          scoreResults: stageId === 'scoring'
            ? [{scorerNodeId: scorers[0].id, stage: 'clay', score: 82.4, target_score: 88, passed: false, board_path: ''}]
            : null,
        });
        assert.ok(prompt.length > 100);
        assert.ok(!prompt.includes('mgem-session.mjs'), `${stageId} (${loc}) must NOT reference mgem-session.mjs`);
        assert.ok(!prompt.includes('mcp__'), `${stageId} (${loc}) must NOT reference external MCP tools`);
        assert.ok(!prompt.includes('part_execute_bmesh_script'), `${stageId} (${loc}) must NOT reference external MCP BMesh tools`);
        assert.ok(!JP_KR_REGEX.test(prompt), `${stageId} (${loc}) must have zero JP/KR characters`);
        assert.ok(!PERSONAL_DRIVE_REGEX.test(prompt), `${stageId} (${loc}) must have zero hardcoded drive paths`);

        if (stageId === 'split') {
          assert.ok(prompt.includes('register-auto-split') || prompt.includes('register-designs'));
        } else if (stageId === 'views') {
          assert.ok(prompt.includes('align_views.py') && prompt.includes('register-views'));
        } else if (stageId === 'clay') {
          assert.ok(prompt.includes('blender-ops-cli.mjs') && prompt.includes('run-bmesh'));
        } else if (stageId === 'uv_coloring') {
          assert.ok(prompt.includes('apply-uv-coloring'));
          models[0].params.stage = 'material';
          const matPrompt = buildStageSessionPrompt({
            stage: 'uv_coloring',
            appRoot: REPO_ROOT,
            project: proj,
            projectPath: mgemPath,
            projectDir: tmp,
            targetNodeIds: stageTargets.uv_coloring,
            locale: loc,
          });
          assert.ok(matPrompt.includes('apply-pbr-material'));
          models[0].params.stage = 'coloring';
        } else if (stageId === 'scoring') {
          assert.ok(prompt.includes('write-scoring-audit'));
          assert.ok(!prompt.includes('register-auto-split'));
        }
      }
    }
  } finally {
    await fs.rm(tmp, {recursive: true, force: true}).catch(() => {});
  }
});

test('5 isolated agy CLI sessions persist distinct conversationIds, reuse --conversation per stage, reset cleanly, and stop on abort', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mgem-agy-e2e-'));
  const projectsDir = path.join(tmp, 'projects');
  const settingsFile = path.join(tmp, 'settings.json');
  const sessionFile = path.join(tmp, 'session.json');
  const mockAgyPath = path.join(tmp, 'mock-agy.mjs');
  const logFile = path.join(tmp, 'agy-calls.jsonl');
  await fs.mkdir(projectsDir, {recursive: true});
  await fs.writeFile(mockAgyPath, buildMockAgyCliSource(), 'utf8');

  const prevEnv = {
    MORPHOGEM_AGY_CLI: process.env.MORPHOGEM_AGY_CLI,
    MORPHOGEM_AGY_LOG: process.env.MORPHOGEM_AGY_LOG,
    MORPHOGEM_SETTINGS_FILE: process.env.MORPHOGEM_SETTINGS_FILE,
    BLENDER: process.env.BLENDER,
    MORPHOGEM_NO_BLENDER: process.env.MORPHOGEM_NO_BLENDER,
  };
  process.env.MORPHOGEM_AGY_CLI = mockAgyPath;
  process.env.MORPHOGEM_AGY_LOG = logFile;
  process.env.MORPHOGEM_SETTINGS_FILE = settingsFile;
  process.env.BLENDER = '';
  process.env.MORPHOGEM_NO_BLENDER = '1';

  const srv = await startMorphoGemServer({
    port: 0,
    host: '127.0.0.1',
    sessionOptions: {directory: projectsDir, stateFile: sessionFile},
  });
  const baseHeaders = {host: new URL(srv.url).host};

  const sseAc = new AbortController();
  const sseEvents = [];
  let ssePromise = Promise.resolve();
  try {
    // 1. Capabilities & agy status
    const cap = await (await fetch(`${srv.url}/api/capabilities`, {headers: baseHeaders})).json();
    assert.equal(cap.ok, true);
    assert.equal(cap.version, '2.6.0-beta.1');
    assert.equal(cap.agyCliAvailable, true);
    assert.deepEqual(cap.agyStages, AGY_STAGE_IDS);

    const st = await (await fetch(`${srv.url}/api/agy/status`, {headers: baseHeaders})).json();
    assert.equal(st.ok, true);
    assert.equal(st.installed, true);
    assert.equal(st.authenticated, true);
    assert.ok(st.models.some(m => m.slug === 'gemini-2.5-pro'));

    // 2. Open prepared project on server
    const {proj, files, autoSplit, designs, views, models, scorers} = await setupSamplePipelineProject(tmp);
    autoSplit.data.bomParts = [{partId: 'core', partName: 'Core', surfaceType: 'hard_surface', symmetryX: true, viewCount: 4}];
    autoSplit.data.completedStamp = nodeInputStamp(ensureNodeGraph(proj), autoSplit.id);
    for (const d of designs) {
      d.data.image = await registerGraphDocument(proj, files, `${d.id}.png`, PNG_1X1, d.id);
      d.data.confirmed = true;
    }
    for (const pv of views) {
      // This test exercises conversation routing, not a missing-image production job.
      for (const k of getViewKeysForNode(pv)) {
        pv.data.views[k] = await registerGraphDocument(proj, files, `${pv.id}_${k}.png`, PNG_1X1, `${pv.id}-${k}`);
      }
      pv.data.confirmed = true;
    }
    const mesh = await registerGraphDocument(proj, files, 'mock.fbx', Buffer.from('DUMMY_FBX'), models[0].id);
    models[0].data.candidates = [{...mesh, id: 'c1', resources: []}];
    models[0].data.selectedId = 'c1';
    scorers[0].data.currentScore = 85.5;
    scorers[0].data.evaluatedStage = 'clay';
    scorers[0].data.passed = false;
    const packed = await packProject(proj, files);
    const openRes = await fetch(`${srv.url}/api/session/open`, {
      method: 'POST',
      headers: {...baseHeaders, 'Content-Type': 'application/octet-stream'},
      body: packed.bytes,
    });
    assert.equal(openRes.status, 200);

    // 3. Attach SSE listener to /api/agy/events
    ssePromise = (async () => {
      const sseRes = await fetch(`${srv.url}/api/agy/events`, {headers: baseHeaders, signal: sseAc.signal});
      const reader = sseRes.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      while (true) {
        const {done, value} = await reader.read();
        if (done) break;
        buf += dec.decode(value, {stream: true});
        const parts = buf.split('\n\n');
        buf = parts.pop() || '';
        for (const p of parts) {
          const line = p.split('\n').find(l => l.startsWith('data:'));
          if (line) sseEvents.push(JSON.parse(line.slice(5).trim()));
        }
      }
    })().catch(() => {});

    // 4. Run all 5 stages into separate sessions (MORPHOGEM_NO_BLENDER mocks local rendering).
    const runStage = async (stage, extra = {}) => {
      const r = await fetch(`${srv.url}/api/agy/run-stage`, {
        method: 'POST',
        headers: {...baseHeaders, 'Content-Type': 'application/json'},
        body: JSON.stringify({stage, locale: 'zh-CN', ...extra}),
      });
      const json = await r.json();
      assert.equal(r.status, 200, `Stage ${stage} failed: ${JSON.stringify(json)}`);
      return json;
    };

    const rSplit = await runStage('split');
    const rViews = await runStage('views');
    const rClay = await runStage('clay', {targetNodeIds: [models[0].id]});
    const rUv = await runStage('uv_coloring', {targetNodeIds: [models[0].id]});
    const rScore = await runStage('scoring', {targetNodeIds: [scorers[0].id], userMessage: 'Please review current 85.5% clay score'});

    const convIds = [
      rSplit.session.conversationId,
      rViews.session.conversationId,
      rClay.session.conversationId,
      rUv.session.conversationId,
      rScore.session.conversationId,
    ];
    assert.equal(new Set(convIds).size, 5, `All 5 stages must have distinct conversationIds: ${JSON.stringify(convIds)}`);

    // 5. Follow-up turn on `clay` must reuse ONLY clay's conversationId; `views` must still reuse views' conversationId
    const rClayFollow = await runStage('clay', {userMessage: 'Add edge bevel'});
    assert.equal(rClayFollow.session.conversationId, rClay.session.conversationId);
    assert.equal(rClayFollow.session.turnCount, 2);

    const logLines = (await fs.readFile(logFile, 'utf8')).trim().split(/\r?\n/).map(l => JSON.parse(l));
    assert.equal(logLines[5].convArg, rClay.session.conversationId);

    // 6. Reset only `clay` -> other 4 conversationIds untouched!
    const rstRes = await fetch(`${srv.url}/api/agy/reset-session`, {
      method: 'POST',
      headers: {...baseHeaders, 'Content-Type': 'application/json'},
      body: JSON.stringify({stage: 'clay'}),
    });
    assert.equal(rstRes.status, 200);
    const rstJson = await rstRes.json();
    assert.equal(rstJson.sessions.clay.conversationId, '');
    assert.equal(rstJson.sessions.split.conversationId, rSplit.session.conversationId);
    assert.equal(rstJson.sessions.views.conversationId, rViews.session.conversationId);
    assert.equal(rstJson.sessions.uv_coloring.conversationId, rUv.session.conversationId);
    assert.equal(rstJson.sessions.scoring.conversationId, rScore.session.conversationId);

    // 7. Stop running mock agy process cleanly
    const slowPromise = fetch(`${srv.url}/api/agy/run-stage`, {
      method: 'POST',
      headers: {...baseHeaders, 'Content-Type': 'application/json'},
      body: JSON.stringify({stage: 'split', userMessage: '__SLOW_STOP_TEST__'}),
    });
    await new Promise(r => setTimeout(r, 250));
    const stopRes = await fetch(`${srv.url}/api/agy/stop`, {method: 'POST', headers: baseHeaders});
    assert.equal(stopRes.status, 200);
    const slowRes = await slowPromise;
    assert.equal(slowRes.status, 400);

    sseAc.abort();
    await ssePromise;
    assert.ok(sseEvents.some(e => e.event === 'text-delta'), 'SSE must stream text-delta');
    assert.ok(sseEvents.some(e => e.event === 'tool-step'), 'SSE must stream tool-step');
    assert.ok(sseEvents.some(e => e.event === 'run-complete'), 'SSE must stream run-complete');
  } finally {
    try { sseAc.abort(); } catch {}
    await ssePromise.catch(() => {});
    srv.server.closeAllConnections?.();
    await new Promise(resolve => srv.server.close(() => resolve()));
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await fs.rm(tmp, {recursive: true, force: true}).catch(() => {});
  }
});

test('blender-ops-cli write-scoring-audit & optional real headless Blender lookdev/closed-loop pipeline', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mgem-blops-'));
  try {
    const {proj, files, scorers, models} = await setupSamplePipelineProject(tmp);
    const mgemPath = path.join(tmp, 'ops.mgem');
    await fs.writeFile(mgemPath, (await packProject(proj, files)).bytes);

    // 1. Test write-scoring-audit directly on .mgem
    const auditFile = path.join(tmp, 'audit.json');
    await fs.writeFile(auditFile, JSON.stringify({
      auditSummary: 'Silhouette matches 92%; minor roughness lift needed on trim.',
      passedVerdict: true,
      repairActions: ['Lower roughness to 0.28 on metal trim'],
      recommendedFixPrompt: 'Adjust roughness slider on metal trim shader.',
    }));
    await execFileAsync(process.execPath, [
      BLENDER_OPS_CLI_PATH, 'write-scoring-audit', mgemPath, scorers[0].id, auditFile, '--output', mgemPath,
    ]);
    const afterAudit = await unpackProject(await fs.readFile(mgemPath));
    const auditedSc = getNode(afterAudit.project.nodeGraph, scorers[0].id);
    assert.equal(auditedSc.data.aiAudit?.passedVerdict, true);
    assert.ok(auditedSc.data.aiAudit?.summary.includes('92%'));

    // 2. If host has Blender installed, run REAL headless Blender run-bmesh -> register-blender-stage -> apply-uv-coloring -> apply-pbr-material -> score-blender-node + /api/agy/run-closed-loop!
    const blenderBin = await findBlender().catch(() => null);
    if (blenderBin) {
      const bmeshScript = path.join(tmp, 'make_cube.py');
      const cubeBlend = path.join(tmp, 'cube.blend');
      const cubeFbx = path.join(tmp, 'cube.fbx');
      await fs.writeFile(bmeshScript, `
bm = bmesh.new()
bmesh.ops.create_cube(bm, size=1.0)
mesh = bpy.data.meshes.new("Part_Mesh")
bm.to_mesh(mesh)
bm.free()
obj = bpy.data.objects.new("Part_Core", mesh)
bpy.context.collection.objects.link(obj)
`, 'utf8');

      await execFileAsync(process.execPath, [
        BLENDER_OPS_CLI_PATH, 'run-bmesh',
        '--script', bmeshScript,
        '--blend', cubeBlend,
        '--out-fbx', cubeFbx,
        '--part-id', 'part_core',
        '--clear',
      ]);
      assert.equal(fsSync.existsSync(cubeFbx), true, 'run-bmesh must export real FBX');

      // Populate upstream 4 views for models[0] with real 64x64 RGBA PNGs before projection coloring
      const unpacked = await unpackProject(await fs.readFile(mgemPath));
      const {project: p2, files: f2} = unpacked;
      const g2 = ensureNodeGraph(p2);
      const pv = g2.nodes.filter(n => n.type === 'part_views').find(v => g2.edges.some(e => e.fromNode === v.id && e.toNode === models[0].id))
        || g2.nodes.find(n => n.type === 'part_views');
      for (const k of getViewKeysForNode(pv)) {
        pv.data.views[k] = await registerGraphDocument(p2, f2, `${pv.id}_${k}.png`, PNG_BOX_64, `${pv.id}-${k}`);
        pv.data.views[k].width = 64;
        pv.data.views[k].height = 64;
      }
      pv.data.confirmed = true; // synthetic projection fixture, intentionally manually approved
      await fs.writeFile(mgemPath, (await packProject(p2, f2)).bytes);

      const stageCfg = path.join(tmp, 'stage_cfg.json');
      await fs.writeFile(stageCfg, JSON.stringify({
        input: mgemPath,
        nodes: [{nodeId: models[0].id, stage: 'clay', fbx: cubeFbx}],
      }));
      await execFileAsync(process.execPath, [CLI_PATH, 'register-blender-stage', stageCfg, mgemPath]);

      // Apply UV coloring in real headless Blender 5.2 (tests our PIL-free lookdev_pipeline.py fix!)
      await execFileAsync(process.execPath, [
        BLENDER_OPS_CLI_PATH, 'apply-uv-coloring', mgemPath, models[0].id, path.join(tmp, 'uv_work'),
        '--output', mgemPath, '--tex-size', '512',
      ]);
      const afterColor = await unpackProject(await fs.readFile(mgemPath));
      const colModel = getNode(afterColor.project.nodeGraph, models[0].id);
      assert.ok(colModel.data.candidates.length >= 1);
      assert.ok((colModel.data.candidates[0].resources || []).length >= 1, 'apply-uv-coloring must pack albedo PNG resource');

      // Apply Dual-Scale PBR material in real headless Blender 5.2
      await execFileAsync(process.execPath, [
        BLENDER_OPS_CLI_PATH, 'apply-pbr-material', mgemPath, models[0].id, path.join(tmp, 'mat_work'),
        '--output', mgemPath,
      ]);

      // Run real Blender scorer CLI
      const pairedScorer = afterColor.project.nodeGraph.edges
        .filter(e => e.fromNode === models[0].id)
        .map(e => getNode(afterColor.project.nodeGraph, e.toNode))
        .find(n => n?.type === 'model_scorer') || scorers[0];
      const {stdout: scoreStdout} = await execFileAsync(process.execPath, [
        CLI_PATH, 'score-blender-node', mgemPath, pairedScorer.id, path.join(tmp, 'score_work'), '--output', mgemPath,
      ]);
      const scoreSummary = JSON.parse(scoreStdout.trim());
      assert.ok(typeof scoreSummary.score === 'number' && Number.isFinite(scoreSummary.score));

      // Verify /api/agy/run-closed-loop forces brand-new distinct conversationIds on EVERY modeling & scoring iteration!
      const mockAgyPath = path.join(tmp, 'mock-agy.mjs');
      await fs.writeFile(mockAgyPath, buildMockAgyCliSource(), 'utf8');
      const loopProjectsDir = path.join(tmp, 'loop_projects');
      await fs.mkdir(loopProjectsDir, {recursive: true});
      const prevAgy = process.env.MORPHOGEM_AGY_CLI;
      const prevNoBl = process.env.MORPHOGEM_NO_BLENDER;
      const prevSettings = process.env.MORPHOGEM_SETTINGS_FILE;
      process.env.MORPHOGEM_AGY_CLI = mockAgyPath;
      process.env.MORPHOGEM_SETTINGS_FILE = path.join(tmp, 'loop_settings.json');
      delete process.env.MORPHOGEM_NO_BLENDER;
      const srv = await startMorphoGemServer({
        port: 0,
        host: '127.0.0.1',
        sessionOptions: {directory: loopProjectsDir, stateFile: path.join(tmp, 'loop_session.json')},
      });
      const hdr = {host: new URL(srv.url).host};
      try {
        // Reset models[0].params.stage back to clay and raise threshold to 99 so loop executes 2 fresh iterations
        const curU = await unpackProject(await fs.readFile(mgemPath));
        getNode(curU.project.nodeGraph, models[0].id).params.stage = 'clay';
        const curSc = getNode(curU.project.nodeGraph, pairedScorer.id);
        curSc.params.usePerStageThresholds = true;
        curSc.params.clayThreshold = 99;
        curSc.params.targetScore = 99;
        curSc.data.passed = false;
        const openBytes = (await packProject(curU.project, curU.files)).bytes;
        await fetch(`${srv.url}/api/session/open`, {
          method: 'POST',
          headers: {...hdr, 'Content-Type': 'application/octet-stream'},
          body: openBytes,
        });
        const loopRes = await fetch(`${srv.url}/api/agy/run-closed-loop`, {
          method: 'POST',
          headers: {...hdr, 'Content-Type': 'application/json'},
          body: JSON.stringify({targetNodeId: models[0].id, locale: 'zh-CN', maxIterations: 2}),
        });
        const loopJson = await loopRes.json();
        assert.equal(loopRes.status, 200, `Closed loop failed: ${JSON.stringify(loopJson)}`);
        assert.equal(loopJson.ok, true);
        assert.ok(Array.isArray(loopJson.history) && loopJson.history.length >= 1);
        if (scoreSummary.score < 99) {
          assert.equal(loopJson.iterations, 2, 'Below-threshold score (99%) must trigger iteration 2');
          assert.equal(loopJson.history.length, 2);
          const convs = loopJson.history.flatMap(h => [h.workConvId, h.scoreConvId]).filter(Boolean);
          assert.equal(convs.length, 4);
          assert.equal(new Set(convs).size, 4, `Every modeling & scoring iteration MUST use a brand-new conversationId: ${convs}`);
        } else {
          assert.notEqual(loopJson.history[0].workConvId, loopJson.history[0].scoreConvId);
        }
      } finally {
        srv.server.closeAllConnections?.();
        await new Promise(resolve => srv.server.close(() => resolve()));
        if (prevAgy === undefined) delete process.env.MORPHOGEM_AGY_CLI;
        else process.env.MORPHOGEM_AGY_CLI = prevAgy;
        if (prevNoBl === undefined) delete process.env.MORPHOGEM_NO_BLENDER;
        else process.env.MORPHOGEM_NO_BLENDER = prevNoBl;
        if (prevSettings === undefined) delete process.env.MORPHOGEM_SETTINGS_FILE;
        else process.env.MORPHOGEM_SETTINGS_FILE = prevSettings;
      }
    }
  } finally {
    await fs.rm(tmp, {recursive: true, force: true}).catch(() => {});
  }
});

test('Master Orchestrator prompt + real agy-dispatch-cli.mjs dispatches isolated workers without 409 deadlock', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mgem-agy-master-'));
  const projectsDir = path.join(tmp, 'projects');
  const settingsFile = path.join(tmp, 'settings.json');
  const sessionFile = path.join(tmp, 'session.json');
  const mockAgyPath = path.join(tmp, 'mock-agy.mjs');
  const logFile = path.join(tmp, 'master-calls.jsonl');
  await fs.mkdir(projectsDir, {recursive: true});

  const masterMockSource = `
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

const execFileAsync = promisify(execFile);
const args = process.argv.slice(2);
const logFile = process.env.MORPHOGEM_AGY_LOG || '';

if (args.includes('--version')) { console.log('agy 2.6.0-mock'); process.exit(0); }
if (args[0] === 'login' && args.includes('--status')) { console.log('Authenticated as mock@morphogem.local'); process.exit(0); }
if (args[0] === 'models') { console.log('gemini-2.5-pro\\tGemini 2.5 Pro'); process.exit(0); }

let rawIn = '';
for await (const chunk of process.stdin) rawIn += chunk.toString('utf8');
let promptText = rawIn;
try {
  const firstLine = rawIn.split(/\\r?\\n/).find(l => l.trim());
  const parsed = JSON.parse(firstLine || '{}');
  if (parsed?.message?.content) promptText = parsed.message.content;
} catch {}

const convIdx = args.indexOf('--conversation');
const convArg = convIdx >= 0 ? (args[convIdx + 1] || '') : '';
let seq = 1;
const seqFile = logFile ? logFile + '.seq' : '';
if (seqFile) {
  try { seq = Number(fsSync.readFileSync(seqFile, 'utf8')) + 1; } catch {}
  fsSync.writeFileSync(seqFile, String(seq), 'utf8');
}
const isMaster = promptText.includes('Master Studio AI Orchestrator') || promptText.includes('MorphoGem 主控会话调度官');
const roleTag = isMaster ? 'master' : 'worker';
const convId = convArg || (roleTag + '-conv-' + seq + '-' + Math.random().toString(36).slice(2, 6));

if (logFile) {
  await fs.appendFile(logFile, JSON.stringify({roleTag, convArg, convId, origin: process.env.MORPHOGEM_ORIGIN || ''}) + '\\n', 'utf8');
}

process.stdout.write(JSON.stringify({event: 'init', conversation_id: convId}) + '\\n');

if (isMaster && !promptText.includes('__SKIP_DISPATCH__')) {
  const dispatchCli = ${JSON.stringify(DISPATCH_CLI_PATH)};
  const rSplit = await execFileAsync(process.execPath, [dispatchCli, 'dispatch', '--stage', 'split', '--task', 'Plan character split']);
  const rViews = await execFileAsync(process.execPath, [dispatchCli, 'dispatch', '--stage', 'views', '--task', 'Render orthographic views']);
  process.stdout.write(JSON.stringify({
    event: 'step_update',
    step_update: {step_index: 1, step_type: 'tool', tool_name: 'agy_dispatch', state: 'DONE', duration_seconds: 0.25}
  }) + '\\n');
  const summaryMsg = 'Master dispatched split & views: ' + JSON.parse(rSplit.stdout).dispatchId + ' / ' + JSON.parse(rViews.stdout).dispatchId;
  process.stdout.write(JSON.stringify({
    event: 'result',
    result: {conversation_id: convId, status: 'SUCCESS', response: summaryMsg, usage: {total_tokens: 200}}
  }) + '\\n');
  process.exit(0);
}

process.stdout.write(JSON.stringify({
  event: 'result',
  result: {conversation_id: convId, status: 'SUCCESS', response: roleTag + ' finished turn ' + convId, usage: {total_tokens: 90}}
}) + '\\n');
`;
  await fs.writeFile(mockAgyPath, masterMockSource, 'utf8');

  const prevEnv = {
    MORPHOGEM_AGY_CLI: process.env.MORPHOGEM_AGY_CLI,
    MORPHOGEM_AGY_LOG: process.env.MORPHOGEM_AGY_LOG,
    MORPHOGEM_SETTINGS_FILE: process.env.MORPHOGEM_SETTINGS_FILE,
    BLENDER: process.env.BLENDER,
    MORPHOGEM_NO_BLENDER: process.env.MORPHOGEM_NO_BLENDER,
  };
  process.env.MORPHOGEM_AGY_CLI = mockAgyPath;
  process.env.MORPHOGEM_AGY_LOG = logFile;
  process.env.MORPHOGEM_SETTINGS_FILE = settingsFile;
  process.env.BLENDER = '';
  process.env.MORPHOGEM_NO_BLENDER = '1';

  const srv = await startMorphoGemServer({
    port: 0,
    host: '127.0.0.1',
    sessionOptions: {directory: projectsDir, stateFile: sessionFile},
  });
  const baseHeaders = {host: new URL(srv.url).host};

  const sseAc = new AbortController();
  const sseEvents = [];
  let ssePromise = Promise.resolve();
  try {
    assert.equal(AGY_MASTER_SESSION_META.id, 'master');
    const {proj, files, autoSplit, designs, views} = await setupSamplePipelineProject(tmp);
    const bal = views.find(n => n.type === 'balance_views');
    const summary0 = buildGraphStatusSummary(proj);
    assert.equal(summary0.nextStage, 'views');
    assert.equal(summary0.nextSubStage, 'whole_views');

    // Complete & confirm upstream whole-model 6-views so pipeline enters `split`
    for (const k of getViewKeysForNode(bal)) {
      bal.data.views[k] = await registerGraphDocument(proj, files, `${bal.id}_${k}.png`, PNG_1X1, `${bal.id}-${k}`);
    }
    bal.data.completedStamp = nodeInputStamp(ensureNodeGraph(proj), bal.id);
    bal.data.confirmed = true;
    const summary = buildGraphStatusSummary(proj);
    assert.equal(summary.nextStage, 'split');

    for (const loc of ['zh-CN', 'en']) {
      const mp = buildMasterSessionPrompt({
        appRoot: REPO_ROOT,
        project: proj,
        projectPath: path.join(tmp, 'sample.mgem'),
        projectDir: tmp,
        serverOrigin: srv.url,
        intentStage: 'split',
        targetNodeIds: [autoSplit.id],
        locale: loc,
      });
      assert.ok(mp.includes('agy-dispatch-cli.mjs'));
      assert.ok(mp.includes(srv.url));
      assert.ok(!mp.includes('mgem-session.mjs'));
      assert.ok(!mp.includes('mcp__'));
      assert.ok(!JP_KR_REGEX.test(mp));
      assert.ok(!PERSONAL_DRIVE_REGEX.test(mp));
    }

    autoSplit.data.bomParts = [{partId: 'head', partName: 'Head', surfaceType: 'organic', symmetryX: true, viewCount: 4}];
    autoSplit.data.completedStamp = nodeInputStamp(ensureNodeGraph(proj), autoSplit.id);
    for (const d of designs) {
      d.data.image = await registerGraphDocument(proj, files, `${d.id}.png`, PNG_1X1, d.id);
      d.data.confirmed = true;
    }
    for (const pv of views) {
      for (const k of getViewKeysForNode(pv)) {
        pv.data.views[k] = await registerGraphDocument(proj, files, `${pv.id}_${k}.png`, PNG_1X1, `${pv.id}-${k}`);
      }
    }
    const packed = await packProject(proj, files);
    const openRes = await fetch(`${srv.url}/api/session/open`, {
      method: 'POST',
      headers: {...baseHeaders, 'Content-Type': 'application/octet-stream'},
      body: packed.bytes,
    });
    assert.equal(openRes.status, 200);

    // Check agy-dispatch-cli status command
    const {stdout: statusOut} = await execFileAsync(process.execPath, [DISPATCH_CLI_PATH, 'status', '--origin', srv.url]);
    const statusJson = JSON.parse(statusOut);
    assert.equal(statusJson.ok, true);
    assert.ok(statusJson.summary?.projectName);

    // Connect SSE to record dispatch + master completion events
    ssePromise = (async () => {
      const sseRes = await fetch(`${srv.url}/api/agy/events`, {headers: baseHeaders, signal: sseAc.signal});
      const reader = sseRes.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      while (true) {
        const {done, value} = await reader.read();
        if (done) break;
        buf += dec.decode(value, {stream: true});
        const parts = buf.split('\n\n');
        buf = parts.pop() || '';
        for (const p of parts) {
          const line = p.split('\n').find(l => l.startsWith('data:'));
          if (line) sseEvents.push(JSON.parse(line.slice(5).trim()));
        }
      }
    })().catch(() => {});

    // Run Master Session -> which spawns real agy-dispatch-cli -> /api/agy/dispatch -> isolated workers!
    const mRes = await fetch(`${srv.url}/api/agy/master/run`, {
      method: 'POST',
      headers: {...baseHeaders, 'Content-Type': 'application/json'},
      body: JSON.stringify({userMessage: 'Split the character and make views', locale: 'en'}),
    });
    const mJson = await mRes.json();
    assert.equal(mRes.status, 200, `Master run failed: ${JSON.stringify(mJson)}`);
    assert.equal(mJson.stage, 'master');
    assert.ok(mJson.session.conversationId.startsWith('master-conv-'));

    const snap = await (await fetch(`${srv.url}/api/agy/sessions`, {headers: baseHeaders})).json();
    assert.equal(snap.architecture, 'master-dispatch');
    assert.equal(snap.dispatches.length, 2);
    assert.equal(snap.dispatches[0].stage, 'split');
    assert.equal(snap.dispatches[0].dispatchedBy, 'master');
    assert.equal(snap.dispatches[0].freshSession, true);
    assert.ok(Array.isArray(snap.dispatches[0].logs) && snap.dispatches[0].logs.length > 0);
    assert.equal(snap.dispatches[0].status, 'completed');
    assert.equal(snap.dispatches[1].stage, 'views');
    assert.equal(snap.dispatches[1].status, 'completed');

    const threeConvs = [
      snap.master.conversationId,
      snap.sessions.split.conversationId,
      snap.sessions.views.conversationId,
    ];
    assert.equal(new Set(threeConvs).size, 3, `Master + split + views MUST have 3 distinct conversationIds: ${threeConvs}`);
    assert.ok(snap.master.logs.some(e => e.kind === 'user'));
    assert.equal(snap.master.logs.filter(e => e.kind === 'dispatch' && e.status === 'completed').length, 2);

    // Master follow-up turn reuses master.conversationId cleanly
    const mFollow = await (await fetch(`${srv.url}/api/agy/master/run`, {
      method: 'POST',
      headers: {...baseHeaders, 'Content-Type': 'application/json'},
      body: JSON.stringify({userMessage: '__SKIP_DISPATCH__ Summarize current assets', locale: 'en'}),
    })).json();
    assert.equal(mFollow.session.conversationId, snap.master.conversationId);
    assert.equal(mFollow.session.turnCount, 2);

    // Reset master clears only master + dispatch cards without clearing worker sessions
    const rstMaster = await (await fetch(`${srv.url}/api/agy/reset-session`, {
      method: 'POST',
      headers: {...baseHeaders, 'Content-Type': 'application/json'},
      body: JSON.stringify({stage: 'master'}),
    })).json();
    assert.equal(rstMaster.master.conversationId, '');
    assert.equal(rstMaster.sessions.split.conversationId, snap.sessions.split.conversationId);

    sseAc.abort();
    await ssePromise;
    assert.ok(sseEvents.some(e => e.event === 'dispatch-start' && e.stage === 'split'));
    assert.ok(sseEvents.some(e => e.event === 'dispatch-complete' && e.stage === 'views'));
    assert.ok(sseEvents.some(e => e.event === 'run-complete' && e.stage === 'master'));
  } finally {
    try { sseAc.abort(); } catch {}
    await ssePromise.catch(() => {});
    srv.server.closeAllConnections?.();
    await new Promise(resolve => srv.server.close(() => resolve()));
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await fs.rm(tmp, {recursive: true, force: true}).catch(() => {});
  }
});

test('Master Goal Mode iterates with Ground-Truth Guard, injects disk build script/audit, and starts brand-new modeling & scoring worker sessions per iteration', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mgem-agy-goal-'));
  const projectsDir = path.join(tmp, 'projects');
  const settingsFile = path.join(tmp, 'settings.json');
  const sessionFile = path.join(tmp, 'session.json');
  const mockAgyPath = path.join(tmp, 'mock-agy.mjs');
  const logFile = path.join(tmp, 'goal-calls.jsonl');
  await fs.mkdir(projectsDir, {recursive: true});

  const {proj, files, autoSplit, designs, views, models, scorers} = await setupSamplePipelineProject(tmp);
  const g = ensureNodeGraph(proj);
  autoSplit.data.bomParts = [{partId: 'armor', partName: 'Armor', surfaceType: 'hard_surface', symmetryX: true, viewCount: 4}];
  autoSplit.data.completedStamp = nodeInputStamp(g, autoSplit.id);
  for (const d of designs) {
    d.data.image = await registerGraphDocument(proj, files, `${d.id}.png`, PNG_1X1, d.id);
    d.data.confirmed = true;
  }
  for (const pv of views) {
    for (const k of getViewKeysForNode(pv)) {
      pv.data.views[k] = await registerGraphDocument(proj, files, `${pv.id}_${k}.png`, PNG_1X1, `${pv.id}-${k}`);
    }
  }
  const targetModel = models[0];
  const pairedScorer = g.edges
    .filter(e => e.fromNode === targetModel.id)
    .map(e => getNode(g, e.toNode))
    .find(n => n?.type === 'model_scorer') || scorers[0];
  targetModel.params.stage = 'clay';
  const fbxDoc = await registerGraphDocument(proj, files, `${targetModel.id}_clay.fbx`, Buffer.from('DUMMY_FBX_V1'), targetModel.id);
  targetModel.data.candidates = [{...fbxDoc, id: 'cand1', stage: 'clay', resources: []}];
  targetModel.data.selectedId = 'cand1';
  pairedScorer.params.usePerStageThresholds = true;
  pairedScorer.params.clayThreshold = 88;
  pairedScorer.params.targetScore = 88;
  pairedScorer.data.currentScore = null;
  pairedScorer.data.passed = false;

  const packed = await packProject(proj, files);

  const mgemPkgHref = new URL('../public/mgem-project.mjs', import.meta.url).href;
  const ngPkgHref = new URL('../public/node-graph.mjs', import.meta.url).href;

  const goalMockSource = `
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {unpackProject, packProject} from ${JSON.stringify(mgemPkgHref)};
import {getNode} from ${JSON.stringify(ngPkgHref)};

const execFileAsync = promisify(execFile);
const args = process.argv.slice(2);
const logFile = process.env.MORPHOGEM_AGY_LOG || '';

if (args.includes('--version')) { console.log('agy 2.6.0-mock'); process.exit(0); }
if (args[0] === 'login' && args.includes('--status')) { console.log('Authenticated as mock@morphogem.local'); process.exit(0); }
if (args[0] === 'models') { console.log('gemini-2.5-pro\\tGemini 2.5 Pro'); process.exit(0); }

let rawIn = '';
for await (const chunk of process.stdin) rawIn += chunk.toString('utf8');
let promptText = rawIn;
try {
  const firstLine = rawIn.split(/\\r?\\n/).find(l => l.trim());
  const parsed = JSON.parse(firstLine || '{}');
  if (parsed?.message?.content) promptText = parsed.message.content;
} catch {}

const convIdx = args.indexOf('--conversation');
const convArg = convIdx >= 0 ? (args[convIdx + 1] || '') : '';
const stateFile = logFile ? logFile + '.state.json' : '';
let state = {seq: 0, masterCalls: 0, clayCalls: 0, scoringCalls: 0};
if (stateFile) {
  try { state = JSON.parse(fsSync.readFileSync(stateFile, 'utf8')); } catch {}
}
state.seq += 1;

const firstHeaderLine = promptText.split(/\\r?\\n/).find(l => l.trim().startsWith('#')) || '';
const isMaster = firstHeaderLine.includes('Master Studio AI Orchestrator') || firstHeaderLine.includes('主控会话调度官');
const role = isMaster
  ? 'master'
  : (firstHeaderLine.includes('Session 5/5') || firstHeaderLine.includes('独立会话 [5/5]'))
    ? 'scoring'
    : 'clay';

if (isMaster) state.masterCalls += 1;
else if (role === 'clay') state.clayCalls += 1;
else state.scoringCalls += 1;
if (stateFile) fsSync.writeFileSync(stateFile, JSON.stringify(state), 'utf8');

const convId = convArg || (role + '-conv-' + state.seq + '-' + Math.random().toString(36).slice(2, 6));
const targetModelId = process.env.MORPHOGEM_TEST_MODEL_ID;
const targetScorerId = process.env.MORPHOGEM_TEST_SCORER_ID;
const mgemPath = process.env.MORPHOGEM_TEST_MGEM;

if (logFile) {
  await fs.appendFile(logFile, JSON.stringify({
    role,
    seq: state.seq,
    masterCalls: state.masterCalls,
    clayCalls: state.clayCalls,
    scoringCalls: state.scoringCalls,
    convArg,
    convId,
    hasBuildScriptHint: promptText.includes(targetModelId + '_clay_build.py'),
    hasBoardHint: promptText.includes('board_round1.png'),
    hasThreshold88: promptText.includes('88%'),
    hasRepairAction: promptText.includes('Widen shoulder guard +6%'),
    hasGroundTruthWarning: promptText.includes('Scorer threshold not yet met') || promptText.includes('76.5'),
  }) + '\\n', 'utf8');
}

process.stdout.write(JSON.stringify({event: 'init', conversation_id: convId}) + '\\n');

if (isMaster && promptText.includes('__WAITING_USER_TEST__')) {
  process.stdout.write(JSON.stringify({
    event: 'result',
    result: {
      conversation_id: convId,
      status: 'SUCCESS',
      response: 'Waiting for user to confirm split parts in canvas.\\n' + ${JSON.stringify(GOAL_WAITING_USER_MARKER)},
      usage: {total_tokens: 55},
    },
  }) + '\\n');
  process.exit(0);
}

if (isMaster) {
  const dispatchCli = ${JSON.stringify(DISPATCH_CLI_PATH)};
  await execFileAsync(process.execPath, [
    dispatchCli, 'dispatch', '--stage', 'clay', '--targets', targetModelId,
    '--task', state.masterCalls === 1 ? 'Build white mesh pass 1' : 'Patch shoulder guard +6%',
  ]);
  await execFileAsync(process.execPath, [
    dispatchCli, 'dispatch', '--stage', 'scoring', '--targets', targetScorerId,
    '--task', 'Audit white mesh score round ' + state.masterCalls,
  ]);
  // Intentionally emit GOAL_COMPLETE on Round 1 too -> Server Ground-Truth Guard MUST reject it when score < 88%!
  const msg = 'Round ' + state.masterCalls + ' finished.\\n' + ${JSON.stringify(GOAL_COMPLETE_MARKER)};
  process.stdout.write(JSON.stringify({
    event: 'result',
    result: {conversation_id: convId, status: 'SUCCESS', response: msg, usage: {total_tokens: 180}},
  }) + '\\n');
  process.exit(0);
}

if (role === 'clay') {
  const workDir = path.join(path.dirname(mgemPath), 'work');
  await fs.mkdir(workDir, {recursive: true});
  await fs.writeFile(path.join(workDir, targetModelId + '_clay_build.py'), '# pass ' + state.clayCalls + '\\n', 'utf8');
  process.stdout.write(JSON.stringify({
    event: 'step_update',
    step_update: {step_index: 1, step_type: 'tool', tool_name: 'run_bmesh', state: 'DONE', duration_seconds: 0.12},
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    event: 'result',
    result: {conversation_id: convId, status: 'SUCCESS', response: 'Built clay pass ' + state.clayCalls, usage: {total_tokens: 95}},
  }) + '\\n');
  process.exit(0);
}

// scoring role updates .mgem disk score deterministically: Round 1 = 76.5% (FAIL), Round 2 = 91.8% (PASS)
const unpacked = await unpackProject(await fs.readFile(mgemPath));
const scNode = getNode(unpacked.project.nodeGraph, targetScorerId);
const scoreVal = state.scoringCalls === 1 ? 76.5 : 91.8;
const passedVal = state.scoringCalls >= 2;
scNode.data.evaluatedStage = 'clay';
scNode.data.currentScore = scoreVal;
scNode.data.targetUsed = 88;
scNode.data.passed = passedVal;
scNode.data.aiAudit = passedVal
  ? {summary: 'Silhouette and bevels passed >=88%', passedVerdict: true, repairActions: [], recommendedFixPrompt: ''}
  : {summary: 'Shoulder guard narrow by 6%', passedVerdict: false, repairActions: ['Widen shoulder guard +6% along X'], recommendedFixPrompt: 'Widen shoulder guard +6%'};
const scDir = path.join(path.dirname(mgemPath), 'work', 'score_' + targetScorerId);
await fs.mkdir(scDir, {recursive: true});
await fs.writeFile(path.join(scDir, 'board_round1.png'), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
const repacked = await packProject(unpacked.project, unpacked.files);
await fs.writeFile(mgemPath, Buffer.from(repacked.bytes));

process.stdout.write(JSON.stringify({
  event: 'result',
  result: {conversation_id: convId, status: 'SUCCESS', response: 'Scored ' + scoreVal + '% (passed=' + passedVal + ')', usage: {total_tokens: 80}},
}) + '\\n');
`;
  await fs.writeFile(mockAgyPath, goalMockSource, 'utf8');

  const srv = await startMorphoGemServer({
    port: 0,
    host: '127.0.0.1',
    sessionOptions: {directory: projectsDir, stateFile: sessionFile},
  });
  const baseHeaders = {host: new URL(srv.url).host};
  const openRes = await fetch(`${srv.url}/api/session/open`, {
    method: 'POST',
    headers: {...baseHeaders, 'Content-Type': 'application/octet-stream'},
    body: packed.bytes,
  });
  assert.equal(openRes.status, 200);
  const openedSess = await (await fetch(`${srv.url}/api/session`, {headers: baseHeaders})).json();
  const activeMgemPath = openedSess.active.path;

  const prevEnv = {
    MORPHOGEM_AGY_CLI: process.env.MORPHOGEM_AGY_CLI,
    MORPHOGEM_AGY_LOG: process.env.MORPHOGEM_AGY_LOG,
    MORPHOGEM_SETTINGS_FILE: process.env.MORPHOGEM_SETTINGS_FILE,
    BLENDER: process.env.BLENDER,
    MORPHOGEM_NO_BLENDER: process.env.MORPHOGEM_NO_BLENDER,
    MORPHOGEM_TEST_MGEM: process.env.MORPHOGEM_TEST_MGEM,
    MORPHOGEM_TEST_MODEL_ID: process.env.MORPHOGEM_TEST_MODEL_ID,
    MORPHOGEM_TEST_SCORER_ID: process.env.MORPHOGEM_TEST_SCORER_ID,
  };
  process.env.MORPHOGEM_AGY_CLI = mockAgyPath;
  process.env.MORPHOGEM_AGY_LOG = logFile;
  process.env.MORPHOGEM_SETTINGS_FILE = settingsFile;
  process.env.BLENDER = '';
  process.env.MORPHOGEM_NO_BLENDER = '1';
  process.env.MORPHOGEM_TEST_MGEM = activeMgemPath;
  process.env.MORPHOGEM_TEST_MODEL_ID = targetModel.id;
  process.env.MORPHOGEM_TEST_SCORER_ID = pairedScorer.id;

  const sseAc = new AbortController();
  const sseEvents = [];
  let ssePromise = Promise.resolve();
  try {
    ssePromise = (async () => {
      const sseRes = await fetch(`${srv.url}/api/agy/events`, {headers: baseHeaders, signal: sseAc.signal});
      const reader = sseRes.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      while (true) {
        const {done, value} = await reader.read();
        if (done) break;
        buf += dec.decode(value, {stream: true});
        const parts = buf.split('\n\n');
        buf = parts.pop() || '';
        for (const p of parts) {
          const line = p.split('\n').find(l => l.startsWith('data:'));
          if (line) sseEvents.push(JSON.parse(line.slice(5).trim()));
        }
      }
    })().catch(() => {});

    // 1. Run Master Goal Mode -> Round 1 premature GOAL_COMPLETE rejected -> Round 2 passes 91.8% >= 88%
    const gRes = await fetch(`${srv.url}/api/agy/master/run`, {
      method: 'POST',
      headers: {...baseHeaders, 'Content-Type': 'application/json'},
      body: JSON.stringify({
        intentStage: 'clay',
        targetNodeIds: [targetModel.id],
        userMessage: 'Build white clay mesh until threshold 88% passes',
        locale: 'en',
        goalMode: true,
        maxGoalRounds: 5,
        freshWorkers: true,
      }),
    });
    const gJson = await gRes.json();
    assert.equal(gRes.status, 200, `Goal Mode failed: ${JSON.stringify(gJson)}`);
    assert.equal(gJson.goalMode, true);
    assert.equal(gJson.goalRoundsRan, 2, 'Ground-Truth Guard must reject Round 1 premature completion and finish on Round 2');
    assert.equal(gJson.goalStatus, 'completed');

    const callLog = (await fs.readFile(logFile, 'utf8')).trim().split(/\r?\n/).map(l => JSON.parse(l));
    const masterCalls = callLog.filter(c => c.role === 'master');
    const clayCalls = callLog.filter(c => c.role === 'clay');
    const scoringCalls = callLog.filter(c => c.role === 'scoring');

    assert.equal(masterCalls.length, 2);
    assert.equal(masterCalls[0].convArg, '', 'Master starts fresh initially');
    assert.equal(masterCalls[1].convArg, masterCalls[0].convId, 'Master keeps continuous conversationId across Goal rounds');
    assert.equal(masterCalls[1].hasGroundTruthWarning, true, 'Round 2 Master prompt must contain Ground-Truth Guard score gap feedback');

    assert.equal(clayCalls.length, 2);
    assert.equal(scoringCalls.length, 2);
    for (const wc of [...clayCalls, ...scoringCalls]) {
      assert.equal(wc.convArg, '', `Worker ${wc.role} seq=${wc.seq} MUST NOT receive --conversation (zero stale history!)`);
    }
    const allWorkerConvs = [...clayCalls, ...scoringCalls].map(w => w.convId);
    assert.equal(
      new Set([masterCalls[0].convId, ...allWorkerConvs]).size,
      5,
      `Master + clay#1 + scoring#1 + clay#2 + scoring#2 must ALL have 5 distinct conversationIds: ${allWorkerConvs}`
    );

    assert.equal(clayCalls[1].hasBuildScriptHint, true, 'Round 2 fresh clay worker must receive existing work/<id>_clay_build.py path');
    assert.equal(clayCalls[1].hasBoardHint, true, 'Round 2 fresh clay worker must receive Round 1 audit board PNG path');
    assert.equal(clayCalls[1].hasThreshold88, true, 'Fresh clay worker must see exact 88% threshold');
    assert.equal(clayCalls[1].hasRepairAction, true, 'Round 2 fresh clay worker must see Round 1 repairActions');

    // Verify per-dispatch archived logs & freshSession metadata
    const snap = await (await fetch(`${srv.url}/api/agy/sessions`, {headers: baseHeaders})).json();
    assert.equal(snap.dispatches.length, 4);
    assert.deepEqual(snap.dispatches.map(d => [d.stage, d.goalRound, d.freshSession]), [
      ['clay', 1, true],
      ['scoring', 1, true],
      ['clay', 2, true],
      ['scoring', 2, true],
    ]);
    for (const d of snap.dispatches) {
      assert.ok(Array.isArray(d.logs) && d.logs.length > 0, `Dispatch ${d.id} must archive per-dispatch logs`);
      assert.ok(typeof d.durationMs === 'number' && d.durationMs >= 0);
    }

    // 2. Verify GOAL_WAITING_USER_MARKER pauses cleanly in Round 1
    const wRes = await fetch(`${srv.url}/api/agy/master/run`, {
      method: 'POST',
      headers: {...baseHeaders, 'Content-Type': 'application/json'},
      body: JSON.stringify({
        userMessage: '__WAITING_USER_TEST__',
        locale: 'en',
        goalMode: true,
        maxGoalRounds: 5,
        freshWorkers: true,
      }),
    });
    const wJson = await wRes.json();
    assert.equal(wRes.status, 200);
    assert.equal(wJson.goalRoundsRan, 1);
    assert.equal(wJson.goalStatus, 'waiting_user');

    sseAc.abort();
    await ssePromise;
    assert.ok(sseEvents.some(e => e.event === 'goal-round' && e.round === 2 && e.goalStatus === 'completed'));
  } finally {
    try { sseAc.abort(); } catch {}
    await ssePromise.catch(() => {});
    srv.server.closeAllConnections?.();
    await new Promise(resolve => srv.server.close(() => resolve()));
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await fs.rm(tmp, {recursive: true, force: true}).catch(() => {});
  }
});

test('score_stage_cli.py UTF-8 JSON output preserves non-ASCII Chinese project paths without GBK corruption', async () => {
  const pyBin = await findVisionPython().catch(() => null);
  if (!pyBin) return;

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mgem-zhpath-'));
  try {
    const zhDir = path.join(tmp, '新角色_编码测试_aa302438', 'work', 'score_model_scorer_ff4b3463', 'render_clay');
    const refDir = path.join(tmp, '新角色_编码测试_aa302438', 'refs');
    await fs.mkdir(zhDir, {recursive: true});
    await fs.mkdir(refDir, {recursive: true});

    const views = ['front', 'left', 'right', 'back'];
    const refMap = {};
    const renMap = {};
    for (const v of views) {
      const rp = path.join(refDir, `ref_${v}.png`);
      const np = path.join(zhDir, `render_${v}.png`);
      await fs.writeFile(rp, PNG_BOX_64);
      await fs.writeFile(np, PNG_BOX_64);
      refMap[v] = rp;
      renMap[v] = np;
    }
    const refJson = path.join(zhDir, 'refs.json');
    const renJson = path.join(zhDir, 'renders.json');
    await fs.writeFile(refJson, JSON.stringify(refMap, null, 2), 'utf8');
    await fs.writeFile(renJson, JSON.stringify(renMap, null, 2), 'utf8');

    const scoreCli = path.join(REPO_ROOT, 'atomic_blender_mcp', 'score_stage_cli.py');
    // Explicitly strip PYTHONUTF8 / PYTHONIOENCODING to prove ensure_ascii=True + reconfigure works on default Windows codepages!
    const cleanEnv = {...process.env};
    delete cleanEnv.PYTHONUTF8;
    delete cleanEnv.PYTHONIOENCODING;
    const {stdout} = await execFileAsync(
      pyBin,
      [
        scoreCli,
        '--stage', 'clay',
        '--part-name', '后方通讯铁塔与卫星天线组',
        '--target-score', '90',
        '--ref-json', refJson,
        '--render-json', renJson,
        '--out-dir', zhDir,
      ],
      {env: cleanEnv, windowsHide: true}
    );
    const parsed = JSON.parse(stdout.trim().split(/\r?\n/).filter(l => l.trim().startsWith('{')).pop());
    assert.equal(parsed.ok, true);
    assert.ok(parsed.board_path.includes('新角色_编码测试_aa302438'), `Expected intact Chinese folder in board_path, got: ${parsed.board_path}`);
    assert.equal(fsSync.existsSync(parsed.board_path), true, 'Audit board PNG must be readable at returned board_path');
    const pngBytes = await fs.readFile(parsed.board_path);
    assert.ok(pngBytes.length > 200);
  } finally {
    await fs.rm(tmp, {recursive: true, force: true}).catch(() => {});
  }
});

test('Master vs Worker vs Per-Stage model and effort routing persists cleanly and passes distinct CLI --model / --effort flags', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mgem-agy-models-'));
  const projectsDir = path.join(tmp, 'projects');
  const settingsFile = path.join(tmp, 'settings.json');
  const sessionFile = path.join(tmp, 'session.json');
  const mockAgyPath = path.join(tmp, 'mock-agy.mjs');
  const logFile = path.join(tmp, 'model-routing.jsonl');
  await fs.mkdir(projectsDir, {recursive: true});

  const modelMockSource = `
import fs from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

const execFileAsync = promisify(execFile);
const args = process.argv.slice(2);
const logFile = process.env.MORPHOGEM_AGY_LOG || '';

if (args.includes('--version')) { console.log('agy 2.6.0-mock'); process.exit(0); }
if (args[0] === 'login' && args.includes('--status')) { console.log('Authenticated as mock@morphogem.local'); process.exit(0); }
if (args[0] === 'models') {
  console.log('gemini-2.5-pro\\tGemini 2.5 Pro');
  console.log('gemini-2.5-flash\\tGemini 2.5 Flash');
  console.log('claude-sonnet-4\\tClaude Sonnet 4');
  process.exit(0);
}

const getOpt = flag => {
  const i = args.indexOf(flag);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : '';
};

let rawIn = '';
for await (const chunk of process.stdin) rawIn += chunk.toString('utf8');
let promptText = rawIn;
try {
  const parsed = JSON.parse(rawIn.split(/\\r?\\n/).find(l => l.trim()) || '{}');
  if (parsed?.message?.content) promptText = parsed.message.content;
} catch {}

const header = promptText.split(/\\r?\\n/).find(l => l.trim().startsWith('#')) || '';
const role = header.includes('Master Studio') || header.includes('主控会话')
  ? 'master'
  : header.includes('Session 1/5') || header.includes('独立会话 [1/5]')
    ? 'split'
    : header.includes('Session 3/5') || header.includes('独立会话 [3/5]')
      ? 'clay'
      : 'scoring';
const modelArg = getOpt('--model');
const effortArg = getOpt('--effort');
const convId = role + '-m-' + Math.random().toString(36).slice(2, 7);

if (logFile) {
  await fs.appendFile(logFile, JSON.stringify({role, modelArg, effortArg, convId}) + '\\n', 'utf8');
}
process.stdout.write(JSON.stringify({event: 'init', conversation_id: convId}) + '\\n');

if (role === 'master') {
  const dispatchCli = ${JSON.stringify(DISPATCH_CLI_PATH)};
  await execFileAsync(process.execPath, [dispatchCli, 'dispatch', '--stage', 'split', '--task', 'Check split']);
  await execFileAsync(process.execPath, [dispatchCli, 'dispatch', '--stage', 'clay', '--task', 'Patch clay mesh']);
  await execFileAsync(process.execPath, [dispatchCli, 'dispatch', '--stage', 'scoring', '--task', 'Audit clay score']);
}

process.stdout.write(JSON.stringify({
  event: 'result',
  result: {conversation_id: convId, status: 'SUCCESS', response: role + ' done with ' + modelArg, usage: {total_tokens: 42}},
}) + '\\n');
`;
  await fs.writeFile(mockAgyPath, modelMockSource, 'utf8');

  const prevEnv = {
    MORPHOGEM_AGY_CLI: process.env.MORPHOGEM_AGY_CLI,
    MORPHOGEM_AGY_LOG: process.env.MORPHOGEM_AGY_LOG,
    MORPHOGEM_SETTINGS_FILE: process.env.MORPHOGEM_SETTINGS_FILE,
    BLENDER: process.env.BLENDER,
    MORPHOGEM_NO_BLENDER: process.env.MORPHOGEM_NO_BLENDER,
  };
  process.env.MORPHOGEM_AGY_CLI = mockAgyPath;
  process.env.MORPHOGEM_AGY_LOG = logFile;
  process.env.MORPHOGEM_SETTINGS_FILE = settingsFile;
  process.env.BLENDER = '';
  process.env.MORPHOGEM_NO_BLENDER = '1';

  const srv = await startMorphoGemServer({
    port: 0,
    host: '127.0.0.1',
    sessionOptions: {directory: projectsDir, stateFile: sessionFile},
  });
  const baseHeaders = {host: new URL(srv.url).host};

  try {
    // 1. Configure separate Master / Worker / Per-Stage models and verify partial stage merge
    const s1 = await fetch(`${srv.url}/api/system/settings`, {
      method: 'POST',
      headers: {...baseHeaders, 'Content-Type': 'application/json'},
      body: JSON.stringify({
        agyModel: 'global-fallback',
        agyEffort: 'low',
        agyMasterModel: 'gemini-2.5-pro',
        agyMasterEffort: 'high',
        agyWorkerModel: 'gemini-2.5-flash',
        agyWorkerEffort: 'medium',
        agyStageModels: {clay: 'claude-sonnet-4', scoring: 'gemini-2.5-pro-vision'},
        agyStageEfforts: {clay: 'high'},
      }),
    });
    assert.equal(s1.status, 200);

    // Partial update of a single stage must preserve existing stage overrides
    const s2 = await fetch(`${srv.url}/api/system/settings`, {
      method: 'POST',
      headers: {...baseHeaders, 'Content-Type': 'application/json'},
      body: JSON.stringify({agyStageModels: {views: 'gemini-2.5-flash-lite'}}),
    });
    const s2Json = await s2.json();
    assert.equal(s2Json.agyMasterModel, 'gemini-2.5-pro');
    assert.equal(s2Json.agyWorkerModel, 'gemini-2.5-flash');
    assert.equal(s2Json.agyStageModels.clay, 'claude-sonnet-4');
    assert.equal(s2Json.agyStageModels.scoring, 'gemini-2.5-pro-vision');
    assert.equal(s2Json.agyStageModels.views, 'gemini-2.5-flash-lite');

    const statusJson = await (await fetch(`${srv.url}/api/agy/status`, {headers: baseHeaders})).json();
    assert.equal(statusJson.effectiveModels.master, 'gemini-2.5-pro');
    assert.equal(statusJson.effectiveModels.split, 'gemini-2.5-flash');
    assert.equal(statusJson.effectiveModels.clay, 'claude-sonnet-4');
    assert.equal(statusJson.effectiveModels.scoring, 'gemini-2.5-pro-vision');

    // 2. Open project with ready mesh candidate and run Master -> dispatches split, clay, scoring
    const {proj, files, autoSplit, designs, views, models, scorers} = await setupSamplePipelineProject(tmp);
    const g = ensureNodeGraph(proj);
    autoSplit.data.bomParts = [{partId: 'head', partName: 'Head', surfaceType: 'organic', symmetryX: true, viewCount: 4}];
    autoSplit.data.completedStamp = nodeInputStamp(g, autoSplit.id);
    for (const d of designs) {
      d.data.image = await registerGraphDocument(proj, files, `${d.id}.png`, PNG_1X1, d.id);
      d.data.confirmed = true;
    }
    for (const pv of views) {
      for (const k of getViewKeysForNode(pv)) {
        pv.data.views[k] = await registerGraphDocument(proj, files, `${pv.id}_${k}.png`, PNG_1X1, `${pv.id}-${k}`);
      }
    }
    const fbxDoc = await registerGraphDocument(proj, files, `${models[0].id}.fbx`, Buffer.from('DUMMY_FBX'), models[0].id);
    models[0].data.candidates = [{...fbxDoc, id: 'c1', stage: 'clay', resources: []}];
    models[0].data.selectedId = 'c1';
    scorers[0].data.currentScore = 82;
    for (const pv of views) pv.data.confirmed = true; // routing fixture targets the mesh, not the 1px images

    const openRes = await fetch(`${srv.url}/api/session/open`, {
      method: 'POST',
      headers: {...baseHeaders, 'Content-Type': 'application/octet-stream'},
      body: (await packProject(proj, files)).bytes,
    });
    assert.equal(openRes.status, 200);

    const mRes = await fetch(`${srv.url}/api/agy/master/run`, {
      method: 'POST',
      headers: {...baseHeaders, 'Content-Type': 'application/json'},
      body: JSON.stringify({userMessage: 'Verify Master vs Worker model routing', locale: 'en'}),
    });
    assert.equal(mRes.status, 200);

    const calls = (await fs.readFile(logFile, 'utf8')).trim().split(/\r?\n/).map(l => JSON.parse(l));
    assert.deepEqual(
      calls.map(c => [c.role, c.modelArg, c.effortArg]),
      [
        ['master', 'gemini-2.5-pro', 'high'],
        ['split', 'gemini-2.5-flash', 'medium'],
        ['clay', 'claude-sonnet-4', 'high'],
        ['scoring', 'gemini-2.5-pro-vision', 'medium'],
      ]
    );

    const sessSnap = await (await fetch(`${srv.url}/api/agy/sessions`, {headers: baseHeaders})).json();
    assert.deepEqual(
      sessSnap.dispatches.map(d => [d.stage, d.model]),
      [
        ['split', 'gemini-2.5-flash'],
        ['clay', 'claude-sonnet-4'],
        ['scoring', 'gemini-2.5-pro-vision'],
      ]
    );
  } finally {
    srv.server.closeAllConnections?.();
    await new Promise(resolve => srv.server.close(() => resolve()));
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await fs.rm(tmp, {recursive: true, force: true}).catch(() => {});
  }
});

test('Zero JP/KR chars & zero hardcoded drive paths across all new/modified agy CLI modules', async () => {
  const files = [
    'server.mjs',
    'server-blender.mjs',
    'server-ai-session.mjs',
    'server-node-graph.mjs',
    'server-agy-cli.mjs',
    'atomic_blender_mcp/score_stage_cli.py',
    'scripts/align_views.py',
    'scripts/prepare_guides.py',
    'scripts/mask-and-ratio-guides.mjs',
    'scripts/blender-ops-cli.mjs',
    'scripts/agy-dispatch-cli.mjs',
    'scripts/node-graph-cli.mjs',
    'public/agy-sessions-ui.mjs',
    'public/studio-app.mjs',
    'public/node-canvas.mjs',
    'public/node-graph.mjs',
    'public/node-graph-prompts.mjs',
    'public/mod-manager-ui.mjs',
    'AGENTS.md',
    'skills/morphogem-blender-mcp-modeling/SKILL.md',
    'skills/morphogem-auto-split-bom/SKILL.md',
    'skills/morphogem-part-split-refine/SKILL.md',
    'skills/morphogem-orthographic-views/SKILL.md',
  ];
  for (const rel of files) {
    const content = await fs.readFile(path.join(REPO_ROOT, rel), 'utf8');
    assert.ok(!JP_KR_REGEX.test(content), `Found forbidden JP/KR characters in ${rel}`);
    assert.ok(!PERSONAL_DRIVE_REGEX.test(content), `Found hardcoded drive path in ${rel}`);
  }
});

test('Views-first split audit end-to-end: Chinese path BBox crops, local 3-col split_audit_board, HALLUCINATED_BASE cap & Goal Guard', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mgem-split-audit-goal-'));
  const projectsDir = path.join(tmp, 'projects');
  const cnProjDir = path.join(projectsDir, '新堡垒_测试01');
  const settingsFile = path.join(tmp, 'settings.json');
  const sessionFile = path.join(tmp, 'session.json');
  const mockAgyPath = path.join(tmp, 'mock-agy.mjs');
  const logFile = path.join(tmp, 'split-goal.jsonl');
  await fs.mkdir(cnProjDir, {recursive: true});

  const {proj, files, autoSplit, designs, views} = await setupSamplePipelineProject(tmp);
  const g = ensureNodeGraph(proj);
  const srcNode = g.nodes.find(n => n.type === 'source_image');
  const bal = views.find(n => n.type === 'balance_views');
  const pd0 = designs[0];

  const png64A = buildSolidBoxPng(64, [40, 110, 210]);
  const png64B = buildSolidBoxPng(64, [210, 160, 60]);
  srcNode.data.image = {...await registerGraphDocument(proj, files, 'fortress.png', png64A, 'src'), width: 64, height: 64, mime: 'image/png'};
  for (const vk of getViewKeysForNode(bal)) {
    bal.data.views[vk] = {...await registerGraphDocument(proj, files, `bal_${vk}.png`, png64A, `bal-${vk}`), width: 64, height: 64, mime: 'image/png'};
  }
  bal.data.completedStamp = nodeInputStamp(g, bal.id);
  bal.data.confirmed = true;

  autoSplit.data.bomParts = [{
    partId: pd0.params.partId || 'part_comm_tower',
    partName: '后方独立通讯塔',
    surfaceType: 'hard_surface',
    symmetryX: true,
    viewCount: 6,
    mountBase: 'Upper rear left square socket',
    sourceBbox: [0.25, 0.10, 0.75, 0.65],
    guideBboxes: {front: [0.30, 0.12, 0.70, 0.60], top: [0.28, 0.25, 0.72, 0.65]},
  }];
  pd0.params.mountBase = 'Upper rear left square socket';
  pd0.params.sourceBbox = [0.25, 0.10, 0.75, 0.65];
  pd0.params.guideBboxes = {front: [0.30, 0.12, 0.70, 0.60], top: [0.28, 0.25, 0.72, 0.65]};
  pd0.params.enableSplitAudit = true;
  pd0.params.splitThreshold = 85;
  pd0.data.image = {...await registerGraphDocument(proj, files, 'pd0_v1.png', png64B, 'pd0-v1'), width: 64, height: 64, mime: 'image/png'};
  pd0.data.revisions = [{id: 'rev1', label: 'v1', note: 'v1', ...pd0.data.image}];
  pd0.data.selectedRevisionId = 'rev1';
  pd0.data.confirmed = false;
  pd0.data.completedStamp = nodeInputStamp(g, pd0.id);
  designs.slice(1).forEach(d => { d.params.enableSplitAudit = false; });

  const mgemPath = path.join(cnProjDir, 'project.mgem');
  await fs.writeFile(mgemPath, (await packProject(proj, files)).bytes);

  // 1. Verify export-inputs generates BBox locator & ortho crop guides cleanly under non-ASCII Chinese folder path
  const {exportInputsForProject} = await import('../scripts/node-graph-cli.mjs');
  const exportDir = path.join(cnProjDir, 'work', 'graph_inputs');
  const expSummary = await exportInputsForProject(mgemPath, exportDir);
  assert.ok(Array.isArray(expSummary.splitGuides) && expSummary.splitGuides.length >= 1);
  assert.ok(fsSync.existsSync(expSummary.splitGuides[0].sourceCropPath), 'source_crop PNG must exist');
  assert.ok(fsSync.existsSync(expSummary.splitGuides[0].sourceLocatorPath), 'source_locator PNG must exist');
  assert.ok(fsSync.existsSync(expSummary.splitGuides[0].guideCrops.top), 'guide_top_crop PNG must exist');

  // 2. Run Master Goal Mode iterating part_design <-> scoring(split_audit):
  //    Round 1: HALLUCINATED_BASE + bomOverGrouped caps score <= 69 even if score=92 -> Ground-Truth Guard MUST reject GOAL_COMPLETE!
  //    Round 2: Clean fix without hallucinated base scores 91 -> Ground-Truth Guard accepts GOAL_COMPLETE!
  const mockSrc = `
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

const execFileAsync = promisify(execFile);
const args = process.argv.slice(2);
const logFile = process.env.MORPHOGEM_AGY_LOG || '';

if (args.includes('--version')) { console.log('agy 2.6.0-mock'); process.exit(0); }
if (args[0] === 'login' && args.includes('--status')) { console.log('Authenticated as mock@morphogem.local'); process.exit(0); }
if (args[0] === 'models') { console.log('gemini-2.5-pro\\tGemini 2.5 Pro'); process.exit(0); }

let rawIn = '';
for await (const chunk of process.stdin) rawIn += chunk.toString('utf8');
let promptText = rawIn;
try {
  const firstLine = rawIn.split(/\\r?\\n/).find(l => l.trim());
  const parsed = JSON.parse(firstLine || '{}');
  if (parsed?.message?.content) promptText = parsed.message.content;
} catch {}

const stateFile = logFile ? logFile + '.state.json' : '';
let state = {seq: 0, masterCalls: 0, splitCalls: 0, auditCalls: 0};
if (stateFile) { try { state = JSON.parse(fsSync.readFileSync(stateFile, 'utf8')); } catch {} }
state.seq += 1;
const hdr = promptText.split(/\\r?\\n/).find(l => l.trim().startsWith('#')) || '';
const isMaster = hdr.includes('Master Studio AI Orchestrator') || hdr.includes('主控会话调度官');
const role = isMaster ? 'master' : (hdr.includes('split_audit') ? 'split_audit' : 'split');
if (isMaster) state.masterCalls += 1;
else if (role === 'split_audit') state.auditCalls += 1;
else state.splitCalls += 1;
if (stateFile) fsSync.writeFileSync(stateFile, JSON.stringify(state), 'utf8');

const pdId = process.env.MORPHOGEM_TEST_PD_ID;
const mgemPath = process.env.MORPHOGEM_TEST_MGEM;
const cliPath = ${JSON.stringify(CLI_PATH)};
const dispatchCli = ${JSON.stringify(DISPATCH_CLI_PATH)};
const convId = role + '-conv-' + state.seq;

if (logFile) {
  await fs.appendFile(logFile, JSON.stringify({
    role,
    auditCalls: state.auditCalls,
    splitCalls: state.splitCalls,
    hasBoardArg: role === 'split_audit' ? promptText.includes('_split_audit_board.png') : null,
    hasGuardFeedback: isMaster && state.masterCalls > 1 ? promptText.includes('Split structural audit') || promptText.includes('HALLUCINATED_BASE') || promptText.includes('BOM_OVER_GROUPED') : null,
  }) + '\\n', 'utf8');
}
process.stdout.write(JSON.stringify({event: 'init', conversation_id: convId}) + '\\n');

if (isMaster) {
  if (state.masterCalls >= 2) {
    await execFileAsync(process.execPath, [dispatchCli, 'dispatch', '--stage', 'split', '--targets', pdId, '--task', 'Remove invented plinth']);
  }
  await execFileAsync(process.execPath, [dispatchCli, 'dispatch', '--stage', 'scoring', '--targets', pdId, '--task', 'Audit part split topology']);
  const msg = 'Split round ' + state.masterCalls + '\\n' + ${JSON.stringify(GOAL_COMPLETE_MARKER)};
  process.stdout.write(JSON.stringify({event: 'result', result: {conversation_id: convId, status: 'SUCCESS', response: msg, usage: {total_tokens: 90}}}) + '\\n');
  process.exit(0);
}

if (role === 'split') {
  const tmpPng = path.join(path.dirname(mgemPath), 'work', pdId + '_v2.png');
  await fs.writeFile(tmpPng, ${JSON.stringify(png64A.toString('base64'))}, 'base64');
  const regJson = path.join(path.dirname(mgemPath), 'work', 'reg_v2.json');
  await fs.writeFile(regJson, JSON.stringify({input: mgemPath, nodes: [{nodeId: pdId, designImage: tmpPng, revisionLabel: 'v2'}]}));
  await execFileAsync(process.execPath, [cliPath, 'register-designs', regJson, mgemPath]);
  process.stdout.write(JSON.stringify({event: 'result', result: {conversation_id: convId, status: 'SUCCESS', response: 'Registered clean v2', usage: {total_tokens: 70}}}) + '\\n');
  process.exit(0);
}

// split_audit worker writes structured audit JSON via CLI write-split-audit
const auditDir = path.join(path.dirname(mgemPath), 'work', 'split_audit_' + pdId);
const boardFile = path.join(auditDir, pdId + '_split_audit_board.png');
const auditJsonFile = path.join(auditDir, 'audit_' + state.auditCalls + '.json');
const isFail = state.auditCalls === 1;
await fs.writeFile(auditJsonFile, JSON.stringify(isFail ? {
  score: 92,
  hasHallucinatedBase: true,
  bomOverGrouped: true,
  dimensionScores: {anti_hallucination: 50, topology_layout: 90, proportion_silhouette: 90, assembly_isolation: 70, style_albedo: 90},
  auditSummary: 'Hallucinated shared slab detected',
  defects: [{code: 'HALLUCINATED_BASE', severity: 0.9, cause: 'Shared slab connects separate roofs', fixAction: 'Drop slab'}],
  repairActions: ['Drop invented base slab and split BOM if needed'],
  recommendedFixPrompt: 'Keep true mount socket only',
} : {
  score: 91,
  hasHallucinatedBase: false,
  bomOverGrouped: false,
  dimensionScores: {anti_hallucination: 94, topology_layout: 90, proportion_silhouette: 90, assembly_isolation: 92, style_albedo: 88},
  auditSummary: 'Clean mountBase and exact silhouette',
  defects: [],
  repairActions: [],
  recommendedFixPrompt: '',
}));
await execFileAsync(process.execPath, [cliPath, 'write-split-audit', mgemPath, pdId, auditJsonFile, '--board', boardFile, '--output', mgemPath]);
process.stdout.write(JSON.stringify({event: 'result', result: {conversation_id: convId, status: 'SUCCESS', response: isFail ? 'FAIL <=69' : 'PASS >=85', usage: {total_tokens: 80}}}) + '\\n');
`;
  await fs.writeFile(mockAgyPath, mockSrc, 'utf8');

  const prevEnv = {
    MORPHOGEM_AGY_CLI: process.env.MORPHOGEM_AGY_CLI,
    MORPHOGEM_AGY_LOG: process.env.MORPHOGEM_AGY_LOG,
    MORPHOGEM_SETTINGS_FILE: process.env.MORPHOGEM_SETTINGS_FILE,
    BLENDER: process.env.BLENDER,
    MORPHOGEM_NO_BLENDER: process.env.MORPHOGEM_NO_BLENDER,
    MORPHOGEM_TEST_PD_ID: process.env.MORPHOGEM_TEST_PD_ID,
    MORPHOGEM_TEST_MGEM: process.env.MORPHOGEM_TEST_MGEM,
  };
  process.env.MORPHOGEM_AGY_CLI = mockAgyPath;
  process.env.MORPHOGEM_AGY_LOG = logFile;
  process.env.MORPHOGEM_SETTINGS_FILE = settingsFile;
  process.env.BLENDER = '';
  process.env.MORPHOGEM_NO_BLENDER = '1';
  process.env.MORPHOGEM_TEST_PD_ID = pd0.id;
  process.env.MORPHOGEM_TEST_MGEM = mgemPath;

  const srv = await startMorphoGemServer({
    port: 0,
    host: '127.0.0.1',
    sessionOptions: {directory: projectsDir, stateFile: sessionFile},
  });
  const baseHeaders = {host: new URL(srv.url).host};

  try {
    const openRes = await fetch(`${srv.url}/api/session/open-recent`, {
      method: 'POST',
      headers: {...baseHeaders, 'Content-Type': 'application/json'},
      body: JSON.stringify({path: mgemPath}),
    });
    assert.equal(openRes.status, 200);

    const gRes = await fetch(`${srv.url}/api/agy/master/run`, {
      method: 'POST',
      headers: {...baseHeaders, 'Content-Type': 'application/json'},
      body: JSON.stringify({
        intentStage: 'split',
        targetNodeIds: [pd0.id],
        userMessage: 'Audit and fix part split structure until >= 85%',
        locale: 'en',
        goalMode: true,
        maxGoalRounds: 4,
        freshWorkers: true,
      }),
    });
    const gJson = await gRes.json();
    assert.equal(gRes.status, 200, `Split Goal run failed: ${JSON.stringify(gJson)}`);
    assert.equal(gJson.goalStatus, 'completed');
    assert.equal(gJson.goalRoundsRan, 2, 'Ground-Truth Guard must reject Round 1 hallucinated-base split and complete on Round 2');

    const finalDisk = await unpackProject(await fs.readFile(mgemPath));
    const finalPd = getNode(finalDisk.project.nodeGraph, pd0.id);
    assert.equal(finalPd.data.splitAudit.passed, true);
    assert.ok(finalPd.data.splitAudit.score >= 85);
    assert.ok(finalPd.data.splitAuditHistory.length >= 2);
    assert.ok(finalPd.data.splitAudit.boardImage?.path);

    const logs = (await fs.readFile(logFile, 'utf8')).trim().split(/\r?\n/).map(l => JSON.parse(l));
    const auditLogs = logs.filter(l => l.role === 'split_audit');
    assert.equal(auditLogs.length, 2);
    assert.ok(auditLogs.every(l => l.hasBoardArg === true), 'split_audit worker prompt must include generated board path');
  } finally {
    srv.server.closeAllConnections?.();
    await new Promise(resolve => srv.server.close(() => resolve()));
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await fs.rm(tmp, {recursive: true, force: true}).catch(() => {});
  }
});

function buildAsymLBracketViewPng(viewName, {misalignRight = false} = {}) {
  const S = 64;
  const rgba = new Uint8Array(S * S * 4);
  const inVol = (x, y, z) => (
    (x >= 10 && x <= 26 && y >= 10 && y <= 28 && z >= 8 && z <= 55) ||
    (x >= 26 && x <= 52 && y >= 14 && y <= 46 && z >= 36 && z <= 55) ||
    (x >= 38 && x <= 52 && y >= 36 && y <= 52 && z >= 20 && z <= 55)
  );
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
      if (hit) {
        const i = (py * S + px) * 4;
        rgba[i] = 75; rgba[i + 1] = 135; rgba[i + 2] = 210; rgba[i + 3] = 255;
      }
    }
  }
  return encodeRgbaPng(S, S, rgba);
}

test('Views alignment audit end-to-end: Chinese path quant board, SIDE_MIRROR_NOT_FLIPPED hard cap, surgical repairViews & Goal Guard', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mgem-views-audit-goal-'));
  const projectsDir = path.join(tmp, 'projects');
  const cnProjDir = path.join(projectsDir, '新炮台_多视测试01');
  const settingsFile = path.join(tmp, 'settings.json');
  const sessionFile = path.join(tmp, 'session.json');
  const mockAgyPath = path.join(tmp, 'mock-agy.mjs');
  const logFile = path.join(tmp, 'views-goal.jsonl');
  await fs.mkdir(cnProjDir, {recursive: true});

  const {proj, files, autoSplit, designs, views} = await setupSamplePipelineProject(tmp);
  const g = ensureNodeGraph(proj);
  const srcNode = g.nodes.find(n => n.type === 'source_image');
  const bal = views.find(n => n.type === 'balance_views');
  const pd0 = designs[0];
  const pv0 = views.find(n => n.type === 'part_views' && incomingEdgesHasSource(g, n.id, pd0.id)) || views.find(n => n.type === 'part_views');

  function incomingEdgesHasSource(graph, nodeId, srcId) {
    return (graph.edges || []).some(e => e.toNode === nodeId && e.toPort === 'source' && e.fromNode === srcId);
  }

  const png64Src = buildSolidBoxPng(64, [40, 110, 210]);
  srcNode.data.image = {...await registerGraphDocument(proj, files, 'turret.png', png64Src, 'src'), width: 64, height: 64, mime: 'image/png'};
  bal.params.enableViewsAudit = false;
  for (const vk of getViewKeysForNode(bal)) {
    bal.data.views[vk] = {...await registerGraphDocument(proj, files, `bal_${vk}.png`, png64Src, `bal-${vk}`), width: 64, height: 64, mime: 'image/png'};
  }
  bal.data.completedStamp = nodeInputStamp(g, bal.id);
  bal.data.confirmed = true;

  autoSplit.data.completedStamp = nodeInputStamp(g, autoSplit.id);
  for (const d of designs) {
    d.params.enableSplitAudit = false;
    d.data.image = {...await registerGraphDocument(proj, files, `${d.id}.png`, png64Src, d.id), width: 64, height: 64, mime: 'image/png'};
    d.data.confirmed = true;
    d.data.completedStamp = nodeInputStamp(g, d.id);
  }

  for (const vn of views) {
    if (vn.id !== pv0.id) vn.params.enableViewsAudit = false;
  }
  pv0.params.enableViewsAudit = true;
  pv0.params.viewsThreshold = 85;
  for (const vk of getViewKeysForNode(pv0)) {
    const rawBuf = buildAsymLBracketViewPng(vk, {misalignRight: vk === 'right'});
    pv0.data.views[vk] = {
      ...await registerGraphDocument(proj, files, `${pv0.id}_${vk}.png`, new Uint8Array(rawBuf), `${pv0.id}-${vk}`),
      width: 64,
      height: 64,
      mime: 'image/png',
    };
  }
  pv0.data.completedStamp = nodeInputStamp(g, pv0.id);
  pv0.data.confirmed = false;

  const fixedRightPath = path.join(tmp, 'fixed_right.png');
  await fs.writeFile(fixedRightPath, buildAsymLBracketViewPng('right', {misalignRight: false}));

  const mgemPath = path.join(cnProjDir, 'project.mgem');
  await fs.writeFile(mgemPath, (await packProject(proj, files)).bytes);

  const mockSrc = `
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

const execFileAsync = promisify(execFile);
const args = process.argv.slice(2);
const logFile = process.env.MORPHOGEM_AGY_LOG || '';

if (args.includes('--version')) { console.log('agy 2.6.0-mock'); process.exit(0); }
if (args[0] === 'login' && args.includes('--status')) { console.log('Authenticated as mock@morphogem.local'); process.exit(0); }

let rawIn = '';
for await (const chunk of process.stdin) rawIn += chunk.toString('utf8');
let promptText = rawIn;
try {
  const firstLine = rawIn.split(/\\r?\\n/).find(l => l.trim());
  const parsed = JSON.parse(firstLine || '{}');
  if (parsed?.message?.content) promptText = parsed.message.content;
} catch {}

const hdr = promptText.split(/\\r?\\n/).find(l => l.trim().startsWith('#')) || '';
const role = (hdr.includes('Master Studio') || hdr.includes('主控会话调度官'))
  ? 'master'
  : hdr.includes('views_audit')
    ? 'views_audit'
    : 'views';

const statePath = logFile + '.state.json';
let state = {round: 0, auditCount: 0, viewsFixCount: 0};
try { state = JSON.parse(fsSync.readFileSync(statePath, 'utf8')); } catch {}
if (role === 'master') state.round += 1;
if (role === 'views_audit') state.auditCount += 1;
if (role === 'views') state.viewsFixCount += 1;
fsSync.writeFileSync(statePath, JSON.stringify(state), 'utf8');

const convId = role + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6);
const pvId = process.env.MORPHOGEM_TEST_PV_ID;
const mgemPath = process.env.MORPHOGEM_TEST_MGEM;
const fixedRight = process.env.MORPHOGEM_TEST_FIXED_RIGHT;
const cliPath = ${JSON.stringify(CLI_PATH)};
const dispatchCli = ${JSON.stringify(DISPATCH_CLI_PATH)};

await fs.appendFile(logFile, JSON.stringify({
  role,
  round: state.round,
  hasBoardPath: promptText.includes('_views_audit_board.png'),
  hasMirrorDefectHint: promptText.includes('SIDE_MIRROR_NOT_FLIPPED'),
  hasRepairRightHint: promptText.includes('right'),
  hasQuantWarnInMaster: promptText.includes('Multi-view alignment audit threshold'),
}) + '\\n', 'utf8');

process.stdout.write(JSON.stringify({event: 'init', conversation_id: convId}) + '\\n');

if (role === 'master') {
  if (state.round >= 2) {
    await execFileAsync(process.execPath, [dispatchCli, 'dispatch', '--stage', 'views', '--targets', pvId, '--task', 'Fix right view orientation']);
  }
  await execFileAsync(process.execPath, [dispatchCli, 'dispatch', '--stage', 'scoring', '--targets', pvId, '--task', 'Audit views alignment']);
  process.stdout.write(JSON.stringify({event: 'result', result: {conversation_id: convId, status: 'SUCCESS', response: 'Done\\n' + ${JSON.stringify(GOAL_COMPLETE_MARKER)}, usage: {total_tokens: 100}}}) + '\\n');
  process.exit(0);
}

if (role === 'views') {
  const regCfg = path.join(path.dirname(mgemPath), 'work', 'fix_right.json');
  await fs.mkdir(path.dirname(regCfg), {recursive: true});
  await fs.writeFile(regCfg, JSON.stringify({input: mgemPath, nodes: [{nodeId: pvId, views: {right: fixedRight}}]}));
  await execFileAsync(process.execPath, [cliPath, 'register-views', regCfg, mgemPath]);
  process.stdout.write(JSON.stringify({event: 'result', result: {conversation_id: convId, status: 'SUCCESS', response: 'Fixed right view facing -->', usage: {total_tokens: 80}}}) + '\\n');
  process.exit(0);
}

const workDir = path.join(path.dirname(mgemPath), 'work', 'views_audit_' + pvId);
const boardFile = path.join(workDir, pvId + '_views_audit_board.png');
const metricsFile = path.join(workDir, pvId + '_views_audit_metrics.json');
const auditJsonFile = path.join(workDir, 'vlm_audit_r' + state.auditCount + '.json');
const isFail = state.auditCount === 1;
await fs.writeFile(auditJsonFile, JSON.stringify(isFail ? {
  score: 90,
  hasFatalMisalignment: false,
  dimensionScores: {whole_model_consistency: 90, cross_view_alignment: 90, mirror_orientation: 90, ortho_purity: 90, design_fidelity: 90, detail_albedo_consistency: 90},
  auditSummary: 'Right view is unflipped duplicate of left (SIDE_MIRROR_NOT_FLIPPED)',
  defects: [{code: 'SIDE_MIRROR_NOT_FLIPPED', severity: 0.95, view: 'right', cause: 'Front faces left on right view', fixAction: 'Mirror horizontally so front faces -->'}],
  repairViews: ['right'],
  repairActions: ['Keep front anchored; regenerate right horizontally mirrored vs left'],
  recommendedFixPrompt: 'Fix right view only',
} : {
  score: 94,
  hasFatalMisalignment: false,
  dimensionScores: {whole_model_consistency: 95, cross_view_alignment: 95, mirror_orientation: 95, ortho_purity: 94, design_fidelity: 93, detail_albedo_consistency: 92},
  auditSummary: 'All 6 orthographic views match 3D visual hull cleanly',
  defects: [],
  repairViews: [],
  repairActions: [],
  recommendedFixPrompt: '',
}));
await execFileAsync(process.execPath, [cliPath, 'write-views-audit', mgemPath, pvId, auditJsonFile, '--metrics', metricsFile, '--board', boardFile, '--output', mgemPath]);
process.stdout.write(JSON.stringify({event: 'result', result: {conversation_id: convId, status: 'SUCCESS', response: isFail ? 'FAIL <=69' : 'PASS >=85', usage: {total_tokens: 80}}}) + '\\n');
`;
  await fs.writeFile(mockAgyPath, mockSrc, 'utf8');

  const prevEnv = {
    MORPHOGEM_AGY_CLI: process.env.MORPHOGEM_AGY_CLI,
    MORPHOGEM_AGY_LOG: process.env.MORPHOGEM_AGY_LOG,
    MORPHOGEM_SETTINGS_FILE: process.env.MORPHOGEM_SETTINGS_FILE,
    BLENDER: process.env.BLENDER,
    MORPHOGEM_NO_BLENDER: process.env.MORPHOGEM_NO_BLENDER,
    MORPHOGEM_TEST_PV_ID: process.env.MORPHOGEM_TEST_PV_ID,
    MORPHOGEM_TEST_MGEM: process.env.MORPHOGEM_TEST_MGEM,
    MORPHOGEM_TEST_FIXED_RIGHT: process.env.MORPHOGEM_TEST_FIXED_RIGHT,
  };
  process.env.MORPHOGEM_AGY_CLI = mockAgyPath;
  process.env.MORPHOGEM_AGY_LOG = logFile;
  process.env.MORPHOGEM_SETTINGS_FILE = settingsFile;
  process.env.BLENDER = '';
  process.env.MORPHOGEM_NO_BLENDER = '1';
  process.env.MORPHOGEM_TEST_PV_ID = pv0.id;
  process.env.MORPHOGEM_TEST_MGEM = mgemPath;
  process.env.MORPHOGEM_TEST_FIXED_RIGHT = fixedRightPath;

  const srv = await startMorphoGemServer({
    port: 0,
    host: '127.0.0.1',
    sessionOptions: {directory: projectsDir, stateFile: sessionFile},
  });
  const baseHeaders = {host: new URL(srv.url).host};

  try {
    const openRes = await fetch(`${srv.url}/api/session/open-recent`, {
      method: 'POST',
      headers: {...baseHeaders, 'Content-Type': 'application/json'},
      body: JSON.stringify({path: mgemPath}),
    });
    assert.equal(openRes.status, 200);

    const gRes = await fetch(`${srv.url}/api/agy/master/run`, {
      method: 'POST',
      headers: {...baseHeaders, 'Content-Type': 'application/json'},
      body: JSON.stringify({
        intentStage: 'views',
        targetNodeIds: [pv0.id],
        userMessage: 'Audit and align multi-views until >= 85%',
        locale: 'en',
        goalMode: true,
        maxGoalRounds: 4,
        freshWorkers: true,
      }),
    });
    const gJson = await gRes.json();
    assert.equal(gRes.status, 200, `Views Goal run failed: ${JSON.stringify(gJson)}`);
    assert.equal(gJson.goalStatus, 'completed');
    assert.equal(gJson.goalRoundsRan, 2, 'Ground-Truth Guard must reject Round 1 misaligned views and complete on Round 2');

    const finalDisk = await unpackProject(await fs.readFile(mgemPath));
    const finalPv = getNode(finalDisk.project.nodeGraph, pv0.id);
    assert.equal(finalPv.data.viewsAudit.passed, true);
    assert.ok(finalPv.data.viewsAudit.score >= 85);
    assert.ok(finalPv.data.viewsAuditHistory.length >= 2);
    assert.ok(finalPv.data.viewsAudit.boardImage?.path);

    const logs = (await fs.readFile(logFile, 'utf8')).trim().split(/\r?\n/).map(l => JSON.parse(l));
    const auditLogs = logs.filter(l => l.role === 'views_audit');
    const viewsFixLogs = logs.filter(l => l.role === 'views');
    const masterLogs = logs.filter(l => l.role === 'master');
    assert.equal(auditLogs.length, 2);
    assert.equal(viewsFixLogs.length, 1);
    assert.ok(auditLogs.every(l => l.hasBoardPath === true), 'views_audit worker prompt must include diagnostic board path');
    assert.ok(viewsFixLogs[0].hasBoardPath && viewsFixLogs[0].hasMirrorDefectHint && viewsFixLogs[0].hasRepairRightHint, 'Round 2 views rework prompt must pass board path, SIDE_MIRROR_NOT_FLIPPED, and repairViews=[right]');
    assert.ok(masterLogs[1]?.hasQuantWarnInMaster, 'Round 2 Master prompt must include Ground-Truth Guard multi-view feedback');
  } finally {
    srv.server.closeAllConnections?.();
    await new Promise(resolve => srv.server.close(() => resolve()));
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await fs.rm(tmp, {recursive: true, force: true}).catch(() => {});
  }
});

test('Effort-suffixed and orchestrator model slugs suppress conflicting --effort and runtime retry handles unknown fixed models', async () => {
  // 1. parseAgyModelsOutput ignores progress banners like "Fetching available models..."
  const parsedModels = parseAgyModelsOutput([
    'Fetching available models...',
    'gemini-4-neon-high\tGemini 4 Neon (High)',
    'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
    'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
    'claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)',
  ].join('\n'));
  assert.deepEqual(
    parsedModels.map(m => m.slug),
    ['gemini-4-neon-high', 'gemini-4-neon-xhigh', 'gemini-pro-orchestrator-neon', 'claude-opus-5-5-medium']
  );

  // 2. Unit checks on embedded effort & pair sanitization
  assert.equal(getModelEmbeddedEffort('gemini-4-neon-high'), 'high');
  assert.equal(getModelEmbeddedEffort('gemini-4-neon-xhigh'), 'xhigh');
  assert.equal(getModelEmbeddedEffort('claude-opus-5-5-medium'), 'medium');
  assert.equal(getModelEmbeddedEffort('gemini-2.5-pro'), '');
  assert.equal(getModelEmbeddedEffort('gemini-2.5-flash-lite'), '');
  assert.equal(modelDisallowsEffortFlag('gemini-4-neon-high'), true);
  assert.equal(modelDisallowsEffortFlag('gemini-pro-orchestrator-neon'), true);
  assert.equal(modelDisallowsEffortFlag('gemini-2.5-pro'), false);

  assert.deepEqual(
    sanitizeAgyModelEffortPair('gemini-4-neon-high', 'medium'),
    {model: 'gemini-4-neon-high', effort: ''}
  );
  assert.deepEqual(
    sanitizeAgyModelEffortPair('gemini-pro-orchestrator', 'high'),
    {model: 'gemini-pro-orchestrator', effort: ''}
  );
  assert.deepEqual(
    sanitizeAgyModelEffortPair('gemini-2.5-pro', 'high'),
    {model: 'gemini-2.5-pro', effort: 'high'}
  );
  assert.deepEqual(
    sanitizeAgyModelEffortPair('', 'medium'),
    {model: '', effort: 'medium'}
  );

  // Inherited global effort must also be stripped when Master/Worker picks an effort-suffixed model
  const userBrokenCfg = {
    agyModel: 'gemini-4-neon-medium',
    agyEffort: 'medium',
    agyMasterModel: 'gemini-4-neon-high',
    agyMasterEffort: 'medium',
    agyWorkerModel: 'gemini-4-neon-medium',
    agyWorkerEffort: '',
    agyStageModels: {clay: 'gemini-pro-orchestrator-neon', views: 'gemini-2.5-pro'},
    agyStageEfforts: {views: 'high'},
  };
  assert.deepEqual(resolveEffectiveAgyModelConfig(userBrokenCfg, 'master'), {model: 'gemini-4-neon-high', effort: ''});
  assert.deepEqual(resolveEffectiveAgyModelConfig(userBrokenCfg, 'split'), {model: 'gemini-4-neon-medium', effort: ''});
  assert.deepEqual(resolveEffectiveAgyModelConfig(userBrokenCfg, 'clay'), {model: 'gemini-pro-orchestrator-neon', effort: ''});
  assert.deepEqual(resolveEffectiveAgyModelConfig(userBrokenCfg, 'views'), {model: 'gemini-2.5-pro', effort: 'high'});

  // 3. End-to-end mock agy CLI that strictly enforces --model / --effort conflict rejection
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mgem-agy-effort-conflict-'));
  const projectsDir = path.join(tmp, 'projects');
  const settingsFile = path.join(tmp, 'settings.json');
  const sessionFile = path.join(tmp, 'session.json');
  const mockAgyPath = path.join(tmp, 'mock-agy.mjs');
  const logFile = path.join(tmp, 'strict-calls.jsonl');
  await fs.mkdir(projectsDir, {recursive: true});

  const strictMockSource = `
import fs from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

const execFileAsync = promisify(execFile);
const args = process.argv.slice(2);
const logFile = process.env.MORPHOGEM_AGY_LOG || '';

if (args.includes('--version')) { console.log('agy 2.6.0-strict'); process.exit(0); }
if (args[0] === 'login' && args.includes('--status')) { console.log('Authenticated'); process.exit(0); }
if (args[0] === 'models') {
  console.log('Fetching available models...');
  console.log('gemini-4-neon-high\\tGemini 4 Neon (High)');
  console.log('gemini-4-neon-medium\\tGemini 4 Neon (Medium)');
  console.log('gemini-pro-orchestrator-neon\\tOrchestrator (Neon)');
  process.exit(0);
}

const getOpt = flag => {
  const i = args.indexOf(flag);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : '';
};

let rawIn = '';
for await (const chunk of process.stdin) rawIn += chunk.toString('utf8');
let promptText = rawIn;
try {
  const parsed = JSON.parse(rawIn.split(/\\r?\\n/).find(l => l.trim()) || '{}');
  if (parsed?.message?.content) promptText = parsed.message.content;
} catch {}

const header = promptText.split(/\\r?\\n/).find(l => l.trim().startsWith('#')) || '';
const role = header.includes('Master Studio') || header.includes('主控会话')
  ? 'master'
  : header.includes('Session 1/5') || header.includes('独立会话 [1/5]')
    ? 'split'
    : header.includes('Session 3/5') || header.includes('独立会话 [3/5]')
      ? 'clay'
      : 'scoring';
const modelArg = getOpt('--model');
const effortArg = getOpt('--effort');

if (logFile) {
  await fs.appendFile(logFile, JSON.stringify({role, modelArg, effortArg}) + '\\n', 'utf8');
}

// Simulate real agy CLI conflict rejection on suffixed, orchestrator, and unknown fixed-effort slugs
if (effortArg && (/(?:-(?:low|medium|high|xhigh|max))$/.test(modelArg) || modelArg.includes('orchestrator') || modelArg === 'custom-fixed-model')) {
  process.stderr.write(\`✖ invalid model selection (--model "\${modelArg}" --effort "\${effortArg}"): --model \${modelArg} conflicts with --effort=\${effortArg}\\n\`);
  process.exit(1);
}

const convId = role + '-ok-' + Math.random().toString(36).slice(2, 6);
process.stdout.write(JSON.stringify({event: 'init', conversation_id: convId}) + '\\n');
if (role === 'master') {
  const dispatchCli = ${JSON.stringify(DISPATCH_CLI_PATH)};
  await execFileAsync(process.execPath, [dispatchCli, 'dispatch', '--stage', 'split', '--task', 'Check split']);
  await execFileAsync(process.execPath, [dispatchCli, 'dispatch', '--stage', 'clay', '--task', 'Check clay']);
  await execFileAsync(process.execPath, [dispatchCli, 'dispatch', '--stage', 'scoring', '--task', 'Check scoring']);
}
process.stdout.write(JSON.stringify({
  event: 'result',
  result: {conversation_id: convId, status: 'SUCCESS', response: role + ' ok', usage: {total_tokens: 10}},
}) + '\\n');
`;
  await fs.writeFile(mockAgyPath, strictMockSource, 'utf8');

  const prevEnv = {
    MORPHOGEM_AGY_CLI: process.env.MORPHOGEM_AGY_CLI,
    MORPHOGEM_AGY_LOG: process.env.MORPHOGEM_AGY_LOG,
    MORPHOGEM_SETTINGS_FILE: process.env.MORPHOGEM_SETTINGS_FILE,
    BLENDER: process.env.BLENDER,
    MORPHOGEM_NO_BLENDER: process.env.MORPHOGEM_NO_BLENDER,
  };
  process.env.MORPHOGEM_AGY_CLI = mockAgyPath;
  process.env.MORPHOGEM_AGY_LOG = logFile;
  process.env.MORPHOGEM_SETTINGS_FILE = settingsFile;
  process.env.BLENDER = '';
  process.env.MORPHOGEM_NO_BLENDER = '1';

  const srv = await startMorphoGemServer({
    port: 0,
    host: '127.0.0.1',
    sessionOptions: {directory: projectsDir, stateFile: sessionFile},
  });
  const baseHeaders = {host: new URL(srv.url).host};

  try {
    const saveRes = await fetch(`${srv.url}/api/system/settings`, {
      method: 'POST',
      headers: {...baseHeaders, 'Content-Type': 'application/json'},
      body: JSON.stringify({
        agyModel: 'gemini-4-neon-medium',
        agyEffort: 'medium',
        agyMasterModel: 'gemini-4-neon-high',
        agyMasterEffort: 'medium',
        agyWorkerModel: 'gemini-4-neon-medium',
        agyWorkerEffort: 'medium',
        agyStageModels: {clay: 'gemini-pro-orchestrator-neon', scoring: 'custom-fixed-model'},
        agyStageEfforts: {scoring: 'high'},
      }),
    });
    assert.equal(saveRes.status, 200);

    const statusJson = await (await fetch(`${srv.url}/api/agy/status`, {headers: baseHeaders})).json();
    assert.deepEqual(
      statusJson.models.map(m => m.slug),
      ['gemini-4-neon-high', 'gemini-4-neon-medium', 'gemini-pro-orchestrator-neon']
    );
    assert.equal(statusJson.effectiveModels.master, 'gemini-4-neon-high');
    assert.equal(statusJson.effectiveEfforts.master, '');
    assert.equal(statusJson.effectiveEfforts.split, '');
    assert.equal(statusJson.effectiveEfforts.clay, '');
    assert.equal(statusJson.effectiveEfforts.scoring, 'high');

    const {proj, files, autoSplit, designs, views, models, scorers} = await setupSamplePipelineProject(tmp);
    const g = ensureNodeGraph(proj);
    autoSplit.data.bomParts = [{partId: 'head', partName: 'Head', surfaceType: 'organic', symmetryX: true, viewCount: 4}];
    autoSplit.data.completedStamp = nodeInputStamp(g, autoSplit.id);
    for (const d of designs) {
      d.data.image = await registerGraphDocument(proj, files, `${d.id}.png`, PNG_1X1, d.id);
      d.data.confirmed = true;
    }
    for (const pv of views) {
      for (const k of getViewKeysForNode(pv)) {
        pv.data.views[k] = await registerGraphDocument(proj, files, `${pv.id}_${k}.png`, PNG_1X1, `${pv.id}-${k}`);
      }
    }
    const fbxDoc = await registerGraphDocument(proj, files, `${models[0].id}.fbx`, Buffer.from('DUMMY_FBX'), models[0].id);
    models[0].data.candidates = [{...fbxDoc, id: 'c1', stage: 'clay', resources: []}];
    models[0].data.selectedId = 'c1';
    scorers[0].data.currentScore = 85;
    for (const pv of views) pv.data.confirmed = true; // routing fixture targets the mesh, not the 1px images

    const openRes = await fetch(`${srv.url}/api/session/open`, {
      method: 'POST',
      headers: {...baseHeaders, 'Content-Type': 'application/octet-stream'},
      body: (await packProject(proj, files)).bytes,
    });
    assert.equal(openRes.status, 200);

    const mRes = await fetch(`${srv.url}/api/agy/master/run`, {
      method: 'POST',
      headers: {...baseHeaders, 'Content-Type': 'application/json'},
      body: JSON.stringify({userMessage: 'Run with effort-suffixed models', locale: 'en'}),
    });
    const mJson = await mRes.json();
    assert.equal(mRes.status, 200, `Master run should succeed without effort conflict: ${JSON.stringify(mJson)}`);

    const calls = (await fs.readFile(logFile, 'utf8')).trim().split(/\r?\n/).map(l => JSON.parse(l));
    assert.deepEqual(
      calls.map(c => [c.role, c.modelArg, c.effortArg]),
      [
        ['master', 'gemini-4-neon-high', ''],
        ['split', 'gemini-4-neon-medium', ''],
        ['clay', 'gemini-pro-orchestrator-neon', ''],
        // Unknown non-suffixed fixed model tries with --effort high, then auto-retries without --effort
        ['scoring', 'custom-fixed-model', 'high'],
        ['scoring', 'custom-fixed-model', ''],
      ]
    );
  } finally {
    srv.server.closeAllConnections?.();
    await new Promise(resolve => srv.server.close(() => resolve()));
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await fs.rm(tmp, {recursive: true, force: true}).catch(() => {});
  }
});
