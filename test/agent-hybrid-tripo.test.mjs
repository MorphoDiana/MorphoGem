import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {modelSettings, coloringEngines, tripoQualities, tripoTextureSizes} from '../public/agent-model-settings.mjs';
import {recordArtifact, artifactCheckpoint, validateArtifactMetadata} from '../scripts/agent-artifacts.mjs';
import {modelStages, allMeshStages, tripoStages, orderedStages, partStageSequence, readReceipt,
  resolveRoute, verifyAssemblyMirrorConsistency} from '../scripts/agent-route.mjs';
import {TripoPausedError, ensureTripoReady, withTripoQueue, runTripoSoftPart,
  runTripoHardRetexture} from '../scripts/agent-tripo.mjs';
import {encodeRgbaPng} from '../scripts/mask-and-ratio-guides.mjs';
import {checkpoint} from '../scripts/blender-agent.mjs';

const png = encodeRgbaPng(1,1,Uint8Array.of(255,0,0,255));
const fbx = Buffer.alloc(80);
fbx.write('Kaydara FBX Binary  \0');
fbx.writeUInt32LE(7400,23);

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'mg-hybrid-'));
  t.after(() => fs.rm(dir,{recursive:true,force:true}));
  const refs = {};
  for (const role of ['front','back','left']) {
    refs[role] = path.join(dir,role + '.png');
    await fs.writeFile(refs[role],png);
  }
  const viewId = randomUUID();
  const sourceClay = {id:randomUUID(),stage:'clay',partId:'arm',fbxPath:path.join(dir,'clay.fbx')};
  await fs.writeFile(sourceClay.fbxPath,fbx);
  return {dir,draftDir:path.join(dir,'draft'),partId:'arm',partName:'手臂',run:randomUUID(),
    viewId,parent:viewId,refs,sourceClay};
}

async function exported(outputDir) {
  const file = path.join(outputDir,'tripo.fbx');
  const texture = path.join(outputDir,'albedo.png');
  await fs.writeFile(file,fbx);
  await fs.writeFile(texture,png);
  return {fbx:file,resources:[texture],faces:'1,200',modelId:'m1'};
}

test('hybrid defaults, explicit choices, serialization and bilingual validation', () => {
  assert.deepEqual(coloringEngines,['tripo','blender']);
  assert.deepEqual(tripoQualities,['high','smart']);
  assert.deepEqual(tripoTextureSizes,[4096,8192]);
  const defaults = {hardSurfaceColoring:'tripo',tripoQuality:'high',tripoTextureSize:4096,
    tripoSmartUv:true,tripoPbr:true,tripoRemoveLighting:false};
  const overrides = {hardSurfaceColoring:'blender',tripoQuality:'smart',tripoTextureSize:8192,
    tripoSmartUv:false,tripoPbr:false,tripoRemoveLighting:true};
  const saved = JSON.parse(JSON.stringify(modelSettings(overrides)));
  for (const [key,value] of Object.entries(defaults)) {
    assert.equal(modelSettings()[key],value);
    assert.equal(saved[key],overrides[key]);
    for (const bad of [null,0,'false','8192',{}]) {
      assert.throws(() => modelSettings({[key]:bad}), new RegExp(key + '.*仅支持.*Expected'));
    }
  }
});

test('legacy BOM fingerprint stays stable and explicit surface types bind mirrored parts', async t => {
  const {dir,run} = await fixture(t);
  const part = {id:'a',name:'A'};
  const manifest = (...parts) => ({stage:'bom',parts});
  const old = await recordArtifact(dir,run,manifest(part));
  assert.equal(Object.hasOwn(old.parts[0],'surfaceType'),false);
  assert.equal(old.fingerprint,'a303995c2578bbf5766d30579b1a4ba1f44318d9833cde398a8b82b3a8cb8d2b');
  const organic = {...part,surfaceType:'organic'};
  const typed = await recordArtifact(dir,run,manifest(organic));
  assert.notEqual(typed.fingerprint,old.fingerprint);
  assert.deepEqual((await artifactCheckpoint(dir,typed.id)).parts,[organic]);
  const mirror = {id:'b',name:'B',mirrorOf:'a',surfaceType:'hard_surface'};
  assert.doesNotThrow(() => validateArtifactMetadata(manifest(part,mirror)));
  assert.doesNotThrow(() => validateArtifactMetadata(manifest(organic,{...mirror,surfaceType:'organic'})));
  assert.throws(() => validateArtifactMetadata(manifest(organic,mirror)),/surfaceType mismatch/);
  for (const surfaceType of [null,undefined,'hard']) {
    assert.throws(() => validateArtifactMetadata(manifest({...part,surfaceType})),/surfaceType/);
  }
});

