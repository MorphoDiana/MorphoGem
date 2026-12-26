import {test} from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {Readable,Writable} from 'node:stream';
import {setTimeout as wait} from 'node:timers/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {registerHooks} from 'node:module';
import {AnimationMixer,Vector3} from '../public/vendor/three.module.js';
import {jointTestMotion,referenceFigure} from '../public/workshop-motion.mjs';
import {applyPreset,capturePreset,transferClip} from '../public/character-player-data.mjs';
import {createWorkshopJobs} from '../server/server-workshop-jobs.mjs';
import {findBlender} from '../server/server-blender.mjs';
import {validateJointPlan} from '../server/workshop-rig.mjs';
import {workshopHandlers} from '../server/workshop-planner.mjs';
import {encodeRgbaPng} from '../scripts/mask-and-ratio-guides.mjs';
import {createProjectSkills} from '../server/server-project-skills.mjs';
import {assembleForWorkshop,extractRigFromZip} from '../public/workshop-assembly.mjs';
import {createNewProject,zipStore,packProject} from '../public/mgem-project.mjs';
import {createNode,connectPorts,registerGraphDocument} from '../public/node-graph.mjs';

const prefix = '/api/workshop/jobs';
const fit = {ankle:.055,knee:.26,hips:.47,shoulder:.74,neck:.79,head:.84,
  hipX:.11,shoulderX:.22,elbowX:.54,wristX:.84};
async function harness(t, options={}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'workshop-job-test-'));
  const active = id=>({id,path:path.join(root,id,'project.mgem')});
  let project = active('a');
  const sessionMgr = {getState:()=>({active:project})};
  for (const id of ['a','b']) {
    await fs.mkdir(path.dirname(active(id).path));
    await fs.writeFile(active(id).path, 'frozen input '+id);
  }
  let jobs = createWorkshopJobs({sessionMgr,...options});
  t.after(async()=>{
    await jobs.close();
    await fs.rm(root,{recursive:true,force:true,maxRetries:3});
  });
  async function request(suffix='', method='GET', params={}, data, expected=200, host='localhost') {
    const req = Readable.from(data===undefined?[]:[Buffer.from(data)]);
    Object.assign(req,{method,headers:{host},complete:true});
    const chunks = [];
    const res = new Writable({write(chunk,enc,cb){chunks.push(chunk);cb();}});
    res.writeHead = (status,headers)=>{res.status=status;res.headers=headers;res.headersSent=true;};
    const url = new URL('http://localhost'+prefix+suffix);
    url.search = new URLSearchParams({projectId:project.id,...params});
    assert.equal(await jobs.handle(req,res,url),true);
    const bytes = Buffer.concat(chunks);
    assert.equal(res.status,expected,bytes.subarray(0,180).toString());
    return res.headers['Content-Type'].startsWith('application/json') ? JSON.parse(bytes) : bytes;
  }
  async function until(id, states=['completed','failed','cancelled']) {
    const start = Date.now();
    while (Date.now()-start < 60000) {
      const job = (await request()).jobs.find(row=>row.id===id);
      if (states.includes(job?.status)) return job;
      await wait(15);
    }
    assert.fail('Job timed out '+id);
  }
  return {request,until,root,select:id=>{project=active(id);},
    restart:async()=>{await jobs.close(); jobs = createWorkshopJobs({sessionMgr,...options});},
    submit:async(kind,name,bytes='{}',params={})=>
      (await request('','POST',{kind,name,...params},bytes,202)).job.id};
}

