import {randomUUID} from 'node:crypto';
import {open, readFile, realpath, rename, rm, stat} from 'node:fs/promises';
import path from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {checkFBX, inspectImage, sha256, unzip, validateProject, zipStoreBytes} from '../public/mgem-project.mjs';
import {autoLayoutNodeGraph, connectPorts, createNode, nodeInputStamp, registerGraphDocument} from '../public/node-graph.mjs';
import {allMeshStages, partKey} from './agent-route.mjs';

async function acquire(lockPath) {
  const deadline = Date.now() + 30000;
  for (;;) {
    try {
      return await open(lockPath, 'wx');
    } catch (err) {
      if (err.code !== 'EEXIST' || Date.now() >= deadline) throw err;
      await sleep(50);
    }
  }
}

async function replaceProject(file, original, bytes) {
  const tmp = `${file}.${randomUUID()}.tmp`;
  const handle = await open(tmp, 'wx', (await stat(file)).mode);
  try {
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    // Other editors do not necessarily participate in the publisher lock.
    if (!(await readFile(file)).equals(original)) throw Error('Project changed during Agent publication; retry.');
    await rename(tmp, file);
  } finally {
    await rm(tmp, {force: true});
  }
}

/** Publish a new selectable version on the preview node identified by the Agent asset id. */
export async function publishAgentAsset(projectPath, {id, stage, faces, topology, topologyStats, expectedProject, assertCurrent, fbxPath, scriptPath, previewPath, score = null, texturePaths, reviewPaths = [], checkpointId, parent, partId, partName, parents}) {
  if (typeof id !== 'string' || !id.trim()) throw Error('Agent asset id is required.');
  if (!['clay', 'coloring', 'material', 'assembly', 'final', 'lowpoly'].includes(stage)) throw Error('Invalid Agent stage.');
  if (score !== null && !Number.isFinite(score)) throw Error('Invalid Agent score.');
  texturePaths ??= [];
  if (!Array.isArray(texturePaths) || texturePaths.some(p => typeof p !== 'string' || !path.isAbsolute(p))) {
    throw Error('texturePaths must contain absolute paths.');
  }
  return updateProject(projectPath, {expectedProject,assertCurrent}, async (project,add) => {
    const mesh = await add(fbxPath, 'mesh');
    const script = await add(scriptPath, 'script');
    const previewImage = previewPath ? await add(previewPath, 'preview') : null;
    const reviewImages = [];
    for (const review of reviewPaths) reviewImages.push(await add(review, 'preview'));
    const resources = await addTextures(texturePaths,add);

    const {nodes} = project.nodeGraph;
    let node = nodes.find(n => n.type === 'model_preview' && n.data?.agentAsset?.id === id);
    if (!node) {
      node = createNode('model_preview', Math.max(0, ...nodes.map(n => n.x)) + 480, 80);
      nodes.push(node);
    }
    const version = (node.data.candidates?.length ?? 0) + 1;
    const candidate = {...mesh, id: randomUUID(), version, stage, faces, score, resources, script, previewImage, reviewImages,
      ...(topology && {topology}), ...(topologyStats && {topologyStats}),
      ...(checkpointId ? {checkpointId, parentCheckpointId:parent || null, parentCheckpointIds:parents, partId, partName} : {})};
    node.params.title = `Agent · ${id} · ${stage} · v${version}${score === null ? '' : ` · ${score}`}`;
    node.params.defaultShading = stage === 'clay' ? 'clay' : 'textured';
    node.data.agentAsset = {id, stage, version, score};
    node.data.candidates = [candidate, ...(node.data.candidates ?? [])];
    node.data.selectedId = candidate.id;
    node.data.views = previewImage ? {front: previewImage} : {};
    return {id, stage, nodeId: node.id, candidateId: candidate.id, version, score};
  });
}

async function addTextures(paths,add) {
  const resources = [];
  for (const texture of paths) {
    const name = path.basename(texture).toLowerCase();
    if (resources.some(r => r.filename.toLowerCase() === name)) throw Error(`Duplicate texture filename: ${name}`);
    resources.push(await add(texture, 'texture'));
  }
  return resources;
}

