import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import * as graph from '../public/node-graph.mjs';
import * as archiveIO from '../public/mgem-project.mjs';
import {createLive2DOperations} from '../public/live2d-workshop.mjs';
import {mergeLibrary,pruneLibrary} from '../public/workshop-assets.mjs';

// Exercise the real handlers, replacing browser/Blender I/O and skipping startup restore.
const source = readFileSync(new URL('../public/studio-app.mjs', import.meta.url), 'utf8');
const controller = source.slice(source.indexOf('const UI_STRINGS'), source.indexOf('// --- Initial Session Restore ---'))
  .replace('export function showToast', 'function showToast');
const noop = () => {};
const ok = id => Response.json({ok: true, active: {id}});
const failed = () => Response.json({error: 'disk full'}, {status: 500});
const archive = id => new Response(Uint8Array.of(id.charCodeAt(0)));

function studio(fetch, overrides = {}) {
  const elements = new Map();
  const element = () => ({classList: {add: noop, remove: noop}, addEventListener: noop, showModal: noop,
    close: noop, append(...children) { this.children = children; }});
  const select = id => {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  };
  let seq = 0;
  const project = id => ({id, name: id, node: {data: {}}});
  const timers = new Set();
  const app = vm.runInNewContext(`${controller}\n({hooks, state, saveManually, openRecentProjectsModal, syncExternalDiskChangesFromServer, recordSyncedSnapshot, pollSessionStatus})`, {
    document: {body: {}, querySelector: select, querySelectorAll: () => [], createElement: element, addEventListener: noop},
    window: {addEventListener: noop, dispatchEvent: noop}, CustomEvent: class {},
    setInterval: noop, clearTimeout: timer => timers.delete(timer),
    setTimeout(fn, delay) { if (delay === 420) timers.add(fn); return fn; },
    getLocale: () => 'en', onLocaleChange: noop, tr: (_, en) => en,
    initViewport3D: () => ({sync: noop}), initAgySessionsUI: noop, readStageConfirmation: async () => false,
    initNodeCanvas: () => ({render: noop, clearBlobUrls: noop, fitCanvas: noop, setWorkspaceMode: noop}),
    ensureNodeGraph: p => p, getNode: p => p.node, pruneUnusedGraphDocuments: noop, validateProject: noop,
    createNewProject: () => project(++seq === 1 ? 'A' : 'B'),
    packProject: async p => ({project: structuredClone(p), bytes: JSON.stringify(p)}),
    unpackProject: async bytes => ({project: project(String.fromCharCode(new Uint8Array(bytes)[0])), files: new Map()}),
    fetch, structuredClone, createLive2DOperations, mergeLibrary, pruneLibrary,
    requestAnimationFrame: noop, ...overrides,
  });
  return {...app, select, timers, toast: () => select('#studioToast').textContent,
    fresh: () => select('#newProjectBtn').onclick(),
    open: id => select('#openProjectInput').onchange({target: {files: [archive(id)]}}),
    async recent() {
      await app.openRecentProjectsModal();
      await select('#recentProjectsList').children[0].children[1].onclick();
    },
  };
}

test('failed completion sync holds the queue, retries the read and keeps Live2D edits made while packing', async () => {
  const packing = Promise.withResolvers(), resume = Promise.withResolvers();
  let disk, staged, submitted = false, available = false, ackCount = 0, saved, firstPack = true;
  const app = studio(async (url, options) => {
    const active = {id: app.state.project.id};
    if (url === '/api/session') return Response.json({active,
      request: submitted && !ackCount ? {status: 'completed', projectId: active.id} : null});
    if (url === '/api/agy/master/run') {
      disk = options.body;
      submitted = true;
      return Response.json({ok: true, goalStatus: 'completed'});
    }
    if (url === '/api/session/file') return available ? new Response(disk) : failed();
    if (url === '/api/session/ack') {ackCount++; return ok(active.id);}
    if (url === '/api/session/save') {
      saved = (await archiveIO.unpackProject(options.body)).project;
      return ok(active.id);
    }
    if (url === '/api/session/save-manifest') {saved = JSON.parse(options.body); return ok(active.id);}
    throw Error('Unexpected ' + url);
  }, {...graph, ...archiveIO, Uint8Array, console,
    saveDraft: async project => {staged = structuredClone(project);},
    clearDraft: async () => {staged = null;},
    packProject: async (...args) => {
      const packed = await archiveIO.packProject(...args);
      if (firstPack) {firstPack = false; packing.resolve(); await resume.promise;}
      return packed;
    },
  });
  app.state.project = archiveIO.createNewProject({preset: 'hybrid_3d_and_25d'});
  app.state.activeMeta = {id: app.state.project.id};
  app.recordSyncedSnapshot(app.state.project);
  const pending = app.hooks.runAgyMaster({userMessage: 'build', blenderAgent: true});
  await packing.promise;
  const layers = p => p.nodeGraph.nodes.find(n => n.type === 'live2d_layers');
  layers(app.state.project).params.promptHint = 'a local edit';
  app.hooks.changed();
  resume.resolve();
  await pending;
  assert.equal(ackCount, 0);
  assert.equal(app.hooks.session().canDispatchLive2D(), false);
  await app.saveManually();
  assert.equal(layers(staged).params.promptHint, 'a local edit');
  assert.equal(saved, undefined);
  available = true;
  await app.pollSessionStatus();
  assert.equal(ackCount, 1);
  assert.equal(app.hooks.session().isModelingBusy(), false);
  assert.equal(app.hooks.session().canDispatchLive2D(), false, 'wait for draft merge');
  await app.saveManually();
  assert.equal(layers(saved).params.promptHint, 'a local edit');
  assert.equal(staged, null);
  assert.equal(app.hooks.session().canDispatchLive2D(), true);
});

