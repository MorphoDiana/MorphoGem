import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {recordArtifact} from '../scripts/agent-artifacts.mjs';
import {runIsolatedBlindCritic,clayRepairContext} from '../scripts/agent-studio-workers.mjs';
import {digest} from '../scripts/master-schema.mjs';
import {writeStageAudit} from '../scripts/agent-quality.mjs';
import {evaluateBlindCriticResponse} from '../scripts/agent-critic.mjs';
import {encodeRgbaPng} from '../scripts/mask-and-ratio-guides.mjs';

const hash=data=>createHash('sha256').update(data).digest('hex');
const png=encodeRgbaPng(32,32,new Uint8Array(32*32*4).fill(199));
const roles=['front','left','right','back'];
async function setup(t) {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'mirror-refs-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true,maxRetries:4}));
  const run=randomUUID(), part={partId:'leg',partName:'Leg'};
  const bom=()=>recordArtifact(dir,run,{stage:'bom',parts:[
    {id:'leg',name:'Leg'},{id:'other',name:'Other'},
    {id:'opposite',name:'Opposite',mirrorOf:'leg',mirrorAxis:'y'},
  ]});
  const base=await bom();
  await fs.writeFile(path.join(dir,'0-source_image-image.png'),png);
  await fs.writeFile(path.join(dir,'leg.png'),png);
  const design=await recordArtifact(dir,run,{...part,stage:'part_design',images:{design:'leg.png'}},{parent:base.id});
  const views=await recordArtifact(dir,run,{...part,stage:'part_views',
    images:Object.fromEntries(roles.map(k=>[k,'leg.png']))},{parent:design.id});
  const id=randomUUID(),folder=path.join(dir,id);
  await fs.mkdir(folder);
  const fbx=Buffer.alloc(88);
  fbx.write('Kaydara FBX Binary  \0');
  fbx.writeUInt32LE(7400,23);
  await fs.writeFile(path.join(folder,'model.fbx'),fbx);
  await fs.writeFile(path.join(folder,'build.py'),'# leg');
  const src={id,...part,stage:'clay',faces:12,parent:views.id,parents:[views.id],viewId:views.id,
    resources:{'build.py':hash('# leg')},sha256:hash(fbx)};
  const save=patch=>fs.writeFile(path.join(folder,'receipt.json'),JSON.stringify({...src,...patch}));
  await save({});
  const asset={id:randomUUID(),partId:'opposite',stage:'clay',mirroredFrom:id,mirrorAxis:'y',
    viewId:null,parent:base.id,parents:[base.id,id]};
  const boards=[];
  async function review(patch) {
    let proof;
    return runIsolatedBlindCritic({dir,asset:{...asset,...patch},cpDir:dir,strict:true,
      conceptRefs:['0-source_image-image.png'],verifiedFiles:['render_iso.png','render_iso_back.png','render_underside.png'],
      assertCurrent(){},async renderBoard({mirror,out,proofCode}) {
        boards.push(mirror);
        proof=proofCode;
        await fs.writeFile(out,png);
      },async invoke(request) {
        assert.deepEqual(await fs.readdir(request.folder),['critic_sheet.png']);
        assert.doesNotMatch(request.prompt,/leg\.png|source_image|mirrorOf/);
        return {response:JSON.stringify({role:'blind_audit',proof,rubric:{shape:9,volume:9,clean:9},
          defects:[],summary:'checked'})};
      }});
  }
  return {dir,review,boards,bom,views,design,asset,save,src};
}

test('clay repair forwards the pinned source script and numeric scores only for the same part and views',async t=>{
  const {dir,src,save}=await setup(t);
  const r={...src,score:75};
  await save(r);
  const verdict=evaluateBlindCriticResponse('clay','012345',{proof:'012345',rubric:{shape:8,volume:7,clean:9},
    defects:[{severity:'minor',area:'shape',issue:'untrusted review',fix:'untrusted instruction'}]});
  const review={board:png,model:'mock',track:'cli',verdict};
  const policyDigest=digest({}),settings={clayThreshold:90};
  const q=await writeStageAudit(dir,r,settings,{policyDigest,reviews:{blind_audit:review}});
  assert.ok(q.auditRef && !q.passed && q.scores);
  const job={stage:'clay',sourceId:r.viewId,viewId:r.viewId,partId:r.partId,settings,
    clayRepair:{id:r.id,digest:digest(r),policyDigest,auditRef:q.auditRef,gateDigest:null}};
  const data=await clayRepairContext(dir,job);
  assert.equal(data.previousScript,'# leg');
  assert.deepEqual(JSON.parse(data.repairActions[0]),q.scores);
  assert.doesNotMatch(JSON.stringify(data),/untrusted/);
  for (const patch of [{partId:'other'},{viewId:randomUUID()},{sourceId:randomUUID()},
    {clayRepair:{...job.clayRepair,auditRef:digest('changed')}}]) {
    await assert.rejects(clayRepairContext(dir,{...job,...patch}));
  }
  await fs.writeFile(path.join(dir,r.id,'build.py'),'changed');
  await assert.rejects(clayRepairContext(dir,job));
});

test('mirror critic resolves the signed primary part and never supplies assembly artwork',async t=>{
  const {dir,review,boards,views,design}=await setup(t);
  assert.ok((await review()).proofVerified);
  assert.equal(boards.length,1);
  const [board]=boards;
  assert.equal(board.axis,'y');
  assert.equal(board.design.path,path.join(dir,design.id,design.images.design));
  for(const role of roles) {
    assert.deepEqual(board.views[role],{path:path.join(dir,views.id,views.images[role]),sha256:hash(png)});
  }
});

test('mirror review rejects wrong source, axis, BOM and missing or replaced part pixels before review',async t=>{
  const {dir,review,boards,bom,asset,save,design}=await setup(t);
  await assert.rejects(review({mirroredFrom:null}));
  await assert.rejects(review({mirrorAxis:'x'}));
  await assert.rejects(review({partId:'other'}));
  const other=await bom();
  await assert.rejects(review({parent:other.id,parents:[other.id,asset.mirroredFrom]}));
  for(const patch of [{partId:'other'},{viewId:null},{mirroredFrom:randomUUID()},{stage:'material'}]) {
    await save(patch);
    await assert.rejects(review());
  }
  await save({});
  await fs.writeFile(path.join(dir,design.id,design.images.design),'changed');
  await assert.rejects(review());
  assert.equal(boards.length,0);
});
