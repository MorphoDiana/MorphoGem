import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID as uuid} from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createNewProject,packProject} from '../public/mgem-project.mjs';
import {productionBudget} from '../public/production-budget.mjs';
import {apiProduction,estimateWorkerJob} from '../scripts/agent-studio-workers.mjs';
import {sha256Hex} from '../scripts/master-schema.mjs';
import {encodeRgbaPng} from '../scripts/mask-and-ratio-guides.mjs';
import {aiKeys} from '../server/server-ai-keys.mjs';
import {findBlender} from '../server/server-blender.mjs';
import {agentWorkspace,createMasterBackend} from '../server/server-blender-agent.mjs';
import {createMasterController} from '../server/server-master-controller.mjs';
import {fixtureRuntimeOptions,writeFixtureCli} from './agent-export.test.mjs?fixture';
import {useTestVault} from './agent-key-flow.test.mjs?fixture';

// Exercise the desktop host, CLI Worker, route selection, real image file
// validation, geometry, receipts and review ledger together. Only the external
// services are fixtures. No sign-in, credit or network connection is needed.
const cases=[
  {name:'desktop whole views survive a Gemini rate limit, Codex quota and AGY three-file limit in one set',
    api:'gemini_image',attempts:8,topRoutes:['antigravity','codex','gemini_image']},
  {name:'desktop CLI-only whole views never send to a configured first-choice image API',
    api:'gemini_image',cliOnly:true,attempts:6,topRoutes:['antigravity','codex']},
  {name:'desktop OpenAI-compatible image edits receive the same artwork, crop and camera references',
    api:'openai_image',attempts:5,topRoutes:['openai_image']},
];
for (const {name,api,cliOnly=false,attempts,topRoutes} of cases) test(name,
  {skip:process.env.MG_AGENT_REAL!=='1',timeout:180000},async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'mg-view-channels-')),old={...process.env};
  t.after(async()=>{
    for (const key of Object.keys(process.env)) if (!(key in old)) delete process.env[key];
    Object.assign(process.env,old);
    await fs.rm(root,{recursive:true,force:true,maxRetries:5});
  });
  process.env.BLENDER=await findBlender();
  Object.assign(process.env,{CODEX_HOME:root,USERPROFILE:root,HOME:root,
    MORPHOGEM_SETTINGS_FILE:path.join(root,'settings.json')});
  useTestVault(t);
  const projectDir=path.join(root,'project'),projectPath=path.join(projectDir,'sample.mgem');
  await fs.mkdir(projectDir);
  await fs.writeFile(projectPath,(await packProject(createNewProject())).bytes);
  const {dir,projectId,workspaceKey,settings,inputDigest,inputVersion}=await agentWorkspace(projectPath,{initialize:true});
  const pixels=Buffer.alloc(128*128*4,255);
  for (let y=18;y<110;y++) for (let x=18;x<110;x++) pixels.set([42,65,160],4*(y*128+x));
  const png=encodeRgbaPng(128,128,pixels);
  const artwork={type:'image',mimeType:'image/png',data:png.toString('base64'),sha256:sha256Hex(png)};
  await fs.writeFile(path.join(root,'reply.png'),png);
  const imageBin=path.join(root,'image.mjs'),bin=path.join(root,'builder.mjs');
  await fs.writeFile(imageBin,`import fs from 'node:fs/promises';
    import path from 'node:path';
    import {randomUUID} from 'node:crypto';
    let raw=''; for await (const chunk of process.stdin) raw+=chunk;
    const codex=process.argv[2]==='exec';
    const body=codex?raw:JSON.parse(raw).message.content;
    const top=body.includes('orthographic top plan');
    if (top && codex) {
      console.log(JSON.stringify({type:'turn.failed',error:{message:'quota exceeded'}}));
    } else {
      if (!codex && (!top || !body.includes('exactly these three paths'))) process.exit(1);
      const id=randomUUID(),root=process.env.CODEX_HOME;
      const folder=path.join(root,codex?'generated_images':'.gemini/antigravity-cli/brain',id);
      await fs.mkdir(folder,{recursive:true});
      const file=path.join(folder,'result.png');
      await fs.writeFile(file,await fs.readFile(path.join(root,'reply.png')));
      console.log(JSON.stringify(codex?{type:'thread.started',thread_id:id}:
        {event:'result',result:{conversation_id:id,status:'SUCCESS',response:file}}));
    }`);
  await fs.writeFile(path.join(root,'agent-cli.json'),JSON.stringify({activeCli:'codex',
    profiles:{codex:{path:imageBin},antigravity:{path:imageBin}},
    images:['api:'+api,'cli:codex','cli:antigravity']}));
  await aiKeys('save',{id:api,enabled:true,apiKey:'fixture',baseUrl:'https://images.invalid'});
  const sent=[];
  // The CLI reports a path before the directory listing exposes the image.
  // The first visible snapshot is still missing the final PNG chunk.
  const {readdir,readFile}=fs,brain=path.join(root,'.gemini','antigravity-cli','brain');
  let scans=0,reads=0;
  t.mock.method(fs,'readdir',async(dir,...args)=>{
    if (typeof dir==='string' && path.dirname(dir)===brain && ++scans===1) return [];
    return readdir(dir,...args);
  });
  t.mock.method(fs,'readFile',async(file,...args)=>{
    const bytes=await readFile(file,...args);
    if (typeof file==='string' && path.dirname(path.dirname(file))===brain && ++reads===1) return bytes.subarray(0,-12);
    return bytes;
  });
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.equal(cliOnly,false);
    assert.ok(String(url).startsWith('https://images.invalid/'));
    if (api==='openai_image') {
      assert.ok(String(url).endsWith('/images/edits'));
      assert.ok(options.body instanceof FormData);
      const refs=options.body.getAll('image[]');
      assert.ok(refs.every(f=>f.type==='image/png' && f.size>0));
      sent.push([options.body.get('prompt').match(/Strict true orthographic (\w+) /)[1],refs.length]);
      return Response.json({data:[{b64_json:artwork.data}]});
    }
    const parts=JSON.parse(options.body).contents[0].parts;
    const role=parts.at(-1).text.match(/Strict true orthographic (\w+) /)[1];
    sent.push([role,parts.length-1]);
    if (['top','left'].includes(role)) return new Response('',{status:429});
    return Response.json({candidates:[{content:{parts:[{inline_data:{mime_type:'image/png',data:artwork.data}}]}}]});
  });
  const route={id:'codex',track:'cli',model:'fixture-worker'};
  await writeFixtureCli(bin,async({prompt,call})=>{
    const {roles}=prompt,layout=[{shape:'box',tone:3,bounds:[0,0,1,1]}];
    await call('worker_generate_views',{kind:'whole_views',roles,brief:'Blue steel enclosure.',
      frontLayout:layout,topLayout:layout,sourceDetail:{bounds:[.25,.25,.75,.45],description:'Steel antenna.'},
      ...Object.fromEntries(roles.map(role=>[role,'Project '+role+'.']))});
  },{builder:true,model:route.model,cli:route.id});
  const inspections=[];
  const review={capabilities:{protocol:1,track:'cli',model:'fixture-audit',vision:{tested:true,input:'blocks'}},
    async invoke({blocks}) {
      inspections.push(blocks.length);
      return {response:JSON.stringify({role:'audit',summary:'checked',recommendation:'accept',defects:[]})};
    }};
  const taskId=uuid(),budget=productionBudget({jobs:20,minutes:30,tripo:0,usd:0});
  const executors=apiProduction({projectDir,taskId,route,assertCurrent(){},references:()=>[artwork],review,cliImagesOnly:cliOnly,
    runtimeOptions:{...fixtureRuntimeOptions(projectDir),client:{...route,bin}}});
  const backend=createMasterBackend({projectPath,review,referenceBlocks:[artwork],executors});
  const c=createMasterController({...backend,projectDir,projectId,taskId,workspaceKey,settings,inputVersion,inputDigest,
    budget,policy:{autoAdvance:true},track:'cli',workerTrack:'cli',accountApi:true,imageApiLimitMicros:cliOnly?0:3000000,
    estimateJob:j=>j.kind==='audit_only'?{...backend.estimateJob(j),tokens:262144}:estimateWorkerJob(j,settings,'cli')});
  async function call(action,args) {
    const {epoch,revision}=await c.ledger.state();
    const result=await c.handle({projectId,taskId,epoch,role:'scheduler',turnId:uuid()},
      {v:1,action,args,projectId,taskId,expectedRevision:revision,idempotencyKey:uuid()});
    assert.ok(result.ok,result.error?.code);
    return result.data;
  }
  await call('plan',{goal:'Assembly',wholeViews:'required',target:'whole_views',intent:'production',
    proposedBom:{parts:[{id:'base',name:'Fortress',surfaceType:'hard_surface'}]},budget,bomConfirmation:'auto'});
  for (const expected of ['missing','passed']) {
    const {planId,pendingDecision}=await c.ledger.state();
    const {operation}=await call('advance',{planId,until:'one_stage',maxJobs:1,
      ...(pendingDecision && {decisionId:pendingDecision.decisionId})});
    await c.runOperation(operation.operationId);
    const state=await c.ledger.state(),job=state.operations[operation.operationId].jobs[0];
    assert.equal(job.status,'succeeded',JSON.stringify({error:job.errorCode,sent,inspections,
      routes:Object.values(state.externalEffects).filter(e=>e.imageRoute).map(e=>[e.imageView,e.imageRoute,e.status,e.imageFailure])}));
    assert.equal(state.audits[state.bindings['root:whole_views']],expected);
    assert.deepEqual(state.reservations,{});
  }
  const state=await c.ledger.state();
  assert.equal(state.pendingDecision.kind,'WHOLE_VIEWS_READY');
  assert.deepEqual(inspections,[2,6]);
  assert.equal(globalThis.fetch.mock.callCount(),cliOnly?0:5);
  if (!cliOnly) {
    assert.equal(sent[0][0],'front');
    assert.deepEqual(Object.fromEntries(sent),{front:3,top:4,left:3,back:3,right:3});
  }
  const effects=Object.values(state.externalEffects).filter(e=>e.imageRoute);
  assert.deepEqual(effects.filter(e=>e.imageView==='top').map(e=>e.imageRoute).sort(),topRoutes);
  assert.equal(effects.length,attempts);
  assert.equal(scans,topRoutes.includes('antigravity')?3:0);
  assert.equal(reads,topRoutes.includes('antigravity')?2:0);
  assert.ok(effects.every(e=>e.status==='settled'));
  assert.equal(state.meter.imageApi?.usedMicros??0,cliOnly?0:2500000);
  const record=JSON.parse(await fs.readFile(path.join(dir,state.bindings['root:whole_views'],'receipt.json')));
  assert.equal(Object.keys(record.images).length,5);
});
