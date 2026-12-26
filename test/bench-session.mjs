// Manual benchmark. Run with node --expose-gc test/bench-session.mjs
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {Readable} from 'node:stream';
import {createSessionManager} from '../server/server-ai-session.mjs';
import {createNewProject, zipStoreBytes, unpackProject} from '../public/mgem-project.mjs';

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mgem-bench-'));
const directory = path.join(tmp, 'Projects');
const session = createSessionManager({directory, stateFile: path.join(tmp, 'session.json')});
const doc = 'documents/node-graph/mesh/body.glb';
const data = Buffer.alloc(32 * 1024 ** 2, 73);
const sha256 = createHash('sha256').update(data).digest('hex');
const projects = [];

async function request(route, method = 'GET', body = null) {
  const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
  req.method = method;
  req.headers = {host: '127.0.0.1'};
  if (method === 'PATCH') req.headers['x-base-sha256'] = session.getState().active.sha256;
  let result;
  const res = {
    writeHead(status) { assert.equal(status, 200); },
    end(bytes) { result = route === 'file' ? bytes : JSON.parse(bytes); },
  };
  await session.handleSessionRequest(req, res, '/api/session/' + route);
  return result;
}

async function measure(name, action) {
  await action();
  const times = [], gaps = [];
  for (let i = 0; i < 7; i++) {
    global.gc?.();
    const start = performance.now();
    let previous = start, maxGap = 0;
    const sample = () => {
      const now = performance.now();
      maxGap = Math.max(maxGap, now - previous);
      previous = now;
    };
    const timer = setInterval(sample, 1);
    try { await action(); } finally { clearInterval(timer); }
    sample();
    gaps.push(+maxGap.toFixed(2));
    times.push(+(previous - start).toFixed(2));
  }
  const median = values => [...values].sort((a, b) => a - b)[3];
  console.log(name, {medianMs: median(times), medianMaxTimerGapMs: median(gaps), times, gaps});
}

try {
  for (let i = 0; i < 12; i++) {
    const project = createNewProject({name: 'Fixture ' + i});
    project.documents.push({path: doc, sha256});
    const dir = path.join(directory, 'fixture-' + i);
    const file = path.join(dir, 'project.mgem');
    await fs.mkdir(dir);
    await fs.writeFile(file, zipStoreBytes({[doc]: data, 'project.json': Buffer.from(JSON.stringify(project))}));
    projects.push({project, file});
  }
  await measure('projects (12 x 32 MiB)', async () => {
    assert.equal((await request('projects')).projects.length, projects.length);
  });
  let current = 0;
  await measure('open-recent (32 MiB)', async () => {
    current = 1 - current;
    const {file, project} = projects[current];
    assert.equal((await request('open-recent', 'POST', {path: file})).active.id, project.id);
  });
  const {file, project} = projects[current];
  await measure('file (32 MiB)', async () => {
    assert.ok((await request('file')).length > data.length);
  });
  let step = 0;
  await measure('save-manifest (32 MiB)', async () => {
    project.placements.mesh = {position: [++step, 0, 0]};
    assert.equal((await request('save-manifest', 'PATCH', project)).active.id, project.id);
  });
  const bytes = await fs.readFile(file);
  const saved = await unpackProject(bytes);
  assert.deepEqual(saved.project.placements, project.placements);
  assert.equal(saved.project.documents[0].sha256, sha256);
  assert.equal(session.getState().active.sha256, createHash('sha256').update(bytes).digest('hex'));
} finally {
  session.close();
  await fs.rm(tmp, {recursive: true, force: true, maxRetries: 3});
}