test('part routes preserve legacy stages and distinguish Tripo prerequisites', async () => {
  const prefix = ['part_design','part_views'];
  const local = {hardSurfaceColoring:'blender'};
  assert.deepEqual(modelStages,['clay','coloring','material']);
  assert.deepEqual(tripoStages,['tripo_mesh','tripo_retexture']);
  assert.deepEqual(allMeshStages,[...modelStages,...tripoStages]);
  assert.deepEqual(orderedStages.slice(-7),[...allMeshStages,'assembly','final']);
  assert.deepEqual(partStageSequence({}),[...prefix,...modelStages]);
  assert.deepEqual(partStageSequence({surfaceType:'organic'},local),[...prefix,'tripo_mesh']);
  assert.deepEqual(partStageSequence({surfaceType:'hard_surface'}),[...prefix,'clay','tripo_retexture']);
  assert.deepEqual(partStageSequence({surfaceType:'hard_surface'},local),[...prefix,...modelStages]);
  const clay = {id:randomUUID(),stage:'clay',partId:'a'};
  for (const stage of tripoStages) {
    const head = {id:randomUUID(),stage,partId:'a',parent:stage === 'tripo_mesh' ? null : clay.id};
    const mirror = {id:randomUUID(),stage,partId:'b',mirroredFrom:head.id};
    const items = [head,mirror,clay];
    const check = () => verifyAssemblyMirrorConsistency([head,mirror],id => items.find(x => x.id === id));
    assert.equal((await check()).ok,true);
    mirror.mirroredFrom = randomUUID();
    items.push({...head,id:mirror.mirroredFrom});
    assert.equal((await check()).reason,'mirror_assembly_source_mismatch');
    if (stage === 'tripo_retexture') {
      head.parent = null;
      assert.equal((await check()).reason,'missing_quality_prerequisite');
    }
  }
});

test('status pauses for login, challenges and unavailable daemon', async () => {
  for (const status of [{loggedIn:false},{blocked:true},{code:'AUTH_REQUIRED'},{status:'CAPTCHA'},
    {url:'https://accounts.tripo3d.ai/'}, Error('[BLOCKED: CAPTCHA_OR_CHALLENGE]')]) {
    await assert.rejects(ensureTripoReady({callTripo:async () => {
      if (status instanceof Error) throw status;
      return status;
    }}), e => e instanceof TripoPausedError && e.code === 'TRIPO_AUTH_REQUIRED' && /「Tripo」.*Blender/.test(e.message));
  }
  await assert.rejects(ensureTripoReady({callTripo:async () => {throw Error('offline');}}),
    {code:'TRIPO_UNAVAILABLE'});
});

test('HTTP RPC uses configured loopback daemon and its token', async t => {
  const {dir} = await fixture(t);
  const file = path.join(dir,'state.json');
  const token = randomUUID();
  const server = http.createServer(async (req,res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const ok = req.method === 'POST' && req.url === '/rpc' && req.headers['x-tripo-token'] === token &&
      JSON.parse(body).action === 'status';
    res.end(JSON.stringify({ok,result:{loggedIn:true,credits:42}}));
  });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  const old = process.env.TRIPO_DAEMON_STATE_FILE;
  t.after(() => {
    server.close();
    if (old === undefined) delete process.env.TRIPO_DAEMON_STATE_FILE;
    else process.env.TRIPO_DAEMON_STATE_FILE = old;
  });
  await fs.writeFile(file,JSON.stringify({port:server.address().port,token}));
  process.env.TRIPO_DAEMON_STATE_FILE = file;
  assert.equal((await ensureTripoReady()).credits,42);
});

test('queue serializes jobs and recovers after rejection', async () => {
  const events = [];
  const first = withTripoQueue(async () => {
    events.push(1);
    await delay(10);
    events.push(2);
    throw Error('failed');
  });
  const second = withTripoQueue(() => events.push(3));
  await assert.rejects(first,/failed/);
  await second;
  assert.deepEqual(events,[1,2,3]);
});

