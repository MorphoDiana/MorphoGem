import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as tick} from 'node:timers/promises';
import {getLocale, setLocale} from '../public/i18n.mjs';
import {initModAndSystemUI} from '../public/mod-manager-ui.mjs';

test('image settings load, check Banana without saving, and save independently of agy and Blender', async t => {
  const elements = new Map();
  function querySelector(id) {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  }
  function element() {
    return Object.assign(new EventTarget(), {style: {}, value: '', append() {}, before() {}, replaceChildren() {}, querySelector, querySelectorAll: () => []});
  }
  const locale = getLocale();
  globalThis.document = {querySelector, createElement: element, body: element()};
  globalThis.window = new EventTarget();
  t.after(() => {
    setLocale(locale);
    delete globalThis.document;
    delete globalThis.window;
  });
  setLocale('zh-CN');
  const posts = [];
  let settings = {bananaPath: 'auto/Banana.exe'};
  let reply = {ok: true, bananaPath: 'custom/Banana.exe', profileExists: false};
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    if (opts?.method === 'POST') {
      posts.push([url, JSON.parse(opts.body)]);
      return Response.json(reply, {status: reply.error ? 400 : 200});
    }
    if (url === '/api/system/settings') return Response.json(settings);
    return new Response(null, {status: 404});
  });
  initModAndSystemUI({});
  await tick();
  const schedulerField = key => querySelector(`#scheduler-${key}`);
  assert.equal(schedulerField('enabled').checked, true);
  assert.equal(schedulerField('image').value, '2');
  assert.match(querySelector('#schedulerHint').textContent, /强制锁定/);
  const provider = querySelector('#imageProviderSelect');
  const path = querySelector('#bananaPathInput');
  const resolution = querySelector('#bananaResolutionSelect');
  const credits = querySelector('#bananaMaxCreditsInput');
  const check = querySelector('#checkBananaBtn');
  const save = querySelector('#saveImageProviderBtn');
  const msg = querySelector('#imageProviderMsg');
  assert.equal(provider.value, 'agy');
  assert.equal(path.value, settings.bananaPath);
  assert.equal(resolution.value, '1K');
  assert.equal(credits.value, '0');
  provider.value = 'banana';
  provider.onchange();
  assert.equal(querySelector('#bananaOptions').hidden, false);
  path.value = ' custom ';
  await check.onclick();
  assert.deepEqual(posts, [['/api/system/banana-status', {bananaPath: 'custom'}]]);
  assert.equal(path.value, reply.bananaPath);
  assert.match(msg.textContent, /未找到/);
  setLocale('en');
  assert.match(querySelector('#bananaHint').textContent, /no fallback to agy/);
  reply.profileExists = true;
  await check.onclick();
  assert.match(msg.textContent, /Sign-in not verified/);
  reply = {error: 'missing EXE'};
  await check.onclick();
  assert.match(msg.textContent, /missing EXE/);
  for (const value of ['', '-1', '1.5', '101']) {
    credits.value = value;
    await save.onclick();
    assert.match(msg.textContent, /whole number/);
  }
  assert.equal(posts.length, 3);
  credits.value = '100';
  resolution.value = '2K';
  reply = {ok: true};
  await save.onclick();
  settings = {imageProvider: 'banana', bananaPath: 'custom/Banana.exe', bananaResolution: '2K', bananaMaxCredits: 100};
  assert.deepEqual(posts[3], ['/api/system/settings', settings]);
  assert.match(msg.textContent, /saved/);
  provider.value = 'agy';
  provider.onchange();
  await save.onclick();
  assert.deepEqual(posts[4], ['/api/system/settings', {...settings, imageProvider: 'agy'}]);
  settings.scheduler = {image:5, audit:4, local:8, blender:3, adaptive:false, resume:false};
  window.dispatchEvent(new Event('morphogem-refresh-settings'));
  await tick();
  assert.equal(provider.value, 'banana');
  assert.equal(credits.value, '100');
  assert.equal(resolution.value, '2K');
  provider.value = 'agy-flow';
  provider.onchange();
  assert.equal(querySelector('#bananaOptions').hidden,false);
  assert.match(querySelector('#agyFlowOption').textContent,/503/);
  reply = {ok:true};
  await save.onclick();
  assert.equal(posts.at(-1)[1].imageProvider,'agy-flow');
  assert.equal(provider.value,'agy-flow');
  assert.match(querySelector('#schedulerHint').textContent, /always locked/);
  assert.equal(schedulerField('image').value, '5');
  assert.equal(schedulerField('adaptive').checked, false);
  assert.equal(schedulerField('resume').checked, false);
  schedulerField('enabled').checked = false;
  const saveScheduler = querySelector('#saveSchedulerBtn');
  const scheduler = {...settings.scheduler, enabled:false};
  reply = {error:'invalid scheduler'};
  await saveScheduler.onclick();
  assert.match(querySelector('#schedulerMsg').textContent, /invalid scheduler/);
  assert.equal(saveScheduler.disabled, false);
  reply = {ok:true, scheduler:{...scheduler, flow:1}};
  await saveScheduler.onclick();
  assert.deepEqual(posts.at(-1), ['/api/system/settings', {scheduler}]);
  assert.match(querySelector('#schedulerMsg').textContent, /saved/);
  assert.equal(provider.value, 'agy-flow');
  provider.value = 'codexcli';
  provider.onchange();
  assert.equal(querySelector('#bananaOptions').hidden,true);
  assert.equal(querySelector('#codexCliHint').hidden,false);
  assert.match(querySelector('#codexCliHint').textContent,/codex login/);
  await save.onclick();
  assert.deepEqual(posts.at(-1), ['/api/system/settings', {imageProvider:'codexcli'}]);
});
