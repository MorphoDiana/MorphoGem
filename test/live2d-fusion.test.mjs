import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createNewProject, packProject, unpackProject} from '../public/mgem-project.mjs';
import {connectedLive2DRigNode, createNode, planLive2DBranch, pruneUnusedGraphDocuments, registerGraphDocument} from '../public/node-graph.mjs';
import {buildGraphStatusSummary, buildMasterSessionPrompt, buildNodeGraphViewsPrompt, buildStageSessionPrompt, computeLockedNodesForStage, computeLockedNodesForViews} from '../public/node-graph-prompts.mjs';
import {exportInputsForProject, registerLive2DDirectoryIntoGraph} from '../scripts/node-graph-cli.mjs';
import {encodeRgbaPng} from '../scripts/mask-and-ratio-guides.mjs';

test('Live2D viewport adds a branch to a 3D project once and dispatches only its paired nodes', () => {
  const project = createNewProject();
  const g = project.nodeGraph;
  const source = createNode('source_image', 60, 1480);
  g.nodes.push(source);
  const snapshot = structuredClone(g);
  const {graph, changed, sourceNode, layersNode, rigNode, exportNode} = planLive2DBranch(g, source.id);
  assert.deepEqual(g, snapshot, 'the plan must not change the graph before undo is captured');
  assert.ok(changed);
  assert.equal(sourceNode.id, source.id);
  assert.equal(graph.preset, g.preset);
  assert.deepEqual(graph.nodes.slice(0, g.nodes.length), g.nodes);
  assert.deepEqual(graph.edges.slice(0, g.edges.length), g.edges);
  assert.equal(graph.nodes.length, g.nodes.length + 3);
  assert.ok(layersNode.y > source.y);
  assert.equal(connectedLive2DRigNode(graph, exportNode.id).layersNode.id, layersNode.id);
  assert.equal(planLive2DBranch(graph).changed, false);
  const pair = [layersNode.id, rigNode.id];
  assert.deepEqual(new Set(computeLockedNodesForStage(graph, 'views', pair).targetNodeIds), new Set(pair));
  const prompt = buildStageSessionPrompt({stage: 'views', project: {...project, nodeGraph: graph},
    projectPath: 'P/project.mgem', projectDir: 'P', targetNodeIds: pair, locale: 'en'});
  assert.match(prompt, / register-live2d /);
  assert.doesNotMatch(prompt, / register-views /);
});

test('Live2D viewport completes partial branches without joining disconnected exports or replacing a master', () => {
  const g = createNewProject({preset: 'live2d_25d_vtuber'}).nodeGraph;
  const {layersNode, rigNode, exportNode} = connectedLive2DRigNode(g);
  g.edges = g.edges.filter(e => e.toNode !== exportNode.id && e.toPort !== 'source');
  layersNode.data.masterImage = {path: 'documents/artwork.png'};
  const branch = planLive2DBranch(g);
  assert.ok(branch.changed);
  assert.equal(branch.sourceNode, null);
  assert.equal(branch.layersNode.id, layersNode.id);
  assert.equal(branch.rigNode.id, rigNode.id);
  assert.notEqual(branch.exportNode.id, exportNode.id);
  assert.equal(planLive2DBranch(branch.graph).changed, false);
  const empty = planLive2DBranch({nodes: [], edges: []});
  assert.equal(empty.sourceNode.type, 'source_image');
  assert.equal(empty.graph.edges.length, 3);
  assert.equal(planLive2DBranch(empty.graph).changed, false);
});

