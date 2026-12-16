#!/usr/bin/env node
/**
 * MorphoGem Clean-Room Node-Graph CLI
 *
 * Commands:
 *   node scripts/node-graph-cli.mjs export-inputs <project.mgem> <outDir>
 *   node scripts/node-graph-cli.mjs register-views <config.json> <output.mgem>
 *   node scripts/node-graph-cli.mjs register-designs <config.json> <output.mgem>
 *   node scripts/node-graph-cli.mjs register-meshes <config.json> <output.mgem>
 */
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import os from 'node:os';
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
  getViewKeysForNode,
  ensureNodeGraph,
  ensureGraphProportionSpec,
  getNode,
  isMeshNodeType,
  isDirectMeshProducerType,
  resolveUpstreamViewsNode,
  resolveUpstreamMeshNode,
  resolveDownstreamScorerNode,
  resolveGraphHeadBodyRatio,
  resolveNumericHeadBodyRatio,
  syncAutoSplitDownstreamBranches,
  incomingEdges,
  nodeInputStamp,
  defaultPlacementForPartName,
  defaultHeightForPartName,
  registerGraphDocument,
  pruneUnusedGraphDocuments,
} from '../public/node-graph.mjs';
import {
  findBlender,
  findBundledPython,
  findVisionPython,
  atomicWrite,
  generatePreviewGlbFromBuffer,
  PREVIEW_PROXY_MIN_BYTES,
} from '../server-blender.mjs';
import {
  generateRatioRulerGuide,
  generateMaskOverlayGuide,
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
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'ng-measure-'));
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

async function resolvePythonExecutable() {
  if (process.env.MORPHOGEM_PYTHON) return process.env.MORPHOGEM_PYTHON;
  try {
    const py = await findVisionPython();
    if (py) return py;
  } catch {
    // ignore
  }
  if (process.env.PYTHON) return process.env.PYTHON;
  try {
    const bundled = await findBundledPython();
    if (bundled) return bundled;
  } catch {
    // ignore
  }
  return process.platform === 'win32' ? 'python' : 'python3';
}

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
      scoreValue = Number.isFinite(Number(sr.score)) ? Math.round(Number(sr.score) * 10) / 10 : null;
      if (scorerNode && scorerNode.type === 'model_scorer') {
        thresholdUsed = effectiveThresholdForStage(scorerNode, stage);
        stagePassed = sr.passed !== undefined
          ? Boolean(sr.passed)
          : (scoreValue !== null && scoreValue >= thresholdUsed);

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
        scorerNode.data.metrics = sr.metrics ? structuredClone(sr.metrics) : null;
        scorerNode.data.defects = Array.isArray(sr.defects) ? structuredClone(sr.defects.slice(0, 12)) : [];
        scorerNode.data.surfaceDefects = Array.isArray(sr.surfaceDefects) ? structuredClone(sr.surfaceDefects.slice(0, 12)) : [];
        if (boardDoc) scorerNode.data.boardImage = boardDoc;
        scorerNode.data.completedStamp = nodeInputStamp(g, scorerNode.id);

        if (scoreValue !== null) {
          modelNode.data.stageScores[stage] = scoreValue;
        }
        modelNode.data.stageHistory[stage] = {
          score: scoreValue,
          threshold: thresholdUsed,
          passed: stagePassed,
          updatedAt: histEntry.createdAt,
        };
        if (stagePassed) {
          modelNode.data.completedStages[stage] = true;
          const autoAdv = scorerNode.params?.autoAdvanceStage !== false;
          if (stage === 'clay' && autoAdv) {
            const nextSt = shouldUseClayAssemblyStage(g, modelNode) ? 'clay_assembly' : 'coloring';
            advancedToStage = nextSt;
            modelNode.params.stage = nextSt;
          } else if (stage === 'clay_assembly' && autoAdv) {
            advancedToStage = 'coloring';
            modelNode.params.stage = 'coloring';
          } else if (stage === 'coloring' && autoAdv) {
            advancedToStage = 'material';
            modelNode.params.stage = 'material';
          } else if (stage === 'material') {
            const needClayAsm = shouldUseClayAssemblyStage(g, modelNode);
            scorerNode.data.allStagesPassed = Boolean(
              modelNode.data.completedStages.clay &&
              (!needClayAsm || modelNode.data.completedStages.clay_assembly) &&
              modelNode.data.completedStages.coloring &&
              modelNode.data.completedStages.material
            );
            if (!scorerNode.data.allStagesPassed) {
              scorerNode.data.allStagesPassed = true;
            }
          }
        } else {
          scorerNode.data.allStagesPassed = false;
        }
      } else if (scoreValue !== null) {
        stagePassed = scoreValue >= thresholdUsed;
        modelNode.data.stageScores[stage] = scoreValue;
        if (stagePassed) modelNode.data.completedStages[stage] = true;
      }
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

