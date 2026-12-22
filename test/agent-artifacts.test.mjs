import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {crc32} from 'node:zlib';
import {encodeRgbaPng} from '../scripts/mask-and-ratio-guides.mjs';
import {recordArtifact,artifactCheckpoint} from '../scripts/agent-artifacts.mjs';

const png = encodeRgbaPng(1,1,Uint8Array.of(255,0,0,255));
const bom = {stage:'bom',parts:[{id:'hat',name:'帽子',description:'蓝色'}]};
const hat = {partId:'hat',partName:'帽子'};
const view = name => ({stage:'whole_views',images:{front:name}});
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'artifact-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const dir = path.join(root,'checkpoints'), baseDir = path.join(root,'input');
  await fs.mkdir(dir);
  await fs.mkdir(path.join(baseDir,'nested'),{recursive:true});
  await fs.writeFile(path.join(baseDir,'nested','图.PNG'),png);
  const run = randomUUID();
  const add = (manifest,parent=null)=>recordArtifact(dir,run,manifest,{baseDir,parent});
  return {root,dir,baseDir,run,add};
}

test('records partial views, BOM, design and part views with verified shared ancestry',async t=>{
  const {dir,run,baseDir,add} = await fixture(t);
  const whole = await add(view('nested/图.PNG'));
  const list = await add({...bom,summary:'确认'},whole.id);
  const design = await add({...hat,stage:'part_design',images:{design:'nested/图.PNG'}},list.id);
  const views = await add({...hat,stage:'part_views',parents:[whole.id,design.id],images:{top:'nested/图.PNG'}},design.id);
  assert.deepEqual(views.parents,[design.id,whole.id]);
  assert.equal(views.parent,design.id);
  assert.deepEqual(list.parts,bom.parts);
  assert.equal(list.summary,'确认');
  assert.equal(whole.images.front,'ref_front.png');
  assert.equal(design.images.design,'ref_design.png');
  assert.equal(views.images.top,'ref_top.png');
  await fs.rm(baseDir,{recursive:true});
  for (const asset of [whole,list,design,views]) {
    assert.equal(asset.createdBy,run);
    assert.match(asset.sha256,/^[a-f0-9]{64}$/);
    assert.deepEqual(await artifactCheckpoint(dir,asset.id),asset);
    assert.deepEqual((await fs.readdir(path.join(dir,asset.id))).sort(),['receipt.json',...Object.values(asset.images)].sort());
  }
  const copy = await recordArtifact(dir,randomUUID(),view(`${whole.id}/ref_front.png`));
  assert.equal(copy.fingerprint,whole.fingerprint);
  assert.notEqual(copy.sha256,whole.sha256);
  assert.equal((await fs.readdir(dir)).length,5);
  await fs.unlink(path.join(dir,whole.id,'ref_front.png'));
  await assert.rejects(artifactCheckpoint(dir,views.id));
  await assert.rejects(add(bom,list.id));
});

test('empty, invalid or unverified manifests never publish a receipt',async t=>{
  const {dir,add} = await fixture(t);
  const images = {front:'nested/图.PNG'};
  for (const manifest of [null,{}, {stage:'bom'}, {...bom,parts:[]}, {...bom,parts:[...bom.parts,...bom.parts]},
    {...bom,parts:[{id:' ',name:'hat'}]}, {stage:'whole_views'}, {stage:'whole_views',images:{iso:'nested/图.PNG'}},
    {stage:'part_design',...hat,images}, {stage:'part_design',images:{design:'nested/图.PNG'}},
    {stage:'part_views',partId:'hat',images}, {stage:'part_views',...hat,images:{}},
    {...bom,parents:['../']}, {...bom,parents:[randomUUID()]}, {stage:'whole_views',images:{...images,top:'missing.png'}}]) {
    await assert.rejects(add(manifest));
  }
  await assert.rejects(add(bom,randomUUID()));
  await assert.rejects(artifactCheckpoint(dir,'../input'));
  assert.deepEqual(await fs.readdir(dir),[]);
});

