import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID as uuid} from 'node:crypto';
import Ajv2020 from '../desktop/node_modules/ajv/dist/2020.js';
import {wholeViewOrder} from '../public/production-budget.mjs';
import {digest} from '../scripts/master-schema.mjs';
import {createWorkerExecutor,validateWorkerCall,workerTools} from '../server/server-agent-runtime.mjs';

const name='worker_generate_views';
const jobFor=changes=>({kind:'produce',jobId:uuid(),epoch:0,baseDigest:digest('source'),
  stage:'whole_views',roles:wholeViewOrder,frontCameraRetry:true,...changes});
const inputFor=({stage,roles})=>({kind:stage,roles,brief:'Steel panels.',
  ...(stage==='whole_views' && roles.includes('top') && Object.fromEntries(roles.map(k=>[k,'Project '+k+'.'])))});
const layout=[
  {shape:'box',bounds:[0,0,1,1],tone:1},
  {shape:'taper',bounds:[0.2,0.1,0.8,1],tone:3},
  {shape:'ellipse',bounds:[0.3,0.25,0.7,0.65],tone:5}
];
const ajv=new Ajv2020({strict:true});
const four=['front','left','right','back'];

test('front layout is optional for a whole front camera retry, including legacy briefs',()=>{
  for(const roles of [four,wholeViewOrder,[...wholeViewOrder,'bottom']]) {
    const job=jobFor({roles}),input=inputFor(job);
    const schema=workerTools(job)[1].inputSchema,accepts=ajv.compile(schema);
    assert.ok(!schema.required.includes('frontLayout'));
    for(const args of [input,{...input,frontLayout:layout},{...input,frontLayout:Array(64).fill(layout[0])}]) {
      assert.ok(accepts(args),JSON.stringify(accepts.errors));
      validateWorkerCall(job,name,args);
    }
    const missing={...input,frontLayout:layout};
    delete missing[roles.includes('top')?'top':'brief'];
    assert.equal(accepts(missing),false);
    assert.throws(()=>validateWorkerCall(job,name,missing),{code:'INVALID_REQUEST'});
  }
});

test('a plan and an original-image detail are bounded whole-view inputs, never extra files or part inputs',()=>{
  const job=jobFor({frontCameraRetry:false}),input=inputFor(job);
  const good={bounds:[.32,0,.65,.25],description:'A blue hexagon with two ribbed fins.'};
  const accepts=ajv.compile(workerTools(job)[1].inputSchema);
  for (const extra of [{topLayout:layout},{sourceDetail:good},{topLayout:layout,sourceDetail:good}]) {
    const args={...input,...extra};
    assert.ok(accepts(args),JSON.stringify(accepts.errors));
    validateWorkerCall(job,name,args);
    for (const changes of [{stage:'part_design',roles:['design']},{stage:'part_views',roles:four},{roles:four}]) {
      const other=jobFor(changes),value={...inputFor(other),...extra};
      assert.equal(ajv.compile(workerTools(other)[1].inputSchema)(value),false);
      assert.throws(()=>validateWorkerCall(other,name,value),{code:'INVALID_REQUEST'});
    }
  }
  for (const extra of [{topLayout:[]},{topLayout:[{...layout[0],tone:6}]},...[null,{}, {...good,path:'other.png'},
    {...good,description:''},{...good,description:'a'.repeat(501)},{...good,bounds:[0,-.2,.3,1]}].map(sourceDetail=>({sourceDetail}))]) {
    assert.equal(accepts({...input,...extra}),false);
    assert.throws(()=>validateWorkerCall(job,name,{...input,...extra}),{code:'INVALID_REQUEST'});
  }
  for (const bounds of [[.6,.5,.4,.7],[0,0,.002,1],[0,0,.5,NaN]]) {
    assert.throws(()=>validateWorkerCall(job,name,{...input,sourceDetail:{...good,bounds}}),{code:'INVALID_REQUEST'});
  }
});

test('the trusted retry flag alone enables the field and only for whole views',()=>{
  for(const changes of [{frontCameraRetry:undefined},{frontCameraRetry:false},{frontCameraRetry:1},
    {frontCameraRetry:'true'},{stage:'part_design',roles:['design']},{stage:'part_views',roles:four}]) {
    const job=jobFor(changes),input=inputFor(job);
    const schema=workerTools(job)[1].inputSchema,accepts=ajv.compile(schema);
    assert.equal(schema.properties.frontLayout,undefined);
    assert.ok(accepts(input));
    validateWorkerCall(job,name,input);
    for(const extra of [{frontLayout:layout},{frontCameraRetry:true,frontLayout:layout}]) {
      const args={...input,...extra};
      assert.equal(accepts(args),false);
      assert.throws(()=>validateWorkerCall(job,name,args),{code:'INVALID_REQUEST'});
    }
  }
});

test('the tool schema rejects malformed primitives and the host checks rectangle ordering',()=>{
  const job=jobFor(),input=inputFor(job),accepts=ajv.compile(workerTools(job)[1].inputSchema);
  const box=layout[0];
  for(const frontLayout of [null,{},[],Array(65).fill(box),[null],[{}],[{...box,extra:0}],
    [{...box,shape:'line'}],[{...box,tone:'1'}],[{...box,tone:0}],[{...box,tone:6}],[{...box,tone:2.5}],
    [{...box,bounds:[0,0,1]}],[{...box,bounds:[0,0,1,1,1]}],[{...box,bounds:[-0.1,0,1,1]}],
    [{...box,bounds:[0,0,1,2]}],[{...box,bounds:[0,'0',1,1]}]]) {
    const args={...input,frontLayout};
    assert.equal(accepts(args),false);
    assert.throws(()=>validateWorkerCall(job,name,args),{code:'INVALID_REQUEST'});
  }
  for(const bounds of [[1,0,0,1],[0,1,1,1],[0,0,NaN,1]]) {
    assert.throws(()=>validateWorkerCall(job,name,{...input,frontLayout:[{...box,bounds}]}),{code:'INVALID_REQUEST'});
  }
});

test('a retry submits the ordered layout once and still rejects a second draft',async()=>{
  const job=jobFor(),received=[];
  const worker=createWorkerExecutor(job,{produce:async(ticket,input)=>{
    received.push(input.frontLayout);
    return {id:uuid(),stage:ticket.stage,digest:digest(input)};
  }});
  const call={name,callId:uuid(),args:{...inputFor(job),frontLayout:layout}};
  await assert.rejects(worker.execute({...call,args:{...call.args,frontLayout:[]}}),{code:'INVALID_REQUEST'});
  const reply=await worker.execute(call);
  assert.deepEqual(await worker.execute(call),reply);
  await assert.rejects(worker.execute({...call,callId:uuid()}),{code:'INVALID_STATE'});
  assert.deepEqual(received,[layout]);
});