export async function runScoreBlenderNode(projectPath, targetNodeId, workDir, outputMgemPath = '') {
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

  const fbxDest = path.join(meshDir, path.basename(selCand.path));
  await fs.writeFile(fbxDest, files.get(selCand.path));
  for (const res of selCand.resources || []) {
    if (res?.path && files.has(res.path)) {
      await fs.writeFile(path.join(meshDir, path.basename(res.path)), files.get(res.path));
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
  const pyBin = await resolvePythonExecutable();
  const scoreScript = path.join(CLI_REPO_ROOT, 'atomic_blender_mcp', 'score_stage_cli.py');
  const scoreStdout = await new Promise((resolve, reject) => {
    const child = spawn(
      pyBin,
      [
        scoreScript,
        '--stage', stage,
        '--part-name', partName,
        '--target-score', String(threshold),
        '--ref-json', refJsonPath,
        '--render-json', renJsonPath,
        '--out-dir', renderDir,
      ],
      {
        windowsHide: true,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8'},
      }
    );
    const outChunks = [];
    const errChunks = [];
    child.stdout.on('data', d => outChunks.push(Buffer.isBuffer(d) ? d : Buffer.from(String(d), 'utf8')));
    child.stderr.on('data', d => errChunks.push(Buffer.isBuffer(d) ? d : Buffer.from(String(d), 'utf8')));
    child.on('error', reject);
    child.on('close', code => {
      const out = Buffer.concat(outChunks).toString('utf8');
      const err = Buffer.concat(errChunks).toString('utf8');
      return code === 0 ? resolve(out) : reject(Error(err || out || `Python scorer failed (${code})`));
    });
  });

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
    await atomicWrite(path.resolve(outputMgemPath), Buffer.from(packed.bytes));
  }

  return {
    ok: true,
    ...scoreJson,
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
    if (n.type === 'part_design' && n.data?.image?.path) {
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
          selectedRevisionId: n.data?.selectedRevisionId || '',
          filename: n.data.image.filename,
          savedPath: outFile,
          currentDesignPath: currentDesignFile,
        });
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
    if (n.type === 'part_views' && n.data?.views) {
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
      if (Object.keys(viewPaths).length) {
        exported.push({
          nodeId: n.id,
          type: 'part_views',
          partName: n.params?.partName || '',
          viewCount: getViewKeysForNode(n).length,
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

  return {
    projectId: p.id,
    projectName: p.name,
    headBodyRatio: globalRatio,
    proportionSpec: propSpec.enabled ? propSpec : null,
    proportionRulerPath,
    maskGuides,
    inputs: exported,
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
        node.data.completedStamp = nodeInputStamp(g, node.id);
        continue;
      }
      if (node.type === 'part_views' && Number(item.viewCount) === 6) {
        node.params.viewCount = 6;
      }
      const requiredKeys = getViewKeysForNode(node);
      const allowedKeys = node.type === 'balance_views' ? GRAPH_VIEWS_3 : GRAPH_VIEWS_6;
      node.data.views ??= {};
      for (const k of allowedKeys) {
        if (!item.views?.[k]) continue;
        const imgAbs = path.resolve(baseDir, item.views[k]);
        const imgBytes = new Uint8Array(await fs.readFile(imgAbs));
        const ext = path.extname(imgAbs).slice(1) || 'png';
        const info = await inspectImage(imgBytes, ext);
        const doc = await registerGraphDocument(p, files, path.basename(imgAbs), imgBytes, `${node.id}-${k}`);
        node.data.views[k] = {...doc, mime: info.mime, width: info.width, height: info.height};
      }
      if (requiredKeys.every(k => node.data.views?.[k]?.sha256)) {
        node.data.completedStamp = nodeInputStamp(g, node.id);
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
