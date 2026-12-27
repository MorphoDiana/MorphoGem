// Workshop jobs consume a frozen upload. They never publish into the active .mgem.
import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {createReadStream, createWriteStream} from 'node:fs';
import {pipeline} from 'node:stream/promises';
import {sameOrigin, productionTempRoot} from './server-blender.mjs';
import {safeDirectory, syncReplace, withProjectTransaction} from './server-project-tx.mjs';
import {rigHandler} from './workshop-rig.mjs';
import {unpackProject,checkFBX} from '../public/mgem-project.mjs';
import {connectedAssemblyMeshes} from '../public/node-graph.mjs';

const MiB = 1024 * 1024;
const jobId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const activeStates = new Set(['queued', 'running']);
const iso = () => new Date().toISOString();
const msg = (locale, zh, en) => locale === 'en' ? en : zh;
const issue = (status, message, code='INVALID_REQUEST') => Object.assign(new Error(message), {status, code});
const json = (res, status, data) => {
  res.writeHead(status, {'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});
  res.end(JSON.stringify(data));
};
const keyOf = (active) => JSON.stringify([active.id, path.resolve(active.path)]);
const jobsRoot = root => path.join(root, 'work', 'workshop');

async function regularFile(file, maxBytes) {
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.nlink !== 1 || !stat.size || stat.size > maxBytes) throw new Error('Invalid workshop file');
  return stat;
}

async function saveUpload(req, target, limit, locale) {
  const tooLarge = () => issue(413, msg(locale, '上传文件过大', 'File exceeds upload limit'), 'TOO_LARGE');
  if (Number(req.headers['content-length']) > limit) throw tooLarge();
  let size = 0;
  const hash = createHash('sha256');
  const fd = await fs.open(target, 'wx', 0o600);
  try {
    for await (const chunk of req.iterator({destroyOnReturn:false})) {
      size += chunk.length;
      if (size > limit) throw tooLarge();
      hash.update(chunk);
      await fd.writeFile(chunk);
    }
    if (!size) throw issue(400, msg(locale, '上传文件为空', 'Empty upload'));
    return hash.digest('hex');
  } finally {
    await fd.close();
  }
}

function bindScope(job, scope) {
  const groupId = scope?.groupId || '';
  const skillSnapshot = (scope?.skillSnapshot || []).map(({skillId,version})=>({skillId,version}))
    .sort((a,b)=>a.skillId.localeCompare(b.skillId) || a.version.localeCompare(b.version));
  if (skillSnapshot.length>128 || skillSnapshot.some(s=>!/^[-\w]{1,80}$/.test(s.skillId) ||
      !/^[a-f0-9]{64}$/.test(s.version)) || (groupId && !/^[\w-]{1,80}$/.test(groupId))) {
    throw issue(409,msg(job.locale,'项目组审批版本无效','Invalid project group approval version'),'INVALID_SCOPE');
  }
  const scopeHash = scope?.scopeHash || createHash('sha256').update(JSON.stringify({groupId,skillSnapshot})).digest('hex');
  return {groupId,group:scope?.group || groupId,skillSnapshot,scopeHash};
}

// Each handler gets its own temporary directory and writes exactly one output.
// A resource slot covers the full handler lifetime, including cancellation cleanup.
export function createWorkshopJobs({sessionMgr, planRig, resolveScope, handlers={}, capacity=2, limits={}}={}) {
  const kinds = new Map(Object.entries({rig:rigHandler(planRig), ...handlers}));
  const slots = new Map(), projects = new Map(), ring = [], running = new Set();
  const maxActive = Math.max(1, Math.min(8, Math.floor(capacity) || 1));
  let closed = false, uploads = 0, lastServed;
  const resource = kind => kinds.get(kind).resource || kind;
  const available = kind => (slots.get(resource(kind)) || 0) <
    Math.max(1, Math.floor(limits[resource(kind)]) || 1);
  const noJob = locale => issue(404, msg(locale, '未找到此任务', 'Job not found'), 'NOT_FOUND');
  function activeFor(id, locale) {
    const active = sessionMgr?.getState()?.active;
    if (!id || !active?.path || active.id !== id) {
      throw issue(409, msg(locale, '请先保存并打开对应工程', 'Open and save the matching project first'), 'PROJECT_MISMATCH');
    }
    return {...active};
  }
  async function restore(project) {
    const dir = jobsRoot(project.root);
    try { await fs.lstat(dir); } catch (err) { if (err.code === 'ENOENT') return; throw err; }
    safeDirectory(dir);
    for (const row of await fs.readdir(dir, {withFileTypes:true})) {
      if (!row.isDirectory() || !jobId.test(row.name)) continue;
      try {
        const folder = safeDirectory(path.join(dir, row.name));
        const file = path.join(folder, 'job.json');
        await regularFile(file, 64 * 1024);
        const job = JSON.parse(await fs.readFile(file,'utf8'));
        if (job.id !== row.name || job.projectId !== project.id || !kinds.has(job.kind) ||
            typeof job.createdAt !== 'string' || typeof job.name !== 'string') continue;
        if (activeStates.has(job.status)) {
          // Never retry an interrupted request. It could already have charged the configured provider.
          Object.assign(job, {status:'failed',stage:'failed',errorCode:'INTERRUPTED',
            error:msg(job.locale,'上次任务中断，未自动重新提交','Interrupted on previous run. No automatic retry.')});
        } else if (job.status === 'completed') {
          try { await regularFile(resultFile(folder, job), 512*MiB); }
          catch { Object.assign(job, {status:'failed',stage:'failed',errorCode:'RESULT_MISSING',
            error:msg(job.locale,'找不到任务结果','Job output is missing')}); }
        } else if (!['cancelled','failed'].includes(job.status)) continue;
        project.records.set(job.id, {job,folder});
      } catch { /* Skip only the unreadable entry. Other valid jobs remain available. */ }
    }
  }
  async function projectFor(active) {
    const key = keyOf(active);
    if (!projects.has(key)) {
      const project = {id:active.id,root:safeDirectory(path.dirname(active.path)),records:new Map(),queue:[]};
      projects.set(key, restore(project).then(()=>project).catch(err=>{projects.delete(key);throw err;}));
    }
    return projects.get(key);
  }
  const resultFile = (folder, job) => path.join(folder, 'result'+(kinds.get(job.kind).output || '.glb'));
  function persist(record, update) {
    const next = {...record.job, ...update, updatedAt:iso()};
    safeDirectory(record.folder);
    syncReplace(path.join(record.folder,'job.json'), JSON.stringify(next,null,2));
    Object.assign(record.job, next);
  }
  const cleanup = async record => {
    if (!record.tmp) return;
    const dir = record.tmp;
    record.tmp = null;
    await fs.rm(dir, {recursive:true,force:true,maxRetries:3,retryDelay:100}).catch(()=>{});
  };
  function cancel(record) {
    if (!activeStates.has(record.job.status)) return;
    record.controller.abort();
    const update = {status:'cancelled',stage:'cancelled'};
    try { persist(record,update); }
    catch { Object.assign(record.job,update); } // The project may have been moved while running.
  }
  async function execute(record) {
    const {job, folder, controller:{signal}} = record;
    const handler = kinds.get(job.kind);
    const progress = (percent, stage) => {
      if (signal.aborted) return;
      if (Number.isFinite(percent)) job.progress = Math.max(job.progress,Math.min(99,Math.floor(percent)));
      if (stage) job.stage = String(stage).slice(0,80);
      job.updatedAt = iso();
    };
    const outputPath = resultFile(record.tmp, job);
    try {
      persist(record,{status:'running',stage:'starting',progress:1});
      const result = await handler.run({job:structuredClone(job),inputPath:record.inputPath,outputPath,
        signal,progress,verifyScope:record.verifyScope,account:usage=>persist(record,{usage})});
      signal.throwIfAborted();
      await regularFile(outputPath, 512*MiB);
      progress(98, 'saving');
      safeDirectory(folder);
      const target = resultFile(folder,job);
      const pending = path.join(folder, 'pending-'+randomUUID());
      try {
        await pipeline(createReadStream(outputPath),createWriteStream(pending,{flags:'wx',mode:0o600}),{signal});
        signal.throwIfAborted();
        safeDirectory(folder);
        await fs.rename(pending,target);
        if (!signal.aborted) persist(record,{status:'completed',stage:'completed',progress:100,metadata:result?.metadata});
        else await fs.unlink(target).catch(()=>{});
      } finally { await fs.unlink(pending).catch(()=>{}); }
    } catch (err) {
      if (!signal.aborted) {
        const error = err?.code && /^E[A-Z]+$/.test(err.code) && err.syscall
          ? msg(job.locale,'无法读写任务文件','Cannot access job files')
          : String(err?.message || err).slice(0,700);
        const failed = {status:'failed', stage:'failed', error, errorCode:err.code || 'JOB_FAILED'};
        try { persist(record,failed); } catch { Object.assign(job,failed); }
      }
    } finally { await cleanup(record); }
  }
  // Select one eligible item per project in turn. A busy resource must not
  // block a later task that can use a different resource in the same project.
  function pump() {
    let skipped = 0;
    if (ring.length > 1 && ring[0] === lastServed) ring.push(ring.shift());
    while (!closed && running.size < maxActive && skipped < ring.length) {
      const project = ring.shift();
      project.queue = project.queue.filter(row => row.job.status === 'queued');
      const index = project.queue.findIndex(row=>available(row.job.kind));
      if (index < 0) {
        if (project.queue.length) { ring.push(project); skipped++; }
        continue;
      }
      skipped = 0;
      lastServed = project;
      const [record] = project.queue.splice(index,1);
      if (project.queue.length) ring.push(project);
      const name = resource(record.job.kind);
      slots.set(name,(slots.get(name)||0)+1);
      const pending = (record.transient ? record.transient() : execute(record)).finally(()=>{
        slots.set(name,slots.get(name)-1);
        running.delete(pending);
        pump();
      });
      running.add(pending);
    }
  }
  // The normal graph export also writes three files in the user's exports/
  // directory. This ephemeral conversion must never replace those files.
  async function assemble(project, req, res, q, locale) {
    if (uploads>=4 || project.queue.some(row=>row.transient))
      throw issue(429,msg(locale,'请等待当前模型合并完成','Please wait for the active assembly'));
    const id = q.get('assemblyNodeId');
    if (!id) throw issue(400,msg(locale,'请选择合并模型','Choose an assembly'));
    uploads++;
    let tmp;
    try {
      tmp = await fs.mkdtemp(path.join(productionTempRoot(),'mgem-assembly-'));
      const file = path.join(tmp,'input.mgem');
      await saveUpload(req,file,512*MiB,locale);
      const ready = Promise.withResolvers();
      const record = {job:{status:'queued',kind:'rig'},transient:async ()=>{
        try {
          if (res.destroyed || closed) throw issue(409,msg(locale,'已取消','Cancelled'));
          const bytes = await fs.readFile(file);
          const input = await unpackProject(bytes);
          const graph = input.project.nodeGraph;
          if (input.project.id!==project.id || !graph.nodes.some(n=>n.id===id && n.type==='assembly_export'))
            throw issue(409,msg(locale,'合并模型与当前工程不符','Assembly does not match the project'));
          const parts = connectedAssemblyMeshes(graph,id);
          if (!parts.length) throw issue(422,msg(locale,'没有可用的模型部件','No model parts found'));
          for (const {candidate} of parts) checkFBX(input.files.get(candidate.path));
          const {runGraphExportBlender} = await import('./server-node-graph.mjs');
          const {glbBytes} = await runGraphExportBlender(bytes,id);
          if (glbBytes.length>128*MiB)
            throw issue(413,msg(locale,'合并结果超过 128 MiB，请先减面或降低贴图分辨率','Merged model exceeds 128 MiB. Reduce its mesh or texture resolution.'));
          ready.resolve(glbBytes);
        } catch (err) {
          ready.reject(err.status ? err : issue(422,msg(locale,
            '无法合并，请检查本机 Blender 和选定的 FBX 部件。','Cannot assemble. Check local Blender and the selected FBX parts.')));
        }
      }, reject:ready.reject};
      if (closed) throw issue(503,msg(locale,'服务已关闭','Service closed'));
      project.queue.push(record);
      if (!ring.includes(project)) ring.push(project);
      pump();
      const result = await ready.promise;
      res.writeHead(200,{'Content-Type':'model/gltf-binary','Content-Length':result.length,'Cache-Control':'no-store'});
      res.end(result);
    } finally {
      uploads--;
      if (tmp) await cleanup({tmp});
    }
  }
  async function enqueue(project,active,req,params,locale) {
    const kind = params.get('kind'), handler = kinds.get(kind);
    if (!handler) throw issue(400,msg(locale,'不支持此类任务','Unsupported job kind'));
    const name = params.get('name') || '';
    const extension = path.extname(name).toLowerCase();
    if (!name || name.length>220 || /[\\/\x00-\x1f]/.test(name) || !handler.extensions.includes(extension))
      throw issue(400,msg(locale,'请使用支持的文件类型','Unsupported file type'));
    const occupied = [...project.records.values()].filter(r=>activeStates.has(r.job.status)).length;
    if (uploads>=4 || occupied+uploads >= 24 || ring.reduce((n,p)=>n+p.queue.length,0)>=64)
      throw issue(429,msg(locale,'任务队列已满，请稍后再试','Queue full, try again later'),'QUEUE_FULL');
    let custom;
    try { custom = handler.parse?.(params) || {}; }
    catch (err) { throw issue(400,err.message,err.code); }
    const now = iso();
    const job = {...custom, id:randomUUID(), projectId:project.id, locale, kind, name,
      status:'queued',stage:'queued',progress:0,createdAt:now,updatedAt:now};
    const record = {job,controller:new AbortController()};
    uploads++;
    try {
      record.tmp = await fs.mkdtemp(path.join(productionTempRoot(),'mgem-workshop-'));
      record.inputPath = path.join(record.tmp,'source'+extension);
      job.sourceHash = await saveUpload(req,record.inputPath,handler.maxBytes || 128*MiB,locale);
      await handler.validate?.({job,inputPath:record.inputPath});
      if (resolveScope) {
        const readScope = async ()=>{
          try {
            const scope = await resolveScope({active,job:structuredClone(job)});
            return {binding:bindScope(job,scope),guidance:scope?.guidance || []};
          } catch {
            throw issue(409,msg(locale,'无法核对当前工程的项目组或审批版本，请检查组设置。',
              'Cannot confirm the project group or its approved revisions. Review group settings.'),'SCOPE_DENIED');
          }
        };
        const {binding} = await readScope();
        Object.assign(job,binding);
        // Never retain or persist the actual guidance text while waiting.
        record.verifyScope = async ()=>{
          const {binding:now,guidance} = await readScope();
          if (now.groupId!==binding.groupId || now.scopeHash!==binding.scopeHash ||
              JSON.stringify(now.skillSnapshot)!==JSON.stringify(binding.skillSnapshot))
            throw issue(409,msg(locale,'项目组或规范已变更，请重新确认。','The group or its guidance changed. Confirm again.'),'SCOPE_DENIED');
          return guidance;
        };
      }
      // Only the short admission transaction touches the existing project tree.
      await withProjectTransaction({projectDir:project.root},async ()=>{
        if (closed || keyOf(activeFor(project.id,locale))!==keyOf(active))
          throw issue(409,msg(locale,'工程已切换','Project changed'),'PROJECT_MISMATCH');
        const work = safeDirectory(path.join(project.root,'work'),true);
        const dir = safeDirectory(path.join(work,'workshop'),true);
        record.folder = path.join(dir,job.id);
        await fs.mkdir(record.folder);
        persist(record,{});
      });
      if (closed) throw issue(503,msg(locale,'服务已关闭','Service closed'));
      project.records.set(job.id,record);
      project.queue.push(record);
      if (!ring.includes(project)) ring.push(project);
      setImmediate(pump);
      return job;
    } catch (err) { await cleanup(record); throw err; }
    finally { uploads--; }
  }
  async function handle(req,res,url) {
    const base='/api/workshop/jobs';
    if (url.pathname!==base && !url.pathname.startsWith(base+'/')) return false;
    const q=url.searchParams;
    const locale = q.get('locale') === 'en' ? 'en' : 'zh-CN';
    try {
      if (!sameOrigin(req) || req.headers['sec-fetch-site']==='cross-site' ||
          (req.socket?.remoteAddress && !['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress)))
        throw issue(403,msg(locale,'仅允许本机访问','Local access only'));
      if (closed) throw issue(503,msg(locale,'服务已关闭','Service closed'));
      const active = activeFor(q.get('projectId'),locale);
      const project = await projectFor(active);
      const suffix = url.pathname.slice(base.length);
      if (!suffix && req.method==='GET') {
        const jobs = [...project.records.values()].map(row=>row.job).sort((a,b)=>b.createdAt.localeCompare(a.createdAt));
        json(res,200,{jobs});
      } else if (!suffix && req.method==='POST') {
        json(res,202,{job:await enqueue(project,active,req,q,locale)});
      } else if (suffix==='/assemble' && req.method==='POST') {
        await assemble(project,req,res,q,locale);
      } else {
        const match = /^\/([a-f0-9-]+)\/(cancel|result)$/.exec(suffix);
        const record = match && project.records.get(match[1]);
        if (!record) throw noJob(locale);
        const {job,folder} = record;
        if (match[2]==='cancel' && req.method==='POST') {
          const queued = job.status==='queued';
          cancel(record);
          if (queued) {
            project.queue = project.queue.filter(row=>row!==record);
            await cleanup(record);
          }
          json(res,200,{job});
        } else if (match[2]==='result' && req.method==='GET') {
          if (job.status!=='completed') throw issue(409,msg(locale,'任务未完成','Result is not ready'),'NOT_READY');
          safeDirectory(folder);
          const file = resultFile(folder,job);
          const stat = await regularFile(file,512*MiB);
          const handler = kinds.get(job.kind);
          const filename = path.parse(job.name).name+(job.kind==='rig'?'-rigged':'-result')+(handler.output || '.glb');
          res.writeHead(200,{'Content-Type':handler.mime || 'model/gltf-binary',
            'Content-Length':stat.size,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff',
            'Content-Disposition':"attachment; filename*=UTF-8''"+encodeURIComponent(filename)});
          await pipeline(createReadStream(file),res);
        } else throw issue(405,msg(locale,'操作不支持','Method not allowed'));
      }
    } catch (err) {
      if (!req.complete) req.resume?.();
      if (res.headersSent) res.destroy?.();
      else json(res,err.status || 500,{error:err.status ? err.message : msg(locale,'工作站文件不可用，请确认工程状态','Cannot access workshop files. Check the project state.'),code:err.code || 'WORKSHOP_FAILED'});
    }
    return true;
  }
  async function close() {
    closed = true;
    const waiting = ring.splice(0).flatMap(p=>p.queue);
    for (const record of waiting) record.reject?.(issue(503,'Service closed'));
    const tasks = await Promise.allSettled(projects.values());
    for (const {value} of tasks) if (value)
      for (const record of value.records.values()) cancel(record);
    await Promise.allSettled([...running,...waiting.map(cleanup)]);
  }
  return {handle,close,hasActiveTasks:()=>Boolean(uploads || running.size || ring.some(project=>project.queue.length))};
}
