// Real workbench, local synthetic CLI files, real Blender health check. No model calls.
import {createRequire} from 'node:module';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

const chrome = process.env.MORPHOGEM_TEST_CHROME;
if (!chrome) throw Error('Set MORPHOGEM_TEST_CHROME to the browser executable');
const {launch} = createRequire(new URL('../tripo_mcp/package.json',import.meta.url))('puppeteer-core');
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mg-config-bench-'));
const agy = path.join(tmp,'mock-agy.mjs');
const settings = path.join(tmp,'settings.json');
const env = {PATH:[path.dirname(process.execPath),process.env.SystemRoot && path.join(process.env.SystemRoot,'System32')].filter(Boolean).join(path.delimiter),
  MORPHOGEM_USERDATA_DIR:tmp, MORPHOGEM_SETTINGS_FILE:settings, MORPHOGEM_MODS_DIR:path.join(tmp,'Mods'),
  MORPHOGEM_AGY_CLI:agy, USERPROFILE:tmp, HOME:tmp, CODEX_HOME:tmp, LOCALAPPDATA:tmp, APPDATA:tmp, TEMP:tmp, TMP:tmp};
for (const key of ['BLENDER','SystemRoot','SystemDrive','WINDIR','COMSPEC','PATHEXT','ProgramFiles','ProgramFiles(x86)']) {
  if (process.env[key]) env[key] = process.env[key];
}
let server, browser;
try {
  browser = await launch({executablePath:chrome,headless:true,userDataDir:path.join(tmp,'chrome'),defaultViewport:{width:1360,height:850}});
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env,env);
  await fs.writeFile(agy, "if(process.argv[2]==='models') console.log('demo');");
  const profiles = {};
  for (const id of ['codex','claude']) {
    const file = path.join(tmp,id+'.mjs');
    await fs.writeFile(file,'//');
    await fs.truncate(file,64*1024*1024);
    profiles[id] = {path:file,model:'demo'};
  }
  await fs.writeFile(path.join(tmp,'agent-cli.json'),JSON.stringify({activeCli:'antigravity',profiles}));
  const {startMorphoGemServer} = await import('../server.mjs');
  const app = await startMorphoGemServer({port:0, sessionOptions:{directory:path.join(tmp,'Projects'),stateFile:path.join(tmp,'session.json')}});
  server = app.server;
  const page = await browser.newPage();
  await page.goto(app.url);
  await page.waitForFunction(()=>!document.body.inert && document.querySelector('#agyDrawerStatusPill')?.textContent.includes('Antigravity'));
  await page.click('#openSettingsBtn');
  await page.waitForSelector('#openAiConfigBtn',{visible:true});
  const results = await page.evaluate(async()=>{
    const timings = [];
    const request = window.fetch;
    let requests;
    window.fetch = async (url,opts)=>{
      if (url !== '/api/ai-config') return request(url,opts);
      const info = {action:JSON.parse(opts.body).action};
      requests.push(info);
      const t = performance.now();
      const r = await request(url,opts);
      info.ms = Math.round(performance.now()-t);
      if (!r.ok) throw Error(info.action+' HTTP '+r.status);
      return r;
    };
    const wait = async ready=>{
      const start = performance.now();
      while (!ready()) {
        if (performance.now()-start>60000) throw Error('UI timeout');
        await new Promise(requestAnimationFrame);
      }
    };
    for (let i=0;i<3;i++) {
      requests = [];
      const row = {requests};
      const click = async (name,selector,field)=>{
        const start = performance.now();
        document.querySelector(selector).click();
        await wait(()=>document.querySelector('.ai-config .aic-editor '+field) && !document.querySelector('.ai-config .aic-body').inert);
        await new Promise(requestAnimationFrame);
        row[name] = Math.round(performance.now()-start);
      };
      const tab = '.ai-config > .aic-row > button';
      await click('openMs','#openAiConfigBtn','#aic-master-models');
      await click('apiMs',tab+':nth-child(2)','#aic-models');
      await click('cliMs',tab+':nth-child(3)','#aic-profile-models');
      await click('routesMs',tab+':first-child','#aic-master-models');
      await wait(()=>requests.some(r=>r.action==='production-health' && r.ms!=null));
      await wait(()=>document.querySelector('.aic-health-box .aic-probe-badges .aic-pill'));
      document.querySelector('dialog.ai-config').close();
      await wait(()=>!document.querySelector('dialog.ai-config'));
      timings.push(row);
    }
    return timings;
  });
  console.log(JSON.stringify({browser:await browser.version(),results},null,2));
} finally {
  await browser?.close();
  server?.close();
  server?.closeAllConnections();
  await fs.rm(tmp,{recursive:true,force:true,maxRetries:5});
}
