import {tr,onLocaleChange} from './i18n.mjs';
import {workshopNotice} from './workshop-master.mjs';

const modes={
  spine:['Spine 主控','Spine Master','先选择分层 PNG，再描述骨骼连接、需要弯曲的部位和动画节奏。','Choose layered PNGs, then describe the joints, bending parts and timing.'],
  motion:['动作主控','Motion Master','描述动作、节奏和时长，例如用右手挥两下，持续 4 秒。','Describe the motion and timing, e.g. wave twice with the right hand over four seconds.'],
  rig:['绑定主控','Rigging Master','选好未蒙皮的 T 姿角色后，描述肩、肘等部位的绑定要求。','Select an unskinned T-pose character and describe the rigging requirements.'],
  expression:['表情主控','Expression Master','描述当前角色的表情，例如嘴角微微上扬，双眼轻眯。','Describe an expression, e.g. a subtle smile with slightly narrowed eyes.'],
};

// This panel only knows about workshop jobs. Modeling SSE, approval cards and
// composer state stay in the canvas even while the same project is being built.
export function initWorkshopAssistant({workshops,hooks,modeling}) {
  const panel=document.getElementById('characterWorkshop');
  const toggle=document.createElement('button');
  toggle.id='workshopMasterToggle';
  toggle.type='button';
  toggle.className='ng-btn cyan';
  toggle.setAttribute('aria-controls','workshopMasterDrawer');
  const drawer=document.createElement('aside');
  drawer.id='workshopMasterDrawer';
  drawer.hidden=true;
  drawer.className='agy-sessions-drawer';
  drawer.setAttribute('aria-labelledby','workshopMasterTitle');
  drawer.innerHTML=`<div class="agy-drawer-head">
    <strong id="workshopMasterTitle"></strong>
    <button type="button" data-jobs class="ng-btn cyan"></button>
    <button type="button" data-close class="agy-icon-btn">×</button>
    </div>
    <div class="agy-log-view" role="log"></div>
    <small></small>
    <form class="agy-followup-bar">
      <textarea class="ng-input" rows="3" required></textarea>
      <button type="submit" class="ng-btn emerald"></button>
    </form>`;
  panel.append(toggle,drawer);
  const $=selector=>drawer.querySelector(selector);
  const input=$('textarea'),log=$('[role=log]'),send=$('[type=submit]');
  let mode='',projectId,states=new Map();
  function reset() {
    projectId=hooks.get().project.id;
    states=new Map();
    input.value='';
    render();
  }
  function state() {
    if (!states.has(mode)) states.set(mode,{draft:'',pending:false});
    return states.get(mode);
  }
  input.oninput=()=>{state().draft=input.value;};
  function render() {
    if (!mode || projectId!==hooks.get().project.id) return;
    const [zh,en,hintZh,hintEn]=modes[mode],title=tr(zh,en);
    const jobs=workshops.masterJobs(mode).filter(j=>j.projectId===projectId);
    const active=jobs.filter(j=>['queued','running'].includes(j.status)).length;
    toggle.textContent='🧠 '+title+(active?' · '+active:'');
    toggle.setAttribute('aria-expanded',String(!drawer.hidden));
    if (drawer.hidden) return;
    $('#workshopMasterTitle').textContent=title;
    $('[data-jobs]').textContent=tr('任务中心','Jobs');
    $('[data-close]').setAttribute('aria-label',tr('收起','Close'));
    $('small').textContent=workshopNotice(mode);
    input.placeholder=tr(hintZh,hintEn);
    input.setAttribute('aria-label',title);
    input.maxLength=mode==='rig'?2000:1600;
    send.disabled=state().pending;
    send.textContent=send.disabled?tr('提交中','Sending'):tr('发送','Send');
    const atBottom=log.scrollHeight-log.clientHeight-log.scrollTop<48;
    log.replaceChildren();
    const add=(cls,text)=>{
      const node=document.createElement('div');
      node.className='agy-log-'+cls;
      node.textContent=text;
      log.append(node);
    };
    if (!jobs.length) add('empty',mode==='spine'
      ? tr('发送绑定与动画要求。完成后在任务中心预览或下载 Spine ZIP。','Send rig and animation instructions. Preview or download the Spine ZIP from Jobs.')
      : tr('在这里发送要求，完成后从任务中心载入结果。可与建模同时运行。',
      'Send instructions here and load the result from Jobs. Modeling can run in parallel.'));
    for (const job of jobs.slice(0,50).reverse()) {
      add('user',job.prompt || job.name);
      const status={queued:tr('排队中','Queued'),running:tr('执行中','Running')+' '+job.progress+'%',
        completed:mode==='spine'?tr('已完成，在任务中心预览或下载','Preview or download from Jobs'):tr('已完成，可从任务中心载入','Ready to load from Jobs'),failed:tr('失败','Failed'),
        cancelled:tr('已取消','Cancelled')}[job.status] || job.status;
      add(job.error?'error':'sys',[status,job.error].filter(Boolean).join(' · '));
    }
    if (atBottom) log.scrollTop=log.scrollHeight;
  }
  function setOpen(open) {
    drawer.hidden=!open;
    render();
    if (open) log.scrollTop=log.scrollHeight;
  }
  function modeChanged(next) {
    const selected=Object.hasOwn(modes,next)?next:'';
    if (mode===selected) return;
    const open=mode?!drawer.hidden:modeling.isOpen();
    mode=selected;
    if (projectId!==hooks.get().project.id) reset();
    input.value=mode?state().draft:'';
    // Keep the modeling panel's own open state when returning to the canvas.
    setOpen(!!mode && open);
  }
  toggle.onclick=()=>setOpen(drawer.hidden);
  $('[data-close]').onclick=()=>setOpen(false);
  $('[data-jobs]').onclick=()=>workshops.openJobs();
  $('form').onsubmit=async event=>{
    event.preventDefault();
    if (!mode || drawer.hidden || projectId!==hooks.get().project.id || state().pending) return;
    const target=mode,entry=state(),text=input.value;
    if (!text.trim()) return;
    entry.pending=true;
    render();
    try {
      const job=await workshops.submitMaster(target,text);
      if (!job || entry!==states.get(target)) return;
      if (entry.draft===text) {
        entry.draft='';
        if (mode===target) input.value='';
      }
      if (mode===target) log.scrollTop=log.scrollHeight;
    } catch (error) {
      if (entry===states.get(target)) hooks.toast(error.message,6000);
    } finally {
      entry.pending=false;
      render();
    }
  };
  input.onkeydown=event=>{
    if (event.key==='Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      $('form').requestSubmit();
    }
  };
  window.addEventListener('morphogem-workshop-jobs-change',render);
  onLocaleChange(render);
  reset();
  return {modeChanged,reset};
}
