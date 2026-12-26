import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createNewProject, packProject, unpackProject} from '../public/mgem-project.mjs';
import {createNode, planLive2DBranch, registerGraphDocument} from '../public/node-graph.mjs';
import {captureLive2D, createLive2DOperations, createLive2DQueue} from '../public/live2d-workshop.mjs';
import {recoverDraft} from '../public/workshop-drafts.mjs';

async function fixture() {
  const project = createNewProject({name: 'Avatar'});
  const files = new Map();
  const doc = (name, text) => registerGraphDocument(project, files, name, new TextEncoder().encode(text), 'test');
  const mesh = createNode('blender_model', 900, 1300);
  project.nodeGraph.nodes.push(mesh);
  mesh.data.candidates = [await doc('body.fbx', 'unrelated-3d-data')];
  const {graph, sourceNode, layersNode, rigNode, exportNode} = planLive2DBranch(project.nodeGraph);
  project.nodeGraph = graph;
  sourceNode.data.image = await doc('source.png', 'artwork');
  layersNode.data.layers = [{id: 'face', doc: await doc('face.png', 'layer')}];
  rigNode.data.rigDoc = await doc('rig.json', '{"layers":[]}');
  return {state: {project, files}, mesh, sourceNode, layersNode, rigNode, exportNode};
}

function queueFor(state, dispatch) {
  const warnings = [], changes = [];
  let idle = false;
  const queue = createLive2DQueue({
    getProject: () => state.project, canDispatch: () => idle, dispatch,
    notify: message => warnings.push(message), onChange: jobs => changes.push(jobs),
  });
  return {queue, release: () => {idle = true;}, warnings, changes};
}

test('Live2D pairs wait for the modeling session and dispatch once, without any 3D nodes', async () => {
  const {state, mesh, layersNode, rigNode, exportNode} = await fixture();
  const calls = [];
  const {queue, release, changes} = queueFor(state, ids => calls.push(ids));
  const id = queue.enqueue([layersNode.id]);
  assert.equal(changes.at(-1)[0].status, 'queued');
  assert.throws(() => queue.enqueue([rigNode.id]), 'duplicate pair');
  assert.throws(() => queue.enqueue([mesh.id]), 'non-Live2D');
  assert.throws(() => queue.enqueue([]), 'empty selection');
  await queue.tick();
  assert.equal(calls.length, 0);
  mesh.data.candidates.push({id: 'another-candidate'});
  layersNode.x += 12;
  rigNode.data.audit = {score: 78};
  exportNode.data.exportRecord = {exportedAt: new Date().toISOString()};
  release();
  await Promise.all([queue.tick(), queue.tick()]);
  assert.deepEqual(calls, [[layersNode.id, rigNode.id].sort()]);
  assert.equal(changes.at(-2)[0].status, 'dispatching');
  assert.deepEqual(changes.at(-1), []);
  assert.equal(queue.cancel(id), false);
});

test('cancellation, changed artwork, deleted target, project replacement and failed submissions never replay', async () => {
  for (const action of ['cancel', 'change', 'rig', 'delete', 'switch', 'fail']) {
    const {state, layersNode, sourceNode, rigNode} = await fixture();
    let calls = 0;
    const {queue, release, warnings} = queueFor(state, () => { calls++; throw Error('uncertain result'); });
    const id = queue.enqueue([layersNode.id]);
    if (action === 'cancel') assert.equal(queue.cancel(id), true);
    if (action === 'change') sourceNode.data.image.sha256 = '0'.repeat(64);
    if (action === 'rig') rigNode.data.rigDoc.sha256 = '0'.repeat(64);
    if (action === 'delete') state.project.nodeGraph.nodes = state.project.nodeGraph.nodes.filter(n => n !== rigNode);
    if (action === 'switch') state.project = createNewProject();
    release();
    await queue.tick();
    await queue.tick();
    assert.equal(calls, Number(action === 'fail'), action);
    assert.equal(warnings.length, Number(action !== 'cancel'), action);
    assert.deepEqual(queue.list(), [], action);
  }
});

test('Live2D audit is a private character snapshot and merges its manifest into the latest project only', async () => {
  const {state, mesh, rigNode, layersNode} = await fixture();
  let changed = 0;
  const ops = createLive2DOperations({
    get: () => state, toast() {}, changed() {changed++;},
    request: async (url, options) => {
      assert.equal(url, '/api/node-graph/live2d/audit');
      assert.equal(options.headers['X-Live2D-Snapshot'], '1');
      const snapshot = await unpackProject(options.body);
      assert.notEqual(snapshot.project.id, state.project.id);
      assert.equal(snapshot.files.has(mesh.data.candidates[0].path), false);
      assert.ok(snapshot.files.has(layersNode.data.layers[0].doc.path));
      assert.ok(snapshot.files.has(rigNode.data.rigDoc.path));
      state.project = structuredClone(state.project);
      state.project.nodeGraph.nodes.find(n => n.id === mesh.id).params.userRevision = 3;
      return Response.json({ok: true, rigNodeId: rigNode.id, audit: {score: 83}, manifest: {test: true}});
    },
  });
  await ops.auditLive2DRig(rigNode.id);
  assert.equal(changed, 1);
  assert.equal(rigNode.data.audit, null);
  const reopened = await unpackProject((await packProject(state.project, state.files)).bytes);
  const latest = reopened.project.nodeGraph.nodes.find(n => n.id === rigNode.id);
  assert.equal(latest.data.audit.score, 83);
  assert.ok(reopened.files.has(latest.data.manifestDoc.path));
  assert.equal(reopened.project.nodeGraph.nodes.find(n => n.id === mesh.id).params.userRevision, 3);
  assert.ok(reopened.files.has(mesh.data.candidates[0].path));
});

