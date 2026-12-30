import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import * as graph from '../public/node-graph.mjs';
import {createNewProject, packProject, unpackProject} from '../public/mgem-project.mjs';
import {imageAttemptMicros} from '../public/production-budget.mjs';

const source = name => readFileSync(new URL(`../public/${name}.mjs`, import.meta.url), 'utf8');
const noop = () => {};
function browser() {
  const elements = new Map();
  function select(id) {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  }
  function element() {
    return {children: [], options: [], style: {}, dataset: {}, classList: {toggle: noop},
      setAttribute: noop, querySelector: select, append(...items) { this.children.push(...items); },
      replaceChildren(...items) { this.children = items; }};
  }
  return {...graph, imageAttemptMicros, select, document: {querySelector: select, createElement: element},
    window: {addEventListener: noop}, tr: (_, en) => en, getLocale: () => 'en', onLocaleChange: noop};
}

function consoleFixture(probe = () => new Promise(noop), hooks = {}, locale = 'en') {
  const ctx = browser();
  if (locale === 'zh-CN') Object.assign(ctx, {tr: zh => zh, getLocale: () => locale});
  ctx.hooks = hooks;
  ctx.fetch = url => url === '/api/agy/status' ? probe() : new Promise(noop);
  let stream;
  ctx.EventSource = class { constructor() { stream = this; } };
  const src = source('agy-sessions-ui');
  const ui = vm.runInNewContext(src.slice(src.indexOf('export function')).replace('export function', 'function') + '\ninitAgySessionsUI(hooks)', ctx);
  ui.openDrawer('master');
  return {ui, ctx, $: ctx.select, emit: payload => stream.onmessage({data: JSON.stringify({stage: 'master', ...payload})})};
}

test('unified AI console removes sub-session tabs, Goal controls and mode switcher, and sends hybrid requests directly', async () => {
  const src = source('agy-sessions-ui');
  assert.equal(src.includes('id="agyStageTabs"'), false, 'Sub-session tabs must be removed from UI');
  assert.equal(src.includes('id="agyGoalControlBar"'), false, 'Goal mode controls must be removed from UI');
  assert.equal(src.includes('id="agyMasterMode"'), false, 'Dual-mode switcher must be removed from UI');
  const calls = [];
  const {ui, $, emit} = consoleFixture(undefined, {
    runAgyMaster: options => calls.push({...options}),
  });
  $('#agyFollowupInput').value = '  build character  ';
  await $('#agyFollowupForm').onsubmit({preventDefault: noop});
  assert.deepEqual(calls.pop(), {userMessage: 'build character', blenderAgent: true});

  // Tripo auth pause system message renders actionable Tripo login shortcut button
  emit({event: 'session-state', session: {stage: 'master', status: 'completed', logs: [{kind: 'error', text: 'TRIPO_AUTH_REQUIRED: please sign in to Tripo'}]}});
  const log = $('#agyLogViewport');
  assert.match(log.children[0].children[0].textContent, /TRIPO_AUTH_REQUIRED/);
  assert.match(log.children[0].children[1].textContent, /Tripo/i);
});

test('a paused modeling ledger retains the unsent draft instead of swallowing it',async()=>{
  const calls=[];
  const {ui,$}=consoleFixture(undefined,{runAgyMaster:x=>calls.push(x)});
  ui.getMasterPlaneState().data={state:'PAUSED'};
  $('#agyFollowupInput').value='keep my note';
  await $('#agyFollowupForm').onsubmit({preventDefault:noop});
  assert.deepEqual(calls,[]);
  assert.equal($('#agyFollowupInput').value,'keep my note');
});

test('budget errors explain the applicable limit without a CLI settings shortcut', async () => {
  for (const locale of ['en','zh-CN']) {
    const {ui, $, emit} = consoleFixture(undefined, {}, locale);
    await ui.refreshStatus({installed:false});
    const plane = ui.getMasterPlaneState();
    const log = $('#agyLogViewport');
    const error = text => emit({event:'session-state',session:{stage:'master',taskId:'task',status:'error',logs:[{kind:'error',text}]}});
    error('PROVIDER_UNAVAILABLE');
    assert.equal(log.children[0].children[1].textContent,'CLI · API Keys');
    const en = locale === 'en';
    for (const [issue,expected] of [
      ['stage',en ? /all production or review attempts/ : /制作或审核次数已用完/],
      ['image',en ? /\$0\.50.*no image CLI.*separate image budget/ : /生图 API.*0\.50.*没有可用的 CLI.*单独授权生图预算/],
      ['job',en ? /exceeded its job reservation/ : /单步预留不足/],
      ['task',en ? /remaining task budget/ : /任务剩余额度不足/],
      [null,en ? /task budget and this step/ : /任务总限额和当前作业的单步预留/],
    ]) {
      Object.assign(plane,{taskId:'task',data:{state:'PAUSED',budgetIssue:issue,pendingReasons:['BUDGET_EXHAUSTED'],
        resumeGate:{kind:'resume',gateId:'44444444-4444-4444-8444-444444444444',decisionId:null,evidenceDigest:'d'.repeat(64)}}});
      error('whole_views · BUDGET_EXHAUSTED');
      assert.equal(log.children[0].children.length,1);
      assert.match(log.children[0].children[0].textContent,/BUDGET_EXHAUSTED/);
      assert.match(log.children[0].children[0].textContent,expected);
      assert.match($('#agyMilestoneHost').children.at(-1).children[1].textContent,expected);
    }
    plane.data.budgetIssue='task';
    plane.data.resumeGate=null;
    plane.data.repairJobs={required:4,remaining:2};
    error('material · BUDGET_EXHAUSTED');
    assert.match($('#agyMilestoneHost').children.at(-1).children[1].textContent,
      en?/independent reviews.*4 jobs.*2 left.*did not start/:/独立复审.*4 个作业.*还剩 2 个.*未启动/);
  }
});

test('a stage limit without a resume gate explains the last failed view and keeps the draft', async () => {
  for (const locale of ['en', 'zh-CN']) {
    const en = locale === 'en', messages = [];
    const {ui, $, emit} = consoleFixture(undefined, {toast: text => messages.push(text)}, locale);
    const plane = ui.getMasterPlaneState(), host = $('#agyMilestoneHost');
    const data = {state:'PAUSED',budgetIssue:'stage',pendingReasons:['BUDGET_EXHAUSTED'],resumeGate:null,
      stageBudget:{stage:'whole_views',partId:null,kind:'produce',used:5,limit:5,
        lastError:'QUALITY_FAILED',view:'front',area:'orientation'}};
    Object.assign(plane,{taskId:'task',data});
    const render = () => emit({event:'session-state',session:{taskId:'task',logs:[{kind:'error',text:'BUDGET_EXHAUSTED'}]}});
    render();
    assert.equal(host.hidden,false);
    assert.equal(host.children.length,1);
    assert.equal(host.children[0].children.length,2);
    const detail = host.children[0].children[1].textContent;
    assert.match(detail,en ? /Whole Views.*Production 5\/5.*quality check failed.*Front view.*orientation.*No attempts left.*Automatic build/ :
      /整机多视图.*制作 5\/5.*质量检查.*正视图.*朝向.*次数已用完.*全自动建模/);
    assert.ok($('#agyLogViewport').children[0].children[0].textContent.includes(detail));
    assert.equal($('#agyAutomaticBtn').disabled,false);
    $('#agyFollowupInput').value = 'new idea';
    await $('#agyFollowupForm').onsubmit({preventDefault:noop});
    assert.equal($('#agyFollowupInput').value,'new idea');
    assert.deepEqual(messages,[detail]);

    data.decision = plane.milestone = {kind:'BATCH_EXCEPTION',decisionId:'d',reasons:data.pendingReasons};
    data.stageBudget = {stage:'part_views',partId:'tower',kind:'audit_only',used:3,limit:3,
      lastError:'AUDIT_INVALID',view:'<script>',area:'constructor'};
    render();
    assert.equal(host.children.length,1);
    const card = host.children[0].children;
    const summary = card.find(row => row.className === 'agy-ms-summary').textContent;
    assert.match(summary,en ? /Part Views.*tower.*Review 3\/3.*Invalid review result/ : /单件正交图.*tower.*审核 3\/3.*审核结果无效/);
    assert.doesNotMatch(summary,/script|constructor|function/);
    assert.equal(card.some(row => row.className === 'agy-ms-actions'),false);
  }
});

