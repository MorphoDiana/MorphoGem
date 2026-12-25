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
  const ui = vm.runInNewContext(src.slice(src.indexOf('export function')).replace('export function', 'function') + '\ninitAgySessionsUI(hooks)', ctx);
  ui.openDrawer('master');
  return {ui, $: ctx.select, emit: payload => stream.onmessage({data: JSON.stringify({stage: 'master', ...payload})})};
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

test('master request runs unified hybrid pipeline by default and handles tripo_auth_required pause cleanly', async () => {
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
    syncExternalDiskChangesFromServer:async()=>{},updateLockStateFromRequest:noop,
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
