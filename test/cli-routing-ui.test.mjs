import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createRequire} from 'node:module';
import {startMorphoGemServer} from '../server.mjs';
import {cliConfig} from '../server/server-agent-config.mjs';

const chrome = process.env.MORPHOGEM_TEST_CHROME;
test('CLI settings: discover, select, reorder, persist and reopen both roles', {skip:!chrome}, async t=>{
  const {launch} = createRequire(new URL('../tripo_mcp/package.json',import.meta.url))('puppeteer-core');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'mg-route-ui-'));
  const agy = path.join(dir,'mock-agy.mjs');
  const codex = path.join(dir,'mock-codex.mjs');
  const before = {...process.env};
  Object.assign(process.env,{MORPHOGEM_SETTINGS_FILE:path.join(dir,'settings.json'),MORPHOGEM_USERDATA_DIR:dir,MORPHOGEM_AGY_CLI:agy});
  t.after(async()=>{
    for (const k of ['MORPHOGEM_SETTINGS_FILE','MORPHOGEM_USERDATA_DIR','MORPHOGEM_AGY_CLI']) {
      if (before[k]===undefined) delete process.env[k]; else process.env[k]=before[k];
    }
    await fs.rm(dir,{recursive:true,force:true,maxRetries:5});
  });
  await fs.writeFile(agy,`if (process.argv[2]==='models') console.log('worker-one\\tWorker One');`);
  await fs.writeFile(codex,`import {createInterface} from 'node:readline';
    for await (const line of createInterface({input:process.stdin})) {
      const {method,id}=JSON.parse(line);
      if (id) console.log(JSON.stringify({id,result:method==='initialize'?{}:{data:[{id:'planner-two'}]}}));
    }`);
  await cliConfig('cli-save',{id:'codex',path:codex,activate:false},async()=>agy);
  const {server,url} = await startMorphoGemServer({port:0,sessionOptions:{directory:dir,stateFile:path.join(dir,'session.json')}});
  t.after(()=>server.close());
  const browser = await launch({executablePath:chrome,headless:true,defaultViewport:{width:1280,height:820}});
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(10000);
    await page.goto(url);
    await page.waitForFunction(()=>!!document.querySelector('#openAiConfigBtn').onclick);
    await page.click('#openSettingsBtn');
    await page.click('#openAiConfigBtn');
    const form='.ai-config .aic-editor';
    const master=`${form} > .aic-pair:first-child`;
    const worker=`${form} > .aic-pair:nth-child(2)`;
    const add=`${form} > div:not([class]) > select`;
    // Initial route rendering also waits for the local Blender production health check.
    await page.waitForSelector(add,{timeout:60000});
    for (const [row,id,key,model] of [[master,'codex','master','planner-two'],[worker,'antigravity','worker','worker-one']]) {
      await page.select(`${row} > label select`,id);
      await page.click(`${row} button`);
      await page.waitForSelector(`#aic-${key}-models option[value="${model}"]`);
      await page.select(`#aic-${key}-models`,model);
    }
    await page.select(add,'cli:codex');
    await page.select(add,'cli:antigravity');
    await page.click(`${form} > div:not([class]) .aic-row:nth-child(2) button`);
    await page.click(`${form} .primary`);
    await page.waitForFunction(()=>/已保存|Saved/.test(document.querySelector('.ai-config .aic-status').textContent));
    await page.click('.ai-config .dialog-top button');
    await page.click('#openAiConfigBtn');
    await page.waitForSelector(add);
    assert.deepEqual(await page.$$eval(`${form} input`,els=>els.map(e=>e.value)),['planner-two','worker-one']);
    const saved=JSON.parse(await fs.readFile(path.join(dir,'agent-cli.json'),'utf8'));
    await page.reload();
    await page.waitForFunction(()=>document.querySelector('#agyDrawerStatusPill')?.textContent.includes('planner-two'));
    assert.equal(await page.$eval('#agyModelBar',el=>el.hidden),true);
    assert.deepEqual(saved.images,['cli:antigravity','cli:codex']);
    assert.deepEqual(saved.routes,{master:{id:'codex',model:'planner-two'},worker:{id:'antigravity',model:'worker-one'}});
  } finally { await browser.close(); }
});
