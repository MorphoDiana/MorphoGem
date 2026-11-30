import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {startMorphoGemServer} from '../server.mjs';
import {createNewProject, packProject, unpackProject} from '../public/mgem-project.mjs';

async function fixture(t) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mgem-session-test-'));
  const {server, url} = await startMorphoGemServer({port: 0, sessionOptions: {
    directory: path.join(tmp, 'Projects'), stateFile: path.join(tmp, 'session.json'),
  }});
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await fs.rm(tmp, {recursive: true, force: true});
  });
  return (route, body) => fetch(`${url}/api/session${route}`, body === undefined ? {} : {method: 'POST', body});
}
async function archive(id, name = 'Character') {
  const p = createNewProject({name});
  p.id = id;
  return (await packProject(p)).bytes;
}

test('same eight-character prefix does not alias two projects or lose a renamed project', async t => {
  const call = await fixture(t);
  const save = async (id, name) => {
    const res = await call('/save', await archive(id, name));
    assert.equal(res.status, 200);
    return (await res.json()).active.path;
  };
  const a = await save('12345678-a');
  const b = await save('12345678-b');
  assert.notEqual(a, b);
  assert.equal(await save('12345678-a', 'Renamed'), a);
  assert.equal(await save('12345678-b', 'Renamed again'), b);
  assert.equal((await unpackProject(await fs.readFile(a))).project.id, '12345678-a');
  assert.equal((await unpackProject(await fs.readFile(b))).project.id, '12345678-b');
});

test('invalid open preserves lock; stale CLI callbacks do not address the new request', async t => {
  const call = await fixture(t);
  const bytes = await archive('session-a');
  const first = (await (await call('/request', bytes)).json()).request.id;
  assert.equal((await call('/open', 'invalid archive')).status, 400);
  assert.equal((await (await call('')).json()).request?.id, first);
  const second = (await (await call('/request', bytes)).json()).request.id;
  for (const route of ['/begin', '/progress', '/complete', '/fail']) {
    assert.equal((await call(route, JSON.stringify({id: first}))).status, 409, route);
    assert.equal((await (await call('')).json()).request.id, second);
  }
  assert.equal((await call('/save', await archive('session-b'))).status, 200);
  assert.equal((await (await call('')).json()).request, null);
});

test('save-manifest updates placements without re-uploading binaries and rejects mismatched projects', async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mgem-manifest-test-'));
  const {server, url} = await startMorphoGemServer({port: 0, sessionOptions: {
    directory: path.join(tmp, 'Projects'), stateFile: path.join(tmp, 'session.json'),
  }});
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await fs.rm(tmp, {recursive: true, force: true});
  });

  const proj = createNewProject({name: 'FastSlider'});
  const dummyPng = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);
  const hashBuf = await crypto.subtle.digest('SHA-256', dummyPng);
  const sha = Array.from(new Uint8Array(hashBuf), b => b.toString(16).padStart(2, '0')).join('');
  const docPath = 'documents/node-graph/test-doc/view.png';
  proj.documents.push({path: docPath, sha256: sha});
  const srcNode = proj.nodeGraph.nodes.find(n => n.type === 'source_image');
  srcNode.data.image = {path: docPath, sha256: sha, mime: 'image/png', width: 1, height: 1};

  const files = new Map([[docPath, dummyPng]]);
  const packed = await packProject(proj, files);
  const saveRes = await fetch(`${url}/api/session/save`, {method: 'PUT', body: packed.bytes});
  assert.equal(saveRes.status, 200);

  // Update 3D placement via lightweight PATCH /api/session/save-manifest (no binary upload)
  proj.placements = {mesh_1: {position: [0.125, -0.04, 1.32], rotation: [0, 0, 0], scale: 1.05}};
  const patchRes = await fetch(`${url}/api/session/save-manifest`, {
    method: 'PATCH',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify(proj),
  });
  assert.equal(patchRes.status, 200);

  const fileRes = await fetch(`${url}/api/session/file`);
  const {project: reloaded, files: reloadedFiles} = await unpackProject(await fileRes.arrayBuffer());
  assert.deepEqual(reloaded.placements.mesh_1.position, [0.125, -0.04, 1.32]);
  assert.deepEqual(reloadedFiles.get(docPath), dummyPng);

  // Mismatched project ID must return 409 so client falls back to full save
  const other = structuredClone(proj);
  other.id = 'different-project-id';
  const conflictRes = await fetch(`${url}/api/session/save-manifest`, {
    method: 'PATCH',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify(other),
  });
  assert.equal(conflictRes.status, 409);
});

test('unlock-nodes unlocks a single stuck node while keeping remaining target nodes locked, then clears request when last target unlocks', async t => {
  const call = await fixture(t);
  const p = createNewProject({name: 'UnlockGranular'});
  const partNodes = p.nodeGraph.nodes.filter(n => n.type === 'part_views');
  assert.ok(partNodes.length >= 2, 'default template must have at least 2 part_views nodes');
  const [n1, n2] = partNodes;

  const packed = await packProject(p);
  const reqRes = await call('/request', packed.bytes);
  assert.equal(reqRes.status, 200);
  const reqData = await reqRes.json();
  assert.ok(reqData.request.targetNodeIds.includes(n1.id));
  assert.ok(reqData.request.targetNodeIds.includes(n2.id));

  // Transition to 'running' (simulating an interrupted AI session)
  assert.equal((await call('/begin', JSON.stringify({id: reqData.request.id}))).status, 200);

  // Unlock ONLY n1 -> n1 must leave targetNodeIds & lockedNodeIds, while n2 stays locked
  const u1 = await (await call('/unlock-nodes', JSON.stringify({nodeIds: [n1.id]}))).json();
  assert.ok(u1.request, 'request should remain active for remaining target nodes');
  assert.ok(!u1.request.targetNodeIds.includes(n1.id));
  assert.ok(!u1.request.lockedNodeIds.includes(n1.id));
  assert.ok(u1.request.targetNodeIds.includes(n2.id));
  assert.ok(u1.request.lockedNodeIds.includes(n2.id));

  // Unlock all remaining target nodes -> request clears completely to null
  const uAll = await (await call('/unlock-nodes', JSON.stringify({nodeIds: u1.request.targetNodeIds}))).json();
  assert.equal(uAll.request, null);
});
