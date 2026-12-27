import fs from 'node:fs/promises';
import path from 'node:path';
import {productionTempRoot,runVisionScript} from '../server/server-blender.mjs';
import {fileState} from '../server/server-project-tx.mjs';
import {createPreviewStore} from '../server/server-agent-runtime.mjs';
import {digest,guard} from './master-schema.mjs';
import {orthoAxes} from './whole-view-prompts.mjs';

// Match the local geometry and direct interfaces covered by bindingProof.
// Never give a clay builder an assembly transform or a sibling's files.
export function clayInputs(bom,partId,{views,design},gate) {
  const part=bom.parts.find(p=>p.id===partId);
  guard(part && views.partId===partId && design.partId===partId && views.parent===design.id,'LINEAGE_INVALID');
  const attached=bom.parts.filter(p=>p.id!==partId && p.mountBase===partId).sort((a,b)=>a.id.localeCompare(b.id));
  const base=bom.parts.find(p=>p.id===part.mountBase && p.id!==partId);
  const joint=p=>({id:p.id,...(p.dimensions && {dimensions:p.dimensions})});
  return {
    viewHash:views.sha256,gate,designHash:design.resources[design.images.design],
    ...(!part.dimensions && {size:part.size || (part.relativeSize && bom.dimensions &&
      part.relativeSize*Math.max(...bom.dimensions)) || 1}),
    mounts:{...(base && {base:joint(base)}),attachedCount:attached.length,attached:attached.slice(0,8).map(joint)}
  };
}

// Rulers on disk are a mutable cache, not approved images. Reconstruct the
// board in a private folder from exactly the gate crops pinned by the ticket.
// The trusted metric script checks their combined hash before decoding them.
async function measure(folder,gate,part,inputs,signal) {
  const tmp=await fs.mkdtemp(path.join(productionTempRoot(),'mg-clay-'));
  try {
    const views={};
    for (const [role,{geometry,projection}] of Object.entries(gate.views)) {
      guard(Object.hasOwn(orthoAxes,role) || role==='iso','QUALITY_FAILED');
      const name='ref_'+role+'.png';
      const {bytes}=fileState(path.join(folder,'aligned_refs',name));
      await fs.writeFile(path.join(tmp,name),bytes,{flag:'wx'});
      views[role]={geometry,projection,aligned_path:name};
    }
    const manifest=path.join(tmp,'gate.json');
    const {trusted_hash,gate_revision}=gate;
    await fs.writeFile(manifest,JSON.stringify({views,trusted_hash,gate_revision}),{flag:'wx'});
    const {stdout}=await runVisionScript('agent_metric_rulers',[
      '--view-gate',manifest,'--out-dir',tmp,'--part-id',part.id,'--no-hull-obj',
      ...(part.dimensions ? ['--dimensions',part.dimensions.join(',')] : ['--size-m',String(inputs.size)])
    ],{signal,timeoutMs:20000});
    const report=JSON.parse(stdout);
    if (!report.ok || report.trusted_hash!==trusted_hash || report.gate_revision!==gate_revision ||
        report.part_id!==part.id || report.origin_mode!=='bottom_center' || report.units!=='m') return;
    // Only bounded numeric data crosses the Worker boundary. Keep disconnected
    // runs separate, even when a layer is too complex to include in full.
    const number=n=>Number(n.toPrecision(6));
    const ranges=r=>r.map(number);
    const zones=report.blockout_zones.slice(0,12).map(z=>[z.x_range,z.y_range,z.z_range].map(ranges));
    const sections=report.sections.by_z.map(row=>[number(row.z),row.x_intervals.map(ranges),row.y_intervals.map(ranges)]);
    const rulers={dimensions:report.dimensions.map(number),estimated:!part.dimensions,blockout_zones:zones,sections:[]};
    for (const step of [1,2,4,10]) {
      const sample=sections.filter((_,i)=>i%step===0);
      if (JSON.stringify(sample).length<=2400) {rulers.sections=sample;break;}
    }
    const board=fileState(path.join(tmp,'rulers.png'));
    return {rulers,board:board.hash===report.rulers_png_sha256?board.bytes:null};
  } finally {
    await fs.rm(tmp,{recursive:true,force:true,maxRetries:3});
  }
}

export async function clayReferences({dir,job,source,part,primary,signal}) {
  const {clayInputs:inputs,jobId,epoch,partId}=job;
  guard(source.stage==='part_views' && source.partId===partId && (!inputs || inputs.viewHash===source.sha256),'LINEAGE_INVALID');
  const folder=path.join(dir,'view-gates',source.id);
  let gate,metric;
  if (inputs?.gate) {
    const {bytes,hash}=fileState(path.join(folder,'view_gate.json'));
    guard(digest([source.id,hash])===inputs.gate,'QUALITY_FAILED');
    gate=JSON.parse(bytes);
    if (gate.trusted_geometry_views?.length) {
      try { metric=await measure(folder,gate,part,inputs,signal); }
      catch { signal.throwIfAborted(); } // Rulers are optional on older installs.
    }
  }
  const blocks=[...primary],references=primary.map(()=>'source artwork');
  const store=createPreviewStore({aligned:true}),scope={role:'builder',epoch,inputVersion:jobId};
  let remaining=24*1024*1024-primary.reduce((n,b)=>n+Buffer.byteLength(b.data,'base64'),0);
  function add(label,id,bytes,sha256) {
    if (blocks.length>=8 || bytes.length>remaining || bytes.length>8*1024*1024) return;
    const preview=store.issue(scope,id,bytes,sha256);
    const block=store.resolve(scope,id,preview);
    remaining-=Buffer.byteLength(block.data,'base64');
    blocks.push(block);
    references.push(label);
  }
  function addView(role) {
    const name=source.images[role],status=gate?.views[role]?.geometry;
    if (!name || status==='rejected' || blocks.length>=8) return;
    const label=role+' '+(orthoAxes[role]??'oblique')+(status==='trusted'?'':' (visual only)');
    add(label,source.id,fileState(path.join(dir,source.id,name)).bytes,source.resources[name]);
  }
  // Reserve space for the calibrated overview and design ahead of optional views.
  for (const role of ['front','left','right','back']) addView(role);
  if (metric?.board) add('metric rulers (m)',source.id,metric.board);
  if (inputs?.designHash) {
    const bytes=fileState(path.join(dir,source.parent,'ref_design.png')).bytes;
    add('approved part design',source.parent,bytes,inputs.designHash);
  }
  for (const role of ['top','bottom','iso']) addView(role);
  return {blocks,part:{...part,references,...(inputs && {mounts:inputs.mounts}),...(metric && {rulers:metric.rulers})}};
}
