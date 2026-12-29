import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createServer} from 'node:http';
import {aiKeys} from '../server/server-ai-keys.mjs';
import {findBlender} from '../server/server-blender.mjs';
import {capacityError,generateImage,productionImageChannel,withCliSlot,runImageCli} from '../scripts/agent-image.mjs';
import {generateWholeViews} from '../scripts/whole-view-sequence.mjs';
import {wholeViewOrder} from '../public/production-budget.mjs';
import {useTestVault} from './agent-key-flow.test.mjs?fixture';
import {decodePngToRgba,encodeRgbaPng} from '../scripts/mask-and-ratio-guides.mjs';

// Image tests isolate provider settings, but the validator still needs the
// configured Blender Python. Resolve it before replacing the settings file.
test.before(async () => {
  if (process.env.BLENDER) return;
  const blender = await findBlender();
  if (blender) process.env.BLENDER = blender;
});

test('managed CLI lanes overlap, while duplicate slots and legacy callers serialize', {timeout:10000}, async t=>{
  const slotDir=await fs.mkdtemp(path.join(os.tmpdir(),'mg-lanes-'));
  t.after(()=>fs.rm(slotDir,{recursive:true,force:true}));
  const agent={id:'codex',bin:'fixture'};
  const enter=(slot,fn)=>withCliSlot(agent,fn,{slotDir,slot,timeoutMs:5000});
  const barrier=Promise.withResolvers();
  let active=0,peak=0;
  const used=new Set();
  await Promise.all([0,1,1,undefined].map(slot=>enter(slot,async()=>{
    const id=slot??0;
    assert.ok(!used.has(id));
    used.add(id);
    peak=Math.max(peak,++active);
    if (active===2) barrier.resolve();
    await barrier.promise;
    used.delete(id);
    active--;
  })));
  assert.equal(peak,2);
  const started=Promise.withResolvers(),release=Promise.withResolvers();
  const held=enter(1,()=>{started.resolve();return release.promise;});
  await started.promise;
  try {
    await assert.rejects(withCliSlot(agent,assert.fail,{slot:1,slotDir,timeoutMs:60}),{code:'TIMEOUT'});
  } finally {
    release.resolve();
    await held;
  }
  for (const slot of [-1,8,1.1]) await assert.rejects(enter(slot,assert.fail),/Invalid image CLI slot/);
});

test('image CLI stops the generator with its wrapper, including a timeout or excessive output', {timeout:25000}, async t=>{
  const cwd=await fs.mkdtemp(path.join(os.tmpdir(),'mg-generator-tree-'));
  t.after(()=>fs.rm(cwd,{recursive:true,force:true,maxRetries:4}));
  const generator=`require('node:fs').writeFileSync('started','yes');
    setTimeout(()=>require('node:fs').writeFileSync('orphan','unexpected'),1800);`;
  const wrapper=`require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(generator)}],
    {stdio:'ignore',windowsHide:true});
    setTimeout(()=>{},12000);`;
  const controller=new AbortController();
  const run=(source,opts)=>runImageCli(process.execPath,['-e',source],{cwd,input:'',...opts});
  const interrupted=assert.rejects(run(wrapper,{signal:controller.signal}),{name:'AbortError'});
  const until=Date.now()+12000;
  while (!await fs.stat(path.join(cwd,'started')).catch(()=>null) && Date.now()<until) {
    await new Promise(resolve=>setTimeout(resolve,40));
  }
  controller.abort();
  await interrupted;
  assert.equal(await fs.readFile(path.join(cwd,'started'),'utf8'),'yes');
  await assert.rejects(run('setTimeout(()=>{},12000)',{timeoutMs:100}),/timed out/);
  await assert.rejects(run('process.stdout.write(Buffer.alloc(8*1024*1024+1))'),/Image CLI unavailable/);
  await new Promise(resolve=>setTimeout(resolve,1900));
  await assert.rejects(fs.stat(path.join(cwd,'orphan')),{code:'ENOENT'});
  assert.deepEqual(await run('process.stderr.write("capacity"); process.exitCode=3'),
    {code:3,stdout:'',stderr:'capacity'});
});

test('capacity diagnostics distinguish transport errors from incidental numbers',()=>{
  for (const input of [{status:429},{code:503},'transport error (Unavailable, HTTP 503)','unexpected status 429 Too Many Requests','RESOURCE_EXHAUSTED','quota exceeded','额度不足',"You've hit your usage limit"]) assert.ok(capacityError(input));
  for (const input of [{status:401,message:'quota exceeded'},'HTTP 403','HTTP 500','file 429.png','request_id=503','timeout','quota remaining','content blocked']) assert.equal(capacityError(input),'');
});

