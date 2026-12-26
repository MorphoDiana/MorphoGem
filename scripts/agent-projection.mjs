import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {withProjectTransaction,stagePublication,commitPublication,clearPublication,deterministicId,
  fileState,syncReplace,assertActiveWorkspace,assertProjectWritable,recoverPublicationBarrier} from '../server/server-project-tx.mjs';
import {checkFBX, inspectImage, sha256, unzip, validateProject, zipStoreBytes} from '../public/mgem-project.mjs';
import {autoLayoutNodeGraph, connectPorts, createNode, GRAPH_VIEWS_5, nodeInputStamp, registerGraphDocument} from '../public/node-graph.mjs';
import {allMeshStages, partKey} from './agent-route.mjs';

// Builders only read sources. All IDs are fixed before the intent becomes durable.
export const buildAgentAsset=(file,options)=>publishAgentAsset(file,{...options,buildOnly:true});
export const buildUnifiedParts=(file,options)=>publishUnifiedPartsToGraph(file,{...options,buildOnly:true});

/** Publish a new selectable version on the preview node identified by the Agent asset id. */
export async function publishAgentAsset(projectPath, options) {
  // Both previews enter the same staged archive. Neither the selected high
  // checkpoint nor the publication digest changes in a second write.
  return updateProject(projectPath,options,async (project,add,allocate)=>{
    const high=await registerAgentPreview(project,add,allocate,options);
    if (options.derivedLow) high.lowPoly=await registerAgentPreview(project,add,allocate,options.derivedLow);
    return high;
  });
}

