import test from 'node:test';
import assert from 'node:assert/strict';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {Readable, Writable} from 'node:stream';
import {createNewProject, packProject, zipStoreBytes} from '../public/mgem-project.mjs';
import {startMorphoGemServer} from '../server.mjs';
import {createMockAgentRuntime} from '../server/server-agent-runtime.mjs';
import {createWorkshopJobs} from '../server/server-workshop-jobs.mjs';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mg-library-'));
  const apps = new Set();
  for (const [key, value] of Object.entries({
    MORPHOGEM_SETTINGS_FILE: path.join(root, 'settings.json'),
    MORPHOGEM_SESSION_FILE: path.join(root, 'A.json'),
    MORPHOGEM_USERDATA_DIR: root, MORPHOGEM_MODS_DIR: path.join(root, 'Mods'),
  })) {
    const before = process.env[key];
    process.env[key] = value;
    t.after(() => { if (before == null) delete process.env[key]; else process.env[key] = before; });
  }
  async function close(app) {
    await new Promise(resolve => { app.server.close(resolve); app.server.closeAllConnections(); });
    apps.delete(app);
  }
  t.after(async () => {
    for (const app of apps) await close(app);
    await fs.rm(root, {recursive: true, force: true, maxRetries: 4});
  });
  const start = async (name, runtime = createMockAgentRuntime([]), legacyStateFile) => {
    const sessionOptions = {directory: path.join(root, name), stateFile: path.join(root, name + '.json'), legacyStateFile};
    const app = await startMorphoGemServer({port: 0, sessionOptions, masterOptions: {runtime}});
    apps.add(app);
    app.post = (endpoint, body) => fetch(app.url + '/api/' + endpoint, {
      method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(body),
    });
    return app;
  };
  const project = createNewProject({name: '同名工程', preset: 'standard_split'});
  const bytes = (await packProject(project)).bytes;
  return {root, start, close, project, bytes};
}

test('libraries keep identical project IDs and names distinct on save, export, recent open and restart', async t => {
  const {start, close, project, bytes} = await fixture(t);
  const a = await start('A'), b = await start('B');
  const [{active: first}, {active: second}] = await Promise.all([a, b].map(app => app.sessionMgr.saveArchiveBytes(bytes)));
  assert.equal(first.id, second.id);
  assert.notEqual(first.path, second.path);
  for (const [app, own, foreign] of [[a, first, second], [b, second, first]]) {
    const list = await (await fetch(app.url + '/api/session/projects')).json();
    assert.deepEqual(list.projects.map(row => row.path), [own.path]);
    assert.equal((await app.post('session/open-recent', {path: foreign.path})).status, 404);
    assert.equal((await app.post('session/open-recent', {path: own.path})).status, 200);
    assert.equal(app.sessionMgr.getState().active.path, own.path);
  }
  // The process-wide session file points to A throughout B's export.
  const glb = Buffer.from('glTF-test');
  const exported = await fetch(b.url + '/api/node-graph/export-node', {
    method: 'POST', body: zipStoreBytes({'model.glb': glb}),
    headers: {'content-type': 'application/zip', 'x-export-formats': 'glb', 'x-project-id': project.id},
  });
  assert.equal(exported.status, 200);
  assert.deepEqual(Buffer.from(await exported.arrayBuffer()), glb);
  assert.equal(path.dirname(decodeURIComponent(exported.headers.get('x-export-dir'))), path.join(second.directory, 'exports'));
  assert.deepEqual(await fs.readdir(path.join(first.directory, 'exports')), []);
  const edited = (await packProject({...project, name: 'Only B'})).bytes;
  await b.sessionMgr.saveArchiveBytes(edited);
  await close(a);
  await close(b);
  for (const [name, expected] of [['A', project.name], ['B', 'Only B']]) {
    const app = await start(name);
    const session = await (await fetch(app.url + '/api/session')).json();
    assert.equal(session.active.name, expected);
    assert.equal(path.dirname(session.active.directory), session.directory);
  }
});

