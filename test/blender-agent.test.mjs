import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createMasterLedger} from '../server/server-master-ledger.mjs';
import {createAgySessionManager} from '../server/server-agy-cli.mjs';
import {recordArtifact} from '../scripts/agent-artifacts.mjs';
import {encodeRgbaPng} from '../scripts/mask-and-ratio-guides.mjs';
import {agentWorkspace,createBlenderRun,observeProgress,partFeedback,shouldReviewParts} from '../server/server-blender-agent.mjs';
import {observeDelivery} from './agent-refinement.test.mjs?fixture';
import {readReceipt} from '../scripts/agent-route.mjs';
import {evaluateBlindCriticResponse,stageRubric} from '../scripts/agent-critic.mjs';
import {readPolicy,requiredAudits,writeStageAudit} from '../scripts/agent-quality.mjs';
import {digest} from '../scripts/master-schema.mjs';
import {fileState} from '../server/server-project-tx.mjs';
import {createNewProject, packProject, unpackProject} from '../public/mgem-project.mjs';
import {registerGraphDocument} from '../public/node-graph.mjs';
import {agentCommand, checkpoint, prepareColoringProjection, readSelection, resolveMetricFrame} from '../scripts/blender-agent.mjs';
import {createHash, randomUUID} from 'node:crypto';

test('Stage B reuses complete clay geometry, exports missing views, and isolates Stage A failures', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mg-registration-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  const current = {id: randomUUID(), stage: 'clay'};
  const source = path.join(dir, current.id);
  const input = path.join(source, 'model.fbx');
  const geo = path.join(source, 'geometry');
  await fs.mkdir(geo, {recursive: true});
  const clayRenders = path.join(source, 'renders.json');
  await fs.writeFile(clayRenders, '{}');
  await fs.writeFile(path.join(geo, 'scene_bounds.json'), '{}');
  await fs.writeFile(path.join(geo, 'front.npz'), '');
  for (const scenario of ['reuse', 'no-key', 'compose', 'failed-registration']) {
    const folder = path.join(dir, scenario);
    const aligned = path.join(folder, '.gate-snapshot', 'aligned_refs', 'ref_front.png');
    await fs.mkdir(path.dirname(aligned), {recursive: true});
    await fs.writeFile(aligned, 'original');
    const projectable = {front: aligned};
    const original = path.join(folder, 'projection.json');
    await fs.writeFile(original, JSON.stringify(projectable));
    if (scenario === 'no-key') await fs.unlink(path.join(geo, 'front.npz'));
    const warnings = [], calls = [];
    const run = async (bin, args) => {
      const arg = flag => args[args.indexOf(flag) + 1];
      if (bin === 'blender') {
        assert.equal(path.basename(arg('--python')), 'agent_geometry.py');
        assert.deepEqual(args.slice(-3), [input, path.join(folder, 'pre_geometry'), 'front']);
        calls.push('geometry');
        return;
      }
      assert.equal(bin, 'vision');
      const out = arg('--out-dir');
      await fs.mkdir(out, {recursive: true});
      if (path.basename(args[1]) === 'agent_coloring_register.py') {
        calls.push('register');
        assert.equal(arg('--refs'), original);
        assert.equal(arg('--clay-renders'), clayRenders);
        assert.equal(arg('--geometry-dir'), scenario === 'reuse' ? geo : path.join(folder, 'pre_geometry'));
        if (scenario === 'failed-registration') throw Error('offline');
      } else {
        assert.equal(path.basename(args[1]), 'agent_coloring_repaint.py');
        calls.push(arg('--mode'));
        if (arg('--mode') === 'prepare') {
          await fs.writeFile(path.join(out, 'stage_a_plan.json'), JSON.stringify({views: {front: {
            guide_path: 'guide.png', mask_path: 'mask.png', source_ref: aligned, prompt_hint: 'Fill mask',
          }}}));
          return;
        }
        assert.deepEqual(JSON.parse(await fs.readFile(arg('--repainted-map'))), {front: path.join(out, 'repaint_front.png')});
      }
      const front = {path: path.join(out, 'reg_front.png'), meta_npz: path.join(out, 'reg_front_meta.npz'),
        registered: true, stats: {stage_a_needed: scenario !== 'reuse'}};
      await fs.writeFile(front.path, '');
      await fs.writeFile(front.meta_npz, '');
      await fs.writeFile(path.join(out, 'registered_projection.json'), JSON.stringify({front}));
    };
    const generateImage = async (_, file) => {
      calls.push('generate');
      if (scenario === 'no-key') throw Error('No key');
      const request = JSON.parse(await fs.readFile(file));
      assert.deepEqual(request.references, ['guide.png', 'mask.png', aligned]);
      await fs.writeFile(path.join(path.dirname(file), request.output), '');
    };
    const result = await prepareColoringProjection({dir, folder, current, input, projectable, warnings,
      blender: 'blender', visionPython: async () => 'vision', run, generateImage, coloringMode: 'direct'});
    assert.deepEqual(calls, {
      reuse: ['register'], 'failed-registration': ['geometry', 'register'],
      'no-key': ['geometry', 'register', 'prepare', 'generate'],
      compose: ['geometry', 'register', 'prepare', 'generate', 'compose'],
    }[scenario]);
    assert.equal(warnings.length, ['failed-registration', 'no-key'].includes(scenario) ? 1 : 0);
    assert.equal(result, scenario === 'failed-registration' ? original :
      path.join(folder, scenario === 'compose' ? 'stage_a' : 'registered_refs', 'registered_projection.json'));
    assert.equal(await fs.readFile(aligned, 'utf8'), 'original');
    assert.equal(await fs.readFile(original, 'utf8'), JSON.stringify(projectable));
  }
});

