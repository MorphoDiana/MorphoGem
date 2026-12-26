import fs from 'node:fs';
import path from 'node:path';
import {AsyncLocalStorage} from 'node:async_hooks';
import {setTimeout as sleep} from 'node:timers/promises';
import {randomUUID} from 'node:crypto';
import {atomicWriteUnlocked,withFileWriteLock,hasFileCommitLock} from './server-blender.mjs';
import {digest,guard,sha256Hex,matchesDefinition} from '../scripts/master-schema.mjs';
import {proportionSpecStamp} from '../public/proportion-mannequin.mjs';

const context=new AsyncLocalStorage();
const norm=p=>process.platform==='win32'?path.resolve(p).toLowerCase():path.resolve(p);
const uuid=id=>matchesDefinition('uuid',id);
const conflict='OUTCOME_UNKNOWN';
const marker=root=>path.join(root,'.publish-pending.json');
const unique=names=>[...new Map(names.map(n=>[norm(n),n])).entries()].sort(([a],[b])=>a<b?-1:1).map(([,v])=>v);

// Inspect only under the project lease. A standalone journal owns its own replay.
export async function pendingPublication(projectDir,archive) {
  if (!optionalLstat(marker(projectDir))) return null;
  return withProjectTransaction({projectDir,recovery:true},async tx=>{
    const raw=fileState(marker(tx.root)).bytes;
    if (!raw) return null;
    const intent=JSON.parse(raw);
    guard(uuid(intent.taskId) && uuid(intent.operationId) &&
      intent.files?.at(-1)?.target===path.basename(archive),conflict);
    const journal=path.join(tx.root,'work','master',intent.taskId,'pending',intent.operationId,'publication.json');
    if (fileState(journal).bytes) {
      await recoverPublicationBarrier(tx,intent.taskId,null);
      return {standalone:true};
    }
    return {taskId:intent.taskId};
  });
}

