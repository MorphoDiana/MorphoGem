import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {writeFileSync} from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {crc32} from 'node:zlib';
import {startMorphoGemServer} from '../server.mjs';
import {readProjectManifestFromFile} from '../server/server-ai-session.mjs';
import {fileState,replaceArchive,withProjectTransaction} from '../server/server-project-tx.mjs';
import {readZipEntryFromFile} from '../server/server-zip-directory.mjs';
import {createNewProject,zipStoreBytes} from '../public/mgem-project.mjs';
import {zipSync} from '../public/vendor/fflate.module.js';

async function temp(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mg-session-perf-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true, maxRetries: 4}));
  return dir;
}

test('stored and compressed manifests before or after large assets only need bounded reads', async t => {
  const file = path.join(await temp(t), 'project.mgem');
  const project = createNewProject({name: '大工程'});
  const data = Buffer.from(JSON.stringify(project));
  const mesh = [Buffer.alloc(2 * 1024 * 1024, 73), {level: 0}];
  let bytes = 0;
  const open = fs.open;
  t.mock.method(fs, 'open', async (...args) => {
    const fh = await open(...args);
    const read = fh.read.bind(fh);
    fh.read = async (...range) => {
      const result = await read(...range);
      bytes += result.bytesRead;
      return result;
    };
    return fh;
  });
  const full = t.mock.method(fs, 'readFile');
  for (const level of [0, 6]) {
    for (const entries of [{'project.json': data, mesh}, {mesh, 'project.json': data}]) {
      await fs.writeFile(file, zipSync(entries, {level}));
      bytes = 0;
      assert.deepEqual(await readProjectManifestFromFile(file), JSON.parse(data));
      assert.ok(bytes > 0 && bytes < 128 * 1024, 'read bytes: ' + bytes);
    }
  }
  assert.equal(full.mock.callCount(), 0);
});

test('metadata reader respects sizes, header agreement and CRC, with a full-reader fallback for legacy ZIPs', async t => {
  const file = path.join(await temp(t), 'project.mgem');
  const data = Buffer.from('{"id":"legacy"}');
  const zip = Buffer.from(zipStoreBytes({'project.json': data}));
  await fs.writeFile(file, zip);
  assert.equal(await readZipEntryFromFile(file, 'project.json', data.length - 1), null);
  const changed = Buffer.from(zip);
  changed[30 + 'project.json'.length + 7] ^= 1;
  await fs.writeFile(file, changed);
  assert.equal(await readZipEntryFromFile(file, 'project.json', 1024), null);
  // The full reader supports data descriptors (bit 3) with sizes in the directory.
  const central = zip.readUInt32LE(zip.length - 6);
  const descriptor = Buffer.concat([Buffer.from([0x50, 0x4b, 7, 8]), zip.subarray(14, 26)]);
  zip[6] |= 8;
  zip[central + 8] |= 8;
  zip.fill(0, 14, 26);
  zip.writeUInt32LE(central + descriptor.length, zip.length - 6);
  await fs.writeFile(file, Buffer.concat([zip.subarray(0, central), descriptor, zip.subarray(central)]));
  assert.equal(await readZipEntryFromFile(file, 'project.json', 1024), null);
  assert.deepEqual(await readProjectManifestFromFile(file), {id: 'legacy'});
});

test('a listed project with a bad document digest cannot replace the active project', async t => {
  const root = await temp(t);
  const directory = path.join(root, 'Projects');
  const {server, url, sessionMgr} = await startMorphoGemServer({port: 0,
    sessionOptions: {directory, stateFile: path.join(root, 'session.json')}});
  t.after(() => new Promise(resolve => server.close(resolve)));
  const current = createNewProject();
  await sessionMgr.saveArchiveBytes(zipStoreBytes({'project.json': Buffer.from(JSON.stringify(current))}));
  const other = createNewProject();
  const doc = 'documents/node-graph/test/mesh.glb';
  other.documents.push({path: doc, sha256: '0'.repeat(64)});
  const file = path.join(directory, 'other', 'project.mgem');
  await fs.mkdir(path.dirname(file));
  await fs.writeFile(file, zipStoreBytes({[doc]: Buffer.from('damaged'), 'project.json': Buffer.from(JSON.stringify(other))}));
  const list = await (await fetch(url + '/api/session/projects')).json();
  assert.ok(list.projects.some(item => item.id === other.id));
  const res = await fetch(url + '/api/session/open-recent', {method: 'POST', body: JSON.stringify({path: file})});
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /Integrity check failed/);
  assert.equal(sessionMgr.getState().active.id, current.id);
});

