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
  scorerAllStagesPassed,
  scorerPassed,
  resolvePartBlueprint,
  auditReferenceNode,
  auditReferenceSignature,
  frontPhase,
  frontSignature,
  hasStyleLock,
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
  nodeInputStamp,
  nodeStatus,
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
import {generateBboxLocatorAndCrop, generateSplitAuditBoard, cachedViews, commitProject, measureStyle} from './audit-artifacts.mjs';
import {prepareFront, writeFront, guardViewWrite} from './front-audit.mjs';
import {finishRepair} from './repair-history.mjs';
import {evaluateStyle} from '../public/style-policy.mjs';
import {hasCountConflict} from '../public/front-policy.mjs';
import {auditBomParts} from '../public/bom-audit.mjs';
import {visualEvidence, angleEvidence} from '../public/audit-policy.mjs';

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
    const rawAudit = auditBomParts(rawParts);
    if (!rawAudit.passed) throw Error(`BOM: ${rawAudit.errors.join('; ')}`);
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
    const bomAudit = auditBomParts(normalized, item.coverageEvidence ?? {});
    if (!bomAudit.passed) throw Error(`BOM: ${bomAudit.errors.join('; ')}`);
    const guide = resolveUpstreamBalanceViewsNode(g, node.id);
    if (guide && (nodeStatus(g, node.id).state === 'waiting' ||
        (guide.data.completedStamp && guide.data.completedStamp !== nodeInputStamp(g, guide.id)))) {
      throw Error('BOM: complete and approve the current whole views first / 整机图缺失、过期或尚未确认');
    }
    node.data.bomParts = normalized;
    node.data.bomAudit = {...bomAudit, coverageEvidence: item.coverageEvidence ?? null};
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
      bomAudit,
      createdNodeCount: spawnInfo.created.length,
      updatedBranchCount: spawnInfo.updated.length,
      branches: spawnInfo.branches,
    });
  }
  return results;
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
        scorerNode.data.quantRejected = sr.passed === false && (meetsThreshold || Boolean(sr.metrics?.failed_views?.length));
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
          minViewScore: sr.metrics?.min_view_score ?? null,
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

export async function runScoreBlenderNode(projectPath, targetNodeId, workDir, outputMgemPath = '', {requireVisualAudit = true} = {}) {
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
  const missing = viewKeys.filter(k => !files.has(pvNode.data.views[k]?.path));
  if (missing.length) throw Error(`Missing required views / 缺少必要视图: ${missing.join(', ')}`);
  if (pvNode.params?.enableViewsAudit && !pvNode.data.confirmed && !viewsAuditPassed(pvNode, g)) {
    throw Error('Views need a current passing audit / 建模参考视图尚未审核通过');
  }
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
        '--expected-views', viewKeys.join(','),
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
  if (!scoreJson.ok || typeof scoreJson.passed !== 'boolean' || !viewKeys.every(k => Number.isFinite(scoreJson.view_scores?.[k]))) {
    throw Error('Incomplete rendered view scores / 渲染视角评分不完整');
  }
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
        metrics: {...scoreJson.metrics, view_scores: scoreJson.view_scores, failed_views: scoreJson.failed_views,
          failure_reasons: scoreJson.failure_reasons, min_view_score: scoreJson.min_view_score},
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
    await commitProject(srcKit, path.resolve(outputMgemPath), origBytes, Buffer.from(packed.bytes));
  }

  return {
    ok: true,
    ...scoreJson,
    quantPassed: regSummaries[0].passed,
    passed: !requireVisualAudit && regSummaries[0].passed,
    auditRequired: requireVisualAudit,
    metrics: scorerNode?.data?.metrics || scoreJson.metrics,
    registration: regSummaries[0] || null,
    packedBytes: packed.bytes,
  };
}