test('Workshop runs independent resources, round-robins projects, cancels and restores results',async t=>{
  const start=[], gates=new Map();
  let peak=0, active=0;
  const run = async ({inputPath,outputPath,job,progress,signal})=>{
    const gate = Promise.withResolvers();
    gates.set(job.name,gate);
    start.push(job.name);
    progress(37,'processing');
    peak = Math.max(peak,++active);
    try {
      signal.addEventListener('abort',()=>gate.reject(signal.reason),{once:true});
      await gate.promise;
      await fs.copyFile(inputPath,outputPath);
    } finally {active--;}
  };
  const handler = {extensions:['.dat'],resource:'blender',run};
  const h = await harness(t,{handlers:{model:handler,motion:{...handler,resource:'inference'}}});
  const first = await h.submit('model','a1.dat','first');
  await h.until(first,['running']);
  const second = await h.submit('model','a2.dat','second');
  const third = await h.submit('model','a3.dat');
  const other = await h.submit('motion','a4.dat','fast');
  assert.equal((await h.until(other,['running'])).progress,37);
  assert.equal(peak,2);
  assert.deepEqual(start,['a1.dat','a4.dat']);
  gates.get('a4.dat').resolve();
  assert.equal((await h.until(other)).status,'completed');
  await h.request('/'+third+'/cancel','POST');
  h.select('b');
  const competing = await h.submit('model','b1.dat');
  await h.request('/'+other+'/result','GET',{},undefined,404);
  gates.get('a1.dat').resolve();
  await h.until(competing,['running']);
  assert.equal(start.at(-1),'b1.dat');
  assert.equal((await h.request('/'+competing+'/cancel','POST')).job.status,'cancelled');
  await h.request('/'+competing+'/result','GET',{},undefined,409);
  h.select('a');
  await h.until(second,['running']);
  gates.get('a2.dat').resolve();
  assert.equal((await h.until(second)).status,'completed');
  assert.equal((await h.until(third)).status,'cancelled');
  assert.equal(start.includes('a3.dat'),false);
  await h.restart();
  assert.equal((await h.request('/'+other+'/result')).toString(),'fast');
  assert.equal((await h.request('/'+first+'/result')).toString(),'first');
  assert.equal(await fs.readFile(path.join(h.root,'a','project.mgem'),'utf8'),'frozen input a');
  assert.equal(await fs.readFile(path.join(h.root,'b','project.mgem'),'utf8'),'frozen input b');
});

function fixture(change) {
  // A translated, half-scale, unskinned T-pose with two legs, torso, head and arms.
  const verts = [], faces = [];
  function box(x,y,dx,dy,dz) {
    const v = verts.length/3;
    for (let i=0;i<8;i++) verts.push(x+(i&1?dx:-dx),y+(i&2?dy:-dy),i&4?dz:-dz);
    for (const [a,b,c,d] of [[0,2,3,1],[4,5,7,6],[0,1,5,4],[2,6,7,3],[0,4,6,2],[1,3,7,5]]) {
      faces.push(v+a,v+b,v+c,v+c,v+d,v+a);
    }
  }
  for (const sign of [-1,1]) {
    box(sign*.12,.5,.07,.5,.09);
    box(sign*.59,1.5,.41,.07,.07);
  }
  box(0,1.28,.2,.35,.11);
  box(0,1.81,.15,.19,.16);
  const pos = Buffer.from(new Float32Array(verts).buffer);
  const idx = Buffer.from(new Uint16Array(faces).buffer);
  const bin = Buffer.concat([pos,idx]);
  const doc = {asset:{version:'2.0'},scene:0,scenes:[{nodes:[0]}],
    nodes:[{mesh:0,translation:[2,3,4],scale:[.5,.5,.5]}],
    meshes:[{primitives:[{attributes:{POSITION:0},indices:1}]}],
    buffers:[{byteLength:bin.length}],
    bufferViews:[{buffer:0,byteLength:pos.length},{buffer:0,byteOffset:pos.length,byteLength:idx.length}],
    accessors:[{bufferView:0,componentType:5126,count:verts.length/3,type:'VEC3',min:[-1,0,-.16],max:[1,2,.16]},
      {bufferView:1,componentType:5123,count:faces.length,type:'SCALAR'}]};
  change?.(doc);
  const source = JSON.stringify(doc);
  const json = Buffer.from(source.padEnd(Math.ceil(source.length/4)*4,' '));
  const words = (...ints)=>Buffer.from(new Uint32Array(ints).buffer);
  return Buffer.concat([words(0x46546c67,2,28+json.length+bin.length,json.length,0x4e4f534a),json,
    words(bin.length,0x004e4942),bin]);
}