test('one-click recovery requires the live legacy view gate and preserves task and token settings', async () => {
  for (const locale of ['en','zh-CN']) for (const stage of ['whole_views','part_views']) {
    const {ui,ctx,$,emit}=consoleFixture(undefined,{},locale);
    const en=locale==='en', part=stage==='part_views';
    const plane=ui.getMasterPlaneState(), host=$('#agyMilestoneHost');
    const decisionId='55555555-5555-4555-8555-555555555555', evidenceDigest='a'.repeat(64);
    const gate={kind:'resume',legacyViewLimit:true,gateId:'44444444-4444-4444-8444-444444444444',decisionId,evidenceDigest};
    const pendingReasons=['QUALITY_FAILED','BUDGET_EXHAUSTED'];
    const decision={kind:'BATCH_EXCEPTION',decisionId,evidenceDigest,reasons:pendingReasons};
    const data={state:'PAUSED',automaticProduction:true,budget:{tokenBudgetCheck:false},budgetIssue:'stage',decision,
      stageBudget:{stage,kind:'produce',partId:part?'keep':null,used:5,limit:5,lastError:'QUALITY_FAILED'},
      pendingReasons,resumeGate:gate};
    Object.assign(plane,{taskId:'old-task',revision:19,data,milestone:decision});
    const posted=[];
    ctx.fetch=async(url,options)=>{
      if (url==='/api/master/event') {
        posted.push(JSON.parse(options.body));
        return Response.json({ok:true});
      }
      return Response.json({ok:true,taskId:'old-task',seq:69,revision:20,data:{state:'RUNNING',automaticProduction:true}});
    };
    const render=()=>emit({event:'session-state',session:{taskId:'old-task',logs:[{kind:'error',text:'BUDGET_EXHAUSTED'}]}});
    const text=node=>[node.textContent,...node.children.map(text)].join(' ');
    const resume=()=>host.children.at(-1).children[0].children.at(-1).children[0];
    const token=()=>host.children.at(-1).children.flatMap(row=>row.children).find(el=>el.name==='tokenBudgetCheck');
    render();
    assert.match(text(host),part?/keep/:en?/Whole Views/:/整机多视图/);
    assert.match(text(host),en?/keep this project and its views.*repairs and review/:/保留当前工程和已有视图.*继续返修并复审/);
    assert.doesNotMatch(text(host)+text($('#agyLogViewport')),/No attempts left|次数已用完|新建任务|start a new task/i);
    assert.equal(resume().textContent,en?'One-click resume':'一键恢复');
    assert.equal(resume().disabled,false);
    const old=resume();
    gate.gateId='66666666-6666-4666-8666-666666666666';
    render();
    await old.onclick();
    assert.equal(token().checked,false);
    if (part) {
      token().checked=true;
      token().onchange();
    }
    render();
    assert.equal(token().checked,part);
    assert.equal(posted.length,0);
    const button=resume();
    const request=button.onclick();
    assert.equal(resume().disabled,true);
    await button.onclick();
    await request;
    assert.deepEqual(posted,[{type:'UserDecision',taskId:'old-task',gateId:gate.gateId,decisionId,evidenceDigest,
      revision:19,option:'resume',scope:'resume',...(part && {tokenBudgetCheck:true})}]);
    assert.equal(plane.data.state,'RUNNING');
  }
});

test('the view production limit stays visible with continuous mode and has no retry action', async () => {
  for (const locale of ['en','zh-CN']) {
    const en = locale === 'en', messages = [];
    const {ui, $, emit} = consoleFixture(undefined,{toast:text=>messages.push(text)},locale);
    const plane=ui.getMasterPlaneState(), host=$('#agyMilestoneHost');
    const content = node => [node.textContent,...node.children.map(content)].join(' ');
    for (const [stage,continuous] of [['whole_views',true],['part_views',true],['part_views',false]]) {
      const part=stage==='part_views';
      const reasons=['NO_PROGRESS','BUDGET_EXHAUSTED'];
      const decision={decisionId:'d',kind:'STALE',reasons,evidence:{stale:2,
        ...(part?{partViewStalls:['branchA','<script>']}:{wholeViewStall:true})}};
      const data={state:'PAUSED',decision,pendingReasons:reasons,budget:{continuous},budgetIssue:'stage',
        stageBudget:{stage,kind:'produce',partId:part?'branchA':null,used:3,limit:3,viewRoundsExhausted:true},
        resumeGate:{kind:'resume',gateId:'44444444-4444-4444-8444-444444444444',decisionId:'d'}};
      Object.assign(plane,{taskId:'task',data,milestone:decision});
      emit({event:'session-state',session:{stage:'master',taskId:'task',logs:[{kind:'error',text:'BUDGET_EXHAUSTED'}]}});
      const summary=content(host);
      assert.match(summary,en?/3-round view limit.*cannot add rounds/:/已达视图制作上限（3 轮）.*不会增加轮数/);
      assert.match(summary,part?/branchA/:en?/Whole Views/:/整机多视图/);
      assert.doesNotMatch(summary,/script|Resume Execution|Resume and retry|No limit on production|显式恢复执行|恢复并重试|不限制作次数|4 stalled attempts|4 次无有效进展/);
      $('#agyFollowupInput').value='keep notes';
      await $('#agyFollowupForm').onsubmit({preventDefault:noop});
      assert.equal($('#agyFollowupInput').value,'keep notes');
      assert.match(messages.at(-1),en?/3-round view limit/:/视图制作上限/);
      data.resumeGate.independentPartsOnly=true;
      emit({event:'session-state',session:{stage:'master',taskId:'task',logs:[]}});
      const otherParts=en?'Continue other parts':'继续其他部件';
      assert.equal(content(host).includes(otherParts),part);
      if (part) {
        const button=host.children.at(-1).children.at(-1).children[0];
        assert.equal(button.textContent,otherParts);
        assert.equal(button.disabled,false);
        assert.match(content(host),en?/will not be redrawn/:/不会重画/);
      }
    }
  }
});

test('a legacy clay stall can continue peers without inviting an identical retry',()=>{
  const content=node=>[node.textContent,...node.children.map(content)].join(' ');
  for (const locale of ['en','zh-CN']) {
    const {ui,$,emit}=consoleFixture(undefined,{},locale);
    const plane=ui.getMasterPlaneState(),host=$('#agyMilestoneHost'),en=locale==='en';
    const decision={kind:'STALE',decisionId:'d',reasons:['NO_PROGRESS'],evidence:{stale:4,candidates:[]}};
    const data={state:'PAUSED',decision,pendingReasons:decision.reasons,
      blockedStages:[{partId:'base',stage:'clay'},{partId:'<script>',stage:'coloring'}],
      resumeGate:{kind:'resume',gateId:'44444444-4444-4444-8444-444444444444',decisionId:'d',independentPartsOnly:true}};
    Object.assign(plane,{taskId:'task',data,milestone:decision});
    emit({event:'session-state',session:{stage:'master',taskId:'task',logs:[]}});
    const summary=content(host);
    assert.match(summary,en?/Parts on hold base · Clay.*Continue other parts/:/局部暂停 base · Blender 白模.*继续其他部件/s);
    assert.doesNotMatch(summary,/script|Some part views|部分视图已暂停|强制暂停|Forced pause/);
  }
});

test('the current batch distinguishes image route failures without displaying raw diagnostics', () => {
  for (const locale of ['en','zh-CN']) {
    const {ui,$,emit}=consoleFixture(undefined,{},locale);
    const plane=ui.getMasterPlaneState(),host=$('#agyMilestoneHost');
    const decision={kind:'BATCH_EXCEPTION',decisionId:'d',reasons:['PROVIDER_UNAVAILABLE']};
    const blockedStages=['permission','image_tool','reference_limit','no_image','503','constructor','<script>'].map(
      imageFailure=>({partId:'part',stage:'part_design',imageFailure,code:'PROVIDER_UNAVAILABLE'}));
    Object.assign(plane,{taskId:'task',milestone:decision,data:{state:'PAUSED',decision,blockedStages,pendingReasons:decision.reasons}});
    emit({event:'session-state',session:{taskId:'task',logs:[]}});
    const content=node=>[node.textContent,...node.children.map(content)].join(' ');
    assert.match(content(host),locale==='en'?/denied the image tool permission.*native AGY image tool.*number of references.*no usable image.*503/:
      /拒绝了生图工具的权限.*原生生图工具不可用.*参考图数量.*未返回可用图片.*503/);
    assert.doesNotMatch(content(host),/script|constructor|function/);
  }
});

test('a corrected stage count offers the current action only for the matching budget failure', () => {
  for (const locale of ['en', 'zh-CN']) {
    const en = locale === 'en';
    const {ui, $, emit} = consoleFixture(undefined, {}, locale);
    const plane = ui.getMasterPlaneState(), host = $('#agyMilestoneHost');
    const decision = {kind:'BATCH_EXCEPTION',decisionId:'d',reasons:['BUDGET_EXHAUSTED']};
    const data = {state:'DECISION',decision,pendingReasons:decision.reasons,stageBudget:{
      stage:'whole_views',kind:'produce',used:4,limit:5,lastError:'QUALITY_FAILED',view:'front',area:'orientation'}};
    Object.assign(plane,{taskId:'task',data,milestone:decision});
    const render = () => emit({event:'session-state',session:{taskId:'task',logs:[]}});
    const content = node => [node.textContent,...node.children.map(content)].join(' ');
    render();
    assert.match(content(host),en ? /Production 4\/5.*1 attempt left.*Send “continue”/ : /制作 4\/5.*还可尝试 1 次.*发送“继续”/);
    assert.doesNotMatch(content(host),/BUDGET_EXHAUSTED|No attempts left|次数已用完|Task Paused|任务已暂停/);

    data.state = 'PAUSED';
    data.resumeGate = {kind:'resume',gateId:'44444444-4444-4444-8444-444444444444',decisionId:'d'};
    render();
    assert.match(content(host),en ? /1 attempt left.*Resume this task.*Resume Execution/ : /还可尝试 1 次.*恢复当前任务.*显式恢复执行/);
    assert.doesNotMatch(content(host),/BUDGET_EXHAUSTED|Send “continue”|发送“继续”/);
    assert.equal(content(host).match(/4\/5/g).length,1);
    assert.equal(host.children.at(-1).children.at(-1).children[0].disabled,false);
    decision.reasons = data.pendingReasons = ['PROVIDER_UNAVAILABLE'];
    render();
    assert.doesNotMatch(content(host),/4\/5|attempt left|还可尝试/);
  }
});

