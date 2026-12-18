// Recover only the current invocation's generated image, never a global newest file.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {atomicWrite,findVisionPython} from '../server-blender.mjs';

const execute = promisify(execFile);
const decoder = fileURLToPath(new URL('validate-agy-image.py',import.meta.url));
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const maxBytes = 25*1024*1024;

export async function sessionImages({root=path.join(os.homedir(),'.gemini','antigravity-cli','brain'), conversationId,
    start, end=Date.now(), id, key, isolated=false}) {
  if (!UUID.test(conversationId) || !Number.isFinite(start) || !/^[a-z0-9_-]+$/i.test(id) || !/^[a-z]+$/.test(key)) return [];
  const dir=path.join(root,conversationId);
  if (!(await fs.lstat(dir).catch(()=>null))?.isDirectory()) return [];
  const items=[];
  for (const name of await fs.readdir(dir).catch(()=>[])) {
    const match=name.match(/^([\p{L}\p{N}_. -]+)_(\d{13})\.(?:png|jpe?g|webp)$/iu);
    if (!match) continue;
    const stamp=Number(match[2]);
    if (stamp<start || stamp>end) continue;
    const stem=match[1].toLowerCase();
    const owner=stem.match(/(?:part_design|part_views|balance_views)_[a-f0-9]{8}/i)?.[0];
    if (owner && owner!==id.toLowerCase()) continue;
    if (/(^|[_ -])(input|reference|ref|mask|source|preview|board|guide|screenshot)([_ -]|$)/i.test(stem)) continue;
    const direct=stem===`${id}_raw_${key}` || stem.startsWith(`${id}_raw_${key}_`);
    // In a fresh one-image session agy may use a descriptive, model-chosen name.
    // Reused conversations must include the exact node and angle.
    if (!direct && !isolated) continue;
    if (owner && /_raw_/i.test(stem) && !direct) continue;
    const angles=stem.split(/[_ .-]+/).filter(w=>['front','back','top','bottom','side'].includes(w));
    if (!direct && angles.length && !angles.includes(key) && !(key==='design' && angles.includes('front')) &&
        !(['left','right'].includes(key) && angles.includes('side'))) continue;
    const file=path.join(dir,name);
    const st=await fs.lstat(file).catch(()=>null);
    if (!st?.isFile() || st.nlink!==1 || st.size<16 || st.size>maxBytes || st.mtimeMs<start || st.mtimeMs>end+1) continue;
    items.push({name,file,stamp,size:st.size,mtime:st.mtimeMs});
  }
  return items.sort((a,b)=>a.stamp-b.stamp || a.name.localeCompare(b.name));
}

// Fully decode a bounded snapshot in a separate process. A partial JPEG cannot
// be promoted just because a valid SOF header has appeared on disk.
export async function stageCandidate(item, dir, signal) {
  signal?.throwIfAborted();
  const data=await fs.readFile(item.file);
  const st=await fs.lstat(item.file);
  if (!st.isFile() || st.nlink!==1 || st.mtimeMs!==item.mtime || data.length!==item.size || data.length>maxBytes) throw Error('Image changed while copying');
  const folder=path.join(dir,'recovered');
  await fs.mkdir(folder,{recursive:true});
  if (!(await fs.lstat(folder)).isDirectory()) throw Error('Invalid recovery folder');
  const temp=path.join(folder,randomUUID());
  try {
    await fs.writeFile(temp,data,{flag:'wx'});
    await execute(await findVisionPython(),['-B',decoder,temp,temp+'.png'],{timeout:30000,signal,windowsHide:true,env:{...process.env,PYTHONUTF8:'1'}});
    const image=await fs.readFile(temp+'.png');
    if (image.length>maxBytes) throw Error('Decoded PNG too large');
    const dest=path.join(folder,`${item.stamp}-${digest(data).slice(0,16)}.png`);
    await atomicWrite(dest,image);
    return dest;
  } finally {
    await Promise.all([temp,temp+'.png'].map(p=>fs.rm(p,{force:true}).catch(()=>{})));
  }
}

// The CLI has priority for a short grace period. Stop the owning process before
// publishing anything into its output location, never race its own registration.
export function observeAgyImages({root,dir,id,key,output,isolated,signal,progress,interrupt,assertCurrent,
    pollMs=1500,graceMs=15000,start=Date.now()}) {
  const seen=new Map(), saved=[];
  let conversationId='', closed=false, busy=null, readyAt=0, timer, invalid='';
  const current=()=>{assertCurrent();signal?.throwIfAborted();};
  async function collect(final=false) {
    if (!conversationId) return;
    current();
    const items=await sessionImages({root,conversationId,start,id,key,isolated});
    for (const item of items) {
      const fingerprint=`${item.size}:${item.mtime}`;
      const last=seen.get(item.name);
      if (last?.fingerprint===fingerprint && (last.finished || (last.failed && !final))) continue;
      if (!final && last?.fingerprint!==fingerprint) {seen.set(item.name,{fingerprint});continue;}
      current();
      let staged;
      try { staged=await stageCandidate(item,dir,signal); }
      catch (err) {
        current();
        invalid=String(err.message).slice(0,240);
        seen.set(item.name,{fingerprint,failed:true});
        continue;
      }
      current();
      seen.set(item.name,{fingerprint,finished:true});
      saved.push(staged);
      if (!readyAt) readyAt=Date.now();
      progress(`agy · ${id}/${key} · 已校验候选 / candidate verified × ${saved.length}`);
    }
  }
  async function poll() {
    try {
      busy=collect();
      await busy;
      if (!closed && readyAt && Date.now()-readyAt>=graceMs) {
        current();
        interrupt();
        return;
      }
    } catch (err) { invalid=err.message; }
    finally {busy=null;}
    if (!closed && !signal?.aborted) {timer=setTimeout(poll,pollMs);timer.unref();}
  }
  return {
    bind(cid) {
      if (closed || conversationId || typeof cid!=='string' || !UUID.test(cid)) return;
      conversationId=cid;
      timer=setTimeout(poll,pollMs);timer.unref();
    },
    async finish() {
      closed=true; clearTimeout(timer);
      if (busy) await busy.catch(()=>{});
      current();
      if (!conversationId) return false;
      await collect(true);
      current();
      if (!saved.length) {
        if (invalid) progress(`agy · ${id}/${key} · 候选未通过校验 / candidate rejected`);
        return false;
      }
      const existing=await fs.lstat(output).catch(()=>null);
      if (existing && (!existing.isFile() || existing.size)) return false;
      const png=await fs.readFile(saved[0]);
      current();
      await atomicWrite(output,png);
      progress(`agy · ${id}/${key} · 已接管首张有效图片 / recovered first valid image`);
      return true;
    },
    stop() {closed=true;clearTimeout(timer);},
    get conversationId(){return conversationId;},
  };
}