test('an explicitly linked library keeps its legacy session and writes to its pinned root', async t => {
  const {start, root, close, bytes, project} = await fixture(t);
  const dir = path.join(root, 'Projects');
  const alias = path.join(root, 'Legacy');
  await fs.mkdir(dir);
  await fs.symlink(dir, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const first = await start('Legacy');
  const {active} = await first.sessionMgr.saveArchiveBytes(bytes);
  assert.equal(path.dirname(active.directory), await fs.realpath(dir));
  await close(first);
  const oldPath = path.join(alias, path.basename(active.directory), 'project.mgem');
  await fs.writeFile(path.join(root, 'Legacy.json'), JSON.stringify({active: {...active, path: oldPath, directory: root}}));
  const second = await start('Legacy');
  assert.equal(second.sessionMgr.getState().active.directory, active.directory);
  assert.equal((await second.post('session/open-recent', {path: oldPath})).status, 200);
  const saved = await second.sessionMgr.saveArchiveBytes((await packProject({...project, name: 'Updated'})).bytes);
  assert.equal(saved.active.path, active.path);
});

test('the environment override reads a matching legacy session once and never overwrites default or legacy state', async t => {
  const {start, root, close, bytes, project} = await fixture(t);
  const a = await start('A');
  await a.sessionMgr.saveArchiveBytes(bytes);
  const defaultFile = a.sessionMgr.stateFile, original = await fs.readFile(defaultFile);
  const b = await start('B', undefined, defaultFile);
  assert.equal(b.sessionMgr.getState().active, null);
  const {active} = await b.sessionMgr.saveArchiveBytes(bytes);
  await close(b);
  const legacy = path.join(root, 'legacy.json');
  await fs.rename(b.sessionMgr.stateFile, legacy);
  const before = await fs.readFile(legacy);
  const migrated = await start('B', undefined, legacy);
  assert.equal(migrated.sessionMgr.getState().active.path, active.path);
  await migrated.sessionMgr.saveArchiveBytes((await packProject({...project, name: 'Override'})).bytes);
  await close(migrated);
  const restarted = await start('B', undefined, legacy);
  assert.equal(restarted.sessionMgr.getState().active.name, 'Override');
  assert.deepEqual(await fs.readFile(legacy), before);
  assert.deepEqual(await fs.readFile(defaultFile), original);
});

test('stale session paths, directory links, hard links and nested libraries cannot cross a project root', async t => {
  const {start, root, close, bytes} = await fixture(t);
  const a = await start('A');
  const {active} = await a.sessionMgr.saveArchiveBytes(bytes);
  const bRoot = path.join(root, 'B');
  const nested = path.join(bRoot, 'nested', 'other');
  await fs.mkdir(nested, {recursive: true});
  const link = path.join(bRoot, 'link');
  await fs.symlink(active.directory, link, process.platform === 'win32' ? 'junction' : 'dir');
  const hard = path.join(bRoot, 'hard');
  await fs.mkdir(hard);
  const copy = path.join(bRoot, 'copy.mgem');
  await fs.writeFile(copy, bytes);
  await fs.link(copy, path.join(hard, 'project.mgem'));
  const deep = path.join(nested, 'project.mgem');
  await fs.writeFile(deep, bytes);
  const targets = [active.path, path.join(link, 'project.mgem'), path.join(hard, 'project.mgem'), copy, deep];
  for (const file of targets) {
    await fs.writeFile(path.join(root, 'B.json'), JSON.stringify({
      active: {...active, path: file}, request: {projectId: active.id, status: 'pending'},
    }));
    const b = await start('B');
    assert.equal(b.sessionMgr.getState().active, null);
    assert.equal(b.sessionMgr.getState().request, null);
    assert.equal((await b.post('session/open-recent', {path: file})).status, 404);
    assert.equal((await fetch(b.url + '/api/session/file')).status, 404);
    assert.deepEqual((await (await fetch(b.url + '/api/session/projects')).json()).projects, []);
    await close(b);
  }
  assert.deepEqual(new Uint8Array(await fs.readFile(active.path)), bytes);
});

test('switch reservation blocks late writes and tasks, supports rollback, and ignores open SSE streams', async t => {
  const {start, bytes} = await fixture(t);
  const app = await start('A');
  const {url, reserveDirectoryChange, sessionMgr} = app;
  const res = await fetch(url + '/api/session/request', {method: 'POST', body: bytes});
  const {request} = await res.json();
  assert.throws(reserveDirectoryChange, {statusCode: 409});
  assert.equal((await app.post('session/begin', {id: request.id})).status, 200);
  assert.throws(reserveDirectoryChange, {statusCode: 409});
  assert.equal((await app.post('session/cancel', {})).status, 200);
  const stream = await fetch(url + '/api/session/events');
  assert.equal(stream.status, 200);
  const firstRelease = reserveDirectoryChange();
  assert.throws(reserveDirectoryChange, {statusCode: 409});
  await assert.rejects(sessionMgr.saveArchiveBytes(bytes), {statusCode: 409});
  assert.equal((await app.post('master/event', {})).status, 409);
  assert.equal((await app.post('workshop/jobs', {})).status, 409);
  firstRelease();
  const secondRelease = reserveDirectoryChange();
  firstRelease(); // A stale rollback must not unlock a later reservation.
  const save = () => fetch(url + '/api/session/save', {method: 'PUT', body: bytes});
  assert.equal((await save()).status, 409);
  secondRelease();
  assert.equal((await save()).status, 200);
  await stream.body.cancel();
});

test('an offline library retains its active project and pending request until the drive returns', async t => {
  const {start, bytes} = await fixture(t);
  // Windows holds a directory handle for fs.watch. Exercise polling with an
  // unwatched removable volume so the temporary directory can be renamed.
  const watch = t.mock.method(fsSync, 'watch', () => { throw Error('Watcher unavailable'); });
  const app = await start('A');
  const {active, request} = await (await fetch(app.url + '/api/session/request', {method: 'POST', body: bytes})).json();
  const {projectsDir, stateFile} = app.sessionMgr;
  const saved = await fs.readFile(stateFile);
  const offline = projectsDir + '-offline';
  await fs.rename(projectsDir, offline);
  try {
    for (const suffix of ['', '/projects', '/file']) {
      const response = await fetch(app.url + '/api/session' + suffix);
      assert.equal(response.status, 503);
      assert.equal((await response.json()).code, 'PROJECT_FOLDER_UNAVAILABLE');
    }
    assert.throws(app.reserveDirectoryChange, {statusCode: 409});
    assert.deepEqual(await fs.readFile(stateFile), saved);
  } finally {
    await fs.rename(offline, projectsDir);
    watch.mock.restore();
  }
  const restored = await (await fetch(app.url + '/api/session')).json();
  assert.deepEqual(restored.active, active);
  assert.deepEqual(restored.request, request);
});

test('an in-flight archive read prevents retirement until the response is complete', async t => {
  const {start, bytes} = await fixture(t);
  const app = await start('A');
  const {active} = await app.sessionMgr.saveArchiveBytes(bytes);
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  const read = fs.readFile;
  t.mock.method(fs, 'readFile', async (file, ...args) => {
    if (file === active.path) { entered.resolve(); await resume.promise; }
    return read(file, ...args);
  });
  const pending = fetch(app.url + '/api/session/file');
  await entered.promise;
  try { assert.throws(app.reserveDirectoryChange, {statusCode: 409}); }
  finally { resume.resolve(); }
  assert.equal((await pending).status, 200);
  app.reserveDirectoryChange()();
});

test('a library reservation also fences external loopback MCP dispatch until rollback', async t => {
  const {start, bytes} = await fixture(t);
  const app = await start('A');
  await app.sessionMgr.saveArchiveBytes(bytes);
  assert.equal((await app.post('mcp-host', {action: 'toggle', enabled: true})).status, 200);
  const grant = await (await app.post('mcp-host', {action: 'issue-token'})).json();
  const status = () => fetch(grant.endpoint, {
    method: 'POST', headers: {'content-type': 'application/json', authorization: 'Bearer ' + grant.token},
    body: JSON.stringify({name: 'master_status', arguments: {}}),
  });
  const release = app.reserveDirectoryChange();
  assert.equal((await status()).status, 409);
  release();
  assert.equal((await status()).status, 404); // The mock project has no Master task.
});

test('a background Master turn holds the library after the initiating HTTP call returns', {timeout: 15000}, async t => {
  const {start, bytes} = await fixture(t);
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  const runtime = createMockAgentRuntime([async function* () {
    yield {type: 'start'};
    entered.resolve();
    await resume.promise;
    yield {type: 'end', reason: 'stop', result: {role: 'scheduler', disposition: 'reply', text: 'Done'}};
  }]);
  const app = await start('A', runtime);
  await app.sessionMgr.saveArchiveBytes(bytes);
  const event = await app.post('master/event', {type: 'UserMessageReceived', message: 'Check only', intent: 'analysis_only'});
  assert.equal(event.status, 200);
  await entered.promise;
  try {
    assert.equal(app.agyMgr.isRunning(), false);
    assert.throws(app.reserveDirectoryChange, {statusCode: 409});
  } finally { resume.resolve(); }
  while (app.agyMgr.hasActiveTasks()) await sleep(10);
  app.reserveDirectoryChange()();
});

test('workshop uploads, queued jobs and running handlers retain the library until settled', {timeout: 15000}, async t => {
  const {start, bytes} = await fixture(t);
  const app = await start('A');
  const {active} = await app.sessionMgr.saveArchiveBytes(bytes);
  const resume = Promise.withResolvers();
  const jobs = createWorkshopJobs({sessionMgr: app.sessionMgr, handlers: {test: {
    extensions: ['.dat'], run: async ({outputPath}) => { await resume.promise; await fs.writeFile(outputPath, 'result'); },
  }}});
  try {
    for (let i = 0; i < 2; i++) {
      const req = Object.assign(Readable.from([Buffer.from('upload')]), {method: 'POST', headers: {host: 'localhost'}, complete: true});
      const res = new Writable({write(_chunk, _enc, cb) { cb(); }});
      res.writeHead = code => { res.status = code; };
      await jobs.handle(req, res, new URL(app.url + '/api/workshop/jobs?kind=test&name=test.dat&projectId=' + active.id));
      assert.equal(res.status, 202);
      assert.equal(jobs.hasActiveTasks(), true);
    }
    resume.resolve();
    while (jobs.hasActiveTasks()) await sleep(10);
  } finally {
    resume.resolve();
    await jobs.close();
  }
});
