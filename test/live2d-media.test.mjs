import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {FaceTracker} from '../public/live2d/face-tracker.mjs';
import {AudioLipSync} from '../public/live2d/audio-lipsync.mjs';

// Never open a real device. Resolve each permission prompt and playback
// promise separately so late completions can overlap a newer preview.
function media(t,getUserMedia) {
  const globals={navigator:{mediaDevices:{getUserMedia}},window:{},requestAnimationFrame:()=>1,cancelAnimationFrame:()=>{}};
  for (const [key,value] of Object.entries(globals)) {
    const original=Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{value,configurable:true});
    t.after(()=>{
      if (original) Object.defineProperty(globalThis,key,original);
      else delete globalThis[key];
    });
  }
  return globals.window;
}

function device() {
  const stream={stopped:0,getTracks:()=>[{stop(){stream.stopped++;}}]};
  return stream;
}
const tick=()=>new Promise(resolve=>setImmediate(resolve));

test('failed webcam playback releases the stream and clears only its own preview',async t=>{
  const stream=device(),tracker=new FaceTracker();
  media(t,async()=>stream);
  const videoEl={play:async()=>{throw Error('play failed');},pause(){}};
  await assert.rejects(tracker.start({videoEl}),/play failed/);
  assert.equal(stream.stopped,1);
  assert.equal(videoEl.srcObject,null);
  assert.equal(tracker.active,false);
  tracker.stop();
  assert.equal(stream.stopped,1);
});

test('stopping during play and restarting in the same webcam element isolates the two sessions',async t=>{
  const a=device(),b=device(),streams=[a,b];
  const first=Promise.withResolvers(),second=Promise.withResolvers(),plays=[first,second];
  media(t,async()=>streams.shift());
  const videoEl={play:()=>plays.shift().promise,pause(){}};
  const tracker=new FaceTracker();
  const prev=tracker.start({videoEl});
  await tick();
  tracker.stop();
  assert.equal(a.stopped,1);
  const next=tracker.start({videoEl});
  await tick();
  first.resolve();
  assert.equal((await prev).backend,'idle');
  assert.equal(videoEl.srcObject,b);
  tracker.stop();
  second.reject(Error('play interrupted'));
  assert.equal((await next).backend,'idle');
  assert.equal(b.stopped,1);
  assert.equal(videoEl.srcObject,null);
});

test('permission prompts that finish after stop cannot restart camera or microphone',async t=>{
  const tracker=new FaceTracker(),lip=new AudioLipSync();
  const cam=Promise.withResolvers(),mic=Promise.withResolvers();
  media(t,opts=>opts.audio?mic.promise:cam.promise);
  const start=tracker.start(),startAudio=lip.startMic();
  tracker.stop();
  lip.startDemo();
  const stream=device();
  cam.resolve(stream);
  mic.reject(Error('permission denied'));
  assert.deepEqual(await Promise.all([start,startAudio]),[{backend:'idle'},false]);
  assert.equal(stream.stopped,1);
  assert.equal(lip.getMode(),'demo');
  lip.stop();
});

test('failed audio setup releases both the microphone and audio context',async t=>{
  const stream=device(),lip=new AudioLipSync();
  let closed=0;
  const browser=media(t,async()=>stream);
  browser.AudioContext=class {
    createAnalyser(){throw Error('analyser unavailable');}
    async close(){closed++;}
  };
  await assert.rejects(lip.startMic(),/analyser unavailable/);
  assert.equal(stream.stopped,1);
  assert.equal(closed,1);
  assert.equal(lip.getMode(),'off');
});

test('switching mode while starting audio closes only the old context and never revives it',async t=>{
  const lip=new AudioLipSync(),a=device(),b=device(),c=device(),streams=[a,b,c];
  const resume=Promise.withResolvers();
  let closed=0;
  const browser=media(t,async()=>streams.shift());
  browser.AudioContext=class {
    createAnalyser(){return {frequencyBinCount:1024};}
    createMediaStreamSource(){return {connect(){}};}
    resume(){return resume.promise;}
    async close(){closed++;}
  };
  const pending=lip.startMic();
  await tick();
  lip.startDemo();
  assert.equal(a.stopped,1);
  assert.equal(closed,1);
  resume.reject(Error('audio interrupted'));
  assert.equal(await pending,false);
  assert.equal(lip.getMode(),'demo');
  await assert.rejects(lip.startMic(),/audio interrupted/);
  assert.equal(b.stopped,1);
  assert.equal(closed,2);
  browser.AudioContext.prototype.resume=async()=>{};
  assert.equal(await lip.startMic(),true);
  assert.equal(lip.getMode(),'mic');
  lip.stop();
  assert.equal(c.stopped,1);
  assert.equal(closed,3);
});

const chrome=process.env.MORPHOGEM_TEST_CHROME;
test('the 2D workspace cancels pending input on pause, deterministic capture and destruction',
  {skip:!chrome},async t=>{
    const {launch}=createRequire(new URL('../tripo_mcp/package.json',import.meta.url))('puppeteer-core');
    const browser=await launch({headless:true,executablePath:chrome});
    t.after(()=>browser.close());
    const page=await browser.newPage(),errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    const origin='http://localhost:37892';
    await page.setRequestInterception(true);
    page.on('request',async req=>{
      const url=new URL(req.url());
      if (url.origin!==origin) return req.abort();
      if (url.pathname==='/') return req.respond({contentType:'text/html',
        body:'<div id="viewport2DWorkspace" style="width:900px;height:600px"></div>'});
      if (!/^\/(?:live2d\/|vendor\/)?[\w.-]+\.(?:m?js|css)$/.test(url.pathname)) return req.abort();
      const body=await readFile(new URL('../public'+url.pathname,import.meta.url));
      return req.respond({contentType:url.pathname.endsWith('.css')?'text/css':'text/javascript',body});
    });
    await page.goto(origin);
    const results=await page.evaluate(async()=>{
      const {initViewport2D}=await import('/viewport-2d.mjs');
      const q=s=>document.querySelector(s),notifications=[],pending=[],rows=[];
      Object.defineProperty(navigator,'mediaDevices',{value:{getUserMedia(){
        const prompt=Promise.withResolvers();
        pending.push(prompt);
        return prompt.promise;
      }}});
      const view=initViewport2D({notify:text=>notifications.push(text)});
      for (const action of ['pause','capture','destroy']) {
        view.resume();
        q('[data-ctrl-mode="camera"]').click();
        q('#vp2dMicBtn').click();
        if (action==='capture') window.__morphoLive2D.setDeterministic(true);
        else view[action]();
        const stopped=pending.map(()=>0);
        pending.splice(0).forEach(({resolve},i)=>resolve({getTracks:()=>[{stop(){stopped[i]++;}}]}));
        // Flush both delayed permissions and the resulting UI updates.
        await new Promise(resolve=>setTimeout(resolve,0));
        const active=q('[data-ctrl-mode].active')?.dataset.ctrlMode??null;
        const visible=Boolean(q('#vp2dMicBtn.active-emerald,#vp2dCamPreview:not([hidden]),#vp2dLipMeter:not([hidden])'));
        rows.push({stopped,active,visible});
        if (action==='capture') window.__morphoLive2D.setDeterministic(false);
      }
      return {rows,notifications};
    });
    assert.deepEqual(errors,[]);
    assert.deepEqual(results.notifications,[]);
    assert.deepEqual(results.rows,['mouse','manual',null].map(active=>({active,stopped:[1,1],visible:false})));
  });
