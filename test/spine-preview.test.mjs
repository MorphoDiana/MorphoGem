import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFile} from 'node:fs/promises';
import {parseSpinePreview,poseSpinePreview} from '../public/spine-preview.mjs';
import {compileSpine} from '../server/workshop-spine.mjs';

function fixture() {
  return {
    skeleton:{spine:'3.8.75',width:100,height:100},
    bones:[{name:'root',x:50,y:50},{name:'tip',parent:'root',x:10}],
    slots:[
      {name:'base',bone:'root',attachment:'part_01'},
      {name:'cloth',bone:'tip',attachment:'part_02'},
    ],
    skins:[{name:'default',attachments:{
      base:{part_01:{x:-24,y:20,width:20,height:20}},
      cloth:{part_02:{type:'mesh',uvs:[0,0,1,0,1,1,0,1],triangles:[0,1,2,0,2,3],
        vertices:[2,0,0,0,.25,1,-10,0,.75, 1,1,10,0,1, 1,1,10,-20,1, 1,0,0,-20,1]}},
    }}],
    animations:{
      turn:{bones:{
        root:{translate:[{},{time:2,x:20}]},
        tip:{rotate:[{},{time:2,angle:180}],scale:[{},{time:2,x:2,y:2}]},
      }},
      idle:{bones:{root:{rotate:[{time:1,angle:170},{time:2,angle:-170}]}}},
    },
  };
}

test('Spine preview composes local poses in Y-up space and blends packed bone weights',()=>{
  const model=parseSpinePreview(fixture());
  const [turn,idle]=model.clips;
  assert.deepEqual(model.layers.map(l=>l.path),['images/part_01.png','images/part_02.png']);
  assert.equal(turn.duration,2);
  assert.deepEqual(poseSpinePreview(model,turn,0).vertices[1],[
    {x:50,y:50},{x:70,y:50},{x:70,y:30},{x:50,y:30},
  ]);
  const pose=poseSpinePreview(model,turn,1);
  assert.equal(pose.bones[1].tx,70);
  assert.equal(pose.bones[1].b,1.5);
  assert.deepEqual(pose.vertices[1][0],{x:67.5,y:38.75});
  assert.equal(poseSpinePreview(model,turn,2).bones[0].tx,70);
  assert.equal(poseSpinePreview(model,idle,.5).bones[1].tx,60);
  assert.equal(poseSpinePreview(model,idle,1.5).bones[1].tx,40);
});

test('Workshop export restores the original layer bounds and holds the final key of shorter tracks',()=>{
  const layout={width:512,height:256,layers:[
    {name:'body',x:120,y:64,width:200,height:100},
    {name:'ribbon',x:80,y:32,width:160,height:64},
  ]};
  const {data}=compileSpine(layout,{
    bones:[{name:'tip',parent:'body',x:160,y:64},{name:'body',parent:'root',x:220,y:80}],
    bindings:[{bone:'body'},{bone:'body',bend:'tip'}],
    animations:[{name:'bob',tracks:[
      {bone:'body',keys:[[0,0],[1,0,0,10]]},
      {bone:'tip',keys:[[0,0],[2,40]]},
    ]}],
  });
  const model=parseSpinePreview(data);
  const sample=t=>poseSpinePreview(model,model.clips[0],t);
  const rest=sample(0);
  assert.equal(rest.bones[1].ty+model.layers[0].y,256-64-50);
  rest.vertices[1].forEach(({x,y},i)=>{
    const {uvs}=model.layers[1].mesh;
    assert.ok(Math.abs(x-(80+160*uvs[2*i]))<1e-6);
    assert.ok(Math.abs(y-(256-32-64*uvs[2*i+1]))<1e-6);
  });
  assert.equal(sample(1.5).bones[1].ty,rest.bones[1].ty+10);
  assert.ok(Math.abs(sample(1.5).bones[2].b-.5)<1e-6);
});

