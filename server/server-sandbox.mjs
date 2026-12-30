import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {isVisionLauncher,productionTempRoot} from './server-blender.mjs';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {fileState,safeDirectory,syncReplace,withProjectTransaction,withTargets} from './server-project-tx.mjs';
import {guard,sha256Hex} from '../scripts/master-schema.mjs';

const unavailable='SANDBOX_UNAVAILABLE',contaminated='WORKSPACE_CONTAMINATED';
const core=fileURLToPath(new URL('../atomic_blender_mcp/',import.meta.url));
const trusted=new Map(['agent_geometry','agent_diagnostics','agent_lowpoly','agent_assembly','agent_mirror_part',
  'agent_metric_rulers','agent_render_to_paint','agent_coloring_register','agent_coloring_repaint','agent_part_review','lookdev_pipeline','agent_view_gate','agent_critic_board','agent_coloring_complete','../scripts/align_views','../scripts/validate-agy-image'].flatMap(name=>{
  const p=path.resolve(core,name+'.py');
  return fs.existsSync(p)?[[p,fileState(p).hash]]:[];
}));
const restrictedBlenders=new Map();
const validateMesh=Symbol('validate generated mesh');
const inspectMesh=`import bpy,sys,json
sys.path.insert(0,${JSON.stringify(path.dirname(core))})
from atomic_blender_mcp.agent_geometry import topology_report
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.fbx(filepath=sys.argv[-1],use_image_search=False,use_anim=False)
print('MG_MESH='+json.dumps(topology_report(bpy.context.scene.objects)))
`;
const flags=['--background','--factory-startup','--disable-autoexec','--python-exit-code','1','--python'];

// A separate supervisor joins a kill-on-close Job before creating the worker.
// Its only control channel is stdin. EOF also covers abrupt death of Node.
const supervisor=String.raw`
import sys,os,json,subprocess,threading,time
cfg=json.load(open(sys.argv[1],encoding='utf-8'))
limit=cfg['memory']*1024*1024
if os.name=='nt':
    import ctypes as c
    from ctypes import wintypes as w
    class Basic(c.Structure):
        _fields_=[('processTime',c.c_longlong),('jobTime',c.c_longlong),('flags',w.DWORD),
          ('min',c.c_size_t),('max',c.c_size_t),('count',w.DWORD),('mask',c.c_size_t),
          ('priority',w.DWORD),('schedule',w.DWORD)]
    class Extended(c.Structure):
        _fields_=[('basic',Basic),('io',c.c_ulonglong*6),('process',c.c_size_t),
          ('job',c.c_size_t),('peak',c.c_size_t),('peakJob',c.c_size_t)]
    k=c.WinDLL('kernel32',use_last_error=True)
    k.CreateJobObjectW.restype=w.HANDLE
    handle=w.HANDLE(k.CreateJobObjectW(None,None))
    info=Extended()
    info.basic.flags=0x2000|0x200
    info.job=limit
    if not handle or not k.SetInformationJobObject(handle,9,c.byref(info),c.sizeof(info)) or not k.AssignProcessToJobObject(handle,w.HANDLE(-1)):
        raise c.WinError(c.get_last_error())
else:
    import resource,signal
    resource.setrlimit(resource.RLIMIT_AS,(limit,limit))
cmd=cfg['cmd']
if cmd[0]=='@python': cmd[0]=sys.executable
# Restrict the child only. The supervisor retains the Job and timeout handles.
# The restricted SID must also be granted access by the existing installation ACL.
if cfg.get('restricted') and os.name=='nt':
    import msvcrt
    adv=c.WinDLL('advapi32',use_last_error=True)
    def required(ok):
        if not ok: raise c.WinError(c.get_last_error())
    class Sid(c.Structure):
        _fields_=[('value',w.LPVOID),('attributes',w.DWORD)]
    class Startup(c.Structure):
        _fields_=[('cb',w.DWORD),('strings',w.LPVOID*3),('fields',w.DWORD*7),
          ('flags',w.DWORD),('show',w.WORD),('reserved',w.WORD),('ptr',w.LPVOID),
          ('input',w.HANDLE),('output',w.HANDLE),('error',w.HANDLE)]
    class ProcessInfo(c.Structure):
        _fields_=[('process',w.HANDLE),('thread',w.HANDLE),('pid',w.DWORD),('tid',w.DWORD)]
    token,restricted=w.HANDLE(),w.HANDLE()
    required(adv.OpenProcessToken(w.HANDLE(-1),0x000b,c.byref(token)))
    sid=w.LPVOID()
    required(adv.ConvertStringSidToSidW('S-1-5-12',c.byref(sid)))
    required(adv.CreateRestrictedToken(token,1,0,None,0,None,1,c.byref(Sid(sid,0)),c.byref(restricted)))
    required(adv.IsTokenRestricted(restricted))
    startup=Startup()
    startup.cb=c.sizeof(startup)
    startup.flags=256
    null=open(os.devnull,'rb')
    startup.input, startup.output, startup.error=[msvcrt.get_osfhandle(n) for n in (null.fileno(),1,2)]
    os.set_inheritable(0,False)
    for n in (null.fileno(),1,2): os.set_inheritable(n,True)
    pi=ProcessInfo()
    line=c.create_unicode_buffer(subprocess.list2cmdline(cmd))
    required(adv.CreateProcessAsUserW(restricted,cmd[0],line,None,None,True,0x08000000,None,None,c.byref(startup),c.byref(pi)))
    k.CloseHandle(w.HANDLE(pi.thread))
    class Restricted:
        def wait(self,timeout):
            if k.WaitForSingleObject(w.HANDLE(pi.process),int(timeout*1000))!=0:
                raise subprocess.TimeoutExpired(cmd,timeout)
            code=w.DWORD()
            required(k.GetExitCodeProcess(w.HANDLE(pi.process),c.byref(code)))
            return code.value
    proc=Restricted()
    print('MG_RESTRICTED',flush=True)
else:
    proc=subprocess.Popen(cmd,stdin=subprocess.DEVNULL,close_fds=True,start_new_session=os.name!='nt')
def stop():
    if os.name=='nt': k.TerminateJobObject(handle,124)
    else:
        try: os.killpg(proc.pid,signal.SIGKILL)
        except ProcessLookupError: pass
def watch():
    os.read(0,1)
    stop()
threading.Thread(target=watch,daemon=True).start()
try: code=proc.wait(timeout=cfg['timeout'])
except subprocess.TimeoutExpired:
    stop()
    code=124
if os.name!='nt': stop()
os._exit(code if 0<=code<=255 else 1)
`;

