import {tr} from './i18n.mjs';
import {sourceNode,maskNode} from './agent-project-inputs.mjs';
import {defaultDeliveryMode,projectSettings} from './agent-model-settings.mjs';
import {clayDeliveryHint,deliveryOptions} from './agent-settings-card.mjs';
import {productionBudget,productionDefaults,imageBudgetMicros,imageAttemptMicros} from './production-budget.mjs';

const dollars=micros=>'$'+(micros/1e6).toFixed(2);
const perImage=dollars(imageAttemptMicros);

export function showProductionDialog({get,saveInput,pending,start,settings,toast,loadOptions}) {
  if (document.querySelector('#autoProductionDialog')) return;
  const {id:projectId,nodeGraph}=get().project;
  const dialog=document.createElement('dialog');
  dialog.id='autoProductionDialog';
  dialog.setAttribute('aria-labelledby','autoProductionTitle');
  dialog.innerHTML=`<form>
    <header><h2 id="autoProductionTitle">${tr('全自动建模','Automatic modeling')}</h2>
      <button type="button" data-close aria-label="${tr('关闭','Close')}">×</button></header>
    <label>${tr('本次任务交付模式（不改工程设置）','Delivery for this task only')}
      <select class="ng-input" name="deliveryMode">${deliveryOptions()}</select></label>
    <p data-route aria-live="polite"></p>
    <p>${tr('整机需 5 个视图（选 6 视图时含底视图），每个非镜像部件需 4 个视图。通过几何检查和独立审核后才开始建模。轻微疑点留到白模或首次三维审核核对。','The model requires 5 views (6 with the bottom view) and each non-mirrored part requires 4 views. Views must pass geometry checks and independent review before modeling. Minor issues are checked on the clay model or at the first 3D review.')}</p>
    <div class="auto-inputs"></div>
    <label>${tr('制作要求（可选）','Art direction (optional)')}
      <input class="ng-input" name="brief" maxlength="1500" placeholder="${tr('例如，保留底座和所有炮塔，按原图比例装配','Keep the base and all turrets. Match the reference proportions.')}"></label>
    <div class="auto-budget-head"><strong>${tr('本次任务上限','Task limits')}</strong>
      <button class="ng-btn cyan" type="button" data-setup>${tr('模型、插件与生图设置','Models, plugins & image routes')}</button></div>
    <label class="auto-review"><input type="checkbox" name="continuous" checked>
      ${tr('不限制作次数和运行时间','No limit on production attempts or runtime')}</label>
    <p>${tr('整机视图和分件四视图均取消固定 5 次上限。同一方向通过前，同一问题累计出现 3 次才暂停自动返修。返修整面替换，保留其他方向。','Whole-model and part views have no fixed 5-attempt limit. Automatic repairs pause on the third report of the same issue in the same direction before it passes. Repairs replace the affected view in full and keep other directions.')}</p>
    <section>
      <label class="auto-review"><input type="checkbox" name="tokenBudgetCheck" checked aria-describedby="autoTokenHint">
        <span data-token-status aria-live="polite"></span></label>
      <p id="autoTokenHint">${tr('关闭后，CLI 制作任务超出单次 Token 预留时仍可继续。实际用量照常记录，费用和 Tripo 调用上限不变。','When off, CLI production jobs can exceed their individual token reservations. Usage is still recorded. Spending and Tripo call limits still apply.')}</p>
    </section>
    <div class="auto-caps"></div>
    <section class="auto-image-budget">
      <div class="auto-budget-head">
        <label class="auto-review"><input type="checkbox" name="imageApiAuthorized" aria-describedby="autoImageHint">
          ${tr('仅本次授权 API 生图','Authorize image API for this task')}</label>
        <strong data-image-route></strong>
      </div>
      <div class="auto-image-amount" hidden>
        <label>${tr('生图上限 (USD)','Image limit (USD)')}
          <input class="ng-input" name="imageUsd" type="number" min="${imageAttemptMicros/1e6}" max="1000000" step="0.01" required value="0" disabled aria-describedby="autoImageHint"></label>
        ${[5,10].map(n=>`<button type="button" class="ng-btn" data-image-calls="${n}"></button>`).join('')}
      </div>
      <p id="autoImageHint" aria-live="polite"></p>
    </section>
    <label class="auto-review"><input type="checkbox" name="confirmEachStage">
      ${tr('本次任务每阶段确认','Confirm each stage for this task')}</label>
    <p class="auto-hint"></p>
    <p>${tr('生图预算独立，不改变主控、制作和审核渠道。上限仅约束应用可计量的费用，订阅和积分另计。','The image budget is separate. Master, Worker and review routes stay unchanged. Limits apply to metered costs only. Subscriptions and credits are separate.')}</p>
    <footer><span role="status"></span><button type="submit" class="ng-btn primary">${tr('开始全自动建模','Start automatic build')}</button></footer>
  </form>`;
  const $=key=>dialog.querySelector(key);
  const form=$('form'), submit=$('[type=submit]'), status=$('[role=status]');
  const {deliveryMode,confirmEachStage:review,continuous,tokenBudgetCheck,imageApiAuthorized:authorize,imageUsd}=form.elements;
  deliveryMode.value=projectSettings(nodeGraph).deliveryMode ?? defaultDeliveryMode;
  const presets=dialog.querySelectorAll('[data-image-calls]');
  const urls=[],refresh=[];
  const fields={};
  const failed=new Set();
  let saving=false,imageSummary,maxCostMicros;
  const availableCalls=limit=>Math.floor(Math.min(limit,maxCostMicros ?? limit)/imageAttemptMicros);
  function imageValues() {
    const enabled=authorize.checked && !authorize.disabled;
    return {imageApiAuthorized:enabled,imageUsd:enabled?imageUsd.valueAsNumber:0};
  }
  function updateImageBudget() {
    authorize.disabled=review.disabled || imageSummary?.hasApi===false;
    const values=imageValues(),micros=imageBudgetMicros(values);
    $('.auto-image-amount').hidden=imageUsd.disabled=!values.imageApiAuthorized;
    for (const btn of presets) {
      const limit=Number(btn.dataset.imageCalls)*imageAttemptMicros,count=availableCalls(limit);
      btn.textContent=dollars(limit)+' · '+tr(`最多可用 ${count} 次`,`Up to ${count} ${count===1?'call':'calls'}`);
    }
    const apiFirst=imageSummary?.first==='api';
    $('[data-image-route]').textContent=apiFirst ? tr('生图首选 API','API first for images')+
      (imageSummary.model?' · '+imageSummary.model:'') :
      imageSummary?.first==='cli' ? tr('生图首选 CLI','CLI first for images') : '';
    const hints=[];
    if (review.disabled) hints.push(tr('正在读取生图顺序…','Loading image order…'));
    else if (authorize.disabled) hints.push(imageSummary.hasCli ?
      tr('当前仅配置了 CLI 生图。可在生图设置中添加 API。','Only CLI image generation is configured. Add an API in image settings.') :
      tr('尚未配置生图渠道。请先检查生图设置。','No image route configured. Check image settings.'));
    else {
      hints.push(tr(`每次 API 请求预留 ${perImage}，重试也计入。部件四视图一次请求生成一张 2×2 联图。拆图失败时不会自动逐面请求。`,`Each image API attempt reserves ${perImage}, including retries. One request generates a 2×2 part sheet. A failed split does not trigger separate requests for individual views.`));
      const fallback=imageSummary?.hasCli===false ?
        tr('未配置 CLI 生图，额度不足时无法继续生图。','Without an image CLI, generation stops when the budget runs out.') :
        tr('余额不足时改用已配置的 CLI。','If funds run low, generation falls back to a configured CLI.');
      if (!values.imageApiAuthorized) hints.push(imageSummary?.hasCli===false ?
        tr('未授权 API，且未配置 CLI，当前无法生图。','With the API off and no CLI configured, image generation is unavailable.') :
        tr('未授权，本次跳过 API，只用 CLI 生图。','API access is off. This task will use only CLI image generation.'));
      else {
        if (micros===null) hints.push(tr('请填写生图上限或选择上方金额。','Enter an image limit or choose a preset above.'));
        else {
          const cap=Math.min(micros,maxCostMicros ?? micros);
          const count=availableCalls(micros);
          if (cap<micros) hints.push(tr(`全局费用上限为 ${dollars(cap)}。`,`The global cap is ${dollars(cap)}.`));
          hints.push(tr(`按设置顺序生图，最多可预留 ${count} 次 API 请求。`,`Saved image order applies, with up to ${count} API ${count===1?'attempt':'attempts'}.`));
        }
        hints.push(fallback);
      }
    }
    $('#autoImageHint').textContent=hints.join(' ');
    $('.auto-image-budget').classList.toggle('warn',apiFirst && (!micros || maxCostMicros!=null && maxCostMicros<imageAttemptMicros) || imageSummary?.first===null);
    if (micros===null) return tr(`生图上限至少为 ${perImage}，最多两位小数。`,`Set an image limit of at least ${perImage} with up to two decimals.`);
    if (Math.round(fields.usd.valueAsNumber*1e6)+micros>1e12)
      return tr('两项费用上限合计不能超过 100 万美元。','Combined limits cannot exceed $1,000,000.');
    return '';
  }
  function updateStatus() {
    const {project,files}=get();
    const required=sourceNode(project.nodeGraph)?.data?.image?.path;
    const invalid=updateImageBudget();
    submit.disabled=review.disabled || saving || pending() || failed.size>0 || !required || !files.has(required) || !!invalid;
    status.textContent=saving?tr('正在保存图片…','Saving image…'):
      failed.has('source_image')?tr('主图保存失败，请重新选择','Main reference not saved. Choose it again.'):
      failed.has('mask_ref')?tr('遮罩保存失败，请重新选择或移除遮罩','Mask not saved. Choose it again or remove it.'):
      invalid || (submit.disabled?tr('请先添加主图','Add the main image to begin'):tr('新任务 · 可随时暂停','New task · Pause anytime'));
  }
  function sync() {
    for(const url of urls.splice(0)) URL.revokeObjectURL(url);
    const {project,files}=get();
    if(project.id!==projectId){ dialog.close(); return; }
    const graph=project.nodeGraph;
    for (const update of refresh) update(graph,files);
    updateStatus();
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
    ['usd',tr('生图以外的费用上限 (USD)','Non-image costs (USD)'),0,1000000,0.01],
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
    const clay=deliveryMode.value==='assembled_clay';
    fields.tripo.disabled=clay;
    if (clay) fields.tripo.value='0';
    const tokenStatus=$('[data-token-status]');
    tokenStatus.textContent=tokenBudgetCheck.checked
      ?tr('CLI 单任务 Token 预算检测已开启','CLI per-job token budget check on')
      :tr('CLI 单任务 Token 预算检测已关闭','CLI per-job token budget check off');
    tokenStatus.className=tokenBudgetCheck.checked?'':'agy-tele-pill warn modeling';
    for (const field of [fields.jobs,fields.minutes]) {
      field.disabled=continuous.checked;
      field.parentElement.hidden=continuous.checked;
    }
    submit.textContent=review.checked?tr('开始分阶段建模','Start staged build'):tr('开始全自动建模','Start automatic build');
    const mode=continuous.checked?tr('费用和 Tripo 调用上限仍然有效。','Spending and Tripo call limits still apply.'):
      tr('视图返修仍计入任务的总作业次数和运行时间。','View repairs count toward the task’s total jobs and active time.');
    $('[data-route]').textContent=clay ? clayDeliveryHint() : fields.tripo.valueAsNumber>0?
      tr('允许按工程路线将模型或图片提交给 Tripo，可能消耗积分。','Project routes may send images or models to Tripo and use credits.'):
      tr('Tripo 为 0，所有部件使用本地 Blender 建模和上色。','With Tripo set to 0, Blender models and colors every part locally.');
    const progress=review.checked?tr('确认拆件方案后开工，每个阶段通过审核后等你确认。','Approve the plan and each reviewed stage before continuing.'):
      tr('部件视图受阻时，其他独立部件可以继续。整体验收通过后保存成品。','If one part’s views are blocked, independent parts can continue. The result is saved after final approval.');
    $('.auto-hint').textContent=[mode,progress].join(' ');
  }
  deliveryMode.onchange=review.onchange=continuous.onchange=tokenBudgetCheck.onchange=updateHint;
  fields.tripo.oninput=updateHint;updateHint();
  authorize.onchange=imageUsd.oninput=fields.usd.oninput=updateStatus;
  for (const btn of presets) btn.onclick=()=>{
    if (imageUsd.disabled) return;
    imageUsd.value=(Number(btn.dataset.imageCalls)*imageAttemptMicros/1e6).toFixed(2);
    updateStatus();
  };
  $('[data-close]').onclick=()=>dialog.close();
  $('[data-setup]').onclick=()=>{dialog.close();settings();};
  form.onsubmit=async e=>{
    e.preventDefault();
    if(submit.disabled||pending()||get().project.id!==projectId) return;
    const values=Object.fromEntries(Object.entries(fields).map(([k,v])=>[k,v.disabled?productionDefaults[k]:v.valueAsNumber]));
    Object.assign(values,imageValues(),{deliveryMode:deliveryMode.value});
    if (values.deliveryMode==='assembled_clay') values.tripo=0;
    if(!productionBudget(values))return;
    const brief=form.elements.brief.value.trim();
    const message=values.deliveryMode==='assembled_clay'
      ? tr('按建模配置、主图和可选拆件遮罩在本地 Blender 完成全部部件的白模，核对镜像、装配并通过终审后交付。跳过上色和材质，不使用 Tripo。',
           'Use local Blender to build all clay parts from the modeling settings, main reference and optional part mask. Verify mirrors, assemble and deliver after final review. Skip coloring, materials and Tripo.')
      : tr('按建模配置、主图及可选拆件遮罩完成全部部件的 3D 建模、上色和材质，装配并审核交付。','Build, color, texture, assemble and review all parts using the modeling settings, main reference and optional part mask.');
    submit.disabled=true;
    dialog.close();
    await start({userMessage:[message,brief].filter(Boolean).join('\n'),blenderAgent:true,forceNewSession:true,
      autoProduction:{projectId,...values,continuous:continuous.checked,confirmEachStage:review.checked,
        ...(!tokenBudgetCheck.checked && {tokenBudgetCheck:false})}});
  };
  dialog.onclose=()=>{for (const url of urls) URL.revokeObjectURL(url);dialog.remove();};
  document.body.append(dialog);
  review.disabled=!!loadOptions;
  dialog.showModal();sync();
  if (loadOptions) loadOptions().then(options=>{
    if(!dialog.open) return;
    review.checked=options.confirmEachStage;
    ({imageSummary,maxCostMicros}=options);
    review.disabled=false;
    updateHint();sync();
  }).catch(error=>{
    if (!dialog.open) return;
    dialog.close();
    toast(error.message);
  });
}
