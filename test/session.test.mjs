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
