import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {readFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const chrome = process.env.MORPHOGEM_TEST_CHROME;
test('Agent settings and source picker edit the project in place',{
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
    '--dump-dom','--virtual-time-budget=3500',`http://127.0.0.1:${server.address().port}`],{timeout:25000});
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
  async function upload(name) {
    const bytes=Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='),c=>c.charCodeAt(0));
    const dt=new DataTransfer();
    dt.items.add(new File([bytes],name,{type:'image/png'}));
    picker.files=dt.files;
    const saving=picker.onchange();
    const submission=new Event('submit',{cancelable:true});
    q('#agyFollowupForm').dispatchEvent(submission);
    check(submission.defaultPrevented,'prevent submitting before reference save');
    await saving;
    await tick();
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
}
