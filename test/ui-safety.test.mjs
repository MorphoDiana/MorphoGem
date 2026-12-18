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

function consoleFixture(probe = () => new Promise(noop)) {
  const ctx = browser();
  ctx.fetch = url => url === '/api/agy/status' ? probe() : new Promise(noop);
  let stream;
  ctx.EventSource = class { constructor() { stream = this; } };
  const src = source('agy-sessions-ui');
  const ui = vm.runInNewContext(src.slice(src.indexOf('const ALL_TAB_IDS')).replace('export function', 'function') + '\ninitAgySessionsUI()', ctx);
  ui.openDrawer('master');
  return {ui, $: ctx.select, emit: payload => stream.onmessage({data: JSON.stringify({stage: 'master', ...payload})})};
}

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

test('blueprint badges distinguish BOM inheritance, direct guides, incomplete and disconnected branches', () => {
  const ctx = browser();
  const src = source('node-canvas');
  const badge = vm.runInNewContext(src.slice(src.indexOf('function blueprintBadge('), src.indexOf('function buildNodeBody(')) + 'blueprintBadge', ctx);
  const g = createNewProject({preset: 'blender_mcp_auto_pipeline'}).nodeGraph;
  const first = type => g.nodes.find(n => n.type === type);
  const whole = first('balance_views'), pd = first('part_design'), pv = first('part_views');
  assert.match(badge(g, pd).children[0].textContent, /Incomplete.*0\/6/);
  for (const k of graph.getViewKeysForNode(whole)) whole.data.views[k] = {path: k, sha256: k};
  assert.match(badge(g, pv).children[0].textContent, /Awaiting approval/);
  whole.data.confirmed = true;
  pd.params.mountBase = 'roof';
  pd.params.guideBboxes = {front: [0, 0, 1, 1], top: [0, 0, 1, 1]};
  for (const n of [pd, pv]) {
    const card = badge(g, n);
    assert.equal(card.dataset.compactKeep, '1');
    assert.equal(card.dataset.ready, '1');
    assert.match(card.children[0].textContent, /Inherited.*6\/6.*BOM/);
    assert.match(card.children[1].textContent, /Confirmed.*2 regions.*roof/);
  }
  g.edges = g.edges.filter(e => e.fromNode !== whole.id);
  assert.equal(badge(g, pv), null);
  graph.connectPorts(g, whole.id, 'guide', pd.id, 'guide');
  assert.match(badge(g, pd).children[0].textContent, /Direct/);
});

test('compact score action accepts a single front, then waits for the remaining approved batch', () => {
  const g = createNewProject({preset: 'blender_mcp_auto_pipeline'}).nodeGraph;
  const node = g.nodes.find(n => n.type === 'balance_views');
  assert.equal(node.params.viewsThreshold, 85);
  assert.equal(node.params.enableViewsAudit, true);
  const src = source('node-canvas');
  const start = src.indexOf('const allViewsLoaded = loadedViewCount');
  for (const [loadedViewCount, locked, enabled] of [[0,false,false],[1,false,true],[4,true,false],[6,true,true]]) {
    const ctx = browser();
    const keys = graph.getViewKeysForNode(node);
    node.data.views = Object.fromEntries(keys.slice(0,loadedViewCount).map(k=>[k,{path:`${k}.png`,sha256:k}]));
    node.data.frontAudit = locked ? {signature:graph.frontSignature(g,node), passed:true,
      style:{passed:true,structure:95,color:95,style:95,angles:{front:{passed:true,style:95,color:95,scores:{structure:95}}}}} : null;
    let request;
    Object.assign(ctx, {node, g, keys, loadedViewCount, body: ctx.document.createElement(), singleReqBtn:ctx.document.createElement(),
      isWholeBlueprint: graph.isUpstreamWholeViewsNode(g, node.id), hooks: {runAgyMaster: args => {request = args;}}});
    vm.runInNewContext(src.slice(start, src.indexOf("if (node.type === 'balance_views' && (isUpstreamWholeViewsNode", start)), ctx);
    const btn = ctx.body.children.find(c => c.className === 'ng-btn cyan');
    assert.equal(btn.dataset.compactKeep, '1');
    assert.equal(btn.disabled, !enabled);
    if (locked) assert.match(ctx.body.children[0].textContent, /Front locked.*Color 95/);
    if (loadedViewCount === 1) assert.match(btn.textContent, /Review front/);
    if (btn.disabled) continue;
    btn.onclick();
    const selection = graph.selectAgyStageExecution(g, Array.from(request.targetNodeIds), request.intentStage);
    assert.equal(selection.subStage, 'views_audit');
    assert.deepEqual(selection.targets.map(n => n.id), [node.id]);
  }
});

test('resume button preserves the failed image dispatch scope and task, not the whole canvas', () => {
  const ctx=browser();
  ctx.fetch=()=>new Promise(noop);
  const src=source('agy-sessions-ui');
  const init=vm.runInNewContext(src.slice(src.indexOf('const ALL_TAB_IDS')).replace('export function','function')+'\ninitAgySessionsUI',ctx);
  const calls=[];
  const ui=init({runAgyStage:(...args)=>calls.push(args)});
  const state=ui.getSessionsState();
  state.dispatches.push({id:'failed',stage:'views',status:'error',targetNodeIds:['a','b'],taskBrief:'same prompt'});
  ui.openDrawer('master');
  const btn=ctx.select('#agyResumeImagesBtn');
  assert.equal(btn.hidden,false);
  btn.onclick();
  assert.deepEqual(JSON.parse(JSON.stringify(calls)),[['views',['a','b'],{userMessage:'same prompt',forceNewSession:true}]]);
  state.dispatches.at(-1).status='completed';
  ui.openDrawer('master');
  assert.equal(btn.hidden,true);
  btn.onclick();
  assert.equal(calls.length,1);
});

test('historical dispatch stays read-only even when its logs disappear', async () => {
  const ctx = browser();
  const actions = [];
  ctx.fetch = (url, options) => {
    if (options?.method === 'POST') actions.push(url);
    return new Promise(noop);
  };
  const src = source('agy-sessions-ui');
  const init = vm.runInNewContext(src.slice(src.indexOf('const ALL_TAB_IDS')).replace('export function', 'function') + '\ninitAgySessionsUI', ctx);
  const ui = init({runAgyStage: () => actions.push('run'), stopAgyRun: () => actions.push('stop')});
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