const hook=String.raw`
import sys,os,stat,math,json
sys.dont_write_bytecode=True
def install(scratch,readonly):
    norm=lambda p:os.path.normcase(os.path.abspath(os.fsdecode(p)))
    scratch=norm(scratch)
    roots=[scratch]+[norm(p) for p in readonly]
    def deny():
        os.write(2,b'MG_AUDIT_DENIED\n')
        os._exit(77)
    def check(p,write=False):
        if not isinstance(p,(str,bytes)): deny()
        raw=os.fsdecode(p)
        if os.name=='nt' and (raw.startswith(('\\\\','//')) or ':' in os.path.splitdrive(raw)[1]): deny()
        if '..' in raw.replace('\\','/').split('/'): deny()
        target=norm(raw)
        if not any(target==r or target.startswith(r+os.sep) for r in ([scratch] if write else roots)): deny()
        current=target
        while True:
            try: s=os.lstat(current)
            except FileNotFoundError: pass
            else:
                if stat.S_ISLNK(s.st_mode) or getattr(s,'st_file_attributes',0)&1024 or (stat.S_ISREG(s.st_mode) and s.st_nlink!=1): deny()
            parent=os.path.dirname(current)
            if current==parent: break
            current=parent
    probing=True
    class Probe(Exception): pass
    def audit(event,args):
        if event=='morphogem.probe': raise Probe()
        if event.startswith(('socket.','subprocess.','ctypes.','os.spawn','os.exec','os.posix_spawn','os.fork','os.startfile','winreg.')) or event in (
          'os.system','os.kill','os.killpg','os.link','os.symlink','os.chdir','os.chroot','os.putenv','os.unsetenv','os.add_dll_directory','sys.addaudithook'):
            if probing: raise Probe()
            deny()
        if event=='open':
            p,mode,flags=args
            check(p,bool(flags & (os.O_WRONLY|os.O_RDWR|os.O_TRUNC|os.O_CREAT|os.O_APPEND)) or any(x in (mode or '') for x in 'wax+'))
        elif event in ('os.listdir','os.scandir','os.walk','os.fwalk','glob.glob','glob.glob/2'):
            if event=='glob.glob/2' and (args[2] is not None or args[3] is not None): deny()
            check(args[0])
        elif event=='os.rename':
            if args[2:]!=(-1,-1): deny()
            check(args[0],True)
            check(args[1],True)
        elif event in ('os.remove','os.rmdir','os.mkdir','os.chmod','os.chown','os.utime','os.truncate','os.setxattr','os.removexattr'):
            if event in ('os.remove','os.rmdir','os.mkdir','os.chmod','os.chown','os.utime') and args[-1]!=-1: deny()
            check(args[0],True)
    sys.addaudithook(audit)
    for event in ('morphogem.probe','socket.connect','subprocess.Popen','ctypes.dlopen','os.system'):
        try: sys.audit(event)
        except Probe: continue
        os._exit(78)
    probing=False
    os.write(2,b'MG_AUDIT_READY\n')
`;