test('Workshop rejects mismatched project, existing skin, shape keys, animations and invalid plans',async t=>{
  const h = await harness(t);
  await h.request('','GET',{projectId:'b'},undefined,409);
  await h.request('','GET',{},undefined,403,'remote.test');
  const req = (bytes,params={},status=422)=>h.request('','POST',{kind:'rig',name:'a.glb',...params},bytes,status);
  for (const edit of [d=>d.skins=[{}],d=>d.animations=[{}],d=>d.meshes[0].primitives[0].targets=[{POSITION:0}]]) {
    assert.equal((await req(fixture(edit))).code,'EXISTING_RIG');
  }
  await req(fixture(d=>d.images=[{uri:'unavailable.png'}]));
  await req('not a model');
  await req(fixture(),{profile:'unknown'},400);
  await req(fixture(),{headRatio:'NaN'},400);
  await req(fixture(),{name:'../a.glb'},400);
  assert.equal((await h.request()).jobs.length,0);
  assert.deepEqual(validateJointPlan(fit,{}),fit);
  for (const bad of [null,{}, {...fit,raw:'code'},{...fit,ankle:NaN},{...fit,neck:.55},{...fit,elbowX:.89}])
    assert.throws(()=>validateJointPlan(bad,{}),{code:'BAD_PLAN'});
});

test('Workshop freezes the approved group, hashes input, and never reruns interrupted planner jobs',async t=>{
  const versions = [{skillId:'hips',version:'a'.repeat(64)},{skillId:'arm',version:'e'.repeat(64)}];
  let calls = 0;
  const h = await harness(t,{
    resolveScope:({active})=>({groupId:'group-'+active.id,skillSnapshot:versions}),
    handlers:{motion:{
      resource:'motion',extensions:['.json'],maxBytes:64,
      async run({job,inputPath,outputPath}) {
        calls++;
        assert.equal(job.groupId,'group-a');
        assert.deepEqual(job.skillSnapshot.map(s=>s.skillId),['arm','hips']);
        await fs.copyFile(inputPath,outputPath);
        return {metadata:{clips:1}};
      },
    }},
  });
  await h.request('','POST',{kind:'motion',name:'x.json'},'a'.repeat(65),413);
  const body = '{"input":"test"}';
  const id = await h.submit('motion','clip.json',body);
  versions[0].version='b'.repeat(64);
  const completed = await h.until(id);
  assert.equal(completed.status,'completed');
  assert.equal(completed.sourceHash,createHash('sha256').update(body).digest('hex'));
  assert.equal(completed.skillSnapshot[1].version,'a'.repeat(64));
  assert.match(completed.scopeHash,/^[a-f0-9]{64}$/);
  assert.equal(completed.metadata.clips,1);
  const metadata = path.join(h.root,'a','work','workshop',id,'job.json');
  await fs.writeFile(metadata,JSON.stringify({...completed,status:'running'}));
  await h.restart();
  assert.equal((await h.until(id)).errorCode,'INTERRUPTED');
  assert.equal(calls,1);
});

