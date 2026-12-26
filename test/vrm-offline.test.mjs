import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {Readable} from 'node:stream';
import os from 'node:os';
import path from 'node:path';
import {createNewProject, packProject} from '../public/mgem-project.mjs';
import {createNode, connectPorts, registerGraphDocument, nodeInputStamp} from '../public/node-graph.mjs';
import {findBlender} from '../server/server-blender.mjs';
import {isCloudRigAssembly, handleNodeGraphRequest, runGraphRigExportBlender} from '../server/server-node-graph.mjs';
import {DAEMON_STATE_FILE} from '../tripo_mcp/daemon.mjs';

function fixture() {
  const project = createNewProject();
  const graph = project.nodeGraph;
  const assembly = graph.nodes.find(n => n.type === 'assembly_export');
  const add = (type, target = null) => {
    const n = createNode(type);
    graph.nodes.push(n);
    if (target) connectPorts(graph, n.id, 'mesh', target.id,
      ['assembly_export', 'clay_assembly'].includes(target.type) ? 'meshes' : 'mesh');
    return n;
  };
  return {project, graph, assembly, add};
}

// A failed cloud attempt followed by local fallback would still be a regression.
function stayOffline(t) {
  const readFile = fs.readFile;
  const probes = [];
  t.mock.method(fs, 'readFile', async (file, ...args) => {
    if (file === DAEMON_STATE_FILE || file === process.env.TRIPO_DAEMON_STATE_FILE ||
        path.basename(String(file)) === 'tripo-daemon-state.json') {
      probes.push(file);
      throw Error('Unexpected Tripo probe');
    }
    return readFile(file, ...args);
  });
  t.after(() => assert.deepEqual(probes, []));
}

test('VRM cloud eligibility follows each assembly mesh, including retexture ancestry and selected candidates', () => {
  const {graph, add, assembly} = fixture();
  assert.equal(isCloudRigAssembly(graph), false);
  const group = add('clay_assembly', assembly);
  const preview = add('model_preview', group);
  const scorer = add('model_scorer', preview);
  const painted = add('tripo_retexture', scorer);
  painted.data.candidates = [{id: 'paint', stage: 'tripo_retexture'}];
  assert.equal(isCloudRigAssembly(graph), false, 'disconnected retexture has no known geometry source');
  const mesh = add('tripo_mesh', painted);
  mesh.data.candidates = [{id: 'original', tripoModelId: 'remote'}, {id: 'unknown'}];
  assert.equal(isCloudRigAssembly(graph), true);
  mesh.data.selectedId = 'unknown';
  assert.equal(isCloudRigAssembly(graph), false);
  mesh.data.selectedId = 'original';
  const old = painted.data.completedStamp = nodeInputStamp(graph, painted.id);
  assert.equal(isCloudRigAssembly(graph), true);
  painted.data.completedStamp = 'old-source';
  assert.equal(isCloudRigAssembly(graph), false);
  painted.data.completedStamp = old;
  const other = add('assembly_export');
  add('blender_model', other);
  assert.equal(isCloudRigAssembly(graph, other.id), false);
  assert.equal(isCloudRigAssembly(graph, assembly.id), true, 'unrelated assemblies stay independent');
  const mixed = add('blender_model', group);
  assert.equal(isCloudRigAssembly(graph), false);
  graph.edges = graph.edges.filter(e => e.fromNode !== mixed.id);
  connectPorts(graph, mixed.id, 'mesh', painted.id, 'mesh');
  assert.equal(isCloudRigAssembly(graph), false, 'Tripo colors on Blender geometry stay offline');
  graph.edges.find(e => e.toNode === painted.id).fromNode = painted.id;
  assert.equal(isCloudRigAssembly(graph), false, 'cycles cannot establish Tripo provenance');
});

test('Tripo generation and import reject non-Tripo nodes before contacting the daemon', async t => {
  stayOffline(t);
  const {project, add, assembly} = fixture();
  const targets = [assembly, ...['blender_model','clay_assembly','model_scorer','model_preview'].map(type => add(type))];
  const {bytes} = await packProject(project);
  for (const route of ['run-tripo', 'import-tripo-model']) {
    for (const {id} of targets) {
      const req = Object.assign(Readable.from([bytes]), {method: 'POST', headers: {host: 'localhost', 'x-node-id': id}});
      const res = {writeHead(code) { this.code = code; }, end(body) { this.body = JSON.parse(body); }};
      await handleNodeGraphRequest(req, res, '/api/node-graph/' + route);
      assert.ok(res.code >= 400);
      assert.match(res.body.error, /目标 Tripo 节点不存在/);
    }
  }
});

const blender = await findBlender();
test('real Blender exports a local VRM rig with no daemon probe or upload', {skip: !blender}, async t => {
  stayOffline(t);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mgem-local-rig-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  const file = path.join(dir, 'body.fbx');
  await promisify(execFile)(blender, ['--background', '--factory-startup', '--disable-autoexec', '--python-exit-code', '1',
    '--python-expr', `import bpy
bpy.ops.object.select_all(action='SELECT')
bpy.ops.object.delete()
bpy.ops.mesh.primitive_uv_sphere_add(radius=1)
bpy.ops.export_scene.fbx(filepath=${JSON.stringify(file)}, bake_anim=False)`], {windowsHide: true});
  const {project, add, assembly} = fixture();
  const files = new Map();
  const mesh = add('blender_model', assembly);
  const doc = await registerGraphDocument(project, files, 'body.fbx', await fs.readFile(file));
  mesh.data.candidates = [{...doc, id: 'body', normalization: {autoFit: true, height: 1}}];
  const rig = await runGraphRigExportBlender((await packProject(project, files)).bytes, assembly.id);
  assert.equal(rig.engine, 'offline');
  assert.equal(rig.fallbackReason, '');
  for (const fileBytes of [rig.fbxBytes, rig.glbBytes, rig.blendBytes]) assert.ok(fileBytes.length > 1000);
});
