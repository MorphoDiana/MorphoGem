import {tr} from './i18n.mjs';
import {sourceNode,maskNode} from './agent-project-inputs.mjs';
import {productionBudget,productionDefaults} from './production-budget.mjs';

export function showProductionDialog({get,saveInput,pending,start,settings,toast,confirmEachStage}) {
  if (document.querySelector('#autoProductionDialog')) return;
  const projectId=get().project.id;
  const dialog=document.createElement('dialog');
  dialog.id='autoProductionDialog';
  dialog.setAttribute('aria-labelledby','autoProductionTitle');
  dialog.innerHTML=`<form>
    <header><h2 id="autoProductionTitle">${tr('全自动建模','Automatic modeling')}</h2>
      <button type="button" data-close aria-label="${tr('关闭','Close')}">×</button></header>
    <p>${tr('提供主图，Agent 会拆件、建模、上色、组装并独立复核。通过后自动保存到当前工程。','Provide the main image. The agent plans, models, colors, assembles and independently reviews the result, then saves the verified model in this project.')}</p>
    <div class="auto-inputs"></div>
    <label>${tr('制作要求（可选）','Art direction (optional)')}
      <input class="ng-input" name="brief" maxlength="1500" placeholder="${tr('例如，保留底座和所有炮塔，按原图配色','Keep the base and all turrets. Match the reference colors.')}"></label>
    <div class="auto-budget-head"><strong>${tr('本次任务上限','Task limits')}</strong>
      <button class="ng-btn cyan" type="button" data-setup>${tr('模型、插件与生图设置','Models, plugins & image routes')}</button></div>
    <label class="auto-review"><input type="checkbox" name="continuous" checked>
      ${tr('不限制作次数和运行时间','No limit on production attempts or runtime')}</label>
    <div class="auto-caps"></div>
    <label class="auto-review"><input type="checkbox" name="confirmEachStage">
      ${tr('本次任务每阶段确认','Confirm each stage for this task')}</label>
    <p class="auto-hint"></p>
    <p>${tr('美元为 0 时只用已配置的 CLI 生图。API 生图每次预留 0.50 美元。上限仅约束应用可计量的费用，订阅和平台积分另计。','At $0 only configured image CLIs are used. API images reserve $0.50 each. Only metered costs are capped. Subscriptions and credits are separate.')}</p>
    <footer><span role="status"></span><button type="submit" class="ng-btn primary">${tr('开始全自动建模','Start automatic build')}</button></footer>
  </form>`;
  const $=key=>dialog.querySelector(key);
  const form=$('form'), submit=$('[type=submit]'), status=$('[role=status]');
  const review=form.elements.confirmEachStage, continuous=form.elements.continuous;
  const urls=[],refresh=[];
  const fields={};
  const failed=new Set();
  let saving=false;
  function sync() {
    for(const url of urls.splice(0)) URL.revokeObjectURL(url);
    const {project,files}=get();
    if(project.id!==projectId){ dialog.close(); return; }
    const graph=project.nodeGraph;
    for (const update of refresh) update(graph,files);
    const required=sourceNode(graph)?.data?.image?.path;
    submit.disabled=review.disabled || saving || pending() || failed.size>0 || !required || !files.has(required);
    status.textContent=saving?tr('正在保存图片…','Saving image…'):
      failed.has('source_image')?tr('主图保存失败，请重新选择','Main reference not saved. Choose it again.'):
      failed.has('mask_ref')?tr('遮罩保存失败，请重新选择或移除遮罩','Mask not saved. Choose it again or remove it.'):
      submit.disabled?tr('请先添加主图','Add the main image to begin'):tr('新任务 · 可随时暂停','New task · Pause anytime');
  }
  for(const [type,find,label] of [
    ['source_image',sourceNode,tr('主参考图','Main reference')],
    ['mask_ref',maskNode,tr('拆件 Mask（可选）','Part mask (optional)')],
  ]){
    const row=document.createElement('div');
    row.innerHTML=`<button type="button"><img alt="" hidden><b>＋</b><span>${label}</span></button>
      <input type="file" accept="image/png,image/jpeg,image/webp" hidden>
      <button type="button" class="auto-remove" hidden>${tr('移除','Remove')}</button>`;
    $('.auto-inputs').append(row);
    const [pick,file,remove]=row.children;
    const preview=pick.querySelector('img');
    refresh.push((graph,files)=>{
      const doc=find(graph)?.data?.image;
      const data=files.get(doc?.path);
      if (data) {
        const url=URL.createObjectURL(new Blob([data],{type:doc.mimeType || doc.mime || 'image/png'}));
        urls.push(url);preview.src=url;
      }
      preview.hidden=!data;
      pick.querySelector('b').hidden=!!data;
      pick.disabled=remove.disabled=saving;
      remove.hidden=type!=='mask_ref'||(!data && !failed.has(type));
    });
    async function save(data) {
      if(saving || get().project.id!==projectId) return;
      saving=true;sync();
      // A failed replacement leaves the previous file in the graph. Require
      // a successful retry or explicit mask removal before launching.
      failed.add(type);
      try {if(await saveInput(data,type)===true) failed.delete(type);}
      catch(e){toast(e.message);}
      finally {saving=false;if(dialog.open) sync();}
    }
    pick.onclick=()=>file.click();
    file.onchange=()=>{const f=file.files[0];file.value='';if(f)void save(f);};
    remove.onclick=()=>void save(null);
  }
  for(const [key,label,min,max,step] of [
    ['usd',tr('费用上限 (USD)','Cost (USD)'),0,1000000,0.01],
    ['tripo',tr('Tripo 调用次数','Tripo calls'),0,4096,1],
    ['jobs',tr('作业次数','Jobs'),1,4096,1],
    ['minutes',tr('运行分钟数','Active minutes'),1,1440,1],
  ]){
    const row=document.createElement('label');
    row.innerHTML=`${label}<input class="ng-input" name="${key}" type="number" required min="${min}" max="${max}" step="${step}" value="${productionDefaults[key]}">`;
    $('.auto-caps').append(row);
    fields[key]=row.querySelector('input');
  }
  function updateHint(){
    for (const field of [fields.jobs,fields.minutes]) {
      field.disabled=continuous.checked;
      field.parentElement.hidden=continuous.checked;
    }
    submit.textContent=review.checked?tr('开始分阶段建模','Start staged build'):tr('开始全自动建模','Start automatic build');
    const mode=continuous.checked?tr('仍需独立审核，费用和 Tripo 调用上限继续生效。可随时手动暂停。','Independent review, spending limits and Tripo call limits still apply. Pause anytime.'):'';
    const route=fields.tripo.valueAsNumber>0?
      tr('允许按工程路线将模型或图片提交给 Tripo，可能消耗积分。','Project routes may send images or models to Tripo and use credits.'):
      tr('Tripo 为 0，所有部件使用本地 Blender 建模和上色。','With Tripo set to 0, Blender models and colors every part locally.');
    const progress=review.checked?tr('确认拆件方案后开工，每个阶段通过审核后等你确认。','Approve the plan and each reviewed stage before continuing.'):
      tr('主控自动推进并保存验收通过的成品。','The Master advances and saves the verified result.');
    $('.auto-hint').textContent=[mode,route,progress].filter(Boolean).join(' ');
  }
  review.onchange=continuous.onchange=updateHint;
  fields.tripo.oninput=updateHint;updateHint();
  $('[data-close]').onclick=()=>dialog.close();
  $('[data-setup]').onclick=()=>{dialog.close();settings();};
  form.onsubmit=async e=>{
    e.preventDefault();
    if(submit.disabled||pending()||get().project.id!==projectId) return;
    const values=Object.fromEntries(Object.entries(fields).map(([k,v])=>[k,v.disabled?productionDefaults[k]:v.valueAsNumber]));
    if(!productionBudget(values))return;
    const brief=form.elements.brief.value.trim();
    const message=tr('按建模配置、主图及可选拆件遮罩完成全部部件的 3D 建模并审核交付。','Build and review all parts using the modeling settings, main reference and optional part mask.');
    submit.disabled=true;
    dialog.close();
    await start({userMessage:[message,brief].filter(Boolean).join('\n'),blenderAgent:true,forceNewSession:true,
      autoProduction:{projectId,...values,continuous:continuous.checked,confirmEachStage:review.checked}});
  };
  dialog.onclose=()=>{for (const url of urls) URL.revokeObjectURL(url);dialog.remove();};
  document.body.append(dialog);
  review.disabled=!!confirmEachStage;
  dialog.showModal();sync();
  if (confirmEachStage) confirmEachStage().then(value=>{
    if(!dialog.open) return;
    review.checked=value;
    review.disabled=false;
    updateHint();sync();
  }).catch(error=>{
    if (!dialog.open) return;
    dialog.close();
    toast(error.message);
  });
}
