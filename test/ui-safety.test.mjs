import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import * as graph from '../public/node-graph.mjs';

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