const blender = await findBlender();
test('HTTP workshop admission reads the original project group and requires a single-call header',async t=>{
  const {startMorphoGemServer} = await import('../server.mjs');
  const directory = await fs.mkdtemp(path.join(os.tmpdir(),'workshop-http-'));
  const previous = process.env.MORPHOGEM_USERDATA_DIR;
  process.env.MORPHOGEM_USERDATA_DIR = directory;
  const app = await startMorphoGemServer({port:0,sessionOptions:{directory,stateFile:path.join(directory,'session.json')}});
  t.after(async()=>{
    app.server.closeAllConnections();
    await new Promise(resolve=>app.server.close(resolve));
    if (previous===undefined) delete process.env.MORPHOGEM_USERDATA_DIR;
    else process.env.MORPHOGEM_USERDATA_DIR = previous;
    await fs.rm(directory,{recursive:true,force:true,maxRetries:3});
  });
  const project = createNewProject({projectGroupId:'team'});
  await app.sessionMgr.saveArchiveBytes((await packProject(project)).bytes);
  const skills = createProjectSkills({projectId:project.id});
  skills.action({action:'save-group',groupId:'team',name:'Team'});
  const approved=skills.action({action:'approve',groupId:'team',kind:'experience',title:'Motion',
    stage:['motion'],skillId:'wave',body:'Human pose advice.'});
  const request=(query,confirmed=true)=>fetch(app.url+prefix+'?'+new URLSearchParams({
    kind:'motion',name:'task.json',projectId:project.id,...query}),{method:'POST',
    headers:{Origin:app.url,...(confirmed && {'x-workshop-agent':'confirm-once'})},
    // Invalid motion data is intentional. This test cannot call an actual provider.
    body:'{}'});
  assert.equal((await request({},false)).status,403);
  assert.equal((await request({kind:'expression'},false)).status,403);
  assert.equal((await request({kind:'rig',profile:'agent'},false)).status,403);
  assert.equal((await request({groupId:'sibling'})).status,409);
  assert.equal((await request({projectId:'another-project'})).status,409);
  const r=await request({});
  const data=await r.json();
  assert.equal(r.status,202,JSON.stringify(data));
  assert.equal(data.job.groupId,'team');
  assert.deepEqual(data.job.skillSnapshot,[{skillId:'wave',version:approved.version}]);
  assert.equal(JSON.stringify(data).includes('Human pose advice.'),false);
  for (let i=0;i<100;i++) {
    const {jobs} = await (await fetch(app.url+prefix+'?projectId='+project.id)).json();
    if (jobs[0]?.status==='failed') return;
    await wait(10);
  }
  assert.fail('Malformed motion should have been rejected before a model call');
});

test('Expression planner uses only submitted targets, restores the JSON preset and rejects malformed weights',async t=>{
  const url = new URL('../public/vendor/three.module.js',import.meta.url).href;
  const hooks = registerHooks({resolve(id,ctx,next){
    return id==='three' ? {url,shortCircuit:true} : next(id,ctx);
  }});
  const {parseCharacterAsset}=await import('../public/character-player.mjs').finally(()=>hooks.deregister());
  const actor=await parseCharacterAsset({name:'practice.glb',bytes:referenceFigure()});
  const keys=actor.morphs.map(m=>m.key);
  const modelId='model-'+'1'.repeat(64);
  let weights=[[1,.7],[0,.2]];
  const prompts=[];
  const h=await harness(t,workshopHandlers({
    tracks:async()=>({master:{track:'cli'}}),
    cli:async(_,prompt)=>{prompts.push(prompt);return JSON.stringify({weights});},
  }));
  const submit=overrides=>h.submit('expression','smile.json',JSON.stringify({
    modelId,keys,prompt:'gentle smile',...overrides,
  }));
  const id=await submit();
  const job=await h.until(id);
  assert.equal(job.status,'completed',JSON.stringify(job));
  assert.equal(prompts.length,1);
  assert.match(prompts[0],/gentle smile/);
  assert.match(prompts[0],/Blink/);
  assert.match(prompts[0],/Smile/);
  assert.equal(prompts[0].includes(modelId),false);
  await h.restart();
  const result=await h.request('/'+id+'/result');
  assert.deepEqual(result,{modelId,weights:{[keys[0]]:.2,[keys[1]]:.7}});
  assert.equal(applyPreset(actor.morphs,result.weights),2);
  assert.deepEqual(capturePreset(actor.morphs),result.weights);
  for (const invalid of [{modelId:'other'}, {keys:[]},{keys:[keys[0],keys[0]]},{keys:['unknown']}])
    assert.equal((await h.until(await submit(invalid))).status,'failed');
  assert.equal(prompts.length,1);
  for (weights of [[],[[1,.7],[1,.1]],[[2,.1]],[[1,'0']],[[0,-.5]],[[1,1.1]]])
    assert.equal((await h.until(await submit())).status,'failed');
  assert.equal(prompts.length,7);
});

