import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {startMorphoGemServer} from '../server.mjs';
import {initModAndSystemUI} from '../public/mod-manager-ui.mjs';

test('saved agy path survives environment reset; login failure is not a missing installation', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mg agy status '));
  const bin = path.join(dir, 'mock-agy.mjs');
  const settings = path.join(dir, 'settings.json');
  const env = {MORPHOGEM_SETTINGS_FILE: settings, MORPHOGEM_NO_BLENDER: '1', MORPHOGEM_AGY_CLI: '', AGY_CLI: '', AGY_BIN: '', LOCALAPPDATA: dir, USERPROFILE: dir};
  const before = {...process.env};
  let srv;
  t.after(async () => {
    if (srv) {
      srv.server.closeAllConnections();
      await new Promise(resolve => srv.server.close(resolve));
    }
    for (const key of Object.keys(env)) {
      if (before[key] === undefined) delete process.env[key];
      else process.env[key] = before[key];
    }
    await fs.rm(dir, {recursive: true, force: true});
  });
  Object.assign(process.env, env);
  await fs.writeFile(bin, `
    if (process.argv[2] === '--version') console.log('agy 1');
    if (process.argv[2] === 'models') console.log('test-model');
    if (process.argv[2] === 'login') process.exitCode = 1;
  `);
  srv = await startMorphoGemServer({host: '127.0.0.1', port: 0, sessionOptions: {directory: dir, stateFile: path.join(dir, 'session.json')}});
  const post = agyCliPath => fetch(`${srv.url}/api/system/settings`, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({agyCliPath})});
  const saved = await (await post(process.platform === 'win32' ? '"%LOCALAPPDATA%\\mock-agy.mjs"' : '~/mock-agy.mjs')).json();
  assert.equal(saved.agyConfiguredRaw, bin);
  assert.equal(saved.agyValid, true);
  const staleBin = path.join(dir, 'agy.mjs');
  await fs.writeFile(staleBin, `console.log('old desktop path');`);
  process.env.AGY_CLI = staleBin;
  assert.equal((await post(path.join(dir, 'missing', 'agy'))).status, 400);
  const status = await (await fetch(`${srv.url}/api/agy/status`)).json();
  assert.equal(status.installed, true);
  assert.equal(status.authenticated, false);
  assert.equal(status.configuredPath, bin);
  assert.equal(status.agyPath, bin);
  assert.equal(status.version, 'agy 1');
  const capabilities = async () => (await fetch(`${srv.url}/api/capabilities`)).json();
  assert.equal((await capabilities()).agyCliPath, bin);
  process.env.MORPHOGEM_AGY_CLI = staleBin;
  assert.equal((await capabilities()).agyCliPath, staleBin);
  delete process.env.MORPHOGEM_AGY_CLI;
  delete process.env.AGY_CLI;
  await fs.writeFile(bin, `if (process.argv[2] === 'models') console.log('test-model');`);
  const login = await (await fetch(`${srv.url}/api/agy/login`, {method: 'POST'})).json();
  assert.equal(login.alreadyAuthenticated, true);
  assert.equal(login.status.authenticated, true);
  assert.equal(login.status.models[0].slug, 'test-model');
});

test('settings publish the latest status after saving, reuse login status and report probe errors', async t => {
  const elements = new Map();
  function querySelector(id) {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  }
  function element() {
    return Object.assign(new EventTarget(), {style: {}, value: '', append() {}, before() {}, replaceChildren() {}, querySelector, querySelectorAll: () => []});
  }
  globalThis.document = {querySelector, createElement: element, body: element()};
  globalThis.window = new EventTarget();
  t.after(() => { delete globalThis.document; delete globalThis.window; });
  const statuses = [];
  window.addEventListener('morphogem-agy-settings-changed', e => statuses.push(e.detail?.status));
  const initial = Promise.withResolvers();
  const ready = {installed: true, authenticated: false, agyPath: 'agy', models: [], version: '1'};
  const loggedIn = {...ready, authenticated: true};
  let probes = 0;
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    if (url === '/api/agy/status') {
      if (++probes === 1) return initial.promise;
      if (probes === 2) return Response.json(ready);
      return new Response(null, {status: 503});
    }
    if (url === '/api/agy/login') return Response.json({alreadyAuthenticated: true, status: loggedIn});
    if (url === '/api/system/settings' && opts?.method === 'POST') return Response.json({agyValid: true, agyConfiguredRaw: 'agy', agyCliPath: 'agy'});
    return new Response(null, {status: 404});
  });
  initModAndSystemUI({});
  querySelector('#agyPathInput').value = 'agy';
  querySelector('#saveAgyBtn').onclick();
  await new Promise(resolve => setImmediate(resolve));
  initial.resolve(Response.json({installed: false}));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(statuses, [ready]);
  assert.equal(querySelector('#agyInstallHintBox').hidden, true);
  await querySelector('#agyLoginBtn').onclick();
  assert.equal(probes, 2);
  assert.deepEqual(statuses, [ready, loggedIn]);
  await querySelector('#agyRefreshBtn').onclick();
  assert.match(querySelector('#agyStatusTag').textContent, /检测失败/);
  assert.equal(querySelector('#agySaveMsg').textContent, 'HTTP 503');
  assert.deepEqual(statuses, [ready, loggedIn, undefined]);
});
