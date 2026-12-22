import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import * as graph from '../public/node-graph.mjs';
import {createNewProject} from '../public/mgem-project.mjs';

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
  return {...graph, select, document: {querySelector: select, createElement: element},
    window: {addEventListener: noop}, tr: (_, en) => en, getLocale: () => 'en', onLocaleChange: noop};
}

function consoleFixture(probe = () => new Promise(noop), hooks = {}) {
  const ctx = browser();
  ctx.hooks = hooks;
  ctx.fetch = url => url === '/api/agy/status' ? probe() : new Promise(noop);
  let stream;
  ctx.EventSource = class { constructor() { stream = this; } };
  const src = source('agy-sessions-ui');
  const ui = vm.runInNewContext(src.slice(src.indexOf('const ALL_TAB_IDS')).replace('export function', 'function') + '\ninitAgySessionsUI(hooks)', ctx);
  ui.openDrawer('master');
  return {ui, $: ctx.select, emit: payload => stream.onmessage({data: JSON.stringify({stage: 'master', ...payload})})};
}

test('Blender Agent is opt-in for master chat only and retains the Goal settings', async () => {
  const calls = [];
  const {ui, $} = consoleFixture(undefined, {
    runAgyMaster: options => calls.push({...options}),
    runAgyStage: (stage, ids, options) => calls.push({stage, ...options}),
  });
  const mode = $('#agyMasterMode');
  const send = async () => {
    $('#agyFollowupInput').value = '  model  ';
    await $('#agyFollowupForm').onsubmit({preventDefault: noop});
  };
  $('#agyGoalModeToggle').checked = true;
  $('#agyGoalMaxRoundsSelect').value = '12';
  $('#agyFreshWorkersToggle').checked = true;
  await send();
  assert.deepEqual(calls.pop(), {userMessage: 'model', goalMode: true, maxGoalRounds: 12, freshWorkers: true});
  mode.value = 'blender';
  mode.onchange();
  assert.equal($('#agyGoalControlBar').hidden, false);
  assert.equal($('#agyGoalMaxRoundsSelect').disabled, false);
  assert.ok($('#agyFreshWorkersControl').hidden && $('#agyWorkerModelControl').hidden);
  assert.ok($('#agyQuickDispatchBar').hidden && $('#agyDrawerRunStageBtn').disabled);
  $('#agyDrawerRunStageBtn').onclick();
  assert.equal(calls.length, 0);
  await send();
  assert.deepEqual(calls.pop(), {userMessage: 'model', blenderAgent: true, goalMode: true, maxGoalRounds: 12});
  $('#agyGoalModeToggle').checked = false;
  await send();
  assert.equal(calls.pop().goalMode, false);
  ui.setActiveStage('clay');
  assert.ok($('#agyModeBar').hidden && mode.disabled);
  await send();
  assert.deepEqual(calls.pop(), {userMessage: 'model', stage: 'clay'});
  ui.setActiveStage('master');
  assert.equal(mode.value, 'blender'); // inspecting a worker does not change workspace
  ui.syncMasterMode(false);
  assert.equal(mode.value, 'nodes');
  assert.equal($('#agyFreshWorkersControl').hidden, false);
  $('#agyQuickDispatchBar').children[1].onclick();
  assert.deepEqual(calls.pop(), {intentStage: 'split', goalMode: false, maxGoalRounds: 12, freshWorkers: true});
  ui.setActiveStage('clay');
  ui.closeDrawer();
  ui.syncMasterMode(true);
  assert.equal(mode.value, 'blender');
  assert.equal($('#nodeGraphWorkspace').children.find(el => el.id === 'agySessionsDrawer').hidden, true);
  ui.openDrawer();
  await send();
  assert.deepEqual(calls.pop(), {userMessage: 'model', blenderAgent: true, goalMode: false, maxGoalRounds: 12});
});

