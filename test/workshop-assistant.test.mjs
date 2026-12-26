import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createRequire} from 'node:module';
import {startMorphoGemServer} from '../server.mjs';
import {createNewProject,packProject} from '../public/mgem-project.mjs';

const chrome=process.env.MORPHOGEM_TEST_CHROME;
test('a busy modeling composer stays isolated when motion and expression requests overlap a tab change',
  {skip:!chrome},async t=>{
  const {launch}=createRequire(new URL('../tripo_mcp/package.json',import.meta.url))('puppeteer-core');
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'mg-workshop-ui-'));
  const original=process.env.MORPHOGEM_SETTINGS_FILE;
  const originalData=process.env.MORPHOGEM_USERDATA_DIR;
  process.env.MORPHOGEM_SETTINGS_FILE=path.join(dir,'settings.json');
  process.env.MORPHOGEM_USERDATA_DIR=dir;
  const {server,sessionMgr,agyMgr,url}=await startMorphoGemServer({port:0,
    sessionOptions:{directory:dir,stateFile:path.join(dir,'session.json')}});
  t.after(async()=>{
    await agyMgr.close();
    server.closeAllConnections();
    server.close();
    if (original===undefined) delete process.env.MORPHOGEM_SETTINGS_FILE;
    else process.env.MORPHOGEM_SETTINGS_FILE=original;
    if (originalData===undefined) delete process.env.MORPHOGEM_USERDATA_DIR;
    else process.env.MORPHOGEM_USERDATA_DIR=originalData;
    await fs.rm(dir,{recursive:true,force:true,maxRetries:5});
  });
  const project=createNewProject();
  await sessionMgr.saveArchiveBytes((await packProject(project)).bytes);
  const browser=await launch({executablePath:chrome,headless:true,args:['--enable-unsafe-swiftshader'],defaultViewport:{width:1360,height:850}});
  try {
    const page=await browser.newPage();
    page.setDefaultTimeout(30000);
    const submitted=[],jobs=[],misrouted=[];
    const release=Promise.withResolvers();
    await page.setRequestInterception(true);
    page.on('request',async request=>{
      const {pathname,searchParams}=new URL(request.url());
      const reply=body=>request.respond({status:200,contentType:'application/json',body:JSON.stringify(body)});
      // Suppress the idle server's SSE snapshot while simulating a busy master.
      if (pathname==='/api/agy/events') return request.respond({status:204});
      if (pathname==='/api/agy/sessions') return reply({projectId:project.id,running:true,masterRunning:true});
      if (request.method()==='POST' && ['/api/agy/master/run','/api/master/event'].includes(pathname)) {
        misrouted.push(pathname);
        return reply({ok:false});
      }
      if (pathname!=='/api/workshop/jobs') return request.continue();
      if (request.method()!=='POST') return reply({projectId:project.id,jobs});
      const kind=searchParams.get('kind'),body=JSON.parse(request.postData() ?? await request.fetchPostData());
      submitted.push([kind,body.prompt]);
      if (kind==='motion') await release.promise;
      const job={kind,projectId:project.id,id:crypto.randomUUID(),name:kind+'.json',status:'completed'};
      jobs.unshift(job);
      await reply({job});
    });
    await page.goto(url);
    await page.waitForFunction(()=>!document.body.inert && document.querySelector('#workshopMasterToggle'));
    await page.click('#ngAgySessionsBtn');
    await page.waitForSelector('#agyFollowupSendBtn:disabled');
    await page.type('#agyFollowupInput','keep modeling');
    const tab=mode=>page.click('[data-ws-mode="'+mode+'"]');
    const field='#workshopMasterDrawer textarea',logs='#workshopMasterDrawer [role=log]';
    await tab('motion');
    await page.waitForSelector(field,{visible:true});
    await page.type(field,'wave twice');
    await page.keyboard.press('Enter');
    await page.waitForSelector('#workshopMasterDrawer button[type=submit]:disabled');
    await tab('expression');
    assert.equal(await page.$eval(field,e=>e.value),'');
    await page.waitForSelector('#workshopPlayer .mgcp-morph input[type=range]');
    await page.type(field,'smile');
    release.resolve();
    await page.keyboard.press('Enter');
    await page.waitForFunction(sel=>document.querySelector(sel).textContent.includes('smile'),{},logs);
    assert.ok(!(await page.$eval(logs,e=>e.textContent)).includes('wave twice'));
    await tab('motion');
    await page.waitForFunction(sel=>document.querySelector(sel).textContent.includes('wave twice'),{},logs);
    assert.ok(!(await page.$eval(logs,e=>e.textContent)).includes('smile'));
    await tab('canvas');
    assert.equal(await page.$eval('#agyFollowupInput',e=>e.value),'keep modeling');
    assert.deepEqual(submitted,[['motion','wave twice'],['expression','smile']]);
    assert.deepEqual(misrouted,[]);
  } finally { await browser.close(); }
});
