import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {encodeRgbaPng,decodePngToRgba} from '../scripts/mask-and-ratio-guides.mjs';
import {lockViewPixels,validateViewEdit} from '../scripts/view-pixel-lock.mjs';

const roles=['front','left','right','back'];
const box=[0,.2,.6,1];
test('edits allow only unique available directions and up to 16 nonempty normalized boxes per selected view',()=>{
  const edit={redrawViews:roles,redrawBoxes:{front:[box],back:Array(16).fill(box)}};
  assert.deepEqual(validateViewEdit(edit,roles),edit);
  validateViewEdit({redrawViews:['top','bottom']},[...roles,'top','bottom']);
  for (const input of [
    null,{},[],{redrawViews:'front'}, {redrawViews:[]}, {redrawViews:['left','left']},
    {redrawViews:['top']},{redrawViews:['left'],extra:true},{redrawViews:Array(1)},
    ...[null,[],{}, {right:[box]}, {left:[]}, {left:box}, {left:Array(17).fill(box)},
      ...[[0,0,1],[0,0,1,1,1],['0',0,1,1],[0,0,1,NaN],[0,0,1,Infinity],[-.1,0,1,1],
        [0,0,1,1.01],[.5,0,.5,1],[0,.8,1,.2]].map(b=>({left:[b]})),
    ].map(redrawBoxes=>({redrawViews:['left'],redrawBoxes})),
  ]) assert.throws(()=>validateViewEdit(input,roles),{code:'INVALID_REQUEST'});
});

async function fixture(t,source,candidate) {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'mg-pixel-lock-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const paths=['old','candidate','locked'].map(name=>path.join(dir,name+'.png'));
  await fs.writeFile(paths[0],source);
  await fs.writeFile(paths[1],candidate);
  return paths;
}

test('hard lock copies exactly the rectangle union after alignment, including alpha and hidden RGB',async t=>{
  const old=Uint8Array.from({length:8*6*4},(_,i)=>i%4===3?0:i);
  const next=Uint8Array.from(old,v=>255-v);
  const original=encodeRgbaPng(8,6,old);
  const paths=await fixture(t,original,encodeRgbaPng(8,6,next));
  const output=await lockViewPixels(...paths,[[.25,.25,.5,.5],[.375,.4,.75,1],[.99,0,1,.01]]);
  assert.equal(output,paths[2]);
  const {rgba}=decodePngToRgba(await fs.readFile(output));
  for (let y=0;y<6;y++) for (let x=0;x<8;x++) {
    const edit=(x>=2 && x<4 && y>=1 && y<3) || (x>=3 && x<6 && y>=2) || (x===7 && !y);
    const p=4*(y*8+x);
    assert.deepEqual(rgba.slice(p,p+4),(edit?next:old).slice(p,p+4));
  }
  assert.deepEqual(await fs.readFile(paths[0]),original);
  await assert.rejects(lockViewPixels(...paths,[[0,0,1,1]]),{code:'EEXIST'});
});

test('only an automatic correction can fall back to the aligned view when a box slices a continuous contour',async t=>{
  const make=(end,value)=>{
    const pixels=Buffer.alloc(32*32*4);
    for(let y=8;y<24;y++) for(let x=4;x<end;x++) pixels.set([value,0,0,255],4*(y*32+x));
    return encodeRgbaPng(32,32,pixels);
  };
  const old=make(10,20),next=make(28,50);
  for (const [base,proposal] of [[old,next],[next,old]]) {
    for (const box of [[0,0,.5,1],[.5,0,1,1],[0,0,1,.5]]) {
      const manual=await fixture(t,base,proposal),automatic=await fixture(t,base,proposal);
      const locked=await fs.readFile(await lockViewPixels(...manual,[box]));
      assert.notDeepEqual(locked,proposal);
      assert.deepEqual(await fs.readFile(await lockViewPixels(...automatic,[box],{auditRedraw:true})),proposal);
    }
  }
  // A real contour at a box boundary is not an introduced cut.
  const paths=await fixture(t,old,make(16,90));
  const locked=await fs.readFile(await lockViewPixels(...paths,[[.25,0,.5,1]],{auditRedraw:true}));
  const {rgba}=decodePngToRgba(locked);
  assert.equal(rgba[4*(32*12+5)],20);
  assert.equal(rgba[4*(32*12+14)],90);
});

test('resolution changes use alpha-aware scaling for boxed edits and byte-exact copies for full views',async t=>{
  const next=encodeRgbaPng(2,1,Uint8Array.from([240,50,10,255, 0,0,255,0]));
  const old=encodeRgbaPng(3,1,Buffer.alloc(12,77));
  const paths=await fixture(t,old,next);
  const locked=await fs.readFile(await lockViewPixels(...paths,[[1/3,0,2/3,1]]));
  const {width,height,rgba}=decodePngToRgba(locked);
  assert.deepEqual([width,height,...rgba],[3,1,77,77,77,77,240,50,10,128,77,77,77,77]);
  const full=await fixture(t,old,next);
  assert.deepEqual(await fs.readFile(await lockViewPixels(...full)),next);
});

test('decimal rectangle edges never leak a pixel due to floating point error',async t=>{
  const solid=value=>encodeRgbaPng(100,1,Buffer.alloc(400,value));
  const paths=await fixture(t,solid(2),solid(9));
  const {rgba}=decodePngToRgba(await fs.readFile(await lockViewPixels(...paths,[[.29,0,.55,1]])));
  assert.deepEqual(Buffer.from(rgba),Buffer.alloc(400,2).fill(9,4*29,4*55));
});

test('invalid rectangles and damaged PNGs do not produce an unlocked image',async t=>{
  const png=encodeRgbaPng(2,2,Buffer.alloc(16,123));
  const damaged=Buffer.from(png);
  damaged[damaged.length-1]^=1;
  const paths=await fixture(t,png,damaged);
  await assert.rejects(lockViewPixels(...paths,[]),{code:'INVALID_REQUEST'});
  await assert.rejects(lockViewPixels(...paths,[box]),{code:'ARTIFACT_CORRUPT'});
  await assert.rejects(fs.stat(paths[2]),{code:'ENOENT'});
});