test('background work resumed by a stage approval keeps workshop edits staged until it stops', async () => {
  const plane={projectId:'A',data:{state:'RUNNING'}};
  let staged;
  const app=studio(async()=>ok('A'),{
    initAgySessionsUI:()=>({getMasterPlaneState:()=>plane,getSessionsState:()=>({running:false})}),
    saveDraft:async p=>{staged=structuredClone(p);},
  });
  assert.equal(app.hooks.session().isModelingBusy(),true);
  app.state.project.name='staged change';
  app.hooks.changed();
  await app.saveManually();
  assert.equal(staged.name,'staged change');
  plane.data.state='WAITING_USER';
  assert.equal(app.hooks.session().isModelingBusy(),false);
  plane.projectId='other';
  plane.data.state='RUNNING';
  assert.equal(app.hooks.session().isModelingBusy(),false);
});

test('a missed agent completion event is reconciled before switching projects or dispatching', async () => {
  let running = true, refreshes = 0;
  const reading = Promise.withResolvers(), resume = Promise.withResolvers();
  const app = studio(async url => {
    if (url === '/api/session') {reading.resolve(); await resume.promise; return ok('A');}
    if (url === '/api/session/file') return archive('A');
    return ok('B');
  }, {
    ensureNodeGraph: p => p.nodeGraph ??= {nodes: [], edges: []},
    collectReferencedGraphPaths: () => new Set(),
    unpackProject: async () => ({project: {id: 'A', documents: []}, files: new Map()}),
    console,
    initAgySessionsUI: () => ({
      getSessionsState: () => ({running}),
      refreshSessions: async () => {refreshes++; running = false; return {running};},
    }),
  });
  await app.fresh();
  assert.equal(app.state.project.id, 'A');
  assert.equal(app.hooks.session().canDispatchLive2D(), false);
  const poll = app.pollSessionStatus();
  await reading.promise;
  assert.equal(app.hooks.session().canDispatchLive2D(), false, 'still waiting for the active archive');
  resume.resolve();
  await poll;
  assert.equal(refreshes, 1);
  assert.equal(app.hooks.session().canDispatchLive2D(), true);
  await app.fresh();
  assert.equal(app.state.project.id, 'B');
});

test('unavailable local draft storage preserves edits and does not block the queue after a confirmed merge', async () => {
  let saved;
  const unavailable = async () => {throw Error('draft quota');};
  const app = studio(async (url, opts) => {
    assert.equal(url, '/api/session/save');
    saved = JSON.parse(opts.body);
    return ok('A');
  }, {saveDraft: unavailable, clearDraft: unavailable, console: {warn: noop}});
  app.state.lockState.active = true;
  app.state.project.name = 'new name';
  app.hooks.changed();
  await app.saveManually();
  assert.equal(app.toast(), 'draft quota');
  assert.equal(saved, undefined);
  assert.equal(app.hooks.session().canDispatchLive2D(), false);
  app.state.lockState.active = false;
  await app.saveManually();
  assert.equal(saved.name, 'new name');
  assert.equal(app.hooks.session().canDispatchLive2D(), true);
});