test('production image preflight checks the configured order and cancellation stops host failover',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'mg-host-images-'));
  const old={...process.env};
  t.after(async()=>{
    for (const k of Object.keys(process.env)) if (!(k in old)) delete process.env[k];
    Object.assign(process.env,old);
    await fs.rm(dir,{recursive:true,force:true,maxRetries:3});
  });
  process.env.MORPHOGEM_SETTINGS_FILE=path.join(dir,'settings.json');
  delete process.env.MORPHOGEM_IMAGE_TURN;
  useTestVault(t);
  const bin=path.join(dir,'image.mjs'),manifest=path.join(dir,'request.json');
  await fs.writeFile(bin,'process.exit(1)');
  await fs.writeFile(manifest,JSON.stringify({prompt:'portrait',output:'host.png'}));
  const profiles={codex:{path:bin},antigravity:{path:path.join(dir,'absent.mjs')}};
  const configure=images=>fs.writeFile(path.join(dir,'agent-cli.json'),JSON.stringify({profiles,images,activeCli:'codex'}));
  await configure(['cli:codex']);
  const cli=await productionImageChannel();
  assert.equal(cli.id,'codex');
  assert.ok(!JSON.stringify(cli).includes(bin));
  await configure(['cli:antigravity','api:gemini_image']);
  await assert.rejects(productionImageChannel(),{code:'PROVIDER_UNAVAILABLE'});
  await aiKeys('save',{id:'gemini_image',enabled:true,apiKey:'fake-gemini'});
  assert.equal((await productionImageChannel()).id,'gemini_image');
  await configure(['api:openai_image','cli:codex','api:gemini_image']);
  assert.equal((await productionImageChannel()).id,'codex');
  await configure(['api:gemini_image']);
  await assert.rejects(productionImageChannel({cliOnly:true}),{code:'BUDGET_EXHAUSTED'});
  await assert.rejects(productionImageChannel({requireFeeApproval:true}),{code:'APPROVAL_REQUIRED'});
  await configure(['api:gemini_image','cli:codex']);
  assert.equal((await productionImageChannel({cliOnly:true})).id,'codex');
  assert.equal((await productionImageChannel({requireFeeApproval:true})).id,'codex');
  assert.equal((await productionImageChannel()).id,'gemini_image');
  await aiKeys('save',{id:'openai_image',enabled:true,apiKey:'fake-openai'});
  await configure(['cli:antigravity','api:openai_image','api:gemini_image']);
  const controller=new AbortController(),calls=[];
  const host={root:dir,signal:controller.signal};
  t.mock.method(globalThis,'fetch',async(url,{signal})=>{
    calls.push(url.includes('generateContent')?'gemini':'openai');
    if(calls.length===1) return new Response('',{status:429});
    controller.abort();
    signal.throwIfAborted();
  });
  await assert.rejects(generateImage('configured',manifest,host),{name:'AbortError'});
  assert.deepEqual(calls,['openai','gemini']);
  await assert.rejects(generateImage('configured',manifest,host),{name:'AbortError'});
  assert.equal(calls.length,2);
  await assert.rejects(fs.stat(path.join(dir,'host.png')),{code:'ENOENT'});

  const attempts=[],settled=[],statuses=[503,429,429];
  globalThis.fetch.mock.mockImplementation(async()=>{
    assert.equal(attempts.length,settled.length+1);
    return new Response('',{status:statuses.shift()});
  });
  const metered={root:dir,effect:async(kind,send)=>{
    attempts.push(kind);
    const {value}=await send();
    settled.push([value.channel,value.reason]);
    return value;
  }};
  await assert.rejects(generateImage('configured',manifest,metered),{code:'PROVIDER_UNAVAILABLE',message:/failed: 429/});
  assert.deepEqual(attempts,['api','api','api']);
  assert.deepEqual(settled,[['openai_image','503'],['openai_image','429'],['gemini_image','429']]);
  await configure(['api:openai_image']);
  statuses.push(401);
  await assert.rejects(generateImage('configured',manifest,metered),/HTTP 401/);
  assert.deepEqual(settled.at(-1),['openai_image','api_auth']);
  await assert.rejects(generateImage('configured',manifest,{root:dir,effect:async()=>{
    throw Object.assign(Error('APPROVAL_REQUIRED'),{code:'APPROVAL_REQUIRED'});
  }}),{code:'APPROVAL_REQUIRED'});

  for (const [routes,field,expected] of [
    [['api:gemini_image','api:openai_image','cli:codex'],'image_api',['api','cli']],
    [['api:gemini_image','api:openai_image'],'image_api',['api']],
    [['api:gemini_image','cli:codex'],'image_attempts',['api']]
  ]) {
    await configure(routes);
    const visited=[];
    await assert.rejects(generateImage('configured',manifest,{root:dir,effect:async kind=>{
      visited.push(kind);
      if (kind==='cli') throw Object.assign(Error('mock CLI'),{code:'MOCK_CLI'});
      throw Object.assign(Error('pre-send'),{code:'BUDGET_EXHAUSTED',field});
    }}),{code:expected.includes('cli')?'MOCK_CLI':'BUDGET_EXHAUSTED'});
    assert.deepEqual(visited,expected);
  }
});