test('Spine jobs validate before inference, preserve scope, restore ZIPs and never retry a bad plan',async t=>{
  const png=encodeRgbaPng(8,8,new Uint8Array(256).fill(255)).toString('base64');
  const payload={width:16,height:16,prompt:'nod',layers:[{name:'mask',x:2,y:2,png,extra:'never-send'}]};
  const prompts=[];
  const h=await harness(t,workshopHandlers({
    tracks:async()=>({master:{track:'cli'}}),
    cli:async(_,prompt)=>{
      prompts.push(prompt);
      return prompts.length===1 ? JSON.stringify({
        bones:[{name:'head',parent:'root',x:6,y:8}],bindings:[{bone:'head'}],
        animations:[{name:'nod',tracks:[{bone:'head',keys:[[0,0],[1,-15]]}]}]
      }) : '{}';
    },
  }));
  const run=async data=>h.until(await h.submit('spine','nod.json',JSON.stringify(data)));
  assert.equal((await run({...payload,width:6})).status,'failed');
  assert.equal(prompts.length,0);
  const job=await run(payload);
  assert.equal(job.status,'completed',job.error);
  assert.equal(job.metadata.bones,2);
  assert.match(prompts[0],/mask/);
  assert.doesNotMatch(prompts[0],/never-send|iVBOR/);
  const path='/'+job.id+'/result';
  const zip=await h.request(path);
  assert.equal(zip.toString('ascii',0,2),'PK');
  h.select('b');
  await h.request(path,'GET',{},undefined,404);
  await h.restart();
  h.select('a');
  assert.deepEqual(await h.request(path),zip);
  const failure=await run(payload);
  assert.equal(failure.status,'failed');
  await h.request('/'+failure.id+'/result','GET',{},undefined,409);
  assert.equal(prompts.length,2);
});

test('Planner sees only approved, matching group and stage and rechecks before inference',async t=>{
  const userDir = await fs.mkdtemp(path.join(os.tmpdir(),'workshop-group-'));
  t.after(()=>fs.rm(userDir,{recursive:true,force:true,maxRetries:3}));
  const store = createProjectSkills({userDir,projectId:'a'});
  for (const groupId of ['dev','artists']) store.action({action:'save-group',groupId,name:groupId});
  const approve = (id,opts={})=>store.action({action:'approve',groupId:'dev',kind:'experience',
    skillId:id,title:id,stage:['motion'],body:'approved-'+id,...opts}).skill;
  approve('other',{groupId:'artists'});
  approve('motion');
  approve('vehicle',{appliesWhen:{assetCategory:['vehicle']}});
  approve('organic',{appliesWhen:{surfaceType:['organic']}});
  approve('rig',{stage:['rigging']});
  approve('mesh',{stage:['clay']});
  approve('dormant');
  store.action({action:'demote-dormant',groupId:'dev',skillId:'dormant'});
  store.action({action:'propose',groupId:'dev',scope:'group',stage:['motion'],title:'candidate',body:'pending-only'});
  let beforeCall = ()=>{};
  const prompts=[];
  const handlers = workshopHandlers({
    userDir,archivedGroup:async active=>active.id==='a'?'dev':'artists',
    tracks:async()=>{beforeCall();return {master:{track:'cli'}};},
    cli:async (client,prompt)=>{
      prompts.push(prompt);
      return JSON.stringify({poses:[{time:0,rotations:{}},{time:1,rotations:{Head:[12,0,0]}}]});
    },
  });
  const h = await harness(t,handlers);
  const source = JSON.stringify({prompt:'nod'});
  const ask = params=>h.submit('motion','gesture.json',source,params);
  await h.request('','POST',{kind:'motion',name:'test.json',groupId:'artists'},source,409);
  const id = await ask();
  h.select('b');
  await h.request('/'+id+'/result','GET',{},undefined,404);
  h.select('a');
  const done = await h.until(id);
  assert.equal(done.status,'completed',JSON.stringify(done));
  assert.equal(done.groupId,'dev');
  assert.deepEqual(done.skillSnapshot.map(r=>r.skillId),['motion']);
  assert.equal(JSON.stringify(done).includes('approved-motion'),false);
  assert.match(prompts[0],/approved-motion/);
  assert.doesNotMatch(prompts[0],/pending-only|approved-(other|rig|organic|vehicle|mesh|dormant)/);
  const scope = await handlers.resolveScope({active:{id:'a',path:'a.mgem'},job:{kind:'rig',projectId:'a',profile:'agent'}});
  assert.deepEqual(scope.skillSnapshot.map(r=>r.skillId),['rig']);
  await assert.rejects(handlers.resolveScope({active:{id:'a',path:'a.mgem'},job:{kind:'rig',projectId:'b'}}),
    {code:'SCOPE_DENIED'});
  beforeCall = ()=>approve('motion',{body:'rules-change'});
  assert.equal((await h.until(await ask({groupId:'dev'}))).errorCode,'SCOPE_DENIED');
  beforeCall = ()=>store.action({action:'select-group',groupId:'artists'});
  assert.equal((await h.until(await ask())).errorCode,'SCOPE_DENIED');
  assert.equal(prompts.length,1);
});

