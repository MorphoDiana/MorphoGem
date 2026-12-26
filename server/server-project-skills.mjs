import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {canonicalJson,digest,guard,matchesDefinition,MASTER_CANONICAL_SCHEMA} from '../scripts/master-schema.mjs';
import {safeDirectory,fileState,syncReplace} from './server-project-tx.mjs';
import {zipStoreBytes} from '../public/mgem-project.mjs';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const stages=MASTER_CANONICAL_SCHEMA.$defs.stage.enum;
// Workshop planners consume advisory skills only. These are not modeling
// stages and must never become implicit stages in a production plan.
export const workshopStages=['rigging','motion'];
const enums={
  assetCategory:['character','prop','building','weapon','vehicle'],
  topology:['auto','quad'],surfaceType:['organic','hard_surface']
};
const validators=['maxFaces','minFaces','minQuadRatio','minHeadRatio','maxHeadRatio','forbiddenStages'];
const fields=['skillId','title','groupId','kind','stage','appliesWhen','constraints','priority','ttlDays'];
const plain=v=>v && typeof v==='object' && !Array.isArray(v);
function closed(v,keys) { guard(plain(v) && Object.keys(v).every(k=>keys.includes(k))); }
function key(v) {
  guard(matchesDefinition('key',v) && !/^(?:con|prn|aux|nul|com\d|lpt\d)$/i.test(v));
  return v;
}
function choices(arr,allowed) {
  guard(Array.isArray(arr) && arr.length && arr.every(x=>allowed.includes(x)));
  return [...new Set(arr)].sort();
}
const lf=v=>v.replace(/\r\n?/g,'\n');
function text(v,max=32000) {
  guard(typeof v==='string' && v.trim() && v.length<=max && !v.includes('\0'));
  return lf(v);
}
function rules(items) {
  guard(Array.isArray(items) && items.length && items.length<=128);
  return [...new Set(items.map(item=>{
    const name=item?.validator;
    guard(validators.includes(name));
    const many=name==='forbiddenStages';
    closed(item,['validator',many?'values':'value']);
    if (many) return canonicalJson({validator:name,values:choices(item.values,stages)});
    const n=item.value;
    guard(Number.isFinite(n) && (name==='minQuadRatio'? n>=0 && n<=1 : n>0 && (!name.endsWith('Faces') || Number.isSafeInteger(n))));
    return canonicalJson(item);
  }))].sort().map(x=>JSON.parse(x));
}

