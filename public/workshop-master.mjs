import {tr} from './i18n.mjs';

const disclosures={
  spine:['动作与绑定描述、图层名称、位置和尺寸（图片留在本机）','rig and animation instructions, layer names, positions and dimensions (images stay local)'],
  motion:['动作描述和已批准的动作经验','the motion description and approved choreography guidance'],
  rig:['几何统计、绑定要求和已批准的绑定经验','geometry statistics, rig requirements and approved rigging guidance'],
  expression:['表情描述和形态键名称','the expression description and blend shape names'],
};

export function workshopNotice(kind) {
  const data=tr(...disclosures[kind]);
  return tr('发送'+data+'，调用一次已配置的主控。API 估算上限为 1 美元或配置中的更低限额。',
    'Sends '+data+' to the configured Master once. Estimated API cap USD 1 or the lower configured limit.');
}

// Snapshot the current selection and bytes before awaiting settings or group
// information. Other workspaces may remain active while this job is admitted.
function prepare(kind,text,{form,model,keys,spine}) {
  const prompt=text.trim();
  if (kind==='rig') {
    if (!model?.bytes || !/\.(glb|fbx)$/i.test(model.name))
      throw Error(tr('请在绑定中选择未蒙皮的 T 姿 GLB 或二进制 FBX。','Select an unskinned T-pose GLB or binary FBX in Rig.'));
    const {facing,ratio}=form;
    if (ratio && !(Number(ratio)>=1.5 && Number(ratio)<=9.5))
      throw Error(tr('头身比应为 1.5–9.5。','Choose a head ratio between 1.5 and 9.5.'));
    if (prompt.length>2000) throw Error(tr('绑定要求最多 2000 个字。','Rig instructions are limited to 2,000 characters.'));
    return {params:{kind,name:model.name,profile:'agent',facing,headRatio:ratio,instructions:prompt},body:model.bytes};
  }
  if (!['motion','expression','spine'].includes(kind)) throw Error(tr('请先选择工坊。','Select a workshop first.'));
  if (!prompt || prompt.length>1600) throw Error(tr('请输入 1–1600 个字的描述。','Enter a description in 1–1,600 characters.'));
  const name=Array.from(prompt).slice(0,36).join('').replace(/[\\/:*?"<>|\x00-\x1f]/g,'_')+'.json';
  const data={prompt};
  if (kind==='spine') {
    if (!spine?.layers.length) throw Error(tr('请先选择分层 PNG 或载入示例。','Choose layered PNGs or load the example first.'));
    const {width,height,layers}=spine;
    Object.assign(data,{width,height,layers:layers.map(({name,x,y,png})=>({name,x,y,png}))});
  }
  if (kind==='expression') {
    if (!keys) throw Error(tr('请等待角色预览加载完成。','Wait for the character preview to load.'));
    if (!keys.length) throw Error(tr('当前角色没有形态键。请切换到含 BlendShape 的角色。','Choose a character with blend shapes.'));
    if (!validExpressionKeys(form.model,keys))
      throw Error(tr('形态键无效或超过 512 个。','Invalid blend shapes or more than 512 targets.'));
    Object.assign(data,{modelId:form.model,keys});
  }
  const body=JSON.stringify(data);
  if (kind==='spine' && new Blob([body]).size>64*1024*1024)
    throw Error(tr('任务数据超过 64 MiB，请缩小图层。','Job exceeds 64 MiB. Reduce the layer sizes.'));
  return {params:{kind,name},body};
}

export function createWorkshopMaster({scope,valid,selection,confirmEachStage,submit}) {
  return async (kind,text,{confirmEachStage:ask,showJobs=false}={})=>{
    const current=scope();
    if (!valid(current)) return null;
    const {params,body}=prepare(kind,text,selection(kind));
    const confirmStage=ask ?? await confirmEachStage?.();
    if (!valid(current)) return null;
    const res=await fetch('/api/project-skills?projectId='+encodeURIComponent(current.id));
    if (!res.ok) throw Error(tr('无法核对当前项目组。','Could not verify the project group.'));
    const data=await res.json();
    if (!valid(current)) return null;
    const groupId=data.activeGroupId || '';
    if (confirmStage) {
      const group=data.groups?.find(g=>g.groupId===groupId)?.name || groupId;
      const label=group ? tr('项目组 ','Group ')+group+'\n' : '';
      if (!confirm(label+workshopNotice(kind)+'\n'+tr('继续？','Continue?'))) return null;
    }
    return await submit({...params,groupId},body,true,{prompt:text.trim(),showJobs}) ?? null;
  };
}

// The ordinal and index disambiguate identically named targets on different
// meshes. Only keys from the original model can receive generated weights.
export function validExpressionKeys(modelId,keys) {
  return typeof modelId==='string' && (modelId==='@demo' || /^model-[a-f0-9]{64}$/.test(modelId)) &&
    Array.isArray(keys) && keys.length>0 && keys.length<=512 && new Set(keys).size===keys.length &&
    keys.every(k=>typeof k==='string' && k.length<=256 && /^\d+\/\d+\/[^\x00-\x1f]+$/.test(k));
}

export function validExpressionPreset({modelId,weights}={}) {
  return weights && typeof weights==='object' && !Array.isArray(weights) &&
    validExpressionKeys(modelId,Object.keys(weights)) &&
    Object.values(weights).every(v=>Number.isFinite(v) && v>=0 && v<=1);
}