test('a same-size external edit during staging aborts the save, and success returns the disk digest', async t => {
  const projectDir = await temp(t);
  const file = path.join(projectDir, 'project.mgem');
  await fs.writeFile(file, 'before');
  const save = check => withProjectTransaction({projectDir}, tx =>
    replaceArchive(tx, file, Buffer.from('result'), fileState(file), check));
  await assert.rejects(save(() => writeFileSync(file, 'edited')), {code: 'INPUT_CHANGED'});
  assert.equal(await fs.readFile(file, 'utf8'), 'edited');
  const result = await save();
  assert.equal(result.archiveSha256, createHash('sha256').update(await fs.readFile(file)).digest('hex'));
  assert.equal(await fs.readFile(file, 'utf8'), 'result');
});

test('a pending archive response cannot leak bytes or a digest across a project switch', async t => {
  const root = await temp(t);
  const {server, url, sessionMgr} = await startMorphoGemServer({port: 0,
    sessionOptions: {directory: path.join(root, 'Projects'), stateFile: path.join(root, 'session.json')}});
  t.after(() => new Promise(resolve => server.close(resolve)));
  const save = async name => sessionMgr.saveArchiveBytes(zipStoreBytes({
    mesh: Buffer.alloc(2 * 1024 * 1024 + 1, 19),
    'project.json': Buffer.from(JSON.stringify(createNewProject({name}))),
  }));
  const {active: first} = await save('first');
  const read = fs.readFile;
  const captured = Promise.withResolvers(), release = Promise.withResolvers();
  t.mock.method(fs, 'readFile', async (file, ...args) => {
    const data = await read(file, ...args);
    if (file === first.path) {
      captured.resolve();
      await release.promise;
    }
    return data;
  });
  const response = fetch(url + '/api/session/file');
  await captured.promise;
  try { await save('second'); } finally { release.resolve(); }
  assert.equal((await response).status, 409);
  const active = sessionMgr.getState().active;
  assert.equal(active.name, 'second');
  const fresh = await fetch(url + '/api/session/file');
  assert.equal(fresh.status, 200);
  const digest = createHash('sha256').update(Buffer.from(await fresh.arrayBuffer())).digest('hex');
  assert.equal(fresh.headers.get('x-project-sha256'), digest);
  assert.equal(active.sha256, digest);
});

test('an external replacement during a read never pairs old bytes with a new file timestamp', async t => {
  const root = await temp(t);
  const {server, url, sessionMgr} = await startMorphoGemServer({port: 0,
    sessionOptions: {directory: path.join(root, 'Projects'), stateFile: path.join(root, 'session.json')}});
  t.after(() => new Promise(resolve => server.close(resolve)));
  const project = createNewProject({name: 'initial'});
  const archive = name => zipStoreBytes({'project.json': Buffer.from(JSON.stringify({...project, name}))});
  const {active} = await sessionMgr.saveArchiveBytes(archive('initial'));
  const fresh = archive('updated');
  const expected = createHash('sha256').update(fresh).digest('hex');
  const read = fs.readFile;
  let replaced = false;
  t.mock.method(fs, 'readFile', async (file, ...args) => {
    const data = await read(file, ...args);
    if (file === active.path && !replaced) {
      replaced = true;
      await fs.writeFile(file + '.replacement', fresh);
      await fs.rename(file + '.replacement', file);
    }
    return data;
  });
  const stale = await fetch(url + '/api/session/file');
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).code, 'DISK_UPDATED_EXTERNALLY');
  const latest = await fetch(url + '/api/session/file');
  assert.equal(latest.status, 200);
  assert.deepEqual(new Uint8Array(await latest.arrayBuffer()), fresh);
  assert.equal(sessionMgr.getState().active.sha256, expected);
});

test('native archive CRCs are byte-identical to browser output including UTF-8 paths and offset views', () => {
  const entries = {'模型.glb': Buffer.alloc(8192, 73).subarray(1, 6144), empty: new Uint8Array(),
    'project.json': Buffer.from('{"id":"test"}')};
  const options = {level: 0, mtime: new Date(2020, 0, 1)};
  assert.deepEqual(zipSync(entries, options, crc32), zipSync(entries, options));
});
