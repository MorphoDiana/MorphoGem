#!/usr/bin/env node
/**
 * MorphoGem Native In-App Blender Operations CLI
 *
 * Replaces external cross-app MCP / copy-paste workflows with direct local execution:
 *   - run-bmesh --script <file.py> --blend <out.blend> --out-fbx <out.fbx> [--part-id id] [--symmetry-x] [--clear] [--prefer-live]
 *   - apply-uv-coloring <project.mgem> <modelNodeId> <workDir> [--output <out.mgem>] [--tex-size 1024]
 *   - apply-pbr-material <project.mgem> <modelNodeId> <workDir> [--output <out.mgem>]
 *   - clay-assembly-check <project.mgem> <workDir> [--out-preview <preview.png>]
 *   - write-scoring-audit <project.mgem> <scorerOrModelNodeId> <auditJsonPath> [--output <out.mgem>]
 */
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {unpackProject, packProject} from '../public/mgem-project.mjs';
import {
  BLENDER_MODEL_STAGES,
  GRAPH_VIEWS_4,
  ensureNodeGraph,
  getNode,
  getViewKeysForNode,
  viewsAuditPassed,
  hasStyleLock,
  resolveUpstreamMeshNode,
  resolveUpstreamViewsNode,
  resolveDownstreamScorerNode,
  connectedClayAssemblyParts,
  pruneUnusedGraphDocuments,
} from '../public/node-graph.mjs';
import {findBlender} from '../server-blender.mjs';
import {commitProject} from './audit-artifacts.mjs';
import {advanceApprovedStage, applyBlenderStageRegistration, invalidateStageCompletion} from './node-graph-cli.mjs';

const CLI_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LIVE_BRIDGE_PORT = Number(process.env.ATOMIC_BLENDER_MCP_PORT || 9879);

function pingLiveBridge(timeoutMs = 350) {
  return new Promise(resolve => {
    let settled = false;
    const finish = ok => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    const sock = net.createConnection({host: '127.0.0.1', port: LIVE_BRIDGE_PORT});
    sock.setTimeout(timeoutMs);
    let buf = '';
    sock.on('connect', () => {
      sock.write('{"cmd":"ping"}\n');
    });
    sock.on('data', chunk => {
      buf += chunk.toString('utf8');
      if (buf.includes('\n')) {
        try {
          const parsed = JSON.parse(buf.trim());
          sock.destroy();
          finish(Boolean(parsed?.ok));
        } catch {
          sock.destroy();
          finish(false);
        }
      }
    });
    sock.on('timeout', () => {
      sock.destroy();
      finish(false);
    });
    sock.on('error', () => {
      sock.destroy();
      finish(false);
    });
  });
}

function execLiveBridge(code, savePath = '', timeoutMs = 240000) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({host: '127.0.0.1', port: LIVE_BRIDGE_PORT});
    sock.setTimeout(timeoutMs);
    let buf = '';
    let settled = false;
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      if (err) reject(err);
      else resolve(val);
    };
    sock.on('connect', () => {
      sock.write(`${JSON.stringify({cmd: 'exec', code, save_path: savePath})}\n`);
    });
    sock.on('data', chunk => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl >= 0) {
        try {
          done(null, JSON.parse(buf.slice(0, nl).trim()));
        } catch (err) {
          done(err);
        }
      }
    });
    sock.on('timeout', () => done(Error('Live Blender bridge execution timed out')));
    sock.on('error', err => done(err));
  });
}

