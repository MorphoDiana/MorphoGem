import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {agentCommand,readSelection} from '../scripts/blender-agent.mjs';
import {prepareBranch} from '../scripts/agent-refinement.mjs';

test('part revisions retain the camera source and cannot skip painting',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'paint-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const id=randomUUID(),viewId=randomUUID(),run=randomUUID();
  const asset={id,stage:'clay',partId:'gate',viewId};
  const {folder}=await prepareBranch(dir,run,{checkpointId:id,sequence:['clay','coloring','material']},asset);
  assert.equal((await readSelection(folder)).viewId,viewId);
  for (const stage of ['part_views','clay']) {
    await fs.writeFile(path.join(dir,'selected.json'),JSON.stringify({...asset,stage}));
    await assert.rejects(agentCommand(dir,'main','build','material','gate'),/Use coloring/);
    assert.equal((await readSelection(dir)).id,id);
  }
});

test('rebuilding a projected material cannot silently replace a full atlas or a local patch',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'paint-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const id=randomUUID(),stage='coloring',partId='gate';
  await fs.mkdir(path.join(dir,id));
  await fs.writeFile(path.join(dir,'selected.json'),JSON.stringify({id,stage,partId}));
  for (const key of ['T_Albedo_projected.png','T_Albedo_patch_abc123.png']) {
    await fs.writeFile(path.join(dir,id,'receipt.json'),JSON.stringify({id,stage,resources:{[key]:'test'}}));
    await assert.rejects(agentCommand(dir,'main','build','material',partId),/Use material/);
    assert.equal((await readSelection(dir)).id,id);
  }
});
