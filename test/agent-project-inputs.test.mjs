import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {readFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const chrome = process.env.MORPHOGEM_TEST_CHROME;
test('Agent settings, source and optional part mask pickers edit the project in place',{
  skip:!chrome && 'Set MORPHOGEM_TEST_CHROME to a Chromium executable'
},async t => {
  const server = createServer((req,res)=>{
    if (req.url === '/') return res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'}).end(`<script type="importmap">{"imports":{"three":"./vendor/three.module.js"}}</script>
      <div id="blFileCanvasSlot"></div><div id="blEditCanvasSlot"></div>
      <script type="module">(${exercise})().then(()=>document.body.textContent='INPUTS_OK',e=>document.body.textContent=e.stack)</script>`);
    if (!/^\/(vendor\/)?[\w.-]+\.(m?js|css)$/.test(req.url)) return res.writeHead(404).end();
    res.setHeader('Content-Type',req.url.endsWith('css') ? 'text/css' : 'text/javascript');
    res.end(readFileSync(new URL('../public'+req.url,import.meta.url)));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  const dir = mkdtempSync(join(tmpdir(),'mg-agent-inputs-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:4}));
  const {stdout} = await promisify(execFile)(chrome,['--headless','--disable-gpu','--no-first-run',`--user-data-dir=${dir}`,
    '--dump-dom','--virtual-time-budget=7000',`http://127.0.0.1:${server.address().port}`],{timeout:25000});
  assert.match(stdout.match(/<body[^>]*>([\s\S]*?)<\/body>/)?.[1]?.slice(0,600) || '',/^INPUTS_OK$/);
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
  const field = parts();
  field.value='6';
  field.dispatchEvent(new Event('change'));
  await tick();
  check(nodes('agent_settings').length===1 && nodes('agent_settings')[0].params.parts===6 && changes>0,'saved settings');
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
  check(parts().disabled && topo().disabled,'busy');
  running=false;
  await canvas.refreshAgentFlow();
  setLocale('en');
  check(parts().value==='6' && parts().placeholder==='Auto' && choose.textContent==='Choose reference','switch language');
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
  check(saved.files.has(image.path) && savedSettings.parts===8 && savedSettings.topology==='quad','archive roundtrip');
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
  const openDialog=()=>showProductionDialog({get:()=>({project,files}),saveInput:canvas.saveAgentInput,
    pending:canvas.agentInputPending,start:options=>starts.push(options),toast:m=>messages.push(m)});
  openDialog();
  const form=q('#autoProductionDialog form'),submit=form.querySelector('[type=submit]');
  const [refUpload,maskUpload]=form.querySelectorAll('[type=file]');
  const {jobs,minutes,usd,tripo,brief,confirmEachStage,continuous}=form.elements;
  check(!confirmEachStage.checked && submit.disabled && jobs.value==='256' && minutes.value==='180' && usd.value==='0' && tripo.value==='0',
    'automatic defaults and required main reference');
  check(continuous.checked && jobs.disabled && minutes.disabled && !jobs.offsetWidth && !minutes.offsetWidth &&
    !usd.disabled && !tripo.disabled && form.querySelector('.auto-hint').textContent.includes('Independent review'),
    'continuous builds keep spending controls and independent review');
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
    run.autoProduction.usd===3.25 && run.autoProduction.tripo===6 && !q('#autoProductionDialog[open]'),
    'launch one fresh task with project-bound limits and the mask legend');
  // Headless virtual time may defer the dialog's close event until after
  // the DOM dump. Detach the closed fixture before testing a fresh dialog.
  q('#autoProductionDialog:not([open])')?.remove();
  setLocale('zh-CN');
  openDialog();
  const second=q('#autoProductionDialog form');
  check(second.elements.continuous.checked && second.textContent.includes('不限制作次数和运行时间') &&
    second.querySelector('.auto-hint').textContent.includes('仍需独立审核'),'new builds default to continuous mode');
  second.elements.continuous.click();
  second.elements.jobs.value='';
  second.elements.minutes.value='90';
  second.elements.continuous.click();
  second.elements.usd.value='1.5';
  second.elements.tripo.value='2';
  second.querySelector('[type=submit]').click();
  const next=starts[1]?.autoProduction;
  check(starts.length===2 && next?.continuous===true && next.jobs===256 && next.minutes===180 &&
    next.usd===1.5 && next.tripo===2 && !next.confirmEachStage,'send default placeholders and retain the selected spending limits');
}
