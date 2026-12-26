import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import {createRequire} from 'node:module';
import {setTimeout as wait} from 'node:timers/promises';
import {unzip} from '../public/mgem-project.mjs';

const chrome=process.env.MORPHOGEM_TEST_CHROME;
const plan={
  bones:[
    {name:'body',parent:'root',x:335,y:245},
    {name:'tail',parent:'body',x:230,y:245},
    {name:'tip',parent:'tail',x:166,y:247},
    {name:'fin',parent:'body',x:333,y:269},
    {name:'lure',parent:'body',x:360,y:160},
  ],
  bindings:[{bone:'tail',bend:'tip'},{bone:'body'},{bone:'fin'},{bone:'lure'}],
  animations:[{name:'swim',tracks:[
    {bone:'body',keys:[[0,0,0,0],[.5,2,4,8],[1,0,0,0],[1.5,-2,-4,-8],[2,0,0,0]]},
    {bone:'tail',keys:[[0,0],[.5,12],[1,0],[1.5,-12],[2,0]]},
    {bone:'tip',keys:[[0,-11],[.25,0],[.75,17],[1.25,0],[1.75,-17],[2,-11]]},
    {bone:'fin',keys:[[0,-7],[.5,26],[1,-7],[1.5,26],[2,-7]]},
    {bone:'lure',keys:[[0,5],[.5,0],[1,-5],[1.5,0],[2,5]]},
  ]},{name:'pulse',tracks:[
    {bone:'body',keys:[[0,0,0,0,1,1],[.5,0,0,0,1.05,.96],[1,0,0,0,1,1]]},
  ]}],
};

