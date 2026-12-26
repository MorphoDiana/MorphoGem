import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {aiKeys, getProviderSecret} from '../server/server-ai-keys.mjs';

const fake = 'test-only-fake-credential-4711';
const id = 'openai_compatible';
const get = (state, target = id) => state.providers.find(p => p.id === target);
const json = value => Response.json(value);
async function isolated(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mg-keys-'));
  const old = process.env.MORPHOGEM_SETTINGS_FILE;
  process.env.MORPHOGEM_SETTINGS_FILE = path.join(dir, 'settings.json');
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('network disabled'); });
  t.after(async () => {
    if (old === undefined) delete process.env.MORPHOGEM_SETTINGS_FILE;
    else process.env.MORPHOGEM_SETTINGS_FILE = old;
    await fs.rm(dir, {recursive: true, force: true});
  });
  return path.join(dir, 'ai-keys.json');
}

test('four capabilities, template creation, selection and reset', async t => {
  await isolated(t);
  const initial = await aiKeys('list');
  assert.equal(initial.providers.length, 8);
  assert.equal(initial.activeLlm, null);
  assert.deepEqual([...new Set(initial.providers.map(p => p.capability))].sort(), ['dialogue', 'image', 'model3d', 'multimodal']);
  assert.ok(initial.providers.every(p => p.builtin && !p.configured));
  const local = await aiKeys('save', {id: 'local_engine', enabled: true});
  assert.equal(local.activeLlm, 'local_engine');
  const result = await aiKeys('save', {templateId: 'local_ollama', name: 'Second', makeActive: true});
  const custom = result.providers.find(p => !p.builtin);
  assert.equal(result.activeLlm, custom.id);
  assert.equal(custom.protocol, 'ollama');
  assert.equal((await aiKeys('delete', {id: custom.id})).activeLlm, 'local_engine');
  assert.equal(await getProviderSecret(custom.id), null);
  assert.deepEqual(await aiKeys('delete', {id: 'local_engine'}), initial);
  await assert.rejects(aiKeys('save', {capability: 'image', protocol: 'tripo'}));
  await assert.rejects(aiKeys('save', {id, baseUrl: 'https://user:pass@invalid.test'}));
  await assert.rejects(aiKeys('save', {id, baseUrl: 'http://remote.invalid'}));
});

test('encrypted persistence, secret-free views, blank key reuse and URL binding', async t => {
  const file = await isolated(t);
  const saved = await aiKeys('save', {id, apiKey: fake, enabled: true});
  assert.equal(saved.activeLlm, id);
  assert.ok(get(saved).configured && get(saved).maskedKey);
  assert.ok(!JSON.stringify(saved).includes(fake));
  const disk = await fs.readFile(file, 'utf8');
  assert.ok(!disk.includes(fake));
  assert.ok(!disk.includes(Buffer.from(fake).toString('base64')));
  await aiKeys('save', {id, model: 'next', apiKey: ' ', enabled: false});
  const secret = await getProviderSecret(id);
  assert.ok(secret.apiKey === fake);
  assert.equal(secret.model, 'next');
  assert.equal(secret.enabled, false);
  assert.equal((await aiKeys('list')).activeLlm, null);
  for (const action of ['models', 'test', 'save']) {
    await assert.rejects(aiKeys(action, {id, baseUrl: 'https://other.invalid', apiKey: ''}), /重新填写/);
  }
  assert.equal(fetch.mock.callCount(), 0);
  const tampered = JSON.parse(disk);
  tampered.entries[0].baseUrl = 'https://other.invalid';
  await fs.writeFile(file, JSON.stringify(tampered));
  await assert.rejects(getProviderSecret(id));
  await assert.rejects(aiKeys('test', {id}));
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(get(await aiKeys('delete', {id})).configured, false);
  assert.equal(await getProviderSecret(id), null);
});

test('parallel read-modify-write does not lose channels or overwrite corrupt state', async t => {
  const file = await isolated(t);
  await Promise.all(Array.from({length: 12}, (_, i) => aiKeys('save', {name: `item-${i}`, templateId: 'local_ollama'})));
  assert.equal((await aiKeys('list')).providers.filter(p => !p.builtin).length, 12);
  await fs.writeFile(file, 'broken');
  await assert.rejects(aiKeys('save', {id: 'local_engine'}));
  assert.equal(await fs.readFile(file, 'utf8'), 'broken');
});

test('mocked discovery: header-only credentials, no redirects, no echo or raw errors', async t => {
  await isolated(t);
  await aiKeys('save', {id, apiKey: fake});
  fetch.mock.mockImplementation(async () => json({data: [{id: 'model-a'}, {id: 'model-a'}, {id: `echo-${fake}`}]}));
  assert.deepEqual(await aiKeys('models', {id}), {models: ['model-a']});
  assert.deepEqual(get(await aiKeys('list')).cachedModels, ['model-a']);
  const [url, opts] = fetch.mock.calls[0].arguments;
  assert.equal(url, 'https://api.deepseek.com/v1/models');
  assert.equal(opts.redirect, 'error');
  assert.ok(opts.headers.Authorization === `Bearer ${fake}`);
  fetch.mock.mockImplementation(async () => json({models: [{name: 'models/flash'}]}));
  assert.deepEqual(await aiKeys('models', {templateId: 'gemini_official', apiKey: fake}), {models: ['flash']});
  const [geminiUrl, geminiOpts] = fetch.mock.calls[1].arguments;
  assert.ok(!geminiUrl.includes(fake) && geminiOpts.headers['x-goog-api-key'] === fake);
  fetch.mock.mockImplementation(async () => new Response(fake, {status: 302}));
  await assert.rejects(aiKeys('test', {id}), e => !String(e).includes(fake));
  fetch.mock.mockImplementation(async () => { throw new Error(fake); });
  await assert.rejects(aiKeys('models', {id}), e => !String(e).includes(fake));
  assert.equal(fetch.mock.callCount(), 4);
});

test('local fallback, HTTP MCP, 3D presets and read-only connection test', async t => {
  await isolated(t);
  fetch.mock.mockImplementation(async url => url.endsWith('/api/tags') ? json({models: [{name: 'local'}]}) : new Response(null, {status: 404}));
  assert.deepEqual(await aiKeys('models', {id: 'local_engine'}), {models: ['local']});
  fetch.mock.mockImplementation(async () => json({result: {tools: [{name: 'draw'}]}}));
  assert.deepEqual(await aiKeys('models', {templateId: 'mcp_image_custom'}), {models: ['draw']});
  assert.equal(JSON.parse(fetch.mock.calls.at(-1).arguments[1].body).method, 'tools/list');
  assert.ok((await aiKeys('models', {id: 'tripo_api'})).models.length);
  assert.equal(fetch.mock.callCount(), 3);
  fetch.mock.mockImplementation(async () => json({data: {balance: 1}}));
  assert.equal((await aiKeys('test', {id: 'tripo_api', apiKey: fake})).ok, true);
  assert.ok(fetch.mock.calls.at(-1).arguments[0].endsWith('/account/balance'));
  assert.equal(await getProviderSecret('tripo_api'), null);
});