test('Render-to-Paint uses locked cameras, palette anchor and per-view Stage B fallback', async t => {
  const override = process.env.MORPHOGEM_R2P_VIEWS;
  t.after(() => {
    if (override === undefined) delete process.env.MORPHOGEM_R2P_VIEWS;
    else process.env.MORPHOGEM_R2P_VIEWS = override;
  });
  delete process.env.MORPHOGEM_R2P_VIEWS;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mg-r2p-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  const current = {id: randomUUID(), stage: 'clay'};
  const geo = path.join(dir, current.id, 'geometry');
  const input = path.join(dir, current.id, 'model.fbx');
  await fs.mkdir(geo, {recursive: true});
  const refs = {};
  for (const view of ['front', 'bottom', 'side', 'top', 'back', 'iso']) {
    refs[view] = path.join(dir, view + '.png');
    await fs.writeFile(refs[view], view);
  }
  for (const v of ['front', 'bottom', 'left']) await fs.writeFile(path.join(geo, v + '.npz'), '');
  const read = async file => JSON.parse(await fs.readFile(file));
  const write = (file, data) => fs.writeFile(file, JSON.stringify(data));
  const complex = {object_count: 4, total_triangles: 2500};
  for (const key of ['MORPHOGEM_AGENT_ROLE', 'MORPHOGEM_COLORING_MODE']) {
    const previous = process.env[key];
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  for (const [name, mode, stats, bounds, expectPaint] of [
    ['trusted', 'auto', {reg_iou: 0.88}, {}, false],
    ['forced', 'r2p', {}, {}, true],
    ['gate', 'auto', {}, {}, true],
    ['only-refs', 'auto', {}, {}, true],
    ['ratio', 'auto', {rejected_ratio: 0.08}, {}, true],
    ['stage-a', 'auto', {stage_a_needed: true}, {}, true],
    ['low-iou', 'auto', {reg_iou: 0.879}, {}, true],
    ['triangles', 'auto', {}, complex, true],
    ['objects', 'auto', {registered_iou: 0.939}, {object_count: 4}, true],
    ['boundary', 'auto', {reg_iou: 0.94}, {object_count: 4, total_triangles: 2499}, false],
    ['empty-pack', 'r2p', {}, {}, true],
    ['direct', 'direct', {rejected_ratio: 0.1}, complex, false],
    ['override', 'r2p', {}, {}, true],
    ['builder', undefined, {rejected_ratio: 0.1}, complex, true],
    ['host', undefined, {rejected_ratio: 0.1}, complex, false],
    ['concept', 'r2p', {}, {}, true],
  ]) {
    const folder = path.join(dir, name);
    await fs.mkdir(folder);
    const concept = name === 'concept' ? path.join(dir, '0-source_image-concept.jpg') : refs.iso;
    if (name === 'concept') {
      await fs.writeFile(path.join(dir, '1-source_image-later.png'), 'later');
      await fs.writeFile(concept, 'original');
    }
    const projectable = name === 'only-refs' ? {} : {front: refs.front, bottom: refs.bottom};
    const gate = {views: {iso: {projection: 'rejected'}}};
    if (name === 'gate') {
      gate.views.top = {projection: 'rejected'};
      refs.right = refs.side;
      refs.left = projectable.left = path.join(dir, 'left.png');
      await fs.writeFile(refs.left, 'left');
    } else {
      delete refs.left;
      delete refs.right;
    }
    await write(path.join(folder, 'projection.json'), projectable);
    await write(path.join(geo, 'scene_bounds.json'), bounds);
    const out = path.join(folder, 'render_to_paint');
    const registered = path.join(folder, 'registered_refs', 'registered_projection.json');
    const projection = path.join(out, 'r2p_projection.json');
    const calls = [], requests = [], warnings = [];
    const order = ['front', 'left', 'top'];
    if (name === 'override') process.env.MORPHOGEM_R2P_VIEWS = 'front, left,top';
    else {
      delete process.env.MORPHOGEM_R2P_VIEWS;
      if (name === 'builder') process.env.MORPHOGEM_R2P_VIEWS = 'front';
      order.push('back', 'iso', 'iso_back', 'underside', 'right');
    }
    const run = async (bin, args) => {
      const arg = flag => args[args.indexOf(flag) + 1];
      if (bin === 'blender') {
        calls.push('geometry');
        assert.equal(path.basename(arg('--python')), 'agent_geometry.py');
        assert.deepEqual(args.slice(-3), [input, path.join(folder, 'pre_geometry'), order.join(',')]);
        return;
      }
      if (path.basename(args[1]) === 'agent_coloring_register.py') {
        calls.push('register');
        await fs.mkdir(arg('--out-dir'));
        const entry = v => ({path: refs[v], registered: true, meta_npz: path.join(geo, v + '.npz'), stats});
        await write(registered, Object.fromEntries(Object.keys(projectable).map(v => [v, entry(v)])));
        return;
      }
      assert.equal(path.basename(args[1]), 'agent_render_to_paint.py');
      assert.equal(arg('--out-dir'), out);
      assert.equal(arg('--geometry-dir'), path.join(folder, 'pre_geometry'));
      assert.deepEqual(await read(arg('--source-refs')), refs);
      assert.equal(arg('--concept-path'), concept);
      if (arg('--mode') === 'validate') {
        const v = arg('--view');
        assert.equal(arg('--painted-path'), path.join(out, 'painted_' + v + '.png'));
        assert.equal(requests.at(-1).output, path.basename(arg('--painted-path')));
        calls.push('validate-' + v);
        const reject = name === 'forced' && (v === 'front' || (v === 'top' && !requests.at(-1).prompt.includes('pixel-for-pixel')));
        return {stdout: JSON.stringify({ok: !reject, reason: reject ? 'low IoU' : null})};
      }
      calls.push(arg('--mode'));
      if (arg('--mode') === 'prepare') {
        assert.equal(arg('--views'), order.join(','));
        const views = Object.fromEntries(order.map(v => [v, {
          guide_path: v + '-guide.png', edges_path: 'edges_' + v + '.png', prompt_hint: 'Lock camera',
        }]));
        await write(path.join(out, 'r2p_plan.json'), {order, views});
        return;
      }
      const map = await read(arg('--painted-map'));
      const packed = {};
      if (name !== 'only-refs') {
        assert.equal(arg('--fallback-manifest'), registered);
        assert.deepEqual(map.bottom, {path: ''});
        const fallback = await read(arg('--fallback-manifest'));
        for (const [v, item] of Object.entries(fallback)) {
          if (map[v].path === '') packed[v] = {...item, source: 'fallback_stage_b'};
        }
      } else assert.ok(!args.includes('--fallback-manifest'));
      for (const v of order) {
        if (v === 'left' || (name === 'forced' && ['front', 'back'].includes(v))) {
          assert.deepEqual(map[v], {path: ''});
          continue;
        }
        assert.equal(map[v].path, path.join(out, 'painted_' + v + '.png'));
        if (name === 'forced' && v === 'underside') {
          await write(path.join(out, 'r2p_report.json'), {views: {
            underside: {reason: 'low IoU'}, left: {status: 'skipped', reason: 'missing paint'},
          }});
          continue;
        }
        packed[v] = {...map[v], registered: true, meta_npz: path.join(geo, 'front.npz')};
      }
      await write(projection, name === 'empty-pack' ? {} : packed);
    };
    const generateImage = async (_, file) => {
      const request = await read(file);
      requests.push(request);
      if (name === 'forced' && request.output === 'painted_back.png') throw Error('provider unavailable');
      if (request.output === 'painted_left.png') throw Error('ImagePaths maxItems: got 5, want 3');
      await fs.writeFile(path.join(out, request.output), '');
    };
    if (mode === undefined) {
      process.env.MORPHOGEM_AGENT_ROLE = name;
      process.env.MORPHOGEM_COLORING_MODE = 'direct';
    }
    const result = await prepareColoringProjection({dir, folder, current, input, projectable, refs, gate,
      coloringMode: mode, warnings, blender: 'blender', visionPython: async () => 'vision', run, generateImage});
    if (name === 'builder') {
      assert.match(warnings.shift() ?? '', /Builder cannot bypass Render-to-Paint with direct mode.*using auto/);
      assert.match(warnings.shift() ?? '', /Builder cannot override MORPHOGEM_R2P_VIEWS/);
    }
    if (name === 'host') assert.deepEqual(warnings, []);
    assert.equal(result, expectPaint && name !== 'empty-pack' ? projection : registered, name + JSON.stringify(warnings));
    const validated = name === 'forced' ? ['front', 'front', 'top', 'top', 'iso', 'iso_back', 'underside', 'right']
      : order.filter(v => v !== 'left');
    assert.deepEqual(calls, [...(name === 'only-refs' ? [] : ['register']),
      ...(expectPaint ? ['geometry', 'prepare', ...validated.map(v => 'validate-' + v), 'pack'] : [])]);
    if (!expectPaint) continue;
    assert.match(warnings.join('\n'), /left: ImagePaths maxItems: got 5, want 3/);
    if (name === 'forced') {
      assert.match(warnings[0], /front: validation failed after retry: low IoU/);
      assert.match(warnings[2], /back: provider unavailable/);
      assert.match(warnings[3], /underside: low IoU/);
      assert.match(warnings[4], /primary view front fell back to Stage B/);
      assert.match(warnings[5], /primary view left skipped.*missing paint/);
      assert.deepEqual(requests[1].references, ['front-guide.png', concept]);
      assert.deepEqual(requests[3].references, ['top-guide.png', concept, refs.top]);
      assert.deepEqual(requests[4].references, ['top-guide.png', concept]);
      for (const request of requests.slice(5)) assert.equal(request.references[2], path.join(out, 'painted_top.png'));
      continue;
    }
    assert.equal(warnings.length, ['empty-pack', 'gate'].includes(name) ? 2 : 1);
    if (name === 'gate') {
      assert.match(warnings[1], /primary view left fell back to Stage B/);
      const packed = await read(result);
      assert.equal(packed.left.source, 'fallback_stage_b');
      assert.equal(packed.left.path, refs.left);
      assert.equal(packed.top.path, path.join(out, 'painted_top.png'));
    }
    assert.equal(requests.length, order.length);
    for (const [i, v] of order.entries()) {
      const images = requests[i].references;
      if (v === 'underside') assert.match(requests[i].prompt, /dark ground-facing.*No front logos, text/);
      if (['back', 'iso_back'].includes(v)) assert.match(requests[i].prompt, /Continue the material finish, surface detailing and rear structure paint scheme from Images 2 and 3/);
      assert.ok(images.length <= 3);
      assert.ok(!images.some(file => /^edges_.*\.png$/i.test(path.basename(file))));
      assert.deepEqual(images, [v + '-guide.png', concept, i ? path.join(out, 'painted_front.png') : refs.front]);
    }
  }
});

test('build coloring blocks reference projection even with the explicit build override', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mg-build-coloring-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  const key = 'MORPHOGEM_ALLOW_BUILD_COLORING', previous = process.env[key];
  t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  delete process.env[key];
  const build = () => agentCommand(dir, 'guard', 'build', 'coloring');
  const draft = path.join(dir, 'build.py');
  await fs.writeFile(draft, 'pass');
  await assert.rejects(build(), /first complete clay/);
  await fs.writeFile(path.join(dir, 'refs.json'), JSON.stringify({front: 'front.png'}));
  await assert.rejects(build(), /请改用 coloring.*Use coloring/);
  process.env[key] = '1';
  await assert.rejects(build(), /first complete clay/);
  for (const code of ['bake_authored_360_coloring()', 'project_norm_coords_to_view_uv()', 'aligned_refs',
    'im = bpy.data.images.load("ref.png")\nfor pixel in im.pixels: pass']) {
    await fs.writeFile(draft, code);
    await assert.rejects(build(), /Manual projection.*Use coloring/);
  }
});

