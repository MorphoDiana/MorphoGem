import test from 'node:test';
import assert from 'node:assert/strict';
import {attachAgentFlow} from '../public/agent-flow-controller.mjs';
import {getLocale,setLocale} from '../public/i18n.mjs';

function fixture(t) {
  const locale=getLocale();
  setLocale('zh-CN');
  t.after(()=>setLocale(locale));
  const project={id:'A',nodeGraph:{nodes:[],edges:[]}};
  const panel={hidden:false}, button={setAttribute(){}};
  const root={classList:{toggle(){}},querySelector:id=>id==='#ngAgentFlow' ? panel : button};
  const graph={
    clear(){ this.view=null; },
    syncSettings(){},
    update(next){
      if (next.steps.some(s=>s.id==='broken')) throw Error('bad row at /private/path');
      this.view=next;
    },
  };
  const flow=attachAgentFlow({root,hooks:{get:()=>({project})},fileUrl:doc=>doc?.path,
    onToggle(){},createGraph:(_,actions)=>{graph.refine=actions.onRefine;return graph;}});
  t.after(()=>flow.show(false));
  const request=t.mock.method(globalThis,'fetch',()=>{ throw Error('offline /private/path'); });
  async function poll(response) {
    if (response) request.mock.mockImplementationOnce(async()=>response);
    await flow.refresh();
    return graph.view;
  }
  return {project,graph,poll,request};
}

const trace=(props={})=>Response.json({projectId:'A',key:'workspace',steps:[{id:'clay'}],...props});

test('first trace failure shows a safe reason and retries without pretending to have history',async t=>{
  const {poll,project}=fixture(t);
  project.nodeGraph.nodes.push({type:'source_image',data:{image:{path:'input.png'}}});
  const first=await poll(Response.json({code:'LINEAGE_INVALID',error:'bad /private/path'},{status:400}));
  assert.match(first.activity,/HTTP 400.*LINEAGE_INVALID.*正在重试/);
  assert.doesNotMatch(first.activity,/private|上次/);
  assert.equal(first.sourceUrl,'input.png');
  assert.equal(first.busy,true);
  assert.match((await poll(new Response('not JSON',{status:503}))).activity,/HTTP 503/);
  assert.match((await poll(new Response('not JSON'))).activity,/响应格式错误/);
  assert.match((await poll(trace({projectId:'B'}))).activity,/工程不匹配/);
  assert.equal((await poll(trace({activity:'恢复'}))).activity,'恢复');
});

test('failed polls and rendering keep the last successful graph until recovery',async t=>{
  const {poll,graph}=fixture(t);
  const first=await poll(trace({warnings:[{code:'A'},{code:'B'}],activity:'正在建模'}));
  assert.match(first.activity,/2 条记录校验未通过，已隐藏.*正在建模/);
  for (const [response,reason] of [
    [undefined,/连接失败/],
    [Response.json({code:'/private/path'},{status:409}),/HTTP 409/],
    [trace({steps:[{id:'broken'}]}),/绘制失败/],
    [trace({steps:null}),/响应格式错误/],
  ]) {
    const stale=await poll(response);
    assert.equal(stale.key,first.key);
    assert.deepEqual(stale.steps,first.steps);
    assert.equal(stale.busy,true);
    await assert.rejects(graph.refine({key:first.key}),/请刷新/);
    assert.match(stale.activity,reason);
    assert.match(stale.activity,/显示上次记录.*正在重试/);
    assert.doesNotMatch(stale.activity,/private/);
  }
  const recovered=await poll(trace({steps:[{id:'new'}],warnings:[],activity:'完成'}));
  assert.deepEqual(recovered.steps,[{id:'new'}]);
  assert.equal(recovered.activity,'完成');
  assert.equal(recovered.busy,false);
});

test('losing a trace freezes the last confirmed duration until the next live snapshot',async t=>{
  const {poll}=fixture(t);
  const running={running:true,ticking:true,activeMs:12000,startedAt:50,activeNodes:[{stage:'clay'}],
    parallel:{parts:[{partId:'body',status:'running'}]}};
  await poll(trace(running));
  const stale=await poll();
  assert.equal(stale.busy,true);
  assert.equal(stale.running,false);
  assert.equal(stale.ticking,false);
  assert.equal(stale.activeMs,12000);
  assert.deepEqual(stale.activeNodes,[]);
  assert.equal(stale.parallel,null);
  assert.equal((await poll(trace(running))).running,true);
});

test('a project switch clears cached records and ignores late responses',async t=>{
  const {poll,project,graph,request}=fixture(t);
  await poll(trace());
  const pending=Promise.withResolvers();
  request.mock.mockImplementationOnce(()=>pending.promise);
  const old=poll();
  project.id='B';
  await poll();
  assert.equal(graph.view,null);
  pending.resolve(trace());
  await old;
  assert.equal(graph.view,null);
  const failure=await poll();
  assert.equal(failure.projectId,'B');
  assert.equal(failure.key,undefined);
  assert.deepEqual(failure.steps,[]);
  assert.doesNotMatch(failure.activity,/上次/);
});
