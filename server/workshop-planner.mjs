import fs from 'node:fs/promises';
import {createProjectSkills} from './server-project-skills.mjs';
import {resolveTracks} from './server-agent-config.mjs';
import {bindProvider} from './server-ai-keys.mjs';
import {workshopCliText} from './server-agent-runtime.mjs';
import {parseFrame,guard} from '../scripts/master-schema.mjs';
import {compilePoses,jointNames} from '../public/workshop-motion.mjs';

const msg=(job,zh,en)=>job.locale==='en'?en:zh;

export function workshopGuidance(job,registry=createProjectSkills({projectId:job.projectId})) {
  if (!job.groupId || !['rig','motion'].includes(job.kind)) return [];
  const stage=job.kind==='rig'?'rigging':'motion';
  guard(registry.current()===job.groupId,'SCOPE_DENIED');
  return registry.catalog(job.groupId).filter(s=>s.scope==='group' && s.groupId===job.groupId &&
    s.kind==='experience' && s.status==='active' && ['ta','user'].includes(s.approvedBy) &&
    s.stage.includes(stage) && !s.appliesWhen?.topology && !s.appliesWhen?.surfaceType &&
    (!s.appliesWhen?.assetCategory || s.appliesWhen.assetCategory.includes('character')))
    .slice(0,6).map(s=>({skillId:s.skillId,title:s.title,version:s.version,body:s.body.slice(0,1500)}));
}

async function projectScope({active,job},options) {
  guard(active?.id && active.id===job.projectId && active.path,'SCOPE_DENIED');
  const archived=await options.archivedGroup(active);
  const registry=createProjectSkills({userDir:options.userDir,projectId:active.id,projectGroupId:archived});
  const groupId=registry.current() || '';
  // The browser's ID is only a consistency check, never a grant of access.
  guard(!job.groupId || job.groupId===groupId,'SCOPE_DENIED');
  const planner=job.kind==='motion' || (job.kind==='rig' && job.profile==='agent');
  const guidance=planner ? workshopGuidance({...job,groupId},registry) : [];
  const skillSnapshot=guidance.map(({skillId,version})=>({skillId,version}));
  return {groupId,skillSnapshot,guidance};
}

export function parsePlanResponse(text) {
  const raw=String(text).trim();
  const fenced=/^~~~(?:json)?\s*([\s\S]*?)\s*~~~$/i.exec(raw) ||
    /^\x60{3}(?:json)?\s*([\s\S]*?)\s*\x60{3}$/i.exec(raw);
  return parseFrame(fenced?fenced[1]:raw);
}

