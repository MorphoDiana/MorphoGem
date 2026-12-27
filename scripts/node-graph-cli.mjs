#!/usr/bin/env node
/**
 * MorphoGem Clean-Room Node-Graph CLI
 *
 * Commands:
 *   node scripts/node-graph-cli.mjs export-inputs <project.mgem> <outDir>
 *   node scripts/node-graph-cli.mjs register-views <config.json> <output.mgem>
 *   node scripts/node-graph-cli.mjs register-designs <config.json> <output.mgem>
 *   node scripts/node-graph-cli.mjs register-meshes <config.json> <output.mgem>
 *   node scripts/node-graph-cli.mjs register-live2d <config.json> <project.mgem>
 */
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {unpackProject, packProject, checkFBX, inspectImage} from '../public/mgem-project.mjs';
import {
  GRAPH_VIEWS_6,
  GRAPH_VIEWS_4,
  GRAPH_VIEWS_3,
  BLENDER_MODEL_STAGES,
  shouldUseClayAssemblyStage,
  confirmClayAssemblyAndAdvanceToColoring,
  connectedClayAssemblyParts,
  effectiveThresholdForStage,
  scorerAllStagesPassed,
  scorerPassed,
  resolvePartBlueprint,
  viewsAuditPassed,
  getViewKeysForNode,
  computeViewsSignature,
  ensureNodeGraph,
  ensureGraphProportionSpec,
  getNode,
  isMeshNodeType,
  isDirectMeshProducerType,
  isUpstreamWholeViewsNode,
  resolveUpstreamViewsNode,
  resolveUpstreamBalanceViewsNode,
  resolveUpstreamMeshNode,
  resolveDownstreamScorerNode,
  resolveGraphHeadBodyRatio,
  resolveNumericHeadBodyRatio,
  normalizeNormalizedBbox,
  normalizeGuideBboxes,
  syncAutoSplitDownstreamBranches,
  incomingEdges,
  outgoingEdges,
  nodeInputStamp,
  defaultPlacementForPartName,
  defaultHeightForPartName,
  registerGraphDocument,
  pruneUnusedGraphDocuments,
} from '../public/node-graph.mjs';
import {
  findBlender,
  productionTempRoot,
  runVisionScript,
  atomicWrite,
  generatePreviewGlbFromBuffer,
  PREVIEW_PROXY_MIN_BYTES,
} from '../server/server-blender.mjs';
import {
  generateRatioRulerGuide,
  generateMaskOverlayGuide,
  generateBboxLocatorAndCrop,
  generateSplitAuditBoard,
  generateViewsAuditBoardAndMetrics,
} from './mask-and-ratio-guides.mjs';