test('organic generation snapshots files, optional previews and replay route', async t => {
  const options = await fixture(t);
  const {dir,refs,run} = options;
  const base = await recordArtifact(dir,run,{stage:'part_views',partId:'arm',partName:'手臂',images:{front:'front.png'}});
  const viewId = options.viewId = options.parent = base.id;
  const calls = [];
  options.callTripo = async (action,params) => {
    calls.push(action);
    if (action === 'status') return {loggedIn:true};
    assert.equal(params.right,refs.left);
    assert.equal(params.front,refs.front);
    assert.equal(params.smartMesh,true);
    assert.equal(params.retextureAfterGenerate,true);
    assert.equal(params.textureQuality,'4K');
    return {exports:[await exported(params.outputDir)]};
  };
  options.settings = {tripoQuality:'smart'};
  options.renderPreview = async ({folder}) => {
    for (const role of ['front','iso']) await fs.writeFile(path.join(folder,'render_' + role + '.png'),png);
  };
  const a = await runTripoSoftPart(options);
  assert.deepEqual(calls,['status','generate_and_export']);
  const b = await runTripoSoftPart(options);
  assert.notEqual(a.id,b.id);
  assert.equal(a.fingerprint,b.fingerprint);
  const rec = await readReceipt(dir,a.id);
  assert.equal(rec.stage,'tripo_mesh');
  assert.equal(rec.surfaceType,'organic');
  assert.equal(rec.createdBy,run);
  assert.equal(rec.tripoModelId,'m1');
  assert.deepEqual(rec.parents,[viewId]);
  assert.deepEqual(await fs.readFile(a.previewPath),png);
  assert.deepEqual((await checkpoint(dir,a.id)).texturePaths,a.texturePaths);
  const spec = {sequence:['part_views',...modelStages,'tripo_mesh']};
  await resolveRoute(dir,spec,base);
  assert.deepEqual(spec.sequence,['part_views','tripo_mesh']);
  await fs.writeFile(a.texturePaths[0],'changed');
  await assert.rejects(checkpoint(dir,a.id),/changed/);
  assert.deepEqual(await fs.readFile(b.texturePaths[0]),png);
});

test('hard retexture forwards FBX, rotation, four views and texture controls', async t => {
  const options = await fixture(t);
  const {sourceClay,refs,dir,viewId} = options;
  refs.right = refs.front;
  options.settings = {tripoSmartUv:false,tripoTextureSize:8192,tripoPbr:false,tripoRemoveLighting:true};
  options.callTripo = async (action,params) => {
    if (action === 'status') return {loggedIn:true};
    assert.equal(action,'retexture');
    assert.deepEqual(params,{outputDir:params.outputDir,filePath:sourceClay.fbxPath,rotateX:0,rotateY:0,rotateZ:0,
      smartUV:false,textureQuality:'8K',pbr:false,removeLighting:true,frontPng:refs.front,leftPng:refs.left,
      rightPng:refs.right,backPng:refs.back});
    return {modelId:'m1',export:await exported(params.outputDir)};
  };
  const asset = await runTripoHardRetexture(options);
  const rec = await checkpoint(dir,asset.id);
  assert.equal(rec.stage,'tripo_retexture');
  assert.equal(rec.surfaceType,'hard_surface');
  assert.equal(rec.parent,sourceClay.id);
  assert.deepEqual(rec.parents,[sourceClay.id,viewId]);
  assert.equal(rec.faces,1200);
  assert.deepEqual(await fs.readFile(rec.fbxPath),fbx);
  assert.deepEqual(await fs.readdir(options.draftDir),[]);
});

test('bad inputs, blocked jobs and corrupt exports never publish checkpoints', async t => {
  const options = await fixture(t);
  const {dir,refs,sourceClay} = options;
  let calls = 0;
  options.callTripo = async () => {calls++; return {blocked:true};};
  await assert.rejects(runTripoSoftPart({...options,refs:{...refs,left:null}}),/left/);
  await assert.rejects(runTripoHardRetexture({...options,sourceClay:{...sourceClay,fbxPath:refs.front}}),/FBX/);
  assert.equal(calls,0);
  await assert.rejects(runTripoSoftPart(options),{code:'TRIPO_AUTH_REQUIRED'});
  assert.equal(calls,1);
  for (const [override,pattern] of [[{fbx:refs.front},/FBX/],[{resources:[]},/textures/],
    [{resources:[sourceClay.fbxPath]},/texture/]]) {
    options.callTripo = async (action,params) => action === 'status' ? {loggedIn:true}
      : {export:{...await exported(params.outputDir),...override}};
    await assert.rejects(runTripoHardRetexture(options),pattern);
  }
  assert.deepEqual(await fs.readdir(options.draftDir),[]);
  assert.deepEqual((await fs.readdir(dir,{withFileTypes:true})).filter(d => d.isDirectory()).map(d => d.name),['draft']);
});