test('coloring board pairs only verified renders with matching trusted aligned reference bytes', async t => {
  const {coloringOrthoPairs} = await import('../scripts/agent-studio-workers.mjs');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mg-pairs-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  const asset = {id: randomUUID(), stage: 'coloring', qualityProtocol: 3, gateKey: randomUUID()};
  const cpDir = path.join(dir, asset.id);
  const snapDir = path.join(cpDir, '.gate-snapshot');
  const aligned = path.join(snapDir, 'aligned_refs');
  await fs.mkdir(aligned, {recursive: true});
  const digest = bytes => createHash('sha256').update(bytes).digest('hex');
  const gate = JSON.stringify({trusted_geometry_views: ['front', 'top'], trusted_projection_views: ['front', 'top'],
    views: {front: {geometry: 'trusted', projection: 'trusted'}, top: {geometry: 'trusted', projection: 'trusted'},
      left: {geometry: 'rejected', projection: 'rejected'}}});
  asset.evidenceHashes = {'.gate-snapshot/view_gate.json': digest(gate)};
  await fs.writeFile(path.join(snapDir, 'view_gate.json'), gate);
  await fs.writeFile(path.join(cpDir, 'refs.json'), JSON.stringify({front: 'raw', left: 'raw', top: 'raw'}));
  const parsedDiag = {gate_binding: {gate_revision: 1, trusted_hash: 'a'.repeat(64), aligned_hashes: {}}};
  for (const v of ['front', 'left', 'top']) {
    await fs.writeFile(path.join(aligned, `ref_${v}.png`), v);
    parsedDiag.gate_binding.aligned_hashes[v] = digest(v);
  }
  const verifiedFiles = ['diagnostics.json', 'render_front.png', 'render_left.png'];
  const getPairs = () => coloringOrthoPairs({dir, asset, cpDir, verifiedFiles, parsedDiag});
  const ref = path.join(aligned, 'ref_front.png');
  assert.deepEqual(await getPairs(), [{view: 'front', ref, render: path.join(cpDir, 'render_front.png')}]);
  await fs.writeFile(ref, 'changed');
  assert.deepEqual(await getPairs(), []);
});

