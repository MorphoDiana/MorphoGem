import test from 'node:test';
import assert from 'node:assert/strict';
import {alphaBounds,pngSize} from '../public/workshop-spine.mjs';
import {createWorkshopMaster} from '../public/workshop-master.mjs';

test('Spine layer trim preserves offset, isolated pixels, soft edges and empty-layer errors',()=>{
  const image={width:5,height:4,data:new Uint8Array(5*4*4)};
  image.data[0]=255;
  assert.throws(()=>alphaBounds(image));
  image.data[(5*3+4)*4+3]=1;
  assert.deepEqual(alphaBounds(image),{x:4,y:3,width:1,height:1});
  image.data[(5+2)*4+3]=255;
  assert.deepEqual(alphaBounds(image),{x:2,y:1,width:3,height:3});
});

test('Spine preflights RGBA PNG dimensions before decoding',()=>{
  const bytes=new Uint8Array(33);
  bytes.set([137,80,78,71,13,10,26,10,0,0,0,13,73,72,68,82,0,0,16,0,0,0,0,1,8,6]);
  assert.deepEqual(pngSize(bytes.buffer),{width:4096,height:1});
  assert.throws(()=>pngSize(bytes.slice(0,32).buffer));
  for (const [index,value] of [[0,0],[14,0],[24,16],[25,2],[18,0],[19,1],[23,0]]) {
    const invalid=bytes.slice();
    invalid[index]=value;
    assert.throws(()=>pngSize(invalid.buffer));
  }
});

test('Spine Master freezes layer order and bytes, confirms each request and drops stale project submissions',async t=>{
  let generation=0,confirmed=false,spine=null;
  const sent=[];
  const state={name:'fin',x:20,y:15,png:'YWJj'};
  const tail={name:'tail',x:10,y:5,png:'ZGVm'};
  t.mock.method(globalThis,'fetch',async url=>{
    assert.equal(url,'/api/project-skills?projectId=fish');
    return Response.json({activeGroupId:'ocean'});
  });
  globalThis.confirm=message=>{
    assert.match(message,/图片留在本机|images stay local/);
    assert.doesNotMatch(message,/YWJj|ZGVm/);
    return confirmed;
  };
  t.after(()=>delete globalThis.confirm);
  const send=createWorkshopMaster({
    scope:()=>({generation,id:'fish'}),valid:s=>s.generation===generation,
    selection:()=>({spine}),confirmEachStage:async()=>true,
    submit:async(params,body,agent)=>{sent.push({params,body:JSON.parse(body),agent});return {id:1};},
  });
  await assert.rejects(send('spine','swim'));
  spine={width:640,height:480,layers:[{...tail,image:{localOnly:true}},{...state}]};
  assert.equal(await send('spine','swim'),null);
  confirmed=true;
  const first=send('spine',' swim ');
  spine.layers.reverse();
  spine.layers[0].x=90;
  assert.equal((await first).id,1);
  const stale=send('spine','hover');
  generation++;
  assert.equal(await stale,null);
  assert.deepEqual(sent,[{params:{kind:'spine',name:'swim.json',groupId:'ocean'},agent:true,
    body:{prompt:'swim',width:640,height:480,layers:[tail,state]}}]);
});