test('enforces the same part ID grammar on BOM and image stages, and a 64-part limit',async t=>{
  const {add} = await fixture(t);
  const parts = Array.from({length:64},(_,i)=>({id:`P_${i}-x`,name:`part ${i}`}));
  parts[0].id = '0'.repeat(80);
  await add({...bom,parts});
  await assert.rejects(add({...bom,parts:[...parts,{id:'extra',name:'extra'}]}));
  for (const id of ['a'.repeat(81),' x','-part','_part','a/b','a.b','帽子',42]) {
    await assert.rejects(add({...bom,parts:[{id,name:'hat'}]}),/partId/);
    await assert.rejects(add({...hat,stage:'part_design',partId:id,images:{design:'nested/图.PNG'}}),/partId/);
  }
});

test('handles Electron Windows lstat dev=0 without relaxing inode checks', {skip:process.platform !== 'win32'},async t=>{
  const {add,dir} = await fixture(t);
  const lstat = fs.lstat;
  let replaced = false;
  t.mock.method(fs,'lstat',async (...args)=>{
    const stat = await lstat(...args);
    stat.dev = 0;
    if (replaced) stat.ino += 100;
    return stat;
  });
  const record = await add(view('nested/图.PNG'));
  assert.deepEqual(await artifactCheckpoint(dir,record.id),record);
  replaced = true;
  await assert.rejects(artifactCheckpoint(dir,record.id),/file changed/);
});

test('rejects absolute paths, traversal, streams, disguised PNGs, bad CRC and corrupt deflate',async t=>{
  const {root,dir,baseDir,add} = await fixture(t);
  await fs.writeFile(path.join(root,'outside.png'),png);
  await fs.writeFile(path.join(baseDir,'fake.jpg'),png);
  for (const name of ['../outside.png','..\\outside.png',path.join(root,'outside.png'),'C:outside.png','fake.jpg','fake.jpg:alt.png','nested/../nested/图.PNG']) {
    await assert.rejects(add(view(name)));
  }
  const broken = Buffer.from(png);
  broken[41] ^= 255;
  const end = 41 + broken.readUInt32BE(33);
  broken.writeUInt32BE(crc32(broken.subarray(37,end)),end);
  for (const bytes of [Buffer.from('fake'),png.subarray(0,33),png.subarray(0,-1),Buffer.concat([png,Buffer.of(0)]),broken]) {
    await fs.writeFile(path.join(baseDir,'bad.png'),bytes);
    await assert.rejects(add(view('bad.png')));
  }
  const badCrc = Buffer.from(png);
  badCrc[badCrc.length-1] ^= 1;
  await fs.writeFile(path.join(baseDir,'bad.png'),badCrc);
  await assert.rejects(add(view('bad.png')));
  assert.deepEqual(await fs.readdir(dir),[]);
});

test('rejects directory links, hard-linked sources and replaced checkpoint files',async t=>{
  const {dir,baseDir,add} = await fixture(t);
  const source = path.join(baseDir,'nested','图.PNG');
  await fs.symlink(path.dirname(source),path.join(baseDir,'via'),'junction');
  await assert.rejects(add(view('via/图.PNG')));
  const {id} = await add(view('nested/图.PNG'));
  const alias = randomUUID();
  await fs.symlink(path.join(dir,id),path.join(dir,alias),'junction');
  await assert.rejects(artifactCheckpoint(dir,alias));
  const image = path.join(dir,id,'ref_front.png');
  await fs.unlink(image);
  await fs.link(source,image);
  await assert.rejects(artifactCheckpoint(dir,id));
  await assert.rejects(add(view('nested/图.PNG')));
});

test('rejects metadata, parent, filename and valid PNG substitutions',async t=>{
  const {dir,add} = await fixture(t);
  const asset = await add(view('nested/图.PNG'));
  const folder = path.join(dir,asset.id), file = path.join(folder,'receipt.json');
  for (const change of [{summary:'edited'},{images:{front:'../../input/nested/图.PNG'}},{parents:[asset.id]},
    {createdBy:randomUUID()},{fingerprint:'fake'},{sha256:'fake'},{id:randomUUID()}]) {
    await fs.writeFile(file,JSON.stringify({...asset,...change}));
    await assert.rejects(artifactCheckpoint(dir,asset.id));
  }
  await fs.writeFile(file,JSON.stringify(asset));
  await fs.writeFile(path.join(folder,asset.images.front),encodeRgbaPng(1,1,Uint8Array.of(0,0,255,255)));
  await assert.rejects(artifactCheckpoint(dir,asset.id));
});