test('metric targets follow BOM then the same blueprint, never mesh measurements', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mg-frame-'));
  t.after(() => fs.rm(dir, {recursive:true, force:true}));
  let viewId = randomUUID();
  const current = {id: randomUUID(), parent:randomUUID(), stage:'clay', partId:'tower'};
  const resolve = () => resolveMetricFrame(dir, viewId, 'tower', current);
  const write = async (file, value) => {
    await fs.mkdir(path.dirname(file), {recursive:true});
    await fs.writeFile(file, JSON.stringify(value));
  };
  await write(path.join(dir, current.id, 'geometry', 'scene_bounds.json'),
    {min:[0,0,0], max:[9,9,9], size:[9,9,9]});
  const lock = source => write(path.join(dir,'view-gates',viewId,'rulers.json'), {
    ok:true, part_id:'tower', dimensions:[2,3,4], scale_source:source, origin_mode:'bottom_center',
  });
  await lock('existing_mesh');
  assert.equal((await resolve()).sizeM, 1);
  await lock('estimated_default');
  assert.deepEqual((await resolve()).dimensions, [2,3,4]);
  assert.equal((await resolveMetricFrame(dir, randomUUID(), 'tower', current)).sizeM, 1);
  const run = randomUUID();
  await fs.writeFile(path.join(dir,'tower.png'), encodeRgbaPng(2,2,new Uint8Array(16).fill(255)));
  const bom = async part => {
    const plan = await recordArtifact(dir,run,{stage:'bom',dimensions:[4,8,6],units:'m',
      parts:[{id:'tower',name:'Tower',surfaceType:'hard_surface',relativeSize:.25,...part}]});
    const tower = {partId:'tower',partName:'Tower'};
    const design = await recordArtifact(dir,run,{...tower,stage:'part_design',images:{design:'tower.png'}},{parent:plan.id});
    const views = await recordArtifact(dir,run,{...tower,stage:'part_views',images:{front:'tower.png'}},{parent:design.id});
    viewId = current.parent = views.id;
    await lock('estimated_default');
  };
  await bom({});
  assert.equal((await resolve()).sizeM, 2);
  await bom({size:3});
  assert.equal((await resolve()).sizeM, 3);
  await bom({size:3, dimensions:[1,2,3]});
  assert.deepEqual((await resolve()).dimensions, [1,2,3]);
});

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(),'mg agent test '));
  const oldSettings=process.env.MORPHOGEM_SETTINGS_FILE;
  process.env.MORPHOGEM_SETTINGS_FILE=path.join(directory,'settings.json');
  t.after(async () => {
    if (oldSettings===undefined) delete process.env.MORPHOGEM_SETTINGS_FILE;
    else process.env.MORPHOGEM_SETTINGS_FILE=oldSettings;
    await fs.rm(directory,{recursive:true,force:true});
  });
  const project = createNewProject({preset:'blender_mcp_auto_pipeline'});
  const active = {directory, id:project.id, path:path.join(directory,'demo.mgem')};
  const files = new Map();
  const source = project.nodeGraph.nodes.find(n => n.type === 'source_image');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=','base64');
  source.data.image = await registerGraphDocument(project,files,'source.png',png,source.id);
  const bytes = (await packProject(project,files)).bytes;
  await fs.writeFile(active.path,bytes);
  return {active,bytes};
}