export function deterministicId(parts) {
  const h=digest(parts).slice(0,32);
  return [h.slice(0,8),h.slice(8,12),h.slice(12,16),h.slice(16,20),h.slice(20)].join('-');
}
export function safeDirectory(p,create=false) {
  if (create && !fs.existsSync(p)) fs.mkdirSync(p);
  guard(fs.lstatSync(p).isDirectory() && norm(fs.realpathSync.native(p))===norm(p),conflict);
  return path.resolve(p);
}
function child(root,p) {
  const rel=path.relative(root,p);
  guard(rel && !rel.startsWith('..') && !path.isAbsolute(rel) && !rel.includes(':'),conflict);
  safeDirectory(path.dirname(p));
  return rel;
}
function identity(st) { return [st.dev,st.ino,st.birthtimeNs].join('/'); }
function optionalLstat(p,options) {
  try { return fs.lstatSync(p,options); }
  catch (error) {
    if (error?.code==='ENOENT') return null;
    throw error;
  }
}
function readRegularFile(p) {
  const st=optionalLstat(p,{bigint:true});
  if (!st) return {identity:null};
  guard(st.isFile() && st.nlink===1n && norm(fs.realpathSync.native(p))===norm(p),conflict);
  return {identity:identity(st),bytes:fs.readFileSync(p)};
}
export function fileState(p) {
  const state=readRegularFile(p);
  return {...state,hash:state.bytes ? sha256Hex(state.bytes) : null};
}
export function syncReplace(file,bytes) {
  const tmp=file+'.'+randomUUID()+'.tmp';
  const fd=fs.openSync(tmp,'wx',0o600);
  try { fs.writeFileSync(fd,bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp,file);
  if(process.platform!=='win32') {
    const d=fs.openSync(path.dirname(file),'r');
    try { fs.fsyncSync(d); } finally { fs.closeSync(d); }
  }
}
export function assertProjectWritable(root) {
  guard(!optionalLstat(marker(root)) && !optionalLstat(path.join(root,'.workspace-frozen')),conflict);
}
function lockAll(targets,fn,coordinationOnly,opts={}) {
  const sorted=unique(targets);
  const next=i=>i===sorted.length?fn():withFileWriteLock(sorted[i],()=>next(i+1),{...opts,coordinationOnly});
  return next(0);
}
// Publish a complete owner record in one step, including across process exits.
const queue=new Map();
async function projectLease(root,work) {
  const key=norm(root),prev=queue.get(key)??Promise.resolve();
  let release;
  const gate=new Promise(r=>{release=r;});
  queue.set(key,gate);
  await prev;
  const lock=path.join(root,'.project-tx.lock');
  const owner=process.pid+'-'+randomUUID();
  const tmp=lock+'.'+owner;
  let held=false,staged=false;
  try {
    fs.writeFileSync(tmp,owner,{flag:'wx',mode:0o600});
    staged=true;
    const deadline=Date.now()+30000;
    for (;;) {
      try { fs.linkSync(tmp,lock); held=true; break; }
      catch(e) { if(e.code!=='EEXIST') throw e; }
      let old;
      try { old=fs.readFileSync(lock,'utf8'); } catch(e) { if(e.code==='ENOENT') continue; throw e; }
      guard(/^\d+-[a-f0-9-]{36}$/.test(old),'BUSY');
      try { process.kill(Number(old.split('-')[0]),0); }
      catch(e) {
        if(e.code==='ESRCH') {
          const reaper=lock+'.reap-'+old;
          try {
            fs.mkdirSync(reaper);
            try { if(fs.readFileSync(lock,'utf8')===old) fs.unlinkSync(lock); }
            finally { fs.rmdirSync(reaper); }
          } catch(race) { if(!['ENOENT','EEXIST'].includes(race.code)) throw race; }
        }
      }
      guard(Date.now()<deadline,'BUSY');
      await sleep(12);
    }
    fs.unlinkSync(tmp);
    staged=false;
    return await work();
  } finally {
    try {
      if(held && fs.readFileSync(lock,'utf8')===owner) fs.unlinkSync(lock);
      if (staged) {
        try { fs.unlinkSync(tmp); }
        catch (error) { if (error.code!=='ENOENT') throw error; }
      }
    } finally {
      if(queue.get(key)===gate) queue.delete(key);
      release();
    }
  }
}
// A handle is valid only for this async scope. There is no implicit re-entry.
export function withProjectTransaction({projectDir,others=[],recovery=false},fn) {
  guard(!context.getStore()?.live && !hasFileCommitLock(),'BUSY');
  const roots=unique([projectDir,...others].map(p=>safeDirectory(p)));
  const next=i=>i<roots.length?projectLease(roots[i],()=>next(i+1)):run();
  return next(0);
  async function run() {
    if (!recovery) for (const r of roots) assertProjectWritable(r);
    const tx={root:path.resolve(projectDir),roots,level:0,live:true};
    try { return await context.run(tx,()=>fn(tx)); } finally { tx.live=false; }
  }
}
function check(tx,level) {
  guard(tx?.live && context.getStore()===tx && tx.level===level && !hasFileCommitLock(),'BUSY');
}
export async function withTargets(tx,workspaces,files,fn,opts) {
  check(tx,0);
  for(const p of [...workspaces,...files]) guard(tx.roots.some(r=>norm(p)===norm(r)||norm(p).startsWith(norm(r)+path.sep)),conflict);
  tx.level=1;
  try {
    return await lockAll(workspaces.map(d=>path.join(safeDirectory(d),'.workspace-checkpoints.json')),()=>{
      tx.level=2;
      return lockAll(files,()=>fn(tx),false);
    },true,opts);
  } finally { tx.level=0; }
}
// Resolve version and instance together before presenting either a live task
// or an explicitly requested historical version to a consumer.
export function bindingContext(tx,state,{active=true}={}) {
  const w=resolveWorkspace(state.projectId,state.inputVersion,tx);
  guard(w.workspaceKey===state.workspaceKey && w.inputDigest===state.inputDigest &&
    w.semanticDigest===state.semanticDigest,'INPUT_CHANGED');
  if (active) assertActiveWorkspace(tx,w.dir,state.projectId);
  return {dir:w.dir,state,cache:new Map()};
}
export function checkWorkspaceVersion(tx,dir,projectId,inputVersion) {
  check(tx,0);
  const bytes=fileState(registryPath(tx.root)).bytes;
  if (!bytes) return null;
  // Legacy callers already have an absolute workspace, but no version UUID.
  // Only the exact registered directory can supply the missing version.
  projectId??=JSON.parse(bytes).projectId;
  if (inputVersion===undefined) {
    const matches=Object.entries(readRegistry(tx.root,projectId).versions)
      .filter(([,v])=>norm(path.join(tx.root,'work','blender-agent',v.workspaceKey))===norm(dir));
    guard(matches.length===1,'INPUT_CHANGED');
    inputVersion=matches[0][0];
  }
  const w=resolveWorkspace(projectId,inputVersion,tx);
  guard(norm(w.dir)===norm(dir),'INPUT_CHANGED');
  return {...w,projectId,inputVersion};
}
export async function collectProtectedCheckpoints(ctx) {
  const graph=await import('../scripts/blender-agent.mjs');
  return graph.collectProtectedCheckpoints(ctx);
}
export function workspaceProject(dir) {
  const root=path.resolve(dir);
  return path.basename(path.dirname(root))==='blender-agent' && path.basename(path.dirname(path.dirname(root)))==='work'
    ? path.resolve(root,'../../..'):root;
}
export function withCheckpointTransaction(dir,fn,{tx,...opts}={}) {
  const work=t=>withTargets(t,[dir],[],fn,opts);
  return tx?work(tx):withProjectTransaction({projectDir:workspaceProject(dir)},work);
}
export async function replaceArchive(tx,file,bytes,base,assertCurrent) {
  return withTargets(tx,[],[file],async ()=>{
    let verified;
    const verifyBeforeRename=()=>{
      child(tx.root,file);
      // Re-read the disk on every check, including immediately before rename.
      // Only the first read needs hashing. Subsequent reads must match that
      // private snapshot byte for byte, even for a same-size in-place edit.
      const cur=verified ? readRegularFile(file) : fileState(file);
      const unchanged=verified
        ? cur.identity===verified.identity && (!cur.bytes || cur.bytes.equals(verified.bytes))
        : cur.hash===base.hash;
      if (!unchanged || cur.identity!==base.identity)
        throw Object.assign(Error('Project changed during save'),{code:'INPUT_CHANGED',statusCode:409});
      verified??=cur;
      assertCurrent?.();
      return true;
    };
    verifyBeforeRename();
    const result=await atomicWriteUnlocked(file,bytes,{verifyBeforeRename});
    verified=null;
    guard(result.committed,conflict);
    const written=fileState(file);
    guard(written.bytes && written.bytes.equals(typeof bytes==='string' ? Buffer.from(bytes) : bytes),conflict);
    return {...result,archiveSha256:written.hash};
  });
}

const instances=new Map();
const registryPath=root=>path.join(root,'work','workspace-versions.json');
function readRegistry(root,projectId) {
  const raw=fileState(registryPath(root)).bytes;
  const table=raw?JSON.parse(raw):{projectId,versions:{}};
  guard(table.projectId===projectId && table.versions,'INPUT_CHANGED');
  const used=new Set();
  for (const [id,v] of Object.entries(table.versions)) {
    guard(uuid(id) && /^[0-9a-f]{16}$/.test(v.key) && [v.key,v.key+'-'+id].includes(v.workspaceKey) &&
      !used.has(v.workspaceKey) && matchesDefinition('hash',v.inputDigest) && matchesDefinition('hash',v.semanticDigest) &&
      v.binding===digest([projectId,id,v.workspaceKey,v.inputDigest,v.semanticDigest,v.stamp]),'INPUT_CHANGED');
    used.add(v.workspaceKey);
  }
  return table;
}
export function resolveWorkspace(projectId,inputVersion,tx) {
  if (!tx) {
    const roots=instances.get(projectId);
    guard(roots?.size===1,'INPUT_CHANGED');
    return withProjectTransaction({projectDir:[...roots][0]},t=>resolveWorkspace(projectId,inputVersion,t));
  }
  check(tx,0);
  guard(uuid(inputVersion),'INPUT_CHANGED');
  const row=readRegistry(tx.root,projectId).versions[inputVersion];
  guard(row,'INPUT_CHANGED');
  const {key,workspaceKey,inputDigest,semanticDigest}=row;
  const dir=safeDirectory(path.join(tx.root,'work','blender-agent',workspaceKey));
  return {workspaceKey,key,dir,inputDigest,semanticDigest};
}
export function registerWorkspace(tx,{projectId,projectPath,key,images,proportionSpec,wholeBottom=false,stamp=proportionSpecStamp(proportionSpec)}) {
  check(tx,0);
  child(tx.root,projectPath);
  guard(stamp===proportionSpecStamp(proportionSpec) && /^[a-f0-9]{16}$/.test(key),'INPUT_CHANGED');
  const work=safeDirectory(path.join(tx.root,'work'),true);
  const base=safeDirectory(path.join(work,'blender-agent'),true);
  const table=readRegistry(tx.root,projectId);
  const refs=images.map(({name,data,role,view,primary,label,instruction})=>({
    name,sha256:sha256Hex(data),role:role??'proportion_ruler_guide',view:view??'',primary:!!primary,label:label??'',instruction:instruction??''}));
  const semanticDigest=digest({stamp,refs:refs.map(({name,...v})=>v),...(wholeBottom && {wholeBottom:true})});
  const inputDigest=digest({projectId,path:norm(projectPath),semanticDigest,stamp,refs});
  let inputVersion=table.current;
  if (table.versions[inputVersion]?.inputDigest!==inputDigest) {
    inputVersion=randomUUID();
    const workspaceKey=Object.values(table.versions).some(v=>v.key===key) || fs.existsSync(path.join(base,key,'selected.json'))
      ?key+'-'+inputVersion:key;
    safeDirectory(path.join(base,workspaceKey),true);
    table.versions[inputVersion]={key,workspaceKey,inputDigest,semanticDigest,stamp,
      binding:digest([projectId,inputVersion,workspaceKey,inputDigest,semanticDigest,stamp])};
    table.current=inputVersion;
    syncReplace(registryPath(tx.root),JSON.stringify(table));
  }
  if (!instances.has(projectId)) instances.set(projectId,new Set());
  instances.get(projectId).add(tx.root);
  return {...resolveWorkspace(projectId,inputVersion,tx),inputVersion,stamp};
}
export function currentWorkspace(tx,projectId) {
  check(tx,0);
  const table=readRegistry(tx.root,projectId);
  if (!table.current) return null;
  return {...resolveWorkspace(projectId,table.current,tx),inputVersion:table.current,stamp:table.versions[table.current].stamp};
}
export function assertActiveWorkspace(tx,dir,projectId) {
  const table=readRegistry(tx.root,projectId);
  if (!table.current) return;
  guard(norm(resolveWorkspace(projectId,table.current,tx).dir)===norm(dir),'INPUT_CHANGED');
}

// The marker blocks other tasks even if the process exits between two renames.
export function stagePublication(tx,{taskId,operationId,archive,projections=[],mapping,evidence}) {
  check(tx,0);
  assertProjectWritable(tx.root);
  guard(uuid(taskId)&&uuid(operationId),'INVALID_REQUEST');
  let pending=tx.root;
  for (const name of ['work','master',taskId,'pending',operationId]) pending=safeDirectory(path.join(pending,name),true);
  const files=[...projections,archive].map(({file,bytes,base},i)=>{
    const target=child(tx.root,file);
    guard(i===projections.length?/^[^\\/]+\.mgem$/i.test(target):path.basename(file)==='selected.json',conflict);
    const old=fileState(file);
    guard(base && old.hash===base.hash && old.identity===base.identity,conflict);
    const tmp=path.join(pending,i+'.bin');
    syncReplace(tmp,bytes);
    return {target,oldHash:old.hash,identity:old.identity,parent:identity(fs.statSync(path.dirname(file),{bigint:true})),
      targetHash:sha256Hex(bytes),length:bytes.length,ref:child(tx.root,tmp)};
  });
  guard(unique(files.map(f=>f.target)).length===files.length,conflict);
  const intent={taskId,operationId,files,mapping,evidence};
  syncReplace(marker(tx.root),JSON.stringify(intent));
  return intent;
}
// If the host died before appending PublishIntent, not one target may have
// changed. A durable standalone journal is separate from the control ledger.
export async function recoverPublicationBarrier(tx,taskId,publication) {
  check(tx,0);
  const raw=fileState(marker(tx.root)).bytes;
  if (!raw) return;
  const intent=JSON.parse(raw);
  guard(uuid(intent.taskId)&&uuid(intent.operationId),conflict);
  if (intent.taskId===taskId && publication) {
    guard(digest(intent)===digest(publication.intent),conflict);
    if(publication.settled) clearPublication(tx,intent);
    return;
  }
  const journal=path.join(tx.root,'work','master',intent.taskId,'pending',intent.operationId,'publication.json');
  const legacy=fileState(journal).bytes;
  if (legacy) {
    const record=JSON.parse(legacy);
    guard(digest(record.intent)===digest(intent),conflict);
    if (record.type==='PublishIntent') {
      const published=await commitPublication(tx,intent);
      syncReplace(journal,JSON.stringify({type:'Published',intent,published}));
    } else guard(record.type==='Published',conflict);
  } else {
    guard(intent.taskId===taskId && !publication,conflict);
    for(const row of intent.files) {
      const file=path.join(tx.root,row.target);
      child(tx.root,file);
      const state=fileState(file);
      guard(state.hash===row.oldHash && state.identity===row.identity,conflict);
    }
  }
  clearPublication(tx,intent);
}
export function clearPublication(tx,intent) {
  check(tx,0);
  const current=fileState(marker(tx.root)).bytes;
  if (current) {
    guard(digest(JSON.parse(current))===digest(intent),conflict);
    fs.unlinkSync(marker(tx.root));
  }
}
export async function commitPublication(tx,intent,{assertCurrent,onProgress=()=>{},fault=()=>{}}={}) {
  const {root}=tx;
  guard(uuid(intent.taskId)&&uuid(intent.operationId) && intent.files?.length,conflict);
  for (const [i,row] of intent.files.entries()) {
    guard(row.ref===path.join('work','master',intent.taskId,'pending',intent.operationId,i+'.bin') &&
      (i===intent.files.length-1?/^[^\\/]+\.mgem$/i.test(row.target):path.basename(row.target)==='selected.json'),conflict);
  }
  const pending=fileState(marker(root)).bytes;
  guard(pending && digest(JSON.parse(pending))===digest(intent),conflict);
  const files=intent.files.map(f=>path.join(root,f.target));
  const dirs=files.slice(0,-1).map(p=>path.dirname(p));
  return withTargets(tx,dirs,files,async ()=>{
    function verify(i,done=false) {
      const p=files[i],f=intent.files[i],tmp=path.join(root,f.ref);
      child(root,p); child(root,tmp);
      guard(identity(fs.statSync(path.dirname(p),{bigint:true}))===f.parent,conflict);
      const staged=fileState(tmp);
      guard(staged.hash===f.targetHash && staged.bytes.length===f.length,conflict);
      const cur=fileState(p);
      if (cur.hash===f.targetHash) return null;
      guard(!done && cur.hash===f.oldHash && cur.identity===f.identity,conflict);
      return staged.bytes;
    }
    files.forEach((_,i)=>verify(i));
    for (const [i,p] of files.entries()) {
      const bytes=verify(i);
      if (bytes) {
        const verifyBeforeRename=()=>{ assertCurrent?.(); guard(verify(i),conflict); return true; };
        guard((await atomicWriteUnlocked(p,bytes,{verifyBeforeRename})).committed,conflict);
        fault('afterReplace',i);
      }
      verify(i,true);
      onProgress(i);
    }
    files.forEach((_,i)=>verify(i,true));
    return {digest:intent.files.at(-1).targetHash,mapping:intent.mapping};
  });
}
