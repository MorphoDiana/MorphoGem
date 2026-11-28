import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {startMorphoGemServer} from '../server.mjs';
import {unzip} from '../public/mgem-project.mjs';

test('export and delete a manually installed Mod by manifest ID, not folder name', async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mgem-mods-test-'));
  const mods = path.join(tmp, 'Mods');
  const prev = process.env.MORPHOGEM_MODS_DIR;
  process.env.MORPHOGEM_MODS_DIR = mods;
  t.after(async () => {
    if (prev === undefined) delete process.env.MORPHOGEM_MODS_DIR;
    else process.env.MORPHOGEM_MODS_DIR = prev;
    await fs.rm(tmp, {recursive: true, force: true});
  });
  // Include a different mod whose folder happens to match the requested ID.
  for (const [folder, id] of [['community-pack-main', 'sample'], ['sample', 'different']]) {
    const dir = path.join(mods, folder);
    await fs.mkdir(dir, {recursive: true});
    await fs.writeFile(path.join(dir, 'manifest.json'), JSON.stringify({id, name: id}));
  }
  const {server, url} = await startMorphoGemServer({port: 0, sessionOptions: {
    directory: path.join(tmp, 'Projects'), stateFile: path.join(tmp, 'session.json'),
  }});
  t.after(() => new Promise(resolve => server.close(resolve)));
  const result = await fetch(`${url}/api/mods/export?id=sample`);
  assert.equal(result.status, 200);
  const entries = await unzip(await result.arrayBuffer());
  assert.equal(JSON.parse(new TextDecoder().decode(entries['manifest.json'])).id, 'sample');
  const deleted = await fetch(`${url}/api/mods/delete`, {method: 'POST', body: JSON.stringify({id: 'sample'})});
  assert.equal(deleted.status, 200);
  assert.deepEqual(await fs.readdir(mods), ['sample']);
});
