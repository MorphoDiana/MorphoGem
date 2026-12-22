import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createNewProject, packProject, unpackProject, unzip, zipStoreBytes} from '../public/mgem-project.mjs';
import {createNode, nodeStatus, pruneUnusedGraphDocuments, registerGraphDocument, resolveUpstreamMeshNode,
  resolveUpstreamViewsNode, selectAgyStageExecution, selectAiPipelineTargets} from '../public/node-graph.mjs';
import {publishAgentAsset} from '../scripts/agent-projection.mjs';

async function fixture(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mgem-agent-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const file = path.join(dir, 'project.mgem');
  const p = createNewProject({preset: 'blender_mcp_auto_pipeline'});
  const files = new Map();
  const fbx = Buffer.alloc(80);
  fbx.write('Kaydara FBX Binary  \0');
  fbx.writeUInt32LE(7400, 23);
  const tripo = createNode('tripo_mesh', 120, 180);
  tripo.data.candidates.push({...await registerGraphDocument(p, files, 'existing.fbx', fbx), id: 'existing'});
  p.nodeGraph.nodes.push(tripo, createNode('model_preview'));
  const entries = await unzip((await packProject(p, files)).bytes);
  entries['extra/readme'] = new TextEncoder().encode('keep');
  await writeFile(file, zipStoreBytes(entries));
  const opts = {id: tripo.id, stage: 'clay', score: 95, fbxPath: path.join(dir, 'asset.fbx'),
    scriptPath: path.join(dir, 'build.py'), previewPath: path.join(dir, 'preview.png'), texturePaths: [path.join(dir, 'albedo.png')]};
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
  await writeFile(opts.fbxPath, fbx);
  await writeFile(opts.scriptPath, '# source');
  await writeFile(opts.previewPath, png);
  await writeFile(opts.texturePaths[0], png);
  return {file, opts, entries, load: async () => unpackProject(await readFile(file))};
}

test('standalone preview resolves embedded mesh and image without affecting Tripo, wires or scheduling', async t => {
  const {file, opts, entries, load} = await fixture(t);
  const before = (await load()).project.nodeGraph;
  const result = await publishAgentAsset(file, opts);
  const {project, files} = await load();
  const g = project.nodeGraph;
  assert.deepEqual(g.nodes.slice(0, -1), before.nodes);
  assert.deepEqual(g.edges, before.edges);
  assert.deepEqual(selectAgyStageExecution(g), selectAgyStageExecution(before));
  assert.deepEqual(selectAiPipelineTargets(g), selectAiPipelineTargets(before));
  const after = await unzip(await readFile(file));
  for (const [key, bytes] of Object.entries(entries)) if (key !== 'project.json') assert.deepEqual(after[key], bytes);
  const node = g.nodes.at(-1);
  assert.equal(node.type, 'model_preview');
  assert.notEqual(node.id, opts.id);
  assert.equal(node.id, result.nodeId);
  assert.equal(nodeStatus(g, node.id).state, 'ready');
  assert.equal(resolveUpstreamMeshNode(g, g.nodes.at(-2).id), null);
  assert.equal(resolveUpstreamMeshNode(g, node.id), node);
  assert.equal(resolveUpstreamViewsNode(g, node.id), node);
  const [c] = node.data.candidates;
  assert.equal(node.data.selectedId, c.id);
  assert.equal(c.resources[0].filename, 'albedo.png');
  for (const [doc, source] of [[c, opts.fbxPath], [c.script, opts.scriptPath], [c.resources[0], opts.texturePaths[0]], [node.data.views.front, opts.previewPath]]) {
    assert.deepEqual(Buffer.from(files.get(doc.path)), await readFile(source));
  }
});

test('republishing keeps moved position and selectable versions across graph pruning and save', async t => {
  const {file, opts, load} = await fixture(t);
  const first = await publishAgentAsset(file, {...opts,reviewPaths:[opts.previewPath]});
  const prior = await load();
  Object.assign(prior.project.nodeGraph.nodes.at(-1), {x: -42, y: 912});
  await writeFile(file, (await packProject(prior.project, prior.files)).bytes);
  const second = await publishAgentAsset(file, {...opts, stage: 'coloring', previewPath: null, texturePaths: null});
  assert.equal(second.nodeId, first.nodeId);
  assert.equal(second.version, 2);
  const {project, files} = await load();
  const g = project.nodeGraph;
  const n = g.nodes.at(-1);
  assert.deepEqual([n.x, n.y], [-42, 912]);
  assert.equal(n.params.defaultShading, 'textured');
  assert.equal(n.data.selectedId, second.candidateId);
  assert.equal(resolveUpstreamViewsNode(g, n.id), null);
  assert.equal(nodeStatus(g, n.id).state, 'ready');
  assert.deepEqual(n.data.candidates.map(c => c.id), [second.candidateId, first.candidateId]);
  pruneUnusedGraphDocuments(project, files);
  const [review] = n.data.candidates[1].reviewImages;
  assert.deepEqual(Buffer.from(files.get(review.path)),await readFile(opts.previewPath));
  await unpackProject((await packProject(project, files)).bytes);
});

test('parallel publications preserve both versions and unrelated assets', async t => {
  const {file, opts, load} = await fixture(t);
  await Promise.all([opts, {...opts, stage: 'material'}, {...opts, id: 'other'}].map(o => publishAgentAsset(file, o)));
  const nodes = (await load()).project.nodeGraph.nodes.filter(n => n.data.agentAsset);
  assert.equal(nodes.length, 2);
  const versions = nodes.find(n => n.data.agentAsset.id === opts.id).data.candidates;
  assert.deepEqual(versions.map(c => c.version), [2, 1]);
  assert.deepEqual(versions.map(c => c.stage).sort(), ['clay', 'material']);
});

test('invalid inputs leave archive byte-identical and clean up the lock', async t => {
  const {file, opts} = await fixture(t);
  const original = await readFile(file);
  const dir = path.dirname(file);
  const names = await readdir(dir);
  for (const invalid of [{stage: 'unknown'}, {texturePaths: ['relative.png']}, {fbxPath: opts.scriptPath}, {previewPath: opts.fbxPath}]) {
    await assert.rejects(publishAgentAsset(file, {...opts, ...invalid}));
    assert.deepEqual(await readFile(file), original);
    assert.deepEqual(await readdir(dir), names);
  }
});
