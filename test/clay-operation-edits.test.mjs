import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {findBlender,findBundledPython,productionTempRoot} from '../server/server-blender.mjs';
import {buildGeneratedMesh} from '../server/server-sandbox.mjs';
import {sha256Hex} from '../scripts/master-schema.mjs';
import {buildEditedClayScript,normalizeClayOperationEdits,readCheckpointOperations,
  readClayOperations} from '../scripts/clay-operation-edits.mjs';

const move={operationId:'lift',meshName:'Shell',op:'translate',params:{x:2,z:0.1}};
const bevel={operationId:'rim_1',meshName:'Shell',op:'bevel',params:{width:0.004,segments:2}};
const invalid={code:'INVALID_REQUEST'};
const corrupt={code:'ARTIFACT_CORRUPT'};

async function fixture(t) {
  const dir=await fs.mkdtemp(path.join(productionTempRoot(),'mg-clay-edits-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true,maxRetries:3}));
  const save=async script=>{
    const folder=await fs.mkdtemp(path.join(dir,'version-'));
    const scriptPath=path.join(folder,'build.py');
    await fs.writeFile(scriptPath,script);
    return {stage:'clay',scriptPath,resources:{'build.py':sha256Hex(script)}};
  };
  return {dir,save};
}

test('clay edits validate each kind, scope, numeric ranges and unique IDs',()=>{
  const rows=[move,bevel,{...move,operationId:'wide',op:'scale',params:{x:0.001,z:1000}},
    {...move,operationId:'tilt',op:'rotate',params:{y:-360}}];
  assert.deepEqual(normalizeClayOperationEdits(rows),rows);
  for(const bad of [undefined,[],Array(1),[move,move],[move,null],
    Array.from({length:33},(_,n)=>({...move,operationId:'a'+n})),
    [bevel,{...bevel,operationId:'duplicate_bevel'}]]) {
    assert.throws(()=>normalizeClayOperationEdits(bad),invalid);
  }
  for(const patch of [{operationId:'bad id'},{meshName:''},{meshName:'A\nB'},{meshName:'Shell '},
    {meshName:'A'.repeat(256)},{op:'extrude'},{script:'x'},{params:{}},{params:{x:1,code:'x'}},
    {params:{x:'1'}},{params:{x:NaN}},{params:{x:Infinity}},{params:{x:10001}},
    {op:'scale',params:{y:0}},{op:'rotate',params:{z:-361}},
    {op:'bevel',params:{x:1}},{op:'bevel',params:{width:0}},{op:'bevel',params:{segments:1.5}},
    {op:'bevel',params:{segments:13}}]) {
    assert.throws(()=>normalizeClayOperationEdits([{...move,...patch}]),invalid);
  }
});

test('patch an existing operation in place, preserving script, order and omitted params',async t=>{
  const {save}=await fixture(t);
  const base='# Shell\r\nbpy.ops.mesh.primitive_cube_add(size=2)\r\nbpy.context.object.name="Shell"';
  const original=await save(base);
  assert.deepEqual(await readCheckpointOperations(original),[]);
  const first=await buildEditedClayScript(original,[move,bevel]);
  assert.equal(first.slice(0,base.length),base);
  assert.equal(await fs.readFile(original.scriptPath,'utf8'),base);
  const previous=await save(first);
  const clip={...bevel,params:{segments:3}};
  const second=await buildEditedClayScript(previous,[clip,{...move,params:{x:-1}}]);
  assert.equal(await fs.readFile(previous.scriptPath,'utf8'),first);
  assert.deepEqual(readClayOperations(second),[
    {...move,params:{x:-1,z:0.1}},{...bevel,params:{width:0.004,segments:3}}]);
  assert.equal(await buildEditedClayScript(await save(second),[clip]),second);
  assert.equal(await buildEditedClayScript(original,readClayOperations(second)),second);
  await assert.rejects(buildEditedClayScript(original,[clip]),invalid);
  for(const change of [{...move,op:'rotate'},{...move,meshName:'Door'},{...bevel,operationId:'other'}])
    await assert.rejects(buildEditedClayScript(previous,[change]),invalid);
});

test('verified clay recipes retain earlier batches beyond 32 edits without raising the per-patch cap',async t=>{
  const {save}=await fixture(t);
  const rows=Array.from({length:32},(_,i)=>({...move,operationId:'a'+i,meshName:'Part'+i}));
  const parent=await save(await buildEditedClayScript(await save('# model'),rows));
  const updated=await save(await buildEditedClayScript(parent,[move]));
  assert.deepEqual(await readCheckpointOperations(updated),[...rows,move]);
  assert.deepEqual(await readCheckpointOperations(parent),rows);
  await assert.rejects(buildEditedClayScript(parent,[...rows,move]),invalid);
});

test('clay edits reject changed checkpoints and malformed metadata, and keep mesh names as data',async t=>{
  const {save}=await fixture(t);
  const cp=await save('# old');
  const tricky={...move,meshName:'外壳"); raise Exception("oops") #'};
  const edited=await buildEditedClayScript(cp,[tricky]);
  assert.ok(!edited.includes('oops'));
  assert.deepEqual(readClayOperations(edited),[tricky]);
  for(const bad of [edited+'# extra',edited.slice(0,-1),edited.replace('bm.free()','pass')])
    assert.throws(()=>readClayOperations(bad),corrupt);
  await assert.rejects(buildEditedClayScript({...cp,stage:'material'},[move]),{code:'LINEAGE_INVALID'});
  await assert.rejects(readCheckpointOperations({...cp,resources:{}}),corrupt);
  await fs.appendFile(cp.scriptPath,'# changed');
  await assert.rejects(buildEditedClayScript(cp,[move]),corrupt);
  await assert.rejects(readCheckpointOperations(cp),corrupt);
  await assert.rejects(buildEditedClayScript(await save(Buffer.from([255])),[move]),corrupt);
  await assert.rejects(buildEditedClayScript(await save('#'.repeat(256*1024)),[move]),invalid);
});

test('real Blender: assembled clay strips builder colors from both FBX and BLEND',
  {skip:process.env.MG_AGENT_REAL!=='1'},async t=>{
  const blender=await findBlender(),python=await findBundledPython(blender);
  const {dir,save}=await fixture(t);
  const {scriptPath}=await save(`bpy.ops.mesh.primitive_cube_add(size=2)
material = bpy.data.materials.new("DraftRed")
material.diffuse_color = (1, 0, 0, 1)
bpy.context.object.data.materials.append(material)`);
  const {files}=await buildGeneratedMesh({projectDir:dir,scriptPath,python,blender,clayDelivery:true});
  for (const name of ['model.fbx','model.blend']) await fs.writeFile(path.join(dir,name),files[name]);
  const verify=`import bpy
def check():
    meshes = [o.data for o in bpy.context.scene.objects if o.type == "MESH"]
    assert len(meshes) == 1 and len(meshes[0].polygons) == 6
    assert not meshes[0].materials
check()
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.fbx(filepath=${JSON.stringify(path.join(dir,'model.fbx'))},use_image_search=False)
check()
print("CLAY_EXPORT_OK")`;
  const {stdout}=await promisify(execFile)(blender,['--background','--factory-startup','--disable-autoexec',
    path.join(dir,'model.blend'),'--python-exit-code','1','--python-expr',verify],{windowsHide:true,timeout:120000});
  assert.match(stdout,/CLAY_EXPORT_OK/);
});

test('Blender sandbox rebuilds revised geometry and keeps the linked child mesh intact',async t=>{
  const blender=await findBlender();
  if(!blender) return t.skip('Blender not configured');
  const python=await findBundledPython(blender);
  const {dir,save}=await fixture(t);
  const base=await save(`bpy.ops.mesh.primitive_cube_add(size=2, location=(5, 2, 3))
shell = bpy.context.object
shell.name = "Shell"
shell.scale.y = 2
shell.rotation_euler.z = math.pi / 2
child = bpy.data.objects.new("Shell.001", shell.data)
bpy.context.collection.objects.link(child)
child.parent = shell
child.location.x = 4
bpy.context.view_layer.update()
def bounds(obj):
    points = [obj.matrix_world @ v.co for v in obj.data.vertices]
    return [Vector(fn(v[k] for v in points) for k in range(3)) for fn in (min,max)]
before = bounds(child)
`);
  const first=await buildEditedClayScript(base,[
    move,{...move,operationId:'stretch',op:'scale',params:{x:2}},
    {...move,operationId:'turn',op:'rotate',params:{z:90}},bevel]);
  const edited=await buildEditedClayScript(await save(first),[{...move,params:{x:4,y:0.5}}]);
  const verified=await save(edited+`
assert shell.data != child.data and len(child.data.polygons) == 6
assert len(shell.data.polygons) > 6
assert all((a-b).length < 1e-5 for a,b in zip(bounds(child), before))
lo,hi = bounds(shell)
assert (lo - Vector((8, -1.5, 2.1))).length < 1e-4, lo
assert (hi - Vector((10, 6.5, 4.1))).length < 1e-4, hi
`);
  const build=cp=>buildGeneratedMesh({projectDir:dir,scriptPath:cp.scriptPath,python,blender});
  const {files,topology}=await build(verified);
  assert.ok(files['model.fbx'].length && files['model.blend'].length);
  assert.ok(topology.faces>12);
  const missing=await save(await buildEditedClayScript(base,[{...move,meshName:'Missing'}]));
  await assert.rejects(build(missing),{code:'WORKER_FAILED'});
});
