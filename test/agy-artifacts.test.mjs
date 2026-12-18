import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createAgySessionManager,findAgyCliExecutable} from '../server-agy-cli.mjs';
import {observeAgyImages,sessionImages} from '../scripts/agy-artifacts.mjs';
import {createNewProject,packProject,unpackProject} from '../public/mgem-project.mjs';
import {getNode,getViewKeysForNode,registerGraphDocument,frontSignature,frontPhase,nodeInputStamp} from '../public/node-graph.mjs';
import {evaluateStyle,styleFields} from '../public/style-policy.mjs';
import {encodeRgbaPng} from '../scripts/mask-and-ratio-guides.mjs';

async function setup(t) {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'mg-会话转存-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const root=path.join(dir,'brain'), conversationId=randomUUID(), folder=path.join(root,conversationId);
  await fs.mkdir(folder,{recursive:true});
  const input=path.join(dir,'sample.jpg');
  await promisify(execFile)('python',['-B','-c',`from PIL import Image;import sys;im=Image.new('RGB',(96,96),'white');im.paste((30,64,127),(18,18,78,78));im.save(sys.argv[1],quality=96)`,input]);
  const output=path.join(dir,'candidate.png');
  return {dir,root,conversationId,folder,output,input,id:'part_views_12345678',key:'front',isolated:true,
    start:Date.now()-1000,assertCurrent:()=>{},progress:()=>{},interrupt:()=>{}};
}

test('only this conversation, task, angle and time window; corrupt first candidate is skipped',async t=>{
  const f=await setup(t), now=Date.now()-50;
  const add=(name,data)=>fs.writeFile(path.join(f.folder,name),data);
  const jpeg=await fs.readFile(f.input);
  await add(`unknown_${now-100000}.jpg`,jpeg);
  await add(`part_views_12345678_raw_top_${now}.jpg`,jpeg);
  await add(`part_views_34123456_raw_front_${now}.jpg`,jpeg);
  await add(`source_picture_${now}.jpg`,jpeg);
  await add(`front_ortho_${now}.jpg`,jpeg.subarray(0,300));
  await add(`left_railgun_front_ortho_${now+1}.jpg`,jpeg);
  await add(`left_railgun_front_ortho_v2_${now+2}.jpg`,jpeg);
  assert.equal((await sessionImages(f)).length,3);
  assert.equal((await sessionImages({...f,isolated:false})).length,0);
  assert.equal((await sessionImages({...f,conversationId:'../'})).length,0);
  assert.equal((await sessionImages({...f,conversationId:randomUUID()})).length,0);
  const o=observeAgyImages(f);o.bind(f.conversationId);
  assert.ok(await o.finish());
  assert.equal((await fs.readFile(f.output)).subarray(1,4).toString(),'PNG');
  assert.equal((await fs.readdir(path.join(f.dir,'recovered'))).length,2);
});

test('no clobbering CLI output; cancellation cannot promote a candidate',async t=>{
  const f=await setup(t);
  await fs.copyFile(f.input,path.join(f.folder,`candidate_${Date.now()}.jpg`));
  await fs.writeFile(f.output,'owned by CLI');
  const o=observeAgyImages(f);o.bind(f.conversationId);
  assert.equal(await o.finish(),false);
  assert.equal(await fs.readFile(f.output,'utf8'),'owned by CLI');
  await fs.rm(f.output);
  const c=new AbortController();const other=observeAgyImages({...f,signal:c.signal});other.bind(f.conversationId);c.abort();
  await assert.rejects(other.finish(),/abort/i);
  await assert.rejects(fs.stat(f.output),{code:'ENOENT'});
});