async function registerAgentPreview(project,add,allocate,{id,stage,faces,topology,topologyStats,fbxPath,scriptPath,previewPath,score=null,texturePaths,reviewPaths=[],checkpointId,parent,partId,partName,parents}) {
  if (typeof id !== 'string' || !id.trim()) throw Error('Agent asset id is required.');
  if (!['clay', 'coloring', 'material', 'assembly', 'final', 'lowpoly'].includes(stage)) throw Error('Invalid Agent stage.');
  if (score !== null && !Number.isFinite(score)) throw Error('Invalid Agent score.');
  texturePaths ??= [];
  if (!Array.isArray(texturePaths) || texturePaths.some(p => typeof p !== 'string' || !path.isAbsolute(p))) {
    throw Error('texturePaths must contain absolute paths.');
  }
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
  const candidate = {...mesh, id: allocate('preview',partId||id,checkpointId||mesh.sha256), version, stage, faces, score, resources, script, previewImage, reviewImages,
    ...(topology && {topology}), ...(topologyStats && {topologyStats}),
    ...(checkpointId ? {checkpointId, parentCheckpointId:parent || null, parentCheckpointIds:parents, partId, partName} : {})};
  node.params.title = `Agent · ${id} · ${stage} · v${version}${score === null ? '' : ` · ${score}`}`;
  node.params.defaultShading = stage === 'clay' ? 'clay' : 'textured';
  node.data.agentAsset = {id, stage, version, score};
  node.data.candidates = [candidate, ...(node.data.candidates ?? [])];
  node.data.selectedId = candidate.id;
  node.data.views = previewImage ? {front: previewImage} : {};
  return {id, stage, nodeId: node.id, candidateId: candidate.id, version, score};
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

async function updateProject(projectPath,options,update) {
  const {expectedProject,assertCurrent,reuseDocuments,buildOnly,taskId=randomUUID(),operationId=randomUUID()}=options;
  const file=path.resolve(projectPath);
  if (!buildOnly) return withProjectTransaction({projectDir:path.dirname(file),recovery:true},async tx=>{
    await recoverPublicationBarrier(tx);
    assertProjectWritable(tx.root);
    const built=await updateProject(file,{...options,buildOnly:true,taskId,operationId},update);
    if (options.selection) {
      const {file:selection,base}=options.selection;
      const live=fileState(selection);
      if (live.hash!==base.hash || live.identity!==base.identity) throw Error('Stale Agent selection');
    }
    if (options.workspaceDir) assertActiveWorkspace(tx,options.workspaceDir,built.projectId);
    assertCurrent?.();
    const intent=stagePublication(tx,{taskId,operationId,...built,evidence:options.evidence??null});
    const journal=path.join(tx.root,path.dirname(intent.files[0].ref),'publication.json');
    syncReplace(journal,JSON.stringify({type:'PublishIntent',intent}));
    const published=await commitPublication(tx,intent,{assertCurrent});
    syncReplace(journal,JSON.stringify({type:'Published',intent,published}));
    clearPublication(tx,intent);
    return built.result;
  });
    const previous=options.unified?.parts?.length ? await buildUnifiedParts(file,{
      ...options.unified,taskId,operationId,at:options.at,expectedDigest:options.expectedDigest,
    }) : null;
    const base=previous?.archive.base??fileState(file),original=previous?.archive.bytes??base.bytes;
    if (options.expectedDigest && options.expectedDigest!==base.hash) throw Error('Project changed during Agent publication');
    const mapping=previous?.mapping??[];
    function allocate(purpose,component,checkpointId) {
      const id=deterministicId([taskId,operationId,purpose,component,checkpointId]);
      mapping.push({purpose,component,checkpointId,id});
      return id;
    }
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
    const result = await update(project,add,allocate);
    for (const item of mapping) item.nodeId=project.nodeGraph.nodes.find(n=>n.data?.selectedId===item.id)?.id??null;
    project.updatedAt = options.at ?? new Date().toISOString();
    validateProject(structuredClone(project));
    for (const [key, bytes] of additions) entries[key] = bytes;
    entries['project.json'] = Buffer.from(JSON.stringify(project, null, 2));
    // Keep the archive inside the limits enforced by unzip().
    const payloads = Object.values(entries);
    if (payloads.length > 2048 || payloads.reduce((sum, b) => sum + b.byteLength, 0) > 1536 * 1024 * 1024) {
      throw Error('Agent publication exceeds .mgem archive limits.');
    }
    assertCurrent?.();
    return {archive:{file,base:{hash:base.hash,identity:base.identity},bytes:Buffer.from(zipStoreBytes(entries))},
      projections:options.projections??[],mapping,projectId:project.id,result};
}

function placementFor(value = {}) {
  const {position = [0,0,0], rotation = [0,0,0], scale = 1} = value;
  const validScale = n => Number.isFinite(n) && n > 0 && n <= 1000;
  if (![position,rotation].every(v => Array.isArray(v) && v.length === 3 && v.every(n => Number.isFinite(n) && Math.abs(n) <= 10000)) ||
      !(validScale(scale) || (Array.isArray(scale) && scale.length === 3 && [...scale].every(validScale)))) throw Error('Invalid placement');
  return {position,rotation,scale};
}

/** Parts are mesh checkpoints with optional view paths and a source clay checkpoint. */
export async function publishUnifiedPartsToGraph(projectPath, {parts,wholeViews,placements,targetHeight,assertCurrent,...scope}) {
  if (!Array.isArray(parts) || !parts.length || parts.length > 64) throw Error('Expected 1–64 parts');
  return updateProject(projectPath,{...scope,assertCurrent,reuseDocuments:true},async (project,add,allocate) => {
    const graph = project.nodeGraph;
    const upsert = (type,partId,defaults) => {
      let node = graph.nodes.find(n => n.type === type && n.data?.unifiedPartId === partId);
      if (!node) {
        node = createNode(type,undefined,undefined,defaults);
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
      if (node.type === 'part_views') node.params.viewCount = views.top && views.bottom ? 6 : 4;
      node.data.views = views;
      node.data.confirmed = true;
      node.data.completedStamp = nodeInputStamp(graph,node.id);
    };
    if (wholeViews && Object.keys(wholeViews).length) {
      const viewCount = wholeViews.top && wholeViews.bottom ? 6
        : GRAPH_VIEWS_5.every(k => wholeViews[k]) ? 5
        : wholeViews.side ? 3 : 4;
      const guide = upsert('balance_views','',{viewCount});
      guide.params.viewCount = viewCount;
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
        const candidate = {...mesh,id:allocate(meshStage,partId,source.id||mesh.sha256),name,partId,stage:meshStage,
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