for (const preset of ['live2d_25d_vtuber', 'hybrid_3d_and_25d']) {
  test(`${preset}: paired locks and correct CLI outputs in both session entry points`, () => {
    const project = createNewProject({preset});
    const g = project.nodeGraph;
    assert.equal(g.preset, preset);
    assert.equal(planLive2DBranch(g).changed, false);
    const {layersNode, rigNode} = connectedLive2DRigNode(g);
    const pair = [layersNode.id, rigNode.id];
    const view = g.nodes.find(n => n.type === 'part_views');
    assert.equal(Boolean(view), preset === 'hybrid_3d_and_25d');
    for (const first of pair) {
      const locked = computeLockedNodesForViews(g, [first]);
      const worker = computeLockedNodesForStage(g, 'views', [first]);
      for (const selection of [locked, worker]) {
        assert.deepEqual(new Set(selection.targetNodeIds), new Set(pair));
        assert.ok(selection.lockedNodeIds.includes(g.nodes.find(n => n.type === 'source_image').id));
      }
    }
    for (const locale of ['zh-CN', 'en']) {
      const targets = view ? [[rigNode.id], [view.id, layersNode.id], [view.id]] : [[rigNode.id]];
      for (const ids of targets) {
        const master = buildMasterSessionPrompt({intentStage: 'views', project, targetNodeIds: ids, locale, goalMode: true});
        if (ids.some(id => pair.includes(id))) {
          assert.match(master, /dispatch --stage views --targets/);
          assert.ok(master.includes('register-live2d') && pair.every(id => master.includes(id)));
          if (!ids.includes(view?.id)) assert.doesNotMatch(master, /dispatch --stage (split|clay|scoring)/);
        } else assert.doesNotMatch(master, /register-live2d/);
        const external = buildNodeGraphViewsPrompt({id: 'session'}, 'app', 'localhost', project, ids, locale);
        const internal = buildStageSessionPrompt({stage: 'views', project, projectPath: 'P/project.mgem',
          projectDir: 'P', targetNodeIds: ids, locale});
        for (const prompt of [external, internal]) {
          assert.equal(prompt.includes(' register-views '), ids.includes(view?.id));
          assert.equal((prompt.match(/ register-live2d /g) || []).length, Number(ids.some(id => pair.includes(id))));
          if (ids.some(id => pair.includes(id))) {
            assert.ok(prompt.includes(layersNode.id) && prompt.includes(rigNode.id));
            assert.ok(prompt.includes('morphogem-live2d-25d/SKILL.md'));
          }
        }
        assert.doesNotMatch(internal, /<directory>|<path>/);
      }
    }
  });
}

test('Live2D registration, pruning, archive reload and export keep source and master paths independent of node order', async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'mgem-2d-fusion-'));
  t.after(() => rm(tmp, {recursive: true, force: true}));
  const p = createNewProject({preset: 'hybrid_3d_and_25d'});
  const files = new Map();
  const png = encodeRgbaPng(1, 1, Uint8Array.of(10, 20, 30, 255));
  const src = p.nodeGraph.nodes.find(n => n.type === 'source_image');
  src.data.image = await registerGraphDocument(p, files, 'source.png', png);
  await mkdir(path.join(tmp, 'layers'));
  await writeFile(path.join(tmp, 'base_neutral.png'), png);
  await writeFile(path.join(tmp, 'layers', 'face.png'), png);
  await writeFile(path.join(tmp, 'rig.json'), JSON.stringify({characterId: 'hero', layers: [{id: 'face', src: 'layers/face.png'}]}));
  const result = await registerLive2DDirectoryIntoGraph(p, files, {characterDir: tmp});
  assert.equal(result.layerCount, 1);
  assert.ok(result.hasRig);
  p.nodeGraph.nodes.reverse();
  pruneUnusedGraphDocuments(p, files);
  const projectFile = path.join(tmp, 'project.mgem');
  for (const masterOnly of [false, true]) {
    if (masterOnly) delete src.data.image;
    const {bytes} = await packProject(p, files);
    const loaded = await unpackProject(bytes);
    const {layersNode, rigNode} = connectedLive2DRigNode(loaded.project.nodeGraph);
    const status = () => buildGraphStatusSummary(loaded.project).nodes.find(n => n.id === rigNode.id);
    assert.equal(status().layerCount, 1);
    assert.equal(status().hasRig, true);
    if (!masterOnly) assert.equal(status().ready, true);
    const originalRig = rigNode.data.rigDoc;
    rigNode.data.rigDoc = {...originalRig, path: 'documents/missing-rig.json'};
    assert.equal(status().ready, false);
    rigNode.data.rigDoc = originalRig;
    assert.ok(loaded.files.has(layersNode.data.layers[0].doc.path));
    assert.ok(loaded.files.has(rigNode.data.rigDoc.path));
    await writeFile(projectFile, bytes);
    const {live2dNodes, splitGuides} = await exportInputsForProject(projectFile, path.join(tmp, 'inputs'));
    assert.ok(Array.isArray(splitGuides));
    assert.equal(live2dNodes.length, 1);
    assert.equal(live2dNodes[0].rigNodeId, rigNode.id);
    assert.equal(path.basename(live2dNodes[0].sourcePath), masterOnly ? `${layersNode.id}_master.png` : `${src.id}.png`);
    assert.deepEqual(await readFile(live2dNodes[0].sourcePath), Buffer.from(png));
  }
});