async function updateProject(projectPath,{expectedProject,assertCurrent,reuseDocuments},update) {
  const file = await realpath(projectPath);
  const lockPath = `${file}.agent-projection.lock`;
  const lock = await acquire(lockPath);
  try {
    const original = await readFile(file);
    if (expectedProject && !original.equals(expectedProject)) throw Error('工程已变更，未写入低模 / Project changed, low model not published');
    // Preserve unlisted ZIP entries and transient fields that packProject normalizes.
    const entries = await unzip(original);
    const project = JSON.parse(new TextDecoder().decode(entries['project.json']));
    if (project.format !== 'morphogem-project' || project.version !== 2 || project.nodeGraph?.version !== 1) {
      throw Error('Expected a v2 .mgem project with a node graph.');
    }
    for (const doc of project.documents) {
      if (!entries[doc.path] || await sha256(entries[doc.path]) !== doc.sha256.toLowerCase()) {
        throw Error(`Integrity check failed for ${doc.path}`);
      }
    }
    const additions = new Map();
    const add = async (source, kind) => {
      const bytes = await readFile(source);
      if (!bytes.length) throw Error(`Empty Agent ${kind} file.`);
      const filename = path.basename(source);
      let doc;
      if (reuseDocuments) {
        const digest = await sha256(bytes);
        const existing = project.documents.find(d => d.sha256 === digest && d.path.startsWith('documents/node-graph/agent-' + kind + '-') && d.path.endsWith('/' + filename));
        if (existing) doc = {...existing,filename};
      }
      doc ??= await registerGraphDocument(project, additions, filename, bytes, `agent-${kind}`);
      if (kind === 'mesh') doc.fbxVersion = checkFBX(bytes);
      if (kind === 'preview' || kind === 'texture' || kind === 'view') Object.assign(doc, await inspectImage(bytes));
      if (kind === 'view' && doc.mime !== 'image/png') throw Error('Expected PNG view');
      if (kind === 'texture' && filename !== doc.filename) throw Error(`Unsupported texture filename: ${filename}`);
      return doc;
    };
    const result = await update(project,add);
    project.updatedAt = new Date().toISOString();
    validateProject(structuredClone(project));
    for (const [key, bytes] of additions) entries[key] = bytes;
    entries['project.json'] = Buffer.from(JSON.stringify(project, null, 2));
    // Keep the archive inside the limits enforced by unzip().
    const payloads = Object.values(entries);
    if (payloads.length > 2048 || payloads.reduce((sum, b) => sum + b.byteLength, 0) > 1536 * 1024 * 1024) {
      throw Error('Agent publication exceeds .mgem archive limits.');
    }
    assertCurrent?.();
    await replaceProject(file, original, zipStoreBytes(entries));
    return result;
  } finally {
    await lock.close();
    await rm(lockPath, {force: true});
  }
}

function placementFor(value = {}) {
  const {position = [0,0,0], rotation = [0,0,0], scale = 1} = value;
  const validScale = n => Number.isFinite(n) && n > 0 && n <= 1000;
  if (![position,rotation].every(v => Array.isArray(v) && v.length === 3 && v.every(n => Number.isFinite(n) && Math.abs(n) <= 10000)) ||
      !(validScale(scale) || (Array.isArray(scale) && scale.length === 3 && [...scale].every(validScale)))) throw Error('Invalid placement');
  return {position,rotation,scale};
}

