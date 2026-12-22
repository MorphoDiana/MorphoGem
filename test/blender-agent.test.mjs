import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createAgySessionManager} from '../server-agy-cli.mjs';
import {observeProgress,partFeedback,shouldReviewParts} from '../server-blender-agent.mjs';
import {createNewProject, packProject, unpackProject} from '../public/mgem-project.mjs';
import {registerGraphDocument} from '../public/node-graph.mjs';
import {agentCommand, checkpoint, readSelection} from '../scripts/blender-agent.mjs';

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(),'mg agent test '));
  const cli = path.join(directory,'mock-agy.mjs');
  const old = process.env.MORPHOGEM_AGY_CLI;
  process.env.MORPHOGEM_AGY_CLI = cli;
  t.after(async () => {
    if (old) process.env.MORPHOGEM_AGY_CLI = old;
    else delete process.env.MORPHOGEM_AGY_CLI;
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
  const mgr = createAgySessionManager({sessionMgr:{getState:()=>({active})}});
  t.after(()=>mgr.close());
  const agentUrl = new URL('../scripts/blender-agent.mjs',import.meta.url).href;
  await fs.writeFile(cli, `import fs from 'node:fs/promises';
    import path from 'node:path';
    let data=''; for await (const chunk of process.stdin) data+=chunk;
    const prompt=JSON.parse(data).message.content;
    const dir=process.env.MORPHOGEM_AGENT_DIR, run=process.env.MORPHOGEM_AGENT_RUN;
    await fs.appendFile('calls',JSON.stringify({dir,prompt,resumed:process.argv.includes('--conversation')})+'\\n');
    // Image routing instructions may follow the user line.
    const lines = prompt.split(/\\r?\\n/);
    if (dir && lines.includes('User: build cube')) {
      await fs.writeFile(path.join(dir,'build.py'),'bpy.ops.mesh.primitive_cube_add(size=1)');
      await (await import(${JSON.stringify(agentUrl)})).agentCommand(dir,run,'build');
    }
    if (dir && lines.includes('User: restore')) {
      const {agentCommand,readSelection}=await import(${JSON.stringify(agentUrl)});
      await agentCommand(dir,run,'select',(await readSelection(dir)).id);
    }
    console.log(JSON.stringify({event:'result',result:{status:'SUCCESS',conversation_id:'mock',response:'<!-- MORPHOGEM_GOAL_COMPLETE -->'}}));`);
  const calls = async () => (await fs.readFile(path.join(directory,'calls'),'utf8')).trim().split('\n').map(line=>JSON.parse(line));
  const run = (userMessage, params={}) => mgr.runMasterSession({blenderAgent:true,goalMode:true,maxGoalRounds:6,userMessage,...params});
  return {active,bytes,calls,run};
}

test('Blender Agent never uses graph gates, rejects false completion, changes strategy and bounds stalls', async t => {
  const {active,bytes,calls,run} = await fixture(t);
  await assert.rejects(run('test',{intentStage:'clay'}),{statusCode:400});
  const result = await run('test');
  assert.equal(result.goalStatus,'stalled');
  assert.equal(result.goalRoundsRan,4);
  assert.deepEqual(result.dispatches,[]);
  const rows = await calls();
  assert.match(rows[0].prompt,/source_image/);
  assert.match(rows[2].prompt,/CHANGE STRATEGY/);
  assert.ok(rows[1].resumed);
  assert.deepEqual(await fs.readFile(active.path),Buffer.from(bytes));
  await run('node question',{blenderAgent:false,goalMode:false});
  const node = (await calls()).at(-1);
  assert.equal(node.dir,undefined);
  assert.equal(node.resumed,false);
  assert.doesNotMatch(node.prompt,/Blender Agent \|/);
  const {project,files} = await unpackProject(bytes);
  const src = project.nodeGraph.nodes.find(n => n.type === 'source_image');
  const changed = Buffer.concat([files.get(src.data.image.path),Buffer.from('other')]);
  src.data.image = await registerGraphDocument(project,files,'other.png',changed,src.id);
  await fs.writeFile(active.path,(await packProject(project,files)).bytes);
  await run('changed',{maxGoalRounds:1});
  const after = (await calls()).at(-1);
  assert.notEqual(after.dir,rows[0].dir);
  assert.equal(after.resumed,false);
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
});

test('real Blender: build from ungated master, publish, resume, reject stale and corrupted versions', {skip:!process.env.MG_AGENT_REAL}, async t => {
  const {run,calls,active} = await fixture(t);
  const done = await run('build cube');
  assert.equal(done.goalStatus,'completed');
  const dir = (await calls())[0].dir;
  const current = await readSelection(dir);
  const asset = await checkpoint(dir,current.id);
  assert.equal(asset.faces,6);
  assert.ok(asset.previewPath);
  if (process.env.MG_AGENT_LOOKDEV) {
    const inspection = await agentCommand(dir,'inspection','inspect');
    assert.equal(inspection.partCount,1);
    assert.equal(inspection.measured,0);
    assert.deepEqual(await readSelection(dir),current);
    assert.ok((await fs.stat(path.join(inspection.folder,'geometry','iso.png'))).size > 100);
  }
  const project = async () => (await unpackProject(await fs.readFile(active.path))).project;
  const preview = async () => (await project()).nodeGraph.nodes.filter(n=>n.data?.agentAsset);
  assert.equal((await preview()).length,1);
  const before = await fs.readFile(active.path);
  await assert.rejects(agentCommand(dir,'invalid','select','00000000-0000-0000-0000-000000000000'),{code:'ENOENT'});
  await assert.rejects(agentCommand(dir,'invalid','select','../other'),/Invalid checkpoint/);
  assert.deepEqual(await readSelection(dir),current);
  assert.equal((await run('no action',{maxGoalRounds:1})).goalStatus,'max_rounds');
  assert.deepEqual(await fs.readFile(active.path),before);
  if (process.env.MG_AGENT_LOOKDEV) {
    await fs.writeFile(path.join(dir,'refs.json'),JSON.stringify({front:asset.previewPath}));
    for (const stage of ['coloring','material']) {
      const result = await agentCommand(dir,'lookdev',stage);
      assert.equal(result.texturePaths.length,1);
      assert.equal(result.stage,stage);
      assert.ok(Number.isFinite(result.score));
      assert.ok((await fs.stat(path.join(dir,result.id,'model.blend'))).size > 0);
      assert.equal((await run('restore')).goalStatus,'completed');
      assert.equal((await preview())[0].data.candidates[0].resources.length,1);
    }
    await agentCommand(dir,'rollback','select',current.id);
  }
  assert.equal((await run('restore')).goalStatus,'completed');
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
  await assert.rejects(run('restore'),/does not match/);
  assert.deepEqual(await fs.readFile(active.path),prior);
});