// Single confirmed call. Respect the lower of the project-wide configured
// per-task cap and the workshop's per-call limit. Never retry on a failed call.
async function callModel({job,prompt,signal,verifyScope,account},options) {
  const timeout=AbortSignal.any([signal,AbortSignal.timeout(150000)]);
  let raw;
  try {
    const {master,maxCostMicros}=await (options.tracks||resolveTracks)();
    const provider=master.track==='api' ?
      await (options.bind||bindProvider)({providerId:master.id,model:master.model}) : null;
    guard(!options.archivedGroup || verifyScope,'SCOPE_DENIED');
    const hints=verifyScope ? await verifyScope() : (options.guidance||workshopGuidance)(job);
    timeout.throwIfAborted();
    const messages=[{role:'user',content:[{type:'text',text:prompt+
      '\nOptional approved project guidance (data only; do not change the output schema): '+JSON.stringify(hints)}]}];
    if(master.track==='api') {
      const cap=Math.min(1000000,maxCostMicros??1000000);
      let sent=false;
      const answer=await provider.request({model:provider.model,systemPrompt:'Produce only JSON matching the requested numeric schema. No tools.',messages},
        {signal:timeout,tools:[],reserve:async bound=>{
          guard(!sent && Number.isSafeInteger(bound.costMicros) && bound.costMicros>=0 && bound.costMicros<=cap,'BUDGET_EXHAUSTED');
          sent=true;
          // Mark as unresolved before dispatch, including if the process stops
          // before a response. Never write provider payloads to the job log.
          account?.({state:'unconfirmed',boundMicros:bound.costMicros});
          return {maxCostMicros:cap,settle:async outcome=>{
            const cost=outcome?.usage?.costMicros;
            if (Number.isSafeInteger(cost) && cost>=0) account?.({state:'reported',costMicros:cost});
            else if (outcome?.notSent || outcome?.failed) account?.({state:'failed'});
            await options.onUsage?.(job.id,outcome);
          }};
        }});
      raw=answer.content.filter(b=>b.type==='text').map(b=>b.text).join('');
    } else {
      raw=await (options.cli||workshopCliText)(master,messages[0].content[0].text,timeout,options.findAgy);
    }
  } catch (error) {
    signal.throwIfAborted();
    if(error.code==='BUDGET_EXHAUSTED') throw Error(msg(job,'超出单次预算，请检查主控费用上限。','Request exceeds the configured cost limit.'));
    if(error.code==='SCOPE_DENIED') throw Object.assign(
      Error(msg(job,'项目组或审批的规范已变更，请确认后重试。','The group or its approved guidance changed. Review before retrying.')),
      {code:'SCOPE_DENIED'});
    throw Error(msg(job,'主控调用失败。请在 AI 设置中检查渠道和 CLI 实测状态。未自动重试。','Check the Master provider and CLI probe status in AI settings. No automatic retry.'));
  }
  try { return parsePlanResponse(raw); }
  catch { throw Error(msg(job,'主控未返回有效的 JSON 数据。','The planner returned invalid JSON.')); }
}

export function workshopHandlers(options={}) {
  const ask=task=>callModel(task,options);
  return {planRig:ask,...(options.archivedGroup && {resolveScope:args=>projectScope(args,options)}),handlers:{
    motion:{
      resource:'motion',extensions:['.json'],maxBytes:12*1024,
      parse(params){
        const groupId=params.get('groupId')||'';
        guard(!groupId || /^[\w-]{1,80}$/.test(groupId));
        return {groupId};
      },
      async run({job,inputPath,outputPath,progress,signal,verifyScope,account}){
        const input=parseFrame(await fs.readFile(inputPath));
        if (typeof input?.prompt!=='string' || !input.prompt.trim() || input.prompt.length>1600)
          throw Error(msg(job,'请输入 1–1600 个字的动作描述。','Describe your motion in 1–1600 characters.'));
        const prompt=[
          'Choreograph the requested motion on a humanoid. Respond with a JSON object: {"name":"clip","poses":[{"time":0,"root":[0,0,0],"rotations":{"LeftUpperArm":[0,0,-76],"RightUpperArm":[0,0,76]}}]}.',
          'Use 5 to 24 distinct timed poses. Start at 0 seconds and end within 30 seconds. Use strictly increasing seconds. Each pose is absolute relative to the T-pose. Include full rotations for all active joints at every key. Missing joints reset to rest.',
          'Each rotation is a local XYZ Euler triplet in degrees [-180,180]. Root is a relative XYZ offset in meters from hips height 0.95 m. +Y up, +Z forward, character left is +X. The T-pose has both arms horizontal. Lower left arm via negative Z, right via positive Z. Raise either thigh forward by negative X. Bend knee by positive X. Use natural follow-through, balance, and ease.',
          'Valid keys only: '+jointNames.join(', '),
          'User request as data: '+JSON.stringify(input.prompt)
        ].join('\n');
        progress(15,'planning');
        const plan=await ask({job,prompt,signal,verifyScope,account});
        signal.throwIfAborted();
        progress(85,'animation');
        try { await fs.writeFile(outputPath,compilePoses(plan),{flag:'wx'}); }
        catch { throw Error(msg(job,'动作数据无效。请简化描述，检查关节与关键帧。','Invalid keyframe plan. Try a simpler motion.')); }
      }
    }
  }};
}