export async function probeIsolation({baseline,enhanced}={}) {
  const base=await baseline?.();
  guard(base?.ok && base.backend && base.device,unavailable);
  const result={...base,isolationLevel:'baseline',fallbackReason:'unavailable'};
  if (!enhanced) return result;
  try {
    const test=await enhanced(base);
    if (test.ok && test.restricted && test.backend===base.backend && test.device===base.device &&
        test.cache && test.render && test.method)
      return {...test,isolationLevel:'enhanced',fallbackReason:null};
    result.fallbackReason=test.reason??'incompatible';
  } catch { result.fallbackReason='probe_failed'; }
  return result;
}

function snapshot(root,keepBytes) {
  const map=new Map();
  function walk(dir) {
    for(const entry of fs.readdirSync(dir,{withFileTypes:true})) {
      const p=path.join(dir,entry.name);
      if(dir===root && entry.name!=='work' && !/\.mgem$|^\.tripo-|^\.publish-/.test(entry.name)) continue;
      if(dir===path.join(root,'work') && !['master','blender-agent','workspace-versions.json'].includes(entry.name)) continue;
      if(entry.isDirectory()) { safeDirectory(p); walk(p); continue; }
      guard(entry.isFile(),contaminated);
      if (!/^\.(mglk-|lock-|tmp-)/.test(entry.name)) {
        const file=fileState(p);
        // Only rollback needs the old bytes. A mesh batch may span gigabytes
        // of textures, and all participants share the same integrity check.
        if (!keepBytes) delete file.bytes;
        map.set(p,file);
      }
    }
  }
  walk(root);
  return map;
}

function inspectProject(tx,opts,before) {
    guard(!fs.existsSync(path.join(tx.root,'.workspace-frozen')),contaminated);
    let after;
    try { after=snapshot(tx.root,!before && !!opts.ownsChanges); } catch { after=null; }
    if(!before && after) return after;
    const changes=after?[...new Set([...before.keys(),...after.keys()])].filter(p=>{
      const old=before.get(p),cur=after.get(p);
      return old?.hash!==cur?.hash || old?.identity!==cur?.identity;
    }):null;
    if (changes && !changes.length) return;
    const report={at:new Date().toISOString(),changes:changes?.map(p=>({file:path.relative(tx.root,p),
      before:before.get(p)?.hash??null,after:after.get(p)?.hash??null}))??null};
    syncReplace(path.join(tx.root,'.workspace-frozen'),JSON.stringify(report));
    // A different user save cannot safely be attributed to the child.
    if(changes && opts.ownsChanges?.(report)===true) {
      for(const p of changes) {
        const cur=fileState(p);
        if (cur.hash!==(after.get(p)?.hash??null) || cur.identity!==(after.get(p)?.identity??null)) break;
        if (before.has(p)) syncReplace(p,before.get(p).bytes);
        else fs.unlinkSync(p);
      }
    }
    throw Object.assign(Error(contaminated),{code:contaminated,report});
}
async function checkIntegrity(opts,before) {
  return withProjectTransaction({projectDir:opts.projectDir,recovery:true},tx=>
    withTargets(tx,opts.dir?[opts.dir]:[],[],()=>inspectProject(tx,opts,before)));
}

