import {randomUUID} from 'node:crypto';
import {open, readFile, realpath, rename, rm, stat} from 'node:fs/promises';
import path from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {checkFBX, inspectImage, sha256, unzip, validateProject, zipStoreBytes} from '../public/mgem-project.mjs';
import {createNode, registerGraphDocument} from '../public/node-graph.mjs';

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
      const doc = await registerGraphDocument(project, additions, filename, bytes, `agent-${kind}`);
      if (kind === 'mesh') doc.fbxVersion = checkFBX(bytes);
      if (kind === 'preview' || kind === 'texture') Object.assign(doc, await inspectImage(bytes));
      if (kind === 'texture' && filename !== doc.filename) throw Error(`Unsupported texture filename: ${filename}`);
      return doc;
    };
    const mesh = await add(fbxPath, 'mesh');
    const script = await add(scriptPath, 'script');
    const previewImage = previewPath ? await add(previewPath, 'preview') : null;
    const reviewImages = [];
    for (const review of reviewPaths) reviewImages.push(await add(review, 'preview'));
    const resources = [];
    for (const texture of texturePaths) {
      const name = path.basename(texture).toLowerCase();
      if (resources.some(r => r.filename.toLowerCase() === name)) throw Error(`Duplicate texture filename: ${name}`);
      resources.push(await add(texture, 'texture'));
    }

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
    return {id, stage, nodeId: node.id, candidateId: candidate.id, version, score};
  } finally {
    await lock.close();
    await rm(lockPath, {force: true});
  }
}
