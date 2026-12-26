import test from 'node:test';
import assert from 'node:assert/strict';
import {createWorkshopMaster,validExpressionPreset} from '../public/workshop-master.mjs';
import {createTaskCenter} from '../public/workshop-tasks.mjs';

function workshop(t) {
  const state={id:'demo',generation:1,ask:false,confirmed:false,submissions:[],dialogs:[]};
  const form={model:'@demo',facing:'-Z',ratio:'6.5'};
  const model={name:'archer.glb',bytes:new Uint8Array([2,3])};
  const keys=['0/0/Blink','0/1/Smile'];
  t.mock.method(globalThis,'fetch',async url=>{
    assert.equal(url,'/api/project-skills?projectId=demo');
    return Response.json({activeGroupId:'team',groups:[{groupId:'team',name:'Studio'}]});
  });
  globalThis.confirm=message=>{state.dialogs.push(message);return state.confirmed;};
  t.after(()=>delete globalThis.confirm);
  const send=createWorkshopMaster({
    scope:()=>({id:state.id,generation:state.generation}),
    valid:s=>s.id===state.id && s.generation===state.generation,
    selection:()=>({form,model,keys}),
    confirmEachStage:async()=>state.ask,
    submit:async(params,body,agent,options)=>{
      state.submissions.push({params,body,agent,options});
      return {id:state.submissions.length,kind:params.kind};
    },
  });
  return {state,form,model,keys,send};
}

test('Each workshop sends its own immutable request, without a default dialog or modeling calls',async t=>{
  const {state,form,model,keys,send}=workshop(t);
  const jobs=[send('motion','wave / turn'),send('rig','fit the cloak'),send('expression','smile softly')];
  form.facing='+Z';
  form.model='next';
  assert.deepEqual((await Promise.all(jobs)).map(j=>j.kind),['motion','rig','expression']);
  assert.deepEqual(state.dialogs,[]);
  for (const row of state.submissions) {
    assert.equal(row.agent,true);
    assert.equal(row.params.groupId,'team');
    assert.equal(row.options.showJobs,false);
  }
  const [motion,rig,expression]=state.submissions;
  assert.equal(motion.params.name,'wave _ turn.json');
  assert.deepEqual(JSON.parse(motion.body),{prompt:'wave / turn'});
  assert.equal(rig.body,model.bytes);
  assert.deepEqual(rig.params,{kind:'rig',name:model.name,profile:'agent',facing:'-Z',
    headRatio:'6.5',instructions:'fit the cloak',groupId:'team'});
  assert.deepEqual(JSON.parse(expression.body),{modelId:'@demo',keys,prompt:'smile softly'});
});

test('Optional workshop confirmation is per submission, and project changes abandon pending admissions',async t=>{
  const {state,send}=workshop(t);
  state.ask=true;
  assert.equal(await send('motion','bow',{showJobs:true}),null);
  assert.equal(state.submissions.length,0);
  assert.match(state.dialogs[0],/Studio/);
  state.confirmed=true;
  await send('motion','bow',{showJobs:true});
  assert.equal(state.submissions[0].options.showJobs,true);
  await send('expression','blink',{confirmEachStage:false});
  assert.equal(state.dialogs.length,2);
  const pending=send('motion','turn');
  state.generation++;
  assert.equal(await pending,null);
  assert.equal(state.dialogs.length,2);
  assert.equal(state.submissions.length,2);
});

test('Workshop admission rejects missing assets, invalid options and out-of-scope modes',async t=>{
  const {state,send,form,keys,model}=workshop(t);
  await assert.rejects(send('canvas','start modeling'));
  await assert.rejects(send('motion',' '));
  await assert.rejects(send('expression','x'.repeat(1601)));
  form.ratio='10';
  await assert.rejects(send('rig','fit'));
  form.ratio='';
  model.bytes=null;
  await assert.rejects(send('rig','fit'));
  keys.length=0;
  await assert.rejects(send('expression','smile'));
  assert.equal(state.submissions.length,0);
  assert.ok(validExpressionPreset({modelId:'@demo',weights:{'0/1/smile':.5}}));
  for (const weights of [{},[],{'bad':.1},{'0/1/smile':-1},{'0/1/smile':Infinity}])
    assert.ok(!validExpressionPreset({modelId:'@demo',weights}));
});

test('A busy modeling session leaves workshop submissions and histories isolated',async t=>{
  const win=globalThis.window=new EventTarget();
  const panel={close(){},classList:{toggle(){}}};
  globalThis.document={getElementById:()=>panel,createElement:()=>panel,body:{append(){}}};
  t.after(()=>{delete globalThis.window; delete globalThis.document;});
  let tick;
  t.mock.method(globalThis,'setInterval',fn=>{tick=fn;});
  t.mock.method(globalThis,'setTimeout',()=>{});
  const sent=[];
  const refreshed=Promise.withResolvers();
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    const request=new URL(url,'http://localhost');
    assert.equal(request.pathname,'/api/workshop/jobs');
    assert.equal(request.searchParams.get('projectId'),'project');
    if (options.method==='POST') {
      assert.equal(options.headers['X-Workshop-Agent'],'confirm-once');
      const job={...Object.fromEntries(request.searchParams),id:String(sent.length),status:'queued'};
      sent.push(job);
      return Response.json({job});
    }
    return Response.json({jobs:sent.map(j=>({...j,status:'completed'}))});
  });
  const tasks=createTaskCenter({
    hooks:{toast(){}},canvas:{},taskState:()=>({busy:true}),scope:()=>({id:'project'}),valid:()=>true,
  });
  const submit=kind=>tasks.submit({kind},'{}',true,{prompt:kind+' prompt',showJobs:false});
  await submit('motion');
  await submit('expression');
  assert.equal(tasks.masterJobs('rig').length,0);
  assert.equal(tasks.masterJobs('motion')[0].status,'queued');
  assert.equal(tasks.masterJobs('motion')[0].projectId,'project');
  win.addEventListener('morphogem-workshop-jobs-change',refreshed.resolve,{once:true});
  tick();
  await refreshed.promise;
  assert.equal(tasks.masterJobs('motion')[0].status,'completed');
  assert.equal(tasks.masterJobs('expression')[0].projectId,'project');
  assert.equal(tasks.masterJobs('expression')[0].prompt,'expression prompt');
  assert.equal(tasks.masterJobs('motion').length,1);
  tasks.reset();
  assert.equal(tasks.masterJobs('motion').length,0);
});