export async function exportInputsForProject(projectPath, outDirArg, {snapshot, styleTargets = []} = {}) {
  const {project: p, files} = snapshot ?? await unpackProject(await fs.readFile(path.resolve(projectPath)));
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
  for (const n of g.nodes) {
    if (n.type !== 'part_design') continue;
    const srcPath = savedByNodeId.get(auditReferenceNode(g, n)?.id);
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

  const styleProfiles = {};
  for (const id of styleTargets) {
    const n = getNode(g, id);
    if (frontPhase(g, n) === 'off') continue;
    const refPath = savedByNodeId.get(auditReferenceNode(g, n)?.id);
    if (refPath) styleProfiles[id] = (await measureStyle(refPath, {}, path.join(outDir, `${id}_style_profile.json`))).profile;
  }
  return {
    styleProfiles,
    projectId: p.id,
    projectName: p.name,
    headBodyRatio: globalRatio,
    proportionSpec: propSpec.enabled ? propSpec : null,
    proportionRulerPath,
    maskGuides,
    splitGuides,
    inputs: exported,
  };
}

export async function prepareSplitAuditForNode(projectPath, partDesignId, workDirArg, {snapshot} = {}) {
  const wDir = path.resolve(workDirArg);
  await fs.mkdir(wDir, {recursive: true});
  const {project: p, files} = snapshot ?? await unpackProject(await fs.readFile(projectPath));
  const g = p.nodeGraph ?? ensureNodeGraph(p);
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

  const srcNode = auditReferenceNode(g, pd);
  if (!files.has(srcNode?.data?.image?.path)) throw Error('Missing connected split reference / 请连接拆分原图');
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

  if (!boardPath) throw Error('Split audit board unavailable / 拆件对照看板生成失败');
  const referenceSignature = auditReferenceSignature(g, pd);
  await atomicWrite(`${boardPath}.inputs.json`, JSON.stringify({referenceSignature, imageSha256: pd.data.image.sha256}));
  return {
    ok: true,
    referenceSignature,
    partDesignId: pd.id,
    styleRequired: hasStyleLock(g, pd),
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

  const origBytes = await fs.readFile(srcKit);
  const {project: p, files} = await unpackProject(origBytes);
  const g = ensureNodeGraph(p);
  const pd = getNode(g, partDesignId);
  if (!pd || pd.type !== 'part_design') {
    throw Error(`part_design node not found: ${partDesignId}`);
  }

  const {dimensionScores, score, failures} = visualEvidence('split', payload.dimensionScores);
  const style = hasStyleLock(g, pd) ? evaluateStyle(['candidate'], payload.styleScores) : undefined;
  if (style) failures.push(...style.failures);
  let finalScore = Number(score.toFixed(1));
  const referenceSignature = auditReferenceSignature(g, pd);
  const evidence = boardPath ? JSON.parse(await fs.readFile(`${path.resolve(boardPath)}.inputs.json`, 'utf8')) : payload;
  if (!files.has(auditReferenceNode(g, pd)?.data?.image?.path) || !pd.data?.image?.sha256 ||
      evidence.imageSha256 !== pd.data.image.sha256 || evidence.referenceSignature !== referenceSignature ||
      (payload.imageSha256 !== undefined && payload.imageSha256 !== pd.data.image.sha256) ||
      (payload.referenceSignature !== undefined && payload.referenceSignature !== referenceSignature)) {
    throw Error('Missing or changed split inputs / 拆分图或上游参考缺失或已更改，请重新审核');
  }
  const defects = Array.isArray(payload.defects)
    ? payload.defects.map(d => ({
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
  const hasFatalDefect = failures.length > 0 || defects.some(d =>
    /MISSING_PART|EXTRA_PART|DESIGN_DRIFT|WRONG_PART|MOUNT_MISMATCH/i.test(d.code) && d.severity >= 0.7);
  if (hasFatalDefect || hasHallucinatedBase || bomOverGrouped) {
    finalScore = Math.min(finalScore, 69);
  }

  const threshold = Number.isFinite(Number(pd.params?.splitThreshold))
    ? Math.max(60, Math.min(98, Number(pd.params.splitThreshold)))
    : 85;
  const passed = finalScore >= threshold && !hasFatalDefect && !hasHallucinatedBase && !bomOverGrouped;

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
    style,
    revisionId: pd.data?.selectedRevisionId || '',
    bomOverGrouped,
    hasHallucinatedBase,
    summary: String(payload.auditSummary || payload.summary || '').trim().slice(0, 1200),
    dimensionScores,
    referenceSignature,
    hasFatalDefect,
    defects: [...failures, ...defects.sort((a, b) => b.severity - a.severity)].slice(0, 12),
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
  await commitProject(srcKit, outKit, origBytes, Buffer.from(packed.bytes));
  return {
    ok: true,
    output: outKit,
    partDesignId: pd.id,
    splitAudit: auditEntry,
  };
}

export async function prepareViewsAuditForNode(projectPath, viewsNodeId, workDirArg, {snapshot} = {}) {
  const wDir = path.resolve(workDirArg);
  await fs.mkdir(wDir, {recursive: true});
  const {project: p, files} = snapshot ?? await unpackProject(await fs.readFile(projectPath));
  const g = p.nodeGraph ?? ensureNodeGraph(p);
  const vn = getNode(g, viewsNodeId);
  if (!vn || !['part_views', 'balance_views'].includes(vn.type)) {
    throw Error(`part_views/balance_views node not found: ${viewsNodeId}`);
  }

  const phase = frontPhase(g, vn);
  const frontOnly = phase !== 'off' && phase !== 'locked';
  const vKeys = frontOnly ? ['front'] : getViewKeysForNode(vn);
  const viewPaths = {};
  const missingViews = [];
  for (const vk of vKeys) {
    const vdoc = vn.data?.views?.[vk];
    if (!vdoc?.path || !vdoc.sha256 || !files.has(vdoc.path)) {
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

  const srcNode = auditReferenceNode(g, vn);
  const refDoc = srcNode?.data?.image;
  if (vn.type === 'balance_views' && !files.has(refDoc?.path)) throw Error('Missing wired original / 整机视图缺少接线原画');
  let designPath = '';
  if (refDoc?.path && files.has(refDoc.path)) {
    const dExt = path.extname(refDoc.path) || '.png';
    designPath = path.join(wDir, `${vn.id}_ref_design${dExt}`);
    await fs.writeFile(designPath, files.get(refDoc.path));
  }

  if (frontOnly) return prepareFront(g, vn, designPath, viewPaths, wDir);
  const appearance = hasStyleLock(g, vn) && designPath
    ? await measureStyle(designPath, viewPaths, path.join(wDir, `${vn.id}_views_style.json`)) : undefined;
  const threshold = Number.isFinite(Number(vn.params?.viewsThreshold))
    ? Math.max(60, Math.min(98, Number(vn.params.viewsThreshold)))
    : 85;
  const symmetryX = Boolean(srcNode?.type === 'part_design' ? srcNode.params?.symmetryX : false);
  const outBoardPath = path.join(wDir, `${vn.id}_views_audit_board.png`);
  const outMetricsPath = path.join(wDir, `${vn.id}_views_audit_metrics.json`);

  const referenceSignature = auditReferenceSignature(g, vn);
  const gen = await cachedViews({
    viewsMap: viewPaths,
    designPath,
    referenceProjection: srcNode?.params?.projection === 'perspective' ? 'perspective' : 'unknown',
    outBoardPath,
    outMetricsPath,
    partId: vn.id,
    partName: vn.params?.partName || vn.id,
    threshold,
    symmetryX,
    workDir: wDir,
  }, referenceSignature);

  // Tie the generated metrics to the images actually inspected, not the ones present on write-back.
  const viewsSignature = computeViewsSignature(vn);
  const blueprint = resolvePartBlueprint(g, vn);
  const metrics = {...gen.metrics, viewsSignature, referenceSignature, appearance, metrics_path: outMetricsPath};
  if (phase === 'locked') metrics.frontSignature = frontSignature(g, vn);
  if (blueprint) metrics.blueprintSignature = blueprint.signature;
  await atomicWrite(outMetricsPath, Buffer.from(JSON.stringify(metrics, null, 2)));
  return {
    ok: true,
    cacheHit: gen.cacheHit,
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
    metrics_path: outMetricsPath,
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
  if (quantMetrics.frontOnly === true) return writeFront(srcKit, outKit, viewsNodeId, payload, quantMetrics);
  for (const key of ['quant_score_pct', 'mirror_pair_score_pct', 'visual_hull_consistency_pct', 'xyz_box_closure_pct']) {
    const value = quantMetrics[key];
    if (!Number.isFinite(value) || value < 0 || value > 100) {
      throw Error(`Missing or invalid quantitative metric: ${key}`);
    }
  }

  const origBytes = await fs.readFile(srcKit);
  const {project: p, files} = await unpackProject(origBytes);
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
  const referenceSignature = auditReferenceSignature(g, vn);
  if (!blueprint && quantMetrics.referenceSignature !== referenceSignature) {
    throw Error('Missing or stale referenceSignature / 原画或设计图已更改，请重新审核');
  }
  if (!vKeys.every(k => vn.data?.views?.[k]?.sha256) || quantMetrics.viewsSignature !== computeViewsSignature(vn)) {
    throw Error('Views changed since quantitative audit / 视图已更改，请重新生成定量审核报告');
  }

  const phase = frontPhase(g, vn);
  if (phase !== 'off' && (phase !== 'locked' || quantMetrics.frontSignature !== frontSignature(g, vn))) {
    throw Error('Front approval required / 先审核当前正面，再做整组视图评分');
  }
  const {dimensionScores, score: vlmScore, failures} = visualEvidence(blueprint ? 'blueprint' : 'views', payload.dimensionScores);
  const styleRequired = hasStyleLock(g, vn);
  if (styleRequired && !quantMetrics.appearance?.profile) throw Error('Missing style comparison / 缺少画风对照报告');
  const style = styleRequired ? evaluateStyle(vKeys, payload.styleScores, quantMetrics.appearance) : undefined;
  if (style) {
    failures.push(...style.failures);
    if (dimensionScores.design_fidelity < 90) failures.push({code:'LOW_DESIGN_FIDELITY', severity:1, cause:'design_fidelity < 90'});
  }
  const viewEvidence = vn.type === 'balance_views' ? angleEvidence(vKeys, payload.viewEvidence) : undefined;
  // A group reviewer may diagnose an anchor conflict, but must never redraw the locked front.
  if (viewEvidence && hasCountConflict(viewEvidence.front)) {
    failures.push({code:'FRONT_COUNT_MISMATCH',view:'front',severity:1,cause:'Conflicting visible counts / 正面记录与原画可见数量矛盾',
      fixAction:'Review the evidence; preserve the locked front / 保留已锁定正面，人工复核数量'});
  }
  if (!files.has(auditReferenceNode(g, vn)?.data?.image?.path)) {
    failures.push({code: 'MISSING_REFERENCE', severity: 1, cause: 'No connected original/design / 缺少接线原画或设计图'});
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
    ...failures,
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

  const quantHardFail = (styleRequired && qScoreRaw < 85) || quantMetrics.mirror_pair_score_pct < 72 ||
    quantMetrics.visual_hull_consistency_pct < 74 ||
    quantMetrics.xyz_box_closure_pct < 72 || qScoreRaw < 72;
  const fatalDefect = failures.length || mismatch || quantMetrics.reference_comparison?.status === 'mismatch' ||
    (Array.isArray(quantMetrics.auto_defects) && quantMetrics.auto_defects.some(d => d?.blocking === true)) || allDefects.some(d =>
    /SIDE_MIRROR_NOT_FLIPPED|BACK_NOT_MIRRORED|BACK_JANUS_MIRROR_CLONE|TOP_BOTTOM_AXIS_FLIPPED|TOP_ORIENTATION_WRONG|MIRROR_NOT_FLIPPED|CROSS_VIEW_CONTRADICTION/i.test(d.code) ||
    (/NON_ORTHO_PERSPECTIVE|Z_LEVEL_MISALIGNED|DESIGN_DRIFT|STYLE_DRIFT|COLOR_DRIFT|COUNT_MISMATCH|MISSING_PART|EXTRA_PART|REFERENCE_APPEARANCE_MISMATCH|XYZ_ASPECT_MISMATCH|EMPTY_OR_BLANK_VIEW/i.test(d.code) && d.severity >= 0.7)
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
  for (const d of allDefects) {
    const k = String(d.view || '').trim().toLowerCase();
    // A fatal defect on a different angle must not promote every minor note.
    if (validViewSet.has(k) && d.severity >= 0.7) repairViewSet.add(k);
  }
  for (const sv of Array.isArray(quantMetrics?.suspect_views) ? quantMetrics.suspect_views : []) {
    const k = String(sv || '').trim().toLowerCase();
    if (validViewSet.has(k)) repairViewSet.add(k);
  }
  if (!repairViewSet.size && failures.some(d => d.code === 'LOW_DESIGN_FIDELITY')) repairViewSet.add('front');
  // Even an explicit group-level suggestion cannot unlock an approved front.
  if (phase === 'locked') repairViewSet.delete('front');
  const repairViews = passed ? [] : [...repairViewSet];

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
        reference_comparison: quantMetrics.reference_comparison ?? null,
        three_view_geometry: quantMetrics.three_view_geometry ?? null,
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
    referenceSignature,
    frontSignature: quantMetrics.frontSignature,
    style,
    viewEvidence,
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
  const restored = finishRepair(g, vn, auditEntry);
  vn.data.viewsAuditHistory = Array.isArray(vn.data.viewsAuditHistory) ? vn.data.viewsAuditHistory : [];
  vn.data.viewsAuditHistory.push(auditEntry);
  if (vn.data.viewsAuditHistory.length > 8) {
    vn.data.viewsAuditHistory = vn.data.viewsAuditHistory.slice(-8);
  }

  pruneUnusedGraphDocuments(p, files);
  const packed = await packProject(p, files);
  await commitProject(srcKit, outKit, origBytes, Buffer.from(packed.bytes));
  return {
    ok: true,
    output: outKit,
    viewsNodeId: vn.id,
    restored,
    viewsAudit: vn.data.viewsAudit,
  };
}

// Both the external CLI and built-in image providers must pass the same front lock,
// revision tracking and compare-before-commit checks.
export async function register2DOutputs(srcKit, outKit, origBytes, items, baseDir, assertCurrent = () => {}) {
    const {project: p, files} = await unpackProject(origBytes);
    const g = ensureNodeGraph(p);

    for (const item of items) {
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
      if (node.type === 'balance_views' && [3, 4, 6].includes(Number(item.viewCount))) {
        node.params.viewCount = Number(item.viewCount);
      }
      const requiredKeys = getViewKeysForNode(node);
      const allowedKeys = node.type === 'balance_views' ? [...new Set([...GRAPH_VIEWS_6, ...GRAPH_VIEWS_3])] : GRAPH_VIEWS_6;
      node.data.views ??= {};
      guardViewWrite(g, node, item);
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
          if (!node.data.viewsAuditHistory.some(h => h.evaluatedAt === node.data.viewsAudit.evaluatedAt && h.viewsSignature === node.data.viewsAudit.viewsSignature)) {
            node.data.viewsAuditHistory.push(node.data.viewsAudit);
          }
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
    assertCurrent();
    await commitProject(srcKit, outKit, origBytes, Buffer.from(packed.bytes));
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
    await register2DOutputs(srcKit, outKit, await fs.readFile(srcKit), cfg.nodes || [], baseDir);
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
    await commitProject(srcKit, outKit, origBytes, Buffer.from(packed.bytes));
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
    for (const item of cfg.nodes || []) {
      const target = getNode(p.nodeGraph, item.nodeId);
      const model = target?.type === 'model_scorer' ? resolveUpstreamMeshNode(p.nodeGraph, target.id) : target;
      if (!model || nodeStatus(p.nodeGraph, model.id).state === 'waiting') {
        throw Error(`Model requires approved upstream views / 建模需先完成并审核多视图: ${item.nodeId}`);
      }
      // The generating worker cannot grade its own FBX. Only synthetic offline fixtures inject reports.
      if (item.scoreReport && process.env.MORPHOGEM_NO_BLENDER !== '1') {
        throw Error('Use score-blender-node and write-scoring-audit / 模型注册不接受自评分，请独立渲染打分');
      }
    }
    const summary = await applyBlenderStageRegistration(p, files, cfg.nodes || [], baseDir, {waitPreviewGlb: false});
    pruneUnusedGraphDocuments(p, files);
    const packed = await packProject(p, files);
    await commitProject(srcKit, outKit, origBytes, Buffer.from(packed.bytes));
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
    await commitProject(srcKit, outKit, origBytes, Buffer.from(packed.bytes));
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
    await commitProject(srcKit, outKit, origBytes, Buffer.from(packed.bytes));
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