function runBlenderProcess(blenderExe, args, timeoutMs = 360000) {
  return new Promise((resolve, reject) => {
    const child = spawn(blenderExe, args, {
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8'},
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => { stdout = (stdout + d).slice(-8000); });
    child.stderr.on('data', d => { stderr = (stderr + d).slice(-8000); });
    const timer = setTimeout(() => {
      child.kill();
      reject(Error(`Blender operation timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    child.on('error', err => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', code => {
      clearTimeout(timer);
      if (code === 0) {
        resolve({stdout, stderr});
      } else {
        const combined = [stderr.trim(), stdout.trim()].filter(Boolean).join('\n');
        reject(Error(combined || `Blender exited with code ${code}`));
      }
    });
  });
}

function getFlagValue(args, name, fallback = '') {
  const idx = args.indexOf(name);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return fallback;
}

export async function runBmeshInBlender({
  scriptPath,
  scriptCode,
  blendPath,
  outFbxPath,
  partId = 'part_01',
  symmetryX = false,
  clearExisting = false,
  preferLive = false,
} = {}) {
  const userCode = typeof scriptCode === 'string' && scriptCode.length > 0
    ? scriptCode
    : await fs.readFile(path.resolve(scriptPath), 'utf8');

  const absBlend = path.resolve(blendPath);
  const absFbx = path.resolve(outFbxPath);
  await fs.mkdir(path.dirname(absBlend), {recursive: true});
  await fs.mkdir(path.dirname(absFbx), {recursive: true});

  const innerCode = [
    'import math, os, sys, bpy, bmesh',
    'from mathutils import Vector, Matrix, Euler',
    `if ${JSON.stringify(CLI_REPO_ROOT)} not in sys.path:`,
    `    sys.path.insert(0, ${JSON.stringify(CLI_REPO_ROOT)})`,
    'from atomic_blender_mcp import blender_atomic_ops as ao',
    'from atomic_blender_mcp import sculpt_cutout_ops as sco',
    clearExisting
      ? 'ao.clear_atomic_scene()'
      : `old_obj = ao.get_part_object(${JSON.stringify(partId)})\nif old_obj is not None:\n    bpy.data.objects.remove(old_obj, do_unlink=True)`,
    '_ns = {',
    '    "bpy": bpy, "bmesh": bmesh, "math": math,',
    '    "Vector": Vector, "Matrix": Matrix, "Euler": Euler,',
    `    "ao": ao, "sco": sco, "PART_ID": ${JSON.stringify(partId)}, "SYMMETRY_X": ${symmetryX ? 'True' : 'False'},`,
    '}',
    `exec(${JSON.stringify(userCode)}, _ns)`,
    `os.makedirs(os.path.dirname(${JSON.stringify(absFbx)}), exist_ok=True)`,
    `bpy.ops.export_scene.fbx(filepath=${JSON.stringify(absFbx)}, use_selection=False, path_mode="COPY", embed_textures=False)`,
    '_parts = [{"name": o.name, "vertices": len(o.data.vertices), "faces": len(o.data.polygons)} for o in bpy.data.objects if o.type == "MESH"]',
    `RESULT = {"ok": os.path.isfile(${JSON.stringify(absFbx)}), "fbxPath": ${JSON.stringify(absFbx)}, "blendPath": ${JSON.stringify(absBlend)}, "parts": _parts}`,
  ].join('\n');

  if (preferLive && await pingLiveBridge()) {
    const liveRes = await execLiveBridge(innerCode, absBlend);
    if (liveRes?.ok) return liveRes;
  }

  const blender = await findBlender();
  if (!blender) {
    throw Error('未检测到本机 Blender 可执行文件，请在右上角「⚙ 设置」中配置 blender.exe 后重试。');
  }

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mgem-bmesh-'));
  try {
    const resJsonPath = path.join(tmp, 'result.json');
    const runnerPath = path.join(tmp, 'runner.py');
    const wrapper = [
      'import json, os, sys, traceback, bpy',
      `sys.path.insert(0, ${JSON.stringify(CLI_REPO_ROOT)})`,
      'RESULT = {"ok": True}',
      'try:',
      `    _ns = {"__name__": "__atomic_exec__", "RESULT": RESULT}`,
      `    exec(${JSON.stringify(innerCode)}, _ns)`,
      '    if "RESULT" in _ns and isinstance(_ns["RESULT"], dict):',
      '        RESULT = _ns["RESULT"]',
      `    os.makedirs(os.path.dirname(${JSON.stringify(absBlend)}), exist_ok=True)`,
      `    bpy.ops.wm.save_as_mainfile(filepath=${JSON.stringify(absBlend)})`,
      'except Exception as exc:',
      '    tb = traceback.format_exc()',
      '    sys.stderr.write(tb + "\\n")',
      '    RESULT = {"ok": False, "error": str(exc), "traceback": tb}',
      `with open(${JSON.stringify(resJsonPath)}, "w", encoding="utf-8") as _fh:`,
      '    json.dump(RESULT, _fh, ensure_ascii=False)',
      'if not RESULT.get("ok"):',
      '    sys.exit(1)',
    ].join('\n');

    await fs.writeFile(runnerPath, wrapper, 'utf8');
    const args = ['--background'];
    if (!clearExisting && fsSync.existsSync(absBlend)) {
      args.push(absBlend);
    } else {
      args.push('--factory-startup', '--disable-autoexec');
    }
    args.push('--python-exit-code', '1', '--python', runnerPath);

    try {
      await runBlenderProcess(blender, args);
    } catch (procErr) {
      if (fsSync.existsSync(resJsonPath)) {
        try {
          const resData = JSON.parse(await fs.readFile(resJsonPath, 'utf8'));
          if (resData?.error) throw Error(`${resData.error}\n${resData.traceback || ''}`.trim());
        } catch (parseOrWrappedErr) {
          if (parseOrWrappedErr !== procErr && parseOrWrappedErr?.name !== 'SyntaxError') {
            throw parseOrWrappedErr;
          }
        }
      }
      throw procErr;
    }
    const out = JSON.parse(await fs.readFile(resJsonPath, 'utf8'));
    if (!out?.ok) throw Error(out?.error || 'Blender BMesh script failed');
    return out;
  } finally {
    await fs.rm(tmp, {recursive: true, force: true}).catch(() => {});
  }
}

async function collectTextureFilesForFbx(dirCandidates = []) {
  const seen = new Set();
  const out = [];
  for (const dir of dirCandidates) {
    if (!dir || !fsSync.existsSync(dir)) continue;
    let entries = [];
    try {
      entries = await fs.readdir(dir, {withFileTypes: true});
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isFile()) continue;
      if (!/\.(png|jpe?g|webp|tga)$/i.test(ent.name)) continue;
      const abs = path.join(dir, ent.name);
      const key = ent.name.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        out.push(abs);
      }
    }
  }
  return out;
}

async function runLookdevStageOnNode(projectPath, modelNodeId, workDir, outputMgemPath, mode, texSize, preview) {
  const blender = await findBlender();
  if (!blender) {
    throw Error('未检测到本机 Blender 可执行文件，请在右上角「⚙ 设置」中配置 blender.exe 后再执行 UV/上色/材质管线。');
  }

  const srcKit = path.resolve(projectPath);
  const wDir = path.resolve(workDir);
  const refDir = path.join(wDir, 'refs');
  const meshDir = path.join(wDir, 'mesh');
  await Promise.all([
    fs.mkdir(wDir, {recursive: true}),
    fs.mkdir(refDir, {recursive: true}),
    fs.mkdir(meshDir, {recursive: true}),
  ]);

  const origBytes = await fs.readFile(srcKit);
  const {project: p, files} = await unpackProject(origBytes);
  const g = ensureNodeGraph(p);
  const rawNode = getNode(g, modelNodeId);
  const modelNode = rawNode?.type === 'model_scorer' ? resolveUpstreamMeshNode(g, rawNode.id) : rawNode;
  if (!modelNode || modelNode.type !== 'blender_model') {
    throw Error(`blender_model node not found: ${modelNodeId}`);
  }
  const scorerNode = resolveDownstreamScorerNode(g, modelNode.id);
  const pvNode = resolveUpstreamViewsNode(g, modelNode.id);

  const cands = modelNode.data?.candidates || [];
  const selCand = cands.find(c => c.id === modelNode.data?.selectedId) || cands[0];
  if (!selCand?.path || !files.has(selCand.path)) {
    throw Error(`建模节点 ${modelNode.id} 尚未生成白模 FBX，请先在「做白模」会话完成白模后再展 UV 上色。`);
  }

  const fbxIn = path.join(meshDir, path.basename(selCand.path));
  await fs.writeFile(fbxIn, files.get(selCand.path));
  const stagedResPaths = [];
  for (const r of selCand.resources || []) {
    if (r?.path && files.has(r.path)) {
      const dest = path.join(meshDir, path.basename(r.path));
      await fs.writeFile(dest, files.get(r.path));
      stagedResPaths.push(dest);
    }
  }

  const refMap = {};
  const viewKeys = pvNode ? getViewKeysForNode(pvNode) : GRAPH_VIEWS_4;
  for (const vk of viewKeys) {
    const doc = pvNode?.data?.views?.[vk];
    if (!doc?.path || !files.has(doc.path)) continue;
    const ext = path.extname(doc.path) || '.png';
    const dest = path.join(refDir, `ref_${vk}${ext}`);
    await fs.writeFile(dest, files.get(doc.path));
    refMap[vk] = dest;
  }
  const availViews = Object.keys(refMap);
  if (availViews.length !== viewKeys.length || (pvNode?.params?.enableViewsAudit && !pvNode.data?.confirmed && !viewsAuditPassed(pvNode, g))) {
    throw Error(`建模节点 ${modelNode.id} 缺少完整或审核通过的多方向视图 / Complete and approve the required views first.`);
  }

  const refJsonPath = path.join(wDir, 'refs_map.json');
  await fs.writeFile(refJsonPath, JSON.stringify(refMap, null, 2), 'utf8');

  const stage = mode === 'apply_material' ? 'material' : 'coloring';
  const outFbx = path.join(wDir, `${modelNode.id}_${stage}.fbx`);
  const lookdevScript = path.join(CLI_REPO_ROOT, 'atomic_blender_mcp', 'lookdev_pipeline.py');

  const blenderArgs = [
    '--background', '--factory-startup', '--disable-autoexec', '--python-exit-code', '1',
    '--python', lookdevScript, '--',
    '--mode', mode,
    '--fbx', fbxIn,
    '--stage', stage,
    '--views', (availViews.length ? availViews : GRAPH_VIEWS_4).join(','),
    '--out_dir', wDir,
    '--out_fbx', outFbx,
    '--tex_size', String(texSize),
    '--resolution', '512',
    '--samples', '20',
  ];
  // The scoring worker renders the exported FBX. Avoid a second full set of pre-export renders.
  if (!preview) blenderArgs.push('--skip-preview');
  if (mode === 'apply_coloring' && hasStyleLock(g, pvNode)) blenderArgs.push('--derive-albedo');
  if (availViews.length > 0) {
    blenderArgs.push('--ref_views_json', refJsonPath);
  }
  await runBlenderProcess(blender, blenderArgs);

  const manifest = JSON.parse(await fs.readFile(path.join(wDir, 'blender_render_manifest.json'), 'utf8'));
  const fbmDir = path.join(wDir, `${path.basename(outFbx, path.extname(outFbx))}.fbm`);
  const resourcePaths = [];
  if (manifest.albedo_texture && fsSync.existsSync(manifest.albedo_texture)) {
    resourcePaths.push(manifest.albedo_texture);
  }
  const extraTex = await collectTextureFilesForFbx([fbmDir, meshDir]);
  for (const tp of extraTex) {
    if (!resourcePaths.some(x => path.basename(x).toLowerCase() === path.basename(tp).toLowerCase())) {
      resourcePaths.push(tp);
    }
  }

  const summaries = await applyBlenderStageRegistration(
    p,
    files,
    [{
      nodeId: modelNode.id,
      scorerNodeId: scorerNode?.id || '',
      stage,
      fbx: outFbx,
      resources: resourcePaths,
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
    mode,
    stage,
    modelNodeId: modelNode.id,
    scorerNodeId: scorerNode?.id || null,
    outFbx,
    albedoTexture: manifest.albedo_texture || null,
    upgradedMaterials: manifest.upgraded_materials || 0,
    renderedViews: manifest.rendered_views || {},
    registration: summaries[0] || null,
    packedBytes: packed.bytes,
  };
}

export async function runApplyUvColoringNode(projectPath, modelNodeId, workDir, outputMgemPath = '', {texSize = 1024, preview = false} = {}) {
  return runLookdevStageOnNode(projectPath, modelNodeId, workDir, outputMgemPath, 'apply_coloring', texSize, preview);
}

export async function runApplyPbrMaterialNode(projectPath, modelNodeId, workDir, outputMgemPath = '', {preview = false} = {}) {
  return runLookdevStageOnNode(projectPath, modelNodeId, workDir, outputMgemPath, 'apply_material', 1024, preview);
}

export async function runClayAssemblyCheck(projectPath, workDir, {outPreview = ''} = {}) {
  const blender = await findBlender();
  if (!blender) {
    throw Error('未检测到本机 Blender 可执行文件，无法执行白模空间穿模检测。');
  }
  const wDir = path.resolve(workDir);
  await fs.mkdir(wDir, {recursive: true});
  const origBytes = await fs.readFile(path.resolve(projectPath));
  const {project: p, files} = await unpackProject(origBytes);
  const g = ensureNodeGraph(p);
  const parts = connectedClayAssemblyParts(g, null);

  const manifestParts = [];
  for (const pt of parts) {
    if (!pt.hasClayMesh || !pt.candidate?.path || !files.has(pt.candidate.path)) continue;
    const destFbx = path.join(wDir, `${pt.meshNodeId}.fbx`);
    await fs.writeFile(destFbx, files.get(pt.candidate.path));
    const pl = p.placements?.[pt.meshNodeId] || {position: [0, 0, 0.85], rotation: [0, 0, 0], scale: 1};
    manifestParts.push({
      nodeId: pt.meshNodeId,
      partLabel: pt.partLabel,
      fbx: destFbx,
      position: pl.position,
      rotation: pl.rotation,
      scale: pl.scale,
    });
  }

  const manifestJson = path.join(wDir, 'assembly_parts.json');
  const outJson = path.join(wDir, 'bvh_report.json');
  const previewPath = outPreview ? path.resolve(outPreview) : '';
  await fs.writeFile(manifestJson, JSON.stringify({parts: manifestParts, outPreview: previewPath}, null, 2), 'utf8');

  const pyFile = path.join(wDir, 'check_clay_asm.py');
  const pyCode = [
    'import json, math, os, sys, bpy',
    'from mathutils import Euler, Vector',
    `sys.path.insert(0, ${JSON.stringify(CLI_REPO_ROOT)})`,
    'from atomic_blender_mcp import blender_atomic_ops as ao',
    'from atomic_blender_mcp import lookdev_pipeline as lp',
    'ao.clear_atomic_scene()',
    `cfg = json.loads(open(${JSON.stringify(manifestJson)}, encoding="utf-8").read())`,
    'imported_meshes = []',
    'for idx, item in enumerate(cfg.get("parts") or []):',
    '    before = set(bpy.data.objects.keys())',
    '    bpy.ops.import_scene.fbx(filepath=item["fbx"], use_image_search=False, use_anim=False)',
    '    new_objs = [bpy.data.objects[k] for k in bpy.data.objects.keys() if k not in before]',
    '    meshes = [o for o in new_objs if o.type == "MESH"]',
    '    pos = item.get("position") or [0, 0, 0.85]',
    '    rot = item.get("rotation") or [0, 0, 0]',
    '    sc = float(item.get("scale") or 1.0)',
    '    for m in meshes:',
    '        m.name = ao.part_obj_name(f"{item[\'nodeId\']}_{idx}")',
    '        m.location = Vector((float(pos[0]), float(pos[1]), float(pos[2])))',
    '        m.rotation_euler = Euler((math.radians(float(rot[0])), math.radians(float(rot[1])), math.radians(float(rot[2]))), "XYZ")',
    '        m.scale = Vector((sc, sc, sc))',
    '        imported_meshes.append(m)',
    'report = ao.check_scene_contacts_bvh() if imported_meshes else {"ok": True, "contacts": [], "parts": []}',
    'out_preview = cfg.get("outPreview") or ""',
    'if out_preview and imported_meshes:',
    '    os.makedirs(os.path.dirname(os.path.abspath(out_preview)), exist_ok=True)',
    '    rendered = lp.render_orthographic_stage_views(imported_meshes, os.path.dirname(os.path.abspath(out_preview)), stage="clay", views=["front"], resolution=512, samples=16)',
    '    if rendered.get("front") and os.path.abspath(rendered["front"]) != os.path.abspath(out_preview):',
    '        import shutil; shutil.copyfile(rendered["front"], out_preview)',
    `open(${JSON.stringify(outJson)}, "w", encoding="utf-8").write(json.dumps({"ok": True, "partCount": len(imported_meshes), "bvh": report, "previewPng": out_preview if (out_preview and os.path.isfile(out_preview)) else ""}, ensure_ascii=False, indent=2))`,
  ].join('\n');
  await fs.writeFile(pyFile, pyCode, 'utf8');

  await runBlenderProcess(blender, [
    '--background', '--factory-startup', '--disable-autoexec', '--python-exit-code', '1', '--python', pyFile,
  ]);
  return JSON.parse(await fs.readFile(outJson, 'utf8'));
}

export async function runWriteScoringAudit(projectPath, scorerOrModelNodeId, auditJsonOrObj, outputMgemPath = '') {
  const srcKit = path.resolve(projectPath);
  const origBytes = await fs.readFile(srcKit);
  const {project: p, files} = await unpackProject(origBytes);
  const g = ensureNodeGraph(p);

  const rawTarget = getNode(g, scorerOrModelNodeId);
  if (!rawTarget) throw Error(`Target scorer/model node not found: ${scorerOrModelNodeId}`);
  const scorerNode = rawTarget.type === 'model_scorer'
    ? rawTarget
    : resolveDownstreamScorerNode(g, rawTarget.id);
  if (!scorerNode || scorerNode.type !== 'model_scorer') {
    throw Error(`Could not resolve model_scorer node for: ${scorerOrModelNodeId}`);
  }

  const rawAudit = typeof auditJsonOrObj === 'string'
    ? JSON.parse(await fs.readFile(path.resolve(auditJsonOrObj), 'utf8'))
    : (auditJsonOrObj || {});

  if (typeof rawAudit?.passedVerdict !== 'boolean') {
    throw Error('passedVerdict must be a boolean');
  }
  const modelNode = resolveUpstreamMeshNode(g, scorerNode.id);
  if (modelNode?.type !== 'blender_model') throw Error('Missing upstream blender_model');
  // Auto-advance changes the model stage before the visual audit arrives.
  const evaluatedStage = scorerNode.data?.evaluatedStage || modelNode.params.stage;
  if (!BLENDER_MODEL_STAGES.includes(evaluatedStage) ||
      [rawAudit.evaluatedStage, rawAudit.stage].some(s => s !== undefined && s !== evaluatedStage)) {
    throw Error(`Scoring audit stage mismatch: expected evaluatedStage ${evaluatedStage}`);
  }

  if (rawAudit.iteration !== undefined && rawAudit.iteration !== scorerNode.data?.iteration) {
    throw Error('Stale scoring audit / 评分轮次已更改');
  }
  const auditRecord = {
    iteration: scorerNode.data?.iteration,
    summary: String(rawAudit.auditSummary || rawAudit.summary || '').trim().slice(0, 1200),
    passedVerdict: rawAudit.passedVerdict,
    repairActions: Array.isArray(rawAudit.repairActions)
      ? rawAudit.repairActions.map(s => String(s || '').trim().slice(0, 400)).filter(Boolean).slice(0, 12)
      : [],
    recommendedFixPrompt: String(rawAudit.recommendedFixPrompt || '').trim().slice(0, 1500),
    evaluatedStage,
    updatedAt: new Date().toISOString(),
  };

  scorerNode.data ??= {};
  scorerNode.data.aiAudit = auditRecord;
  if (auditRecord.passedVerdict && scorerNode.data.auditRequired) {
    advanceApprovedStage(g, modelNode, scorerNode, evaluatedStage);
  } else if (!auditRecord.passedVerdict) {
    // Preserve the quantitative score and history. Only a fresh score can advance again.
    scorerNode.data.passed = false;
    scorerNode.data.allStagesPassed = false;
    invalidateStageCompletion(modelNode, evaluatedStage);
    if (BLENDER_MODEL_STAGES.indexOf(modelNode.params.stage) > BLENDER_MODEL_STAGES.indexOf(evaluatedStage)) {
      modelNode.params.stage = evaluatedStage;
    }
  }

  pruneUnusedGraphDocuments(p, files);
  const packed = await packProject(p, files);
  const outPath = outputMgemPath ? path.resolve(outputMgemPath) : srcKit;
  await commitProject(srcKit, outPath, origBytes, Buffer.from(packed.bytes));

  return {
    ok: true,
    scorerNodeId: scorerNode.id,
    aiAudit: auditRecord,
    output: outPath,
    packedBytes: packed.bytes,
  };
}

async function main() {
  const args = process.argv.slice(2);
  const cmd = args[0];

  if (cmd === 'run-bmesh') {
    const scriptPath = getFlagValue(args, '--script');
    const blendPath = getFlagValue(args, '--blend');
    const outFbxPath = getFlagValue(args, '--out-fbx');
    if (!scriptPath || !blendPath || !outFbxPath) {
      throw Error('Usage: node scripts/blender-ops-cli.mjs run-bmesh --script <file.py> --blend <out.blend> --out-fbx <out.fbx> [--part-id id] [--symmetry-x] [--clear] [--prefer-live]');
    }
    const res = await runBmeshInBlender({
      scriptPath,
      blendPath,
      outFbxPath,
      partId: getFlagValue(args, '--part-id', 'part_01'),
      symmetryX: args.includes('--symmetry-x'),
      clearExisting: args.includes('--clear'),
      preferLive: args.includes('--prefer-live'),
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'apply-uv-coloring') {
    const [, projArg, nodeArg, workArg] = args;
    if (!projArg || !nodeArg || !workArg) {
      throw Error('Usage: node scripts/blender-ops-cli.mjs apply-uv-coloring <project.mgem> <modelNodeId> <workDir> [--output <out.mgem>] [--tex-size 1024]');
    }
    const outMgem = getFlagValue(args, '--output', projArg);
    const texSize = Number(getFlagValue(args, '--tex-size', '1024')) === 2048 ? 2048 : 1024;
    const res = await runApplyUvColoringNode(projArg, nodeArg, workArg, outMgem, {texSize, preview: args.includes('--preview')});
    const {packedBytes: _ignored, ...printable} = res;
    console.log(JSON.stringify(printable, null, 2));
    return;
  }

  if (cmd === 'apply-pbr-material') {
    const [, projArg, nodeArg, workArg] = args;
    if (!projArg || !nodeArg || !workArg) {
      throw Error('Usage: node scripts/blender-ops-cli.mjs apply-pbr-material <project.mgem> <modelNodeId> <workDir> [--output <out.mgem>]');
    }
    const outMgem = getFlagValue(args, '--output', projArg);
    const res = await runApplyPbrMaterialNode(projArg, nodeArg, workArg, outMgem, {preview: args.includes('--preview')});
    const {packedBytes: _ignored, ...printable} = res;
    console.log(JSON.stringify(printable, null, 2));
    return;
  }

  if (cmd === 'clay-assembly-check') {
    const [, projArg, workArg] = args;
    if (!projArg || !workArg) {
      throw Error('Usage: node scripts/blender-ops-cli.mjs clay-assembly-check <project.mgem> <workDir> [--out-preview <preview.png>]');
    }
    const outPreview = getFlagValue(args, '--out-preview', '');
    const res = await runClayAssemblyCheck(projArg, workArg, {outPreview});
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'write-scoring-audit') {
    const [, projArg, nodeArg, auditArg] = args;
    if (!projArg || !nodeArg || !auditArg) {
      throw Error('Usage: node scripts/blender-ops-cli.mjs write-scoring-audit <project.mgem> <scorerOrModelNodeId> <auditJsonPath> [--output <out.mgem>]');
    }
    const outMgem = getFlagValue(args, '--output', projArg);
    const res = await runWriteScoringAudit(projArg, nodeArg, auditArg, outMgem);
    const {packedBytes: _ignored, ...printable} = res;
    console.log(JSON.stringify(printable, null, 2));
    return;
  }

  throw Error(`Unknown command: ${cmd}`);
}

if (
  import.meta.url === `file:///${(process.argv[1] || '').replace(/\\/g, '/')}` ||
  path.resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)
) {
  main().catch(err => {
    console.error(err?.message || String(err));
    process.exitCode = 1;
  });
}