test('Live2D audit discards stale results before registering documents', async () => {
  const {state, layersNode, rigNode} = await fixture();
  const docCount = state.project.documents.length;
  const ops = createLive2DOperations({
    get: () => state, toast() {}, changed: assert.fail,
    request: async () => {
      layersNode.params.canvasWidth *= 2;
      return Response.json({ok: true, audit: {score: 95}, manifest: {}});
    },
  });
  await assert.rejects(ops.auditLive2DRig(rigNode.id));
  assert.equal(state.project.documents.length, docCount);
  assert.equal(state.files.size, docCount);
  assert.equal(rigNode.data.audit, null);
});

test('Cubism exports use the selected branch and preserve the active project ID for export mirroring', async () => {
  const {state, exportNode, mesh} = await fixture();
  const outputs = [];
  const ops = createLive2DOperations({
    get: () => state, toast() {}, changed() {}, download: (blob, name) => outputs.push(name),
    request: async (url, {body}) => {
      assert.equal(url, '/api/node-graph/live2d/export-psd');
      const snapshot = await unpackProject(body);
      assert.equal(snapshot.project.id, state.project.id);
      assert.equal(snapshot.files.has(mesh.data.candidates[0].path), false);
      return new Response('zip');
    },
  });
  await ops.exportLive2DAssets(exportNode.id);
  assert.deepEqual(outputs, ['Avatar-live2d-cubism.zip']);
  assert.ok(exportNode.data.exportRecord.sourceStamp);
  const capture = captureLive2D(() => state, exportNode.id);
  state.project = createNewProject();
  assert.throws(capture.check);
});

test('Live2D draft recovery restores removals and rewires precisely and keeps later 3D work', async () => {
  const {state: {project: base, files}, mesh, layersNode, rigNode, exportNode} = await fixture();
  const draft = structuredClone(base), current = structuredClone(base), delta = new Map();
  const other = createNode('source_image', 22, 33);
  other.data.image = await registerGraphDocument(draft, delta, 'second.png', new TextEncoder().encode('artwork2'));
  draft.nodeGraph.nodes.push(other);
  const source = draft.nodeGraph.edges.find(e => e.toNode === layersNode.id && e.toPort === 'source');
  source.fromNode = other.id;
  draft.nodeGraph.edges = draft.nodeGraph.edges.filter(e => e.toNode !== exportNode.id);
  draft.nodeGraph.nodes = draft.nodeGraph.nodes.filter(n => n.id !== exportNode.id);
  const model = current.nodeGraph.nodes.find(n => n.id === mesh.id);
  model.data.candidates.push(await registerGraphDocument(current, files, 'new.fbx', new TextEncoder().encode('updated')));
  const original = structuredClone(current);
  const restored = await recoverDraft(current, files, {project: draft, base, files: delta});
  const {nodeGraph: graph} = restored.project;
  assert.deepEqual(graph.edges.filter(e => e.toNode === layersNode.id && e.toPort === 'source'), [source]);
  assert.equal(graph.nodes.some(n => n.id === exportNode.id), false);
  assert.equal(graph.edges.some(e => e.toNode === exportNode.id), false);
  assert.equal(graph.nodes.find(n => n.id === rigNode.id).data.rigDoc.path, rigNode.data.rigDoc.path);
  assert.deepEqual(graph.nodes.find(n => n.id === mesh.id).data.candidates, model.data.candidates);
  assert.deepEqual(restored.files.get(other.data.image.path), delta.get(other.data.image.path));
  assert.deepEqual(current, original);
  await unpackProject((await packProject(restored.project, restored.files)).bytes);
});

test('Live2D draft recovery rejects changed or dangling inputs instead of duplicating links', async () => {
  const {state: {project: base, files}, layersNode} = await fixture();
  const draft = structuredClone(base);
  const source = draft.nodeGraph.edges.find(e => e.toNode === layersNode.id && e.toPort === 'source');
  source.fromNode = 'missing';
  const patch = {project: draft, base, files: new Map()};
  await assert.rejects(recoverDraft(base, files, patch), /draft conflict/);
  const current = structuredClone(base);
  current.nodeGraph.edges = current.nodeGraph.edges.filter(e => e.id !== source.id);
  const other = createNode('source_image', 1, 2);
  draft.nodeGraph.nodes.push(other);
  source.fromNode = other.id;
  await assert.rejects(recoverDraft(current, files, patch), /draft conflict/);
});
