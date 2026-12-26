import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {createNewProject,packProject,unpackProject} from '../public/mgem-project.mjs';
import {connectPorts,createNode,computeViewsSignature,connectedAssemblyGuide,getViewKeysForNode,
  nodeInputStamp,nodeStatus} from '../public/node-graph.mjs';
import {buildNodeGraphViewsPrompt,buildStageSessionPrompt} from '../public/node-graph-prompts.mjs';
import {publishUnifiedPartsToGraph} from '../scripts/agent-projection.mjs';
import {encodeRgbaPng} from '../scripts/mask-and-ratio-guides.mjs';

const four=['front','left','right','back'],five=[...four,'top'];

test('whole guides request and align the selected views in both node workflows',()=>{
  for (const expected of [['front','side','back'],four,five,[...five,'bottom']]) {
    const project=createNewProject(),g=project.nodeGraph;
    const source=createNode('source_image'),guide=createNode('balance_views',0,0,{viewCount:expected.length});
    const split=createNode('auto_split');
    source.data.image={path:'art.png',sha256:'art'};
    g.nodes=[source,guide,split];
    g.edges=[];
    connectPorts(g,source.id,'image',guide.id,'source');
    connectPorts(g,guide.id,'guide',split.id,'guide');
    assert.deepEqual(getViewKeysForNode(guide),expected);
    assert.deepEqual(Object.keys(guide.data.views),expected);
    for (const locale of ['en','zh-CN']) for (const prompt of [
      buildNodeGraphViewsPrompt({id:'test'},'.','test',project,[guide.id],locale),
      buildStageSessionPrompt({stage:'views',targetNodeIds:[guide.id],project,locale})
    ]) {
      const alignment=prompt.split('\n').find(s=>s.includes('align_views.py" --front'));
      assert.deepEqual([...alignment.matchAll(/_raw_(\w+)\.png/g)].map(m=>m[1]),expected);
      if (expected.length===5) {
        assert.match(prompt,/front[,、] ?left[,、] ?top[,、] ?back[,、] ?right/);
        assert.doesNotMatch(prompt,/--bottom|-bottom\.png/);
      }
    }
    for (const k of expected) guide.data.views[k]={sha256:k};
    assert.equal(nodeStatus(g,guide.id).state,'ready');
    if (expected.length===5) {
      const before=nodeInputStamp(g,split.id);
      delete guide.data.views.top;
      assert.notEqual(nodeInputStamp(g,split.id),before);
      assert.equal(nodeStatus(g,guide.id).state,'dirty');
    }
  }
  assert.deepEqual(getViewKeysForNode(createNode('part_views',0,0,{viewCount:5})),four);
});

test('publication and CLI registration keep top in the whole guide without requiring a bottom or changing part views',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'mg-whole-five-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true,maxRetries:3}));
  const file=path.join(dir,'scene.mgem'),fbxPath=path.join(dir,'test.fbx');
  const mesh=Buffer.alloc(80);
  mesh.write('Kaydara FBX Binary  \0');
  mesh.writeUInt32LE(7400,23);
  await fs.writeFile(fbxPath,mesh);
  await fs.writeFile(file,(await packProject(createNewProject())).bytes);
  const wholeViews={};
  for (const [i,role] of five.entries()) {
    wholeViews[role]=path.join(dir,role+'.png');
    await fs.writeFile(wholeViews[role],encodeRgbaPng(1,1,Uint8Array.of(20*i,80,120,255)));
  }
  const parts=[{partId:'base',stage:'material',fbxPath,views:Object.fromEntries(four.map(k=>[k,wholeViews[k]]))}];
  await publishUnifiedPartsToGraph(file,{parts,wholeViews});
  const read=async()=>{
    const {project,files}=await unpackProject(await fs.readFile(file));
    const graph=project.nodeGraph,guide=graph.nodes.find(n=>n.type==='balance_views' && n.data.unifiedPartId==='');
    const part=graph.nodes.find(n=>n.type==='part_views' && n.data.unifiedPartId==='base');
    assert.equal(guide.params.viewCount,5);
    assert.equal(part.params.viewCount,4);
    assert.equal(guide.data.completedStamp,nodeInputStamp(graph,guide.id));
    const top=connectedAssemblyGuide(graph).top;
    assert.ok(files.has(top.path));
    assert.ok(computeViewsSignature(guide).includes('top:'+top.sha256));
    return guide.id;
  };
  const nodeId=await read();
  await publishUnifiedPartsToGraph(file,{parts,wholeViews:parts[0].views});
  const config=path.join(dir,'views.json');
  await fs.writeFile(config,JSON.stringify({input:file,nodes:[{nodeId,views:wholeViews,viewCount:5}]}));
  const cli=fileURLToPath(new URL('../scripts/node-graph-cli.mjs',import.meta.url));
  await promisify(execFile)(process.execPath,[cli,'register-views',config,file]);
  assert.equal(await read(),nodeId);
});