async function managerFixture(t,{delayed=false}={}) {
  const f=await setup(t), bin=path.join(f.dir,'mock-agy.mjs');
  const env={MORPHOGEM_AGY_CLI:bin,MORPHOGEM_SETTINGS_FILE:path.join(f.dir,'mock-settings.json')};
  const prev=Object.fromEntries(Object.keys(env).map(k=>[k,process.env[k]]));
  t.after(()=>{for(const [k,v] of Object.entries(prev)){if(v===undefined) delete process.env[k];else process.env[k]=v;}});
  Object.assign(process.env,env);
  await fs.writeFile(bin, `import fs from 'node:fs/promises';import {randomUUID} from 'node:crypto';import path from 'node:path';
    for await (const part of process.stdin) {}
    const id=randomUUID(),angle=process.env.MORPHOGEM_IMAGE_ANGLE;
    const dir=path.join(${JSON.stringify(f.root)},id);await fs.mkdir(dir);
    console.log(JSON.stringify({event:'init',conversation_id:id}));
    if (${delayed} && angle==='side') {
      const log=process.argv[process.argv.indexOf('--log-file')+1];
      await fs.writeFile(log,'I1218 13:25:39.716480    1407 retry.go:64] CallWithRetry: attempt 1 failed (request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:generateContent": context deadline exceeded (timed out after 10m0s)), retrying in 1s');
      await fs.writeFile(${JSON.stringify(path.join(f.dir,'log-path'))},log);
      await new Promise(r=>setTimeout(r,2050));
    }
    const stem=angle?'tower_'+angle+'_ortho':'part_design_12345678_raw_design';
    const bytes=await fs.readFile(${JSON.stringify(f.input)});
    const target=path.join(dir,stem+'_'+Date.now()+'.jpg');
    await fs.writeFile(target,bytes.subarray(0,200));
    await new Promise(r=>setTimeout(r,80));
    await fs.writeFile(target,bytes);
    if(angle==='back')console.log(JSON.stringify({event:'result',result:{conversation_id:id,status:'SUCCESS',response:'done'}}));
    else setTimeout(()=>process.exit(1),30000);`);
  assert.equal(await findAgyCliExecutable(),bin,'Offline test must never start a real model');
  const project=createNewProject({preset:'blender_mcp_auto_pipeline'}), files=new Map();
  const graph=project.nodeGraph,whole=graph.nodes.find(n=>n.type==='balance_views');
  const rgba=new Uint8Array(96*96*4);
  for(let y=18;y<78;y++)for(let x=18;x<78;x++)rgba.set([31,64,130,255],4*(y*96+x));
  const doc=await registerGraphDocument(project,files,'art.png',encodeRgbaPng(96,96,rgba));
  graph.nodes.find(n=>n.type==='source_image').data.image=doc;
  const active={path:path.join(f.dir,'project.mgem'),id:project.id,directory:f.dir};
  const mgr=createAgySessionManager({sessionMgr:{getState:()=>({active})},imageIdleMs:delayed?1600:10000,imageRecovery:{root:f.root,pollMs:35,graceMs:140}});
  t.after(()=>mgr.close());
  const save=async()=>fs.writeFile(active.path,(await packProject(project,files)).bytes);
  const read=async()=> (await unpackProject(await fs.readFile(active.path))).project.nodeGraph;
  return {...f,graph,whole,doc,mgr,save,read};
}

test('parallel agy: independent conversation JPG files replace missing candidate.png before hard timeout',async t=>{
  const {whole,doc,mgr,graph,save,read}=await managerFixture(t);
  whole.params.resolution=96;whole.params.viewCount=3;whole.data.views.front=doc;
  const style=evaluateStyle(['front'],{front:Object.fromEntries(styleFields.map(k=>[k,99]))});
  whole.data.frontAudit={signature:frontSignature(graph,whole),passed:true,style};
  await save();
  const r=await mgr.runStageSession({stage:'views',targetNodeIds:[whole.id]});
  const g=await read(),n=getNode(g,whole.id);
  assert.equal(frontPhase(g,n),'locked');assert.equal(n.data.views.front.sha256,doc.sha256);
  assert.ok(n.data.views.side?.path && n.data.views.back?.path);
  assert.ok(r.durationMs<10000);
  const record=(await mgr.getSessionsSnapshot()).dispatches.at(-1);
  assert.equal(new Set(record.imageSessions.map(x=>x.conversationId)).size,2);
  assert.equal(record.batch.count,2);
});

test('isolated agy retry log grants time for the same request, then cleans the log and transfers the late JPG',async t=>{
  const {whole,doc,mgr,graph,save,dir}=await managerFixture(t,{delayed:true});
  whole.params.resolution=96;whole.params.viewCount=3;whole.data.views.front=doc;
  const style=evaluateStyle(['front'],{front:Object.fromEntries(styleFields.map(k=>[k,99]))});
  whole.data.frontAudit={signature:frontSignature(graph,whole),passed:true,style};
  await save();
  const result=await mgr.runStageSession({stage:'views',targetNodeIds:[whole.id]});
  assert.equal(result.session.logs.filter(l=>l.text.includes('延长 11 分钟')).length,1);
  const log=await fs.readFile(path.join(dir,'log-path'),'utf8');
  await assert.rejects(fs.stat(log),{code:'ENOENT'});
  const record=(await mgr.getSessionsSnapshot()).dispatches.at(-1);
  assert.equal(record.imageSessions.length,2);
  assert.equal(record.batch.count,2);
});

test('single agy: stuck after producing JPG; transfer, align, register and require independent scoring',async t=>{
  const {whole,doc,mgr,graph,save,read}=await managerFixture(t);
  whole.data.confirmed=true;whole.params.enableViewsAudit=false;
  for(const k of getViewKeysForNode(whole))whole.data.views[k]=doc;
  const bom=graph.nodes.find(n=>n.type==='auto_split');bom.data.completedStamp=nodeInputStamp(graph,bom.id);
  const pd=graph.nodes.find(n=>n.type==='part_design');
  for(const edge of graph.edges){ if(edge.fromNode===pd.id)edge.fromNode='part_design_12345678'; if(edge.toNode===pd.id)edge.toNode='part_design_12345678'; }
  pd.id='part_design_12345678';pd.params.resolution=96;
  await save();
  const r=await mgr.runStageSession({stage:'split',targetNodeIds:[pd.id],forceNewSession:true});
  assert.match(r.summary,/已核验/);
  const n=getNode(await read(),pd.id);
  assert.equal(n.data.revisions.length,1);assert.equal(n.data.confirmed,false);
  assert.ok(r.graphSummary.nodes.find(x=>x.id===pd.id).needsSplitAudit);
});