test('Blender rejects an unprobed CLI, keeps node execution isolated and rebinds changed inputs', async t => {
  const {active,bytes} = await fixture(t);
  const {directory}=active;
  const cli=path.join(directory,'mock-agy.mjs');
  const old=process.env.MORPHOGEM_AGY_CLI;
  process.env.MORPHOGEM_AGY_CLI=cli;
  t.after(()=>{
    if (old===undefined) delete process.env.MORPHOGEM_AGY_CLI;
    else process.env.MORPHOGEM_AGY_CLI=old;
  });
  const mgr = createAgySessionManager({sessionMgr:{getState:()=>({active})}});
  t.after(()=>mgr.close());
  await fs.writeFile(cli, `import fs from 'node:fs/promises';
    let data=''; for await (const chunk of process.stdin) data+=chunk;
    const prompt=JSON.parse(data).message.content;
    const dir=process.env.MORPHOGEM_AGENT_DIR;
    await fs.appendFile('calls',JSON.stringify({dir,prompt,resumed:process.argv.includes('--conversation')})+'\\n');
    console.log(JSON.stringify({event:'result',result:{status:'SUCCESS',conversation_id:'mock',response:'<!-- MORPHOGEM_GOAL_COMPLETE -->'}}));`);
  const calls = async () => (await fs.readFile(path.join(directory,'calls'),'utf8')).trim().split('\n').map(line=>JSON.parse(line));
  const run = (userMessage, params={}) => mgr.runMasterSession({blenderAgent:true,goalMode:true,maxGoalRounds:6,userMessage,...params});
  await assert.rejects(run('test',{intentStage:'clay'}),{statusCode:400});
  const result = await run('test');
  assert.equal(result.goalStatus,'runtime_incompatible');
  assert.equal(result.goalRoundsRan,0);
  assert.match(result.session.lastError,/MCP.*CLI · API Keys/);
  assert.ok(result.session.logs.some(e=>e.kind==='error' && e.text===result.session.lastError));
  assert.deepEqual(result.dispatches,[]);
  await assert.rejects(calls(),{code:'ENOENT'});
  const before=await agentWorkspace(active.path);
  assert.deepEqual(await fs.readFile(active.path),Buffer.from(bytes));
  await run('node question',{blenderAgent:false,goalMode:false});
  const node = (await calls()).at(-1);
  assert.equal(node.dir,undefined);
  assert.equal(node.resumed,false);
  assert.doesNotMatch(node.prompt,/Blender Agent \|/);
  const {project,files} = await unpackProject(bytes);
  const src = project.nodeGraph.nodes.find(n => n.type === 'source_image');
  const changed = encodeRgbaPng(2,2,new Uint8Array(16).fill(255));
  src.data.image = await registerGraphDocument(project,files,'other.png',changed,src.id);
  await fs.writeFile(active.path,(await packProject(project,files)).bytes);
  const changedRun=await run('changed',{maxGoalRounds:1});
  assert.equal(changedRun.goalStatus,'waiting_user');
  assert.equal(changedRun.goalRoundsRan,0);
  assert.deepEqual(changedRun.dispatches,[]);
  const after=await agentWorkspace(active.path);
  assert.notEqual(after.inputVersion,before.inputVersion);
  assert.notEqual(after.dir,before.dir);
  const tasks=await fs.readdir(path.join(active.directory,'work','master'),{withFileTypes:true});
  const ids=tasks.filter(d=>d.isDirectory() && /^[a-f0-9-]{36}$/.test(d.name)).map(d=>d.name);
  assert.equal(ids.length,1);
  const state=await createMasterLedger({projectDir:active.directory,projectId:active.id,taskId:ids[0],existingOnly:true}).state();
  assert.equal(state.userGate.kind,'input');
  assert.equal(state.inputVersion,before.inputVersion);
  assert.equal(state.observedDigest,after.inputDigest);
  assert.notEqual(state.inputDigest,state.observedDigest);
  assert.equal((await calls()).length,1,'only the non-Blender node may invoke this CLI');
});