/** Parts are mesh checkpoints with optional view paths and a source clay checkpoint. */
export async function publishUnifiedPartsToGraph(projectPath, {parts,wholeViews,placements,targetHeight,assertCurrent}) {
  if (!Array.isArray(parts) || !parts.length || parts.length > 64) throw Error('Expected 1–64 parts');
  return updateProject(projectPath,{assertCurrent,reuseDocuments:true},async (project,add) => {
    const graph = project.nodeGraph;
    const upsert = (type,partId) => {
      let node = graph.nodes.find(n => n.type === type && n.data?.unifiedPartId === partId);
      if (!node) {
        node = createNode(type);
        node.data.unifiedPartId = partId;
        graph.nodes.push(node);
      }
      return node;
    };
    const assembly = graph.nodes.find(n => n.type === 'assembly_export') || upsert('assembly_export');
    const height = targetHeight ?? project.targetHeight ?? 1.65;
    if (!Number.isFinite(height) || height <= 0.05 || height > 20) throw Error('Invalid target height');
    project.targetHeight = assembly.params.targetHeight = height;
    project.placements ??= {};

    const writeViews = async (node,paths) => {
      const views = {};
      for (const key of ['front','left','right','back','top','bottom','side','iso']) {
        if (paths[key]) views[key] = await add(paths[key],'view');
      }
      node.params.viewCount = views.top && views.bottom ? 6 : views.side && node.type === 'balance_views' ? 3 : 4;
      node.data.views = views;
      node.data.confirmed = true;
      node.data.completedStamp = nodeInputStamp(graph,node.id);
    };
    if (wholeViews && Object.keys(wholeViews).length) {
      const guide = upsert('balance_views','');
      await writeViews(guide,wholeViews);
      connectPorts(graph,guide.id,'guide',assembly.id,'guide');
    }
    const outputs = [];
    const seen = new Set();
    for (const part of parts) {
      const {partId,stage} = part;
      if (typeof partId !== 'string' || !partKey.test(partId) || seen.has(partId) || !allMeshStages.includes(stage)) {
        throw Error('Expected unique part IDs and completed mesh stages');
      }
      seen.add(partId);
      const name = part.partName || partId;
      const previous = graph.nodes.find(n => n.data?.unifiedPartId === partId &&
        graph.edges.some(e => e.fromNode === n.id && e.toNode === assembly.id && e.toPort === 'meshes'));
      const paths = part.views ?? part.viewPaths ?? part.refs;
      let views = graph.nodes.find(n => n.type === 'part_views' && n.data?.unifiedPartId === partId);
      if (paths && Object.keys(paths).length) {
        views = upsert('part_views',partId);
        await writeViews(views,paths);
      }
      if (views) views.params.partName = name;
      const writeMesh = async (type,source,meshStage,upstream) => {
        const node = upsert(type,partId);
        node.params.title = name;
        if (type === 'blender_model') node.params.stage = meshStage;
        if (views) connectPorts(graph,views.id,'views',node.id,'views');
        if (upstream) connectPorts(graph,upstream.id,'mesh',node.id,'mesh');
        const mesh = await add(source.fbxPath,'mesh');
        if (source.sha256 && source.sha256 !== mesh.sha256) throw Error('Checkpoint FBX changed');
        const resources = await addTextures(source.texturePaths ?? [],add);
        const candidate = {...mesh,id:node.data.selectedId || randomUUID(),name,partId,stage:meshStage,
          checkpointId:source.id,faces:source.faces,resources,tripoModelId:source.tripoModelId,
          normalization:source.normalization ?? {scale:1,offset:[0,0,0],height,autoFit:true}};
        node.data.candidates = [candidate];
        node.data.selectedId = candidate.id;
        node.data.completedStamp = nodeInputStamp(graph,node.id);
        return node;
      };
      let output;
      if (stage === 'tripo_retexture') {
        const clay = part.sourceClay ?? part.clay ?? {fbxPath:part.clayFbxPath || part.fbxPath};
        const base = await writeMesh('blender_model',clay,'clay');
        output = await writeMesh(stage,part,stage,base);
      } else {
        output = await writeMesh(stage === 'tripo_mesh' ? stage : 'blender_model',part,stage);
      }
      if (previous && previous !== output) {
        graph.edges = graph.edges.filter(e => !(e.fromNode === previous.id && e.toNode === assembly.id && e.toPort === 'meshes'));
      }
      connectPorts(graph,output.id,'mesh',assembly.id,'meshes');
      const placement = placements instanceof Map ? placements.get(partId) :
        Array.isArray(placements) ? placements.find(p => p.partId === partId) : placements?.[partId];
      project.placements[output.id] = placementFor(placement ?? part.placement ?? project.placements[previous?.id ?? output.id]);
      outputs.push({partId,nodeId:output.id,stage});
    }
    autoLayoutNodeGraph(graph);
    return {assemblyNodeId:assembly.id,parts:outputs};
  });
}
