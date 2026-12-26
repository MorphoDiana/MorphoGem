import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {verifySpineExport,createSpineProject} from '../scripts/spine-project.mjs';
import {encodeRgbaPng} from '../scripts/mask-and-ratio-guides.mjs';
import {compileSpine,readLayers,spineArchive} from '../server/workshop-spine.mjs';
import {unzip,zipStoreBytes} from '../public/mgem-project.mjs';

const png=encodeRgbaPng(16,48,new Uint8Array(16*48*4).fill(179)).toString('base64');
const input={width:100,height:120,layers:[{name:'飘带',x:20,y:4,png},{name:'knot',x:12,y:0,png}]};
const source=readLayers(input);
const plan={
  bones:[{name:'tip',parent:'knot',x:28,y:28},{name:'knot',parent:'root',x:28,y:4}],
  bindings:[{bone:'knot',bend:'tip'},{bone:'knot'}],
  animations:[{name:'摆动',tracks:[
    {bone:'tip',keys:[[0,0],[.5,24],[1,-15],[1.5,0]]},
    {bone:'knot',keys:[[0,0],[1,0,4,5,1.2,.8]]}
  ]}],
};

test('3.8 archive pins the hull, internal edges, bone weights and original PNG placements',async()=>{
  const {bytes,metadata}=spineArchive(source,plan);
  const files=await unzip(bytes);
  assert.deepEqual(metadata,{bones:3,layers:2,meshes:1,animations:['摆动']});
  assert.deepEqual(Object.keys(files),['skeleton.json','images/part_01.png','images/part_02.png']);
  assert.equal(Buffer.from(files['images/part_01.png']).toString('base64'),png);
  const {bones,skins,animations}=JSON.parse(new TextDecoder().decode(files['skeleton.json']));
  assert.deepEqual(bones,[{name:'root'},{name:'knot',parent:'root',x:28,y:116},{name:'tip',parent:'knot',x:0,y:-24}]);
  const {part_01,part_02}=skins[0].attachments;
  const mesh=part_01.part_01;
  assert.equal(mesh.hull,12);
  assert.equal(mesh.uvs.length,30);
  assert.equal(mesh.triangles.length,48);
  assert.equal(mesh.edges.length,60);
  assert.ok(mesh.edges.every(i=>i%2===0 && i>=0 && i<mesh.uvs.length));
  assert.deepEqual(part_02.part_02,{type:'region',x:-8,y:-20,width:16,height:48});
  assert.deepEqual(animations.摆动.bones.knot.scale,[{time:0,x:1,y:1},{time:1,x:1.2,y:.8}]);
  assert.deepEqual(animations.摆动.bones.knot.translate.at(-1),{time:1,x:4,y:5});
  let at=0,mixed=0;
  for(let i=0;i<mesh.uvs.length;i+=2) {
    const n=mesh.vertices[at++];
    if (n===2) mixed++;
    let sum=0;
    for(let j=0;j<n;j++) {
      const [bone,x,y,w]=mesh.vertices.slice(at,at+4);
      at+=4;
      assert.ok([1,2].includes(bone));
      assert.equal(28+x,20+mesh.uvs[i]*16);
      assert.equal((bone===1?4:28)-y,4+mesh.uvs[i+1]*48);
      sum+=w;
    }
    assert.equal(sum,1);
  }
  assert.ok(mixed);
  assert.equal(at,mesh.vertices.length);
});

test('Spine refuses corrupt PNGs, duplicate names, invalid bounds and incomplete rig or motion replies',()=>{
  for (const change of [
    d=>d.width=4097,d=>d.layers[1].x=-1,d=>d.layers[0].y=73,d=>d.layers[1].name='飘带',
    d=>d.layers[0].name='../tail',d=>d.layers=[],d=>d.layers[0].png=png.slice(0,-4)+'AAAA',
  ]) {
    const copy=structuredClone(input);
    change(copy);
    assert.throws(()=>readLayers(copy));
  }
  for (const change of [
    d=>d.bones[1].parent='tip',d=>d.bones[0].parent='ghost',d=>d.bones[1].name='tip',
    d=>d.bones[1].x=Infinity,d=>d.bones[0].y=89,d=>d.bones[0].parent='root',
    d=>d.bindings.pop(),d=>d.bindings[1].bone='absent',d=>d.bindings[0].bend=null,
    d=>d.animations.push(d.animations[0]),d=>d.animations[0].name='__proto__',
    (d,t)=>t.bone='missing',(d,t)=>t.keys[0][0]=.5,(d,t)=>t.keys[1][1]=NaN,
    (d,t)=>t.keys[2][0]=31,(d,t)=>t.keys[1]=[.5,0,0,0,1,0],
    d=>d.animations[0].tracks=[{bone:'tip',keys:[[0,0],[1,0]]}],
    d=>d.animations[0].tracks=[{bone:'tip',keys:[[0,180],[1,-180]]}],
  ]) {
    const copy=structuredClone(plan);
    change(copy,copy.animations[0].tracks[0]);
    assert.throws(()=>compileSpine(source.layout,copy));
  }
});

test('Spine CLI verifies the editor round trip, including weights, edges, slots, atlas and motion',()=>{
  const {data}=compileSpine(source.layout,plan);
  const atlas='character.png\npart_01\npart_02\n';
  const copy=structuredClone(data);
  copy.animations.摆动.bones.knot.scale[0]={};
  assert.equal(verifySpineExport(data,copy,atlas).timelineKeys,8);
  assert.throws(()=>verifySpineExport(data,copy,'part_01'));
  for (const change of [
    d=>d.skeleton.spine='4.2',d=>d.bones[1].x++,d=>d.slots.reverse(),
    (d,m)=>m.edges.splice(2,2),(d,m)=>m.triangles[1]++,(d,m)=>m.vertices[2]++,
    d=>d.animations.摆动.bones.tip.rotate.pop(),d=>d.animations.摆动.bones.knot.scale[1].x=1,
  ]) {
    const edited=structuredClone(data);
    change(edited,edited.skins[0].attachments.part_01.part_01);
    assert.throws(()=>verifySpineExport(data,edited,atlas));
  }
});

test('Spine CLI rejects external image paths and existing output before launching an editor',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'mg-spine-cli-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true,maxRetries:3}));
  const executable=path.join(dir,'Spine.exe'),zip=path.join(dir,'workshop.zip');
  await fs.writeFile(executable,'unused');
  const {bytes}=spineArchive(source,plan);
  await fs.writeFile(zip,bytes);
  await assert.rejects(createSpineProject(executable,zip,dir),{code:'EEXIST'});
  const files=await unzip(bytes);
  const data=JSON.parse(new TextDecoder().decode(files['skeleton.json']));
  data.skins[0].attachments.part_01.part_01.path='../outside';
  files['skeleton.json']=Buffer.from(JSON.stringify(data));
  await fs.writeFile(zip,zipStoreBytes(files));
  await assert.rejects(createSpineProject(executable,zip,path.join(dir,'fresh')),/Invalid MorphoGem Spine ZIP/);
  assert.deepEqual((await fs.readdir(dir)).sort(),['Spine.exe','workshop.zip']);
});