// Workers may write their own branches concurrently. Generated scripts run
// only in private scratch directories while *all* host writers are quiescent.
// Keep the project lease through the final check so even ledger commits cannot
// invalidate the snapshot. Nothing can publish a mesh before its peers exit.
const pools=new Map(), admissions=new WeakMap();
const projectKey=p=>process.platform==='win32'?path.resolve(p).toLowerCase():path.resolve(p);
async function runIsolatedBatch(pool) {
  const batch=pool.pending.splice(0);
  const targets=[...new Set(batch.map(b=>b.opts.dir).filter(Boolean))];
  try {
    const results=await withProjectTransaction({projectDir:pool.root},tx=>withTargets(tx,targets,[],async()=>{
      const before=inspectProject(tx,{});
      const outcomes=await Promise.allSettled(batch.map(async b=>{
        b.opts.signal?.throwIfAborted();
        b.opts.revalidate?.();
        return b.execute();
      }));
      inspectProject(tx,{},before);
      return outcomes;
    }));
    results.forEach((result,i)=>result.status==='fulfilled'
      ? batch[i].ticket.resolve(result.value) : batch[i].ticket.reject(result.reason));
  } catch (error) {
    // Project integrity is shared. A changed input invalidates the entire
    // batch, even if one or more Blender processes finished successfully.
    for (const entry of batch) entry.ticket.reject(error);
  } finally {
    const gate=pool.gate;
    pool.gate=null;
    gate.resolve();
  }
}
function leaveWriter(pool) {
  pool.writers--;
  if (!pool.writers && pool.pending.length) void runIsolatedBatch(pool);
}
async function enterWriter(pool) {
  while (pool.gate) await pool.gate.promise;
  pool.writers++;
}
export async function withWorkspaceWorker(projectDir,work) {
  const key=projectKey(projectDir);
  const pool=pools.get(key)??{root:path.resolve(projectDir),writers:0,users:0,gate:null,pending:[]};
  pools.set(key,pool);
  pool.users++;
  await enterWriter(pool);
  const workspace={};
  admissions.set(workspace,pool);
  try { return await work(workspace); }
  finally {
    admissions.delete(workspace);
    leaveWriter(pool);
    if (!--pool.users) pools.delete(key);
  }
}
export function coordinatedWorker(workspace,projectDir) {
  const pool=admissions.get(workspace);
  return !!pool && projectKey(pool.root)===projectKey(projectDir);
}
// Release a host writer while a provider is working entirely outside the
// project. Reacquire it before copying the result into a checkpoint.
export async function outsideWorkspace(workspace,work) {
  const pool=admissions.get(workspace);
  if (!pool) return work();
  admissions.delete(workspace);
  leaveWriter(pool);
  try { return await work(); }
  finally {
    await enterWriter(pool);
    admissions.set(workspace,pool);
  }
}
function isolatedStep(opts,execute) {
  const pool=admissions.get(opts.workspace);
  guard(pool && coordinatedWorker(opts.workspace,opts.projectDir) && !opts.ownsChanges,unavailable);
  pool.gate??=Promise.withResolvers();
  const ticket=Promise.withResolvers();
  pool.pending.push({opts,execute,ticket});
  return outsideWorkspace(opts.workspace,()=>ticket.promise);
}