test('a high paint score cannot immediately close Goal on a newly flagged FBX', () => {
  const hit={view:'back',name:'Radar',bbox:[0,1,80,88],review_edge_pct:42,color_outlier_pct:19};
  const asset={id:'version',createdBy:'run',score:95,fingerprint:'mesh',review:{partCount:1,measured:3,geometry:[hit],color:[hit],boards:['part_review_1.png']}};
  const seen=new Set();
  assert.equal(shouldReviewParts(asset,'different',seen),false);
  assert.equal(shouldReviewParts(asset,'run',seen),true);
  assert.equal(shouldReviewParts(asset,'run',seen),false);
  assert.equal(shouldReviewParts({...asset,fingerprint:'new'},'run',seen),true);
  assert.match(partFeedback(asset),/Radar .*42%/);
  assert.match(partFeedback(asset,'en'),/color outliers.*19%/);
  assert.equal(partFeedback({}), '');
});

test('scored progress rewards local fixes, not repeated or regressing geometry', () => {
  const state={seen:new Set(),best:new Map(),stale:0};
  const base={stage:'clay',score:81,missing:30,fingerprint:'a'};
  assert.equal(observeProgress(state,base),'continue');
  observeProgress(state,{...base,fingerprint:'b',score:80});
  assert.equal(observeProgress(state,base),'change');
  assert.equal(observeProgress(state,{...base,fingerprint:'c',missing:10}),'continue');
  assert.equal(state.stale,0);
  assert.deepEqual(Array.from({length:4},()=>observeProgress(state,base)),['continue','change','change','pause']);
});

