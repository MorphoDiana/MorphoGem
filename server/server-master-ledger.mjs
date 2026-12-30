import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {setTimeout as sleep} from 'node:timers/promises';
import {withProjectTransaction} from './server-project-tx.mjs';
import {canonicalJson, digest, sha256Hex, guard, matchesDefinition} from '../scripts/master-schema.mjs';

const ZERO = '0'.repeat(64);

const limits = {
  decisionTurns:'maxDecisionTurns',modelRequests:'maxModelRequests',toolCalls:'maxToolCalls',
  jobs:'maxJobs',parallel:'maxParallel',tokens:'maxTokens',images:'maxImages',tripoCalls:'maxTripoCalls',
  costMicros:'maxCostMicros',activeMs:'maxActiveMs',
};
const usage = () => ({...Object.fromEntries(Object.keys(limits).map(k=>[k,0])),attempts:{}});
const count = n => Number.isSafeInteger(n) && n >= 0;
// Continuous modeling keeps the original protocol budget and every counter.
// Only cumulative work limits are optional. Never relax spending, external
// credits, parallelism or the bounds of an individual outbound request.
const workCounters=new Set(['jobs','decisionTurns','activeMs','images','tokens','toolCalls','modelRequests']);
export function remainingQuota(meter,key,limit=meter.limit) {
  if (meter.continuous && workCounters.has(key)) return Infinity;
  return limit[limits[key]]-meter.used[key]-meter.reserved[key];
}
// The desktop's generic five-iteration default also appears in older saved
// plans. Automatic views use the per-direction defect history instead.
export function usesViewIssueLimit(state,stage,limit=state.meter.limit,settings=state.settings) {
  const p=state.policy;
  const automatic=p?.automaticProduction===true && (p.deliveryAuthorized===true || p.confirmEachStage===true);
  return !state.forkScope && (automatic || p?.autoAdvance===true) &&
    (stage==='whole_views' || stage==='part_views') && limit.maxAttemptsPerStage===5 &&
    (settings?.maxIterations??5)===5;
}
export function effectiveParallel(budget,settings,availableSlots=8) {
  const concurrency = settings.concurrency ?? 1;
  guard(count(availableSlots) && count(concurrency));
  return Math.min(budget.maxParallel,concurrency,8,availableSlots);
}

function checkBudget(meter,amount,limit=meter.limit) {
  for (const [key,n] of Object.entries(amount)) {
    guard(Object.hasOwn(limits,key) && count(n));
    guard(count(meter.used[key]+meter.reserved[key]+n) && n<=remainingQuota(meter,key,limit),'BUDGET_EXHAUSTED',key);
  }
}
export function tightenBudget(state,limit) {
  guard(matchesDefinition('budget',limit));
  const {meter} = state;
  guard(Object.keys(limit).every(k=>limit[k]<=meter.limit[k]),'FORBIDDEN');
  checkBudget(meter,Object.fromEntries(Object.keys(limits).map(k=>[k,0])),limit);
  if (!meter.continuous) guard(Object.entries(meter.used.attempts).every(([key,n])=>
    n<=limit.maxAttemptsPerStage || usesViewIssueLimit(state,key.replace(/:audit$/,'').split(':').at(-1),limit)),
    'BUDGET_EXHAUSTED');
  meter.limit = structuredClone(limit);
}
function add(target,amount,sign=1) {
  // A zero covered amount for an unreserved counter must not introduce NaN
  // into a sparse ticket when a worker reports multiple overruns.
  for (const [k,n] of Object.entries(amount)) if (n!==0) target[k] += n*sign;
}
export function debit(state,amount) {
  checkBudget(state.meter,amount);
  add(state.meter.used,amount);
}

