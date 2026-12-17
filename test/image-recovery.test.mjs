import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import os from 'node:os';
import {createAgySessionManager,findAgyCliExecutable} from '../server-agy-cli.mjs';
import {createNewProject,packProject,unpackProject} from '../public/mgem-project.mjs';
import {getNode,registerGraphDocument,frontPhase,computeViewsSignature,auditReferenceSignature,frontSignature} from '../public/node-graph.mjs';
import {encodeRgbaPng} from '../scripts/mask-and-ratio-guides.mjs';
import {evaluateStyle,styleFields} from '../public/style-policy.mjs';
import {viewBatch} from '../public/style-prompts.mjs';
import {verifyImageTurn} from '../scripts/image-route.mjs';

function blue() {
  const data=new Uint8Array(96*96*4);
  for(let y=12;y<84;y++) for(let x=18;x<78;x++) data.set([28,57,133,255],(y*96+x)*4);
  return encodeRgbaPng(96,96,data);
}

test('old 0.55 annotation and even explicit front in repair list cannot reset a locked six-view batch',()=>{
  const graph=createNewProject({preset:'blender_mcp_auto_pipeline'}).nodeGraph;
  const node=graph.nodes.find(n=>n.type==='balance_views');
  const keys=['front','left','right','top','bottom','back'];
  node.data.views=Object.fromEntries(keys.map(k=>[k,{sha256:k,path:`${k}.png`} ]));
  const signature=frontSignature(graph,node);
  node.data.frontAudit={signature,passed:true,style:evaluateStyle(['front'],{front:Object.fromEntries(styleFields.map(k=>[k,95]))})};
  node.data.viewsAudit={frontSignature:signature,viewsSignature:computeViewsSignature(node),referenceSignature:auditReferenceSignature(graph,node),
    passed:false,hasFatalMisalignment:true,repairViews:['bottom','top','left','right','back','front']};
  assert.deepEqual(viewBatch(graph,node).generate,['bottom']);
  node.data.lastRepairKey='bottom';
  assert.deepEqual(viewBatch(graph,node).generate,['top']);
  node.data.viewsAudit.repairViews=['front'];
  assert.deepEqual(viewBatch(graph,node).generate,[]);
});

test('registered image outranks later 503; missing or unchanged output never does',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'mg-outcome-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const file=path.join(dir,'project.mgem');
  const project=createNewProject({preset:'blender_mcp_auto_pipeline'}), files=new Map();
  const n=project.nodeGraph.nodes.find(n=>n.type==='balance_views');
  const original=Buffer.from((await packProject(project,files)).bytes);
  n.data.views.front=await registerGraphDocument(project,files,'front.png',blue());
  await fs.writeFile(file,(await packProject(project,files)).bytes);
  const task={work:dir,expected:[{id:n.id,key:'front',required:true}]};
  const verify=()=>verifyImageTurn({file,original,task,response:'已成功写回首版，第二次精修 HTTP 503',fallback:true});
  assert.equal(await verify(),'recovered');
  task.expected[0].hash=n.data.views.front.sha256;
  await assert.rejects(verify(),{code:'IMAGE_CHANGED'});
});

test('stalled worker pauses without replay; a new isolated raw image is salvaged and still requires review',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'mg-stall-'));
  const cli=path.join(dir,'mock-agy.mjs');
  const env={MORPHOGEM_AGY_CLI:cli,MORPHOGEM_SETTINGS_FILE:path.join(dir,'settings.json')};
  const old=Object.fromEntries(Object.keys(env).map(k=>[k,process.env[k]]));
  Object.assign(process.env,env);
  t.after(async()=>{
    for(const [k,v] of Object.entries(old)) if(v===undefined) delete process.env[k];else process.env[k]=v;
    await fs.rm(dir,{recursive:true,force:true});
  });
  const project=createNewProject({preset:'blender_mcp_auto_pipeline'}), files=new Map();
  const n=project.nodeGraph.nodes.find(n=>n.type==='balance_views');
  n.params.resolution=96;
  project.nodeGraph.nodes.find(n=>n.type==='source_image').data.image=await registerGraphDocument(project,files,'source.png',blue());
  const active={directory:dir,id:project.id,path:path.join(dir,'project.mgem')};
  const before=Buffer.from((await packProject(project,files)).bytes);
  await fs.writeFile(active.path,before);
  await fs.writeFile(cli,`import fs from 'node:fs/promises';
    let input='';for await(const x of process.stdin) input+=x;
    const work=JSON.parse(input).message.content.trim().split('\\n').at(-1);
    await fs.appendFile('calls','x');
    if(await fs.stat('new.png').catch(()=>null))await fs.copyFile('new.png',work+'/${n.id}_raw_front.png');
    setTimeout(()=>process.exit(1),10000);`);
  assert.equal(await findAgyCliExecutable(),cli);
  const mgr=createAgySessionManager({sessionMgr:{getState:()=>({active})},imageIdleMs:900});
  t.after(()=>mgr.close());
  const run=()=>mgr.runStageSession({stage:'views',targetNodeIds:[n.id]});
  await fs.mkdir(path.join(dir,'work'),{recursive:true});
  await fs.writeFile(path.join(dir,'work',`${n.id}_raw_front.png`),blue());
  await assert.rejects(run(),{code:'IMAGE_STALLED'});
  assert.deepEqual(await fs.readFile(active.path),before);
  await fs.writeFile(path.join(dir,'new.png'),blue());
  const result=await run();
  assert.match(result.summary,/已核验/);
  assert.equal(await fs.readFile(path.join(dir,'calls'),'utf8'),'xx');
  const {project:p}=await unpackProject(await fs.readFile(active.path));
  assert.equal(frontPhase(p.nodeGraph,getNode(p.nodeGraph,n.id)),'audit');
});
