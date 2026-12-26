import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createNewProject, packProject, unpackProject} from '../public/mgem-project.mjs';
import {connectedLive2DRigNode, pruneUnusedGraphDocuments, registerGraphDocument} from '../public/node-graph.mjs';
import {buildNodeGraphViewsPrompt, buildStageSessionPrompt, computeLockedNodesForStage, computeLockedNodesForViews} from '../public/node-graph-prompts.mjs';
import {exportInputsForProject, registerLive2DDirectoryIntoGraph} from '../scripts/node-graph-cli.mjs';
import {encodeRgbaPng} from '../scripts/mask-and-ratio-guides.mjs';

for (const preset of ['live2d_25d_vtuber', 'hybrid_3d_and_25d']) {
  test(`${preset}: paired locks and correct CLI outputs in both session entry points`, () => {
    const project = createNewProject({preset});
    const g = project.nodeGraph;
    assert.equal(g.preset, preset);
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
