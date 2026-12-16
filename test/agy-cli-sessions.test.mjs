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
  nodeInputStamp,
  confirmClayAssemblyAndAdvanceToColoring,
} from '../public/node-graph.mjs';
import {
  buildStageSessionPrompt,
  buildGraphStatusSummary,
  buildMasterSessionPrompt,
  computeLockedNodesForStage,
} from '../public/node-graph-prompts.mjs';
import {startMorphoGemServer} from '../server.mjs';
import {findBlender} from '../server-blender.mjs';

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

    // Stage progression checks
    const selSplit = selectAgyStageExecution(g, null);
    assert.equal(selSplit.stage, 'split');

    autoSplit.data.bomParts = [{partId: 'head', partName: 'Head', surfaceType: 'organic', symmetryX: true, viewCount: 4}];
    autoSplit.data.completedStamp = nodeInputStamp(g, autoSplit.id);
    for (const d of designs) {
      d.data.image = await registerGraphDocument(proj, files, `${d.id}.png`, PNG_1X1, d.id);
      d.data.confirmed = true;
      d.data.completedStamp = nodeInputStamp(g, d.id);
    }
    const selViews = selectAgyStageExecution(g, null);
    assert.equal(selViews.stage, 'views');

    for (const pv of views) {
      for (const k of getViewKeysForNode(pv)) {
        pv.data.views[k] = await registerGraphDocument(proj, files, `${pv.id}_${k}.png`, PNG_1X1, `${pv.id}-${k}`);
      }
      pv.data.completedStamp = nodeInputStamp(g, pv.id);
    }
    const selClay = selectAgyStageExecution(g, null);
    assert.equal(selClay.stage, 'clay');

    // Verify all 5 stage prompts & locks in zh-CN + en
    const stageTargets = {
      split: [autoSplit.id],
      views: [views[0].id],
      clay: [models[0].id],
      uv_coloring: [models[0].id],
      scoring: [scorers[0].id],
    };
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
      for (const k of ['front', 'left', 'right', 'back']) {
        pv.data.views[k] = await registerGraphDocument(proj, files, `${pv.id}_${k}.png`, PNG_1X1, `${pv.id}-${k}`);
      }
    }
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
    const ac = new AbortController();
    const sseEvents = [];
    const ssePromise = (async () => {
      const sseRes = await fetch(`${srv.url}/api/agy/events`, {headers: baseHeaders, signal: ac.signal});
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

    // 4. Run all 5 stages into separate sessions (use userMessage on scoring to skip local Blender render on dummy FBX)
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

    ac.abort();
    await ssePromise;
    assert.ok(sseEvents.some(e => e.event === 'text-delta'), 'SSE must stream text-delta');
    assert.ok(sseEvents.some(e => e.event === 'tool-step'), 'SSE must stream tool-step');
    assert.ok(sseEvents.some(e => e.event === 'run-complete'), 'SSE must stream run-complete');
  } finally {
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

      // Verify /api/agy/run-closed-loop invokes clay + scoring in TWO distinct conversationIds!
      const mockAgyPath = path.join(tmp, 'mock-agy.mjs');
      await fs.writeFile(mockAgyPath, buildMockAgyCliSource(), 'utf8');
      const loopProjectsDir = path.join(tmp, 'loop_projects');
      await fs.mkdir(loopProjectsDir, {recursive: true});
      const prevAgy = process.env.MORPHOGEM_AGY_CLI;
      const prevNoBl = process.env.MORPHOGEM_NO_BLENDER;
      process.env.MORPHOGEM_AGY_CLI = mockAgyPath;
      delete process.env.MORPHOGEM_NO_BLENDER;
      const srv = await startMorphoGemServer({
        port: 0,
        host: '127.0.0.1',
        sessionOptions: {directory: loopProjectsDir, stateFile: path.join(tmp, 'loop_session.json')},
      });
      const hdr = {host: new URL(srv.url).host};
      try {
        // Reset models[0].params.stage back to clay before testing closed loop
        const curU = await unpackProject(await fs.readFile(mgemPath));
        getNode(curU.project.nodeGraph, models[0].id).params.stage = 'clay';
        const openBytes = (await packProject(curU.project, curU.files)).bytes;
        await fetch(`${srv.url}/api/session/open`, {
          method: 'POST',
          headers: {...hdr, 'Content-Type': 'application/octet-stream'},
          body: openBytes,
        });
        const loopRes = await fetch(`${srv.url}/api/agy/run-closed-loop`, {
          method: 'POST',
          headers: {...hdr, 'Content-Type': 'application/json'},
          body: JSON.stringify({targetNodeId: models[0].id, locale: 'zh-CN', maxIterations: 1}),
        });
        const loopJson = await loopRes.json();
        assert.equal(loopRes.status, 200, `Closed loop failed: ${JSON.stringify(loopJson)}`);
        assert.equal(loopJson.ok, true);
        assert.equal(loopJson.iterations, 1);

        const sessSnap = await (await fetch(`${srv.url}/api/agy/sessions`, {headers: hdr})).json();
        assert.ok(sessSnap.sessions.clay.conversationId, 'Closed loop must populate clay session');
        assert.ok(sessSnap.sessions.scoring.conversationId, 'Closed loop must populate scoring session');
        assert.notEqual(
          sessSnap.sessions.clay.conversationId,
          sessSnap.sessions.scoring.conversationId,
          'Clay modeling and scoring audit MUST use distinct isolated conversationIds'
        );
      } finally {
        await new Promise(resolve => srv.server.close(() => resolve()));
        if (prevAgy === undefined) delete process.env.MORPHOGEM_AGY_CLI;
        else process.env.MORPHOGEM_AGY_CLI = prevAgy;
        if (prevNoBl === undefined) delete process.env.MORPHOGEM_NO_BLENDER;
        else process.env.MORPHOGEM_NO_BLENDER = prevNoBl;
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

  try {
    assert.equal(AGY_MASTER_SESSION_META.id, 'master');
    const {proj, files, autoSplit, designs, views} = await setupSamplePipelineProject(tmp);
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
    const ac = new AbortController();
    const sseEvents = [];
    const ssePromise = (async () => {
      const sseRes = await fetch(`${srv.url}/api/agy/events`, {headers: baseHeaders, signal: ac.signal});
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

    ac.abort();
    await ssePromise;
    assert.ok(sseEvents.some(e => e.event === 'dispatch-start' && e.stage === 'split'));
    assert.ok(sseEvents.some(e => e.event === 'dispatch-complete' && e.stage === 'views'));
    assert.ok(sseEvents.some(e => e.event === 'run-complete' && e.stage === 'master'));
  } finally {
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
  ];
  for (const rel of files) {
    const content = await fs.readFile(path.join(REPO_ROOT, rel), 'utf8');
    assert.ok(!JP_KR_REGEX.test(content), `Found forbidden JP/KR characters in ${rel}`);
    assert.ok(!PERSONAL_DRIVE_REGEX.test(content), `Found hardcoded drive path in ${rel}`);
  }
});