test('master request isolates Blender headers, skips graph gates for chat and reports actual Goal outcomes', async () => {
  const src = source('studio-app');
  const ctx = browser();
  let headers, toast, goalStatus;
  Object.assign(ctx, {
    state: {}, viewsRequestInFlight: false, canvasCtrl: null, agyUiCtrl: null,
    pollSessionStatus: noop, setSaveBadge: noop, pruneUnusedGraphDocuments: noop,
    packProject: async () => ({}), computeProjectDocsKey: noop, recordSyncedSnapshot: noop,
    syncExternalDiskChangesFromServer: noop, updateLockStateFromRequest: noop,
    showToast: text => { toast = text; },
    fetch: async (url, options) => {
      if (url !== '/api/agy/master/run') return Response.json({});
      headers = options.headers;
      return Response.json({goalMode: true, goalRoundsRan: 12, goalStatus});
    },
  });
  const {runAgyMaster} = vm.runInNewContext(`({${src.slice(src.indexOf('  runAgyMaster: async'), src.indexOf('  runAgyStage: async'))}})`, ctx);
  const agent = {blenderAgent: true, userMessage: 'model', goalMode: true, maxGoalRounds: 12};
  for (const [status, expected] of Object.entries({completed: /Completed in 12/, waiting_user: /waiting for your reply/, stalled: /stalled/, max_rounds: /limit of 12/})) {
    goalStatus = status;
    await runAgyMaster(agent);
    assert.equal(headers['x-blender-agent'], '1');
    assert.equal(headers['X-Goal-Mode'], '1');
    assert.equal(headers['X-Goal-Max-Rounds'], '12');
    assert.equal(headers['X-Fresh-Workers'], undefined);
    assert.match(toast, expected);
    assert.doesNotMatch(toast, /confirmation|node/i);
  }
  for (const overrides of [{blenderAgent: false}, {intentStage: 'split'}, {targetNodeIds: ['part']}]) {
    headers = null;
    await runAgyMaster({...agent, ...overrides});
    assert.equal(headers['x-blender-agent'], undefined);
    assert.equal(headers['X-Fresh-Workers'], '1');
  }
});

test('flow feedback starts only a direct Goal branch and never uploads the canvas', async () => {
  const src = source('studio-app');
  const ctx = browser();
  let sent;
  Object.assign(ctx, {
    state:{project:{id:'demo'}},switchingProject:false,hasUnsavedLocalEdits:false,viewsRequestInFlight:false,
    canvasCtrl:null,agyUiCtrl:null,pollSessionStatus:noop,setSaveBadge:noop,showToast:noop,
    syncExternalDiskChangesFromServer:async()=>{},updateLockStateFromRequest:noop,
    fetch:async (url,options) => {
      if (url === '/api/agy/master/run') sent = options;
      return Response.json({goalStatus:'completed'});
    },
  });
  const {runAgyMaster}=vm.runInNewContext(`({${src.slice(src.indexOf('  runAgyMaster: async'),src.indexOf('  runAgyStage: async'))}})`,ctx);
  const refinement={projectId:'demo',part:'Radar',checkpointId:'id',key:'k',fromStage:'clay',throughStage:'material'};
  const request={blenderAgent:true,goalMode:true,userMessage:'fix radar',refinement};
  await runAgyMaster(request);
  assert.equal(sent.headers['Content-Type'],'application/json');
  assert.deepEqual(JSON.parse(sent.body),{...request,locale:'en',maxGoalRounds:8});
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

test('historical dispatch stays read-only even when its logs disappear', async () => {
  const ctx = browser();
  const actions = [];
  ctx.fetch = (url, options) => {
    if (options?.method === 'POST') actions.push([url,options.body]);
    return new Promise(noop);
  };
  const src = source('agy-sessions-ui');
  const init = vm.runInNewContext(src.slice(src.indexOf('const ALL_TAB_IDS')).replace('export function', 'function') + '\ninitAgySessionsUI', ctx);
  const ui = init({runAgyStage: () => actions.push('run'), stopAgyRun: () => actions.push('stop')});
  // The local configuration endpoint uses POST even for the initial read-only lookup.
  assert.deepEqual(actions.splice(0), [['/api/ai-config',JSON.stringify({action:'cli-list'})]]);
  const state = ui.getSessionsState();
  state.master.logs = [{kind: 'dispatch', stage: 'clay', dispatchId: 'old'}];
  state.sessions.clay.logs = [{text: 'live'}];
  state.dispatches.push({id: 'old', stage: 'clay', logs: [{text: 'archived'}]});
  const $ = ctx.select;
  ui.openDrawer('master');
  const log = $('#agyLogViewport');
  log.children[0].children[0].children[1].onclick();
  assert.equal(log.children[0].textContent, 'archived');
  assert.ok($('#agyTurnsBadge').hidden && $('#agyTokensBadge').hidden);
  state.dispatches = [];
  ui.openDrawer();
  assert.match(log.children[0].textContent, /No logs/);
  $('#agyFollowupInput').value = 'draft';
  assert.ok($('#agyFollowupInput').disabled);
  for (const id of ['RunStage', 'Stop', 'Reset']) {
    const btn = $(`#agyDrawer${id}Btn`);
    assert.ok(btn.disabled);
    await btn.onclick();
  }
  await $('#agyFollowupForm').onsubmit({preventDefault: noop});
  assert.deepEqual(actions, []);
  assert.equal($('#agyFollowupInput').value, 'draft');
  ui.setActiveStage('clay');
  assert.equal(log.children[0].textContent, 'live');
  await $('#agyFollowupForm').onsubmit({preventDefault: noop});
  assert.deepEqual(actions, ['run']);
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