function cleanEnvironment(tmp,vision) {
  const env={TEMP:tmp,TMP:tmp,TMPDIR:tmp,HOME:tmp,USERPROFILE:tmp,APPDATA:tmp,LOCALAPPDATA:tmp,
    PYTHONDONTWRITEBYTECODE:'1',PYTHONNOUSERSITE:'1'};
  for(const name of ['SystemRoot','WINDIR','SystemDrive','NUMBER_OF_PROCESSORS','LANG','LC_ALL'])
    if(process.env[name]) env[name]=process.env[name];
  env.PATH=process.platform==='win32'?path.join(process.env.SystemRoot,'System32'):'/usr/bin:/bin';
  if(vision) {
    guard(isVisionLauncher(vision),unavailable);
    const script=path.join(core,'agent_coloring_complete.py');
    const launcher=path.join(tmp,'complete.py');
    const code=vision.bootstrap+'\nimport runpy\nrunpy.run_path('+JSON.stringify(script)+',run_name="__main__")\n';
    fs.writeFileSync(launcher,code,{flag:'wx'});
    env.MORPHOGEM_VISION_LAUNCH=JSON.stringify({python:vision.python,launcher,
      pythonHash:vision.pythonHash,launcherHash:sha256Hex(code),completionHash:vision.completionHash});
  }
  return env;
}

function interpreter(name=process.platform==='win32'?'python':'python3') {
  if (path.isAbsolute(name)) return name;
  guard(/^python(?:3(?:\.\d+)?)?(?:\.exe)?$/i.test(name),unavailable);
  const filename=process.platform==='win32' && !/\.exe$/i.test(name)?name+'.exe':name;
  for (const dir of process.env.PATH.split(path.delimiter)) {
    const file=path.join(dir,filename);
    if (path.isAbsolute(dir) && fs.statSync(file,{throwIfNoEntry:false})?.isFile()) return fs.realpathSync.native(file);
  }
  throw Object.assign(Error(unavailable),{code:unavailable});
}

async function supervised(tmp,cmd,{python,timeoutMs=360000,memoryMb=8192,signal,vision,restricted=false},generated) {
  guard(Number.isSafeInteger(timeoutMs) && timeoutMs>0 && Number.isSafeInteger(memoryMb) && memoryMb>0,unavailable);
  const runner=path.join(tmp,'supervisor.py'),cfg=path.join(tmp,'config.json');
  fs.writeFileSync(runner,supervisor);
  fs.writeFileSync(cfg,JSON.stringify({cmd,memory:memoryMb,timeout:timeoutMs/1000,restricted}));
  signal?.throwIfAborted();
  const env=cleanEnvironment(tmp,vision);
  return new Promise((resolve,reject)=>{
    guard(python && (!cmd[0].toLowerCase().endsWith('blender.exe') || path.isAbsolute(python)),unavailable);
    const child=spawn(interpreter(python),['-I','-S','-B',runner,cfg],
      {cwd:tmp,windowsHide:true,env,stdio:['pipe','pipe','pipe']});
    let stdout='',stderr='',timedOut=false;
    const stop=()=>{ child.stdin.destroy(); child.kill('SIGKILL'); };
    const timer=setTimeout(()=>{timedOut=true;stop();},timeoutMs+1000);
    signal?.addEventListener('abort',stop,{once:true});
    child.stdout.on('data',b=>{stdout=(stdout+b).slice(-8388608);});
    child.stderr.on('data',b=>{stderr=(stderr+b).slice(-8388608);});
    child.on('error',cause=>reject(Object.assign(Error(unavailable,{cause}),{code:unavailable})));
    child.on('close',code=>{
      clearTimeout(timer);
      signal?.removeEventListener('abort',stop);
      const error=signal?.aborted?'CANCELLED':timedOut||code===124?'TIMEOUT':
        generated && !stderr.includes('MG_AUDIT_READY')?unavailable:
        stderr.includes('MG_AUDIT_DENIED')?'SANDBOX_DENIED':code!==0?'WORKER_FAILED':null;
      if(error) reject(Object.assign(Error(error),{code:error,stderr:stderr.slice(-1200)}));
      else resolve({stdout,stderr});
    });
  });
}