test('Spine preview rejects invalid binding, texture paths, geometry and timelines before playback',()=>{
  for (const change of [
    d=>d.skeleton.width=90000,
    d=>d.bones[1].parent='tip',
    d=>d.slots[0].attachment='../part_01',
    (d,m)=>m.vertices[1]=3,
    (d,m)=>m.vertices[4]=.5,
    (d,m)=>m.vertices.pop(),
    (d,m)=>m.uvs[2]=NaN,
    (d,m)=>m.triangles[2]=4,
    d=>d.animations.idle.bones.root.rotate.reverse(),
    d=>d.animations.turn.bones.tip.scale[0].x='2',
  ]) {
    const data=fixture();
    change(data,data.skins[0].attachments.cloth.part_02);
    assert.throws(()=>parseSpinePreview(data));
  }
});

const chrome=process.env.MORPHOGEM_TEST_CHROME;
test('Spine ZIP preview paints regions and weighted meshes, scrubs, switches clips and releases bitmaps',
  {skip:!chrome},async t=>{
  const {launch}=createRequire(new URL('../tripo_mcp/package.json',import.meta.url))('puppeteer-core');
  const browser=await launch({headless:true,executablePath:chrome});
  t.after(()=>browser.close());
  const page=await browser.newPage();
  // Serve just the frontend modules from a local fixture, without a user session or provider.
  const origin='http://localhost:37892';
  await page.setRequestInterception(true);
  page.on('request',async req=>{
    const url=new URL(req.url());
    if (url.origin!==origin) return req.abort();
    if (url.pathname==='/') return req.respond({contentType:'text/html',
      body:'<div id="root" style="width:500px;height:540px"><i></i></div>'});
    if (!/^\/(?:live2d\/|vendor\/)?[\w.-]+\.m?js$/.test(url.pathname)) return req.abort();
    const body=await readFile(new URL('../public'+url.pathname,import.meta.url));
    return req.respond({contentType:'text/javascript',body});
  });
  await page.goto(origin);
  const result=await page.evaluate(async data=>{
    const {createSpinePreview}=await import('/spine-preview.mjs');
    const {zipStoreBytes}=await import('/mgem-project.mjs');
    const {setLocale}=await import('/i18n.mjs');
    const tile=async color=>{
      const c=new OffscreenCanvas(20,20),ctx=c.getContext('2d');
      ctx.fillStyle=color;
      ctx.fillRect(0,0,20,20);
      return new Uint8Array(await (await c.convertToBlob()).arrayBuffer());
    };
    const bytes=zipStoreBytes({'skeleton.json':new TextEncoder().encode(JSON.stringify(data)),
      'images/part_01.png':await tile('red'),'images/part_02.png':await tile('blue')});
    const decoded=[];
    const decode=window.createImageBitmap.bind(window);
    window.createImageBitmap=async blob=>{
      const image=await decode(blob);
      decoded.push(image);
      return image;
    };
    const root=document.getElementById('root'),preview=createSpinePreview(root);
    await preview.load(bytes);
    const $=sel=>root.querySelector(sel);
    const slider=$('[type=range]'),canvas=$('canvas'),select=$('select');
    slider.value=0;
    slider.dispatchEvent(new Event('input'));
    const pixel=(x,y)=>{
      const zoom=.9*Math.min(canvas.width,canvas.height)/100;
      return [...canvas.getContext('2d').getImageData(canvas.width/2+(x-50)*zoom,canvas.height/2-(y-50)*zoom,1,1).data];
    };
    const base=pixel(26,70),cloth=pixel(56,38);
    slider.value=1;
    slider.dispatchEvent(new Event('input'));
    const moved=pixel(43,70),scrub=$('span').textContent;
    select.selectedIndex=1;
    select.dispatchEvent(new Event('change'));
    $('[type=checkbox]').click();
    setLocale('zh-CN');
    const reset=slider.value,paused=$('button').textContent;
    $('button').click();
    setLocale('en');
    const playing=$('button').textContent;
    const reloading=preview.load(bytes);
    preview.destroy();
    await reloading;
    return {base,cloth,moved,scrub,reset,paused,playing,released:decoded.every(i=>i.width===0),
      kept:root.innerHTML};
  },fixture());
  assert.deepEqual(result,{base:[255,0,0,255],cloth:[0,0,255,255],moved:[255,0,0,255],
    scrub:'1.00 / 2.00 s',reset:'0',paused:'播放',playing:'Pause',released:true,kept:'<i></i>'});
});
