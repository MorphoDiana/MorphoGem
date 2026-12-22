import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createServer} from 'node:http';
import {aiKeys} from '../server-ai-keys.mjs';
import {capacityError,generateImage} from '../scripts/agent-image.mjs';
import {encodeRgbaPng} from '../scripts/mask-and-ratio-guides.mjs';

test('capacity diagnostics distinguish transport errors from incidental numbers',()=>{
  for (const input of [{status:429},{code:503},'transport error (Unavailable, HTTP 503)','unexpected status 429 Too Many Requests','RESOURCE_EXHAUSTED','quota exceeded','额度不足',"You've hit your usage limit"]) assert.ok(capacityError(input));
  for (const input of [{status:401,message:'quota exceeded'},'HTTP 403','HTTP 500','file 429.png','request_id=503','timeout','quota remaining','content blocked']) assert.equal(capacityError(input),'');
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