// These mutations only operate on the transaction's private draft.
export function reserveBudget(state,id,amount,parentId=null) {
  guard(matchesDefinition('uuid',id) && !state.reservations[id],'INVALID_STATE');
  if (parentId) {
    const parent = state.reservations[parentId];
    guard(parent && !parent.unknown,'INVALID_STATE');
    for (const [k,n] of Object.entries(amount)) {
      guard(Object.hasOwn(limits,k) && count(n) && n <= (parent.amount[k] ?? 0),'BUDGET_EXHAUSTED');
    }
    add(parent.amount,amount,-1);
  } else {
    checkBudget(state.meter,amount);
    add(state.meter.reserved,amount);
  }
  state.reservations[id] = {amount:{...amount},parentId,unknown:false};
  return id;
}
// Only the host's image dispatch can draw on the task's separate image
// allowance. Reuse normal fee reservation IDs for cancellation and recovery.
export function reserveImageFee(state,id,costMicros) {
  const pool=state.meter.imageApi;
  guard(matchesDefinition('uuid',id) && !state.reservations[id] && pool && count(costMicros),'INVALID_STATE');
  guard(costMicros<=pool.limitMicros-pool.usedMicros-pool.reservedMicros,'BUDGET_EXHAUSTED','image_api');
  pool.reservedMicros+=costMicros;
  state.reservations[id]={amount:{costMicros},parentId:null,unknown:false,imageApi:true};
}
export function settleBudget(state,id,actual={},unknown=false,{reuseParent=false}={}) {
  const r = state.reservations[id];
  guard(r,'INVALID_STATE');
  for (const [k,n] of Object.entries(actual)) {
    guard(Object.hasOwn(limits,k) && count(n) && n <= (r.amount[k] ?? 0),'BUDGET_EXHAUSTED');
  }
  if (r.imageApi) {
    const pool=state.meter.imageApi,paid=actual.costMicros??0;
    pool.usedMicros+=paid;
    pool.reservedMicros-=unknown?paid:r.amount.costMicros;
    if (unknown) {
      r.amount.costMicros-=paid;
      r.unknown=true;
    } else delete state.reservations[id];
    return;
  }
  add(state.meter.used,actual);
  add(state.meter.reserved,actual,-1);
  add(r.amount,actual,-1);
  if (unknown) r.unknown = true;
  else if (reuseParent) {
    // A known model response can leave room for a follow-up in the same job.
    // Keep that remainder reserved until the job finishes.
    const parent=state.reservations[r.parentId];
    guard(parent && !parent.unknown,'INVALID_STATE');
    add(parent.amount,r.amount);
    delete state.reservations[id];
  }
  else {
    add(state.meter.reserved,r.amount,-1);
    delete state.reservations[id];
  }
}
const workerCounters=['images','modelRequests','tokens','toolCalls','costMicros','tripoCalls'];
export function exceedsWorkerLimits({used,limit,continuous}) {
  return workerCounters.some(k=>!(continuous && workCounters.has(k)) && used[k]>limit[limits[k]]);
}

// A legacy ticket can be smaller than the worker's final, already incurred usage.
// Settle only the covered portion against the ticket. Record the rest as spent
// without drawing on another worker's reservation or granting a new request.
export function settleWorkerBudget(state,id,actual,unknown) {
  try {
    settleBudget(state,id,actual,unknown);
    return null;
  } catch (error) {
    if (error.code!=='BUDGET_EXHAUSTED') throw error;
    const {amount}=state.reservations[id],covered={},excess={};
    for (const [key,n] of Object.entries(actual)) {
      if (!workerCounters.includes(key) || !count(n) || !count(state.meter.used[key]+n)) throw error;
      covered[key]=Math.min(n,amount[key]??0);
      if (n>covered[key]) excess[key]=n-covered[key];
    }
    settleBudget(state,id,covered,unknown);
    add(state.meter.used,excess);
    return excess;
  }
}
export function releaseReservation(state,id) {
  guard(state.reservations[id] && !state.reservations[id].unknown,'OUTCOME_UNKNOWN');
  settleBudget(state,id);
}

// running[] is a union of live intervals. A new process never subtracts a foreign clock.
const clockId = randomUUID();
const localInterval=a=>a.clockId===clockId && a.since!==null;
// Draining jobs keep their tickets until settlement, but the pause freezes the clock immediately.
const activeWork=s=>s.activity.running.length>0 &&
  !['PAUSING','PAUSED','WAITING_USER','RECOVERING','COMPLETED','FAILED'].includes(s.state);