// Restricted flow collections and two-space block lists/maps. No YAML resolver,
// merge keys, aliases, executable tags or implicit conversions of identifiers.
function flow(src,depth=0) {
  guard(depth<6 && src.length>0 && !/\$\{|\{\{|^[-!&*|>@%]/.test(src));
  if (/^"/.test(src)) {
    try { return JSON.parse(src); } catch { guard(false); }
  }
  if (/^'/.test(src)) {
    guard(/^'(?:[^']|'')*'$/.test(src));
    return src.slice(1,-1).replaceAll("''","'");
  }
  if (!/^[{\[]/.test(src)) {
    guard(!/[\[\]{}]|:\s/.test(src));
    return /^(?:0|[1-9]\d*)(?:\.\d+)?(?:[Ee][+-]?\d+)?$/.test(src)?Number(src):src;
  }
  const map=src[0]==='{', out=map?{}:[];
  guard(src.at(-1)===(map?'}':']'));
  let start=1,level=0,quote='';
  for (let i=1;i<src.length;i++) {
    const c=src[i];
    if (quote) {
      if (quote==='"' && c==='\\') i++;
      else if (c===quote) quote='';
    } else if (c==='"' || c==="'") quote=c;
    else if ((c===',' || i===src.length-1) && level===0) {
      const chunk=src.slice(start,i).trim();
      if (map) {
        const [k,v]=pair(chunk,out);
        out[k]=flow(v,depth+1);
      } else out.push(flow(chunk,depth+1));
      start=i+1;
    } else if ('[{'.includes(c)) level++;
    else if (']}'.includes(c)) level--;
  }
  guard(start===src.length);
  return out;
}
function pair(line,obj) {
  const m=/^(?:"([A-Za-z]+)"|([A-Za-z]+)):\s*(.*)$/.exec(line);
  guard(m && !Object.hasOwn(obj,m[1]||m[2]));
  return [m[1]||m[2],m[3]];
}
function frontmatter(src) {
  const rows=src.split('\n').filter(l=>l.trim() && !l.trimStart().startsWith('#'));
  let i=0;
  function block(indent) {
    guard(indent<=8 && i<rows.length);
    const list=rows[i].trimStart().startsWith('- '), out=list?[]:{};
    while (i<rows.length) {
      const line=rows[i],offset=line.length-line.trimStart().length;
      if (offset<indent) break;
      guard(offset===indent && !line.includes('\t'));
      const value=line.trim();
      if (list && /^- [a-zA-Z]+:/.test(value)) {
        rows[i]=line.replace('- ','  ');
        out.push(block(indent+2));
      } else if (list) {
        guard(value.startsWith('- ')); i++;
        out.push(flow(value.slice(2).trim()));
      } else {
        const [k,v]=pair(value,out); i++;
        out[k]=v?flow(v):block(indent+2);
      }
    }
    return out;
  }
  return block(0);
}

export function normalizeSkill(raw,source) {
  closed(raw,['schemaVersion',...fields,'version']);
  const {version,...meta}=raw, body=text(source);
  guard(meta.schemaVersion===1 && ['experience','hard_constraint'].includes(meta.kind));
  key(meta.skillId);
  if (meta.groupId!==undefined) key(meta.groupId);
  guard(!/[\r\n]|\$\{|\{\{/.test(text(meta.title,200)));
  meta.stage=choices(meta.stage,meta.kind==='experience'?[...stages,...workshopStages]:stages);
  if (meta.appliesWhen!==undefined) {
    closed(meta.appliesWhen,Object.keys(enums));
    meta.appliesWhen=Object.fromEntries(Object.entries(meta.appliesWhen).map(([k,v])=>[k,choices(v,enums[k])]));
  }
  if (meta.kind==='hard_constraint') meta.constraints=rules(meta.constraints);
  else guard(!Object.hasOwn(meta,'constraints'));
  if (meta.ttlDays===undefined) meta.ttlDays=90;
  guard(Number.isSafeInteger(meta.priority) && meta.priority>=1 && meta.priority<=100 &&
    Number.isSafeInteger(meta.ttlDays) && meta.ttlDays>0);
  const hash=digest({meta,body});
  guard(version===undefined || version===hash,'INVALID_REQUEST','version');
  return {...meta,version:hash,body};
}
export function parseSkillMarkdown(markdown) {
  const match=/^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text(markdown,65536));
  guard(match);
  return normalizeSkill(frontmatter(match[1]),match[2]);
}
export function skillMarkdown(skill) {
  const {body,...meta}=skill;
  return '---\n'+['schemaVersion',...fields,'version'].filter(k=>Object.hasOwn(meta,k))
    .map(k=>k+': '+canonicalJson(meta[k])).join('\n')+'\n---\n'+body;
}
export function sanitizeProposal(value) {
  return lf(String(value??'')).normalize('NFKC').replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g,'')
    .replace(/<!--[\s\S]*?(?:-->|$)|~~~[\s\S]*?(?:~~~|$)|\x60{3}[\s\S]*?(?:\x60{3}|$)/g,'')
    .split('\n').filter(line=>!/(?:master|worker|mcp)[\s_.:-]+[a-z]|tool[\s_-]*(?:call|use)|function[\s_-]*call|<(?:system|assistant|tool)|["']?(?:action|arguments|command|tool|function)["']?\s*[:=]|ignore.*instructions|(?:调用|执行|运行).*(?:工具|命令|脚本)|忽略.*(?:指令|规则)/i.test(line)).join('\n').trim();
}
export function adaptMod({id,name,promptRules}) {
  const body=sanitizeProposal(promptRules);
  if (!body) return null;
  const rule=normalizeSkill({schemaVersion:1,skillId:'mod-'+id,kind:'experience',
    title:'Mod '+id,stage:stages,priority:30},body);
  return {...rule,scope:'mod',modId:id,modName:name};
}

export function userDataDir() {
  if (process.env.MORPHOGEM_USERDATA_DIR) return path.resolve(process.env.MORPHOGEM_USERDATA_DIR);
  return path.basename(root)==='app-core' && path.basename(path.dirname(root))==='resources'
    ? path.resolve(root,'../../userdata/local') : path.join(root,'local');
}
function ensure(dir) {
  if (!fs.existsSync(dir)) {
    guard(path.dirname(dir)!==dir,'SCOPE_DENIED');
    ensure(path.dirname(dir));
  }
  return safeDirectory(dir,true);
}
function write(file,obj) {
  ensure(path.dirname(file));
  syncReplace(file,typeof obj==='string'?obj:canonicalJson(obj));
}
function read(file,def) {
  const bytes=fileState(file).bytes;
  return bytes?JSON.parse(bytes):def;
}
function files(dir,ext) {
  return fs.existsSync(dir)?fs.readdirSync(safeDirectory(dir)).filter(n=>n.endsWith(ext)).sort():[];
}
const ref=({skillId,version})=>({skillId,version});
const stamp=r=>r.skillId+'.'+r.version;
const at=(base,id)=>path.join(base,key(id)+'.json');
const editable=[...fields.filter(k=>k!=='groupId'),'body','summary'];
function candidateFields(data) {
  return Object.fromEntries(editable.filter(k=>data[k]!==undefined).map(k=>[k,data[k]]));
}
function makeCandidate(data,proposalId,groupId) {
  const {summary='',body,...m}=candidateFields(data);
  const clean=sanitizeProposal(text(body)) || '[removed]';
  const skill=normalizeSkill({schemaVersion:1,kind:'experience',priority:50,skillId:proposalId,...m,
    title:sanitizeProposal(text(m.title,200)) || 'Proposal',stage:Array.isArray(m.stage)?m.stage:[m.stage],...(groupId && {groupId})},clean);
  const evidenceIds=data.evidenceIds??[];
  guard(Array.isArray(evidenceIds) && evidenceIds.length<=128 && evidenceIds.every(v=>matchesDefinition('key',v)));
  return {...skill,summary:sanitizeProposal(summary).slice(0,1000),proposalId,evidenceIds,
    state:'pending_review',status:'pending_review'};
}
function builtinSkills() {
  const dir=path.join(root,'skills');
  return fs.readdirSync(dir).sort().filter(n=>/^morphogem-[\w-]+$/.test(n)).flatMap(name=>{
    const source=fileState(path.join(dir,name,'SKILL.md')).bytes?.toString('utf8');
    if (!source || !/^---\r?\n[\s\S]*?\bschemaVersion:/m.test(source.split(/\r?\n---\r?\n/)[0])) return [];
    const data=parseSkillMarkdown(source);
    guard(!data.groupId);
    return [{...data,scope:'builtin'}];
  });
}
export function createProjectSkills({userDir=userDataDir(),projectDir,projectId,projectGroupId,mods=[],now=Date.now}={}) {
  const base=path.resolve(userDir,'skills'),groupsDir=path.join(base,'groups'),selected=path.join(base,'selected.json');
  const groupDir=id=>path.join(groupsDir,key(id));
  const groupFile=id=>path.join(groupDir(id),'group.json');
  const group=id=>{
    const g=read(groupFile(id));
    if (!g && id==='default-studio') return action({action:'save-group',groupId:id,name:'Default Studio'}).group;
    guard(g?.groupId===id,'NOT_FOUND');
    return g;
  };
  function current() {
    const state=read(selected,{});
    return (projectId && state['project-'+key(projectId)])??projectGroupId??state.default??
      (fs.existsSync(groupFile('default-studio'))?'default-studio':null);
  }
  const indexFile=id=>path.join(groupDir(id),'index.json');
  const index=id=>read(indexFile(id),{entries:{}});
  const layer=(id,state)=>path.join(groupDir(id),state);
  const md=(id,state,sid)=>path.join(layer(id,state),key(sid)+'.md');
  const projectCandidates=()=>{guard(projectDir && projectId,'SCOPE_DENIED');return path.join(projectDir,'work','master','skills','candidates');};
  const iso=()=>new Date(now()).toISOString();
  const builtin=builtinSkills();
  const adapted=mods.filter(m=>m.enabled!==false).map(m=>m.adaptedSkill??adaptMod(m)).filter(Boolean);
  function move(id,r,status,reason) {
    const idx=index(id),entry=idx.entries[stamp(r)];
    guard(entry && ['active','dormant'].includes(entry.status) && entry.status!==status,'INVALID_STATE');
    const from=md(id,entry.status,r.skillId),to=md(id,status,r.skillId);
    ensure(path.dirname(to));
    fs.renameSync(from,to);
    Object.assign(entry,{status,reason:String(reason??'').slice(0,500)});
    if (status==='active') entry.reactivatedAt=iso();
    write(indexFile(id),idx);
  }
  function inventory(id,state) {
    if (!id) return [];
    group(id);
    const idx=index(id);
    const names=files(layer(id,state),'.md');
    const approved=Object.values(idx.entries).filter(e=>e.status===state);
    guard(approved.length===names.length && approved.every(r=>names.includes(r.skillId+'.md')),'APPROVAL_REQUIRED');
    return names.flatMap(name=>{
      const rawMarkdown=fileState(path.join(layer(id,state),name)).bytes.toString('utf8');
      const skill=parseSkillMarkdown(rawMarkdown);
      const entry=idx.entries[stamp(skill)];
      guard(skill.groupId===id && name===skill.skillId+'.md' && entry?.status===state &&
        entry.skillId===skill.skillId && entry.version===skill.version && entry.kind===skill.kind &&
        (skill.kind==='experience' || entry.approvedBy==='ta'),'APPROVAL_REQUIRED');
      const last=Math.max(...[entry.approvedAt,entry.lastVerifiedAt,entry.reactivatedAt].map(v=>Date.parse(v)||0));
      if (state==='active' && skill.kind==='experience' && now()-last>skill.ttlDays*86400000) {
        move(id,skill,'dormant','ttl');
        return [];
      }
      return [{...entry,...skill,index:entry,rawMarkdown,scope:'group'}];
    });
  }
  function catalog(id=current()) {
    const active=inventory(id,'active');
    const bound=id?group(id).boundMods:[];
    return [...active,...builtin,...adapted.filter(m=>bound.includes(m.modId))]
      .sort((a,b)=>b.priority*(b.confidence??1)-a.priority*(a.confidence??1) || a.skillId.localeCompare(b.skillId));
  }
  function select(id) {
    const old=current(), before=old && fs.existsSync(groupFile(old))?catalog(old):builtin, after=catalog(id);
    const diff=(a,b)=>a.filter(x=>!b.some(y=>stamp(x)===stamp(y))).map(ref);
    const state=read(selected,{});
    state[projectId?'project-'+key(projectId):'default']=id;
    write(selected,state);
    return {activeGroupId:id,added:diff(after,before),removed:diff(before,after),
      constraintsSummary:after.filter(r=>r.constraints).map(r=>({...ref(r),constraints:r.constraints}))};
  }
  function feedback(id,versions,{stage,positive=false}={}) {
    if (!id || !fs.existsSync(groupFile(id))) return;
    const idx=index(id);
    let changed=false;
    for (const r of versions) {
      const entry=idx.entries[stamp(r)];
      if (!entry || entry.kind!=='experience' || stage && !entry.stage.includes(stage)) continue;
      if (positive) {
        entry.lastVerifiedAt=iso();
        entry.confidence=Math.min(1,entry.confidence+0.1);
        entry.negativeCount=0;
      } else {
        entry.negativeCount++;
        entry.confidence=Math.max(0,Number((entry.confidence-0.2).toFixed(3)));
      }
      entry.needsReview=entry.confidence<0.4;
      changed=true;
    }
    if (changed) write(indexFile(id),idx);
  }
  function localProposal(data,proposalId=randomUUID()) {
    const id=data.groupId??current();
    if (id) group(id);
    const c={...makeCandidate(data,proposalId,id),projectId,scope:'project',taskId:data.taskId??null};
    write(at(projectCandidates(),proposalId),c);
    return c;
  }
  function pending(id,data,proposalId=randomUUID()) {
    group(id);
    const c={...makeCandidate(data,proposalId,id),scope:'group'};
    write(at(layer(id,'candidates'),proposalId),c);
    return c;
  }
  function action(a) {
    const activeGroupId=current(),id=a.groupId??activeGroupId??'default-studio';
    guard(!a.projectId || a.projectId===projectId,'SCOPE_DENIED');
    const result=data=>({ok:true,...data});
    const proposal=()=>key(a.proposalId);
    function candidate(local) {
      const file=at(local?projectCandidates():layer(id,'candidates'),proposal());
      const c=read(file);
      if (c) guard(c.proposalId===a.proposalId && (local?c.projectId===projectId && (!a.taskId || c.taskId===a.taskId):c.groupId===id),'SCOPE_DENIED');
      return {file,c};
    }
    switch (a.action) {
      case 'list': {
        if (id==='default-studio') group(id);
        const groups=files(groupsDir,'').filter(n=>fs.existsSync(groupFile(n))).map(group);
        const exists=groups.some(g=>g.groupId===id);
        const active=exists?inventory(id,'active'):[],dormant=exists?inventory(id,'dormant'):[];
        const rows=dir=>files(dir,'.json').map(n=>read(path.join(dir,n)));
        const candidates=exists?rows(layer(id,'candidates')):[];
        if (projectDir && projectId) candidates.push(...rows(projectCandidates()).filter(c=>c.projectId===projectId && (!c.groupId || c.groupId===id)));
        return result({activeGroupId:activeGroupId??(exists?id:null),groups,builtin,active,candidates,dormant,modAdapted:adapted});
      }
      case 'save-group': {
        key(a.groupId);
        const prev=read(groupFile(id),{});
        const g={groupId:id,name:text(a.name,200),description:String(a.description??prev.description??'').slice(0,2000),
          defaultSettings:a.defaultSettings??prev.defaultSettings??{},boundMods:a.boundMods??prev.boundMods??[]};
        guard(plain(g.defaultSettings) && Array.isArray(g.boundMods) && g.boundMods.every(v=>key(v)));
        guard(!prev.groupId || prev.groupId===id,'SCOPE_DENIED');
        for (const n of ['active','dormant','candidates']) ensure(layer(id,n));
        write(groupFile(id),g);
        if (!fs.existsSync(indexFile(id))) write(indexFile(id),index(id));
        return result({group:g,activeGroupId,...(a.setActive && select(id))});
      }
      case 'select-group': group(a.groupId); return result(select(id));
      case 'propose': {
        const c=projectDir && projectId && a.scope!=='group'?localProposal(a):pending(id,a);
        return result({candidate:c,proposalId:c.proposalId,state:c.state});
      }
      case 'promote-candidate':
      case 'update-candidate':
      case 'delete-candidate': {
        const promote=a.action==='promote-candidate';
        let {file,c}=promote || !id?candidate(true):candidate(false);
        if (!c && projectDir) ({file,c}=candidate(true));
        guard(c,'NOT_FOUND');
        if (a.action==='delete-candidate') { fs.unlinkSync(file);return result({proposalId:c.proposalId}); }
        const data={...c,...candidateFields(a)};
        if (data.kind==='experience' && a.kind && !a.constraints) delete data.constraints;
        const updated=c.scope==='project' && !promote ?localProposal(data,c.proposalId):pending(id,data,c.proposalId);
        if (promote) fs.unlinkSync(file);
        return result({candidate:updated,proposalId:updated.proposalId});
      }
      case 'approve': {
        group(a.groupId);
        let {c,file}=a.proposalId?candidate(false):{};
        if (a.proposalId && !c && projectDir) ({c,file}=candidate(true));
        guard(!c?.groupId || c.groupId===id,'SCOPE_DENIED');
        guard(!a.proposalId || c,'NOT_FOUND');
        const {summary,body,...meta}=candidateFields({...c,...a});
        let raw=null;
        if (a.rawMarkdown!==undefined) {
          const prior=a.skillId && inventory(id,'active').find(r=>r.skillId===a.skillId);
          // A TA editing the exported Markdown can leave its previous hash in
          // place. Only accept that exact predecessor, then hash the edit.
          const input=prior?text(a.rawMarkdown,65536).replace(/^version: "([a-f0-9]{64})"\n/m,
            (match,hash,offset,src)=>hash===prior.version && offset<src.indexOf('\n---\n')?'':match):a.rawMarkdown;
          raw=parseSkillMarkdown(input);
          guard(!a.skillId || raw.skillId===a.skillId,'SCOPE_DENIED');
        }
        guard(!raw?.groupId || raw.groupId===id,'SCOPE_DENIED');
        if (raw) {
          const {body,version,...attrs}=raw;
          Object.assign(meta,attrs);
        }
        const skill=normalizeSkill({schemaVersion:1,kind:'experience',priority:50,...meta,groupId:id},raw?.body??body);
        guard(skill.kind!=='hard_constraint' || a.role==='ta','FORBIDDEN');
        guard(!builtin.some(b=>b.skillId===skill.skillId),'SCOPE_DENIED');
        const idx=index(id),sid=skill.skillId;
        guard(!Object.values(idx.entries).some(e=>e.skillId!==sid && e.skillId.toLowerCase()===sid.toLowerCase()),'SCOPE_DENIED');
        const existing=Object.values(idx.entries).find(r=>r.skillId===sid && r.status!=='archived');
        guard(existing?.kind!=='hard_constraint' || a.role==='ta','FORBIDDEN');
        if (existing) existing.status='archived';
        const entry={...ref(skill),kind:skill.kind,stage:skill.stage,status:'active',approvedBy:a.role==='ta'?'ta':'user',
          approvedAt:iso(),confidence:1,lastVerifiedAt:null,negativeCount:0,needsReview:false,evidence:c?.evidenceIds??[]};
        idx.entries[stamp(skill)]=entry;
        const bytes=skillMarkdown(skill);
        write(md(id,'versions',skill.version),bytes);
        write(md(id,'active',sid),bytes);
        if (fs.existsSync(md(id,'dormant',sid))) fs.unlinkSync(md(id,'dormant',sid));
        write(indexFile(id),idx);
        if (file) fs.unlinkSync(file);
        return result({skill:{...skill,...entry},...ref(skill)});
      }
      case 'demote-dormant':
      case 'reactivate': {
        const activate=a.action==='reactivate';
        const r=inventory(id,activate?'dormant':'active').find(r=>r.skillId===a.skillId);
        guard(r,'NOT_FOUND');
        guard(!activate || r.kind!=='hard_constraint' || a.role==='ta','FORBIDDEN');
        move(id,r,activate?'active':'dormant',a.reason);
        return result(ref(r));
      }
      case 'check-project': {
        const gid=a.projectGroupId,groupExists=!gid || fs.existsSync(groupFile(gid));
        const items=gid && groupExists?catalog(gid):builtin;
        guard(Array.isArray(a.skillSnapshot));
        return result({groupExists,missingSkills:a.skillSnapshot.filter(r=>!items.some(i=>stamp(i)===stamp(r)))});
      }
      case 'export-mgmod': {
        const g=group(id);
        const entries={'manifest.json':Buffer.from(canonicalJson({format:'morphogem-mod-v1',id,name:g.name,version:'1.0.0'})),
          'group.json':Buffer.from(canonicalJson(g))};
        for (const r of inventory(id,'active')) entries['skills/'+r.skillId+'.md']=fileState(md(id,'active',r.skillId)).bytes;
        return Buffer.from(zipStoreBytes(entries));
      }
      default: guard(false);
    }
  }
  return {action,current,catalog,localProposal,feedback,pending,defaults:id=>{
    const d=id?group(id).defaultSettings:{};
    return {...d,defaultAssetCategory:d.assetCategory};
  }};
}

export function importGroupSkills(entries,prefix,modId) {
  const names=Object.keys(entries).filter(n=>n.startsWith(prefix) && /^skills\/[\w-]+\.md$/.test(n.slice(prefix.length)));
  if (!names.length) return;
  const decode=n=>new TextDecoder('utf8',{fatal:true}).decode(entries[n]);
  const g=entries[prefix+'group.json']?JSON.parse(decode(prefix+'group.json')):{};
  const groupId=key(g.groupId??modId);
  const skills=names.map(name=>parseSkillMarkdown(decode(name)));
  const store=createProjectSkills();
  if (!store.action({action:'list'}).groups.some(x=>x.groupId===groupId))
    store.action({action:'save-group',groupId,name:g.name??groupId,description:g.description,
      defaultSettings:g.defaultSettings,boundMods:g.boundMods});
  for (const skill of skills) store.pending(groupId,skill);
}


function conflict(sources,field,values) {
  const conflicts=sources.map(r=>({...ref(r),field,values}));
  throw Object.assign(Error('CONSTRAINT_CONFLICT'),{code:'CONSTRAINT_CONFLICT',conflicts});
}
function matches(r,part,settings) {
  const missing=[];
  for (const [k,values] of Object.entries(r.appliesWhen??{})) {
    const actual=part[k]??settings[k]??(k==='topology'?'auto':k==='assetCategory'?settings.defaultAssetCategory:null);
    if (actual==null) missing.push(k);
    else if (!values.includes(actual)) return false;
  }
  if (missing.length && r.kind==='hard_constraint') conflict([r],missing[0],['missing']);
  return !missing.length;
}
export function skillIndex(items) {
  const out=[];
  for (const {skillId,title,stage,appliesWhen} of items) {
    const row={skillId,title,stage,...(appliesWhen && {appliesWhen})};
    if (Buffer.byteLength(JSON.stringify([...out,row]))>1600) break;
    out.push(row);
  }
  return out;
}

const meshes=['clay','coloring','material','tripo_mesh','tripo_retexture'];
export function compileSkillConstraints({items,plan,parts,settings={},reads=[],groupId=null}) {
  const used=new Map(), limits=Object.create(null);
  const compiledRules=new Map();
  for (const r of items) {
    if (r.kind==='hard_constraint') compiledRules.set(r,rules(r.constraints));
    else guard(r.constraints===undefined);
  }
  const finalBounds=[];
  for (const part of parts.filter(p=>plan.partIds.includes(p.id))) {
    const route=plan.routes[part.id],last=route.at(-1);
    const path=['bom',...(plan.wholeViews==='required'?['whole_views']:[]),...route];
    const final=plan.target==='final'||plan.requireFinal;
    if (plan.target==='assembly'||final && plan.partIds.length>1) path.push('assembly');
    if (final) path.push('final');
    const byStage={};
    for (const r of items) {
      if (!r.stage.some(k=>path.includes(k)) || !matches(r,part,settings)) continue;
      const hard=r.kind==='hard_constraint';
      if (!hard && !reads.some(v=>stamp(r)===stamp(v))) continue;
      used.set(stamp(r),ref(r));
      if (!hard) continue;
      for (const rule of compiledRules.get(r)) {
        const name=rule.validator;
        // A BOM or publication requirement applies to the terminal mesh of each
        // matching part. Intermediate stage requirements stay on that stage.
        const targets=new Set(r.stage.filter(k=>path.includes(k)).map(k=>meshes.includes(k)?k:last));
        if (name==='forbiddenStages') {
          const dst=limits[part.id]??={forbiddenStages:[],byStage};
          dst.forbiddenStages=[...new Set([...dst.forbiddenStages,...rule.values])].sort();
          if (path.some(k=>rule.values.includes(k))) conflict([r],name,[...rule.values]);
          continue;
        }
        for (const stage of targets) {
          if (!meshes.includes(stage) && !name.endsWith('HeadRatio')) continue;
          if (name==='minQuadRatio' && stage==='tripo_mesh') conflict([r],name,['missing',stage]);
          const b=byStage[stage??'bom']??={sources:[]};
          if (!b.sources.some(v=>stamp(v)===stamp(r))) b.sources.push(ref(r));
          b[name]=name.startsWith('max')?Math.min(b[name]??Infinity,rule.value):Math.max(b[name]??0,rule.value);
        }
      }
    }
    for (const b of Object.values(byStage)) {
      if (b.minFaces!=null || b.maxFaces!=null) {
        if (settings.maxFaces) b.maxFaces=Math.min(b.maxFaces??Infinity,settings.maxFaces);
        if (settings.minFaces) b.minFaces=Math.max(b.minFaces??0,settings.minFaces);
        if (b.minFaces>b.maxFaces) conflict(b.sources,'faces',[b.minFaces,b.maxFaces]);
      }
      if (b.minHeadRatio!=null || b.maxHeadRatio!=null) {
        const p=settings.proportionSpec;
        const lo=b.minHeadRatio=Math.max(1.5,b.minHeadRatio??1.5),hi=b.maxHeadRatio=Math.min(9.5,b.maxHeadRatio??9.5);
        if (lo>hi || p?.enabled!==true || !Number.isFinite(p.headRatio) || p.headRatio<lo || p.headRatio>hi)
          conflict(b.sources,'headRatio',[lo,hi,p?.headRatio??null]);
        b.headRatio=p.headRatio;
      }
    }
    finalBounds.push(byStage[last]??{});
    if (Object.keys(byStage).length) limits[part.id]??={forbiddenStages:[],byStage};
  }
  // The host's face target is for the complete final model (±10%).
  if (settings.faces && (plan.target==='final'||plan.requireFinal) && plan.partIds.length===parts.length &&
      finalBounds.some(b=>b.minFaces || b.maxFaces)) {
    const lo=Math.ceil(settings.faces*.9),hi=Math.floor(settings.faces*1.1);
    const min=finalBounds.reduce((sum,b)=>sum+(b.minFaces??1),0);
    const max=finalBounds.reduce((sum,b)=>sum+(b.maxFaces??hi),0);
    if (min>hi || max<lo) conflict(finalBounds.flatMap(b=>b.sources??[]),'faces',[min,max,lo,hi]);
  }
  const effective={compilerVersion:1,groupId,limits,skillVersions:[...used.values()].sort((a,b)=>stamp(a).localeCompare(stamp(b)))};
  return {...effective,digest:digest(effective)};
}
export function checkSkillMetrics(compiled,partId,stage,metrics) {
  const entry=compiled && Object.hasOwn(compiled.limits,partId) && compiled.limits[partId];
  if (!entry) return;
  const b=entry.byStage[stage];
  guard(!entry.forbiddenStages.includes(stage),'CONSTRAINT_CONFLICT');
  if (!b || metrics===undefined) return b;
  const {faces,quadRatio}=metrics??{};
  if ((b.minFaces!=null || b.maxFaces!=null) && (!Number.isSafeInteger(faces) || faces<1 || faces<b.minFaces || faces>b.maxFaces))
    conflict(b.sources,'faces',[b.minFaces??null,b.maxFaces??null,faces??null]);
  if (b.minQuadRatio!=null && (!Number.isFinite(quadRatio) || quadRatio<b.minQuadRatio || quadRatio>1))
    conflict(b.sources,'quadRatio',[b.minQuadRatio,quadRatio??null]);
  return b;
}