test('CLI audit hot sync preserves current and historical boards through confirmation, save and reopen', async () => {
  const disk = archiveIO.createNewProject({preset: 'blender_mcp_auto_pipeline'});
  const files = new Map();
  let packed;
  const app = studio(async (url, opts) => {
    if (url === '/api/session/file') return new Response(packed.bytes, {headers: {'X-Project-Sha256': packed.sha256}});
    assert.equal(url, '/api/session/save-manifest');
    const manifest = JSON.parse(opts.body);
    archiveIO.validateProject(manifest);
    packed = await archiveIO.packProject(manifest, files);
    return ok(disk.id);
  }, {...graph, ...archiveIO, Uint8Array, console});
  app.state.project = structuredClone(disk);
  app.state.activeMeta = {id: disk.id};
  app.recordSyncedSnapshot(disk);
  const boards = [];
  for (const type of ['balance_views', 'part_views', 'part_design']) {
    const node = disk.nodeGraph.nodes.find(n => n.type === type);
    const field = type === 'part_design' ? 'splitAudit' : 'viewsAudit';
    const board = async name => graph.registerGraphDocument(disk, files, `${name}.png`, new TextEncoder().encode(`${type}-${name}`));
    const current = await board('current');
    const old = await board('history');
    boards.push(current, old);
    node.data[field] = {score: 96.2, boardImage: current};
    node.data[`${field}History`] = [{boardImage: old}, {boardImage: current}];
  }
  packed = await archiveIO.packProject(disk, files);
  assert.equal(await app.syncExternalDiskChangesFromServer(), true);
  const live = app.state.project;
  const whole = live.nodeGraph.nodes.find(n => n.type === 'balance_views');
  assert.equal(whole.data.viewsAudit.score, 96.2);
  for (const doc of boards) {
    assert.equal(live.documents.filter(d => d.path === doc.path).length, 1);
    assert.deepEqual(app.state.files.get(doc.path), files.get(doc.path));
  }
  // A repeated notification should also repair an incomplete in-memory snapshot.
  app.state.files.delete(boards[0].path);
  live.documents = live.documents.filter(d => d.path !== boards[0].path);
  assert.equal(await app.syncExternalDiskChangesFromServer(), true);
  whole.data.confirmed = true;
  app.hooks.changed();
  await app.saveManually();
  for (const archive of [packed, await archiveIO.packProject(live, app.state.files)]) {
    const reopened = await archiveIO.unpackProject(archive.bytes);
    assert.equal(graph.getNode(reopened.project.nodeGraph, whole.id).data.confirmed, true);
    for (const doc of boards) assert.deepEqual(reopened.files.get(doc.path), files.get(doc.path));
  }
});

for (const op of ['runLocalScorer', 'runLocalUvColoring', 'runLocalPbrMaterial']) {
  test(`${op}: reject old archive even after intervening edits were saved`, async () => {
    const started = Promise.withResolvers();
    const result = Promise.withResolvers();
    const app = studio(url => {
      if (url.startsWith('/api/node-graph/')) { started.resolve(); return result.promise; }
      return ok('A');
    });
    const pending = app.hooks[op]('node');
    await started.promise;
    app.state.project.name = 'edited';
    app.hooks.changed();
    await app.saveManually();
    result.resolve(archive('A'));
    await pending;
    assert.equal(app.state.project.name, 'edited');
    assert.match(app.toast(), /Stale result/);
  });
}

test('reopening the same project ID invalidates the preceding scorer request', async () => {
  const started = Promise.withResolvers();
  const result = Promise.withResolvers();
  const app = studio(url => {
    if (url.endsWith('run-scorer')) { started.resolve(); return result.promise; }
    return ok('A');
  });
  const pending = app.hooks.runLocalScorer('node');
  await started.promise;
  await app.open('A');
  const opened = app.state.project;
  result.resolve(archive('A'));
  await pending;
  assert.equal(app.state.project, opened);
  assert.match(app.toast(), /Stale result/);
});

for (const action of ['fresh', 'open', 'recent']) {
  test(`${action}: drain debounce and edits arriving in flight before switching`, async () => {
    const started = Promise.withResolvers();
    const first = Promise.withResolvers();
    const writes = [];
    const app = studio((url, opts) => {
      if (url.endsWith('/projects')) return Response.json({projects: [{id: 'B'}]});
      if (url.endsWith('/file')) return archive('B');
      if (url.includes('/open')) { writes.push('B'); return ok('B'); }
      const p = JSON.parse(opts.body);
      writes.push(p.name);
      if (writes.length === 1) { started.resolve(); return first.promise; }
      return ok(p.id);
    });
    app.hooks.changed();
    assert.equal(app.timers.size, 1);
    const pending = app[action]('B');
    await started.promise;
    assert.equal(app.state.project.id, 'A');
    app.state.project.name = 'last edit';
    app.hooks.changed();
    first.resolve(ok('A'));
    await pending;
    assert.deepEqual(writes, ['A', 'last edit', 'B']);
    assert.equal(app.state.project.id, 'B');
    assert.equal(app.timers.size, 0);
  });
}

test('manual save and switching report failed saves, retain edits and allow retry', async () => {
  let calls = 0;
  const app = studio(() => ++calls <= 2 ? failed() : ok('A'));
  app.hooks.changed();
  await app.saveManually();
  assert.equal(app.toast(), 'disk full');
  assert.equal(app.select('#saveStatusPill').textContent, 'Not saved');
  await app.fresh();
  assert.equal(calls, 2);
  assert.equal(app.state.project.id, 'A');
  await app.saveManually();
  assert.match(app.toast(), /Project saved/);
});

test('failed open never installs the file or reports success', async () => {
  const app = studio(failed);
  await app.open('B');
  assert.equal(app.state.project.id, 'A');
  assert.equal(app.toast(), 'disk full');
});