export function activeTime(s,now,id,start) {
  const a = s.activity;
  if (localInterval(a)) {
    s.meter.used.activeMs += Math.max(0,now-a.since);
  }
  if (id) a.running = start ? [...new Set([...a.running,id])] : a.running.filter(x=>x!==id);
  a.clockId = clockId;
  a.since = activeWork(s) ? now : null;
}
export function requestWake(s,events,{eventId,decisionId,operationId,scope='production',requiresProbe},uuid=randomUUID) {
  const key = [s.taskId,decisionId || operationId || eventId,s.generation].join(':');
  const existing = s.wakeQueue.find(w=>w.key===key);
  if (existing) return existing;
  const wake = {key,wakeId:uuid(),causeSeq:s.lastSeq+1,revision:s.revision,scope,
    ...(decisionId && {decisionId}),...(operationId && {operationId}),...(eventId && {eventId}),
    ...(requiresProbe && {requiresProbe:true}),status:'pending'};
  s.wakeQueue.push(wake);
  events.push({type:'WakeRequested',...wake});
  return wake;
}
export function consumeWake(s,events,wake,reason='handled') {
  if (wake.status==='consumed') return;
  wake.status='consumed';
  wake.reason=reason;
  events.push({type:'WakeConsumed',wakeId:wake.wakeId,reason});
}
function suppression(s,w) {
  if (w.scope==='post' && s.state==='COMPLETED') return null;
  if (w.scope==='draft') return s.state==='WAITING_USER' ? null : 'superseded';
  if (['WAITING_USER','PAUSED','PAUSING','RECOVERING','COMPLETED','FAILED','RUNNING'].includes(s.state)) return s.state;
  if (w.decisionId && w.decisionId!==s.pendingDecision?.decisionId) return 'superseded';
  return null;
}

function initial(o,uuid) {
  guard(matchesDefinition('budget',o.budget));
  const imageLimit=o.imageApiLimitMicros;
  guard(imageLimit===undefined || (count(imageLimit) && imageLimit+o.budget.maxCostMicros<=1e12));
  const inputDigest = o.inputDigest ?? digest(o.inputs || []);
  guard(matchesDefinition('hash',inputDigest));
  return {
    schemaVersion:1,projectId:o.projectId,taskId:o.taskId,state:'IDLE',revision:0,lastSeq:0,lastHash:ZERO,updatedAt:null,
    epoch:0,ownerInstance:o.ownerInstance ?? null,track:o.track ?? 'api',runtimeProfileId:o.runtimeProfileId??null,leaseExpiresAt:null,pauseMode:null,
    inputVersion:o.inputVersion ?? uuid(),inputDigest,observedDigest:inputDigest,semanticDigest:o.semanticDigest ?? inputDigest,
    proportionStamp:o.stamp??'keep',inputs:o.inputs || [],workspaceKey:o.workspaceKey ?? inputDigest,historyRef:null,settingsDigest:digest(o.settings || {}),
    policyDigest:digest(o.policy || {}),policy:o.policy || {},settings:o.settings || {},planId:null,planDigest:null,plan:null,activeBomId:null,bom:null,intent:null,
    bomConfirmation:null,baseId:null,target:null,skillVersions:[],activeOperationId:null,operations:{},branches:{},
    selected:{},bindings:{},bindingProofs:{},retiredParts:[],wakeQueue:[],generation:0,userGate:null,gates:[],pendingDecision:null,pendingReasons:[],
    decisions:{},userApprovalRefs:{},published:null,meter:{limit:o.budget,used:usage(),reserved:usage(),currency:'USD',
      ...(imageLimit!==undefined && {imageApi:{limitMicros:imageLimit,usedMicros:0,reservedMicros:0}}),
      ...(o.policy?.automaticProduction && o.tokenBudgetCheck===false && {tokenBudgetCheck:false}),
      ...(o.continuous===true && {continuous:true})},
    activity:{running:[],since:null,clockId:null},reservations:{},idempotency:{},externalEffects:{},trustedEvents:{},
    turns:{},proposals:{},progress:{},heads:{},audits:{},strategies:{},verifications:{},forks:{},postDelivery:null,
  };
}

