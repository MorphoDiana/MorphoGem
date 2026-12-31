import test from 'node:test';
import assert from 'node:assert/strict';
import {frontProjectionGuide,validFrontLayout} from '../scripts/front-projection-guide.mjs';
import {decodePngToRgba} from '../scripts/mask-and-ratio-guides.mjs';
import {validatePng} from '../scripts/agent-artifacts.mjs';

const box={shape:'box',bounds:[0,0,1,1],tone:3};

test('front layout accepts only bounded data for 1 to 64 primitives',()=>{
  assert.equal(validFrontLayout([box]),true);
  assert.equal(validFrontLayout(Array(64).fill(box)),true);
  for (const bad of [undefined,null,[],Array(1),Array(65).fill(box),[null],[{}],
    [{...box,text:'caption'}],[{...box,shape:'triangle'}],
    ...[0,6,1.5,'3',NaN].map(tone=>[{...box,tone}]),
    ...[[0,0,0,1],[0,.6,1,.5],[-.1,0,1,1],[0,0,1,1.1],[0,0,1,Infinity],[0,0,.5],
      [0,0,1,1,1],[0,0,'1',1],Array(4)].map(bounds=>[{...box,bounds}]),
  ]) assert.equal(validFrontLayout(bad),false);
  assert.throws(()=>frontProjectionGuide({},[{...box,tone:0}]),{code:'INVALID_REQUEST'});
});

function raster(source,layout) {
  const png=frontProjectionGuide(source,layout);
  assert.ok(Buffer.isBuffer(png));
  validatePng(png);
  const {width,height,rgba}=decodePngToRgba(png);
  assert.deepEqual([width,height],[1024,1024]);
  const pixel=(x,y)=>[...rgba.subarray((y*width+x)*4,(y*width+x)*4+4)];
  const level=(x,y)=>rgba[(y*width+x)*4+1];
  return {png,pixel,level};
}

test('layout bounds refer to the centred XZ rectangle and nearer primitives cover farther ones',()=>{
  const source={dimensions:[8,12,4]};
  const layout=[{shape:'taper',bounds:[0,0,.5,1],tone:2},
    {shape:'box',bounds:[.5,0,1,1],tone:5},{shape:'ellipse',bounds:[.25,.2,.75,.8],tone:1}];
  const snapshot=structuredClone(layout);
  const {pixel,level}=raster(source,layout);
  const white=[255,255,255,255];
  // Projected frame is about [61,287] to [963,737]. The taper narrows upwards.
  assert.deepEqual(pixel(800,285),white);
  assert.deepEqual(pixel(800,739),white);
  assert.deepEqual(pixel(964,512),white);
  assert.deepEqual(pixel(80,300),white);
  assert.ok(level(80,710)<150 && level(200,300)<150);
  assert.ok(level(950,512)>200 && level(950,512)<235);
  assert.ok(level(512,512)<120 && level(700,395)>200,'ellipse has curved edges and obscures both layers');
  const [r,g,b,a]=pixel(512,512);
  assert.ok(r<g && g<b && b-r<35 && a===255);
  assert.deepEqual(layout,snapshot);
});

test('a measured top aspect fits the occupied plan, excluding uneven layout margins',()=>{
  const source={dimensions:[10,10,4.6]};
  const layout=[{shape:'ellipse',bounds:[.08,.12,.86,.81],tone:3},
    {...box,bounds:[.35,.04,.55,.25]},{...box,bounds:[.4,.75,.6,.88]}];
  const before=structuredClone(layout);
  function footprint(aspect) {
    const {width,height,rgba}=decodePngToRgba(frontProjectionGuide(source,layout,{role:'top',aspect}));
    let left=width,right=0,top=height,bottom=0;
    for (let y=0;y<height;y++) for (let x=0;x<width;x++) {
      if (rgba[4*(y*width+x)+1]===255) continue;
      left=Math.min(left,x); right=Math.max(right,x);
      top=Math.min(top,y); bottom=Math.max(bottom,y);
    }
    return {aspect:(right-left+1)/(bottom-top+1),cx:(left+right+1)/2,cy:(top+bottom+1)/2};
  }
  assert.ok(Math.abs(footprint().aspect-.78/.84)<.003,'unmeasured plans keep the original margins');
  for (const target of [1.114,.82]) {
    const {aspect,cx,cy}=footprint(target);
    assert.ok(Math.abs(aspect-target)<.003,`expected ${target}, got ${aspect}`);
    assert.ok(Math.abs(cx-512)<=1 && Math.abs(cy-512)<=1);
  }
  assert.deepEqual(layout,before);
});

test('the projection uses world XZ, local bottom centres, uniform scale, rotations and mirrored placements',()=>{
  const source={dimensions:[8,4,4],parts:[
    {id:'base',dimensions:[8,4,1],placement:{position:[0,0,0]}},
    {id:'mast',dimensions:[1,4,6],placement:{position:[2,0,1],rotation:[0,0,90],scale:.5}},
    {id:'pair',mirrorOf:'mast'},
    {id:'missing',dimensions:[8,4,4]},
  ]};
  const before=structuredClone(source);
  const {level}=raster(source);
  // After yaw, the two 2 m wide masts occupy [-3,-1] and [1,3] above the base.
  for (const x of [2.8,1.2,-1.2,-2.8]) {
    const px=Math.round(512+1024*.88*x/8);
    assert.ok(level(px,300)<235 && level(px,600)<235);
  }
  assert.equal(level(512,600),255);
  assert.equal(level(100,512),255);
  assert.ok(level(100,630)<235);
  assert.equal(level(512,745),255);
  assert.deepEqual(source,before);
});

test('front visibility uses depth per pixel, even when turned slabs intersect',()=>{
  const parts=[{id:'flat',dimensions:[6,.2,2],placement:{position:[0,0,0]}},
    {id:'turned',dimensions:[6,.2,2],placement:{position:[0,0,0],rotation:[0,0,30]}}];
  const source={dimensions:[6,4,2],parts};
  const {level,png}=raster(source);
  assert.deepEqual(frontProjectionGuide({...source,parts:[...parts].reverse()}),png);
  assert.equal(level(750,512),level(925,512),'flat slab is nearer on the right');
  assert.notEqual(level(260,512),level(95,512),'turned slab is nearer on the left');
  const near={id:'near',dimensions:[2,1,2],placement:{position:[0,-1,0]}};
  const far={id:'far',dimensions:[2,1,2],placement:{position:[0,1,0]}};
  assert.deepEqual(frontProjectionGuide({...source,parts:[near,far]}),
    frontProjectionGuide({...source,parts:[near]}));
});

test('insufficient part measurements produce one unadorned envelope, with no inferred features',()=>{
  const source={dimensions:[2,8,4],parts:[{name:'fortress'},{id:'pin',size:1}]};
  const {png,level}=raster(source);
  assert.deepEqual(png,frontProjectionGuide(source,[box]));
  assert.deepEqual(png,frontProjectionGuide({parts:[{dimensions:source.dimensions}]},[box]));
  assert.equal(level(285,512),255);
  assert.equal(level(512,60),255);
  assert.ok(level(300,512)<225 && level(512,70)<225);
});