test('Spine workshop uses one confirmed local Master call, protects directory changes and previews the ZIP',
  {skip:!chrome,timeout:90000},async t=>{
    const {launch}=createRequire(new URL('../tripo_mcp/package.json', import.meta.url))('puppeteer-core');
    const dir=await fs.mkdtemp(path.join(os.tmpdir(),'mg-spine-ui-'));
    let app,browser;
    const calls=[],errors=[],dialogs=[],gate=Promise.withResolvers();
    const provider=http.createServer(async(req,res)=>{
      if (req.url!=='/v1/chat/completions') return res.writeHead(404).end();
      const chunks=[];
      for await (const c of req) chunks.push(c);
      calls.push(Buffer.concat(chunks).toString());
      await gate.promise;
      res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({
        choices:[{finish_reason:'stop',message:{content:JSON.stringify(plan)}}]
      }));
    });
    const env={
      MORPHOGEM_SETTINGS_FILE:path.join(dir,'settings.json'),MORPHOGEM_USERDATA_DIR:dir,
      MORPHOGEM_MODS_DIR:path.join(dir,'Mods'),MORPHOGEM_AGY_CLI:path.join(dir,'mock.mjs'),
      CODEX_HOME:dir,HOME:dir,USERPROFILE:dir,APPDATA:dir,LOCALAPPDATA:dir,
    };
    const before={...process.env};
    t.after(async()=>{
      gate.resolve();
      await browser?.close();
      for (const host of [app?.server,provider]) {
        host?.close();
        host?.closeAllConnections();
      }
      for (const k of Object.keys(env)) {
        if (before[k]==null) delete process.env[k];
        else process.env[k]=before[k];
      }
      await fs.rm(dir,{recursive:true,force:true,maxRetries:5});
    });
    browser=await launch({executablePath:chrome,headless:true,userDataDir:path.join(dir,'chrome'),
      defaultViewport:{width:1366,height:820}});
    await new Promise(resolve=>provider.listen(0,'127.0.0.1',resolve));
    Object.assign(process.env,env);
    await fs.writeFile(env.MORPHOGEM_AGY_CLI,"console.log('mock');");
    const {startMorphoGemServer}=await import('../server.mjs');
    const {aiKeys}=await import('../server/server-ai-keys.mjs');
    const {trackConfig}=await import('../server/server-agent-config.mjs');
    await aiKeys('save',{id:'test_spine',name:'Local Spine',protocol:'ollama',model:'local-demo',
      baseUrl:'http://127.0.0.1:'+provider.address().port+'/v1',makeActive:true});
    await trackConfig({op:'save',masterRoute:{track:'api',id:'test_spine'},maxCostMicros:0,confirmEachStage:true});
    app=await startMorphoGemServer({port:0,sessionOptions:{
      directory:path.join(dir,'Projects'),stateFile:path.join(dir,'session.json'),
    }});
    const downloadPath=path.join(dir,'downloads');
    await fs.mkdir(downloadPath);
    const context=await browser.createBrowserContext({downloadBehavior:{policy:'allow',downloadPath}});
    const page=await context.newPage();
    page.on('pageerror',e=>errors.push(e.message));
    page.on('dialog',d=>{dialogs.push(d.message());void d.accept();});
    await page.goto(app.url);
    const enter='[data-ws-mode=spine]';
    await page.waitForFunction(()=>!document.body.inert && !!document.querySelector('[data-ws-mode=spine]'));
    const {id}=app.sessionMgr.getState().active;
    const base=app.url+'/api/workshop/jobs';
    const query='?projectId='+id;
    const noConsent=await fetch(base+query+'&kind=spine&name=test.json',{method:'POST',body:'{}'});
    assert.equal(noConsent.status,403);
    await page.click(enter);
    await page.click('#workshopLibrary section:first-child button:nth-of-type(2)');
    await page.waitForSelector('.mgw-spine-name');
    assert.deepEqual(await page.$$eval('.mgw-spine-name',nodes=>nodes.map(n=>n.title)),['tail','body','fin','lure']);
    const submitted=page.waitForResponse(r=>r.url().startsWith(base+'?') && r.request().method()==='POST');
    await page.click('#workshopLibrary section:nth-child(2) button');
    const response=await submitted;
    assert.equal(response.status(),202);
    const {job}=await response.json();
    assert.equal(dialogs.length,1);
    assert.throws(()=>app.reserveDirectoryChange(),{statusCode:409});
    gate.resolve();
    const preview='.mgw-tasks article button.primary';
    await page.waitForSelector(preview,{visible:true,timeout:12000});
    assert.equal(calls.length,1);
    assert.match(calls[0],/tail.*body.*fin.*lure/);
    assert.doesNotMatch(calls[0],/iVBORw0KGgo|data:image|image_url|"tools":/);
    const res=await fetch(base+'/'+job.id+'/result'+query);
    assert.equal(res.headers.get('content-type'),'application/zip');
    const zip=new Uint8Array(await res.arrayBuffer());
    const files=await unzip(zip);
    assert.equal(Object.keys(files).length,5);
    const skeleton=JSON.parse(new TextDecoder().decode(files['skeleton.json']));
    assert.equal(skeleton.skeleton.spine,'3.8.75');
    assert.equal(skeleton.skins[0].attachments.part_01.part_01.type,'mesh');
    await page.click('.mgw-tasks article button:last-child');
    let downloaded;
    for (let i=0;i<100 && !downloaded;i++) {
      downloaded=(await fs.readdir(downloadPath)).find(name=>name.endsWith('-spine.zip'));
      if (!downloaded) await wait(50);
    }
    assert.ok(downloaded);
    assert.deepEqual(await fs.readFile(path.join(downloadPath,downloaded)),Buffer.from(zip));
    await page.click(preview);
    const panel='.mgw-spine-preview';
    await page.waitForFunction(()=>Number(document.querySelector('.mgw-spine-preview input[type=range]')?.value)>0);
    await page.click(panel+' button');
    await page.click(panel+' input[type=checkbox]');
    const frame=()=>page.$eval('.mgw-spine-preview canvas',c=>c.toDataURL());
    const a=await frame();
    await page.click(panel+' input[type=range]');
    assert.ok((await frame())!==a);
    await page.select(panel+' select',await page.$eval(panel+' option:nth-child(2)',o=>o.value));
    await page.click('[data-ws-mode=motion]');
    await page.click(enter);
    assert.equal(await page.$(panel),null);
    assert.equal((await page.$$('.mgw-spine-name')).length,4);
    assert.deepEqual(errors,[]);
  });