test('AGY packs 4–5 references into three ImagePaths without changing mask order or API fallback', {timeout:90000}, async t=>{
  useTestVault(t);
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'mg-agy-reference-'));
  const old=process.env.MORPHOGEM_SETTINGS_FILE;
  t.after(async()=>{
    if (old===undefined) delete process.env.MORPHOGEM_SETTINGS_FILE;
    else process.env.MORPHOGEM_SETTINGS_FILE=old;
    await fs.rm(root,{recursive:true,force:true,maxRetries:3});
  });
  process.env.MORPHOGEM_SETTINGS_FILE=path.join(root,'settings.json');
  const bin=path.join(root,'agy.mjs');
  await fs.writeFile(bin,`import fs from 'node:fs/promises';
    let input=''; for await(const chunk of process.stdin) input+=chunk;
    const prompt=JSON.parse(input).message.content;
    const names=JSON.parse(prompt.split('Reference images in order: ')[1].split('].')[0]+']');
    const root=${JSON.stringify(root)};
    await fs.writeFile(root+'/sent.json',JSON.stringify({prompt,names}));
    for(const [i,name] of names.entries()) await fs.copyFile(name,root+'/sent'+i+'.png');
    const response=await fs.readFile(root+'/stop.txt','utf8').catch(()=>'HTTP 429 Too Many Requests');
    console.log(JSON.stringify({event:'result',result:{status:'SUCCESS',response}}));
  `);
  await aiKeys('save',{id:'gemini_image',enabled:true,apiKey:'fake-key',baseUrl:'https://example.invalid'});
  await fs.writeFile(path.join(root,'agent-cli.json'),JSON.stringify({activeCli:'antigravity',
    profiles:{antigravity:{path:bin,model:'m'}},images:['cli:antigravity','api:gemini_image']}));
  const images=[];
  for(let i=0;i<5;i++) {
    const pixels=Buffer.alloc(64*32*4);
    for(let j=0;j<pixels.length;j+=4) pixels.set([20+i*40,90,160,255],j);
    const png=encodeRgbaPng(64,32,pixels);
    await fs.writeFile(path.join(root,i+'.png'),png);
    images.push(png);
  }
  let api;
  t.mock.method(globalThis,'fetch',async(_,opts)=>{
    api=JSON.parse(opts.body).contents[0].parts;
    return Response.json({candidates:[{content:{parts:[{inlineData:{data:images[0].toString('base64')}}]}}]});
  });
  for(const count of [3,4,5]) {
    const manifest=path.join(root,'request.json');
    const references=images.slice(0,count).map((_,i)=>i+'.png');
    await fs.writeFile(manifest,JSON.stringify({prompt:'Use the numbered masks.',references,output:'out'+count+'.png'}));
    const attempts=[];
    const result=await generateImage('configured',manifest,{root,effect:async(kind,send)=>{
      attempts.push(kind);
      return (await send()).value;
    }});
    assert.deepEqual(attempts,['cli','api']);
    assert.equal(result.channel,'gemini_image');
    assert.deepEqual(api.filter(p=>p.inlineData).map(p=>p.inlineData.data),images.slice(0,count).map(b=>b.toString('base64')));
    const {prompt,names}=JSON.parse(await fs.readFile(path.join(root,'sent.json'),'utf8'));
    assert.equal(names.length,3);
    const sent=await Promise.all(names.map((_,i)=>fs.readFile(path.join(root,'sent'+i+'.png'))));
    assert.deepEqual(sent[0],images[0]);
    assert.deepEqual(sent[2],images[count-1]);
    if (count===3) {assert.deepEqual(sent[1],images[1]);continue;}
    assert.ok(prompt.includes('The last file is Reference '+count));
    assert.ok(prompt.includes(count===5?'Reference 2, Reference 3, Reference 4':'Reference 2, Reference 3'));
    const {width,height,rgba}=decodePngToRgba(sent[1]);
    assert.equal(height,1024);
    assert.equal(width,(count-2)*1036-12);
    for(let i=1;i<count-1;i++){
      const x=(i-1)*1036+512;
      assert.equal(rgba[(512*width+x)*4],20+i*40);
      assert.notEqual(rgba[(64*width+x)*4],20+i*40);
    }
  }
  await fs.writeFile(path.join(root,'request.json'),JSON.stringify({prompt:'Use the artwork.',references:['0.png'],output:'stop.png'}));
  for (const [reason,message] of [
    ['permission','Permission denied'],
    ['image_tool','NATIVE_IMAGE_UNAVAILABLE'],
    ['reference_limit',"Encountered error in tool validation: invalid arguments:\n- at '/ImagePaths': maxItems: got 5, want 3"],
  ]) {
    const attempts=[];
    await fs.writeFile(path.join(root,'stop.txt'),message);
    await assert.rejects(generateImage('configured',path.join(root,'request.json'),{root,effect:async(kind,send)=>{
      const {value}=await send();
      attempts.push([kind,value.reason]);
      return value;
    }}),{code:'PROVIDER_UNAVAILABLE'});
    assert.deepEqual(attempts,[['cli',reason]]);
  }
});

test('hosted image routes read the final inline image and stop after a completed response without image bytes',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'mg-image-payload-'));
  const settings=process.env.MORPHOGEM_SETTINGS_FILE;
  t.after(async()=>{
    if (settings===undefined) delete process.env.MORPHOGEM_SETTINGS_FILE;
    else process.env.MORPHOGEM_SETTINGS_FILE=settings;
    await fs.rm(dir,{recursive:true,force:true,maxRetries:3});
  });
  process.env.MORPHOGEM_SETTINGS_FILE=path.join(dir,'settings.json');
  useTestVault(t);
  const manifest=path.join(dir,'request.json');
  const png=encodeRgbaPng(32,32,Buffer.alloc(4096,197)),data=png.toString('base64');
  const routes=['gemini_image','openai_image'];
  for (const id of routes) await aiKeys('save',{id,enabled:true,apiKey:'fixture',baseUrl:'https://example.invalid'});
  let payload,sends=0;
  t.mock.method(globalThis,'fetch',async()=>{sends++; return Response.json(payload);});
  const calls=[];
  const host={root:dir,imageView:'top',effect:async(kind,send,details)=>{
    assert.equal(kind,'api');
    const {value}=await send();
    calls.push({...details,reason:value.reason});
    return value;
  }};
  for (const [route,body,reason] of [
    ['gemini_image',{candidates:[{content:{parts:[{thought:true,inlineData:{data:'ignored'}},
      {text:'done'},{inline_data:{mime_type:'image/png',data}}]}}]},null],
    ['openai_image',{data:[{url:'data:image/png;base64,'+data}]},null],
    ['gemini_image',{candidates:[{content:{parts:[{text:'No image'}]}}]},'api_no_image'],
    ['gemini_image',{candidates:[{content:{parts:[{inlineData:{data:png.subarray(0,-12).toString('base64')}}]}}]},'api_no_image'],
    ['openai_image',{data:[{b64_json:'not an image'}]},'api_no_image'],
    ['openai_image',{data:[{url:'https://example.invalid/image.png'}]},'api_url'],
  ]) {
    payload=body;
    const output='test-'+sends+'.png',before=sends;
    await fs.writeFile(path.join(dir,'agent-cli.json'),JSON.stringify({images:[route,...routes.filter(r=>r!==route)].map(r=>'api:'+r)}));
    await fs.writeFile(manifest,JSON.stringify({prompt:'Render top',output}));
    if (reason) await assert.rejects(generateImage('configured',manifest,host),{code:'PROVIDER_UNAVAILABLE'});
    else {
      await generateImage('configured',manifest,host);
      assert.equal(decodePngToRgba(await fs.readFile(path.join(dir,output))).width,32);
    }
    assert.equal(sends,before+1);
    assert.deepEqual(calls.at(-1),{imageView:'top',imageRoute:route,reason});
  }
});

