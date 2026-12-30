import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {imageRouteSummary} from '../server/server-agent-config.mjs';
import {readProductionOptions} from '../public/ai-config.mjs';

test('production options show image priority without exposing profiles or silently changing stage confirmation',async t=>{
  const provider={id:'test',enabled:true,configured:true,capability:'image',protocol:'openai_image',baseUrl:'https://image.invalid',model:'test'};
  const providers=[{...provider,id:'disabled',enabled:false},{...provider,id:'insecure',baseUrl:'http://image.invalid'},provider];
  const summary=images=>imageRouteSummary(images,providers);
  assert.deepEqual(summary(null),{first:'api',hasApi:true,hasCli:false,model:'test'});
  assert.deepEqual(summary(['api:disabled','cli:codex','api:insecure']),{first:'cli',hasApi:false,hasCli:true});
  assert.deepEqual(summary(['cli:antigravity','api:test']),{first:'cli',hasApi:true,hasCli:true});
  assert.deepEqual(summary(['api:removed']),{first:null,hasApi:false,hasCli:false});
  const imageSummary=summary(['api:test','cli:antigravity']);
  assert.deepEqual(imageSummary,{first:'api',hasApi:true,hasCli:true,model:'test'});
  const request=t.mock.method(globalThis,'fetch',async (url,options)=>{
    assert.equal(url,'/api/ai-config');
    assert.deepEqual(JSON.parse(options.body),{action:'track-config',op:'get',imageSummary:true});
    return Response.json({ok:true,imageSummary,confirmEachStage:true,maxCostMicros:0,masterRoute:{track:'cli',id:'codex'}});
  });
  assert.deepEqual(await readProductionOptions(),{confirmEachStage:true,imageSummary,maxCostMicros:0});
  request.mock.mockImplementation(async()=>Response.json({ok:true}));
  await assert.rejects(readProductionOptions(),/生图顺序|image order/);
});