function syncFile(file,bytes,flag) {
  const fd = fs.openSync(file,flag,0o600);
  try { fs.writeFileSync(fd,bytes); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
}
function atomic(file,bytes,allowBusy=false) {
  const tmp = file+'.'+randomUUID()+'.tmp';
  syncFile(tmp,bytes,'wx');
  try { fs.renameSync(tmp,file); }
  catch (error) {
    // Windows readers can deny delete sharing. Never unlink the destination
    // or expose a partial replacement. Only snapshots are reconstructible.
    try { fs.unlinkSync(tmp); } catch { /* keep the original rename error */ }
    if (allowBusy && ['EPERM','EBUSY','EACCES'].includes(error.code)) return false;
    throw error;
  }
  if (process.platform !== 'win32') {
    const fd = fs.openSync(path.dirname(file),'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  }
  return true;
}
function read(file) {
  try {
    const stat = fs.lstatSync(file);
    guard(stat.isFile() && stat.nlink===1,'LEDGER_CORRUPT');
    return fs.readFileSync(file);
  } catch (e) { if (e.code!=='ENOENT') throw e; return null; }
}
function directory(parent,name) {
  const dir = path.join(parent,name);
  try { fs.mkdirSync(dir,{mode:0o700}); } catch (e) { if (e.code!=='EEXIST') throw e; }
  guard(fs.lstatSync(dir).isDirectory(),'LEDGER_CORRUPT');
  return dir;
}

const transitions = {
  IDLE:['READY','DECISION','WAITING_USER','PAUSED'],
  READY:['IDLE','DECISION','WAITING_USER','RUNNING','PAUSED'],
  DECISION:['READY','IDLE','WAITING_USER','RUNNING','PAUSED','COMPLETED'],
  WAITING_USER:['DECISION','PAUSED','READY','IDLE'],
  RUNNING:['READY','DECISION','WAITING_USER','PAUSING','PAUSED'],
  PAUSING:['PAUSED','WAITING_USER'],
  PAUSED:['READY','IDLE','DECISION','WAITING_USER'],
  RECOVERING:['IDLE','READY','PAUSED','DECISION','WAITING_USER','COMPLETED'],
  COMPLETED:[],FAILED:[],
};
function legal(from,to) {
  return !from ? to==='IDLE' : from===to || transitions[from]?.includes(to) ||
    (!['COMPLETED','FAILED'].includes(from) && ['RECOVERING','FAILED'].includes(to));
}

export function eventPage(entries,afterSeq=0,limit=32) {
  guard(count(afterSeq) && afterSeq<=entries.length && count(limit) && limit>0 && limit<=100,'CURSOR_INVALID');
  const events=entries.slice(afterSeq,afterSeq+limit),nextSeq=events.at(-1)?.seq??afterSeq;
  return {events,nextSeq,hasMore:nextSeq<entries.length};
}

export function createMasterLedger(options) {
  const {projectId,taskId,uuid=randomUUID,now=Date.now,monotonic=()=>performance.now()} = options;
  guard(matchesDefinition('key',projectId) && matchesDefinition('uuid',taskId) &&
    (options.workspaceKey===undefined || matchesDefinition('key',options.workspaceKey)));
  const root = directory(directory(fs.realpathSync(options.projectDir),'work'),'master');
  const dir = directory(root,taskId);
  const evidence = directory(dir,'evidence'), pending = directory(dir,'pending');
  const log = path.join(dir,'master-ledger.jsonl'), snapshot = path.join(dir,'master-state.json');
  const tick = ()=>Math.floor(monotonic());
  function activitySnapshot(s) {
    const ticking=activeWork(s) && localInterval(s.activity);
    const activeMs=s.meter.used.activeMs+(ticking?Math.max(0,tick()-s.activity.since):0);
    return {activeMs,ticking};
  }
  const paths = {dir,log,snapshot,evidence,pending};
  function get(ref) {
    guard(matchesDefinition('hash',ref.digest),'LEDGER_CORRUPT');
    const bytes = read(path.join(evidence,ref.digest+'.json'));
    guard(bytes?.length===ref.bytes && sha256Hex(bytes)===ref.digest,'LEDGER_CORRUPT');
    return JSON.parse(bytes);
  }
  const put = value => putCanonical(canonicalJson(value));
  function putCanonical(data) {
    const key = sha256Hex(data);
    const ref = {digest:key,bytes:Buffer.byteLength(data)};
    const file = path.join(evidence,key+'.json');
    if (fs.existsSync(file)) get(ref);
    else atomic(file,data);
    return ref;
  }

  // Verify the whole prefix even if a snapshot exists. Cache only identical verified bytes.
  let cache;
  // The fsynced log commits the transaction. A failed snapshot rename must
  // neither roll back an intent nor turn a settled send into an unknown one.
  // Keep the exact previously verified bytes for warm reads while it is busy.
  function checkpoint(sum,value,data,previous) {
    const saved=previous?.equals(data) || atomic(snapshot,data,true);
    cache={sum,value,snapshot:saved?data:previous,deferred:saved?null:data};
  }
  async function refreshSnapshot() {
    // Still under the project lease. Yield between retries, never replay the
    // transaction callback. A persistent sharing violation waits for next use.
    for (const ms of [8,24]) {
      if (!cache?.deferred) break;
      await sleep(ms);
      if (atomic(snapshot,cache.deferred,true)) {
        cache.snapshot=cache.deferred;
        cache.deferred=null;
      }
    }
  }
  function replay() {
    const entries = [];
    let s = null;
    try {
      let bytes = read(log) || Buffer.alloc(0);
      const snap = read(snapshot);
      if (bytes.length && bytes.at(-1)!==10) {
        const end = bytes.lastIndexOf(10)+1;
        atomic(log+'.'+randomUUID()+'.partial',bytes.subarray(end));
        bytes=bytes.subarray(0,end);
        atomic(log,bytes);
      }
      const sum = sha256Hex(bytes);
      if (cache?.sum===sum && (snap===cache.snapshot || cache.snapshot && snap?.equals(cache.snapshot))) return cache.value;
      let saved;
      if (snap) {
        try { saved=JSON.parse(snap); } catch { /* torn snapshot alone can be rebuilt */ }
      }
      let prevHash=ZERO;
      for (const line of new TextDecoder('utf8',{fatal:true}).decode(bytes).split('\n').slice(0,-1)) {
        const {hash,...ev}=JSON.parse(line);
        const seq=entries.length+1;
        guard(ev.schemaVersion===1 && ev.projectId===projectId && ev.taskId===taskId && ev.seq===seq &&
          ev.prevHash===prevHash && hash===digest(ev) && line===canonicalJson({...ev,hash}) &&
          matchesDefinition('uuid',ev.eventId) && count(ev.epoch) && ev.epoch >= (s?.epoch ?? 0) &&
          (s ? ev.type!=='TaskCreated' && ev.revision===s.revision+Number(ev.payload.production)
             : ev.type==='TaskCreated' && ev.revision===0),'LEDGER_CORRUPT');
        const patch={...ev.payload.patch};
        for (const [key,ref] of Object.entries(ev.payload.refs)) patch[key]=get(ref);
        const next={...s,...patch,lastSeq:seq,lastHash:hash,updatedAt:ev.at,revision:ev.revision,epoch:ev.epoch};
        guard(legal(s?.state,next.state) && next.projectId===projectId && next.taskId===taskId &&
          next.schemaVersion===1 && (!saved || saved.lastSeq!==seq || saved.lastHash===hash),'LEDGER_CORRUPT');
        for (const sub of ev.payload.events) if (sub.ref) get(sub.ref);
        if (patch.plan?.constraints || patch.skillVersions && next.plan?.constraints) {
          const {digest:hash,...compiled}=next.plan.constraints;
          guard(digest(compiled)===hash && digest(next.plan)===next.planDigest &&
            digest(compiled.skillVersions)===digest(next.skillVersions),'LEDGER_CORRUPT');
        }
        entries.push(entry(ev,next));
        prevHash=hash;
        s=next;
      }
      guard(!saved || count(saved.lastSeq) && saved.lastSeq<=entries.length,'LEDGER_CORRUPT');
      if (!s) {
        cache=undefined;
        return {s:null,entries};
      }
      const data=Buffer.from(canonicalJson(s));
      checkpoint(sum,{s,entries},data,snap);
      return cache.value;
    } catch (error) {
      if (error.code && !['INVALID_REQUEST','LEDGER_CORRUPT'].includes(error.code)) throw error;
      return {s:{...s,state:'FAILED',errorCode:'LEDGER_CORRUPT'},entries,corrupt:true};
    }
  }
  function entry(e,s) {
    const proposal=e.payload.events.find(x=>x.type==='SkillProposed');
    const milestone=e.payload.events.find(x=>x.type==='MilestoneReached');
    return {seq:e.seq,state:s.state,...(proposal && {proposalId:proposal.proposalId,title:proposal.title,summary:proposal.summary}),hasGate:!!s.userGate,hasDecision:!!s.pendingDecision,
      ...(milestone && {decisionId:milestone.decisionId,kind:milestone.kind}),revision:e.revision,at:e.at,type:e.type,...(e.operationId && {operationId:e.operationId})};
  }

  // commit() may be called several times under one lock (meter, durable intent, outcome).
  async function transaction(fn,{readOnly=false}={}) {
    return withProjectTransaction({projectDir:options.projectDir,recovery:true},async projectTx=>{
      guard(!fs.existsSync(path.join(projectTx.root,'.workspace-frozen')),'WORKSPACE_CONTAMINATED');
      const loaded=replay();
      if (loaded.corrupt) {
        guard(readOnly,'LEDGER_CORRUPT');
        return fn({s:loaded.s,entries:loaded.entries});
      }
      // Keep verified state and history private. Only clone the draft and any
      // history actually requested by a caller, even across multiple commits.
      let before=loaded.s, history=loaded.entries;
      let s=structuredClone(before), entries;
      function commit(type,production=false,meta={},events=[]) {
        guard(legal(before?.state,s.state),'INVALID_STATE');
        const seq=s.lastSeq+1, at=new Date(now()).toISOString();
        s.revision += Number(production);
        activeTime(s,tick());
        if (meta.wake) {
          const w=requestWake(s,events,meta.wake,uuid);
          const reason=suppression(s,w);
          if (reason) consumeWake(s,events,w,reason);
        }
        const patch={},refs={};
        for (const [key,value] of Object.entries(s)) {
          if (['lastHash','lastSeq','updatedAt'].includes(key) || isDeepStrictEqual(value,before?.[key])) continue;
          const encoded=canonicalJson(value);
          if (Buffer.byteLength(encoded) > 4096) refs[key]=putCanonical(encoded);
          else patch[key]=value;
        }
        const ev={schemaVersion:1,projectId,taskId,seq,revision:s.revision,eventId:uuid(),at,epoch:s.epoch,
          actor:meta.actor ?? 'host',type,operationId:meta.operationId ?? null,jobId:meta.jobId ?? null,
          idempotencyKey:meta.idempotencyKey ?? null,requestDigest:meta.requestDigest ?? null,
          prevHash:s.lastHash,payload:{production,events,patch,refs}};
        ev.hash=digest(ev);
        options.fault?.('beforeAppend',ev);
        syncFile(log,canonicalJson(ev)+'\n','a');
        options.fault?.('afterAppend',ev);
        Object.assign(s,{lastSeq:seq,lastHash:ev.hash,updatedAt:at});
        const row=entry(ev,s);
        history=[...history,structuredClone(row)];
        entries?.push(row);
        before=structuredClone(s);
        const data=Buffer.from(canonicalJson(s));
        options.fault?.('beforeSnapshot',ev);
        checkpoint(sha256Hex(read(log)),{s:before,entries:history},data,cache?.snapshot??null);
        options.fault?.('afterSnapshot',ev);
        // A subscriber can never roll back a durable commit or see the internal patch.
        try {
          options.onEntry?.({projectId,taskId,seq,revision:s.revision,state:s.state,entry:entry(ev,s),
            hasDecision:!!s.pendingDecision,hasGate:!!s.userGate});
        } catch { /* reconnect with afterSeq */ }
      }
      if (!s) {
        guard(!options.existingOnly,'NOT_FOUND');
        s=initial(options,uuid);
        s.createdAt=new Date(now()).toISOString();
        commit('TaskCreated');
      }
      if (!readOnly) activeTime(s,tick());
      function assertProductionLease() {
        for (const name of fs.readdirSync(root)) {
          if (name===taskId || !matchesDefinition('uuid',name)) continue;
          const file=path.join(root,name,'master-state.json');
          const bytes=read(file);
          if (!bytes) {
            guard(!read(path.join(root,name,'master-ledger.jsonl'))?.length,'BUSY');
            continue;
          }
          const other=JSON.parse(bytes);
          // A stale sibling snapshot can predate AdvanceAccepted. Do not
          // grant a competing lease until its ledger has caught up on replay.
          const logBytes=read(path.join(root,name,'master-ledger.jsonl'));
          guard(logBytes?.at(-1)===10,'BUSY');
          let tail;
          try { tail=JSON.parse(logBytes.subarray(logBytes.lastIndexOf(10,-2)+1)); }
          catch { guard(false,'LEDGER_CORRUPT'); }
          guard(tail?.taskId===name && tail.hash===other.lastHash && tail.seq===other.lastSeq,'BUSY');
          guard(!other.activeOperationId || other.inputDigest!==s.inputDigest,'BUSY');
        }
      }
      const result=await fn({projectTx,s,get entries(){return entries??=structuredClone(history);},
        commit,put,get,tick,now,uuid,assertProductionLease,
        pendingDir:id=>{ guard(matchesDefinition('uuid',id)); return directory(pending,id); }});
      if (cache?.deferred) await refreshSnapshot();
      return result;
    });
  }
  const state=()=>transaction(({s})=>s,{readOnly:true});
  const mutate=(type,fn)=>transaction(({s,commit})=>{ const out=fn(s); commit(type); return out; });
  function claimWake(turnId=uuid(),check=()=>{},{resumeProbe=false}={}) {
    return transaction(({s,commit})=>{
      check(s);
      if (s.wakeQueue.some(w=>w.status==='claimed')) return null;
      const events=[];
      for (const w of s.wakeQueue.filter(w=>w.status==='pending')) {
        const reason=suppression(s,w);
        if (reason) { consumeWake(s,events,w,reason); continue; }
        if (w.requiresProbe && !resumeProbe) continue;
        try { debit(s,{decisionTurns:1}); }
        catch { consumeWake(s,events,w,'BUDGET_EXHAUSTED'); continue; }
        Object.assign(w,{status:'claimed',turnId,epoch:s.epoch});
        activeTime(s,tick(),turnId,true);
        commit('WakeClaimed',false,{},[...events,{type:'WakeClaimed',turnId,wakeId:w.wakeId}]);
        return w;
      }
      if (events.length) commit('WakeConsumed',false,{},events);
      return null;
    });
  }
  return {paths,state,transaction,claimWake,activitySnapshot,
    consumeWake:(wakeId,turnId)=>transaction(({s,commit})=>{
      const w=s.wakeQueue.find(x=>x.wakeId===wakeId);
      guard(w && w.turnId===turnId && w.status!=='pending','INVALID_STATE');
      if (w.status==='consumed') return;
      const events=[];
      consumeWake(s,events,w);
      activeTime(s,tick(),turnId,false);
      commit('WakeConsumed',false,{},events);
    }),
    reserveBudget:(id,amount)=>mutate('BudgetReserved',s=>reserveBudget(s,id,amount)),
    settleBudget:(id,actual,unknown)=>mutate('BudgetSettled',s=>settleBudget(s,id,actual,unknown)),
    releaseReservation:id=>mutate('ReservationReleased',s=>releaseReservation(s,id)),
  };
}
