import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { snapshotDownloads, waitForCompletedDownload } from '../tripo_mcp/src/downloads.mjs';
import { TripoController } from '../tripo_mcp/src/tripo-controller.mjs';
import { createTripoDispatcher } from '../tripo_mcp/daemon.mjs';

test('waitForCompletedDownload fast-fails on startTimeoutMs when no download starts', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mgem-dl-fastfail-'));
  try {
    const baseline = await snapshotDownloads(dir);
    const t0 = Date.now();
    await assert.rejects(
      () => waitForCompletedDownload(baseline, { timeoutMs: 5000, startTimeoutMs: 140, pollMs: 30 }),
      /仍未检测到 Tripo 导出文件开始下载/,
    );
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 1500, `Expected fast-fail well before 5000ms timeoutMs, got ${elapsed}ms`);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('waitForCompletedDownload ignores pre-existing stale .crdownload and completes past startTimeoutMs once active .crdownload appears', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mgem-dl-progress-'));
  try {
    // Seed an old orphaned .crdownload from an hour ago so we verify it neither blocks completion nor fools start detection
    const staleCr = path.join(dir, 'orphaned_old.zip.crdownload');
    await fs.writeFile(staleCr, Buffer.from('stale'));
    const hourAgo = new Date(Date.now() - 3600_000);
    await fs.utimes(staleCr, hourAgo, hourAgo);

    const baseline = await snapshotDownloads(dir);

    // 1) With ONLY the stale .crdownload present, startTimeoutMs must still fast-fail
    await assert.rejects(
      () => waitForCompletedDownload(baseline, { timeoutMs: 3000, startTimeoutMs: 110, pollMs: 25 }),
      /仍未检测到 Tripo 导出文件开始下载/,
    );

    // 2) When an active .crdownload starts at 40ms (within startTimeoutMs=150ms) and finishes at 260ms (past startTimeoutMs=150ms),
    // waitForCompletedDownload must keep waiting up to timeoutMs and resolve cleanly even with staleCr still on disk!
    const baseline2 = await snapshotDownloads(dir);
    const activeCr = path.join(dir, 'smart_model.fbx.crdownload');
    const finalFbx = path.join(dir, 'smart_model.fbx');

    setTimeout(async () => {
      await fs.writeFile(activeCr, Buffer.from('partial-bytes'));
    }, 40);
    setTimeout(async () => {
      await fs.rename(activeCr, finalFbx);
    }, 260);

    const resolvedPath = await waitForCompletedDownload(baseline2, {
      timeoutMs: 4000,
      startTimeoutMs: 150,
      pollMs: 30,
    });
    assert.equal(resolvedPath, finalFbx);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('separate Tripo intents export raw Smart Mesh at 4k and retain HD 8k', async t => {
  const downloadsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mg-export-'));
  t.after(() => fs.rm(downloadsDir, {recursive:true,force:true}));
  const generated = new Map(), resolutions = [];
  // Keep the real export dialog policy and download validation. Only the
  // Studio page, generation response and browser click are simulated.
  class LocalStudio extends TripoController {
    async generate({count, wait}) {
      assert.equal(count, 1);
      assert.equal(wait, false);
      const createdOpId = crypto.randomUUID();
      generated.set(createdOpId, crypto.randomUUID());
      return {createdOpId};
    }
    async waitForModels({createdOpId}) {
      this.selected = generated.get(createdOpId);
      return {createdOpId, status:'succeeded', modelIds:[this.selected]};
    }
    async assertNotBlocked() {}
    async getTripoPage() {
      // Modal dismissed, selected model ready, Export visible, no open menu, modal closed.
      const states = [false, {exportReady:true}, {x:1,y:1}, false, false];
      return {
        url: () => 'https://studio.invalid/' + this.selected,
        async evaluate(_query, value) {
          if (value === undefined) return states.shift();
          if (value === 'FBX') return {matches:true,cur:'FBX',ok:true,x:2,y:2};
          if (value !== 'Blender') resolutions.push(value);
          return null;
        },
      };
    }
    async withUiShield(_page, _label, run) {
      return run({refresh() {}, click: async x => {
        if (x !== 2) return;
        const mesh = Buffer.alloc(128);
        mesh.write('Kaydara FBX Binary  \0');
        mesh.writeUInt32LE(7400,23);
        await fs.writeFile(path.join(downloadsDir,this.selected+'.fbx'),mesh);
      }});
    }
  }
  const dispatch = createTripoDispatcher(new LocalStudio());
  const raw = {smartMesh:true, smartUV:false, retextureAfterGenerate:false, textureQuality:'8K'};
  await assert.rejects(dispatch('generate_and_export', raw), /Separate operation intents required/);
  assert.equal(generated.size, 0);

  for (const settings of [raw, {smartMesh:false,textureQuality:'8K'}]) {
    const {createdOpId} = await dispatch('generate', {...settings,effectId:crypto.randomUUID()});
    const modelId = generated.get(createdOpId);
    // No retexture receipt, so the raw export uses the controller's 4k
    // default even if the generation settings still contain an 8K preference.
    const intent = {effectId:crypto.randomUUID(), previousOpId:createdOpId, modelId,
      outputDir:path.join(downloadsDir,modelId), downloadsDir, downloadTimeoutMs:5000};
    if (!settings.smartMesh) intent.textureResolution = '8k';
    await assert.rejects(dispatch('export', intent), /OUTCOME_UNKNOWN/);
    await dispatch('wait', {createdOpId});
    const result = await dispatch('export', intent);
    assert.equal(result.status, 'succeeded');
    assert.equal(result.export.modelId, modelId);
    assert.equal(result.export.format,'FBX');
    assert.ok(result.downloadId);
    const record = JSON.parse(await fs.readFile(result.export.recordPath, 'utf8'));
    assert.equal(record.textureResolution,settings.smartMesh ? '4k' : '8k');
    await assert.rejects(dispatch('export', {...intent,effectId:crypto.randomUUID()}), /OUTCOME_UNKNOWN/);
  }
  assert.deepEqual(resolutions, ['4k','8k']);
});

import {runNodeTripo} from '../server/server-node-graph.mjs';
import {EventEmitter} from 'node:events';

test('B04 node actions bind individual generation, existing and uploaded models to exports',async()=>{
  const effects=new Set(),ops=new Map();
  const submit=source=>{
    const createdOpId=crypto.randomUUID();
    ops.set(createdOpId,source);
    return {createdOpId};
  };
  const dispatch=createTripoDispatcher({
    status:()=>({assets:[{modelId:'existing',status:'ready'}]}),
    generate:()=>submit('generated'),uploadModel:()=>submit('upload'),
    waitForModels:({createdOpId})=>({createdOpId,status:'succeeded',modelIds:[ops.get(createdOpId)]}),
    exportModels:({modelIds})=>({items:[{modelId:modelIds[0],fbx:'mesh.fbx'}]})
  });
  const call=(step,p)=>{
    if (step!=='wait') {
      assert.ok(p.effectId && !effects.has(p.effectId));
      effects.add(p.effectId);
    }
    return dispatch(step,p);
  };
  for(const [params,id] of [[{generate:{}},'generated'],[{modelId:'existing'},'existing'],[{filePath:'local.fbx'},'upload']])
    assert.equal((await runNodeTripo(call,params)).modelId,id);
  await assert.rejects(runNodeTripo(call,{modelId:'absent'}),/OUTCOME_UNKNOWN/);
  await assert.rejects(dispatch('generate_and_export'),/Separate/);
});

test('B05 query observes only exact operation responses on an existing studio page',async()=>{
  const page=new EventEmitter();
  page.url=()=> 'https://studio.tripo3d.ai/workspace/';
  class Studio extends TripoController {
    async ensureBrowser(){return {pages:async()=>[page]};}
    async getTripoPage(){assert.fail('no navigation');}
  }
  const dispatch=createTripoDispatcher(new Studio());
  const query=dispatch('query_effect',{createdOpId:'mine'});
  await new Promise(resolve=>setImmediate(resolve));
  page.emit('response',{url:()=> 'https://api.tripo3d.ai/v2/studio/progress',json:async()=>({data:[
    {operator_id:'other',status:'failed'},{operator_id:'mine',status:'success',model_ids:['asset']} ]})});
  assert.deepEqual(await query,{createdOpId:'mine',status:'succeeded'});
  assert.equal(page.listenerCount('response'),0);
  assert.equal((await dispatch('query_op',{createdOpId:'mine'})).status,'succeeded');
});

test('B04 smart UV, retexture and VRM each wait for their own operation before exporting',async()=>{
  // Keep real post-processing handlers and dispatcher. Only browser automation is simulated.
  const actions=[],destinations=[];
  const dispatch=createTripoDispatcher({
    uploadModel:()=>({createdOpId:'uploaded'}),
    generate:()=>({createdOpId:'generated'}),
    waitForModels:({createdOpId,modelId})=>({createdOpId,status:'succeeded',modelIds:[createdOpId+'-mesh'],sourceModelId:modelId}),
    exportModels:({modelId})=>({items:[{modelId,fbx:'mesh.fbx'}]}),
    getTripoPage:()=>({goto:url=>destinations.push(url),evaluate:(_,arg)=>arg==='VRM'?{kind:'already_selected'}:!arg}),
    assertNotBlocked(){},withUiShield:(_,label,fn)=>fn({}),
    async submitOnce(page,submit){await submit();return {createdOpId:'op'+destinations.length};}
  });
  const call=(step,params)=>{actions.push(step);return dispatch(step,params);};
  const mesh=await runNodeTripo(call,{generate:{},smartUV:true,retexture:{}});
  assert.equal(mesh.modelId,'op2-mesh');
  const rig=await runNodeTripo(call,{filePath:'bald.glb',rig:true});
  assert.equal(rig.modelId,'op3-mesh');
  assert.deepEqual(actions,['generate','wait','smart_uv','wait','retexture','wait','export',
    'upload_model','wait','rig','wait','export']);
  assert.match(destinations[1],/texture\/op1-mesh$/);
  assert.match(destinations[2],/rigging\/uploaded-mesh$/);
});