test('configured Gemini requests send only the original and the checked front in parallel',
  {timeout:60000},async t=>{
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'mg-gemini-views-'));
    const old=process.env.MORPHOGEM_SETTINGS_FILE;
    t.after(async()=>{
      if (old===undefined) delete process.env.MORPHOGEM_SETTINGS_FILE;
      else process.env.MORPHOGEM_SETTINGS_FILE=old;
      await fs.rm(root,{recursive:true,force:true,maxRetries:3});
    });
    process.env.MORPHOGEM_SETTINGS_FILE=path.join(root,'settings.json');
    useTestVault(t);
    const model='gemini-nano-banana-3';
    await aiKeys('save',{id:'gemini_image',model,enabled:true,apiKey:'fake-key',baseUrl:'https://example.invalid'});
    await fs.writeFile(path.join(root,'agent-cli.json'),JSON.stringify({images:['api:gemini_image']}));
    const image=color=>encodeRgbaPng(64,64,Buffer.from(Array.from({length:64*64},()=>[color,90,160,255]).flat()));
    const original=image(25),answer=image(160).toString('base64');
    await fs.writeFile(path.join(root,'original.png'),original);
    let approved,requests=0;
    const barrier=Promise.withResolvers(),sent=[];
    t.mock.method(globalThis,'fetch',async(url,{body})=>{
      const parts=JSON.parse(body).contents[0].parts;
      sent.push({url,role:parts.at(-1).text,refs:parts.slice(0,-1).map(p=>p.inlineData.data),approved});
      if (++requests===5) barrier.resolve();
      if (requests>1) await barrier.promise;
      return Response.json({candidates:[{content:{parts:[{inlineData:{data:answer}}]}}]});
    });
    const roles=wholeViewOrder,job={jobId:crypto.randomUUID(),epoch:0,roles,viewConcurrency:4};
    await generateWholeViews({job,folder:root,artwork:'original.png',visual:{prompt:(_,role)=>role},input:{},
      check(){},generate:(id,file)=>generateImage(id,file,{root}),
      async inspect(role,frame) {
        assert.equal(role,'front');
        approved=(await fs.readFile(path.join(root,frame.file))).toString('base64');
      },
      async measure(_,frames) {
        return {images:frames,gate:{whole_views:true,closure_verified:true,closure_error_pct:0,needs_view_repair:false,
          trusted_geometry_views:roles,views:Object.fromEntries(roles.map(r=>[r,{geometry:'trusted'}]))}};
      }});
    assert.equal(requests,5);
    assert.equal(sent[0].role,'front');
    assert.deepEqual(new Set(sent.map(r=>r.role)),new Set(roles));
    const src=original.toString('base64');
    assert.notEqual(src,approved);
    for (const item of sent) {
      assert.ok(item.url.endsWith('/models/'+model+':generateContent'));
      assert.deepEqual(item.refs,item.role==='front'?[src]:[src,approved]);
      if (item.role!=='front') assert.equal(item.approved,approved);
    }
  });