test('Real local Blender binds rule and planner profiles without mutating input',{skip:!blender,timeout:120000},async t=>{
  let calls = 0;
  const h = await harness(t,{planRig:async ({job,prompt,signal})=>{
    assert.equal(job.groupId,'studio');
    assert.match(prompt,/"heightSlices":/);
    assert.match(prompt,/"reachSlices":/);
    assert.equal(signal.aborted,false);
    calls++;
    return calls===1 ? fit : {...fit,ankle:1};
  }});
  const bytes = fixture();
  const url = new URL('../public/vendor/three.module.js',import.meta.url).href;
  const hooks = registerHooks({resolve(id,ctx,next){
    return id==='three' ? {url,shortCircuit:true} : next(id,ctx);
  }});
  const {parseCharacterAsset} = await import('../public/character-player.mjs').finally(()=>hooks.deregister());
  const motion = await parseCharacterAsset({name:'sample.glb',bytes:jointTestMotion()});
  for (const profile of ['agent','humanoid22']) {
    const id = await h.submit('rig','avatar.glb',bytes,{profile,groupId:'studio',locale:'en',
      ...(profile==='humanoid22'?{facing:'-Z',headRatio:'6'}:{})});
    const done = await h.until(id);
    assert.equal(done.status,'completed',JSON.stringify(done));
    assert.equal(done.metadata.boneCount,22);
    if (profile==='agent') assert.deepEqual(done.metadata.joints,fit);
    const out = await h.request('/'+id+'/result');
    const doc = JSON.parse(out.toString('utf8',20,20+out.readUInt32LE(12)));
    assert.equal(doc.skins[0].joints.length,22);
    assert.equal(doc.meshes[0].primitives[0].attributes.WEIGHTS_0!=null,true);
    assert.equal(doc.animations,undefined);
    const zip = zipStore({'test-vrm-rigged.glb':out,'test.fbx':bytes});
    const character = await extractRigFromZip(zip);
    assert.equal(character.name,'test-vrm-rigged.glb');
    assert.deepEqual(Buffer.from(character.bytes),out);
    const actor = await parseCharacterAsset(character);
    const clip = transferClip(motion.clips[0],motion,actor);
    assert.equal(clip.mapped,17);
    const mixer = new AnimationMixer(actor.root);
    mixer.clipAction(clip.clip).play();
    const handAt = time=>{
      mixer.setTime(time);
      actor.root.updateMatrixWorld(true);
      return actor.byName.get('RightHand').getWorldPosition(new Vector3());
    };
    const low = handAt(0), high = handAt(1.2);
    assert.ok(high.y>low.y+.1,'the retargeted hand rises for '+profile);
    await fs.writeFile(path.join(h.root,profile+'.glb'),out);
    assert.equal((await h.request('','POST',{kind:'rig',name:'test.glb'},out,422)).code,'EXISTING_RIG');
  }
  const rejected = await h.submit('rig','fail.glb',bytes,{profile:'agent',groupId:'studio'});
  assert.equal((await h.until(rejected)).errorCode,'BAD_PLAN');
  assert.equal(calls,2);
  assert.deepEqual(bytes,fixture());
  const input = path.join(h.root,'source.glb');
  const fbx = path.join(h.root,'raw.fbx');
  const bound = path.join(h.root,'bound.fbx');
  await fs.writeFile(input,bytes);
  const script = `import bpy, sys
from mathutils import Vector
root, source, raw, bound = sys.argv[sys.argv.index("--")+1:]
for name in ("humanoid22","agent"):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=root + "/" + name + ".glb")
    arm = next(o for o in bpy.context.scene.objects if o.type == "ARMATURE")
    target = next(o for o in bpy.context.scene.objects if o.type == "MESH")
    points = [target.matrix_world @ v.co for v in target.data.vertices]
    for coord, (lo, hi) in enumerate(((1.5,2.5),(-4.08,-3.92),(3,4))):
        assert abs(min(p[coord] for p in points)-lo)<0.001, points
        assert abs(max(p[coord] for p in points)-hi)<0.001, points
    for v in target.data.vertices:
        assert abs(sum(g.weight for g in v.groups)-1.0)<0.001
    if name == "agent":
        knee = arm.matrix_world @ arm.data.bones["LeftLowerLeg"].head_local
        assert abs(knee.z - 3.26)<0.001, knee
        bpy.ops.export_scene.fbx(filepath=bound, bake_anim=False)
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=source)
bpy.ops.export_scene.fbx(filepath=raw, bake_anim=False)`;
  await promisify(execFile)(blender,['--background','--factory-startup','--disable-autoexec','--python-exit-code','1',
    '--python-expr',script,'--',h.root,input,fbx,bound],{windowsHide:true});
  const raw = await fs.readFile(fbx);
  const id = await h.submit('rig','raw.fbx',raw);
  const rigged = await h.until(id);
  assert.equal(rigged.status,'completed',JSON.stringify(rigged));
  const boundId = await h.submit('rig','bound.fbx',await fs.readFile(bound));
  const protectedJob = await h.until(boundId);
  assert.equal(protectedJob.errorCode,'EXISTING_RIG');

  const project = createNewProject({name:'test'});
  project.id = 'a';
  const files = new Map();
  const node = createNode('blender_model');
  const assembly = project.nodeGraph.nodes.find(n=>n.type==='assembly_export');
  project.nodeGraph.nodes.push(node);
  connectPorts(project.nodeGraph,node.id,'mesh',assembly.id,'meshes');
  const doc = await registerGraphDocument(project,files,'part.fbx',raw);
  node.data.candidates = [{...doc,id:'part',normalization:{autoFit:true,height:1}}];
  const baseline = structuredClone(project);
  t.mock.method(globalThis,'fetch',async (url,opts)=>{
    const parsed = new URL(url,'http://localhost');
    assert.equal(parsed.pathname,prefix+'/assemble');
    const data = await h.request('/assemble','POST',Object.fromEntries(parsed.searchParams),opts.body);
    return new Response(data);
  });
  const merged = await assembleForWorkshop({project,files},assembly.id);
  assert.equal(merged.name,'test.glb');
  assert.equal(Buffer.from(merged.bytes).toString('ascii',0,4),'glTF');
  assert.deepEqual(project,baseline);
  assert.deepEqual((await fs.readdir(path.join(h.root,'a'))).sort(),['project.mgem','work']);
});