async function measureFbxNormalization(fbxPath, targetHeight) {
  if (process.env.MORPHOGEM_NO_BLENDER === '1') {
    return {scale: 1, offset: [0, 0, 0], height: targetHeight, autoFit: true};
  }
  const blender = await findBlender();
  if (!blender) {
    // Graceful fallback when Blender has not been configured yet;
    // the Three.js 3D viewport auto-fits raw FBX geometry when `autoFit` is true.
    return {scale: 1, offset: [0, 0, 0], height: targetHeight, autoFit: true};
  }
  const tmp = await fs.mkdtemp(path.join(productionTempRoot(), 'ng-measure-'));
  try {
    const outJson = path.join(tmp, 'norm.json');
    const py = `
import bpy, json, sys
import numpy as np
fbx_path, target_h, out_path = sys.argv[sys.argv.index('--') + 1:]
target_h = float(target_h)
bpy.ops.object.select_all(action='SELECT')
bpy.ops.object.delete(use_global=False)
bpy.ops.import_scene.fbx(filepath=fbx_path, use_image_search=False, use_anim=False)
bpy.context.view_layer.update()
meshes = [o for o in bpy.data.objects if o.type == 'MESH']
if not meshes:
    raise RuntimeError('No mesh in FBX')
mins = []
maxs = []
for o in meshes:
    n = len(o.data.vertices)
    mw = np.array(o.matrix_world, dtype=np.float64)
    rot = mw[:3, :3]
    trans = mw[:3, 3]
    if n > 0:
        buf = np.empty(n * 3, dtype=np.float32)
        o.data.vertices.foreach_get('co', buf)
        pts = buf.reshape((n, 3)).astype(np.float64) @ rot.T + trans
    else:
        pts = np.array([list(c) for c in o.bound_box], dtype=np.float64) @ rot.T + trans
    # Blender (x, y, z) -> Three.js Y-up (x, z, -y)
    tx = pts[:, 0]
    ty = pts[:, 2]
    tz = -pts[:, 1]
    mins.append((float(tx.min()), float(ty.min()), float(tz.min())))
    maxs.append((float(tx.max()), float(ty.max()), float(tz.max())))
min_x = min(m[0] for m in mins); max_x = max(m[0] for m in maxs)
min_y = min(m[1] for m in mins); max_y = max(m[1] for m in maxs)
min_z = min(m[2] for m in mins); max_z = max(m[2] for m in maxs)
size_y = max_y - min_y
if size_y < 1e-8:
    raise RuntimeError('Zero height mesh')
cx = (min_x + max_x) / 2.0
cy = (min_y + max_y) / 2.0
cz = (min_z + max_z) / 2.0
scale = target_h / size_y
norm = {'scale': scale, 'offset': [-cx * scale, -cy * scale, -cz * scale], 'height': target_h}
with open(out_path, 'w', encoding='utf-8') as fh:
    json.dump(norm, fh)
`;
    const pyFile = path.join(tmp, 'measure_ng.py');
    await fs.writeFile(pyFile, py, 'utf8');
    await new Promise((resolve, reject) => {
      const child = spawn(
        blender,
        [
          '--background',
          '--factory-startup',
          '--disable-autoexec',
          '--python-exit-code', '1',
          '--python', pyFile,
          '--', path.resolve(fbxPath), String(targetHeight), outJson,
        ],
        {
          windowsHide: true,
          shell: false,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: {...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8'},
        }
      );
      let log = '';
      child.stdout.on('data', d => { log = (log + d).slice(-3000); });
      child.stderr.on('data', d => { log = (log + d).slice(-3000); });
      child.on('error', reject);
      child.on('close', code => (code === 0 ? resolve() : reject(Error(log || `Blender measure failed (${code})`))));
    });
    return JSON.parse(await fs.readFile(outJson, 'utf8'));
  } finally {
    await fs.rm(tmp, {recursive: true, force: true}).catch(() => {});
  }
}

const CLI_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export async function registerMeshCandidatesIntoNode(p, files, nodeId, specs, {replace = true, waitPreviewGlb = true} = {}) {
  const g = ensureNodeGraph(p);
  const rawNode = getNode(g, nodeId);
  const node = rawNode && rawNode.type === 'model_scorer' ? resolveUpstreamMeshNode(g, nodeId) : rawNode;
  if (!node || !isDirectMeshProducerType(node.type)) throw Error(`3D mesh node not found: ${nodeId}`);

  const pvNode = resolveUpstreamViewsNode(g, node.id);
  const partName = pvNode?.params?.partName || node.params?.title || 'Part';
  const ratioNum = resolveNumericHeadBodyRatio(pvNode?.params?.headBodyRatio, pvNode?.params?.customHeadBodyRatio)
    || resolveGraphHeadBodyRatio(g);
  const totalCharHeight = Number(p.targetHeight) || 1.7;
  const targetH = defaultHeightForPartName(partName, ratioNum, totalCharHeight);

  if (replace) node.data.candidates = [];

  for (const spec of specs) {
    const fbxAbs = path.resolve(spec.fbx);
    const fbxBytes = new Uint8Array(await fs.readFile(fbxAbs));
    checkFBX(fbxBytes);
    const norm = await measureFbxNormalization(fbxAbs, targetH);
    const doc = await registerGraphDocument(p, files, path.basename(fbxAbs), fbxBytes, `mesh-${node.id}`);
    const resDocs = [];
    const rawResForPreview = [];
    for (const rPath of spec.resources || []) {
      const rAbs = path.resolve(rPath);
      const rBytes = new Uint8Array(await fs.readFile(rAbs));
      const rDoc = await registerGraphDocument(p, files, path.basename(rAbs), rBytes, `tex-${node.id}`);
      resDocs.push(rDoc);
      rawResForPreview.push({name: path.basename(rAbs), data: rBytes});
    }
    if (fbxBytes.byteLength >= PREVIEW_PROXY_MIN_BYTES) {
      const previewJob = generatePreviewGlbFromBuffer(doc.sha256, fbxBytes, rawResForPreview).catch(() => {});
      if (waitPreviewGlb) await previewJob;
    }
    const cand = {
      id: `cand_${crypto.randomUUID().slice(0, 8)}`,
      name: spec.name || path.basename(fbxAbs),
      path: doc.path,
      sha256: doc.sha256,
      resources: resDocs,
      normalization: norm,
      ...(spec.modelId ? {tripoModelId: spec.modelId} : {}),
    };
    node.data.candidates.push(cand);
  }

  if (node.data.candidates.length) {
    node.data.selectedId = node.data.candidates[0].id;
    node.data.completedStamp = nodeInputStamp(g, node.id);
    p.placements ??= {};
    p.placements[node.id] ??= {
      position: defaultPlacementForPartName(partName, 0, ratioNum, totalCharHeight),
      rotation: [0, 0, 0],
      scale: 1,
    };
  }
}

export async function applyAutoSplitRegistration(p, files, items = [], baseDir = process.cwd()) {
  const g = ensureNodeGraph(p);
  const results = [];
  for (const item of items || []) {
    const node = getNode(g, item.nodeId);
    if (!node || node.type !== 'auto_split') {
      throw Error(`auto_split node not found: ${item.nodeId}`);
    }
    const rawParts = Array.isArray(item.bomParts) ? item.bomParts : [];
    const normalized = [];
    for (let i = 0; i < rawParts.length; i++) {
      const bp = rawParts[i] || {};
      const partId = String(bp.partId || `part_${i + 1}`).trim().replace(/[^a-zA-Z0-9_\-]/g, '_') || `part_${i + 1}`;
      const entry = {
        partId,
        partName: String(bp.partName || `拆分部件 ${i + 1}`).trim().slice(0, 60),
        surfaceType: ['general', 'hard_surface', 'organic'].includes(bp.surfaceType) ? bp.surfaceType : 'general',
        symmetryX: Boolean(bp.symmetryX),
        viewCount: Number(bp.viewCount) === 4 ? 4 : 6,
        mountBase: String(bp.mountBase || '').trim().slice(0, 240),
        sourceBbox: normalizeNormalizedBbox(bp.sourceBbox),
        guideBboxes: normalizeGuideBboxes(bp.guideBboxes),
        splitHint: String(bp.splitHint || '').trim().slice(0, 400),
      };
      if (bp.cropImage) {
        const imgAbs = path.resolve(baseDir, bp.cropImage);
        const imgBytes = new Uint8Array(await fs.readFile(imgAbs));
        const info = await inspectImage(imgBytes, path.extname(imgAbs).slice(1) || 'png');
        const doc = await registerGraphDocument(p, files, path.basename(imgAbs), imgBytes, `${node.id}-crop-${partId}`);
        entry.cropImage = {...doc, mime: info.mime, width: info.width, height: info.height};
      }
      normalized.push(entry);
    }
    node.data.bomParts = normalized;
    node.data.summaryNote = String(item.summaryNote || '').trim().slice(0, 400);
    node.data.completedStamp = nodeInputStamp(g, node.id);

    let spawnInfo = {created: [], updated: [], branches: node.data.spawnedBranches || []};
    const shouldSpawn = item.autoSpawn !== undefined ? Boolean(item.autoSpawn) : (node.params?.autoSpawnNodes !== false);
    if (shouldSpawn && normalized.length > 0) {
      spawnInfo = syncAutoSplitDownstreamBranches(g, node.id);
    }
    results.push({
      nodeId: node.id,
      bomCount: normalized.length,
      createdNodeCount: spawnInfo.created.length,
      updatedBranchCount: spawnInfo.updated.length,
      branches: spawnInfo.branches,
    });
  }
  return results;
}

async function readFileBytesIfExists(fp) {
  try {
    const st = await fs.stat(fp);
    if (!st.isFile()) return null;
    return new Uint8Array(await fs.readFile(fp));
  } catch {
    return null;
  }
}

async function readJsonFileIfExists(fp) {
  const bytes = await readFileBytesIfExists(fp);
  if (!bytes) return null;
  try {
    return {bytes, data: JSON.parse(Buffer.from(bytes).toString('utf8'))};
  } catch {
    return {bytes, data: null};
  }
}

async function listMatchingFiles(dirPath, regex) {
  try {
    const entries = await fs.readdir(dirPath, {withFileTypes: true});
    return entries
      .filter(e => e.isFile() && regex.test(e.name))
      .map(e => e.name)
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

export async function registerLive2DDirectoryIntoGraph(
  p,
  files,
  {layersNodeId = '', rigNodeId = '', characterDir, audit = null} = {}
) {
  if (!characterDir) throw Error('register-live2d requires characterDir');
  const charDir = path.resolve(characterDir);
  const g = ensureNodeGraph(p);

  let layersNode = layersNodeId ? getNode(g, layersNodeId) : null;
  if (layersNode && layersNode.type !== 'live2d_layers') layersNode = null;
  let rigNode = rigNodeId ? getNode(g, rigNodeId) : null;
  if (rigNode && rigNode.type !== 'live2d_rig') rigNode = null;

  if (!layersNode && rigNode) {
    const inEdge = incomingEdges(g, rigNode.id, 'layers2d')[0];
    const up = inEdge ? getNode(g, inEdge.fromNode) : null;
    if (up?.type === 'live2d_layers') layersNode = up;
  }
  if (!rigNode && layersNode) {
    const outEdge = outgoingEdges(g, layersNode.id, 'layers2d')[0];
    const dn = outEdge ? getNode(g, outEdge.toNode) : null;
    if (dn?.type === 'live2d_rig') rigNode = dn;
  }
  if (!layersNode) layersNode = g.nodes.find(n => n.type === 'live2d_layers') || null;
  if (!rigNode) rigNode = g.nodes.find(n => n.type === 'live2d_rig') || null;
  if (!layersNode && !rigNode) {
    throw Error('No live2d_layers or live2d_rig node found in project nodeGraph.');
  }

  const tagPrefix = layersNode?.id || rigNode?.id || 'live2d';
  const rigRes = await readJsonFileIfExists(path.join(charDir, 'rig.json'));
  const manifestRes = await readJsonFileIfExists(path.join(charDir, 'manifest.json'));
  const auditRes = await readJsonFileIfExists(path.join(charDir, 'audit.json'));
  const alignRes =
    (await readJsonFileIfExists(path.join(charDir, 'align_report.json'))) ||
    (await readJsonFileIfExists(path.join(charDir, 'generated', 'align_report.json')));

  // 1. Optional master neutral image
  let masterImageDoc = null;
  const masterCandidates = [
    path.join(charDir, 'generated', 'base_neutral.png'),
    path.join(charDir, 'base_neutral.png'),
    path.join(charDir, 'generated', 'master.png'),
  ];
  for (const cand of masterCandidates) {
    const bytes = await readFileBytesIfExists(cand);
    if (bytes) {
      const info = await inspectImage(bytes, 'png');
      const doc = await registerGraphDocument(p, files, path.basename(cand), bytes, `l2d-master-${tagPrefix}`);
      masterImageDoc = {...doc, mime: info.mime, width: info.width, height: info.height};
      break;
    }
  }

  // 2. Layers PNGs (prefer rig.json layer definitions, then include any extra layers/*.png)
  const layersDir = path.join(charDir, 'layers');
  const registeredLayers = [];
  const seenFiles = new Set();
  const rigLayers = Array.isArray(rigRes?.data?.layers) ? rigRes.data.layers : [];

  const resolveLayerFile = async rawLayer => {
    const relCandidates = [
      rawLayer?.src,
      rawLayer?.file,
      rawLayer?.image,
      rawLayer?.path,
      rawLayer?.filename ? path.join('layers', path.basename(rawLayer.filename)) : null,
      rawLayer?.id ? path.join('layers', `${rawLayer.id}.png`) : null,
      rawLayer?.cubismId ? path.join('layers', `${rawLayer.cubismId}.png`) : null,
    ].filter(Boolean);
    for (const rel of relCandidates) {
      const abs1 = path.resolve(charDir, String(rel));
      if (abs1.startsWith(charDir + path.sep)) {
        const b1 = await readFileBytesIfExists(abs1);
        if (b1) return {absPath: abs1, bytes: b1};
      }
      const abs2 = path.join(layersDir, path.basename(String(rel)));
      const b2 = await readFileBytesIfExists(abs2);
      if (b2) return {absPath: abs2, bytes: b2};
    }
    return null;
  };

  for (let idx = 0; idx < rigLayers.length; idx++) {
    const raw = rigLayers[idx];
    const found = await resolveLayerFile(raw);
    if (!found) continue;
    const fname = path.basename(found.absPath);
    const stem = fname.replace(/\.[^.]+$/, '');
    seenFiles.add(fname.toLowerCase());
    const info = await inspectImage(found.bytes, 'png');
    const doc = await registerGraphDocument(p, files, fname, found.bytes, `l2d-layer-${tagPrefix}`);
    registeredLayers.push({
      id: raw.id || stem,
      cubismId: raw.cubismId || raw.id || stem,
      name: raw.name || raw.id || stem,
      group: raw.group || 'body',
      zIndex: Number.isFinite(raw.zIndex) ? raw.zIndex : idx,
      depth: Number.isFinite(raw.depth) ? raw.depth : 0,
      bbox: raw.bbox || null,
      pivot: raw.pivot || null,
      boneId: raw.boneId || null,
      clipTo: raw.clipTo || null,
      meshGrid: raw.meshGrid || null,
      defaultVisible: raw.defaultVisible !== undefined ? Boolean(raw.defaultVisible) : true,
      doc: {...doc, mime: info.mime, width: info.width, height: info.height},
    });
  }

  const diskLayerPngs = await listMatchingFiles(layersDir, /\.png$/i);
  for (const fname of diskLayerPngs) {
    if (seenFiles.has(fname.toLowerCase())) continue;
    const absPath = path.join(layersDir, fname);
    const bytes = await readFileBytesIfExists(absPath);
    if (!bytes) continue;
    const stem = fname.replace(/\.[^.]+$/, '');
    const info = await inspectImage(bytes, 'png');
    const doc = await registerGraphDocument(p, files, fname, bytes, `l2d-layer-${tagPrefix}`);
    registeredLayers.push({
      id: stem,
      cubismId: stem,
      name: stem,
      group: 'body',
      zIndex: registeredLayers.length,
      depth: 0,
      bbox: null,
      pivot: null,
      boneId: null,
      clipTo: null,
      meshGrid: null,
      defaultVisible: true,
      doc: {...doc, mime: info.mime, width: info.width, height: info.height},
    });
  }

  // 3. Optional multiview/head_morph.json & multiview/*.png
  const mvDir = path.join(charDir, 'multiview');
  const headMorphRes = await readJsonFileIfExists(path.join(mvDir, 'head_morph.json'));
  let headMorphDoc = null;
  if (headMorphRes) {
    const doc = await registerGraphDocument(p, files, 'head_morph.json', headMorphRes.bytes, `l2d-morph-${rigNode?.id || tagPrefix}`);
    headMorphDoc = {...doc, mime: 'application/json'};
  }
  const mvPngs = await listMatchingFiles(mvDir, /\.png$/i);
  const mvViews = {};
  for (const fname of mvPngs) {
    const bytes = await readFileBytesIfExists(path.join(mvDir, fname));
    if (!bytes) continue;
    const stem = fname.replace(/\.[^.]+$/, '');
    const info = await inspectImage(bytes, 'png');
    const doc = await registerGraphDocument(p, files, fname, bytes, `l2d-mv-${tagPrefix}`);
    mvViews[stem] = {...doc, mime: info.mime, width: info.width, height: info.height};
  }
  const multiViewData = Object.keys(mvViews).length > 0 ? {views: mvViews} : null;

  // 4. Optional lighting/*.png & lighting/lighting.json
  const ltDir = path.join(charDir, 'lighting');
  const ltPngs = await listMatchingFiles(ltDir, /\.png$/i);
  const ltMaps = {};
  let normalDoc = null;
  let depthDoc = null;
  for (const fname of ltPngs) {
    const bytes = await readFileBytesIfExists(path.join(ltDir, fname));
    if (!bytes) continue;
    const stem = fname.replace(/\.[^.]+$/, '');
    const info = await inspectImage(bytes, 'png');
    const doc = await registerGraphDocument(p, files, fname, bytes, `l2d-light-${tagPrefix}`);
    const fullDoc = {...doc, mime: info.mime, width: info.width, height: info.height};
    ltMaps[stem] = fullDoc;
    if (/normal/i.test(stem) && !normalDoc) normalDoc = fullDoc;
    if (/depth/i.test(stem) && !depthDoc) depthDoc = fullDoc;
  }
  const ltJsonRes = await readJsonFileIfExists(path.join(ltDir, 'lighting.json'));
  const lightingData = Object.keys(ltMaps).length > 0
    ? {
        maps: ltMaps,
        ...(normalDoc ? {normalDoc} : {}),
        ...(depthDoc ? {depthDoc} : {}),
        ...(ltJsonRes?.data ? {config: ltJsonRes.data} : {}),
      }
    : null;

  // 5. Register rig.json & manifest.json
  let rigDoc = null;
  if (rigRes) {
    const doc = await registerGraphDocument(p, files, 'rig.json', rigRes.bytes, `l2d-rig-${rigNode?.id || tagPrefix}`);
    rigDoc = {...doc, mime: 'application/json'};
  }
  let manifestDoc = null;
  if (manifestRes) {
    const doc = await registerGraphDocument(p, files, 'manifest.json', manifestRes.bytes, `l2d-manifest-${rigNode?.id || tagPrefix}`);
    manifestDoc = {...doc, mime: 'application/json'};
  }

  // 6. Populate live2d_layers & live2d_rig nodes
  if (layersNode) {
    layersNode.data ??= {};
    if (masterImageDoc) layersNode.data.masterImage = masterImageDoc;
    layersNode.data.layers = registeredLayers;
    layersNode.data.multiView = multiViewData;
    layersNode.data.lighting = lightingData;
    layersNode.data.alignReport =
      alignRes?.data ||
      manifestRes?.data?.alignReport ||
      manifestRes?.data?.alignment ||
      layersNode.data.alignReport ||
      null;
    if (registeredLayers.length > 0) {
      layersNode.data.completedStamp = nodeInputStamp(g, layersNode.id);
    }
  }

  const resolvedAudit =
    audit ||
    manifestRes?.data?.cubismAudit ||
    manifestRes?.data?.audit ||
    auditRes?.data ||
    (Number.isFinite(manifestRes?.data?.score) ? manifestRes.data : null);

  if (rigNode) {
    rigNode.data ??= {};
    if (rigDoc) rigNode.data.rigDoc = rigDoc;
    rigNode.data.headMorphDoc = headMorphDoc;
    if (manifestDoc) rigNode.data.manifestDoc = manifestDoc;
    if (resolvedAudit) rigNode.data.audit = resolvedAudit;
    rigNode.data.runtimeStatus = '';
    if (rigDoc) {
      rigNode.data.completedStamp = nodeInputStamp(g, rigNode.id);
    }
  }

  return {
    layersNodeId: layersNode?.id || null,
    rigNodeId: rigNode?.id || null,
    layerCount: registeredLayers.length,
    multiViewCount: Object.keys(mvViews).length,
    lightingCount: Object.keys(ltMaps).length,
    hasRig: Boolean(rigDoc),
    hasHeadMorph: Boolean(headMorphDoc),
    hasManifest: Boolean(manifestDoc),
    auditScore: rigNode?.data?.audit?.score ?? null,
  };
}

// A fresh evaluation invalidates dependent approvals, not their historical scores.
export function invalidateStageCompletion(modelNode, stage) {
  const completed = modelNode.data.completedStages ??= {};
  for (const key of BLENDER_MODEL_STAGES.slice(BLENDER_MODEL_STAGES.indexOf(stage))) {
    completed[key] = false;
  }
}

// Manual local scoring can advance immediately. A combined run waits for its visual verdict.
export function advanceApprovedStage(g, modelNode, scorerNode, stage) {
  if (!scorerPassed(scorerNode, g)) return;
  modelNode.data.completedStages[stage] = true;
  if (stage === 'material') {
    scorerNode.data.allStagesPassed = scorerAllStagesPassed(scorerNode, g);
  } else if (scorerNode.params?.autoAdvanceStage !== false && modelNode.params.stage === stage) {
    modelNode.params.stage = stage === 'clay' && shouldUseClayAssemblyStage(g, modelNode)
      ? 'clay_assembly' : stage === 'coloring' ? 'material' : 'coloring';
  }
  modelNode.data.completedStamp = nodeInputStamp(g, modelNode.id);
}

export async function applyBlenderStageRegistration(p, files, items = [], baseDir = process.cwd(), {waitPreviewGlb = false} = {}) {
  const g = ensureNodeGraph(p);
  const summaries = [];
  for (const item of items || []) {
    const rawTarget = getNode(g, item.nodeId);
    const modelNode = rawTarget?.type === 'model_scorer'
      ? resolveUpstreamMeshNode(g, rawTarget.id)
      : rawTarget;
    if (!modelNode || modelNode.type !== 'blender_model') {
      throw Error(`blender_model node not found: ${item.nodeId}`);
    }
    const scorerNode = item.scorerNodeId
      ? getNode(g, item.scorerNodeId)
      : rawTarget?.type === 'model_scorer'
        ? rawTarget
        : resolveDownstreamScorerNode(g, modelNode.id);

    const stage = BLENDER_MODEL_STAGES.includes(item.stage)
      ? item.stage
      : (BLENDER_MODEL_STAGES.includes(modelNode.params?.stage) ? modelNode.params.stage : 'clay');
    modelNode.params.stage = stage;

    if (item.fbx) {
      const fbxAbs = path.resolve(baseDir, item.fbx);
      const resPaths = (item.resources || []).map(r => path.resolve(baseDir, r));
      await registerMeshCandidatesIntoNode(
        p,
        files,
        modelNode.id,
        [{
          fbx: fbxAbs,
          name: item.candidateName || `${stage}_${path.basename(fbxAbs)}`,
          resources: resPaths,
        }],
        {replace: true, waitPreviewGlb}
      );
    }
    if (typeof item.builderScript === 'string' && item.builderScript.trim()) {
      modelNode.data.builderScript = item.builderScript.slice(0, 64000);
    }
    modelNode.data.completedStages ??= {clay: false, clay_assembly: false, coloring: false, material: false};
    modelNode.data.stageScores ??= {clay: null, clay_assembly: null, coloring: null, material: null};
    modelNode.data.stageHistory ??= {clay: null, clay_assembly: null, coloring: null, material: null};

    let stagePassed = false;
    let advancedToStage = stage;
    let thresholdUsed = scorerNode ? effectiveThresholdForStage(scorerNode, stage) : 88;
    let scoreValue = null;

    if (item.scoreReport && typeof item.scoreReport === 'object') {
      const sr = item.scoreReport;
      scoreValue = Number.isFinite(sr.score) && sr.score >= 0 && sr.score <= 100
        ? Math.round(sr.score * 10) / 10 : null;
      if (sr.passed !== undefined && typeof sr.passed !== 'boolean') {
        throw Error('scoreReport.passed must be a boolean');
      }
      const meetsThreshold = scoreValue !== null && scoreValue >= thresholdUsed;
      stagePassed = meetsThreshold && sr.passed !== false;
      invalidateStageCompletion(modelNode, stage);
      modelNode.data.stageScores[stage] = scoreValue;
      modelNode.data.completedStages[stage] = stagePassed && sr.requireVisualAudit !== true;
      if (scorerNode && scorerNode.type === 'model_scorer') {

        let boardDoc = null;
        if (sr.boardPng) {
          const bAbs = path.resolve(baseDir, sr.boardPng);
          const bBytes = new Uint8Array(await fs.readFile(bAbs));
          const bInfo = await inspectImage(bBytes, path.extname(bAbs).slice(1) || 'png');
          const doc = await registerGraphDocument(p, files, path.basename(bAbs), bBytes, `${scorerNode.id}-board-${stage}`);
          boardDoc = {...doc, mime: bInfo.mime, width: bInfo.width, height: bInfo.height};
        }

        const nextIter = (Number(scorerNode.data?.iteration) || 0) + 1;
        const histEntry = {
          iteration: nextIter,
          stage,
          score: scoreValue,
          threshold: thresholdUsed,
          passed: stagePassed,
          metrics: sr.metrics ? structuredClone(sr.metrics) : null,
          defectCount: Array.isArray(sr.defects) ? sr.defects.length : 0,
          surfaceDefectCount: Array.isArray(sr.surfaceDefects) ? sr.surfaceDefects.length : 0,
          boardImage: boardDoc,
          createdAt: new Date().toISOString(),
        };
        scorerNode.data.history = Array.isArray(scorerNode.data.history) ? scorerNode.data.history : [];
        scorerNode.data.history.push(histEntry);
        if (scorerNode.data.history.length > 24) {
          scorerNode.data.history = scorerNode.data.history.slice(-24);
        }
        scorerNode.data.iteration = nextIter;
        scorerNode.data.evaluatedStage = stage;
        scorerNode.data.currentScore = scoreValue;
        scorerNode.data.targetUsed = thresholdUsed;
        scorerNode.data.passed = stagePassed;
        scorerNode.data.quantRejected = meetsThreshold && sr.passed === false;
        scorerNode.data.aiAudit = null;
        scorerNode.data.auditRequired = sr.requireVisualAudit === true;
        scorerNode.data.allStagesPassed = false;
        scorerNode.data.metrics = sr.metrics ? structuredClone(sr.metrics) : null;
        scorerNode.data.defects = Array.isArray(sr.defects) ? structuredClone(sr.defects.slice(0, 12)) : [];
        scorerNode.data.surfaceDefects = Array.isArray(sr.surfaceDefects) ? structuredClone(sr.surfaceDefects.slice(0, 12)) : [];
        scorerNode.data.boardImage = boardDoc;
        scorerNode.data.completedStamp = nodeInputStamp(g, scorerNode.id);

        modelNode.data.stageHistory[stage] = {
          score: scoreValue,
          threshold: thresholdUsed,
          passed: stagePassed,
          updatedAt: histEntry.createdAt,
        };
        if (stagePassed && !scorerNode.data.auditRequired) {
          advanceApprovedStage(g, modelNode, scorerNode, stage);
          advancedToStage = modelNode.params.stage;
        }
      }
    } else if (item.fbx) {
      // A replacement mesh is not evidence that any stage has passed.
      invalidateStageCompletion(modelNode, stage);
      if (scorerNode?.type === 'model_scorer') scorerNode.data.allStagesPassed = false;
    }

    modelNode.data.completedStamp = nodeInputStamp(g, modelNode.id);
    summaries.push({
      modelNodeId: modelNode.id,
      scorerNodeId: scorerNode?.id || null,
      evaluatedStage: stage,
      nextStage: advancedToStage,
      score: scoreValue,
      threshold: thresholdUsed,
      passed: stagePassed,
      allStagesPassed: Boolean(scorerNode?.data?.allStagesPassed),
    });
  }
  return summaries;
}

export async function applyClayAssemblyRegistration(p, files, cfg = {}, baseDir = process.cwd(), {waitPreviewGlb = false} = {}) {
  const g = ensureNodeGraph(p);
  if (Number.isFinite(Number(cfg.targetHeight)) && Number(cfg.targetHeight) >= 0.1) {
    p.targetHeight = Number(cfg.targetHeight);
  }
  p.placements ??= {};
  const updatedPartIds = [];

  for (const part of cfg.parts || []) {
    const rawTarget = getNode(g, part.nodeId);
    const modelNode = rawTarget?.type === 'model_scorer' || rawTarget?.type === 'model_preview'
      ? resolveUpstreamMeshNode(g, rawTarget.id)
      : rawTarget;
    if (!modelNode || !isDirectMeshProducerType(modelNode.type)) {
      throw Error(`3D mesh node not found for clay assembly: ${part.nodeId}`);
    }
    if (part.fbx) {
      const fbxAbs = path.resolve(baseDir, part.fbx);
      const resPaths = (part.resources || []).map(r => path.resolve(baseDir, r));
      await registerMeshCandidatesIntoNode(
        p,
        files,
        modelNode.id,
        [{
          fbx: fbxAbs,
          name: part.candidateName || `clay_fit_${path.basename(fbxAbs)}`,
          resources: resPaths,
        }],
        {replace: true, waitPreviewGlb}
      );
    }
    const prevPl = p.placements[modelNode.id] || {position: [0, 0, 0.85], rotation: [0, 0, 0], scale: 1};
    const pos = Array.isArray(part.position) && part.position.length === 3
      ? part.position.map(v => Number(v) || 0)
      : prevPl.position;
    const rot = Array.isArray(part.rotation) && part.rotation.length === 3
      ? part.rotation.map(v => Number(v) || 0)
      : prevPl.rotation;
    const sc = Number.isFinite(Number(part.scale)) && Number(part.scale) > 0.005
      ? Number(part.scale)
      : prevPl.scale;
    p.placements[modelNode.id] = {position: pos, rotation: rot, scale: sc};
    updatedPartIds.push(modelNode.id);
  }

  const clayAsmNode = (cfg.clayAssemblyNodeId ? getNode(g, cfg.clayAssemblyNodeId) : null)
    || g.nodes.find(n => n.type === 'clay_assembly')
    || null;
  if (clayAsmNode) {
    clayAsmNode.data ??= {};
    if (typeof cfg.summaryNote === 'string') {
      clayAsmNode.data.summaryNote = cfg.summaryNote.trim().slice(0, 400);
    }
    if (cfg.previewPng) {
      const imgAbs = path.resolve(baseDir, cfg.previewPng);
      const imgBytes = new Uint8Array(await fs.readFile(imgAbs));
      const info = await inspectImage(imgBytes, path.extname(imgAbs).slice(1) || 'png');
      const doc = await registerGraphDocument(p, files, path.basename(imgAbs), imgBytes, `${clayAsmNode.id}-preview`);
      clayAsmNode.data.previewImage = {...doc, mime: info.mime, width: info.width, height: info.height};
    }
    clayAsmNode.data.runtimeStatus = '';
  }

  let advanced = {advancedCount: 0, advancedNodeIds: []};
  if (cfg.confirm !== false) {
    const ids = updatedPartIds.length ? updatedPartIds : (clayAsmNode ? [clayAsmNode.id] : null);
    advanced = confirmClayAssemblyAndAdvanceToColoring(g, ids);
  }

  return {
    clayAssemblyNodeId: clayAsmNode?.id || null,
    updatedPartIds,
    confirmed: cfg.confirm !== false,
    advancedToColoringIds: advanced.advancedNodeIds,
    targetHeight: p.targetHeight || null,
  };
}

export async function runScoreBlenderNode(projectPath, targetNodeId, workDir, outputMgemPath = '', {requireVisualAudit = false} = {}) {
  const srcKit = path.resolve(projectPath);
  const wDir = path.resolve(workDir);
  await fs.mkdir(wDir, {recursive: true});
  const origBytes = await fs.readFile(srcKit);
  const {project: p, files} = await unpackProject(origBytes);
  const g = ensureNodeGraph(p);

  const rawTarget = getNode(g, targetNodeId);
  if (!rawTarget) throw Error(`Target node not found: ${targetNodeId}`);
  const modelNode = rawTarget.type === 'model_scorer' ? resolveUpstreamMeshNode(g, rawTarget.id) : rawTarget;
  if (!modelNode || modelNode.type !== 'blender_model') {
    throw Error(`Could not resolve upstream blender_model for node: ${targetNodeId}`);
  }
  const scorerNode = rawTarget.type === 'model_scorer' ? rawTarget : resolveDownstreamScorerNode(g, modelNode.id);
  const pvNode = resolveUpstreamViewsNode(g, modelNode.id);
  if (!pvNode || !pvNode.data?.views) {
    throw Error(`Upstream part_views node with orthographic blueprints is missing for ${modelNode.id}`);
  }
  const cands = modelNode.data?.candidates || [];
  const selCand = cands.find(c => c.id === modelNode.data?.selectedId) || cands[0];
  if (!selCand?.path || !files.has(selCand.path)) {
    throw Error(`No 3D candidate FBX found on blender_model node ${modelNode.id}. Register or build a model first.`);
  }

  const stage = BLENDER_MODEL_STAGES.includes(modelNode.params?.stage) ? modelNode.params.stage : 'clay';
  const threshold = scorerNode ? effectiveThresholdForStage(scorerNode, stage) : 88;
  const partName = pvNode.params?.partName || modelNode.params?.title || modelNode.id;

  // Stage reference views & candidate FBX + textures into workDir
  const refDir = path.join(wDir, 'refs');
  const meshDir = path.join(wDir, 'mesh');
  const renderDir = path.join(wDir, `render_${stage}`);
  await Promise.all([
    fs.mkdir(refDir, {recursive: true}),
    fs.mkdir(meshDir, {recursive: true}),
    fs.mkdir(renderDir, {recursive: true}),
  ]);

  const refMap = {};
  const viewKeys = getViewKeysForNode(pvNode);
  for (const vk of viewKeys) {
    const doc = pvNode.data.views[vk];
    if (!doc?.path || !files.has(doc.path)) continue;
    const ext = path.extname(doc.path) || '.png';
    const dest = path.join(refDir, `ref_${vk}${ext}`);
    await fs.writeFile(dest, files.get(doc.path));
    refMap[vk] = dest;
  }
  const availViews = Object.keys(refMap);
  if (!availViews.length) throw Error('Upstream part_views has no unpacked view images.');

  const fbxName = path.basename(selCand.path);
  const fbxDest = path.join(meshDir, fbxName);
  const fbmDir = path.join(meshDir, `${path.parse(fbxName).name}.fbm`);
  await fs.writeFile(fbxDest, files.get(selCand.path));
  await fs.mkdir(fbmDir, {recursive: true});
  for (const res of selCand.resources || []) {
    if (res?.path && files.has(res.path)) {
      const resName = path.basename(res.path);
      const resBytes = files.get(res.path);
      await fs.writeFile(path.join(meshDir, resName), resBytes);
      await fs.writeFile(path.join(fbmDir, resName), resBytes);
    }
  }

  const blender = await findBlender();
  if (!blender) {
    throw Error('未检测到本机 Blender 可执行文件，请在右上角「⚙ 设置」中配置 blender.exe 后再执行三维渲染打分。');
  }

  // Step A: Render orthographic views for the active stage using Blender
  const lookdevScript = path.join(CLI_REPO_ROOT, 'atomic_blender_mcp', 'lookdev_pipeline.py');
  await new Promise((resolve, reject) => {
    const child = spawn(
      blender,
      [
        '--background', '--factory-startup', '--disable-autoexec', '--python-exit-code', '1',
        '--python', lookdevScript, '--',
        '--mode', 'render_stage',
        '--fbx', fbxDest,
        '--stage', stage,
        '--views', availViews.join(','),
        '--out_dir', renderDir,
        '--resolution', '512',
        '--samples', '20',
      ],
      {
        windowsHide: true,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8'},
      }
    );
    let log = '';
    child.stdout.on('data', d => { log = (log + d).slice(-4000); });
    child.stderr.on('data', d => { log = (log + d).slice(-4000); });
    child.on('error', reject);
    child.on('close', code => (code === 0 ? resolve() : reject(Error(log || `Blender stage render failed (${code})`))));
  });

  const manifest = JSON.parse(await fs.readFile(path.join(renderDir, 'blender_render_manifest.json'), 'utf8'));
  const refJsonPath = path.join(wDir, 'refs_map.json');
  const renJsonPath = path.join(wDir, 'renders_map.json');
  await fs.writeFile(refJsonPath, JSON.stringify(refMap, null, 2), 'utf8');
  await fs.writeFile(renJsonPath, JSON.stringify(manifest.rendered_views || {}, null, 2), 'utf8');

  // Step B: Score rendered views against reference blueprints via Python scorer
  const {stdout: scoreStdout} = await runVisionScript('score_stage_cli', [
    '--stage', stage,
    '--part-name', partName,
    '--target-score', String(threshold),
    '--ref-json', refJsonPath,
    '--render-json', renJsonPath,
    '--out-dir', renderDir,
  ]);

  const jsonLines = scoreStdout.trim().split(/\r?\n/).map(l => l.trim()).filter(l => l.startsWith('{'));
  const scoreJson = JSON.parse(jsonLines.pop() || scoreStdout.trim().split(/\r?\n/).pop());
  if (!scoreJson.board_path || !fsSync.existsSync(scoreJson.board_path)) {
    const fallbackBoard = path.join(renderDir, `${stage}_audit_board.png`);
    if (fsSync.existsSync(fallbackBoard)) {
      scoreJson.board_path = fallbackBoard;
    }
  }
  const regSummaries = await applyBlenderStageRegistration(
    p,
    files,
    [{
      nodeId: modelNode.id,
      scorerNodeId: scorerNode?.id || '',
      stage,
      scoreReport: {
        requireVisualAudit,
        score: scoreJson.score,
        passed: scoreJson.passed,
        metrics: scoreJson.metrics,
        defects: scoreJson.defects || [],
        surfaceDefects: scoreJson.surface_defects || [],
        boardPng: scoreJson.board_path || '',
      },
    }],
    wDir,
    {waitPreviewGlb: false}
  );

  pruneUnusedGraphDocuments(p, files);
  const packed = await packProject(p, files);
  if (outputMgemPath) {
    if (path.resolve(outputMgemPath) === srcKit && !(await fs.readFile(srcKit)).equals(origBytes)) {
      throw Error('Project changed during rendering; retry scoring / 渲染期间工程已更改，请重新打分');
    }
    await atomicWrite(path.resolve(outputMgemPath), Buffer.from(packed.bytes));
  }

  return {
    ok: true,
    ...scoreJson,
    passed: regSummaries[0].passed,
    registration: regSummaries[0] || null,
    packedBytes: packed.bytes,
  };
}

export async function exportInputsForProject(projectPath, outDirArg) {
  const kitBytes = await fs.readFile(path.resolve(projectPath));
  const {project: p, files} = await unpackProject(kitBytes);
  const g = ensureNodeGraph(p);
  const outDir = path.resolve(outDirArg);
  await fs.mkdir(outDir, {recursive: true});

  const exported = [];
  const savedByNodeId = new Map();
  const balViewsByNodeId = new Map();
  for (const n of g.nodes) {
    if (['source_image', 'mask_ref', 'style_ref', 'ratio_ref'].includes(n.type) && n.data?.image?.path) {
      const bytes = files.get(n.data.image.path);
      if (!bytes) continue;
      const ext = path.extname(n.data.image.path) || '.png';
      const outFile = path.join(outDir, `${n.id}${ext}`);
      await fs.writeFile(outFile, bytes);
      savedByNodeId.set(n.id, outFile);
      exported.push({
        nodeId: n.id,
        type: n.type,
        filename: n.data.image.filename,
        note: n.params?.note || '',
        savedPath: outFile,
      });
    }
    if (n.type === 'part_design') {
      let splitAuditBoardOut = null;
      if (n.data?.splitAudit?.boardImage?.path && files.has(n.data.splitAudit.boardImage.path)) {
        const bExt = path.extname(n.data.splitAudit.boardImage.path) || '.png';
        const outBoard = path.join(outDir, `${n.id}_latest_split_audit_board${bExt}`);
        await fs.writeFile(outBoard, files.get(n.data.splitAudit.boardImage.path));
        splitAuditBoardOut = outBoard;
      }
      if (n.data?.image?.path) {
        const bytes = files.get(n.data.image.path);
        if (bytes) {
          const ext = path.extname(n.data.image.path) || '.png';
          const outFile = path.join(outDir, `${n.id}${ext}`);
          const currentDesignFile = path.join(outDir, `${n.id}_current_design${ext}`);
          await fs.writeFile(outFile, bytes);
          await fs.writeFile(currentDesignFile, bytes);
          savedByNodeId.set(n.id, outFile);
          exported.push({
            nodeId: n.id,
            type: 'part_design',
            partName: n.params?.partName || '',
            surfaceType: n.params?.surfaceType || 'general',
            mountBase: n.params?.mountBase || '',
            selectedRevisionId: n.data?.selectedRevisionId || '',
            filename: n.data.image.filename,
            savedPath: outFile,
            currentDesignPath: currentDesignFile,
            latestSplitAuditBoardPath: splitAuditBoardOut,
          });
        }
      }
    }
    if (n.type === 'live2d_layers' && n.data?.masterImage?.path) {
      const bytes = files.get(n.data.masterImage.path);
      if (bytes) {
        const ext = path.extname(n.data.masterImage.path) || '.png';
        const outMasterFile = path.join(outDir, `${n.id}_master${ext}`);
        await fs.writeFile(outMasterFile, bytes);
        savedByNodeId.set(`${n.id}:master`, outMasterFile);
      }
    }
    if ((n.type === 'part_views' || n.type === 'part_design') && n.data?.maskImage?.path) {
      const bytes = files.get(n.data.maskImage.path);
      if (bytes) {
        const ext = path.extname(n.data.maskImage.path) || '.png';
        const outMaskFile = path.join(outDir, `${n.id}_mask${ext}`);
        await fs.writeFile(outMaskFile, bytes);
        savedByNodeId.set(`${n.id}:inline_mask`, outMaskFile);
        exported.push({
          nodeId: n.id,
          type: 'inline_part_mask',
          partName: n.params?.partName || '',
          filename: n.data.maskImage.filename,
          savedPath: outMaskFile,
        });
      }
    }
    if ((n.type === 'part_views' || n.type === 'balance_views') && n.data?.views) {
      const viewPaths = {};
      for (const vk of getViewKeysForNode(n)) {
        const vdoc = n.data.views[vk];
        if (!vdoc?.path) continue;
        const vbytes = files.get(vdoc.path);
        if (!vbytes) continue;
        const ext = path.extname(vdoc.path) || '.png';
        const outView = path.join(outDir, `${n.id}_${vk}${ext}`);
        await fs.writeFile(outView, vbytes);
        viewPaths[vk] = outView;
      }
      if (n.type === 'balance_views') {
        balViewsByNodeId.set(n.id, viewPaths);
      }
      let latestViewsBoardPath = null;
      if (n.data?.viewsAudit?.boardImage?.path && files.has(n.data.viewsAudit.boardImage.path)) {
        const vbExt = path.extname(n.data.viewsAudit.boardImage.path) || '.png';
        const outVb = path.join(outDir, `${n.id}_latest_views_audit_board${vbExt}`);
        await fs.writeFile(outVb, files.get(n.data.viewsAudit.boardImage.path));
        latestViewsBoardPath = outVb;
      }
      if (Object.keys(viewPaths).length) {
        exported.push({
          nodeId: n.id,
          type: n.type,
          partName: n.params?.partName || '',
          viewCount: getViewKeysForNode(n).length,
          confirmed: Boolean(n.data?.confirmed),
          enableViewsAudit: Boolean(n.params?.enableViewsAudit),
          viewsThreshold: Number(n.params?.viewsThreshold) || 85,
          isUpstreamWholeViews: n.type === 'balance_views' ? isUpstreamWholeViewsNode(g, n.id) : false,
          viewsAudit: n.data?.viewsAudit
            ? {
                score: n.data.viewsAudit.score ?? null,
                quantScore: n.data.viewsAudit.quantScore ?? null,
                passed: viewsAuditPassed(n, g),
                hasFatalMisalignment: Boolean(n.data.viewsAudit.hasFatalMisalignment),
                repairViews: n.data.viewsAudit.repairViews || [],
                summary: n.data.viewsAudit.summary || '',
                latestBoardPath: latestViewsBoardPath,
              }
            : null,
          views: viewPaths,
        });
      }
    }
    if (n.type === 'auto_split') {
      exported.push({
        nodeId: n.id,
        type: 'auto_split',
        splitStrategy: n.params?.splitStrategy || 'auto',
        maxParts: n.params?.maxParts || 6,
        defaultViews: n.params?.defaultViews || 6,
        targetScore: n.params?.targetScore || 88,
        bomParts: n.data?.bomParts || [],
      });
    }
    if (n.type === 'blender_model') {
      const cands = n.data?.candidates || [];
      const sel = cands.find(c => c.id === n.data?.selectedId) || cands[0] || null;
      let candFbxPath = null;
      if (sel?.path && files.has(sel.path)) {
        const outFbx = path.join(outDir, `${n.id}_current_${path.basename(sel.path)}`);
        await fs.writeFile(outFbx, files.get(sel.path));
        candFbxPath = outFbx;
      }
      const sc = resolveDownstreamScorerNode(g, n.id);
      exported.push({
        nodeId: n.id,
        type: 'blender_model',
        title: n.params?.title || '',
        stage: n.params?.stage || 'clay',
        completedStages: n.data?.completedStages || {},
        stageScores: n.data?.stageScores || {},
        candidateFbxPath: candFbxPath,
        scorerNodeId: sc?.id || null,
        targetScore: sc ? effectiveThresholdForStage(sc, n.params?.stage || 'clay') : 88,
        previousDefects: sc?.data?.defects || [],
        previousSurfaceDefects: sc?.data?.surfaceDefects || [],
      });
    }
    if (n.type === 'clay_assembly') {
      const parts = connectedClayAssemblyParts(g, n.id);
      exported.push({
        nodeId: n.id,
        type: 'clay_assembly',
        title: n.params?.title || '',
        confirmed: Boolean(n.data?.confirmed),
        checkClipping: n.params?.checkClipping !== false,
        assemblyNote: n.params?.assemblyNote || '',
        targetHeight: Number(p.targetHeight) || 1.65,
        parts: parts.map(pt => ({
          nodeId: pt.meshNodeId,
          partLabel: pt.partLabel,
          hasClayMesh: pt.hasClayMesh,
          stage: pt.stage,
          placement: p.placements?.[pt.meshNodeId] || null,
        })),
      });
    }
  }

  // Generate Mask Highlight Overlays (`<partNodeId>_mask_overlay.png`) for all masked part_design & part_views nodes
  const maskGuides = [];
  for (const n of g.nodes) {
    if (n.type !== 'part_views' && n.type !== 'part_design') continue;
    const inEdges = incomingEdges(g, n.id);
    const srcEdge = inEdges.find(e => e.toPort === 'source');
    const mskEdge = inEdges.find(e => e.toPort === 'mask');
    const srcPath = srcEdge ? savedByNodeId.get(srcEdge.fromNode) : null;
    const mskPath = mskEdge
      ? savedByNodeId.get(mskEdge.fromNode)
      : savedByNodeId.get(`${n.id}:inline_mask`);
    if (srcPath && mskPath) {
      const overlayPath = path.join(outDir, `${n.id}_mask_overlay.png`);
      const built = await generateMaskOverlayGuide({
        sourcePath: srcPath,
        maskPath: mskPath,
        mode: n.params?.maskMode || 'auto',
        colorHex: n.params?.maskColor || '#ff3b30',
        outPath: overlayPath,
      });
      maskGuides.push({
        nodeId: n.id,
        partName: n.params?.partName || '',
        maskMode: n.params?.maskMode || 'auto',
        maskColor: n.params?.maskColor || '#ff3b30',
        maskPath: mskPath,
        overlayPath: built || null,
      });
    }
  }

  // Generate WYSIWYG Orthographic Body Proportion Ruler PNG when parametric proportion lock is enabled
  const propSpec = ensureGraphProportionSpec(g);
  const globalRatio = resolveGraphHeadBodyRatio(g);
  let proportionRulerPath = null;
  if (globalRatio) {
    const rulerOut = path.join(outDir, `proportion_ruler_${globalRatio}H.png`);
    proportionRulerPath = await generateRatioRulerGuide({
      spec: propSpec.enabled ? propSpec : null,
      ratio: globalRatio,
      size: 1024,
      pose: propSpec.pose || 't',
      outPath: rulerOut,
    });
  }

  // Generate BBox Locator & High-Res Crop guides (`<pdId>_source_locator.png`, `<pdId>_source_crop.png`, `<pdId>_guide_<v>_crop.png`)
  const splitGuides = [];
  const primarySourceNode = g.nodes.find(x => x.type === 'source_image' && savedByNodeId.has(x.id)) || null;
  for (const n of g.nodes) {
    if (n.type !== 'part_design') continue;
    const srcEdge = incomingEdges(g, n.id, 'source')[0];
    const directSrc = srcEdge ? getNode(g, srcEdge.fromNode) : null;
    const srcPath = (directSrc?.type === 'part_design' && savedByNodeId.get(directSrc.id))
      || (directSrc?.type === 'source_image' && savedByNodeId.get(directSrc.id))
      || (primarySourceNode ? savedByNodeId.get(primarySourceNode.id) : null)
      || null;
    const balNode = resolveUpstreamBalanceViewsNode(g, n.id);
    const balPaths = balNode ? balViewsByNodeId.get(balNode.id) : null;

    const entry = {
      nodeId: n.id,
      partId: n.params?.partId || '',
      partName: n.params?.partName || '',
      mountBase: n.params?.mountBase || '',
      sourceLocatorPath: null,
      sourceCropPath: null,
      guideCrops: {},
      guideLocators: {},
    };

    if (n.params?.sourceBbox && srcPath) {
      const generated = await generateBboxLocatorAndCrop({
        sourcePath: srcPath,
        bbox: n.params.sourceBbox,
        outCropPath: path.join(outDir, `${n.id}_source_crop.png`),
        outLocatorPath: path.join(outDir, `${n.id}_source_locator.png`),
        label: n.params?.partId || n.id,
        size: n.params?.resolution === 2048 ? 1024 : 768,
      });
      entry.sourceLocatorPath = generated.locatorPath;
      entry.sourceCropPath = generated.cropPath;
    }

    if (n.params?.guideBboxes && balPaths) {
      for (const vk of Object.keys(n.params.guideBboxes)) {
        const gViewPath = balPaths[vk];
        const gBox = n.params.guideBboxes[vk];
        if (!gViewPath || !gBox) continue;
        const generated = await generateBboxLocatorAndCrop({
          sourcePath: gViewPath,
          bbox: gBox,
          outCropPath: path.join(outDir, `${n.id}_guide_${vk}_crop.png`),
          outLocatorPath: path.join(outDir, `${n.id}_guide_${vk}_locator.png`),
          label: `${n.params?.partId || n.id}:${vk}`,
          size: 768,
        });
        if (generated.cropPath) entry.guideCrops[vk] = generated.cropPath;
        if (generated.locatorPath) entry.guideLocators[vk] = generated.locatorPath;
      }
    }

    if (entry.sourceCropPath || Object.keys(entry.guideCrops).length > 0) {
      splitGuides.push(entry);
    }
  }

  // Resolve references after all inputs are exported, regardless of node order.
  const live2dNodes = g.nodes.filter(n => n.type === 'live2d_layers').map(n => {
    const src = incomingEdges(g, n.id, 'source')[0]?.fromNode;
    const style = incomingEdges(g, n.id, 'style')[0]?.fromNode;
    const rigOut = outgoingEdges(g, n.id, 'layers2d')[0];
    const rigNode = rigOut ? getNode(g, rigOut.toNode) : null;
    return {
      nodeId: n.id,
      rigNodeId: rigNode?.type === 'live2d_rig' ? rigNode.id : null,
      characterId: n.params?.characterId || 'my-character',
      morphology: n.params?.morphology || 'humanoid',
      canvasWidth: n.params?.canvasWidth || 1024,
      canvasHeight: n.params?.canvasHeight || 1024,
      expressions: Array.isArray(n.params?.expressions) ? n.params.expressions : [],
      enableMultiView: n.params?.enableMultiView !== false,
      enableLighting: Boolean(n.params?.enableLighting),
      promptHint: n.params?.promptHint || '',
      sourceNodeId: src || null,
      sourcePath: savedByNodeId.get(src) || savedByNodeId.get(`${n.id}:master`) || null,
      styleNodeId: style || null,
      stylePath: savedByNodeId.get(style) || null,
    };
  });
  return {
    projectId: p.id,
    projectName: p.name,
    live2dNodes,
    headBodyRatio: globalRatio,
    proportionSpec: propSpec.enabled ? propSpec : null,
    proportionRulerPath,
    maskGuides,
    splitGuides,
    inputs: exported,
  };
}

export async function prepareSplitAuditForNode(projectPath, partDesignId, workDirArg) {
  const srcKit = path.resolve(projectPath);
  const wDir = path.resolve(workDirArg);
  await fs.mkdir(wDir, {recursive: true});

  const {project: p, files} = await unpackProject(await fs.readFile(srcKit));
  const g = ensureNodeGraph(p);
  const pd = getNode(g, partDesignId);
  if (!pd || pd.type !== 'part_design') {
    throw Error(`part_design node not found: ${partDesignId}`);
  }
  if (!pd.data?.image?.path || !files.has(pd.data.image.path)) {
    throw Error(`拆分件节点 ${pd.id} 尚未生成候选设计图，请先派发「拆分图」生成 v1 后再结构打分。`);
  }

  const desExt = path.extname(pd.data.image.path) || '.png';
  const designPath = path.join(wDir, `${pd.id}_candidate${desExt}`);
  await fs.writeFile(designPath, files.get(pd.data.image.path));

  const srcNode = g.nodes.find(x => x.type === 'source_image' && x.data?.image?.path && files.has(x.data.image.path)) || null;
  let sourcePath = '';
  if (srcNode) {
    const sExt = path.extname(srcNode.data.image.path) || '.png';
    sourcePath = path.join(wDir, `source_image${sExt}`);
    await fs.writeFile(sourcePath, files.get(srcNode.data.image.path));
  }

  const balNode = resolveUpstreamBalanceViewsNode(g, pd.id);
  const guideViews = {};
  if (balNode?.data?.views) {
    for (const vk of getViewKeysForNode(balNode)) {
      const vdoc = balNode.data.views[vk];
      if (!vdoc?.path || !files.has(vdoc.path)) continue;
      const vExt = path.extname(vdoc.path) || '.png';
      const outG = path.join(wDir, `guide_${vk}${vExt}`);
      await fs.writeFile(outG, files.get(vdoc.path));
      guideViews[vk] = outG;
    }
  }

  let sourceLocatorPath = null;
  let sourceCropPath = null;
  if (sourcePath && pd.params?.sourceBbox) {
    const res = await generateBboxLocatorAndCrop({
      sourcePath,
      bbox: pd.params.sourceBbox,
      outCropPath: path.join(wDir, `${pd.id}_source_crop.png`),
      outLocatorPath: path.join(wDir, `${pd.id}_source_locator.png`),
      label: pd.params?.partId || pd.id,
      size: 768,
    });
    sourceLocatorPath = res.locatorPath;
    sourceCropPath = res.cropPath;
  }

  const guideCrops = {};
  const guideLocators = {};
  if (pd.params?.guideBboxes && Object.keys(guideViews).length > 0) {
    for (const vk of Object.keys(pd.params.guideBboxes)) {
      if (!guideViews[vk]) continue;
      const res = await generateBboxLocatorAndCrop({
        sourcePath: guideViews[vk],
        bbox: pd.params.guideBboxes[vk],
        outCropPath: path.join(wDir, `${pd.id}_guide_${vk}_crop.png`),
        outLocatorPath: path.join(wDir, `${pd.id}_guide_${vk}_locator.png`),
        label: `${pd.params?.partId || pd.id}:${vk}`,
        size: 768,
      });
      if (res.cropPath) guideCrops[vk] = res.cropPath;
      if (res.locatorPath) guideLocators[vk] = res.locatorPath;
    }
  }

  const revs = Array.isArray(pd.data?.revisions) ? pd.data.revisions : [];
  const activeRev = revs.find(r => r.id === pd.data?.selectedRevisionId) || revs[revs.length - 1] || null;
  const revLabel = activeRev?.label || 'v1';
  const threshold = Number.isFinite(Number(pd.params?.splitThreshold)) ? Math.max(60, Math.min(98, Number(pd.params.splitThreshold))) : 85;
  const outBoardPath = path.join(wDir, `${pd.id}_split_audit_board.png`);

  const boardPath = await generateSplitAuditBoard({
    sourcePath: sourcePath || designPath,
    designPath,
    outBoardPath,
    partId: pd.params?.partId || pd.id,
    revLabel,
    threshold,
    sourceBbox: pd.params?.sourceBbox || null,
    guideViews,
    guideBboxes: pd.params?.guideBboxes || null,
    workDir: wDir,
  });

  return {
    ok: true,
    partDesignId: pd.id,
    partId: pd.params?.partId || '',
    partName: pd.params?.partName || pd.id,
    mountBase: pd.params?.mountBase || '',
    revisionId: pd.data?.selectedRevisionId || activeRev?.id || '',
    revisionLabel: revLabel,
    imageSha256: pd.data.image.sha256 || '',
    threshold,
    board_path: boardPath || '',
    design_image_path: designPath,
    source_image_path: sourcePath,
    source_locator_path: sourceLocatorPath,
    source_crop_path: sourceCropPath,
    guide_views: guideViews,
    guide_crops: guideCrops,
    guide_locators: guideLocators,
    sourceBbox: pd.params?.sourceBbox || null,
    guideBboxes: pd.params?.guideBboxes || null,
  };
}

export async function writeSplitAuditToProject(projectPath, partDesignId, auditJsonPath, {boardPath = '', outputPath = ''} = {}) {
  const srcKit = path.resolve(projectPath);
  const outKit = path.resolve(outputPath || projectPath);
  const auditAbs = path.resolve(auditJsonPath);
  const auditDir = path.dirname(auditAbs);
  const payload = JSON.parse(await fs.readFile(auditAbs, 'utf8'));

  const {project: p, files} = await unpackProject(await fs.readFile(srcKit));
  const g = ensureNodeGraph(p);
  const pd = getNode(g, partDesignId);
  if (!pd || pd.type !== 'part_design') {
    throw Error(`part_design node not found: ${partDesignId}`);
  }

  if (!pd.data?.image?.sha256 || (payload.imageSha256 !== undefined && payload.imageSha256 !== pd.data.image.sha256)) {
    throw Error('Missing or changed split image / 拆分图缺失或已更改，请重新审核');
  }
  const rawDims = payload.dimensionScores && typeof payload.dimensionScores === 'object' ? payload.dimensionScores : {};
  const dimWeights = [
    ['anti_hallucination', 0.30],
    ['topology_layout', 0.25],
    ['proportion_silhouette', 0.20],
    ['assembly_isolation', 0.15],
    ['style_albedo', 0.10],
  ];
  const dimensionScores = {};
  let wSum = 0;
  let wTotal = 0;
  for (const [key, w] of dimWeights) {
    const val = Number(rawDims[key]);
    if (Number.isFinite(val)) {
      const clamped = Math.max(0, Math.min(100, val));
      dimensionScores[key] = Number(clamped.toFixed(1));
      wSum += clamped * w;
      wTotal += w;
    }
  }

  let finalScore = Number.isFinite(Number(payload.score)) ? Math.max(0, Math.min(100, Number(payload.score))) : 0;
  if (wTotal >= 0.99) {
    const weighted = wSum / wTotal;
    finalScore = Number.isFinite(Number(payload.score))
      ? Number(((finalScore + weighted) / 2).toFixed(1))
      : Number(weighted.toFixed(1));
  } else {
    finalScore = Number(finalScore.toFixed(1));
  }

  const defects = Array.isArray(payload.defects)
    ? payload.defects.slice(0, 12).map(d => ({
        id: String(d?.id || ''),
        code: String(d?.code || d?.type || 'SPLIT_DEFECT').trim(),
        severity: Number.isFinite(Number(d?.severity)) ? Math.max(0, Math.min(1, Number(d.severity))) : 0.7,
        view: String(d?.view || 'candidate').trim(),
        cause: String(d?.cause || d?.description || '').trim().slice(0, 300),
        fixAction: String(d?.fixAction || d?.fix_action || '').trim().slice(0, 300),
      }))
    : [];

  const hasHallucinatedBase = Boolean(payload.hasHallucinatedBase) || defects.some(
    d => /HALLUCINATED_BASE|MERGED_DISCONNECTED/i.test(d.code) && d.severity >= 0.6
  );
  const bomOverGrouped = Boolean(payload.bomOverGrouped) || defects.some(
    d => /OVER_GROUPED_BOM/i.test(d.code)
  );
  if (hasHallucinatedBase || bomOverGrouped) {
    finalScore = Math.min(finalScore, 69);
  }

  const threshold = Number.isFinite(Number(pd.params?.splitThreshold))
    ? Math.max(60, Math.min(98, Number(pd.params.splitThreshold)))
    : 85;
  const passed = finalScore >= threshold && !hasHallucinatedBase && !bomOverGrouped;

  let boardDoc = null;
  const cliBoard = String(boardPath || '').trim();
  const jsonBoard = String(payload.boardPath || payload.board_path || '').trim();
  const boardAbs = cliBoard
    ? path.resolve(cliBoard)
    : jsonBoard
      ? path.resolve(auditDir, jsonBoard)
      : '';
  if (boardAbs && fsSync.existsSync(boardAbs)) {
    const bBytes = new Uint8Array(await fs.readFile(boardAbs));
    const bExt = path.extname(boardAbs).slice(1) || 'png';
    const bInfo = await inspectImage(bBytes, bExt);
    const reg = await registerGraphDocument(p, files, path.basename(boardAbs), bBytes, `${pd.id}-split-board`);
    boardDoc = {...reg, mime: bInfo.mime, width: bInfo.width, height: bInfo.height};
  }

  const auditEntry = {
    score: finalScore,
    threshold,
    passed,
    imageSha256: pd.data?.image?.sha256 || '',
    revisionId: pd.data?.selectedRevisionId || '',
    bomOverGrouped,
    hasHallucinatedBase,
    summary: String(payload.auditSummary || payload.summary || '').trim().slice(0, 1200),
    dimensionScores,
    defects,
    repairActions: Array.isArray(payload.repairActions) ? payload.repairActions.map(x => String(x)).slice(0, 8) : [],
    recommendedFixPrompt: String(payload.recommendedFixPrompt || '').trim().slice(0, 800),
    suggestedSubParts: Array.isArray(payload.suggestedSubParts) ? payload.suggestedSubParts.map(x => String(x)).slice(0, 8) : [],
    boardImage: boardDoc,
    evaluatedAt: new Date().toISOString(),
  };

  pd.data.splitAudit = auditEntry;
  pd.data.splitAuditHistory = Array.isArray(pd.data.splitAuditHistory) ? pd.data.splitAuditHistory : [];
  pd.data.splitAuditHistory.push({
    score: auditEntry.score,
    threshold: auditEntry.threshold,
    passed: auditEntry.passed,
    revisionId: auditEntry.revisionId,
    bomOverGrouped: auditEntry.bomOverGrouped,
    hasHallucinatedBase: auditEntry.hasHallucinatedBase,
    summary: auditEntry.summary,
    boardImage: auditEntry.boardImage,
    evaluatedAt: auditEntry.evaluatedAt,
  });
  if (pd.data.splitAuditHistory.length > 8) {
    pd.data.splitAuditHistory = pd.data.splitAuditHistory.slice(-8);
  }

  pruneUnusedGraphDocuments(p, files);
  const packed = await packProject(p, files);
  await atomicWrite(outKit, Buffer.from(packed.bytes));
  return {
    ok: true,
    output: outKit,
    partDesignId: pd.id,
    splitAudit: auditEntry,
  };
}

export async function prepareViewsAuditForNode(projectPath, viewsNodeId, workDirArg) {
  const srcKit = path.resolve(projectPath);
  const wDir = path.resolve(workDirArg);
  await fs.mkdir(wDir, {recursive: true});

  const {project: p, files} = await unpackProject(await fs.readFile(srcKit));
  const g = ensureNodeGraph(p);
  const vn = getNode(g, viewsNodeId);
  if (!vn || !['part_views', 'balance_views'].includes(vn.type)) {
    throw Error(`part_views/balance_views node not found: ${viewsNodeId}`);
  }

  const vKeys = getViewKeysForNode(vn);
  const viewPaths = {};
  const missingViews = [];
  for (const vk of vKeys) {
    const vdoc = vn.data?.views?.[vk];
    if (!vdoc?.path || !files.has(vdoc.path)) {
      missingViews.push(vk);
      continue;
    }
    const ext = path.extname(vdoc.path) || '.png';
    const outFile = path.join(wDir, `${vn.id}_${vk}${ext}`);
    await fs.writeFile(outFile, files.get(vdoc.path));
    viewPaths[vk] = outFile;
  }
  if (missingViews.length > 0) {
    throw Error(`多视图节点 ${vn.id} 尚未生成完整 ${vKeys.length} 视图（缺少: ${missingViews.join(', ')}），请先完成「做视图」。`);
  }

  const srcEdge = incomingEdges(g, vn.id, 'source')[0];
  const srcNode = srcEdge ? getNode(g, srcEdge.fromNode) : null;
  const fallbackSrc = g.nodes.find(x => x.type === 'source_image' && x.data?.image?.path && files.has(x.data.image.path)) || null;
  const refDoc = (srcNode?.data?.image?.path && files.has(srcNode.data.image.path))
    ? srcNode.data.image
    : (fallbackSrc?.data?.image || null);
  let designPath = '';
  if (refDoc?.path && files.has(refDoc.path)) {
    const dExt = path.extname(refDoc.path) || '.png';
    designPath = path.join(wDir, `${vn.id}_ref_design${dExt}`);
    await fs.writeFile(designPath, files.get(refDoc.path));
  }

  const threshold = Number.isFinite(Number(vn.params?.viewsThreshold))
    ? Math.max(60, Math.min(98, Number(vn.params.viewsThreshold)))
    : 85;
  const symmetryX = Boolean(srcNode?.type === 'part_design' ? srcNode.params?.symmetryX : false);
  const outBoardPath = path.join(wDir, `${vn.id}_views_audit_board.png`);
  const outMetricsPath = path.join(wDir, `${vn.id}_views_audit_metrics.json`);

  const gen = await generateViewsAuditBoardAndMetrics({
    viewsMap: viewPaths,
    designPath,
    outBoardPath,
    outMetricsPath,
    partId: vn.id,
    partName: vn.params?.partName || vn.id,
    threshold,
    symmetryX,
    workDir: wDir,
  });

  // Tie the generated metrics to the images actually inspected, not the ones present on write-back.
  const viewsSignature = computeViewsSignature(vn);
  const blueprint = resolvePartBlueprint(g, vn);
  const metrics = {...gen.metrics, viewsSignature};
  if (blueprint) metrics.blueprintSignature = blueprint.signature;
  await atomicWrite(gen.metricsPath || outMetricsPath, Buffer.from(JSON.stringify(metrics, null, 2)));
  return {
    ok: true,
    viewsNodeId: vn.id,
    nodeType: vn.type,
    partName: vn.params?.partName || vn.id,
    viewKeys: vKeys,
    threshold,
    symmetryX,
    viewsSignature,
    quantScore: gen.quantScore,
    quantMetrics: metrics,
    autoDefects: gen.autoDefects,
    suspectViews: gen.suspectViews,
    board_path: gen.boardPath || outBoardPath,
    metrics_path: gen.metricsPath || outMetricsPath,
    view_paths: viewPaths,
    design_image_path: designPath,
  };
}

export async function writeViewsAuditToProject(
  projectPath,
  viewsNodeId,
  auditJsonPath,
  {metricsPath = '', boardPath = '', outputPath = ''} = {}
) {
  const srcKit = path.resolve(projectPath);
  const outKit = path.resolve(outputPath || projectPath);
  const auditAbs = path.resolve(auditJsonPath);
  const auditDir = path.dirname(auditAbs);
  const payload = JSON.parse(await fs.readFile(auditAbs, 'utf8'));

  const cliMetrics = String(metricsPath || '').trim();
  const jsonMetrics = String(payload.metricsPath || payload.metrics_path || '').trim();
  const metricsAbs = cliMetrics
    ? path.resolve(cliMetrics)
    : jsonMetrics
      ? path.resolve(auditDir, jsonMetrics)
      : '';
  // An explicit metrics file is authoritative: never mask a failed read with inline data.
  const quantMetrics = metricsAbs
    ? JSON.parse(await fs.readFile(metricsAbs, 'utf8'))
    : payload.quantMetrics;
  if (!quantMetrics || (quantMetrics.ok !== undefined && quantMetrics.ok !== true) ||
      (quantMetrics.part_id !== undefined && quantMetrics.part_id !== viewsNodeId)) {
    throw Error(`Missing or invalid quantitative metrics for ${viewsNodeId}`);
  }
  for (const key of ['quant_score_pct', 'mirror_pair_score_pct', 'visual_hull_consistency_pct', 'xyz_box_closure_pct']) {
    const value = quantMetrics[key];
    if (!Number.isFinite(value) || value < 0 || value > 100) {
      throw Error(`Missing or invalid quantitative metric: ${key}`);
    }
  }

  const {project: p, files} = await unpackProject(await fs.readFile(srcKit));
  const g = ensureNodeGraph(p);
  const vn = getNode(g, viewsNodeId);
  if (!vn || !['part_views', 'balance_views'].includes(vn.type)) {
    throw Error(`part_views/balance_views node not found: ${viewsNodeId}`);
  }
  const vKeys = getViewKeysForNode(vn);
  const blueprint = resolvePartBlueprint(g, vn);
  if (quantMetrics.blueprintSignature !== blueprint?.signature) {
    throw Error('Missing or stale blueprintSignature / 整机参考签名缺失或已更改，请重新生成定量审核报告');
  }
  if ((blueprint || quantMetrics.viewsSignature !== undefined) && quantMetrics.viewsSignature !== computeViewsSignature(vn)) {
    throw Error('Views changed since quantitative audit / 视图已更改，请重新生成定量审核报告');
  }

  const rawDims = payload.dimensionScores && typeof payload.dimensionScores === 'object' ? payload.dimensionScores : {};
  const dimWeights = blueprint ? [
    ['whole_model_consistency', 0.30],
    ['cross_view_alignment', 0.25],
    ['mirror_orientation', 0.15],
    ['design_fidelity', 0.15],
    ['ortho_purity', 0.10],
    ['detail_albedo_consistency', 0.05],
  ] : [
    ['cross_view_alignment', 0.30],
    ['mirror_orientation', 0.25],
    ['ortho_purity', 0.20],
    ['design_fidelity', 0.15],
    ['detail_albedo_consistency', 0.10],
  ];
  const dimensionScores = {};
  let wSum = 0;
  let wTotal = 0;
  for (const [key, w] of dimWeights) {
    if (blueprint && (!Number.isFinite(rawDims[key]) || rawDims[key] < 0 || rawDims[key] > 100)) {
      throw Error(`Missing or invalid dimensionScores.${key} / 分件视图必须提供完整六维评分`);
    }
    const val = Number(rawDims[key]);
    if (Number.isFinite(val)) {
      const clamped = Math.max(0, Math.min(100, val));
      dimensionScores[key] = Number(clamped.toFixed(1));
      wSum += clamped * w;
      wTotal += w;
    }
  }

  let vlmScore = wSum;
  if (!blueprint) {
    const score = Number(payload.score);
    vlmScore = Number.isFinite(score) ? Math.max(0, Math.min(100, score)) : 0;
    if (wTotal >= 0.99) {
      const weighted = wSum / wTotal;
      vlmScore = Number.isFinite(score) ? (vlmScore + weighted) / 2 : weighted;
    }
  }

  const qScoreRaw = quantMetrics.quant_score_pct;
  let finalScore = Math.min(0.55 * qScoreRaw + 0.45 * vlmScore, qScoreRaw + 10);
  finalScore = Number(Math.max(0, Math.min(100, finalScore)).toFixed(1));

  const mapDefect = d => ({
    id: String(d?.id || ''),
    code: String(d?.code || d?.type || 'VIEWS_MISALIGNED').trim(),
    severity: Number.isFinite(Number(d?.severity)) ? Math.max(0, Math.min(1, Number(d.severity))) : 0.75,
    view: String(d?.view || '').trim(),
    cause: String(d?.cause || d?.description || '').trim().slice(0, 300),
    fixAction: String(d?.fixAction || d?.fix_action || '').trim().slice(0, 300),
  });
  const allDefects = [
    ...(Array.isArray(quantMetrics.auto_defects) ? quantMetrics.auto_defects : []),
    ...(Array.isArray(payload.defects) ? payload.defects : []),
  ].map(mapDefect);
  // Keep a severe mismatch visible even behind duplicates or the 16-item report limit.
  const mismatch = blueprint && allDefects.find(d => d.code.toUpperCase() === 'WHOLE_MODEL_MISMATCH' && d.severity >= 0.7);
  if (mismatch) allDefects.unshift(mismatch);
  const mergedDefects = [];
  const seenDef = new Set();
  for (const md of allDefects) {
    const dk = `${md.code.toUpperCase()}::${md.view.toLowerCase()}`;
    if (seenDef.has(dk)) continue;
    seenDef.add(dk);
    mergedDefects.push(md);
    if (mergedDefects.length >= 16) break;
  }

  const quantHardFail = quantMetrics.mirror_pair_score_pct < 72 ||
    quantMetrics.visual_hull_consistency_pct < 74 ||
    quantMetrics.xyz_box_closure_pct < 72 || qScoreRaw < 72;
  const fatalDefect = mismatch || allDefects.some(d =>
    /SIDE_MIRROR_NOT_FLIPPED|BACK_NOT_MIRRORED|BACK_JANUS_MIRROR_CLONE|TOP_BOTTOM_AXIS_FLIPPED|TOP_ORIENTATION_WRONG|MIRROR_NOT_FLIPPED|CROSS_VIEW_CONTRADICTION/i.test(d.code) ||
    (/NON_ORTHO_PERSPECTIVE|Z_LEVEL_MISALIGNED|DESIGN_DRIFT|XYZ_ASPECT_MISMATCH|EMPTY_OR_BLANK_VIEW/i.test(d.code) && d.severity >= 0.7)
  );
  const hasFatalMisalignment = Boolean(payload.hasFatalMisalignment || fatalDefect || quantHardFail);
  if (hasFatalMisalignment) {
    finalScore = Math.min(finalScore, 69);
  }

  const threshold = Number.isFinite(Number(vn.params?.viewsThreshold))
    ? Math.max(60, Math.min(98, Number(vn.params.viewsThreshold)))
    : 85;
  const passed = finalScore >= threshold && !hasFatalMisalignment;

  const validViewSet = new Set(vKeys);
  const repairViewSet = new Set();
  for (const rv of Array.isArray(payload.repairViews) ? payload.repairViews : []) {
    const k = String(rv || '').trim().toLowerCase();
    if (validViewSet.has(k)) repairViewSet.add(k);
  }
  for (const d of mergedDefects) {
    const k = String(d.view || '').trim().toLowerCase();
    if (validViewSet.has(k) && (d.severity >= 0.55 || hasFatalMisalignment)) repairViewSet.add(k);
  }
  for (const sv of Array.isArray(quantMetrics?.suspect_views) ? quantMetrics.suspect_views : []) {
    const k = String(sv || '').trim().toLowerCase();
    if (validViewSet.has(k)) repairViewSet.add(k);
  }
  const repairViews = [...repairViewSet];

  let boardDoc = null;
  const cliBoard = String(boardPath || '').trim();
  const jsonBoard = String(payload.boardPath || payload.board_path || quantMetrics?.board_path || '').trim();
  const boardAbs = cliBoard
    ? path.resolve(cliBoard)
    : jsonBoard
      ? path.resolve(auditDir, jsonBoard)
      : '';
  if (boardAbs && fsSync.existsSync(boardAbs)) {
    const bBytes = new Uint8Array(await fs.readFile(boardAbs));
    const bExt = path.extname(boardAbs).slice(1) || 'png';
    const bInfo = await inspectImage(bBytes, bExt);
    const reg = await registerGraphDocument(p, files, path.basename(boardAbs), bBytes, `${vn.id}-views-board`);
    boardDoc = {...reg, mime: bInfo.mime, width: bInfo.width, height: bInfo.height};
  }

  const compactMetrics = quantMetrics
    ? {
        mirror_pair_score_pct: quantMetrics.mirror_pair_score_pct ?? null,
        visual_hull_consistency_pct: quantMetrics.visual_hull_consistency_pct ?? null,
        xyz_box_closure_pct: quantMetrics.xyz_box_closure_pct ?? null,
        z_profile_consistency_pct: quantMetrics.z_profile_consistency_pct ?? null,
        canvas_z_align_pct: quantMetrics.canvas_z_align_pct ?? null,
        x_fb_match_pct: quantMetrics.x_fb_match_pct ?? null,
        y_lr_match_pct: quantMetrics.y_lr_match_pct ?? null,
        top_aspect_closure_pct: quantMetrics.top_aspect_closure_pct ?? null,
        front_back_mirror_pct: quantMetrics.pair_details?.front_back?.mirror_iou_pct ?? null,
        left_right_mirror_pct: quantMetrics.pair_details?.left_right?.mirror_iou_pct ?? null,
        top_bottom_mirror_pct: quantMetrics.pair_details?.top_bottom?.mirror_iou_pct ?? null,
        view_reproj_pct: quantMetrics.view_reproj_pct || null,
      }
    : null;

  const auditEntry = {
    score: finalScore,
    threshold,
    passed,
    viewsSignature: computeViewsSignature(vn),
    ...(blueprint && {blueprintSignature: blueprint.signature}),
    quantScore: Number(qScoreRaw.toFixed(1)),
    quantMetrics: compactMetrics,
    vlmScore: Number(Math.max(0, Math.min(100, vlmScore)).toFixed(1)),
    dimensionScores,
    hasFatalMisalignment,
    summary: String(payload.auditSummary || payload.summary || '').trim().slice(0, 1200),
    defects: mergedDefects,
    repairViews,
    repairActions: Array.isArray(payload.repairActions) ? payload.repairActions.map(x => String(x)).slice(0, 8) : [],
    recommendedFixPrompt: String(payload.recommendedFixPrompt || '').trim().slice(0, 800),
    boardImage: boardDoc,
    evaluatedAt: new Date().toISOString(),
  };

  vn.data.viewsAudit = auditEntry;
  vn.data.viewsAuditHistory = Array.isArray(vn.data.viewsAuditHistory) ? vn.data.viewsAuditHistory : [];
  vn.data.viewsAuditHistory.push({
    score: auditEntry.score,
    ...(blueprint && {blueprintSignature: blueprint.signature}),
    quantScore: auditEntry.quantScore,
    threshold: auditEntry.threshold,
    passed: auditEntry.passed,
    hasFatalMisalignment: auditEntry.hasFatalMisalignment,
    repairViews: auditEntry.repairViews,
    summary: auditEntry.summary,
    boardImage: auditEntry.boardImage,
    evaluatedAt: auditEntry.evaluatedAt,
  });
  if (vn.data.viewsAuditHistory.length > 8) {
    vn.data.viewsAuditHistory = vn.data.viewsAuditHistory.slice(-8);
  }

  pruneUnusedGraphDocuments(p, files);
  const packed = await packProject(p, files);
  await atomicWrite(outKit, Buffer.from(packed.bytes));
  return {
    ok: true,
    output: outKit,
    viewsNodeId: vn.id,
    viewsAudit: auditEntry,
  };
}

async function main() {
  const [cmd, arg1, arg2] = process.argv.slice(2);
  if (cmd === 'export-inputs') {
    if (!arg1 || !arg2) throw Error('Usage: node scripts/node-graph-cli.mjs export-inputs <project.mgem> <outDir>');
    const summary = await exportInputsForProject(arg1, arg2);
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  if (cmd === 'register-views' || cmd === 'register-designs') {
    if (!arg1 || !arg2) throw Error(`Usage: node scripts/node-graph-cli.mjs ${cmd} <config.json> <output.mgem>`);
    const cfgPath = path.resolve(arg1);
    const baseDir = path.dirname(cfgPath);
    const cfg = JSON.parse(await fs.readFile(cfgPath, 'utf8'));
    const srcKit = path.resolve(baseDir, cfg.input);
    const outKit = path.resolve(arg2);
    const origBytes = await fs.readFile(srcKit);
    const {project: p, files} = await unpackProject(origBytes);
    const g = ensureNodeGraph(p);

    for (const item of cfg.nodes || []) {
      const node = getNode(g, item.nodeId);
      if (!node || !['part_design', 'part_views', 'balance_views'].includes(node.type)) {
        throw Error(`2D AI node not found: ${item.nodeId}`);
      }
      if (node.type === 'part_design') {
        const imgRel = item.designImage || item.image || item.views?.design || item.views?.front;
        if (!imgRel) throw Error(`Missing designImage for part_design node: ${item.nodeId}`);
        const imgAbs = path.resolve(baseDir, imgRel);
        const imgBytes = new Uint8Array(await fs.readFile(imgAbs));
        const ext = path.extname(imgAbs).slice(1) || 'png';
        const info = await inspectImage(imgBytes, ext);
        const doc = await registerGraphDocument(p, files, path.basename(imgAbs), imgBytes, `${node.id}-design`);
        node.data.revisions = Array.isArray(node.data.revisions) ? node.data.revisions : [];
        const nextVer = node.data.revisions.length + 1;
        const revId = `rev_${crypto.randomUUID().slice(0, 8)}`;
        const revEntry = {
          id: revId,
          label: String(item.revisionLabel || `v${nextVer}`).trim().slice(0, 24),
          note: String(item.revisionNote || item.note || '').trim().slice(0, 160),
          createdAt: new Date().toISOString(),
          ...doc,
          mime: info.mime,
          width: info.width,
          height: info.height,
        };
        node.data.revisions.push(revEntry);
        if (node.data.revisions.length > 12) {
          node.data.revisions = node.data.revisions.slice(-12);
        }
        node.data.selectedRevisionId = revId;
        node.data.image = {
          path: doc.path,
          sha256: doc.sha256,
          filename: doc.filename,
          mime: info.mime,
          width: info.width,
          height: info.height,
        };
        node.data.confirmed = false;
        node.data.confirmedRevisionId = '';
        if (node.data.splitAudit) {
          node.data.splitAuditHistory = Array.isArray(node.data.splitAuditHistory) ? node.data.splitAuditHistory : [];
          node.data.splitAuditHistory.push(node.data.splitAudit);
          if (node.data.splitAuditHistory.length > 8) {
            node.data.splitAuditHistory = node.data.splitAuditHistory.slice(-8);
          }
          node.data.splitAudit = null;
        }
        node.data.completedStamp = nodeInputStamp(g, node.id);
        continue;
      }
      if (node.type === 'part_views' && Number(item.viewCount) === 6) {
        node.params.viewCount = 6;
      }
      if (node.type === 'balance_views' && [3, 4, 5, 6].includes(Number(item.viewCount))) {
        node.params.viewCount = Number(item.viewCount);
      }
      const requiredKeys = getViewKeysForNode(node);
      const allowedKeys = node.type === 'balance_views' ? [...new Set([...GRAPH_VIEWS_6, ...GRAPH_VIEWS_3])] : GRAPH_VIEWS_6;
      node.data.views ??= {};
      let updatedAnyView = false;
      for (const k of allowedKeys) {
        if (!item.views?.[k]) continue;
        const imgAbs = path.resolve(baseDir, item.views[k]);
        const imgBytes = new Uint8Array(await fs.readFile(imgAbs));
        const ext = path.extname(imgAbs).slice(1) || 'png';
        const info = await inspectImage(imgBytes, ext);
        const doc = await registerGraphDocument(p, files, path.basename(imgAbs), imgBytes, `${node.id}-${k}`);
        node.data.views[k] = {...doc, mime: info.mime, width: info.width, height: info.height};
        updatedAnyView = true;
      }
      if (updatedAnyView) {
        node.data.confirmed = false;
        if (node.data.viewsAudit) {
          node.data.viewsAuditHistory = Array.isArray(node.data.viewsAuditHistory) ? node.data.viewsAuditHistory : [];
          node.data.viewsAuditHistory.push(node.data.viewsAudit);
          if (node.data.viewsAuditHistory.length > 8) {
            node.data.viewsAuditHistory = node.data.viewsAuditHistory.slice(-8);
          }
          node.data.viewsAudit = null;
        }
      }
      if (requiredKeys.every(k => node.data.views?.[k]?.sha256)) {
        node.data.completedStamp = nodeInputStamp(g, node.id);
        if (node.type === 'balance_views' && node.params?.requireConfirm) {
          node.data.confirmed = false;
        }
      }
    }

    pruneUnusedGraphDocuments(p, files);
    const packed = await packProject(p, files);
    await atomicWrite(outKit, Buffer.from(packed.bytes));
    console.log(outKit);
    return;
  }

  if (cmd === 'register-auto-split') {
    if (!arg1 || !arg2) throw Error('Usage: node scripts/node-graph-cli.mjs register-auto-split <config.json> <output.mgem>');
    const cfgPath = path.resolve(arg1);
    const baseDir = path.dirname(cfgPath);
    const cfg = JSON.parse(await fs.readFile(cfgPath, 'utf8'));
    const srcKit = path.resolve(baseDir, cfg.input);
    const outKit = path.resolve(arg2);
    const origBytes = await fs.readFile(srcKit);
    const {project: p, files} = await unpackProject(origBytes);
    const summary = await applyAutoSplitRegistration(p, files, cfg.nodes || [], baseDir);
    pruneUnusedGraphDocuments(p, files);
    const packed = await packProject(p, files);
    await atomicWrite(outKit, Buffer.from(packed.bytes));
    console.log(JSON.stringify({ok: true, output: outKit, results: summary}, null, 2));
    return;
  }

  if (cmd === 'register-blender-stage') {
    if (!arg1 || !arg2) throw Error('Usage: node scripts/node-graph-cli.mjs register-blender-stage <config.json> <output.mgem>');
    const cfgPath = path.resolve(arg1);
    const baseDir = path.dirname(cfgPath);
    const cfg = JSON.parse(await fs.readFile(cfgPath, 'utf8'));
    const srcKit = path.resolve(baseDir, cfg.input);
    const outKit = path.resolve(arg2);
    const origBytes = await fs.readFile(srcKit);
    const {project: p, files} = await unpackProject(origBytes);
    const summary = await applyBlenderStageRegistration(p, files, cfg.nodes || [], baseDir, {waitPreviewGlb: false});
    pruneUnusedGraphDocuments(p, files);
    const packed = await packProject(p, files);
    await atomicWrite(outKit, Buffer.from(packed.bytes));
    console.log(JSON.stringify({ok: true, output: outKit, results: summary}, null, 2));
    return;
  }

  if (cmd === 'register-clay-assembly') {
    if (!arg1 || !arg2) throw Error('Usage: node scripts/node-graph-cli.mjs register-clay-assembly <config.json> <output.mgem>');
    const cfgPath = path.resolve(arg1);
    const baseDir = path.dirname(cfgPath);
    const cfg = JSON.parse(await fs.readFile(cfgPath, 'utf8'));
    const srcKit = path.resolve(baseDir, cfg.input);
    const outKit = path.resolve(arg2);
    const origBytes = await fs.readFile(srcKit);
    const {project: p, files} = await unpackProject(origBytes);
    const summary = await applyClayAssemblyRegistration(p, files, cfg, baseDir, {waitPreviewGlb: false});
    pruneUnusedGraphDocuments(p, files);
    const packed = await packProject(p, files);
    await atomicWrite(outKit, Buffer.from(packed.bytes));
    console.log(JSON.stringify({ok: true, output: outKit, result: summary}, null, 2));
    return;
  }

  if (cmd === 'prepare-split-audit') {
    if (!arg1 || !arg2 || !process.argv[5]) {
      throw Error('Usage: node scripts/node-graph-cli.mjs prepare-split-audit <project.mgem> <partDesignId> <workDir>');
    }
    const res = await prepareSplitAuditForNode(arg1, arg2, process.argv[5]);
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'write-split-audit') {
    const rest = process.argv.slice(3);
    const [projArg, pdArg, auditJsonArg] = rest;
    if (!projArg || !pdArg || !auditJsonArg) {
      throw Error('Usage: node scripts/node-graph-cli.mjs write-split-audit <project.mgem> <partDesignId> <audit.json> [--board <board.png>] [--output <output.mgem>]');
    }
    const boardIdx = rest.indexOf('--board');
    const outIdx = rest.indexOf('--output');
    const boardPath = boardIdx >= 0 && rest[boardIdx + 1] ? rest[boardIdx + 1] : '';
    const outMgem = outIdx >= 0 && rest[outIdx + 1] ? rest[outIdx + 1] : projArg;
    const res = await writeSplitAuditToProject(projArg, pdArg, auditJsonArg, {boardPath, outputPath: outMgem});
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'prepare-views-audit') {
    if (!arg1 || !arg2 || !process.argv[5]) {
      throw Error('Usage: node scripts/node-graph-cli.mjs prepare-views-audit <project.mgem> <viewsNodeId> <workDir>');
    }
    const res = await prepareViewsAuditForNode(arg1, arg2, process.argv[5]);
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'write-views-audit') {
    const rest = process.argv.slice(3);
    const [projArg, vnArg, auditJsonArg] = rest;
    if (!projArg || !vnArg || !auditJsonArg) {
      throw Error('Usage: node scripts/node-graph-cli.mjs write-views-audit <project.mgem> <viewsNodeId> <audit.json> [--metrics <metrics.json>] [--board <board.png>] [--output <output.mgem>]');
    }
    const metIdx = rest.indexOf('--metrics');
    const boardIdx = rest.indexOf('--board');
    const outIdx = rest.indexOf('--output');
    const metricsPath = metIdx >= 0 && rest[metIdx + 1] ? rest[metIdx + 1] : '';
    const boardPath = boardIdx >= 0 && rest[boardIdx + 1] ? rest[boardIdx + 1] : '';
    const outMgem = outIdx >= 0 && rest[outIdx + 1] ? rest[outIdx + 1] : projArg;
    const res = await writeViewsAuditToProject(projArg, vnArg, auditJsonArg, {metricsPath, boardPath, outputPath: outMgem});
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'score-blender-node') {
    const rest = process.argv.slice(3);
    const [projArg, nodeArg, workArg] = rest;
    if (!projArg || !nodeArg || !workArg) {
      throw Error('Usage: node scripts/node-graph-cli.mjs score-blender-node <project.mgem> <scorerOrModelNodeId> <workDir> [--output <output.mgem>]');
    }
    const outIdx = rest.indexOf('--output');
    const outMgem = outIdx >= 0 && rest[outIdx + 1] ? rest[outIdx + 1] : projArg;
    const res = await runScoreBlenderNode(projArg, nodeArg, workArg, outMgem);
    const {packedBytes: _ignored, ...printable} = res;
    console.log(JSON.stringify(printable, null, 2));
    return;
  }

  if (cmd === 'register-meshes') {
    if (!arg1 || !arg2) throw Error('Usage: node scripts/node-graph-cli.mjs register-meshes <config.json> <output.mgem>');
    const cfgPath = path.resolve(arg1);
    const baseDir = path.dirname(cfgPath);
    const cfg = JSON.parse(await fs.readFile(cfgPath, 'utf8'));
    const srcKit = path.resolve(baseDir, cfg.input);
    const outKit = path.resolve(arg2);
    const origBytes = await fs.readFile(srcKit);
    const {project: p, files} = await unpackProject(origBytes);

    for (const item of cfg.nodes || []) {
      const resolvedCands = (item.candidates || []).map(c => ({
        fbx: path.resolve(baseDir, c.fbx),
        name: c.name,
        resources: (c.resources || []).map(r => path.resolve(baseDir, r)),
      }));
      await registerMeshCandidatesIntoNode(p, files, item.nodeId, resolvedCands, {replace: item.replace !== false});
    }

    pruneUnusedGraphDocuments(p, files);
    const packed = await packProject(p, files);
    await atomicWrite(outKit, Buffer.from(packed.bytes));
    console.log(outKit);
    return;
  }

  if (cmd === 'register-live2d') {
    if (!arg1 || !arg2) throw Error('Usage: node scripts/node-graph-cli.mjs register-live2d <config.json> <project.mgem>');
    const cfgPath = path.resolve(arg1);
    const baseDir = path.dirname(cfgPath);
    const cfg = JSON.parse(await fs.readFile(cfgPath, 'utf8'));
    if (!cfg.characterDir) throw Error('register-live2d config.json must include "characterDir"');
    const outKit = path.resolve(arg2);
    const srcKit = cfg.input ? path.resolve(baseDir, cfg.input) : outKit;
    const origBytes = await fs.readFile(srcKit);
    const {project: p, files} = await unpackProject(origBytes);

    const summary = await registerLive2DDirectoryIntoGraph(p, files, {
      layersNodeId: cfg.layersNodeId || '',
      rigNodeId: cfg.rigNodeId || '',
      characterDir: path.resolve(baseDir, cfg.characterDir),
      audit: cfg.audit || null,
    });

    pruneUnusedGraphDocuments(p, files);
    const packed = await packProject(p, files);
    await atomicWrite(outKit, Buffer.from(packed.bytes));
    console.log(JSON.stringify({ok: true, output: outKit, ...summary}, null, 2));
    return;
  }

  throw Error(`Unknown command: ${cmd}`);
}

if (
  import.meta.url === `file:///${(process.argv[1] || '').replace(/\\/g, '/')}` ||
  path.resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)
) {
  main().catch(e => {
    console.error(e.message);
    process.exitCode = 1;
  });
}