test('image process uses CLI login first, then at most one matching configured image API',async t=>{
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'mg-image-test-'));
  const manifest = path.join(dir,'image.json');
  const bin = path.join(dir,'fake.mjs');
  const png = Buffer.from(encodeRgbaPng(40,40,new Uint8Array(40*40*4).fill(255)));
  const data = png.toString('base64');
  await fs.writeFile(path.join(dir,'source.png'),png);
  const env = {...process.env};
  Object.assign(process.env,{MORPHOGEM_IMAGE_BIN:bin,MORPHOGEM_IMAGE_ROOT:dir,MORPHOGEM_SETTINGS_FILE:path.join(dir,'settings.json'),CODEX_HOME:dir,OPENAI_API_KEY:'not-for-cli',GEMINI_API_KEY:'not-for-cli'});
  t.after(async()=>{
    for (const k of Object.keys(process.env)) if (!(k in env)) delete process.env[k];
    Object.assign(process.env,env);
    await fs.rm(dir,{recursive:true,force:true,maxRetries:3});
  });
  await fs.writeFile(bin,`import fs from 'node:fs/promises'; import {randomUUID} from 'node:crypto';
    for await (const chunk of process.stdin) {}
    if (process.env.OPENAI_API_KEY || process.env.GEMINI_API_KEY) process.exit(9);
    const msg=process.env.IMAGE_TEST;
    if(msg==='success' || msg==='corrupt') {
      const thread_id=randomUUID();
      const out=process.env.CODEX_HOME+'/generated_images/'+thread_id;
      await fs.mkdir(out,{recursive:true});
      await fs.writeFile(out+'/result.png',msg==='corrupt' ? 'broken' : Buffer.from('${data}','base64'));
      console.log(JSON.stringify({type:'error',message:'HTTP 503'}));
      console.log(JSON.stringify({type:'thread.started',thread_id}));
    } else if(process.argv[2]==='exec') {
      console.log(JSON.stringify({type:'turn.failed',error:{message:msg}}));process.exitCode=1;
    } else console.log(JSON.stringify({event:'result',result:{status:'SUCCESS',response:msg}}));`);
  const calls = [];
  let status=200;
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    calls.push({url,...options});
    if(status!==200) return new Response('private-error',{status});
    return Response.json(url.includes('generateContent') ? {candidates:[{content:{parts:[{inlineData:{data}}]}}]} : {data:[{b64_json:data}]});
  });
  let n=0;
  async function run(id,msg,references=[]) {
    process.env.MORPHOGEM_IMAGE_CLI=id;
    process.env.IMAGE_TEST=msg;
    const output=`out${++n}.png`;
    await fs.writeFile(manifest,JSON.stringify({prompt:'draw 429 and 503',output,references}));
    const result=await generateImage(id,manifest);
    assert.ok((await fs.readFile(path.join(dir,output))).subarray(0,8).equals(png.subarray(0,8)));
    return result.channel;
  }
  await aiKeys('save',{id:'openai_image',enabled:true,apiKey:'fake-openai'});
  assert.equal(await run('codex','success'),'codex');
  await assert.rejects(generateImage('codex',manifest),/Output already exists/);
  await assert.rejects(run('codex','corrupt'),/validation failed/i);
  await assert.rejects(run('antigravity','HTTP 503'),/503; API not used/);
  await assert.rejects(run('codex','HTTP 401'),/API not used/);
  assert.equal(calls.length,0);
  await aiKeys('save',{id:'gemini_image',enabled:true,apiKey:'fake-gemini'});
  for (const message of ['draw HTTP 503, 429, quota exceeded','timeout','content policy blocked']) {
    await assert.rejects(run('antigravity',message),/API not used/);
  }
  assert.equal(calls.length,0);
  assert.equal(await run('antigravity','Encountered error in tool execution: image failed to generate: transport error (Unavailable, HTTP 503)',['source.png']),'gemini_image');
  assert.equal(calls[0].headers['x-goog-api-key'],'fake-gemini');
  assert.equal(JSON.parse(calls[0].body).contents[0].parts[0].inlineData.data,data);
  assert.equal(await run('codex','HTTP 429',['source.png']),'openai_image');
  assert.match(calls[1].url,/images\/edits$/);
  assert.equal(calls[1].headers.Authorization,'Bearer fake-openai');
  assert.equal(calls[1].body.get('image[]').size,png.length);
  process.env.MORPHOGEM_IMAGE_TURN=path.join(dir,'turn');
  status=503;
  await assert.rejects(run('codex','quota exceeded'),/CLI: quota; openai_image failed HTTP 503$/);
  assert.match(calls[2].url,/images\/generations$/);
  await assert.rejects(run('codex','quota exceeded'),/already attempted/);
  assert.equal(calls.length,3);
  assert.deepEqual(await fs.readFile(path.join(dir,'source.png')),png);
  t.mock.restoreAll();
  const urls=[];
  const server=createServer((req,res)=>{
    urls.push(req.url);
    res.writeHead(302,{Location:'/redirect'}).end();
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  await aiKeys('save',{id:'gemini_image',baseUrl:`http://127.0.0.1:${server.address().port}`,enabled:true,apiKey:'fake-local'});
  await assert.rejects(run('antigravity','HTTP 503'),/gemini_image failed/);
  await assert.rejects(run('antigravity','HTTP 503'),/already attempted/);
  assert.equal(urls.length,1);
  assert.match(urls[0],/generateContent$/);
});