test('real Blender: publish a reviewed cube, resume, reject stale and corrupted versions', {skip:process.env.MG_AGENT_REAL!=='1'}, async t => {
  const {active,bytes} = await fixture(t);
  const start=userMessage=>createBlenderRun({projectPath:active.path,projectDir:active.directory,
    appRoot:process.cwd(),userMessage,locale:'en',assertCurrent(){}});
  const direct=await start('build cube'),dir=direct.env.MORPHOGEM_AGENT_DIR;
  await fs.writeFile(path.join(dir,'build.py'),'bpy.ops.mesh.primitive_cube_add(size=1, location=(0,0,0.5))');
  const draft=await agentCommand(dir,direct.run,'build');
  assert.equal(draft.score,null);
  assert.equal((await direct.finishTurn()).deliverable,false);
  assert.deepEqual(await fs.readFile(active.path),Buffer.from(bytes));
  if (process.env.MG_AGENT_LOOKDEV) {
    const current=await readSelection(dir);
    const inspection = await agentCommand(dir,'inspection','inspect');
    assert.equal(inspection.partCount,1);
    assert.equal(inspection.measured,0);
    assert.deepEqual(await readSelection(dir),current);
    assert.ok((await fs.stat(path.join(inspection.folder,'geometry','iso.png'))).size > 100);
  }
  const project = async () => (await unpackProject(await fs.readFile(active.path))).project;
  const preview = async () => (await project()).nodeGraph.nodes.filter(n=>n.data?.agentAsset);
  // A unit cube has the same silhouette from all five orthographic cameras.
  const rgba=new Uint8Array(256*256*4).fill(255);
  for(let y=32;y<224;y++) for(let x=32;x<224;x++) rgba.set([100,136,168,255],4*(256*y+x));
  await fs.writeFile(path.join(dir,'cube.png'),encodeRgbaPng(256,256,rgba));
  const record=async manifest=>{
    await fs.writeFile(path.join(dir,'stage.json'),JSON.stringify(manifest));
    await agentCommand(dir,direct.run,'record','stage.json');
  };
  await record({stage:'bom',parts:[{id:'cube',name:'Cube',surfaceType:'hard_surface'}]});
  await record({stage:'part_views',partId:'cube',partName:'Cube',images:Object.fromEntries(
    ['front','left','right','back','top'].map(role=>[role,'cube.png']))});
  // Only the external reviewer is simulated. Keep the measured score and files.
  async function review(run,{id}) {
    const receipt=await readReceipt(dir,id),settings=await readPolicy(dir,run);
    const {stage,qualityProtocol:protocol}=receipt;
    assert.ok(Number.isFinite(receipt.score),JSON.stringify(receipt.warnings));
    const board=await fs.readFile(path.join(dir,id,'render_iso.png'));
    const rubric=Object.fromEntries(stageRubric(stage,protocol).keys.map(k=>[k,10]));
    const verdict=evaluateBlindCriticResponse(stage,'123456',{proof:'123456',rubric,defects:[]},{protocol});
    const reviews=Object.fromEntries(requiredAudits(receipt).map(role=>[role,
      {model:'fixture',track:'cli',board,...(role==='blind_audit'?{verdict}:{passed:true})}]));
    const gate=path.join(dir,'view-gates',receipt.viewId,'view_gate.json');
    const q=await writeStageAudit(dir,receipt,settings,{policyDigest:digest(settings),
      gateDigest:digest([receipt.viewId,fileState(gate).hash]),reviews});
    assert.ok(q.passed,JSON.stringify({q,score:receipt.score,warnings:receipt.warnings}));
  }
  const asset=await agentCommand(dir,direct.run,'build');
  assert.equal(asset.faces,6);
  assert.ok(asset.previewPath);
  assert.equal((await direct.finishTurn()).deliverable,false);
  await review(direct.run,asset);
  const delivery=await observeDelivery(direct,active.path);
  assert.equal((await preview()).length,0);
  await delivery.publish();
  const current=await readSelection(dir);
  assert.equal(current.id,asset.id);
  async function restore() {
    const resumed=await start('restore');
    assert.equal(resumed.workspaceKey,direct.workspaceKey);
    await agentCommand(dir,resumed.run,'select',(await readSelection(dir)).id);
    await (await observeDelivery(resumed,active.path)).publish();
  }
  assert.equal((await preview()).length,1);
  const before = await fs.readFile(active.path);
  await assert.rejects(agentCommand(dir,'invalid','select','00000000-0000-0000-0000-000000000000'),{code:'ENOENT'});
  await assert.rejects(agentCommand(dir,'invalid','select','../other'),/Invalid checkpoint/);
  assert.deepEqual(await readSelection(dir),current);
  const idle=await start('no action');
  assert.equal((await idle.finishTurn()).deliverable,false);
  assert.deepEqual(await fs.readFile(active.path),before);
  if (process.env.MG_AGENT_LOOKDEV) {
    for (const stage of ['coloring','material']) {
      const lookdev=await start(stage);
      const result=await agentCommand(dir,lookdev.run,stage,undefined,undefined,
        {generateImage:async()=>{throw Error('Offline test');}});
      assert.equal(result.texturePaths.length,1);
      assert.equal(result.stage,stage);
      assert.ok(Number.isFinite(result.score));
      assert.ok((await fs.stat(path.join(dir,result.id,'model.blend'))).size > 0);
      await review(lookdev.run,result);
      await restore();
      assert.equal((await preview())[0].data.candidates[0].resources.length,1);
    }
    await agentCommand(dir,'rollback','select',current.id);
  }
  await restore();
  assert.equal((await preview()).length,1);
  const cand = (await preview())[0].data.candidates[0];
  assert.equal(cand.sha256,asset.sha256);
  assert.equal(cand.previewImage.sha256,asset.resources['render_front.png']);
  const original = await fs.readFile(asset.previewPath);
  await fs.appendFile(asset.previewPath,'invalid');
  await assert.rejects(checkpoint(dir,current.id),/preview changed/);
  await fs.writeFile(asset.previewPath,original);
  await fs.appendFile(asset.fbxPath,'invalid');
  await assert.rejects(checkpoint(dir,current.id),/does not match/);
  const prior = await fs.readFile(active.path);
  await assert.rejects(restore(),/does not match/);
  assert.deepEqual(await fs.readFile(active.path),prior);
});