test('continuous chat and automatic runs show usage, cost and Tripo caps without the retired limits', () => {
  for (const locale of ['en','zh-CN']) {
    const en = locale === 'en';
    const {ui,$,emit} = consoleFixture(undefined,{},locale);
    const plane = ui.getMasterPlaneState(), banner = $('#agyRunningBanner'), host = $('#agyMilestoneHost');
    const data = {state:'RUNNING',autoAdvance:true,modelingSettings:{concurrency:4},budget:{continuous:true,
      used:{jobs:17,decisionTurns:7,modelRequests:18,toolCalls:66,images:13,costMicros:1000000,tripoCalls:2},
      limit:{maxJobs:10,maxDecisionTurns:4,maxCostMicros:4000000,maxTripoCalls:6,maxParallel:3},
      reserved:{costMicros:500000,tripoCalls:1}}};
    Object.assign(plane,{taskId:'task',data});
    const content = node => [node.textContent,...node.children.map(content)].join(' ');
    const render = () => emit({event:'session-state',session:{taskId:'task',logs:[]}});
    for (const automaticProduction of [false,true]) {
      data.automaticProduction = automaticProduction;
      render();
      assert.match(banner.textContent,en ? /Jobs used 17/ : /已用作业 17/);
      assert.doesNotMatch(banner.textContent,/17\//);
      const usage = content($('#agyMasterTelemetryBar'));
      assert.match(usage,en ? /Full model · color and materials/ : /完整模型 · 上色与材质/);
      assert.match(usage,en ? /Parallel parts or whole-model views up to 3.*Images incl. review inputs 13/ :
        /部件或整机视图并发上限 3.*图像（含审核输入） 13/);
      assert.match(usage,en ? /No limit on production attempts or runtime.*same issue in the same view.*Jobs used 17.*Requests used 18/ : /不限制作次数和运行时间.*同一视图同一问题.*已用作业 17.*已用请求 18/);
      assert.match(usage,/Tripo 2 \(\+1\)\/6.*\$1\.00 \(\+\$0\.5000\)\/\$4\.00/);
      assert.doesNotMatch(usage,/Jobs left|Images left|剩余作业|图像余量|\/10\b|\/4\b/);
    }
    data.state = 'DECISION';
    data.decision = plane.milestone = {kind:'BOM_READY',decisionId:'d',
      evidence:{estimate:{jobs:30,availableJobs:1,tripoCalls:5}}};
    render();
    assert.match(content(host),en ? /Estimated jobs 30.*Not enough Tripo calls/ : /预计作业 30.*Tripo 剩余额度不足/);
    assert.doesNotMatch(content(host),/available jobs|预计作业超过|30 \/ 1/);
    assert.doesNotMatch(content(host),/2×2/);
    Object.assign(data.decision.evidence.estimate,{images:10,imageStages:3});
    data.budget.continuous = false;
    render();
    assert.match(content(host),en ? /Target images 10.*2×2 sheet.*four target views.*one request/ : /目标图 10.*一次请求生成 2×2 联图，计 4 张目标图/);
    assert.match(content(host),en ? /30 \/ 1.*exceeds available jobs/ : /30 \/ 1.*预计作业超过/);
  }
});

test('clay task telemetry shows actual assembly, review, score and local route even outside continuous builds', () => {
  for (const locale of ['en','zh-CN']) {
    const en=locale==='en';
    const {ui,$,emit}=consoleFixture(undefined,{},locale);
    const data={state:'RUNNING',modelingSettings:{deliveryMode:'assembled_clay',clayThreshold:90,localModelingOnly:true,concurrency:4},
      budget:{limit:{maxTripoCalls:0},used:{},reserved:{}}};
    Object.assign(ui.getMasterPlaneState(),{taskId:'task',data});
    const content=node=>[node.textContent,...node.children.map(content)].join(' ');
    for (const continuous of [false,true]) {
      data.budget.continuous=continuous;
      emit({event:'session-state',session:{taskId:'task',logs:[]}});
      const text=content($('#agyMasterTelemetryBar'));
      assert.match(text,en ? /Assembled clay · final review.*Clay ≥90.*Local Blender.*Tripo 0\/0/ :
        /纯白模 · 装配与终审.*白模 ≥90.*本地 Blender.*Tripo 0\/0/);
      assert.doesNotMatch(text,/上色|材质|color|material/);
      assert.match($('#agyRunningBanner').textContent,en ? /Local Blender clay build/ : /本地 Blender 白模/);
    }
  }
});

test('automatic builds show the active CLI token check and bind resume edits to one gate', async () => {
  for (const locale of ['en','zh-CN']) {
    const {ui,$,ctx,emit} = consoleFixture(undefined, {}, locale);
    const plane=ui.getMasterPlaneState(), host=$('#agyMilestoneHost'), telemetry=$('#agyMasterTelemetryBar');
    const gate={kind:'resume',gateId:'44444444-4444-4444-8444-444444444444',decisionId:null,evidenceDigest:'a'.repeat(64)};
    const data={state:'PAUSED',automaticProduction:true,budget:{continuous:true},budgetIssue:'job',
      pendingReasons:['BUDGET_EXHAUSTED'],resumeGate:gate};
    Object.assign(plane,{taskId:'task',revision:7,data});
    const render=()=>emit({event:'session-state',session:{taskId:'task',logs:[]}});
    const card=()=>host.children.at(-1);
    const input=()=>card().children.flatMap(row=>row.children).find(el=>el.name==='tokenBudgetCheck');
    const toggle=()=>{const el=input();el.checked=!el.checked;el.onchange();};
    const posted=[];
    ctx.fetch=async(url,options)=>{
      if(url==='/api/master/event'){
        const body=JSON.parse(options.body);
        posted.push(body);
        if (body.tokenBudgetCheck!==undefined) data.budget.tokenBudgetCheck=body.tokenBudgetCheck;
        return Response.json({ok:true});
      }
      return Response.json({ok:true,taskId:'task',seq:8,revision:8,data:{...data,state:'RUNNING',resumeGate:null}});
    };
    render();
    assert.equal(input().checked,true);
    toggle();
    render();
    assert.equal(input().checked,false);
    assert.equal(data.budget.tokenBudgetCheck,undefined,'the draft leaves the ledger display unchanged');
    assert.equal(posted.length,0);
    await card().children.at(-1).children[0].onclick();
    assert.deepEqual(posted[0],{type:'UserDecision',taskId:'task',gateId:gate.gateId,evidenceDigest:gate.evidenceDigest,
      decisionId:null,revision:7,option:'resume',scope:'resume',tokenBudgetCheck:false});
    const off=locale==='en'?/CLI per-job token budget check off/:/CLI 单任务 Token 预算检测已关闭/;
    assert.ok(telemetry.children.some(el=>off.test(el.textContent)&&el.className.includes('warn')));
    plane.data=data;
    gate.gateId='55555555-5555-4555-8555-555555555555';
    render();
    assert.equal(input().checked,false);
    toggle();
    gate.gateId='66666666-6666-4666-8666-666666666666';
    render();
    assert.equal(input().checked,false,'a pending edit cannot cross resume gates');
    toggle();
    await card().children.at(-1).children[0].onclick();
    assert.equal(posted[1].tokenBudgetCheck,true);
    assert.ok(telemetry.children.every(el=>!off.test(el.textContent)));
    plane.data=data;
    gate.gateId='77777777-7777-4777-8777-777777777777';
    render();
    await card().children.at(-1).children[0].onclick();
    assert.ok(!('tokenBudgetCheck' in posted[2]),'omit an unchanged setting');
  }
});

test('image API spending is separate from non-image limits and CLI fallback follows available funds', () => {
  for (const locale of ['en','zh-CN']) {
    const en=locale==='en';
    const {ui,$,emit}=consoleFixture(undefined,{},locale);
    const imageApi={limitMicros:2500000,usedMicros:500000,reservedMicros:500000,availableMicros:1500000};
    const data={state:'RUNNING',budget:{continuous:true,used:{costMicros:1000000},reserved:{},limit:{maxCostMicros:2000000},imageApi}};
    Object.assign(ui.getMasterPlaneState(),{taskId:'task',data});
    const usage=()=>{
      emit({event:'session-state',session:{taskId:'task',logs:[]}});
      return $('#agyMasterTelemetryBar').children.map(row=>row.textContent).join(' ');
    };
    assert.match(usage(),en ? /Other costs \$1\.00\/\$2\.00.*Image API \$0\.50 \(\$0\.50 reserved\) \/ \$2\.50/ :
      /其他费用 \$1\.00\/\$2\.00.*生图 API \$0\.50（预留 \$0\.50） \/ \$2\.50/);
    assert.match(usage(),en ? /3 more calls available/ : /还可预留 3 次/);
    imageApi.availableMicros=500000;
    assert.match(usage(),en ? /1 more call available/ : /还可预留 1 次/);
    assert.doesNotMatch(usage(),/CLI only|仅用已配置/);
    imageApi.availableMicros=499999;
    assert.doesNotMatch(usage(),/more calls? available|还可预留/);
    assert.match(usage(),en ? /Under \$0\.50.*CLI only/ : /生图额度不足 \$0\.50.*仅用已配置的 CLI/);
    data.budget.imageApi={limitMicros:0,usedMicros:0,reservedMicros:0,availableMicros:0};
    assert.match(usage(),en ? /Image API off.*CLI only/ : /生图 API 未授权.*仅用 CLI/);
    assert.doesNotMatch(usage(),/Under \$0\.50|生图额度不足/);
  }
});

test('continuous tasks keep the resume gate after a legacy pause and still surface paid limits', () => {
  const {ui,$,emit} = consoleFixture();
  const data = {state:'PAUSED',budget:{continuous:true},pendingReasons:[],
    resumeGate:{kind:'resume',gateId:'44444444-4444-4444-8444-444444444444',decisionId:null}};
  Object.assign(ui.getMasterPlaneState(),{taskId:'task',data});
  const host = $('#agyMilestoneHost');
  const render = () => emit({event:'session-state',session:{taskId:'task',logs:[{kind:'error',text:'BUDGET_EXHAUSTED'}]}});
  const log = () => $('#agyLogViewport').children[0].children[0].textContent;
  render();
  assert.equal(host.children[0].children.at(-1).children[0].disabled,false);
  assert.match(log(),/No limit on production attempts/);
  data.pendingReasons = ['BUDGET_EXHAUSTED'];
  data.budgetIssue = 'stage';
  data.stageBudget = {stage:'whole_views',kind:'produce',used:5,limit:5};
  render();
  assert.doesNotMatch(log(),/attempts left|used all|5\/5/);
  assert.match(host.children[0].children[1].textContent,/No limit on production attempts/);
  data.budgetIssue = 'task';
  render();
  assert.match(log(),/spending limit.*Tripo/);
  data.budgetIssue = 'job';
  render();
  assert.match(log(),/job reservation/);
});

test('repeated draft rejections show one localized pause card and resume through the existing gate', async () => {
  for (const locale of ['en','zh-CN']) {
    const en = locale === 'en';
    const {ui,ctx,$,emit} = consoleFixture(undefined,{},locale);
    const plane = ui.getMasterPlaneState(), host = $('#agyMilestoneHost');
    const draftStall = {view:'front',attempts:3,issues:['orientation','alignment','orientation','<bad>','constructor']};
    const decision = {kind:'BATCH_EXCEPTION',decisionId:'d',reasons:['QUALITY_FAILED','NO_PROGRESS'],evidence:{draftStall}};
    const data = {state:'PAUSED',decision,pendingReasons:decision.reasons,budget:{continuous:true},
      stageBudget:{stage:'whole_views',kind:'produce',used:5,limit:5},
      productionProgress:{draftStall}};
    Object.assign(plane,{taskId:'task',revision:9,data,milestone:decision});
    const render = () => emit({event:'session-state',session:{taskId:'task',logs:[]}});
    const content = node => [node.textContent,...node.children.map(content)].join(' ');
    render();
    assert.equal(host.children.length,1);
    assert.equal(host.children[0].children.some(row => row.className === 'agy-ms-actions'),false);
    data.resumeGate = {kind:'resume',gateId:'44444444-4444-4444-8444-444444444444',decisionId:'d',evidenceDigest:'a'.repeat(64)};
    render();
    assert.equal(host.children.length,1);
    const summary = content(host);
    assert.match(summary,en ? /Automatic retries paused.*Front view drafts.*same issue was reported 3 times.*Incorrect camera or orientation.*Misaligned views.*Resume and retry/ :
      /已暂停自动重试.*正视图草稿仍未通过审核，同一问题已累计出现 3 次.*视角或朝向不符.*视图未对齐.*恢复并重试/);
    assert.equal(summary.match(/Incorrect camera or orientation|视角或朝向不符/g).length,1);
    assert.doesNotMatch(summary,/QUALITY_FAILED|NO_PROGRESS|BATCH_EXCEPTION|BUDGET|5\/5|attempts left|次数已用完|<bad>|constructor/);
    const guide = /orthographic guide|正投影辅助图/;
    assert.doesNotMatch(summary,guide);
    for (const [view,camera] of [['front',false],['front','true'],['left',true]]) {
      Object.assign(draftStall,{view,camera});
      render();
      assert.doesNotMatch(content(host),guide);
    }
    Object.assign(draftStall,{view:'front',camera:true});
    render();
    assert.equal(host.children.length,1);
    const cameraSummary = content(host);
    assert.match(cameraSummary,en ?
      /same issue was reported 3 times.*Incorrect camera angle for the whole model.*Misaligned views.*redraws the front view.*original artwork.*locally generated orthographic guide.*still requires review.*original budget.*Resume and retry/ :
      /同一问题已累计出现 3 次.*整体相机角度错误.*视图未对齐.*原画和本地正投影辅助图重画正视图.*仍需审核.*重试按原预算计费.*恢复并重试/);
    assert.doesNotMatch(cameraSummary,/Incorrect camera or orientation|视角或朝向不符|<bad>|constructor/);
    const posted = [];
    ctx.fetch = async (url,options) => {
      if (url === '/api/master/event') {
        posted.push(JSON.parse(options.body));
        return Response.json({ok:true});
      }
      return Response.json({ok:true,taskId:'task',seq:10,revision:10,data:{state:'RUNNING',autoAdvance:true}});
    };
    const [resume,keep] = host.children[0].children.at(-1).children;
    assert.equal(resume.disabled,false);
    keep.onclick();
    assert.equal(posted.length,0);
    await resume.onclick();
    assert.deepEqual(posted,[{type:'UserDecision',taskId:'task',revision:9,scope:'resume',option:'resume',
      gateId:data.resumeGate.gateId,decisionId:'d',evidenceDigest:data.resumeGate.evidenceDigest}]);
    assert.equal(plane.data.state,'RUNNING');
    assert.equal(host.hidden,true);
  }
});

test('a previous draft stall cannot override a manual pause or a current budget block', () => {
  const {ui,$,emit} = consoleFixture();
  const data = {state:'PAUSED',pendingReasons:[],
    productionProgress:{draftStall:{view:'left',attempts:3,issues:['identity']}},
    resumeGate:{kind:'resume',gateId:'44444444-4444-4444-8444-444444444444'}};
  Object.assign(ui.getMasterPlaneState(),{taskId:'task',data});
  const summary = () => {
    emit({event:'session-state',session:{taskId:'task',logs:[]}});
    return $('#agyMilestoneHost').children[0].children[1].textContent;
  };
  assert.match(summary(),/currently paused/);
  data.pendingReasons = ['QUALITY_FAILED','NO_PROGRESS','BUDGET_EXHAUSTED'];
  data.budgetIssue = 'job';
  assert.match(summary(),/job reservation/);
});

test('automatic banner uses running stages and processed image requests independently of the image budget', () => {
  for (const locale of ['en','zh-CN']) {
    const {ui, $, emit} = consoleFixture(undefined, {}, locale);
    const banner = $('#agyRunningBanner');
    const data = {state:'RUNNING',automaticProduction:true,
      budget:{used:{jobs:3,images:87},reserved:{images:6},limit:{maxJobs:256,maxImages:120}}};
    Object.assign(ui.getMasterPlaneState(),{taskId:'task',data});
    const render = () => emit({event:'session-state',session:{stage:'master',taskId:'task',logs:[]}});
    const en = locale === 'en';
    render();
    assert.equal(banner.hidden,false);
    assert.match(banner.textContent,en ? /Producing and reviewing/ : /正在制作和审核/);
    assert.doesNotMatch(banner.textContent,/image requests|生图请求|87|120/i);
    data.productionProgress={stages:[],queuedJobs:1,imageRequests:0};
    render();
    assert.match(banner.textContent,en ? /waiting for dispatch.*Jobs queued 1/ : /等待调度.*1 个作业排队中/);
    assert.doesNotMatch(banner.textContent,en ? /Producing and reviewing/ : /正在制作和审核/);
    data.productionProgress={stages:[{stage:'whole_views',kind:'produce'}],imageRequests:0};
    render();
    assert.match(banner.textContent,en ? /Whole Views.*Jobs used 3\/256.*Image requests processed 0/ : /整机多视图.*已用作业 3\/256.*已处理 0 次生图请求/);
    data.productionProgress.activeReviews=1;
    render();
    assert.match(banner.textContent,en ? /Checking the front view/ : /正在检查正视图/);
    Object.assign(data.productionProgress,{activeReviews:0,activeImages:4});
    render();
    assert.match(banner.textContent,en ? /Image requests in progress 4/ : /正在处理 4 个生图请求/);
    data.productionProgress.imageActivity=[
      {route:'gemini_image',view:'left',seconds:8},{route:'gemini_image',view:'top',seconds:18},
      {route:'codex',view:'right',seconds:6},{route:'<script>',view:'back',seconds:1}];
    render();
    assert.match(banner.textContent,en?/Gemini API Left view \/ Top view 18s.*Codex CLI Right view 6s/:
      /Gemini API 左视图 \/ 俯视图 18 秒.*Codex CLI 右视图 6 秒/);
    assert.doesNotMatch(banner.textContent,/script/);
    data.productionProgress={stages:Array(8).fill({stage:'part_views',kind:'audit_only'}),imageRequests:5};
    render();
    assert.match(banner.textContent,en ? /Part Views review.*Image requests processed 5/ : /单件正交图审核.*已处理 5 次生图请求/);
    assert.equal(banner.textContent.match(/Part Views|单件正交图/g).length,1);
    assert.match(banner.textContent,en ? /8 jobs running/ : /8 个作业并行/);
    assert.doesNotMatch(banner.textContent,/generated|已出图|87|120/i);
    data.productionProgress={stages:[{stage:'clay',kind:'produce',partId:'independent'}]};
    data.blockedStages=['base','base','wing','<script>'].map(partId=>({stage:'part_views',partId,code:'NO_PROGRESS'}));
    render();
    assert.match(banner.textContent,en?/Clay.*Part views on hold base \/ wing/:/白模.*待处理的部件视图 base \/ wing/);
    assert.doesNotMatch(banner.textContent,/script|base \/ base/);
    data.blockedStages.push(...['seat','seat','<script>'].map(partId=>({partId,stage:'clay',code:'NO_PROGRESS'})));
    render();
    assert.match(banner.textContent,en?/Parts on hold seat · Clay/:/局部暂停 seat · Blender 白模/);
    assert.equal(banner.textContent.match(/seat/g).length,1);
    assert.doesNotMatch(banner.textContent,/script/);
    data.productionProgress.stages=[{stage:'clay',kind:'audit_only',viewChecks:2},{stage:'clay',kind:'produce',viewChecks:1}];
    render();
    assert.match(banner.textContent,en?/Checking 2 deferred view issues/:/正在复核 2 项视图疑点/);
    data.state='DECISION';
    data.blockedStages=[{stage:'part_views'},{stage:'part_views'}];
    data.productionProgress={stages:[],reviewingFailure:true,imageRequests:5};
    render();
    assert.equal(banner.hidden,false);
    assert.match(banner.textContent,en ? /Master is reviewing the failed step.*Part Views/ : /主控正在分析退回原因.*单件正交图/);
    data.userGate={kind:'fee'};
    render();
    assert.equal(banner.hidden,true);
    delete data.userGate;
    data.state='PAUSED';
    render();
    assert.equal(banner.hidden,true);
  }
});

test('running banner identifies parallel parts and hides live work while pausing', () => {
  for (const locale of ['en','zh-CN']) {
    const {ui,$,emit} = consoleFixture(undefined,{},locale);
    const en = locale === 'en', banner = $('#agyRunningBanner');
    const data = {state:'RUNNING',automaticProduction:true,productionProgress:{
      stages:[
        {partId:'wing_l',stage:'clay',kind:'produce'},
        {partId:'wing_r',stage:'clay',kind:'produce'},
        {partId:'body',stage:'clay',kind:'audit_only',viewChecks:2},
        {partId:'<script>',stage:'whole_views',kind:'produce'},
      ],
      activeImages:1,imageActivity:[{route:'codex',view:'right',seconds:17}],
      activeReviews:1,queuedJobs:1,imageRequests:4,
    }};
    Object.assign(ui.getMasterPlaneState(),{taskId:'task',data});
    const render = () => emit({event:'session-state',session:{status:'running',taskId:'task',logs:[]}});
    render();
    assert.match(banner.textContent,en ? /wing_l · Clay.*wing_r · Clay.*body · Clay review/ :
      /wing_l · Blender 白模.*wing_r · Blender 白模.*body · Blender 白模审核/);
    assert.match(banner.textContent,en ? /Codex CLI Right view 17s/ : /Codex CLI 右视图 17 秒/);
    assert.doesNotMatch(banner.textContent,/script/);
    data.state='PAUSING';
    render();
    assert.equal(banner.hidden,false);
    assert.equal(banner.textContent,en ? 'Automatic build · Pausing · Image requests processed 4' :
      '全自动建模 · 收敛暂停中 · 已处理 4 次生图请求');
    data.state='PAUSED';
    render();
    assert.equal(banner.hidden,true);
  }
});

function runningConsole() {
  const {ctx, ui, $, emit} = consoleFixture();
  const plane = ui.getMasterPlaneState();
  const requests = [], timers = new Set();
  const reply = (seq, jobs, count, stage, taskId = 'first', state = 'RUNNING') => Response.json({
    ok:true, taskId, seq, revision:seq, data:{state, automaticProduction:true,
      productionProgress:{stages:[{stage}],imageRequests:count},
      budget:{limit:{maxJobs:64},used:{jobs},reserved:{}}}
  });
  Object.assign(plane,{taskId:'first',data:{state:'RUNNING',automaticProduction:true}});
  Object.assign(ctx,{
    setTimeout: fn => { timers.add(fn); return fn; },
    clearTimeout: fn => timers.delete(fn),
    fetch(url) {
      if (!url.startsWith('/api/master/status?')) return new Promise(noop);
      return new Promise(resolve => requests.push({url,resolve}));
    },
  });
  const frame = (seq,type,state='RUNNING',taskId='first') =>
    emit({event:'master-event',taskId,seq,revision:seq,state,entry:{type,seq}});
  function tick() {
    assert.equal(timers.size,1);
    const [fn]=timers;
    timers.delete(fn);
    return fn();
  }
  return {ui,frame,tick,requests,timers,plane,emit,reply,banner:$('#agyRunningBanner')};
}

test('automatic progress coalesces live SSE bursts and follows concurrent work without rolling back the cursor', async () => {
  const {frame,tick,requests,timers,plane,reply,banner} = runningConsole();
  frame(1,'JobReserved');
  frame(2,'EffectIntent');
  frame(3,'EffectSettled');
  const first=tick();
  assert.equal(requests.length,1);
  assert.match(requests[0].url,/taskId=first&afterSeq=3/);
  frame(4,'JobSettled');
  frame(5,'JobReserved');
  assert.equal(timers.size,0);
  requests[0].resolve(reply(3,1,1,'whole_views'));
  await first;
  assert.equal(plane.lastCursorSeq,5);
  assert.match(banner.textContent,/Whole Views.*Jobs used 1\/64.*Image requests processed 1/);
  const second=tick();
  frame(6,'EffectSettled');
  requests[1].resolve(reply(6,2,3,'part_views'));
  await second;
  assert.match(banner.textContent,/Part Views.*Jobs used 2\/64.*Image requests processed 3/);
  assert.equal(plane.seq,6);
  assert.equal(timers.size,0);
  assert.equal(requests.length,2);
});

test('a task change invalidates a slow progress response and a pause cancels scheduled reads', async () => {
  const {frame,tick,requests,timers,plane,reply,banner} = runningConsole();
  frame(1,'JobReserved');
  const old=tick();
  frame(1,'JobReserved','RUNNING','second');
  assert.equal(requests.length,2);
  requests[1].resolve(reply(1,1,0,'part_views','second'));
  await new Promise(setImmediate);
  requests[0].resolve(reply(2,9,8,'whole_views'));
  await old;
  assert.equal(plane.taskId,'second');
  assert.match(banner.textContent,/Part Views.*Jobs used 1\/64.*Image requests processed 0/);
  frame(2,'EffectSettled','RUNNING','second');
  assert.equal(timers.size,1);
  frame(3,'JobSettled','PAUSED','second');
  assert.equal(timers.size,0);
  requests[2].resolve(reply(3,1,1,'part_views','second','PAUSED'));
  await new Promise(setImmediate);
  frame(2,'EffectSettled','RUNNING','second');
  assert.equal(plane.data.state,'PAUSED');
  assert.equal(banner.hidden,true);
  assert.equal(timers.size,0);
  assert.equal(requests.length,3);
});

test('an earlier status snapshot cannot undo an automatic job received over SSE', async () => {
  const {ui,frame,tick,requests,plane,reply,banner}=runningConsole();
  const pending=ui.refreshMasterStatus();
  frame(1,'JobReserved');
  requests[0].resolve(reply(0,0,0,'whole_views','first','READY'));
  assert.equal(await pending,false);
  assert.equal(plane.lastCursorSeq,1);
  const live=tick();
  requests[1].resolve(reply(1,1,0,'part_views'));
  await live;
  assert.match(banner.textContent,/Part Views.*Jobs used 1\/64/);
});

test('an earlier running snapshot cannot undo a pause received over SSE', async () => {
  const {ui,frame,requests,plane,reply,banner}=runningConsole();
  const pending=ui.refreshMasterStatus();
  frame(1,'PauseRequested','PAUSING');
  requests[0].resolve(reply(0,1,0,'whole_views'));
  assert.equal(await pending,false);
  assert.equal(plane.data.state,'PAUSING');
  assert.match(banner.textContent,/Pausing/);
});

test('failed progress requests do not poll, and only running automatic jobs schedule reads', async () => {
  const {frame,tick,requests,timers,plane,emit} = runningConsole();
  frame(1,'JobReserved');
  const first=tick();
  frame(2,'EffectSettled');
  requests[0].resolve(new Response(null,{status:503}));
  await first;
  assert.equal(timers.size,0);
  frame(3,'JobReserved');
  assert.equal(timers.size,1);
  emit({event:'session-state',session:{status:'error',taskId:'first',logs:[]}});
  assert.equal(timers.size,0);
  plane.data.automaticProduction=false;
  frame(4,'JobReserved');
  assert.equal(timers.size,0);
  assert.equal(requests.length,1);
});

test('resume controls require a paused task with a valid resume gate', () => {
  const {ui,$,emit}=consoleFixture();
  const plane=ui.getMasterPlaneState(), host=$('#agyMilestoneHost');
  const gateId='44444444-4444-4444-8444-444444444444';
  for (const [state,id] of [['RUNNING',gateId],['PAUSING',null],['PAUSED',null],['PAUSED','invalid'],['PAUSED',gateId]]) {
    Object.assign(plane,{taskId:'task',data:{state,resumeGate:{kind:'resume',gateId:id}}});
    emit({event:'session-state',session:{taskId:'task',logs:[]}});
    assert.equal(host.hidden,!(state==='PAUSED' && id===gateId));
  }
  // A rejected production decision may still have its original gate queued.
  plane.data.userGate={kind:'production',gateId:'77777777-7777-4777-8777-777777777777'};
  emit({event:'session-state',session:{taskId:'task',logs:[]}});
  assert.equal(host.children.length,1);
  assert.match(host.children[0].children[0].textContent,/Task Paused/);
});

test('master request runs unified hybrid pipeline by default and handles tripo_auth_required pause cleanly', async () => {
  const src = source('studio-app');
  const ctx = browser();
  let headers, toast, goalStatus;
  Object.assign(ctx, {
    state: {}, viewsRequestInFlight: false, canvasCtrl: null, agyUiCtrl: null,
    pollSessionStatus: noop, setSaveBadge: noop, pruneUnusedGraphDocuments: noop,
    packProject: async () => ({}), computeProjectDocsKey: noop, recordSyncedSnapshot: noop,
    isModelingBusy: () => false, syncAgentResult: async () => true, projectRevision: 0,
    showToast: text => { toast = text; },
    fetch: async (url, options) => {
      if (url !== '/api/agy/master/run') return Response.json({});
      headers = options.headers;
      return Response.json({goalMode: true, goalRoundsRan: 4, goalStatus});
    },
  });
  const {runAgyMaster} = vm.runInNewContext(`({${src.slice(src.indexOf('  runAgyMaster: async'), src.indexOf('  runAgyStage: async'))}})`, ctx);
  for (const [status, expected] of Object.entries({
    completed: /Completed in 4|completed in 4/i,
    waiting_user: /waiting for your reply/i,
    stalled: /stalled/i,
    max_rounds: /4 round limit/i,
    tripo_auth_required: /Tripo sign-in required/i,
  })) {
    goalStatus = status;
    await runAgyMaster({userMessage: 'model', blenderAgent: true});
    assert.equal(headers['x-blender-agent'], '1');
    assert.equal(headers['X-Goal-Mode'], '1');
    assert.equal(headers['X-Fresh-Workers'], undefined);
    assert.match(toast, expected);
  }
  for (const overrides of [{blenderAgent: false}, {intentStage: 'split'}, {targetNodeIds: ['part']}]) {
    headers = null;
    await runAgyMaster({userMessage: 'model', ...overrides});
    assert.equal(headers['x-blender-agent'], undefined);
    assert.equal(headers['X-Fresh-Workers'], '1');
  }
});

test('flow feedback starts a direct refinement branch and never uploads the canvas', async () => {
  const src = source('studio-app');
  const ctx = browser();
  let sent;
  Object.assign(ctx, {
    state:{project:{id:'demo'}},switchingProject:false,hasUnsavedLocalEdits:false,viewsRequestInFlight:false,
    canvasCtrl:null,agyUiCtrl:null,pollSessionStatus:noop,setSaveBadge:noop,showToast:noop,
    isModelingBusy: () => false, syncAgentResult: async () => true,
    fetch:async (url,options) => {
      if (url === '/api/agy/master/run') sent = options;
      return Response.json({goalStatus:'completed'});
    },
  });
  const {runAgyMaster}=vm.runInNewContext(`({${src.slice(src.indexOf('  runAgyMaster: async'),src.indexOf('  runAgyStage: async'))}})`,ctx);
  const refinement={projectId:'demo',part:'Radar',checkpointId:'id',key:'k',fromStage:'clay',throughStage:'material'};
  const request={blenderAgent:true,userMessage:'fix radar',refinement};
  await runAgyMaster(request);
  assert.equal(sent.headers['Content-Type'],'application/json');
  assert.deepEqual(JSON.parse(sent.body),{...request,goalMode:true,locale:'en',maxGoalRounds:12});
  sent=null;
  ctx.state.project.id='other';
  await assert.rejects(runAgyMaster(request),/Project changed/);
  assert.equal(sent,null);
});

test('tool activity folds by default, retains expansion during streaming and leaves errors and replies visible', () => {
  const {ui, $, emit} = consoleFixture();
  const log = $('#agyLogViewport');
  const tool = (state, error) => emit({event: 'tool-step', stepIndex: 1, toolName: 'read_file', state, error});
  tool('ACTIVE');
  assert.equal(log.children[0].open, false);
  log.children[0].children[0].onclick({preventDefault: noop});
  tool('DONE');
  assert.equal(log.children.length, 1);
  assert.equal(log.children[0].open, true);
  assert.match(log.children[0].children[0].textContent, /2 events.*DONE/);
  log.children[0].children[0].onclick({preventDefault: noop});
  emit({event: 'text-delta', stepIndex: 2, text: 'progress'});
  tool('FAILED', 'missing input');
  tool('ACTIVE');
  assert.equal(log.children[0].open, false);
  assert.equal(log.children[1].textContent, 'progress');
  assert.match(log.children[2].children[0].textContent, /missing input/);
  assert.equal(log.children[3].open, false);
  assert.equal(ui.getSessionsState().master.logs.length, 5);
});

test('drawer ignores an old missing result after settings and distinguishes probe failure from missing agy', async () => {
  const initial = Promise.withResolvers();
  const {ui, $} = consoleFixture(() => initial.promise);
  const pill = $('#agyDrawerStatusPill');
  assert.match(pill.textContent, /Checking/);
  await ui.refreshStatus({installed: true, authenticated: true, model: 'local'});
  initial.resolve(Response.json({installed: false}));
  await new Promise(resolve => setImmediate(resolve));
  assert.match(pill.textContent, /✓ agy.*local/);
  await ui.refreshStatus({installed: true, authenticated: false});
  assert.match(pill.textContent, /Sign In/);
  await ui.refreshStatus({installed: false, configuredPath: 'old'});
  assert.match(pill.textContent, /Invalid/);
  await ui.refreshStatus({installed: false, ok: false});
  assert.match(pill.textContent, /Check failed/);
});

test('whole-model score action stays in compact mode and routes only complete blueprints to views_audit', () => {
  const g = createNewProject({preset: 'blender_mcp_auto_pipeline'}).nodeGraph;
  const node = g.nodes.find(n => n.type === 'balance_views');
  assert.equal(node.params.viewsThreshold, 85);
  assert.equal(node.params.enableViewsAudit, true);
  const src = source('node-canvas');
  const start = src.indexOf('const allViewsLoaded = loadedViewCount');
  for (const loadedViewCount of [4, 6]) {
    const ctx = browser();
    let request;
    Object.assign(ctx, {node, g, keys: graph.getViewKeysForNode(node), loadedViewCount, body: ctx.document.createElement(),
      isWholeBlueprint: graph.isUpstreamWholeViewsNode(g, node.id), hooks: {runAgyMaster: args => {request = args;}}});
    vm.runInNewContext(src.slice(start, src.indexOf("if (node.type === 'balance_views' && (isUpstreamWholeViewsNode", start)), ctx);
    const btn = ctx.body.children[0];
    assert.equal(btn.dataset.compactKeep, '1');
    assert.equal(btn.disabled, loadedViewCount < 6);
    if (btn.disabled) continue;
    btn.onclick();
    const selection = graph.selectAgyStageExecution(g, Array.from(request.targetNodeIds), request.intentStage);
    assert.equal(selection.subStage, 'views_audit');
    assert.deepEqual(selection.targets.map(n => n.id), [node.id]);
  }
});

test('unified hybrid default template includes proportion_guide node, source_image, agent_settings and assembly_export', () => {
  const proj = createNewProject({locale: 'zh-CN'});
  const g = proj.nodeGraph;
  assert.equal(g.preset, 'unified_hybrid_pipeline');
  assert.ok(g.nodes.some(n => n.type === 'source_image'));
  assert.ok(g.nodes.some(n => n.type === 'proportion_guide'));
  assert.ok(g.nodes.some(n => n.type === 'agent_settings'));
  assert.ok(g.nodes.some(n => n.type === 'assembly_export'));
  const propNode = g.nodes.find(n => n.type === 'proportion_guide');
  assert.equal(g.proportionSpec.enabled, false);
  assert.equal(graph.nodeStatus(g, propNode.id).state, 'empty');
  g.proportionSpec = graph.createProportionSpecFromArchetype('anime_fem_68');
  assert.equal(graph.nodeStatus(g, propNode.id).state, 'ready');
});

test('score gauge keeps evaluated stage after auto-advance and refreshes policy in place', () => {
  const src = source('node-canvas');
  const start = src.indexOf("if (node.type === 'model_scorer') {");
  const ctx = browser();
  ctx.node = {type: 'model_scorer', params: {usePerStageThresholds: true, clayThreshold: 85, coloringThreshold: 95},
    data: {currentScore: 90, evaluatedStage: 'clay_assembly', passed: true}};
  Object.assign(ctx, {g: {}, body: ctx.document.createElement(), hooks: {changed: noop}, updateStatusesOnly: noop,
    resolveUpstreamMeshNode: () => ({params: {stage: 'coloring'}})});
  const controls = vm.runInNewContext(src.slice(src.indexOf('function scoreStageLabel'), src.indexOf('function openScorerAuditModal')) +
    src.slice(start, src.indexOf('const metrics = node.data?.metrics;', start)) + '({gauge, thrSlider, perStgChk}); }', ctx);
  const {gauge} = controls;
  assert.match(gauge.innerHTML, /Clay Assembly/);
  assert.match(ctx.select('.ng-scorer-target').textContent, /85%/);
  assert.match(ctx.select('.ng-scorer-history').textContent, /Coloring.*95%/);
  assert.match(gauge.className, /pass/);
  const clayInput = ctx.body.children.at(-1).children[0].children[0];
  clayInput.value = '93';
  clayInput.onchange();
  assert.match(gauge.className, /fail/);
  assert.equal(ctx.select('.ng-scorer-bar-marker').style.left, '93%');
  ctx.node.params.usePerStageThresholds = false;
  controls.thrSlider.value = '80';
  controls.thrSlider.oninput();
  assert.match(gauge.className, /pass/);
  ctx.node.data.aiAudit = {passedVerdict: false};
  controls.thrSlider.oninput();
  assert.match(gauge.className, /fail/);
});

test('master drawer subscribes by taskId+seq, paginates gaps, renders all milestone cards, and submits trusted UserDecision', async () => {
  const ctx = browser();
  const requests = [];
  let imageFee = false;
  let currentDecision = {
    decisionId: '11111111-1111-4111-8111-111111111111',
    kind: 'BOM_READY',
    evidenceDigest: 'a'.repeat(64),
    affected: ['cape'],
    reasons: ['APPROVAL_REQUIRED'],
    allowed: ['inspect', 'revise', 'pause', 'advance'],
    requiresUser: true,
    evidence: {
      kind: 'BOM_READY',
      bomId: '22222222-2222-4222-8222-222222222222',
      units: 'm',
      dimensions: [1.0, 0.8, 1.65],
      summary: 'Two-part character breakdown',
      ambiguities: ['Confirm cape length'],
      estimate: {jobs: 5, images: 3, tripoCalls: 2, costMicros: 500000},
      requiresConfirmation: true,
      parts: [
        {id: 'cape', name: 'Cape', surfaceType: 'organic', route: ['part_design', 'part_views', 'tripo_mesh']},
        {id: 'armor', name: 'Armor', surfaceType: 'hard_surface', route: ['part_design', 'part_views', 'clay', 'tripo_retexture']},
      ],
    },
  };
  ctx.hooks = {toast: noop, refreshAgentFlow: noop};
  ctx.fetch = async (url, opts) => {
    requests.push({url: String(url), method: opts?.method || 'GET', body: opts?.body ? JSON.parse(opts.body) : null});
    if (String(url).startsWith('/api/master/status')) {
      return Response.json({
        v: 1,
        ok: true,
        action: 'status',
        projectId: 'proj_1',
        taskId: '33333333-3333-4333-8333-333333333333',
        revision: 3,
        seq: 7,
        replayed: false,
        runtimeSummary: {track: 'api', model: 'gemini-pro', visionTested: true, projectGroupId: 'grp-anime'},
        data: {
          state: 'WAITING_USER',
          track: 'api',
          epoch: 1,
          inputVersion: '44444444-4444-4444-8444-444444444444',
          inputDigest: 'b'.repeat(64),
          observedDigest: 'b'.repeat(64),
          semanticDigest: 'b'.repeat(64),
          inputs: [
            {inputId: 'input-0', role: 'source_image', primary: true, label: 'Hero.png', width: 1024, height: 1024, injected: true},
            {inputId: 'input-1', role: 'proportion_ruler_guide', primary: false, label: 'Ruler', width: 1024, height: 1024, injected: true},
            {inputId: 'input-2', role: 'style_ref', primary: false, label: 'BackRef.png', width: 512, height: 512, injected: false},
          ],
          activeBomId: '22222222-2222-4222-8222-222222222222',
          userGate: {
            gateId: '55555555-5555-4555-8555-555555555555',
            kind: imageFee ? 'fee' : 'production',
            forImages: imageFee,
            decisionId: currentDecision.decisionId,
            evidenceDigest: currentDecision.evidenceDigest,
            question: 'Approve BOM and start production?',
          },
          decision: currentDecision,
          heads: [],
          stale: 0,
          budget: {
            currency: 'USD',
            limit: {maxDecisionTurns: 12, maxModelRequests: 60, maxToolCalls: 120, maxJobs: 40, maxImages: 20, maxCostMicros: 5000000},
            used: {decisionTurns: 1, modelRequests: 2, toolCalls: 3, jobs: 0, images: 0, costMicros: 120000},
            reserved: {decisionTurns: 0, modelRequests: 0, toolCalls: 0, jobs: 0, images: 0, costMicros: 50000},
          },
          allowed: ['inspect', 'revise', 'pause'],
          events: [{seq: 7, revision: 3, at: new Date().toISOString(), type: 'MilestoneReached'}],
          nextSeq: 7,
          hasMore: false,
        },
      });
    }
    if (String(url) === '/api/master/action') {
      return Response.json({ok: true, data: {decision: currentDecision, candidates: []}});
    }
    if (String(url) === '/api/master/event') {
      return Response.json({ok: true, taskId: '33333333-3333-4333-8333-333333333333', revision: 4, seq: 8});
    }
    return Response.json({installed: true, authenticated: true, models: []});
  };
  let stream;
  ctx.EventSource = class { constructor() { stream = this; } };
  const src = source('agy-sessions-ui');
  const ui = vm.runInNewContext(src.slice(src.indexOf('export function')).replace('export function', 'function') + '\ninitAgySessionsUI(hooks)', ctx);
  ui.openDrawer();
  stream.onmessage({data: JSON.stringify({event: 'master-event', taskId: '33333333-3333-4333-8333-333333333333', seq: 7, revision: 3, state: 'WAITING_USER', hasDecision: true, hasGate: true})});
  await new Promise(resolve => setTimeout(resolve, 25));

  const tele = ctx.select('#agyMasterTelemetryBar');
  const inputsBar = ctx.select('#agyMasterInputsBar');
  const msHost = ctx.select('#agyMilestoneHost');
  assert.equal(tele.hidden, false);
  assert.equal(inputsBar.hidden, false);
  assert.equal(inputsBar.children.length, 3);
  assert.equal(msHost.hidden, false);
  assert.match(msHost.children[0].className, /bom/);

  // Click approve on BOM_READY -> verifies exact UserDecision envelope
  const actionBar = msHost.children[0].children.at(-1);
  await actionBar.children[0].onclick();
  const posted = requests.find(r => r.url === '/api/master/event');
  assert.equal(posted.body.type, 'UserDecision');
  assert.equal(posted.body.gateId, '55555555-5555-4555-8555-555555555555');
  assert.equal(posted.body.revision, 3);
  assert.equal(posted.body.option, 'approve');

  // A fee gate takes precedence over the BOM's (possibly zero) price estimate.
  imageFee = true;
  await ui.refreshMasterStatus({resetCursor: false});
  const feeCard = msHost.children.find(card=>card.className.includes('input-gate'));
  const feeButton = feeCard.children.at(-1).children[0];
  assert.match(feeButton.textContent,/Authorize task limit \$5\.00/);
  assert.match(msHost.children.at(-1).className,/readonly/);
  await feeButton.onclick();
  const approval = requests.findLast(r=>r.url==='/api/master/event').body;
  assert.equal(approval.scope,'fee');
  assert.equal(approval.maxCostMicros,5000000);
  imageFee = false;

  // Cycle remaining milestone kinds cleanly without parsing text logs
  for (const [idx, kindSpec] of [
    ['WHOLE_VIEWS_READY', {kind: 'WHOLE_VIEWS_READY', gatePassed: true, required: ['front', 'back'], missing: [], views: []}],
    ['STAGE_READY', {kind:'STAGE_READY',stage:'clay',affected:['body','arm'],renders:[]}],
    ['BATCH_EXCEPTION', {kind: 'BATCH_EXCEPTION', succeeded: ['cape'], failed: ['armor'], unstarted: [], reusable: [], comparisons: [{partId: 'armor', stage: 'clay', reasons: ['AUDIT_MISSING'], defects: ['seam']}]}],
    ['STALE', {kind: 'STALE', stale: 4, candidates: [], comparisons: [], tried: ['bevel'], options: ['reroute']}],
    ['TRIPO_BLOCKED', {kind: 'TRIPO_BLOCKED', partId: 'cape', stage: 'tripo_mesh', step: 'generate', login: 'required', receipt: 'unknown', mayCharge: true, canResume: false}],
    ['DELIVERY_READY', {kind: 'DELIVERY_READY', phase: 'publish', scope: 'whole', target: 'final', faces: 12400, quadRatio: 0.92, renders: [], components: [], checks: [{name: 'lineage', passed: true}]}],
  ].entries()) {
    currentDecision = {
      ...currentDecision,
      decisionId: `11111111-1111-4111-8111-11111111111${idx + 2}`,
      kind: kindSpec[0],
      evidence: kindSpec[1],
    };
    await ui.refreshMasterStatus({resetCursor: false});
    const activeCard = msHost.children.at(-1);
    assert.ok(activeCard, `Expected rendered card for ${kindSpec[0]}`);
  }
});

test('B07/B08/B10/B12/N01 UI contracts: input-drift null decisionId, PAUSED resumeGate, 1000-event pagination, assistant lastResponse, and mixed-case Key .mgem roundtrip', async () => {
  // B12: mixed-case skillId ("Armor") and 65-char projectGroupId roundtrip cleanly in .mgem
  const longGroupId = 'Group_' + 'a'.repeat(59); // 65 chars, mixed case
  assert.equal(longGroupId.length, 65);
  const proj = createNewProject({
    projectGroupId: longGroupId,
    skillSnapshot: [{skillId: 'Armor', version: 'a'.repeat(64)}],
  });
  const packed = await packProject(proj);
  const unpacked = await unpackProject(packed.bytes);
  assert.equal(unpacked.project.projectGroupId, longGroupId);
  assert.deepEqual(unpacked.project.skillSnapshot, [{skillId: 'Armor', version: 'a'.repeat(64)}]);

  // B07 + B08 + B10 + N01 in agy-sessions-ui
  const ctx = browser();
  ctx.hooks = {toast: noop, refreshAgentFlow: noop};
  const afterSeqVisited = [];
  const postedEvents = [];
  let mode = 'pagination_and_input_gate';

  ctx.fetch = async (url, opts) => {
    const u = String(url);
    if (u.startsWith('/api/master/status')) {
      const m = /afterSeq=(\d+)/.exec(u);
      const after = m ? Number(m[1]) : 0;
      afterSeqVisited.push(after);
      if (mode === 'pagination_and_input_gate') {
        const next = Math.min(1000, after + 100);
        const events = [];
        for (let s = after + 1; s <= next; s++) events.push({seq: s, revision: 1, type: 'TurnMetered'});
        return Response.json({
          ok: true,
          projectId: '22222222-2222-4222-8222-222222222222',
          taskId: '33333333-3333-4333-8333-333333333333',
          revision: 5,
          seq: 1000,
          data: {
            state: 'WAITING_USER',
            track: 'api',
            inputVersion: 2,
            inputDigest: 'b'.repeat(64),
            inputs: [],
            decision: null,
            userGate: {
              gateId: '77777777-7777-4777-8777-777777777777',
              kind: 'input',
              question: 'Confirm changed project input?',
              decisionId: null,
              evidenceDigest: 'b'.repeat(64),
            },
            resumeGate: null,
            heads: [],
            stale: 0,
            budget: {currency: 'USD', limit: {maxCostMicros: 1000000}, used: {}, reserved: {}},
            allowed: ['status'],
            events,
            nextSeq: next,
            hasMore: next < 1000,
          },
        });
      }
      if (mode === 'paused_stale4' || mode === 'paused_whole') {
        return Response.json({
          ok: true,
          projectId: '22222222-2222-4222-8222-222222222222',
          taskId: '33333333-3333-4333-8333-333333333333',
          revision: 6,
          seq: 1001,
          data: {
            state: 'PAUSED',
            ...(mode === 'paused_whole' && {pendingReasons:['RUNTIME_INCOMPATIBLE'],blockedStages:[{partId:null,stage:'whole_views'}]}),
            track: 'api',
            inputVersion: 2,
            inputDigest: 'b'.repeat(64),
            inputs: [],
            decision: {
              decisionId: '88888888-8888-4888-8888-888888888888',
              ...(mode === 'paused_whole' && {reasons:['RUNTIME_INCOMPATIBLE']}),
              kind: mode === 'paused_whole' ? 'BATCH_EXCEPTION' : 'STALE',
              evidenceDigest: 'c'.repeat(64),
              evidence: mode === 'paused_whole' ? {kind:'BATCH_EXCEPTION',failed:[],succeeded:[]} : {kind: 'STALE', stale: 4, candidates: [], comparisons: [], tried: ['bevel'], options: ['reroute']},
            },
            userGate: null,
            resumeGate: {
              gateId: '44444444-4444-4444-8444-444444444444',
              kind: 'resume',
              decisionId: '88888888-8888-4888-8888-888888888888',
              evidenceDigest: 'c'.repeat(64),
            },
            heads: [],
            stale: 4,
            budget: {currency: 'USD', limit: {maxCostMicros: 1000000}, used: {}, reserved: {}},
            allowed: ['status'],
            events: [],
            nextSeq: 1001,
            hasMore: false,
          },
        });
      }
      // mode === 'mixed_bom_routes'
      return Response.json({
        ok: true,
        projectId: '22222222-2222-4222-8222-222222222222',
        taskId: '33333333-3333-4333-8333-333333333333',
        revision: 7,
        seq: 1002,
        data: {
          state: 'WAITING_USER',
          track: 'api',
          inputVersion: 2,
          inputDigest: 'b'.repeat(64),
          inputs: [],
          decision: {
            decisionId: '99999999-9999-4999-8999-999999999999',
            kind: 'BOM_READY',
            evidenceDigest: 'd'.repeat(64),
            evidence: {
              kind: 'BOM_READY',
              bomId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
              summary: 'Two parts',
              dimensions: [1, 1, 1.6],
              units: 'm',
              requiresConfirmation: true,
              parts: [
                {id: 'cape', name: 'Cape', surfaceType: 'hard_surface'},
                {id: 'armor', name: 'Armor', surfaceType: 'organic'},
              ],
            },
          },
          userGate: {
            gateId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
            kind: 'production',
            question: 'Confirm BOM',
            decisionId: '99999999-9999-4999-8999-999999999999',
            evidenceDigest: 'd'.repeat(64),
          },
          resumeGate: null,
          heads: [],
          stale: 0,
          budget: {currency: 'USD', limit: {maxCostMicros: 1000000}, used: {}, reserved: {}},
          allowed: ['inspect', 'revise'],
          events: [],
          nextSeq: 1002,
          hasMore: false,
        },
      });
    }
    if (u === '/api/master/event') {
      postedEvents.push(JSON.parse(opts.body));
      return Response.json({ok: true, taskId: '33333333-3333-4333-8333-333333333333', revision: 8, seq: 1003});
    }
    return Response.json({installed: true, authenticated: true, models: []});
  };
  let stream;
  ctx.EventSource = class { constructor() { stream = this; } };
  const src = source('agy-sessions-ui');
  const ui = vm.runInNewContext(src.slice(src.indexOf('export function')).replace('export function', 'function') + '\ninitAgySessionsUI(hooks)', ctx);
  ui.openDrawer();
  await new Promise(resolve => setTimeout(resolve, 25));

  // B08: 1,000 events paginated across all 10 pages without skipping 801..1000
  assert.deepEqual(afterSeqVisited.slice(-10), [0, 100, 200, 300, 400, 500, 600, 700, 800, 900]);
  assert.equal(ui.getMasterPlaneState().lastCursorSeq, 1000);

  // B07 (part 1): standalone input-drift gate with decisionId:null is enabled and posts scope:'input'
  const msHost = ctx.select('#agyMilestoneHost');
  const inputBtn = msHost.children[0].children.at(-1).children[0];
  assert.equal(inputBtn.disabled, false);
  await inputBtn.onclick();
  assert.equal(postedEvents[0].option, 'approve');
  assert.equal(postedEvents[0].scope, 'input');
  assert.equal(postedEvents[0].decisionId, null);

  // B07 (part 2): PAUSED STALE=4 with resumeGate enables both buttons and posts scope:'resume'
  mode = 'paused_stale4';
  await ui.refreshMasterStatus({resetCursor: false});
  const staleBar = msHost.children.at(-1).children.at(-1);
  assert.equal(staleBar.children[0].disabled, false);
  assert.equal(staleBar.children[1].disabled, false);
  await staleBar.children[0].onclick();
  assert.equal(postedEvents[1].option, 'resume');
  assert.equal(postedEvents[1].scope, 'resume');
  assert.equal(postedEvents[1].gateId, '44444444-4444-4444-8444-444444444444');

  // N01: mixed opposite-direction route edits submit full BOM draft preserving both target surfaceTypes
  mode = 'mixed_bom_routes';
  await ui.refreshMasterStatus({resetCursor: false});
  const findSelects = (node, acc) => {
    if (!node) return acc;
    if (String(node.className || '').includes('agy-ms-route-sel')) acc.push(node);
    for (const c of node.children || []) findSelects(c, acc);
    return acc;
  };
  const selects = findSelects(msHost.children.at(-1), []);
  assert.equal(selects.length, 2);
  selects[0].value = 'organic';
  selects[0].onchange();
  const selects2 = findSelects(msHost.children.at(-1), []);
  selects2[1].value = 'hard_surface';
  selects2[1].onchange();
  const bomActionBar = msHost.children.at(-1).children.at(-1);
  await bomActionBar.children[0].onclick();
  assert.equal(postedEvents[2].patch.kind, 'bom');
  assert.deepEqual(
    postedEvents[2].patch.parts.map(p => [p.id, p.surfaceType]),
    [['cape', 'organic'], ['armor', 'hard_surface']]
  );

  mode = 'paused_whole';
  await ui.refreshMasterStatus({resetCursor: false});
  const resume = msHost.children.at(-1);
  assert.ok(resume.children.some(c=>c.textContent==='RUNTIME_INCOMPATIBLE'));
  await resume.children.at(-1).children[0].onclick();
  assert.equal(postedEvents.at(-1).scope,'resume');
  assert.equal(postedEvents.at(-1).option,'resume');

  // B10: built-in assistant lastResponse renders alongside user Q1 even when logs only holds user entry
  stream.onmessage({
    data: JSON.stringify({
      event: 'run-complete',
      stage: 'master',
      session: {
        stage: 'master',
        conversationId: 'pi-1',
        status: 'completed',
        turnCount: 1,
        lastResponse: 'REPLY_TEST',
        logs: [{kind: 'user', text: 'Q1'}],
      },
    }),
  });
  const logView = ctx.select('#agyLogViewport');
  const renderedTexts = logView.children.map(c => c.textContent);
  assert.ok(renderedTexts.some(t => t.includes('Q1')));
  assert.ok(renderedTexts.includes('REPLY_TEST'));
});
