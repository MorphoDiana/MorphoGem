import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import {createRequire} from 'node:module';

const chrome = process.env.MORPHOGEM_TEST_CHROME;

test('AI settings stay editable across delayed checks, out-of-order tabs and reopen', {skip: !chrome}, async t => {
  const {launch} = createRequire(new URL('../tripo_mcp/package.json', import.meta.url))('puppeteer-core');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mg-config-ui-'));
  const agy = path.join(dir, 'mock-agy.mjs');
  const env = {
    MORPHOGEM_SETTINGS_FILE: path.join(dir, 'settings.json'), MORPHOGEM_USERDATA_DIR: dir,
    MORPHOGEM_AGY_CLI: agy, MORPHOGEM_MODS_DIR: path.join(dir, 'Mods'),
    CODEX_HOME: dir, HOME: dir, USERPROFILE: dir, LOCALAPPDATA: dir, APPDATA: dir,
    PATH: [path.dirname(process.execPath), process.env.SystemRoot && path.join(process.env.SystemRoot, 'System32')]
      .filter(Boolean).join(path.delimiter),
  };
  const before = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  let browser, server;
  const provider = http.createServer((req, res) => {
    if (req.url !== '/v1/models' || req.method !== 'GET') return res.writeHead(404).end();
    res.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify({data: [{id: 'local-demo'}]}));
  });
  t.after(async () => {
    await browser?.close();
    for (const host of [server, provider]) {
      host?.close();
      host?.closeAllConnections();
    }
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.rm(dir, {recursive: true, force: true, maxRetries: 5});
  });
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  const endpoint = 'http://127.0.0.1:' + provider.address().port + '/v1';
  browser = await launch({executablePath: chrome, headless: true, userDataDir: path.join(dir, 'chrome'),
    defaultViewport: {width: 1280, height: 820}});
  Object.assign(process.env, env);
  await fs.writeFile(agy, "if (process.argv[2] === 'models') console.log('local-worker');");
  const {startMorphoGemServer} = await import('../server.mjs');
  const app = await startMorphoGemServer({port: 0, sessionOptions: {
    directory: path.join(dir, 'Projects'), stateFile: path.join(dir, 'session.json'),
  }});
  server = app.server;
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(app.url);
  await page.waitForFunction(() => !document.body.inert && !!document.querySelector('#openAiConfigBtn').onclick);
  await page.click('#openSettingsBtn');
  await page.waitForSelector('#openAiConfigBtn', {visible: true});

  // Hold responses, not sockets. Summary, save and provider requests still use
  // the real server. Never start a Blender check in this interaction test.
  await page.evaluate(() => {
    const original = window.fetch;
    window.pending = {health: [], roles: [], track: []};
    window.fetch = async (url, init) => {
      if (url !== '/api/ai-config') return original(url, init);
      const {action, summary, op} = JSON.parse(init.body);
      const bucket = action === 'production-health' ? 'health' : action === 'cli-list' && !summary ? 'roles'
        : action === 'track-config' && op === 'get' && window.delayTrack ? 'track' : null;
      const response = bucket === 'health' ? Response.json({ok: true, productionReady: false, pythonAbi: 'demo-abi'})
        : await original(url, init);
      if (bucket && await new Promise(resolve => window.pending[bucket].push(resolve))) {
        return Response.json({error: 'Stale request failed'}, {status: 503});
      }
      return response;
    };
  });
  const waitFor = (key, count = 1) =>
    page.waitForFunction((k, n) => window.pending[k].length === n, {}, key, count);
  const release = (key, index = 0, failed = false) => page.evaluate((k, i, fail) => {
    window.pending[k].splice(i, 1)[0](fail);
  }, key, index, failed);
  const tab = i => page.click('.ai-config > .aic-row > button:nth-child(' + i + ')');
  const close = async () => {
    await page.click('.ai-config .dialog-top button');
    await page.waitForSelector('dialog.ai-config', {hidden: true});
  };
  const saved = () => page.waitForFunction(() => /已保存|saved/i.test(document.querySelector('.ai-config .aic-status').textContent));
  const field = selector => page.$eval(selector, el => el.value);
  const review = '.aic-health-box input[type=checkbox]';
  const fee = '.aic-health-box input[type=text]';
  const master = '.ai-config .aic-editor > .aic-pair:first-child input';
  const profile = '.ai-config .aic-editor > .aic-model input';
  const save = '.ai-config .aic-editor .aic-actions button.primary';
  await page.click('#openAiConfigBtn');
  await Promise.all([waitFor('health'), waitFor('roles')]);
  await page.click(review);
  await page.type(fee, '2.75');
  await page.type(master, 'in-progress');
  await release('health');
  await release('roles');
  await page.waitForFunction(() => document.querySelector('.aic-health-box').textContent.includes('demo-abi') &&
    /Untested|待握手实测/.test(document.querySelector('.aic-cli-matrix').textContent));
  assert.equal(await page.$eval(master, el => el === document.activeElement), true);
  assert.equal(await field(master), 'in-progress');
  assert.equal(await field(fee), '2.75');
  assert.equal(await page.$eval(review, el => el.checked), true);
  await page.click('.aic-health-box .aic-row > button');
  await saved();

  // Start a late routing tab read, then finish editing a local provider.
  await tab(3);
  await page.waitForSelector(profile);
  await page.evaluate(() => { window.delayTrack = true; });
  await tab(1);
  await waitFor('track');
  await tab(2);
  await page.waitForSelector('#aic-models');
  await page.click('.ai-config .aic-side hr + button');
  await page.select('.ai-config .aic-pair select', 'ollama');
  await page.type('.ai-config .aic-pair input', 'Local test');
  const base = '.ai-config .aic-editor > .aic-pair + label input';
  await page.type(base, endpoint);
  await release('track');
  await page.click('.ai-config .aic-editor > .aic-model button');
  await page.waitForSelector('#aic-models option[value=local-demo]');
  assert.equal(await field(base), endpoint);
  await page.type(profile, 'local-demo');
  await page.click(save);
  await saved();
  await page.evaluate(() => { window.delayTrack = false; });
  await close();

  // Close during checks. The next dialog shares the in-flight health check,
  // but a stale CLI result must not replace the new profile or steal focus.
  await page.click('#openAiConfigBtn');
  await Promise.all([waitFor('health'), waitFor('roles')]);
  await close();
  await page.click('#openAiConfigBtn');
  await waitFor('roles', 2);
  assert.equal(await page.$eval(review, el => el.checked), true);
  assert.equal(await field(fee), '2.75');
  await tab(3);
  await page.waitForSelector(profile);
  await page.type(profile, 'local-worker');
  await page.click(save);
  await saved();
  await waitFor('roles', 3);
  await page.focus(profile);
  assert.equal(await page.evaluate(() => window.pending.health.length), 1);
  await release('health');
  await release('roles', 2);
  await page.waitForFunction(() => document.querySelector('.aic-editor .aic-probe-badges')?.textContent.includes('untested'));
  await release('roles', 0, true);
  await release('roles', 0, true);
  assert.match(await page.$eval('.aic-editor .aic-probe-badges', el => el.textContent), /untested/);
  assert.equal(await page.$eval(profile, el => el === document.activeElement), true);
  assert.equal(await field(profile), 'local-worker');
  await close();
  await page.click('#openAiConfigBtn');
  await page.waitForSelector(master);
  await tab(2);
  await page.waitForSelector('#aic-models');
  assert.equal(await field(base), endpoint);
  assert.equal(await field(profile), 'local-demo');
  await tab(3);
  await page.waitForSelector(profile);
  assert.equal(await field(profile), 'local-worker');
  assert.deepEqual(errors, []);
});