async function run(opts,generated) {
  const tmp=fs.mkdtempSync(path.join(productionTempRoot(),'mg-isolate-'));
  let quarantine=false;
  try {
    const scratch=safeDirectory(path.join(tmp,'task'),true);
    const inputs=safeDirectory(path.join(tmp,'inputs'),true);
    const blender=opts.blender;
    const runner=path.join(tmp,'bootstrap.py');
    const source=opts[validateMesh]?{bytes:Buffer.from(inspectMesh)}:opts.scriptPath && fileState(opts.scriptPath);
    guard(source?.bytes?.length,unavailable);
    const cmd=blender?[blender,...flags,runner,'--',...(opts.args??[])]:['@python','-I','-S','-B',runner,...(opts.args??[])];
    if(generated) {
      guard(opts.projectDir && (blender || opts.python),unavailable);
      const frozen=path.join(inputs,'build.py');
      fs.writeFileSync(frozen,source.bytes);
      for (const [name,file] of Object.entries(opts.inputs??{})) {
        guard(/^[\w.-]+$/.test(name) && !['.','..','build.py'].includes(name),unavailable);
        fs.writeFileSync(path.join(inputs,name),fileState(file).bytes,{flag:'wx'});
      }
      const read=[inputs,...(blender?[safeDirectory(path.dirname(blender))]:[])];
      fs.writeFileSync(runner,hook+'\n'+(blender?`
import bpy,bmesh
from mathutils import Vector,Matrix,Euler
sys.path.insert(0,${JSON.stringify(path.dirname(core))})
from atomic_blender_mcp import blender_atomic_ops as ao,sculpt_cutout_ops as sco
ao.clear_atomic_scene()
ns=dict(bpy=bpy,bmesh=bmesh,math=math,Vector=Vector,Matrix=Matrix,Euler=Euler,ao=ao,sco=sco,PART_ID="part_01",SYMMETRY_X=False)
`:'ns={}\n')+`
os.chdir(${JSON.stringify(scratch)})
install(os.getcwd(),${JSON.stringify(read)}+[os.path.dirname(os.__file__)])
ns.update(__name__="__main__",INPUT_DIR=${JSON.stringify(inputs)})
exec(compile(open(${JSON.stringify(frozen)},'rb').read(),'build.py','exec'),ns)
`+(blender?`
${opts.clayDelivery?`
# A builder may use temporary colors to distinguish parts. Strip material
# slots in the exported clay mesh itself so FBX and BLEND match the audit.
for mesh in bpy.data.meshes:
    mesh.materials.clear()
`:''}
bpy.ops.export_scene.fbx(filepath=os.path.abspath("model.fbx"),use_selection=False,use_triangles=False,path_mode="COPY",embed_textures=False)
bpy.ops.wm.save_as_mainfile(filepath=os.path.abspath("model.blend"))
`:''));
    } else if (opts[validateMesh]) {
      fs.writeFileSync(runner,inspectMesh);
    } else {
      const known=trusted.get(path.resolve(opts.scriptPath));
      if(opts.vision) guard(known && isVisionLauncher(opts.vision) && opts.python===opts.vision.python &&
        (!blender || blender===opts.vision.blenderPath),unavailable);
      const expected=known??opts.expectedSha256;
      guard(expected===source.hash,unavailable);
      // Fixed pipeline scripts import adjacent modules. Execute the verified bytes.
      fs.writeFileSync(runner,(!blender && opts.vision ? opts.vision.bootstrap : '')+`import sys,os
__file__=${JSON.stringify(path.resolve(opts.scriptPath))}
sys.path.insert(0,os.path.dirname(__file__))
exec(compile(${JSON.stringify(source.bytes.toString('utf8'))},__file__,'exec'))
`);
    }
    const coordinated=!!opts.workspace;
    const before=opts.projectDir && !coordinated && await checkIntegrity(opts);
    let output;
    const restricted=!!blender && restrictedBlenders.get(blender)===opts.python && !!opts.python;
    const launch=()=>supervised(tmp,cmd,{...opts,restricted},generated);
    try { output=await (coordinated ? isolatedStep(opts,launch) : launch()); }
    catch (error) {
      if (error.code===contaminated) { quarantine=true; await opts.revoke?.(error); }
      throw error;
    }
    finally {
      if (before) try { await checkIntegrity(opts,before); }
      catch(e) { quarantine=true; await opts.revoke?.(e); throw e; }
    }
    const files={};
    for(const name of opts.outputs??[]) {
      guard(/^[\w.-]+\.(fbx|blend|glb|png)$/i.test(name),unavailable);
      const file=path.join(safeDirectory(scratch),name);
      const stat=fs.lstatSync(file);
      guard(stat.isFile() && stat.nlink===1 && stat.size>0 && stat.size<=384*1024*1024,contaminated);
      files[name]=fileState(file).bytes;
    }
    return {...output,files,kind:generated?'generated_script':'trusted_pipeline',
      isolationLevel:restricted?'enhanced':'baseline',backend:opts.backend??(blender?'Blender':'CPython'),fallbackReason:restricted?null:'enhancement_not_verified'};
  } finally {
    if(!quarantine) fs.rmSync(tmp,{recursive:true,force:true,maxRetries:3});
  }
}
export const runTrustedPipeline=options=>run(options,false);
export const runGeneratedScript=options=>run(options,true);