test('explicit image routes use only selected profiles and advance only on confirmed capacity failures',async t=>{
  useTestVault(t);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'mg-image-routes-'));
  const env = {...process.env};
  t.after(async()=>{
    for (const k of Object.keys(process.env)) if (!(k in env)) delete process.env[k];
    Object.assign(process.env,env);
    await fs.rm(dir,{recursive:true,force:true,maxRetries:3});
  });
  const manifest = path.join(dir,'request.json');
  const bin = path.join(dir,'profile.mjs');
  const log = path.join(dir,'calls');
  const png = Buffer.from(encodeRgbaPng(40,40,new Uint8Array(40*40*4).fill(255)));
  await fs.writeFile(path.join(dir,'source.png'),png);
  Object.assign(process.env,{MORPHOGEM_IMAGE_ROOT:dir,MORPHOGEM_SETTINGS_FILE:path.join(dir,'settings.json'),
    MORPHOGEM_IMAGE_CLI:'codex',MORPHOGEM_IMAGE_BIN:path.join(dir,'wrong.mjs'),CODEX_HOME:dir,
    OPENAI_API_KEY:'ambient',GEMINI_API_KEY:'ambient'});
  delete process.env.MORPHOGEM_IMAGE_TURN;
  await fs.writeFile(bin,`import fs from 'node:fs/promises';
    let input=''; for await (const chunk of process.stdin) input+=chunk;
    const id=process.argv[2]==='exec'?'codex':'antigravity';
    if (id==='antigravity') {
      if (!process.argv.includes('--no-server') || !process.argv.includes('--disable-slash-commands')) process.exit(1);
      const text=JSON.parse(input).message.content;
      if (!text.includes('built-in image-generator') || !text.includes('Do not inspect or invoke MCP')) process.exit(1);
    } else if (process.argv.indexOf('approval_policy="never"')<=process.argv.indexOf('--ignore-user-config')) process.exit(1);
    if (process.env.OPENAI_API_KEY || process.env.GEMINI_API_KEY ||
        process.argv[process.argv.indexOf('--model')+1]!==id+'-model' ||
        !(await fs.readFile('ref0.png')).equals(Buffer.from('${png.toString('base64')}','base64'))) process.exit(1);
    await fs.appendFile(process.env.CODEX_HOME+'/calls',id+' ');
    const mode=process.env[id+'_ERROR']??await fs.readFile(process.env.CODEX_HOME+'/mode','utf8');
    if(id==='codex' && mode==='success') {
      const thread_id=crypto.randomUUID(),dir=process.env.CODEX_HOME+'/generated_images/'+thread_id;
      await fs.mkdir(dir,{recursive:true});
      await fs.copyFile('ref0.png',dir+'/generated.png');
      console.log(JSON.stringify({type:'thread.started',thread_id}));
      process.exit(0);
    }
    if(id==='codex' && mode==='wait') {
      await fs.writeFile(process.env.CODEX_HOME+'/started',String(process.pid));
      await new Promise(resolve=>setTimeout(resolve,15000));
    }
    if (id==='codex' && mode.startsWith('view-')) {
      const home=process.env.CODEX_HOME,thread_id=crypto.randomUUID();
      const folder=home+'/generated_images/'+thread_id,file=folder+'/generated.png';
      await fs.mkdir(folder,{recursive:true});
      const again=(await fs.readFile(home+'/calls','utf8')).trim()==='codex codex';
      if (again && input!==await fs.readFile(home+'/first-input','utf8')) process.exit(3);
      if (!again) await fs.writeFile(home+'/first-input',input);
      const emit=e=>console.log(JSON.stringify(e));
      emit({type:'thread.started',thread_id});
      if (mode==='view-unknown') process.exit(0);
      emit({type:'turn.started'});
      let text='';
      if (again && ['view-empty','view-path','view-partial'].includes(mode)) await fs.writeFile(file,await fs.readFile('ref0.png'));
      else if (mode==='view-partial') await fs.writeFile(file,(await fs.readFile('ref0.png')).subarray(0,-12));
      else if (mode==='view-path') text=file;
      else if (mode==='view-late') {
        text=file;
        console.error('closing the output file');
        await fs.writeFile(home+'/late',file);
      }
      else if (mode==='view-refusal') text='Cannot create '+file;
      else if (mode==='view-tool') emit({type:'item.completed',item:{type:'image_generation',status:'failed'}});
      else if (mode==='view-quota') emit({type:'error',message:'quota exceeded'});
      else if (mode==='view-denied') console.error('permission denied');
      else if (mode==='view-exit') process.exitCode=1;
      else if (mode==='view-ambiguous') console.log('unrecognized output');
      emit({type:'item.completed',item:{type:'agent_message',text}});
      emit({type:'turn.completed'});
    } else if (mode==='denied') {
      console.log(JSON.stringify({event:'init',init:{conversation_id:'430176b0-6a62-47b2-8366-44fb35194a1b'}}));
      console.log(JSON.stringify({event:'step_update',step_update:{tool_info:{error:{message:'permission check failed for mcp: user denied permission'}}}}));
      console.log(JSON.stringify({event:'result',result:{status:'ERROR',response:'HTTP 503'}}));
    } else console.log(JSON.stringify({type:'turn.failed',error:{message:mode}}));`);
  const profiles = Object.fromEntries(['codex','antigravity'].map(id=>[id,{path:bin,model:id+'-model'}]));
  await aiKeys('save',{id:'openai_image',enabled:true,apiKey:'fake-openai'});
  await aiKeys('save',{id:'gemini_image',enabled:true,apiKey:'fake-gemini'});
  const statuses = [];
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    const gemini = url.includes('generateContent');
    await fs.appendFile(log,gemini?'gemini ':'openai ');
    if (gemini) assert.equal(JSON.parse(options.body).contents[0].parts[0].inlineData.data,png.toString('base64'));
    else assert.equal(options.body.get('image[]').size,png.length);
    const status = statuses.shift();
    if (status==='timeout') throw Error('HTTP 503');
    if (status!==200) return new Response('secret quota exceeded',{status});
    const data = png.toString('base64');
    return Response.json(gemini ? {candidates:[{content:{parts:[{inlineData:{data}}]}}]} : {data:[{b64_json:data}]});
  });
  let n = 0;
  async function run(images,responses,id='configured',host=null) {
    await fs.writeFile(log,'');
    if (host) await fs.writeFile(path.join(dir,'mode'),process.env.codex_ERROR);
    statuses.splice(0,statuses.length,...responses);
    const configured=host?{...profiles,codex:{...profiles.codex,providerId:'stale-key-binding',model:'unused'}}:profiles;
    await fs.writeFile(path.join(dir,'agent-cli.json'),JSON.stringify({activeCli:'claude',profiles:configured,images,
      ...(host && {routes:{master:{id:'codex',model:'codex-model'}}})}));
    await fs.writeFile(manifest,JSON.stringify({prompt:'portrait',references:['source.png'],output:`out${++n}.png`}));
    return generateImage(id,manifest,host);
  }
  const calls = async()=> (await fs.readFile(log,'utf8')).trim();
  const apis = ['api:openai_image','api:gemini_image'];
  await assert.rejects(run(undefined,[]),/No configured image routes/);
  process.env.antigravity_ERROR='denied';
  await assert.rejects(run(['cli:antigravity','cli:codex',...apis],[]),/permission denied.*430176b0/);
  assert.equal(await calls(),'antigravity');
  process.env.antigravity_ERROR='NATIVE_IMAGE_UNAVAILABLE';
  await assert.rejects(run(['cli:antigravity',...apis],[]),/native image generation unavailable/);
  assert.equal(await calls(),'antigravity');
  process.env.antigravity_ERROR='HTTP 503';
  process.env.codex_ERROR='quota exceeded';
  const kinds=[];
  const host={root:dir,signal:new AbortController().signal,effect:async(kind,send)=>{
    kinds.push(kind);
    return (await send()).value;
  }};
  assert.equal((await run(['cli:codex','api:gemini_image'],[200],'configured',host)).channel,'gemini_image');
  assert.deepEqual(kinds.splice(0),['cli','api']);
  assert.equal(await calls(),'codex gemini');
  await assert.rejects(run(['cli:codex'],[],'configured',host),/quota/);
  assert.deepEqual(kinds.splice(0),['cli']);
  assert.equal(await calls(),'codex');
  const attempts=[];
  const side={...host,imageView:'left',effect:async(kind,send,details)=>{
    assert.equal(kind,'cli');
    assert.deepEqual(details,{imageRoute:'codex',imageView:'left'});
    const {value}=await send();
    attempts.push(value);
    return value;
  }};
  for (const mode of ['empty','path','partial']) {
    process.env.codex_ERROR='view-'+mode;
    assert.equal((await run(['cli:codex'],[],'configured',side)).channel,'codex');
    assert.equal(await calls(),'codex codex');
    assert.deepEqual(attempts.splice(0),[{channel:'codex',generated:false,reason:'no_image'},
      {channel:'codex',generated:true,reason:null}]);
  }
  process.env.codex_ERROR='view-late';
  const late=async()=>{
    for (let i=0;i<200;i++) {
      const file=await fs.readFile(path.join(dir,'late'),'utf8').catch(()=>null);
      if (file) {
        await new Promise(resolve=>setTimeout(resolve,250));
        return fs.writeFile(file,png);
      }
      await new Promise(resolve=>setTimeout(resolve,25));
    }
    assert.fail('CLI did not report the output path');
  };
  await Promise.all([run(['cli:codex'],[],'configured',side),late()]);
  assert.deepEqual(attempts.splice(0),[{channel:'codex',generated:true,reason:null}]);
  assert.equal(await calls(),'codex');
  process.env.codex_ERROR='view-again';
  await assert.rejects(run(['cli:codex'],[],'configured',side),{code:'PROVIDER_UNAVAILABLE'});
  assert.deepEqual(attempts.splice(0).map(a=>a.reason),['no_image','no_image']);
  assert.equal(await calls(),'codex codex');
  await assert.rejects(run(['cli:codex',...apis],[],'configured',side),{code:'PROVIDER_UNAVAILABLE'});
  assert.equal(await calls(),'codex');
  await assert.rejects(run(['cli:codex'],[],'configured',host),{code:'PROVIDER_UNAVAILABLE'});
  assert.deepEqual(kinds.splice(0),['cli']);
  await assert.rejects(run(['cli:codex'],[],'configured',{root:dir,imageView:'left'}),{code:'PROVIDER_UNAVAILABLE'});
  assert.equal(await calls(),'codex');
  for (const mode of ['unknown','refusal','tool','quota','denied','exit','ambiguous']) {
    process.env.codex_ERROR='view-'+mode;
    await assert.rejects(run(['cli:codex'],[],'configured',side),{code:'PROVIDER_UNAVAILABLE'});
    assert.equal(await calls(),'codex',mode);
  }
  const cancelledRetry=new AbortController();
  process.env.codex_ERROR='view-empty';
  await assert.rejects(run(['cli:codex'],[],'configured',{...side,signal:cancelledRetry.signal,
    async effect(...args) {
      const value=await side.effect(...args);
      cancelledRetry.abort();
      return value;
    }}),{name:'AbortError'});
  assert.equal(await calls(),'codex');
  process.env.codex_ERROR='success';
  const unpaid={...host,requireFeeApproval:true};
  assert.equal((await run(['api:gemini_image','cli:codex','api:openai_image'],[],'configured',unpaid)).channel,'codex');
  assert.deepEqual(kinds.splice(0),['cli']);
  assert.equal(await calls(),'codex');
  await assert.rejects(run(apis,[],'configured',unpaid),{code:'APPROVAL_REQUIRED'});
  assert.equal(await calls(),'');
  assert.equal((await run(['cli:codex'],[],'configured',host)).channel,'codex');
  assert.deepEqual(kinds.splice(0),['cli']);
  assert.equal(await calls(),'codex');
  process.env.codex_ERROR='wait';
  const stop=new AbortController();
  const cancelled=assert.rejects(run(['cli:codex',...apis],[],'configured',{root:dir,signal:stop.signal}),{name:'AbortError'});
  const started=path.join(dir,'started');
  for(let i=0;i<200 && !await fs.stat(started).catch(()=>null);i++) await new Promise(r=>setTimeout(r,25));
  stop.abort();
  await cancelled;
  assert.ok((await fs.stat(started)).isFile());
  assert.equal(await calls(),'codex');
  process.env.codex_ERROR='quota exceeded';
  // An empty image order must still honor the saved CLI path and model, not the wrong ambient binary.
  assert.equal((await run(null,[200],'codex')).channel,'openai_image');
  assert.equal(await calls(),'codex openai');
  assert.equal((await run(['cli:antigravity','cli:codex',...apis],[429,200],'codex')).channel,'gemini_image');
  assert.equal(await calls(),'antigravity antigravity codex openai gemini');
  assert.equal((await run(apis,[503,200],'antigravity')).channel,'openai_image');
  assert.equal(await calls(),'openai openai');
  await assert.rejects(run(apis,[503,401]),/HTTP 401/);
  assert.equal(await calls(),'openai openai');
  await assert.rejects(run(apis,['timeout']),/openai_image failed$/);
  assert.equal(await calls(),'openai');
  process.env.codex_ERROR='HTTP 401';
  await assert.rejects(run(['cli:codex',...apis],[]),/no image/);
  assert.equal(await calls(),'codex');
  await assert.rejects(run(['cli:antigravity'],[]),/503/);
  assert.equal(await calls(),'antigravity');
  process.env.MORPHOGEM_IMAGE_TURN=path.join(dir,'turn');
  await assert.rejects(run(apis,[503,503,503]),/503/);
  assert.equal(await calls(),'openai openai gemini');
  await assert.rejects(run(apis,[200],'codex'),/already attempted/);
  assert.equal(await calls(),'');
});