const chrome = process.env.MORPHOGEM_TEST_CHROME;
test('Agent settings, source and optional part mask pickers edit the project in place',{
  skip:!chrome && 'Set MORPHOGEM_TEST_CHROME to a Chromium executable'
},async t => {
  const server = createServer((req,res)=>{
    if (req.url === '/') return res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'}).end(`<script type="importmap">{"imports":{"three":"./vendor/three.module.js"}}</script>
      <div id="blFileCanvasSlot"></div><div id="blEditCanvasSlot"></div>`);
    if (!/^\/(vendor\/)?[\w.-]+\.(m?js|css)$/.test(req.url)) return res.writeHead(404).end();
    res.setHeader('Content-Type',req.url.endsWith('css') ? 'text/css' : 'text/javascript');
    res.end(readFileSync(new URL('../public'+req.url,import.meta.url)));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  // Virtual time can expire while Chrome is still decoding an image or
  // packing the project. Wait for the actual assertions and surface errors.
  const {launch}=createRequire(new URL('../tripo_mcp/package.json',import.meta.url))('puppeteer-core');
  const browser=await launch({executablePath:chrome,headless:true,protocolTimeout:30000});
  t.after(()=>browser.close());
  const page=await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await page.evaluate(exercise);
});

async function exercise() {
  const {initNodeCanvas} = await import('./node-canvas.mjs');
  const {createNewProject,packProject,unpackProject} = await import('./mgem-project.mjs');
  const {setLocale} = await import('./i18n.mjs');
  const check = (ok,name) => { if (!ok) throw Error(name); };
  const q = s => document.querySelector(s);
  const tick = () => new Promise(resolve=>setTimeout(resolve,40));
  setLocale('zh-CN');
  // Exercise first-time creation. The default hybrid template already has a settings node.
  let project = createNewProject({preset:'standard_split'}), files = new Map(), changes=0, commits=0, running=false;
  const messages=[];
  const nodes = type => project.nodeGraph.nodes.filter(n=>n.type===type);
  window.fetch = async () => Response.json({projectId:project.id,key:'trace'+commits,steps:[],running});
  const canvas = initNodeCanvas({get:()=>({project,files}),toast:m=>messages.push(m),changed:()=>changes++,
    commit:async (p,f)=>{ project=p; files=f; commits++; canvas.clearBlobUrls(); canvas.render(); }});
  q('#nodeGraphWorkspace').insertAdjacentHTML('beforeend','<form id="agyFollowupForm"><input id="agyFollowupInput" value="draft"><button type="submit"></button></form>');
  await tick();
  canvas.showAgentFlow();
  q('#ngModelSettings').click(); // Before the initial trace response.
  await tick();
  const choose = q('.agent-reference [data-choose]');
  check(choose.offsetWidth && choose.textContent==='选择参考图','reference control in agent mode: '+choose.outerHTML);
  const parts = () => q('[data-af=settingsPanel] input[name=parts]');
  check(parts() && !q('#ngAgentFlow').hidden && !nodes('agent_settings').length,'open inline without mutation');
  check(q('[data-af=settingsPanel] input[name=concurrency]').value==='4' &&
    q('[data-af=settingsPanel]').textContent.includes('可同时生成的整机视图数'),'shared concurrency defaults to four');
  const field = parts();
  field.value='6';
  field.dispatchEvent(new Event('change'));
  await tick();
  check(nodes('agent_settings').length===1 && nodes('agent_settings')[0].params.parts===6 && changes>0,'saved settings');
  const setting = key => q('[data-af=settingsPanel] [name='+key+']');
  const selectMode = (select,mode) => {
    select.value=mode;
    select.dispatchEvent(new Event('change'));
  };
  const fullOnly=['hardSurfaceColoring','tripoQuality','tripoTextureSize','tripoSmartUv','tripoPbr','tripoRemoveLighting',
    'coloringThreshold','materialThreshold'];
  check(setting('deliveryMode').value==='assembled_clay' && setting('clayThreshold').value==='90' &&
    fullOnly.every(k=>setting(k).disabled && !setting(k).offsetWidth),'ordinary new builds default to assembled clay');
  selectMode(setting('deliveryMode'),'full');
  selectMode(setting('hardSurfaceColoring'),'blender');
  check(fullOnly.every(k=>!setting(k).disabled && setting(k).offsetWidth),'restore local color and material settings');
  selectMode(setting('coloringThreshold'),'75');
  selectMode(setting('deliveryMode'),'assembled_clay');
  check(nodes('agent_settings')[0].params.deliveryMode==='assembled_clay' &&
    fullOnly.every(k=>setting(k).disabled && !setting(k).offsetWidth),'disable all color settings for clay');
  selectMode(setting('deliveryMode'),'full');
  check(setting('coloringThreshold').value==='75' && !setting('coloringThreshold').disabled,'preserve full-mode scores');
  await canvas.refreshAgentFlow();
  check(field===parts(),'preserve controls across polling');
  const low = () => q('[data-af=settingsPanel] input[name=lowPoly]');
  low().click();
  q('[data-af=settingsPanel] input[name=automatic]').click();
  q('#ngModelSettings').click();
  q('#ngModelSettings').click();
  check(low().checked && q('[data-af=settingsPanel] input[name=automatic]').checked,'low-poly options survive reopening');
  low().click();
  check(!nodes('agent_settings')[0].params.automatic && !q('[data-af=settingsPanel] input[name=lowFaces]').offsetWidth,'low-poly reset');
  const topo = () => q('[data-af=settingsPanel] select[name=topology]');
  check(topo()?.value === 'auto','topology defaults to auto');
  topo().value = 'quad';
  topo().dispatchEvent(new Event('change'));
  check(nodes('agent_settings')[0].params.topology === 'quad' && q('[data-af=settingsPanel] [data-quad-hint]').textContent.includes('95%'),'switch to quad');
  topo().value = 'auto';
  topo().dispatchEvent(new Event('change'));
  check(!('topology' in nodes('agent_settings')[0].params),'switch back to auto clears topology');
  topo().value = 'quad';
  topo().dispatchEvent(new Event('change'));
  await tick(); // Drain the trace refreshes queued by the checkbox changes.
  running=true;
  await canvas.refreshAgentFlow();
  check(parts().disabled && topo().disabled && setting('deliveryMode').disabled,'busy');
  running=false;
  await canvas.refreshAgentFlow();
  setLocale('en');
  check(parts().value==='6' && parts().placeholder==='Auto' && choose.textContent==='Choose reference','switch language');
  check(q('[data-af=settingsPanel]').textContent.includes('simultaneous whole-model views'),'explain whole view concurrency in English');
  const picker=q('.agent-reference input');
  let clicks=0;
  picker.onclick=e=>{e.preventDefault(); clicks++;};
  q('[data-af=input]').click();
  choose.click();
  check(clicks===2,'both picker entry points');
  async function upload(name,target=picker) {
    const bytes=Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='),c=>c.charCodeAt(0));
    const dt=new DataTransfer();
    const file=new File([bytes],name,{type:'image/png'});
    dt.items.add(file);
    target.files=dt.files;
    const saving=target.onchange();
    check(canvas.agentInputPending() && q('[data-choose-mask]').disabled,'lock both image pickers');
    const submission=new Event('submit',{cancelable:true});
    q('#agyFollowupForm').dispatchEvent(submission);
    check(submission.defaultPrevented,'prevent submitting before reference save');
    check(await saving,'save '+name+': '+messages);
    await tick();
    return file;
  }
  await upload('first.png');
  check(commits===1 && !q('#ngAgentFlow').hidden && q('#agyFollowupInput').value==='draft','commit without losing draft: '+messages);
  check(q('[data-af=input] img') && !q('.agent-reference [data-preview]').hidden,'thumbnail');
  check(parts()?.value==='6','settings survive trace re-key');
  parts().value='8';
  parts().dispatchEvent(new Event('change'));
  q('.agent-reference [data-preview]').click();
  check(q('dialog.image-zoom')?.open,'zoom');
  q('dialog.image-zoom').close();
  choose.click();
  await upload('second.png');
  check(commits===2 && nodes('source_image').length===1,'replace without duplication');
  const saved=await unpackProject((await packProject(project,files)).bytes);
  const image=saved.project.nodeGraph.nodes.find(n=>n.type==='source_image').data.image;
  const savedSettings=saved.project.nodeGraph.nodes.find(n=>n.type==='agent_settings').params;
  check(saved.files.has(image.path) && savedSettings.parts===8 && savedSettings.topology==='quad' &&
    savedSettings.deliveryMode==='full' && savedSettings.coloringThreshold===75,'archive roundtrip');
  project=createNewProject();
  project.nodeGraph.nodes=[];
  project.nodeGraph.edges=[];
  files=new Map();
  canvas.render();
  check(!parts() && q('.agent-reference [data-preview]').hidden,'clear settings and image on project switch');
  choose.click();
  await upload('new.png');
  check(commits===3 && nodes('source_image').length===1 && !nodes('agent_settings').length,'empty graph source creation');
  canvas.showAgentFlow(false);
  check(q('#ngAgentFlow').hidden && choose.offsetWidth && !choose.disabled,
    'the unified composer keeps the reference picker available in node mode');
  const maskPicker=q('.agent-reference [data-mask-picker]');
  maskPicker.onclick=e=>{e.preventDefault(); clicks++;};
  const previous=clicks;
  canvas.chooseAgentInput('mask_ref');
  q('[data-choose-mask]').click();
  check(clicks===previous+2 && q('[data-preview-mask]').hidden,'both part mask entry points');
  const original=nodes('source_image')[0].data.image.path;
  const maskFile=await upload('parts.png',maskPicker);
  check(nodes('mask_ref').length===1 && !q('[data-preview-mask]').hidden && !q('dialog[open]'),
    'global mask saved without starting the manual split wizard');
  const roundTrip=await unpackProject((await packProject(project,files)).bytes);
  const mask=roundTrip.project.nodeGraph.nodes.find(n=>n.type==='mask_ref');
  check(roundTrip.files.has(mask.data.image.path),'mask archive roundtrip');
  check(await canvas.saveAgentInput(maskFile,'mask_ref') && nodes('mask_ref').length===1,'replace mask without duplication: '+messages);
  check(await q('[data-clear-mask]').onclick() && q('[data-preview-mask]').hidden &&
    !nodes('mask_ref')[0].data.image && nodes('source_image')[0].data.image.path===original && files.has(original),
    'remove only the mask, preserving the original file and node wiring');

  // Exercise the start dialog through the real canvas save hook, with no production service.
  const {showProductionDialog}=await import('./automatic-production.mjs');
  project=createNewProject();
  files=new Map();
  canvas.render();
  const starts=[];
  const openDialog=loadOptions=>showProductionDialog({get:()=>({project,files}),saveInput:canvas.saveAgentInput,loadOptions,
    pending:canvas.agentInputPending,start:options=>starts.push(options),toast:m=>messages.push(m)});
  function checkViewRequirements(form,locale) {
    const expected=locale==='en'?
      ['5 views (6 with the bottom view)','each non-mirrored part requires 4 views','must pass geometry checks and independent review before modeling',
       'no fixed 5-attempt limit','third report of the same issue in the same direction']:
      ['整机需 5 个视图（选 6 视图时含底视图）','每个非镜像部件需 4 个视图','通过几何检查和独立审核后才开始建模',
       '整机视图和分件四视图均取消固定 5 次上限','同一方向通过前，同一问题累计出现 3 次才暂停'];
    if (!form.elements.continuous.checked) expected.push(locale==='en'?'total jobs and active time':'总作业次数和运行时间');
    const text=form.innerText;
    for (const phrase of expected) check(text.includes(phrase),'missing view requirement: '+phrase);
  }
  openDialog();
  const form=q('#autoProductionDialog form'),submit=form.querySelector('[type=submit]');
  const [refUpload,maskUpload]=form.querySelectorAll('[type=file]');
  const {deliveryMode,jobs,minutes,usd,tripo,brief,confirmEachStage,continuous,tokenBudgetCheck}=form.elements;
  check(tokenBudgetCheck.checked && form.innerText.includes('CLI per-job token budget check on'),
    'CLI job token checks default on');
  check(!confirmEachStage.checked && submit.disabled && jobs.value==='256' && minutes.value==='180' && usd.value==='0' && tripo.value==='0',
    'automatic defaults and required main reference');
  check(deliveryMode.value==='assembled_clay' && tripo.disabled && form.innerText.includes('No coloring, materials or Tripo calls'),
    'clay is default and disables Tripo');
  selectMode(deliveryMode,'full');
  check(continuous.checked && jobs.disabled && minutes.disabled && !jobs.offsetWidth && !minutes.offsetWidth &&
    !usd.disabled && !tripo.disabled && form.querySelector('.auto-hint').textContent.includes('Spending and Tripo call limits'),
    'continuous builds keep spending controls');
  checkViewRequirements(form,'en');
  async function addFile(field,name) {
    const dt=new DataTransfer();
    dt.items.add(new File([maskFile],name,{type:'image/png'}));
    field.files=dt.files;
    field.dispatchEvent(new Event('change'));
    check(submit.disabled && canvas.agentInputPending(),'hold launch while saving '+name);
    for(let i=0; i<15 && canvas.agentInputPending(); i++) await tick();
    check(!canvas.agentInputPending(),'saved '+name);
  }
  await addFile(maskUpload,'split.png');
  check(submit.disabled && nodes('mask_ref').some(n=>n.data.image?.filename==='split.png'),'a mask alone cannot start a build');
  await addFile(refUpload,'art.png');
  check(!submit.disabled && nodes('source_image').some(n=>n.data.image?.filename==='art.png'),'a saved reference unlocks launch');
  async function invalid(field) {
    const dt=new DataTransfer();
    dt.items.add(new File(['bad'],'bad.gif',{type:'image/gif'}));
    field.files=dt.files;
    field.dispatchEvent(new Event('change'));
    await tick();
    submit.click();
    check(submit.disabled && !starts.length && form.querySelector('[role=status]').textContent.includes('not saved'),
      'rejected image must block use of stale or absent inputs');
  }
  await invalid(maskUpload);
  form.querySelector('.auto-remove:not([hidden])').click();
  await tick();
  check(!nodes('mask_ref').some(n=>n.data.image) && !submit.disabled,
    'a reference alone is sufficient after clearing the optional mask');
  await invalid(maskUpload);
  await invalid(refUpload);
  await addFile(maskUpload,'marked.png');
  check(submit.disabled,'saving a mask does not resolve a failed reference replacement');
  await addFile(refUpload,'art-new.png');
  continuous.click();
  check(!jobs.disabled && !minutes.disabled && jobs.offsetWidth && minutes.offsetWidth,'show optional limits');
  checkViewRequirements(form,'en');
  jobs.value='320';
  minutes.value='120';
  continuous.click();
  continuous.click();
  check(jobs.value==='320' && minutes.value==='120','preserve edited limits when toggled off and on');
  usd.value='3.25';
  tripo.value='6';
  confirmEachStage.click();
  brief.value='Red = visor';
  submit.click();
  const [run]=starts;
  check(starts.length===1 && run.forceNewSession && run.blenderAgent && run.autoProduction.confirmEachStage && run.userMessage.includes(brief.value) &&
    run.autoProduction.continuous===false && run.autoProduction.projectId===project.id && run.autoProduction.jobs===320 && run.autoProduction.minutes===120 &&
    run.autoProduction.deliveryMode==='full' && run.autoProduction.usd===3.25 && run.autoProduction.tripo===6 && !run.autoProduction.imageApiAuthorized &&
    run.autoProduction.imageUsd===0 && !('tokenBudgetCheck' in run.autoProduction) && !q('#autoProductionDialog[open]'),
    'launch one fresh task with project-bound limits and the mask legend');
  // Headless virtual time may defer the dialog's close event until after
  // the DOM dump. Detach the closed fixture before testing a fresh dialog.
  q('#autoProductionDialog:not([open])')?.remove();
  setLocale('zh-CN');
  const options={confirmEachStage:false,imageSummary:{first:'api',hasCli:true,hasApi:true,model:'gemini-nano-banana-3'}};
  openDialog(async()=>options);
  const second=q('#autoProductionDialog form');
  check(second.querySelector('[type=submit]').disabled,'wait for the image order');
  await tick();
  const {imageApiAuthorized,imageUsd}=second.elements;
  check(second.elements.deliveryMode.value==='assembled_clay' && second.elements.tripo.disabled &&
    second.innerText.includes('跳过上色和材质'),'automatic full override did not change the project');
  const hint=()=>second.querySelector('#autoImageHint').textContent;
  const launch=second.querySelector('[type=submit]');
  check(!imageApiAuthorized.checked && imageUsd.disabled && imageUsd.value==='0' &&
    second.textContent.includes('生图首选 API · gemini-nano-banana-3') && hint().includes('跳过 API') && hint().includes('$0.50'),
    'API-first order is visible but is not a spending authorization');
  imageApiAuthorized.click();
  check(!imageUsd.disabled && launch.disabled,'require a separate positive image allowance');
  check(second.querySelector('[data-image-calls="5"]').textContent.includes('最多可用 5 次') &&
    hint().includes('一次请求生成一张 2×2 联图'),'image allowance counts attempts, including a single request for a part sheet');
  imageUsd.value='0.49';
  imageUsd.dispatchEvent(new Event('input'));
  check(launch.disabled,'a partial image reservation cannot authorize image API');
  second.querySelector('[data-image-calls="10"]').click();
  check(!launch.disabled && imageUsd.valueAsNumber===5 && hint().includes('10 次') && hint().includes('CLI'),'ten-call shortcut');
  second.querySelector('[data-image-calls="5"]').click();
  check(imageUsd.valueAsNumber===2.5 && hint().includes('5 次') && second.elements.usd.value==='0','five-call shortcut only affects images');
  check(second.elements.continuous.checked && second.textContent.includes('不限制作次数和运行时间') &&
    second.querySelector('.auto-hint').textContent.includes('费用和 Tripo 调用上限仍然有效'),'new builds default to continuous mode');
  checkViewRequirements(second,'zh-CN');
  second.elements.tokenBudgetCheck.click();
  check(second.innerText.includes('CLI 单任务 Token 预算检测已关闭') && second.innerText.includes('实际用量照常记录') &&
    second.querySelector('[data-token-status]').classList.contains('warn'),'show a visible opt-out without changing spending limits');
  second.elements.continuous.click();
  checkViewRequirements(second,'zh-CN');
  second.elements.jobs.value='';
  second.elements.minutes.value='90';
  second.elements.continuous.click();
  second.elements.usd.value='1.5';
  selectMode(second.elements.deliveryMode,'full');
  second.elements.tripo.value='2';
  selectMode(second.elements.deliveryMode,'assembled_clay');
  check(second.elements.tripo.value==='0' && second.elements.tripo.disabled,'drop previous Tripo allowance on switching to clay');
  second.querySelector('[type=submit]').click();
  const next=starts[1]?.autoProduction;
  check(starts.length===2 && next?.continuous===true && next.jobs===256 && next.minutes===180 &&
    next.deliveryMode==='assembled_clay' && next.usd===1.5 && next.tripo===0 && next.imageApiAuthorized && next.imageUsd===2.5 &&
    starts[1].userMessage.includes('装配并通过终审') &&
    !next.confirmEachStage && next.tokenBudgetCheck===false,'send token choice, default placeholders and separate spending limits');
  q('#autoProductionDialog:not([open])')?.remove();
  setLocale('en');
  nodes('agent_settings')[0].params.deliveryMode='full';
  openDialog(async()=>({...options,confirmEachStage:true,maxCostMicros:1000000}));
  await tick();
  const third=q('#autoProductionDialog form');
  check(third.elements.deliveryMode.value==='full' && !third.elements.tripo.disabled,'dialog inherits explicit project mode');
  selectMode(third.elements.deliveryMode,'assembled_clay');
  check(third.elements.tokenBudgetCheck.checked && !third.elements.imageApiAuthorized.checked && third.elements.confirmEachStage.checked &&
    third.textContent.includes('API first') && third.textContent.includes('only CLI'),'reset authorization, keep saved stage setting');
  third.elements.imageApiAuthorized.click();
  check(third.querySelector('[data-image-calls="5"]').textContent.includes('Up to 2 calls') &&
    third.querySelector('[data-image-calls="10"]').textContent.includes('Up to 2 calls'),'preset labels reflect the global limit');
  third.querySelector('[data-image-calls="5"]').click();
  check(third.textContent.includes('global cap is $1.00') && third.textContent.includes('2 API attempts'),'global cap limits possible reservations');
  third.elements.imageApiAuthorized.click();
  third.elements.usd.value='10';
  third.querySelector('[type=submit]').click();
  const last=starts[2]?.autoProduction;
  check(last?.deliveryMode==='assembled_clay' && last.tripo===0 && nodes('agent_settings')[0].params.deliveryMode==='full',
    'automatic clay override did not change full project settings');
  check(last?.imageApiAuthorized===false && last.imageUsd===0 && last.usd===10,'disabling image API clears the submitted allowance');
}