export async function buildGeneratedMesh({dir,projectDir,scriptPath,blender,python,signal,workspace,revalidate,clayDelivery=false}) {
  const opts={dir,projectDir,blender,python,signal,workspace,revalidate};
  const {files}=await runGeneratedScript({...opts,clayDelivery,scriptPath,outputs:['model.fbx','model.blend']});
  const copy=fs.mkdtempSync(path.join(productionTempRoot(),'mg-verify-'));
  try {
    const fbx=path.join(copy,'model.fbx');
    fs.writeFileSync(fbx,files['model.fbx']);
    const {stdout}=await runTrustedPipeline({...opts,[validateMesh]:true,args:[fbx]});
    const topology=JSON.parse(stdout.match(/^MG_MESH=(.+)$/m)?.[1]??'null');
    guard(topology?.faces>0 && fileState(fbx).hash===sha256Hex(files['model.fbx']),'ARTIFACT_CORRUPT');
    return {files,topology};
  } finally { fs.rmSync(copy,{recursive:true,force:true}); }
}

const privateScripts=new Map([...trusted.keys()].filter(f=>!['lookdev_pipeline','agent_geometry','agent_lowpoly',
  'agent_mirror_part','agent_assembly'].includes(path.basename(f,'.py'))).map(f=>[path.basename(f,'.py'),f]));
export async function runPrivateVision(d,id,args,{timeoutMs=90000,signal}={}) {
  guard(isVisionLauncher(d) && privateScripts.has(id) && Array.isArray(args) && args.every(a=>typeof a==='string'),unavailable);
  return runTrustedPipeline({python:d.python,vision:d,scriptPath:privateScripts.get(id),args,timeoutMs,signal});
}