test('nested antigravity brain paths and multiline 503 retries preserve failover',async t=>{
  useTestVault(t);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'mg-image-nested-'));
  const env = {...process.env};
  t.after(async()=>{
    for (const k of Object.keys(process.env)) if (!(k in env)) delete process.env[k];
    Object.assign(process.env,env);
    await fs.rm(dir,{recursive:true,force:true,maxRetries:3});
  });
  const home = path.join(dir,'home');
  const nestedId = '08ff30a7-bba6-422a-8061-f791308eaa9c';
  const outerId = 'ca2c3be0-8cd2-4e80-b09e-7b2cbe7dfdb5';
  const nestedBrain = path.join(home,'.gemini','antigravity-cli','brain',nestedId);
  await fs.mkdir(nestedBrain,{recursive:true});
  const png = Buffer.from(encodeRgbaPng(40,40,new Uint8Array(40*40*4).fill(220)));
  await fs.writeFile(path.join(dir,'source.png'),png);
  const bin = path.join(dir,'agy-nested.mjs');
  await fs.writeFile(bin,`import fs from 'node:fs/promises'; import path from 'node:path';
    for await (const c of process.stdin) {}
    const countFile = path.join(${JSON.stringify(dir)},'attempt-count');
    const c = Number(await fs.readFile(countFile,'utf8').catch(()=>'0')) + 1;
    await fs.writeFile(countFile,String(c));
    const mode = process.env.NESTED_MODE??await fs.readFile(path.join(process.env.CODEX_HOME,'mode'),'utf8');
    console.log(JSON.stringify({event:'init',init:{conversation_id:${JSON.stringify(outerId)}}}));
    if (mode === 'nested_ok') {
      const target = path.join(${JSON.stringify(nestedBrain)},'gen.png');
      await fs.writeFile(target,Buffer.from(${JSON.stringify(png.toString('base64'))},'base64'));
      console.log(JSON.stringify({event:'result',result:{status:'SUCCESS',response:target}}));
    } else if (mode === '503_then_empty') {
      if (c === 1) {
        console.log(JSON.stringify({event:'step_update',step_update:{step_index:1,text_delta:'Encountered error in tool execution: image failed to generate: HTTP '}}));
        console.log(JSON.stringify({event:'step_update',step_update:{step_index:1,text_delta:'503 No capacity\\n'}}));
        console.log(JSON.stringify({event:'result',result:{status:'SUCCESS',response:'Stopped without retrying.'}}));
      } else {
        console.log(JSON.stringify({event:'result',result:{status:'SUCCESS',response:'No output produced'}}));
      }
    } else if (mode === '429_then_401') {
      console.log(JSON.stringify({event:'result',result:{status:'SUCCESS',response:'HTTP 429 Too Many Requests\\nHTTP 401 Unauthorized'}}));
    } else if (mode === '503_then_401') {
      if (c === 1) {
        console.log(JSON.stringify({event:'result',result:{status:'SUCCESS',response:'HTTP 503 Service Unavailable'}}));
      } else {
        console.log(JSON.stringify({event:'result',result:{status:'SUCCESS',response:'HTTP 401 Unauthorized'}}));
      }
    } else if (mode === 'streamed_nested_ok') {
      const target = path.join(${JSON.stringify(nestedBrain)},'gen2.png');
      await fs.writeFile(target,Buffer.from(${JSON.stringify(png.toString('base64'))},'base64'));
      console.log(JSON.stringify({event:'step_update',step_update:{step_index:2,content:'Saved to ' + target}}));
      console.log(JSON.stringify({event:'result',result:{status:'SUCCESS',response:'Completed.'}}));
    }`);
  Object.assign(process.env,{
    USERPROFILE:home,HOME:home,MORPHOGEM_IMAGE_ROOT:dir,
    MORPHOGEM_SETTINGS_FILE:path.join(dir,'settings.json'),CODEX_HOME:dir,
  });
  await aiKeys('save',{id:'gemini_image',enabled:true,apiKey:'fake-gemini'});
  t.mock.method(globalThis,'fetch',async()=>Response.json({candidates:[{content:{parts:[{inlineData:{data:png.toString('base64')}}]}}]}));
  await fs.writeFile(path.join(dir,'agent-cli.json'),JSON.stringify({
    activeCli:'antigravity',
    profiles:{antigravity:{path:bin,model:'m'}},
    images:['cli:antigravity','api:gemini_image'],
  }));

  await fs.writeFile(path.join(dir,'mode'),'nested_ok');
  const m1 = path.join(dir,'r1.json');
  await fs.writeFile(m1,JSON.stringify({prompt:'view',references:['source.png'],output:'o1.png'}));
  assert.equal((await productionImageChannel()).id,'antigravity');
  const r1 = await generateImage('configured',m1,{root:dir,signal:new AbortController().signal});
  assert.equal(r1.channel,'antigravity');

  await fs.rm(path.join(nestedBrain,'gen.png'),{force:true});
  await fs.writeFile(path.join(dir,'attempt-count'),'0');
  await fs.writeFile(path.join(dir,'mode'),'503_then_empty');
  const m2 = path.join(dir,'r2.json');
  await fs.writeFile(m2,JSON.stringify({prompt:'view',references:['source.png'],output:'o2.png'}));
  const attempts=[];
  const r2 = await generateImage('configured',m2,{root:dir,signal:new AbortController().signal,
    effect:async(kind,send)=>{attempts.push(kind);return (await send()).value;}});
  assert.deepEqual(attempts,['cli','cli','api']);
  assert.equal(r2.channel,'gemini_image');

  process.env.NESTED_MODE = '429_then_401';
  const m3 = path.join(dir,'r3.json');
  await fs.writeFile(m3,JSON.stringify({prompt:'view',references:['source.png'],output:'o3.png'}));
  await assert.rejects(generateImage('configured',m3),/returned no image/);

  process.env.NESTED_MODE = 'streamed_nested_ok';
  const m4 = path.join(dir,'r4.json');
  await fs.writeFile(m4,JSON.stringify({prompt:'view',references:['source.png'],output:'o4.png'}));
  const r4 = await generateImage('configured',m4);
  assert.equal(r4.channel,'antigravity');

  await fs.rm(path.join(nestedBrain,'gen2.png'),{force:true});
  await fs.writeFile(path.join(dir,'attempt-count'),'0');
  process.env.NESTED_MODE = '503_then_401';
  const m5 = path.join(dir,'r5.json');
  await fs.writeFile(m5,JSON.stringify({prompt:'view',references:['source.png'],output:'o5.png'}));
  await assert.rejects(generateImage('configured',m5),/terminal error/);
});
