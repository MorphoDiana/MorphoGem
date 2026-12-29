import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID as uuid} from 'node:crypto';
import {apiProduction} from '../scripts/agent-studio-workers.mjs';
import {agentCommand,checkpoint,readSelection} from '../scripts/blender-agent.mjs';
import {savePolicy} from '../scripts/agent-quality.mjs';
import {readReceipt} from '../scripts/agent-route.mjs';
import {readCheckpointOperations} from '../scripts/clay-operation-edits.mjs';
import {encodeRgbaPng} from '../scripts/mask-and-ratio-guides.mjs';
import {digest} from '../scripts/master-schema.mjs';
import {productionTempRoot} from '../server/server-blender.mjs';
import {withWorkspaceWorker} from '../server/server-sandbox.mjs';

test('real Blender: a pinned clay edit rebuilds only its branch without a Worker or provider',
  {skip:process.env.MG_AGENT_REAL!=='1'},async t=>{
  const projectDir=await fs.mkdtemp(path.join(productionTempRoot(),'mg-edit-pipeline-'));
  t.after(()=>fs.rm(projectDir,{recursive:true,force:true,maxRetries:4}));
  const workspaceKey='fixture',dir=path.join(projectDir,'work','blender-agent',workspaceKey);
  await fs.mkdir(dir,{recursive:true});
  const run=uuid(),part={id:'case',name:'Case',dimensions:[1,1,1],surfaceType:'hard_surface'};
  const scope={partId:part.id,partName:part.name};
  await savePolicy(dir,run,{});
  async function record(manifest) {
    await fs.writeFile(path.join(dir,'stage.json'),JSON.stringify(manifest));
    return agentCommand(dir,run,'record','stage.json');
  }
  const pixels=new Uint8Array(256*256*4).fill(255);
  for(let y=32;y<224;y++) for(let x=32;x<224;x++) pixels.set([104,136,168,255],4*(256*y+x));
  await fs.writeFile(path.join(dir,'face.png'),encodeRgbaPng(256,256,pixels));
  await record({stage:'bom',parts:[part]});
  await record({...scope,stage:'part_design',images:{design:'face.png'}});
  const images=Object.fromEntries(['front','left','right','back','top'].map(role=>[role,'face.png']));
  const source=await record({...scope,stage:'part_views',images});
  const script='bpy.ops.mesh.primitive_cube_add(size=1,location=(0,0,0.5))\nbpy.context.object.name="Case"\n';
  await fs.writeFile(path.join(dir,'build.py'),script);
  const prior=await agentCommand(dir,run,'build','clay',part.id);
  const old=await readReceipt(dir,prior.id);
  assert.equal(old.faces,6);

  const offline=()=>assert.fail('Typed geometry edits must not prepare a Worker or invoke a provider');
  const {produce}=apiProduction({projectDir,taskId:uuid(),assertCurrent(){},references:offline,
    runtimeOptions:{assertRoute:offline}});
  const geometryEdits=[{operationId:'round_case',meshName:'Case',op:'bevel',params:{width:0.025,segments:2}}];
  const job={kind:'produce',stage:'clay',jobId:uuid(),partId:part.id,part,workspaceKey,
    sourceId:source.id,viewId:source.id,settings:{},geometryEdit:{baseId:prior.id,digest:digest(old),geometryEdits}};
  const context={signal:new AbortController().signal,effect:offline};
  await assert.rejects(produce({...job,jobId:uuid(),geometryEdit:{...job.geometryEdit,digest:digest('stale')}},context),
    {code:'LINEAGE_INVALID'});
  const other={...job,jobId:uuid()};
  const [result,sibling]=await Promise.all([job,other].map(ticket=>
    withWorkspaceWorker(projectDir,workspace=>produce(ticket,{...context,workspace}))));
  assert.equal(sibling.ok,true);
  assert.notEqual(sibling.head.id,result.head.id);
  assert.equal((await checkpoint(dir,sibling.head.id)).createdBy,other.jobId);
  assert.equal((await readSelection(path.join(dir,'refine-'+other.jobId))).id,sibling.head.id);
  assert.equal(await fs.stat(path.join(projectDir,'.workspace-frozen')).catch(()=>null),null);
  assert.equal(result.ok,true);
  assert.notEqual(result.head.id,prior.id);
  const next=await checkpoint(dir,result.head.id);
  assert.equal(next.createdBy,job.jobId);
  assert.equal(next.parent,source.id);
  assert.equal(next.viewId,source.id);
  assert.ok(next.faces>old.faces && Number.isFinite(next.score),JSON.stringify(next.warnings));
  assert.equal(next.auditRequired,true);
  assert.deepEqual(await readCheckpointOperations(next),geometryEdits);
  assert.equal((await readSelection(path.join(dir,'refine-'+job.jobId))).id,next.id);
  assert.equal((await readSelection(dir)).id,prior.id);
  assert.deepEqual(await readReceipt(dir,prior.id),old);
  const base=await checkpoint(dir,prior.id);
  assert.equal(await fs.readFile(base.scriptPath,'utf8'),script);
  await fs.appendFile(base.scriptPath,'# altered after approval');
  await assert.rejects(produce({...job,jobId:uuid()},context),/Checkpoint script, texture or preview changed/);
});