const sample=String.raw`
from PIL import Image
import numpy as np,cv2
a=np.zeros((128,128,4),np.uint8)
a[24:104,16:64]=(221,32,17,255)
a[24:104,64:112]=(12,71,227,255)
Image.fromarray(a).save("probe.png")
b=np.asarray(Image.open("probe.png"))
assert np.array_equal(a,b)
c=cv2.cvtColor(b,cv2.COLOR_RGBA2BGRA)
assert tuple(c[32,20])==(17,32,221,255)
assert cv2.imwrite("result.png",c)
assert np.array_equal(np.asarray(Image.open("result.png")),a)
`;
const blenderSample=String.raw`
import bpy, numpy as np,os
from agent_coloring import _complete_atlas
a=np.full((32,32,3),(221,32,17),np.uint8)
ids=np.ones((32,32),np.int32)
mask=ids>0
seen=mask.copy()
seen[8:12,8:12]=False
a[~seen]=0
result,filled=_complete_atlas(a,ids,mask,seen,np.zeros_like(ids,float),np.zeros_like(ids,float))
assert filled.sum()==16 and np.array_equal(result[0,0],a[0,0]) and result[9,9,0]>180
print("MG_NESTED_OK",flush=True)
`;
const renderSample=String.raw`
import bpy,os,json
from lookdev_pipeline import _enable_fast_render_engine
scene=bpy.context.scene
scene.render.resolution_x=scene.render.resolution_y=64
scene.render.resolution_percentage=100
scene.render.image_settings.file_format='PNG'
def render(name):
    scene.render.filepath=os.path.abspath(name+'.png')
    bpy.ops.render.render(write_still=True)
    assert os.path.getsize(scene.render.filepath)>128
    os.remove(scene.render.filepath)
backend=_enable_fast_render_engine(scene,samples=1,prefer_cycles=True,agent_snapshot=True)
scene.cycles.samples=1
device=scene.cycles.device
if backend!='CYCLES_CPU':
    prefs=bpy.context.preferences.addons['cycles'].preferences
    enabled=[d for d in prefs.devices if d.use]
    assert device=='GPU' and enabled and all(d.type==backend[7:] for d in enabled)
    device=','.join(d.name for d in enabled)
render('cycles')
print("MG_RENDER="+json.dumps(dict(backend=backend,device=device)),flush=True)
`;
const eeveeSample=String.raw`
import bpy,os
scene=bpy.context.scene
scene.render.engine='BLENDER_EEVEE'
scene.render.resolution_x=scene.render.resolution_y=64
scene.render.resolution_percentage=100
scene.render.filepath=os.path.abspath('eevee.png')
bpy.ops.render.render(write_still=True)
assert os.path.getsize(scene.render.filepath)>128
os.remove(scene.render.filepath)
print('MG_EEVEE_OK',flush=True)
`;
export async function visionSample(d,passed) {
  guard(isVisionLauncher(d),unavailable);
  const tmp=fs.mkdtempSync(path.join(productionTempRoot(),'mg-vision-'));
  const opts={python:d.python,timeoutMs:90000};
  try {
    const runPython=code=>supervised(tmp,['@python','-I','-S','-B','-c',d.bootstrap+code],opts,false);
    await runPython(sample);
    await runPrivateVision(d,'align_views',['--single',path.join(tmp,'result.png'),'--out-dir',tmp,'--size','128','--prefix','known']);
    await runPython('\nfrom PIL import Image\nim=Image.open("known-design.png")\nassert im.mode=="RGBA" and im.getpixel((0,0))[3]==0 and im.getpixel((36,64))[0]>180 and im.getpixel((92,64))[2]>180');
    const script=path.join(tmp,'blender.py');
    fs.writeFileSync(script,'import sys\nsys.path.insert(0,'+JSON.stringify(core)+')\n'+blenderSample);
    const cmd=[d.blenderPath,...flags,script];
    const nested=await supervised(tmp,cmd,{...opts,vision:d},false);
    guard(nested.stdout.includes('MG_NESTED_OK'),'VISION_RUNTIME_INCOMPATIBLE');
    passed();
    restrictedBlenders.delete(d.blenderPath);
    async function render(restricted) {
      const settings={...opts,restricted};
      fs.writeFileSync(script,hook+'\ninstall('+JSON.stringify(tmp)+',[])\n');
      await supervised(tmp,cmd,settings,true);
      fs.writeFileSync(script,'import sys\nsys.path.insert(0,'+JSON.stringify(core)+')\n'+renderSample);
      const {stdout}=await supervised(tmp,cmd,settings,false);
      const report=JSON.parse(stdout.match(/^MG_RENDER=(.+)$/m)?.[1]??'null');
      const cache=path.join(tmp,'cache-test');
      fs.writeFileSync(script,eeveeSample+'\nopen('+JSON.stringify(cache)+',"wb").write(b"ok")\n');
      let eevee=false;
      try {
        const test=await supervised(tmp,cmd,settings,false);
        eevee=test.stdout.includes('MG_EEVEE_OK') && fs.readFileSync(cache,'utf8')==='ok';
        fs.unlinkSync(cache);
      } catch { /* hardware backend unavailable in this session */ }
      return {...report,ok:!!report,eevee,render:!!report,cache:eevee,
        restricted:stdout.includes('MG_RESTRICTED'),method:restricted?'RestrictedToken':'JobObject'};
    }
    const status=await probeIsolation({baseline:()=>render(false),enhanced:async base=>{
      const result=await render(true);
      return {...result,ok:result.ok && base.eevee===result.eevee};
    }});
    if(status.isolationLevel==='enhanced') restrictedBlenders.set(d.blenderPath,d.python);
    return status;
  } finally {fs.rmSync(tmp,{recursive:true,force:true,maxRetries:3});}
}
