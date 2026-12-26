import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {startMorphoGemServer} from '../server.mjs';
import {createNewProject, packProject, unpackProject} from '../public/mgem-project.mjs';
import {registerGraphDocument} from '../public/node-graph.mjs';
import {atomicWrite} from '../server/server-blender.mjs';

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
  const p = createNewProject({name: 'UnlockGranular', preset: 'standard_split'});
  const partNodes = p.nodeGraph.nodes.filter(n => n.type === 'part_views');
  assert.ok(partNodes.length >= 2, 'standard_split must have at least 2 part_views nodes');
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

test('external CLI write-back updates active sha256, pushes SSE event, and protects disk against stale save-manifest and save overwrites', async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mgem-extsync-test-'));
  const {server, url} = await startMorphoGemServer({port: 0, sessionOptions: {
    directory: path.join(tmp, 'Projects'), stateFile: path.join(tmp, 'session.json'),
  }});
  const sseAbort = new AbortController();
  t.after(async () => {
    sseAbort.abort();
    await new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections?.();
    });
    await fs.rm(tmp, {recursive: true, force: true});
  });

  const proj = createNewProject({name: 'ExternalAgentSync', preset: 'standard_split'});
  const files = new Map();
  const initialPacked = await packProject(proj, files);
  const saveRes = await fetch(`${url}/api/session/save`, {method: 'PUT', body: initialPacked.bytes});
  assert.equal(saveRes.status, 200);
  const saveJson = await saveRes.json();
  const initialSha = saveJson.active.sha256;
  const mgemPath = saveJson.active.path;
  assert.ok(initialSha && mgemPath);

  // Connect to live SSE stream and read initial snapshot
  const sseRes = await fetch(`${url}/api/session/events`, {signal: sseAbort.signal});
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body.getReader();
  const dec = new TextDecoder();
  let sseBuf = '';
  const readNextSseJson = async (timeoutMs = 3000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const idx = sseBuf.indexOf('\n\n');
      if (idx >= 0) {
        const block = sseBuf.slice(0, idx);
        sseBuf = sseBuf.slice(idx + 2);
        const dataLine = block.split('\n').find(l => l.startsWith('data: '));
        if (dataLine) return JSON.parse(dataLine.slice(6));
        continue;
      }
      const chunk = await Promise.race([
        reader.read(),
        new Promise((_, rej) => setTimeout(() => rej(Error('SSE read timeout')), Math.max(50, deadline - Date.now()))),
      ]);
      if (chunk.done) throw Error('SSE stream closed prematurely');
      sseBuf += dec.decode(chunk.value, {stream: true});
    }
    throw Error('Timed out waiting for SSE event');
  };

  const initEvt = await readNextSseJson();
  assert.equal(initEvt.reason, 'init');
  assert.equal(initEvt.active.sha256, initialSha);

  // Simulate an AI Agent CLI writing a new front view PNG directly onto `mgemPath` (NO /complete call!)
  const png1x1 = new Uint8Array(Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==',
    'base64'
  ));
  const {project: agentProj, files: agentFiles} = await unpackProject(await fs.readFile(mgemPath));
  const pv = agentProj.nodeGraph.nodes.find(n => n.type === 'part_views');
  const viewDoc = await registerGraphDocument(agentProj, agentFiles, 'front.png', png1x1, `${pv.id}-front`);
  pv.data.views.front = {...viewDoc, mime: 'image/png', width: 1, height: 1};
  const agentPacked = await packProject(agentProj, agentFiles);
  await atomicWrite(mgemPath, Buffer.from(agentPacked.bytes));

  // Verify SSE pushes disk-changed event automatically with the new sha256
  const pushEvt = await readNextSseJson(4000);
  assert.equal(pushEvt.reason, 'disk-changed');
  assert.notEqual(pushEvt.active.sha256, initialSha);
  const newDiskSha = pushEvt.active.sha256;

  // Verify GET /api/session reports the updated sha256 immediately
  const pollJson = await (await fetch(`${url}/api/session`)).json();
  assert.equal(pollJson.active.sha256, newDiskSha);

  // Verify stale frontend PATCH /api/session/save-manifest is BLOCKED with 409 DISK_UPDATED_EXTERNALLY
  const staleManifest = structuredClone(proj);
  staleManifest.name = 'StaleLocalEdit';
  const manifestConflict = await fetch(`${url}/api/session/save-manifest`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      'X-Base-Sha256': initialSha,
    },
    body: JSON.stringify(staleManifest),
  });
  assert.equal(manifestConflict.status, 409);
  const manifestConflictJson = await manifestConflict.json();
  assert.equal(manifestConflictJson.code, 'DISK_UPDATED_EXTERNALLY');

  // Verify stale frontend PUT /api/session/save is ALSO BLOCKED with 409 DISK_UPDATED_EXTERNALLY
  const fullConflict = await fetch(`${url}/api/session/save`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/octet-stream',
      'X-Base-Sha256': initialSha,
    },
    body: initialPacked.bytes,
  });
  assert.equal(fullConflict.status, 409);
  const fullConflictJson = await fullConflict.json();
  assert.equal(fullConflictJson.code, 'DISK_UPDATED_EXTERNALLY');

  // Verify the Agent's newly registered view PNG is still 100% intact on disk!
  const verifiedOnDisk = await unpackProject(await fs.readFile(mgemPath));
  const diskPv = verifiedOnDisk.project.nodeGraph.nodes.find(n => n.id === pv.id);
  assert.equal(diskPv.data.views.front?.sha256, viewDoc.sha256);
  assert.ok(verifiedOnDisk.files.has(viewDoc.path));

  await reader.cancel().catch(() => {});
});
