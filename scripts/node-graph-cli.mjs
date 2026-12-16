#!/usr/bin/env node
/**
 * MorphoGem Clean-Room Node-Graph CLI
 *
 * Commands:
 *   node scripts/node-graph-cli.mjs export-inputs <project.mgem> <outDir>
 *   node scripts/node-graph-cli.mjs register-views <config.json> <output.mgem>
 *   node scripts/node-graph-cli.mjs register-meshes <config.json> <output.mgem>
 *   node scripts/node-graph-cli.mjs register-live2d <config.json> <project.mgem>
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {unpackProject, packProject, checkFBX, inspectImage} from '../public/mgem-project.mjs';
import {
  GRAPH_VIEWS_4,
  GRAPH_VIEWS_3,
  ensureNodeGraph,
  ensureGraphProportionSpec,
  getNode,
  isMeshNodeType,
  resolveUpstreamViewsNode,
  resolveGraphHeadBodyRatio,
  resolveNumericHeadBodyRatio,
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
  atomicWrite,
  generatePreviewGlbFromBuffer,
  PREVIEW_PROXY_MIN_BYTES,
} from '../server-blender.mjs';
import {
  generateRatioRulerGuide,
  generateMaskOverlayGuide,
} from './mask-and-ratio-guides.mjs';

async function measureFbxNormalization(fbxPath, targetHeight) {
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
        {windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe']}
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

export async function registerMeshCandidatesIntoNode(p, files, nodeId, specs, {replace = true, waitPreviewGlb = true} = {}) {
  const g = ensureNodeGraph(p);
  const node = getNode(g, nodeId);
  if (!node || !isMeshNodeType(node.type)) throw Error(`Tripo mesh/retexture node not found: ${nodeId}`);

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

async function main() {
  const [cmd, arg1, arg2] = process.argv.slice(2);
  if (cmd === 'export-inputs') {
    if (!arg1 || !arg2) throw Error('Usage: node scripts/node-graph-cli.mjs export-inputs <project.mgem> <outDir>');
    const kitBytes = await fs.readFile(path.resolve(arg1));
    const {project: p, files} = await unpackProject(kitBytes);
    const g = ensureNodeGraph(p);
    const outDir = path.resolve(arg2);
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
      if (n.type === 'part_views' && n.data?.maskImage?.path) {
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
      if (n.type === 'live2d_layers' && n.data?.masterImage?.path) {
        const bytes = files.get(n.data.masterImage.path);
        if (bytes) {
          const ext = path.extname(n.data.masterImage.path) || '.png';
          const outMasterFile = path.join(outDir, `${n.id}_master${ext}`);
          await fs.writeFile(outMasterFile, bytes);
          savedByNodeId.set(`${n.id}:master`, outMasterFile);
        }
      }
    }

    // Summarize connected inputs for any 2.5D Live2D layering nodes
    const live2dNodes = [];
    for (const n of g.nodes) {
      if (n.type !== 'live2d_layers') continue;
      const inEdges = incomingEdges(g, n.id);
      const srcEdge = inEdges.find(e => e.toPort === 'source');
      const styleEdge = inEdges.find(e => e.toPort === 'style');
      const rigOut = outgoingEdges(g, n.id, 'layers2d')[0];
      const rigNode = rigOut ? getNode(g, rigOut.toNode) : null;
      live2dNodes.push({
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
        sourceNodeId: srcEdge?.fromNode || null,
        sourcePath: srcEdge ? (savedByNodeId.get(srcEdge.fromNode) || null) : (savedByNodeId.get(`${n.id}:master`) || null),
        styleNodeId: styleEdge?.fromNode || null,
        stylePath: styleEdge ? (savedByNodeId.get(styleEdge.fromNode) || null) : null,
      });
    }

    // Generate Mask Highlight Overlays (`<partNodeId>_mask_overlay.png`) for all masked part_views nodes
    const maskGuides = [];
    for (const n of g.nodes) {
      if (n.type !== 'part_views') continue;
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

    console.log(JSON.stringify({
      projectId: p.id,
      projectName: p.name,
      headBodyRatio: globalRatio,
      proportionSpec: propSpec.enabled ? propSpec : null,
      proportionRulerPath,
      maskGuides,
      live2dNodes,
      inputs: exported,
    }, null, 2));
    return;
  }

  if (cmd === 'register-views') {
    if (!arg1 || !arg2) throw Error('Usage: node scripts/node-graph-cli.mjs register-views <config.json> <output.mgem>');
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
      if (!node || !['part_views', 'balance_views'].includes(node.type)) {
        throw Error(`View node not found: ${item.nodeId}`);
      }
      const keys = node.type === 'balance_views' ? GRAPH_VIEWS_3 : GRAPH_VIEWS_4;
      node.data.views ??= {};
      for (const k of keys) {
        if (!item.views?.[k]) continue;
        const imgAbs = path.resolve(baseDir, item.views[k]);
        const imgBytes = new Uint8Array(await fs.readFile(imgAbs));
        const ext = path.extname(imgAbs).slice(1) || 'png';
        const info = await inspectImage(imgBytes, ext);
        const doc = await registerGraphDocument(p, files, path.basename(imgAbs), imgBytes, `${node.id}-${k}`);
        node.data.views[k] = {...doc, mime: info.mime, width: info.width, height: info.height};
      }
      if (keys.every(k => node.data.views?.[k]?.sha256)) {
        node.data.completedStamp = nodeInputStamp(g, node.id);
      }
    }

    pruneUnusedGraphDocuments(p, files);
    const packed = await packProject(p, files);
    await atomicWrite(outKit, Buffer.from(packed.bytes));
    console.log(outKit);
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
