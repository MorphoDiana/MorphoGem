import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {agentCommand,checkpoint,readSelection} from '../scripts/blender-agent.mjs';
import {prepareBranch,refinementSpec} from '../scripts/agent-refinement.mjs';
import {resolveRoute} from '../scripts/agent-route.mjs';

async function verifyAssembly(dir,assembly,left,right) {
  assert.equal(assembly.stage,'assembly');
  assert.deepEqual(assembly.parents.slice().sort(),[left.id,right.id].sort());
  assert.equal(assembly.components.length,2);
  for (const [asset,x] of [[left,0],[right,1]]) {
    const component = assembly.components.find(p=>p.partId===asset.partId);
    assert.equal(component.id,asset.id);
    assert.deepEqual(component.position,[x,0,0]);
    assert.deepEqual(component.rotation,[0,0,0]);
    assert.equal(component.scale,1);
  }
  const saved = await checkpoint(dir,assembly.id);
  assert.deepEqual(saved.components,assembly.components);
  const folder = path.join(dir,assembly.id);
  assert.ok((await fs.stat(saved.fbxPath)).size > 1024);
  assert.ok((await fs.stat(path.join(folder,'model.blend'))).size > 1024);
  const report = JSON.parse(await fs.readFile(path.join(folder,'assembly.json'),'utf8'));
  assert.equal(report.faces,left.faces+right.faces);
  assert.equal(report.parts.length,2);
  assert.ok(Array.isArray(report.warnings));
  const {min,max} = report.parts.find(p=>p.partId==='right').bounds;
  assert.ok(Math.abs((min[0]+max[0])/2 - 1) < 1e-5,'right mesh must actually be translated');
}

async function finalize(dir,run,assembly) {
  const final = await agentCommand(dir,run,'final');
  assert.equal(final.stage,'final');
  assert.notEqual(final.id,assembly.id);
  const saved = await checkpoint(dir,final.id);
  assert.equal(saved.stage,'final');
  assert.equal(saved.fbxPath,path.join(dir,final.id,'model.fbx'));
  const stat = await fs.lstat(saved.fbxPath);
  assert.ok(stat.isFile() && stat.size > 1024);
  assert.equal(stat.nlink,1);
  assert.equal(saved.faces,assembly.faces);
  return saved;
}

test('real Blender: assemble independent parts, then replay to final with only the left part replaced',
  {skip:process.env.MG_AGENT_REAL !== '1'},async t=>{
    const dir = await fs.mkdtemp(path.join(os.tmpdir(),'mg-agent-assembly-'));
    t.after(()=>fs.rm(dir,{recursive:true,force:true}));
    const run = randomUUID(), run2 = randomUUID();
    const source = path.join(dir,'build.py');
    const cube = 'bpy.ops.mesh.primitive_cube_add(size=1)';
    const rightScript = `${cube}\nbpy.context.object.scale.z = 0.5`;
    await fs.writeFile(source,cube);
    const left = await agentCommand(dir,run,'build','clay','left');
    assert.equal(left.partId,'left');
    await fs.writeFile(source,rightScript);
    const right = await agentCommand(dir,run,'build','clay','right');
    assert.equal(right.partId,'right');
    assert.notEqual(left.id,right.id);
    assert.equal(await fs.readFile(left.scriptPath,'utf8'),cube);

    const parts = [{id:left.id,position:[0,0,0]},{id:right.id,position:[1,0,0]}];
    const manifest = path.join(dir,'join.json');
    const before = await readSelection(dir);
    for (const [invalid,reason] of [
      [[parts[0],parts[0]],/unique/i],
      [[parts[0],{...parts[1],scale:0}],/placement/i],
    ]) {
      await fs.writeFile(manifest,JSON.stringify({parts:invalid}));
      await assert.rejects(agentCommand(dir,run,'assemble','join.json'),reason);
      assert.deepEqual(await readSelection(dir),before);
    }
    await fs.writeFile(manifest,JSON.stringify({parts}));
    const assembly = await agentCommand(dir,run,'assemble','join.json');
    await verifyAssembly(dir,assembly,left,right);
    const original = await finalize(dir,run,assembly);
    const mainSelection = await readSelection(dir);
    assert.equal(mainSelection.id,original.id);

    const spec = refinementSpec({key:'test',checkpointId:left.id,fromStage:'clay',throughStage:'final',partId:'left'},'test');
    await resolveRoute(dir,spec,left);
    assert.deepEqual(spec.sequence,['clay','assembly','final']);
    assert.equal(spec.assemblyId,assembly.id);
    const {folder} = await prepareBranch(dir,run2,spec,left);
    const draft = path.join(folder,'build.py');
    assert.equal(await fs.readFile(draft,'utf8'),cube);
    await fs.writeFile(draft,'bpy.ops.mesh.primitive_ico_sphere_add(subdivisions=1, radius=0.5)');
    const revised = await agentCommand(dir,run2,'build','clay','left');
    assert.equal(revised.partId,'left');
    assert.notEqual(revised.id,left.id);
    assert.notEqual(revised.faces,left.faces);
    await fs.copyFile(manifest,path.join(folder,'join.json'));
    await assert.rejects(agentCommand(dir,run2,'assemble','join.json'),/without a manifest/i);
    assert.equal((await readSelection(folder)).id,revised.id);
    const replay = await agentCommand(dir,run2,'assemble');
    assert.notEqual(replay.id,assembly.id);
    await verifyAssembly(dir,replay,revised,right);
    const updated = await finalize(dir,run2,replay);
    assert.notEqual(updated.id,original.id);
    assert.notEqual(updated.sha256,original.sha256);
    assert.equal((await readSelection(folder)).id,updated.id);
    assert.deepEqual(await readSelection(dir),mainSelection);
    assert.equal((await checkpoint(dir,original.id)).sha256,original.sha256);
    assert.equal(await fs.readFile(source,'utf8'),rightScript);
  });
