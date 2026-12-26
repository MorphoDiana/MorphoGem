// MorphoGem Clean-Room Bilingual Node-Graph AI Prompt Generator (zh-CN & en ONLY)
import {
  GRAPH_VIEWS_4,
  GRAPH_VIEWS_3,
  ensureNodeGraph,
  ensureGraphProportionSpec,
  getNode,
  incomingEdges,
  outgoingEdges,
  nodeStatus,
  resolveGraphHeadBodyRatio,
  resolveNumericHeadBodyRatio,
} from './node-graph.mjs';
import {normalizeLocale, live2dMorphologyLabel} from './i18n.mjs';

const AI_GENERATION_NODE_TYPES = new Set(['part_views', 'balance_views', 'live2d_layers', 'live2d_rig']);

const GENERIC_PART_NAMES = new Set([
  '新部件',
  '自定义部件',
  '新自定义部件',
  '新拆分部件',
  '未命名',
  '未命名部件',
  'New Part',
  'Custom Part',
  'Untitled Part',
]);

function craftRulesForPart(node, isEn) {
  if (node.type === 'balance_views') {
    return [
      isEn
        ? 'Full-Body Assembly Proportion Guide: Draw the assembled character (head + hair + outfit body + attached wings/props) in the exact same T/A pose as the body branch; `side` is the character-right profile facing right (`-->`), used as the metric scale ruler in the 3D Assembly Viewport.'
        : '全身合体比例标尺：完整画出头+发+服装身体（及已选翅膀/武器的装配关系），保持与身体拆件节点完全一致的 T/A 姿态；`side` 为角色自身右侧面（面朝画面右方 `-->`），用于后续 3D 合体视口对齐真实头身比与挂载位置。',
    ];
  }
  const n = `${node.params?.partName || ''} ${node.params?.promptHint || ''}`.toLowerCase();
  const rules = [];

  if (GENERIC_PART_NAMES.has((node.params?.partName || '').trim()) && !(node.params?.promptHint || '').trim()) {
    rules.push(
      isEn
        ? '⚠️ Generic node name detected: briefly ask the user what specific part or prop this node should extract before spending image generation quota.'
        : '⚠️ 当前节点名称仍为默认泛称，开始消耗算力生图前请先简短询问用户确认该节点具体想拆出的目标（如整体角色全身、手持道具或具体部位）。'
    );
  }
  if (/裸脸|裸头|光头|脸|面部|face|bare\s*head/.test(n) && !/发|hair/.test(n)) {
    rules.push(
      isEn
        ? 'Hairless Bare Head Contract: Strip 100% of bangs, sidelocks, back hair, and headwear; reconstruct a clean rounded cranium, forehead, facial features, and both ears; end cleanly under the jaw with no collar or shoulders.'
        : '无发裸脸标准：100% 剥离全部前后头发、刘海、鬓角与头饰，合理补全完整圆润的光头颅骨轮廓、额头、五官与左右双耳；底部不含衣领与肩膀。'
    );
  } else if (/发|马尾|刘海|辫|髻|hair|ponytail|twintail/.test(n) && !/含发头|整体/.test(n)) {
    rules.push(
      isEn
        ? 'Isolated Hair Shell Contract: Hollow out 100% of facial skin, eyes, ears, and neck/torso (leave a clean inner skull cavity to prevent clipping); group stray 1px flyaways into solid volumetric locks so 3D mesh reconstruction stays watertight.'
        : '独立头发标准：彻底挖空面部五官、耳朵与颈部躯干皮肤（内部保留干净头壳内腔防穿模）；将细碎飞丝聚拢为有明确体积厚度的闭合发束块面，防止 3D 重建碎裂。'
    );
  } else if (/头|head/.test(n)) {
    rules.push(
      isEn
        ? 'Isolated Head Contract: Keep facial features, full hair, and hair ornaments intact; cleanly remove the neck, collarbones, and outfit collar (the body part provides the neck cylinder plug).'
        : '独立头部标准：完整保留五官、全部前后头发与发饰，干净去除脖子、锁骨与身体衣领（由身体部件保留脖子柱体向上插接）。'
    );
  }
  if (/外裙|长裙|裙壳|披风|斗篷|外袍|skirt|cape|cloak/.test(n) && !/身|体|body/.test(n)) {
    rules.push(
      isEn
        ? 'Hollow Outer Garment Contract: Render only the standalone hollow skirt/cape shell; hollow out legs, boots, and inner torso completely.'
        : '中空外装标准：仅绘制独立中空裙装/披风外壳，内部挖空不包含双腿、鞋靴或上半身躯干。'
    );
  } else if (/身|体|上衣|下装|服装|汉服|素体|body|outfit|torso|upper|lower/.test(n)) {
    rules.push(
      isEn
        ? 'Clothed Torso Contract: Remove head, long hair, handheld props, and large back wings; keep a smooth cylindrical neck stump on top for head assembly; reconstruct chest/back garment details occluded by hair or arms; maintain clear transparent gaps under armpits, inside wide sleeves, and between shoes.'
        : '着装躯干标准：去除头部、长发、手持道具与背部大翅膀，顶部保留完整圆柱形脖子以便插接头部；脑补还原原画中被道具/头发/翅膀遮挡的胸腹衣襟与后背剪裁；腋下、袖口内侧及双鞋之间必须留出清晰透明间隙防网格粘连。'
    );
  }
  if (/翼|翅膀|背饰|光环|法环|wing|halo/.test(n)) {
    rules.push(
      isEn
        ? 'Wings / Back Attachment Contract: Remove character head and body; draw paired wings horizontally symmetric in front/back views and depict real structural depth/thickness in left/right profile views (never a flat 1px sheet).'
        : '翅膀/背饰标准：移除人物头身，成对翅膀以左右对称水平展开姿态绘制，保留根部连接结构与侧面合理厚度（切忌画成 1px 薄纸片）。'
    );
  }
  if (/剑|刀|枪|弓|杖|盾|扇|武器|道具|weapon|sword|staff|prop/.test(n)) {
    rules.push(
      isEn
        ? 'Weapon / Prop Contract: Completely remove gripping fingers and character limbs; reconstruct the full hilt/grip; orient the primary axis strictly 90° vertical at canvas center (never diagonal) and show true cross-sectional thickness in profile views.'
        : '武器/道具标准：彻底移除握持的手指与人物身体，完整还原握柄与护手；长杆/对称器物主轴必须严格 90° 垂直居中立放（切勿斜放），侧面交代真实厚度。'
    );
  }
  if (!rules.length) {
    rules.push(
      isEn
        ? 'Clean Part Isolation Contract: Render only the specified target component, strip occluding neighbor parts completely, and faithfully reconstruct occluded back/inner surfaces.'
        : '独立部件去遮挡标准：仅绘制节点名称指定的目标主体，彻底剥离其他部件遮挡并按原设计逻辑完整补全背面与被挡结构。'
    );
  }
  return rules;
}

function resolveAiTargets(graph, targetNodeIds = null) {
  const candidates = (graph?.nodes || []).filter(n => AI_GENERATION_NODE_TYPES.has(n.type));
  let targets = Array.isArray(targetNodeIds) && targetNodeIds.length
    ? candidates.filter(n => targetNodeIds.includes(n.id))
    : candidates.filter(n => nodeStatus(graph, n.id).state === 'dirty');
  if (!targets.length) targets = candidates;

  // Expand paired live2d_layers <-> live2d_rig so both nodes stay locked & hot-reload together
  const expandedMap = new Map();
  for (const t of targets) expandedMap.set(t.id, t);
  for (const t of [...targets]) {
    if (t.type === 'live2d_layers') {
      for (const oe of outgoingEdges(graph, t.id, 'layers2d')) {
        const rn = getNode(graph, oe.toNode);
        if (rn?.type === 'live2d_rig') expandedMap.set(rn.id, rn);
      }
    } else if (t.type === 'live2d_rig') {
      for (const ie of incomingEdges(graph, t.id, 'layers2d')) {
        const ln = getNode(graph, ie.fromNode);
        if (ln?.type === 'live2d_layers') expandedMap.set(ln.id, ln);
      }
    }
  }
  return [...expandedMap.values()];
}

function collectLive2DPairs(graph, targets) {
  const pairs = [];
  const seenKey = new Set();
  for (const n of targets) {
    if (n.type === 'live2d_layers') {
      const rEdge = outgoingEdges(graph, n.id, 'layers2d')[0];
      const rNode = rEdge ? getNode(graph, rEdge.toNode) : null;
      const validRig = rNode?.type === 'live2d_rig' ? rNode : null;
      const key = `${n.id}|${validRig?.id || ''}`;
      if (!seenKey.has(key)) {
        seenKey.add(key);
        pairs.push({layersNode: n, rigNode: validRig});
      }
    } else if (n.type === 'live2d_rig') {
      const lEdge = incomingEdges(graph, n.id, 'layers2d')[0];
      const lNode = lEdge ? getNode(graph, lEdge.fromNode) : null;
      const validLayers = lNode?.type === 'live2d_layers' ? lNode : null;
      const key = `${validLayers?.id || ''}|${n.id}`;
      if (!seenKey.has(key)) {
        seenKey.add(key);
        pairs.push({layersNode: validLayers, rigNode: n});
      }
    }
  }
  return pairs;
}

function appendLive2DPromptSection(lines, {g, live2dPairs, normRoot, cliScript, isEn, isHybrid}) {
  const live2dScriptsDir = `${normRoot}/scripts/live2d`;
  const headingPrefix = isHybrid
    ? (isEn ? '### Part B: 2.5D Live2D Pixel-Locked Layering, Optical-Flow Morph & Rigging' : '### 第二部分：2.5D Live2D 像素锁定分层、光流转头与皮套绑骨')
    : (isEn ? '### Step 3: 2.5D Live2D Layering, Morph & Rigging Contracts' : '### 第 3 步：按节点契约执行 2.5D Live2D 像素锁定分层与绑骨');
  lines.push(headingPrefix);
  if (isEn) {
    lines.push(`- **Mandatory Skill**: Read \`${normRoot}/skills/morphogem-live2d-25d/SKILL.md\` thoroughly before slicing or rigging.`);
    lines.push('- **Pixel-Lock Principle**: Keep 100% alignment between the neutral master illustration (`generated/base_neutral.png`), sliced RGBA layers (`layers/*.png`), and expression variants so there is zero drift or seam tear during animation.');
  } else {
    lines.push(`- **必读 2.5D 技能规范**：动手前请完整阅读 \`${normRoot}/skills/morphogem-live2d-25d/SKILL.md\`，严格遵守像素锁定拆层、Cubism 命名与物理骨骼规范。`);
    lines.push('- **像素锁定铁律**：所有独立分层（`layers/*.png`）与表情差分必须与中性主图（`generated/base_neutral.png`）保持 100% 像素坐标锁死对齐，避免动图接缝错位或撕裂。');
  }
  lines.push('');

  live2dPairs.forEach((pair, idx) => {
    const ln = pair.layersNode;
    const rn = pair.rigNode;
    const charId = (ln?.params?.characterId || 'my-character').replace(/[^a-zA-Z0-9_-]/g, '_') || 'my-character';
    const morph = ln?.params?.morphology || 'humanoid';
    const morphLbl = live2dMorphologyLabel(morph, isEn ? 'en' : 'zh-CN');
    const cw = ln?.params?.canvasWidth || 1024;
    const ch = ln?.params?.canvasHeight || 1024;
    const exprs = Array.isArray(ln?.params?.expressions) && ln.params.expressions.length
      ? ln.params.expressions
      : ['happy', 'surprised', 'angry', 'shy'];
    const wantMultiView = ln ? ln.params?.enableMultiView !== false : true;
    const wantLighting = Boolean(ln?.params?.enableLighting);
    const srcEdge = ln ? incomingEdges(g, ln.id, 'source')[0] : null;
    const styleEdge = ln ? incomingEdges(g, ln.id, 'style')[0] : null;
    const srcNode = srcEdge ? getNode(g, srcEdge.fromNode) : null;
    const styleNode = styleEdge ? getNode(g, styleEdge.fromNode) : null;
    const charDir = `<directory>/work/live2d_${charId}`;

    if (isEn) {
      lines.push(`${idx + 1}. **Character ID**: \`${charId}\` | **Layers Node**: \`${ln?.id || 'none'}\` | **Rig Node**: \`${rn?.id || 'none'}\``);
      lines.push(`   - Morphology: **${morph}** (${morphLbl}) | Canvas: \`${cw}×${ch}\` px RGBA`);
      lines.push(`   - Expressions to generate: ${exprs.map(e => `\`${e}\``).join(', ')}`);
      lines.push(`   - 9-View Optical-Flow Head Turn (\`multiview/\`): **${wantMultiView ? 'ENABLED (build head_morph.json + 9 views)' : 'disabled'}**`);
      lines.push(`   - Dynamic Normal/Depth Lighting (\`lighting/\`): **${wantLighting ? 'ENABLED (generate normal/depth maps)' : 'disabled'}**`);
      if (rn) {
        lines.push(`   - Rig Options: Physics=\`${rn.params?.enablePhysics !== false}\`, LipSync=\`${rn.params?.enableLipSync !== false}\`, AutoBlink=\`${rn.params?.enableAutoBlink !== false}\`${rn.params?.presetNotes ? ` | Notes: ${rn.params.presetNotes}` : ''}`);
      }
      if (ln?.params?.promptHint) lines.push(`   - User Note: ${ln.params.promptHint}`);
      lines.push(`   - Source Concept: \`${srcNode?.id || 'unconnected'}\` (${srcNode?.data?.image?.filename || 'none'})`);
      if (styleNode?.data?.image) {
        lines.push(`   - Style Reference: \`${styleNode.id}\` (${styleNode.data.image.filename}) — ${styleNode.params?.note || 'match linework & shading only'}`);
      }
      lines.push(`   - Character Output Directory: \`${charDir}\``);
    } else {
      lines.push(`${idx + 1}. **角色 ID**: \`${charId}\` | **拆层节点**: \`${ln?.id || '未连接'}\` | **绑骨节点**: \`${rn?.id || '未连接'}\``);
      lines.push(`   - 角色形态: **${morph}**（${morphLbl}） | 画布尺寸: \`${cw}×${ch}\` px 透明底 RGBA`);
      lines.push(`   - 需生成的表情差分: ${exprs.map(e => `\`${e}\``).join('、')}`);
      lines.push(`   - 九宫格光流转头（\`multiview/\`）: **${wantMultiView ? '已开启（生成 9 视角并构建 head_morph.json）' : '未开启'}**`);
      lines.push(`   - 动态法线/深度打光（\`lighting/\`）: **${wantLighting ? '已开启（生成法线图/深度图）' : '未开启'}**`);
      if (rn) {
        lines.push(`   - 绑骨选项: 物理模拟=\`${rn.params?.enablePhysics !== false}\`、口型同步=\`${rn.params?.enableLipSync !== false}\`、自动眨眼=\`${rn.params?.enableAutoBlink !== false}\`${rn.params?.presetNotes ? ` | 备注: ${rn.params.presetNotes}` : ''}`);
      }
      if (ln?.params?.promptHint) lines.push(`   - 用户补充要求: ${ln.params.promptHint}`);
      lines.push(`   - 主立绘输入: \`${srcNode?.id || '未连接'}\` (${srcNode?.data?.image?.filename || '未上传'})`);
      if (styleNode?.data?.image) {
        lines.push(`   - 画风参考输入: \`${styleNode.id}\` (${styleNode.data.image.filename}) — ${styleNode.params?.note || '严格对齐线条与上色质感'}`);
      }
      lines.push(`   - 角色资产输出目录: \`${charDir}\``);
    }
    lines.push('');

    if (isEn) {
      lines.push(`#### Deterministic 2.5D Pipeline Scripts for \`${charId}\``);
      lines.push('Run the deterministic Live2D Python toolchain in order:');
    } else {
      lines.push(`#### \`${charId}\` 确定性 2.5D 脚本处理链路（按序执行）`);
      lines.push('依次调用以下 Python 确定性工具脚本完成对齐质检、分层切图、转头/打光构建、Cubism PSD 打包与 Rig 审计：');
    }
    lines.push('```bash');
    lines.push(`# 1. Pixel-lock alignment verification`);
    lines.push(`python "${live2dScriptsDir}/align_check.py" --base "${charDir}/generated/base_neutral.png" "${charDir}/generated/variant_*.png" --regions "${charDir}/generated/regions.json"`);
    lines.push(`# 2. Slice RGBA layers & backfill rig.json`);
    lines.push(`python "${live2dScriptsDir}/slice_layers.py" --character-dir "${charDir}" --plan "${charDir}/cut_plan.json" --update-rig`);
    if (wantMultiView) {
      lines.push(`# 3. Build 9-view optical-flow head morph (multiview/head_morph.json)`);
      lines.push(`python "${live2dScriptsDir}/build_morph.py" --character-dir "${charDir}" --bbox auto --front "${charDir}/generated/mv_front.png" --left "${charDir}/generated/mv_left.png" --right "${charDir}/generated/mv_right.png" --up "${charDir}/generated/mv_up.png" --down "${charDir}/generated/mv_down.png" --update-rig`);
    }
    if (wantLighting) {
      lines.push(`# 4. Build dynamic normal/depth lighting maps (lighting/)`);
      lines.push(`python "${live2dScriptsDir}/build_lighting.py" --character-dir "${charDir}" --normal "${charDir}/generated/normal_raw.png" --depth "${charDir}/generated/depth_raw.png" --update-rig`);
    }
    lines.push(`# ${wantMultiView || wantLighting ? '5' : '3'}. Pack Cubism-ready layered PSD`);
    lines.push(`python "${live2dScriptsDir}/pack_cubism_psd.py" --character-dir "${charDir}" --out "${charDir}/export/${charId}-cubism.psd"`);
    lines.push(`# ${wantMultiView || wantLighting ? '6' : '4'}. Run rig & layer quality audit (updates manifest.json)`);
    lines.push(`python "${live2dScriptsDir}/audit_rig.py" --character-dir "${charDir}" --json`);
    lines.push('```');
    lines.push('');

    const cfgName = live2dPairs.length === 1 ? 'register-live2d.json' : `register-live2d-${idx + 1}.json`;
    if (isEn) {
      lines.push(`#### Hot Write-Back into \`.mgem\` (\`${cfgName}\`)`);
      lines.push(`Write \`<directory>/work/${cfgName}\` and register all layers, rig, morph, lighting & audit results back into the active project:`);
    } else {
      lines.push(`#### 将 2.5D 分层与绑骨结果热写回 \`.mgem\`（\`${cfgName}\`）`);
      lines.push(`准备 \`<directory>/work/${cfgName}\`，并执行写回命令使画布节点与 2.5D 视口无损热刷新：`);
    }
    lines.push('```json');
    lines.push(JSON.stringify({
      layersNodeId: ln?.id || '',
      rigNodeId: rn?.id || '',
      characterDir: charDir,
    }, null, 2));
    lines.push('```');
    lines.push(`node "${cliScript}" register-live2d "<directory>/work/${cfgName}" "<path>"`);
    lines.push('');
  });
}

export function computeLockedNodesForViews(graph, targetNodeIds = null) {
  const targets = resolveAiTargets(graph, targetNodeIds);
  const locked = new Set();
  for (const t of targets) {
    locked.add(t.id);
    for (const ie of incomingEdges(graph, t.id)) {
      locked.add(ie.fromNode);
    }
  }
  return {
    targetNodeIds: targets.map(t => t.id),
    lockedNodeIds: [...locked],
  };
}

export function buildNodeGraphViewsPrompt(request, appRoot, origin, p, targetNodeIds = null, locale = 'zh-CN') {
  const isEn = normalizeLocale(locale) === 'en';
  const g = ensureNodeGraph(p);
  const normRoot = String(appRoot || '').replace(/\\/g, '/');
  const sessionScript = `${normRoot}/scripts/mgem-session.mjs`;
  const cliScript = `${normRoot}/scripts/node-graph-cli.mjs`;
  const alignScript = `${normRoot}/scripts/align_views.py`;

  const resolvedTargets = resolveAiTargets(g, targetNodeIds);
  const targets = resolvedTargets.filter(n => n.type === 'part_views' || n.type === 'balance_views');
  const live2dPairs = collectLive2DPairs(g, resolvedTargets);
  const has3D = targets.length > 0;
  const hasLive2D = live2dPairs.length > 0;
  const isHybrid = has3D && hasLive2D;

  const lines = [];
  if (hasLive2D && !has3D) {
    // Pure 2.5D Live2D session prompt
    if (isEn) {
      lines.push('Please complete the **2.5D Live2D Pixel-Locked Layering, Optical-Flow Morph & Rigging** task for the MorphoGem Node-Graph workflow. Report progress and results in **English**.');
      lines.push('');
      lines.push('### Required MorphoGem Skill (MUST read before generating any assets!)');
      lines.push(`1. **2.5D Live2D Layering, Morph & Rigging Contract**: \`${normRoot}/skills/morphogem-live2d-25d/SKILL.md\``);
      lines.push('');
      lines.push('### Step 1: Begin Session & Sync Latest `.mgem` Canvas State (Run First)');
      lines.push(`node "${sessionScript}" begin ${origin} ${request.id}`);
      lines.push('Confirm the JSON output includes `"saved": true` and record `path` (active `project.mgem`) and `directory` (project work folder).');
      lines.push('');
      lines.push('### Step 2: Export Reference Inputs (`source_image` & optional `style_ref`)');
      lines.push(`node "${cliScript}" export-inputs "<path>" "<directory>/work/graph_inputs"`);
      lines.push('Inspect the exported `source_image` (and optional `style_ref`) with your vision tool to preserve 100% character design fidelity.');
      lines.push('');
    } else {
      lines.push('请完成 MorphoGem 节点蓝图工作流中的「2.5D Live2D 像素锁定分层、光流转头与可动皮套绑骨」任务。请全程使用**简体中文**向用户汇报进度与结果。');
      lines.push('');
      lines.push('### 必读技能规范（动手拆层/生图前必须先阅读！）');
      lines.push(`1. **2.5D Live2D 像素锁定分层、光流转头与绑骨规范（必读）**：\`${normRoot}/skills/morphogem-live2d-25d/SKILL.md\``);
      lines.push('');
      lines.push('### 第 1 步：开始会话并同步最新 `.mgem` 画布状态（必须最先执行）');
      lines.push(`node "${sessionScript}" begin ${origin} ${request.id}`);
      lines.push('确认输出包含 `"saved": true` 并记录返回的 `path`（主 `project.mgem` 路径）与 `directory`（项目工作目录）。');
      lines.push('');
      lines.push('### 第 2 步：导出画布输入参考图（主立绘与可选画风参考）');
      lines.push(`node "${cliScript}" export-inputs "<path>" "<directory>/work/graph_inputs"`);
      lines.push('解包后请务必调用读图工具检视导出的主立绘与画风参考图，严格锁定角色的外观设定、配色与服饰细节。');
      lines.push('');
    }

    appendLive2DPromptSection(lines, {g, live2dPairs, normRoot, cliScript, isEn, isHybrid: false});

    if (isEn) {
      lines.push('### Final Step: Complete Session & Hot-Reload Canvas / 2.5D Viewport');
    } else {
      lines.push('### 最终步骤：完成会话并通知前端无损热刷新');
    }
    lines.push(`node "${sessionScript}" complete ${origin} ${request.id}`);
    lines.push('');
    if (isEn) {
      lines.push(`Progress update: node "${sessionScript}" progress ${origin} ${request.id} "Slicing 2.5D layers & building rig..."`);
      lines.push(`Abort & unlock on error: node "${sessionScript}" fail ${origin} ${request.id} "Reason"`);
    } else {
      lines.push(`进度汇报：node "${sessionScript}" progress ${origin} ${request.id} "正在拆解 2.5D 图层并构建绑骨..."`);
      lines.push(`异常中止（务必调用以解锁节点）：node "${sessionScript}" fail ${origin} ${request.id} "失败原因"`);
    }
    return lines.join('\n');
  }

  if (isEn) {
    lines.push(
      isHybrid
        ? 'Please complete BOTH the **3D Orthographic Multi-View Part Decomposition** AND the **2.5D Live2D Pixel-Locked Layering & Rigging** tasks for this hybrid MorphoGem Node-Graph workflow. Report progress and results in **English**.'
        : 'Please complete the **AI Orthographic Multi-View Part Decomposition & Painting** task for the MorphoGem Node-Graph workflow. Report progress and results in **English**.'
    );
    lines.push('');
    lines.push('### Required MorphoGem Skills (MUST read before generating any images!)');
    lines.push(`1. **Orthographic Projection & Part Contracts**: \`${normRoot}/skills/morphogem-orthographic-views/SKILL.md\``);
    lines.push(`2. **Pure Albedo & Ambient Shading Rules**: \`${normRoot}/skills/morphogem-albedo-shading/SKILL.md\``);
    lines.push(`3. **RGBA Pocket Cutout, Pixel Alignment & Lock Protocol**: \`${normRoot}/skills/morphogem-alpha-alignment/SKILL.md\``);
    if (hasLive2D) {
      lines.push(`4. **2.5D Live2D Layering, Morph & Rigging Contract**: \`${normRoot}/skills/morphogem-live2d-25d/SKILL.md\``);
    }
    lines.push('');
    lines.push('### Step 1: Begin Session & Sync Latest `.mgem` Canvas State (Run First)');
    lines.push(`node "${sessionScript}" begin ${origin} ${request.id}`);
    lines.push('Confirm the JSON output includes `"saved": true` and record `path` (active `project.mgem`) and `directory` (project work folder).');
    lines.push('');
    lines.push('### Step 2: Export Reference Inputs, Mask Overlays & Proportion Ruler Grid');
    lines.push(`node "${cliScript}" export-inputs "<path>" "<directory>/work/graph_inputs"`);
    lines.push('Inspect every exported image (including any auto-generated `proportion_ruler_<R>H.png` and `<nodeId>_mask_overlay.png`) with your vision tool. Strictly separate **Source Concept** (100% design identity), **Mask Overlay** (exact pixel extraction region), and **Style Reference** (brushwork/coloring transfer ONLY).');
    lines.push('');
    lines.push(
      isHybrid
        ? '### Part A (Step 3): Generate 3D Orthographic Views per Node Contract (Front Anchor First -> Left / Right / Back)'
        : '### Step 3: Generate Orthographic Views per Node Contract (Front Anchor First -> Left / Right / Back)'
    );
    lines.push('- **Orientation & Mirror Law**: `front` 0°; `left` **character-left profile facing left (`<--`)**; `right` **character-right profile facing right (`-->`)**; `back` 180° (**horizontally mirrored** relative to `front` for asymmetric accessories!). In T-Pose profiles, the near arm points straight toward the camera — never draw an extra forward-pointing arm.');
    lines.push('- **Pure Albedo & Interior Cutout Law**: Zero perspective, uniform ambient flat lighting (no cast drop-shadows or harsh white specular hotspots), closed dark outer linework on white garments, and punch out enclosed white background pockets inside hair loops, ribbons, and armpit/shoe gaps.');
    lines.push('');
  } else {
    lines.push(
      isHybrid
        ? '请完成 MorphoGem 混合双管线工作流中的「第一部分：3D 正交多视图拆件绘制」与「第二部分：2.5D Live2D 像素锁定分层与绑骨」。请全程使用**简体中文**向用户汇报进度与结果。'
        : '请完成 MorphoGem 节点蓝图工作流中的「AI 自定义部件正交多视图拆解与绘制」。请全程使用**简体中文**向用户汇报进度与结果。'
    );
    lines.push('');
    lines.push('### 必读技能规范（动手生图前必须先阅读！）');
    lines.push(`1. **正交投影与独立部件拆解契约（必读）**：\`${normRoot}/skills/morphogem-orthographic-views/SKILL.md\``);
    lines.push(`2. **纯净固有色（Albedo）与均匀平光规范**：\`${normRoot}/skills/morphogem-albedo-shading/SKILL.md\``);
    lines.push(`3. **透明内孔镂空、像素对齐与局部节点锁协议**：\`${normRoot}/skills/morphogem-alpha-alignment/SKILL.md\``);
    if (hasLive2D) {
      lines.push(`4. **2.5D Live2D 像素锁定分层、光流转头与绑骨规范**：\`${normRoot}/skills/morphogem-live2d-25d/SKILL.md\``);
    }
    lines.push('');
    lines.push('### 第 1 步：开始会话并同步最新 `.mgem` 画布状态（必须最先执行）');
    lines.push(`node "${sessionScript}" begin ${origin} ${request.id}`);
    lines.push('确认输出包含 `"saved": true` 并记录返回的 `path`（主 `project.mgem` 路径）与 `directory`（项目工作目录）。');
    lines.push('');
    lines.push('### 第 2 步：导出画布输入参考图、Mask 高亮边界合成图与头身比标尺图');
    lines.push(`node "${cliScript}" export-inputs "<path>" "<directory>/work/graph_inputs"`);
    lines.push('解包后请务必调用读图工具逐张检视（包括自动生成的 `proportion_ruler_<R>H.png` 分格标尺图与 `<nodeId>_mask_overlay.png` 遮罩高亮合成图），严格遵守「主立绘继承外观设定」、「Mask 决定像素级拆件边界」、「参数化头身比决定解剖长宽比」。');
    lines.push('');
    lines.push(
      isHybrid
        ? '### 第一部分（第 3 步）：按节点契约逐一绘制 3D 正交多方向视图（先立正面基准，再推左/右/背）'
        : '### 第 3 步：按节点契约逐一绘制正交多方向视图（先立正面基准，再推左/右/背）'
    );
    lines.push('- **方向与镜像铁律**：`front` 正面 0°；`left` **角色/物件自身左侧面**（面朝画面左方 `<--`）；`right` **角色/物件自身右侧面**（面朝画面右方 `-->`）；`back` 背面 180°（左右不对称装饰必须与正面严格水平镜像！）。侧面 T-Pose 近端手臂朝镜头方向平伸，严禁多画一条向前伸出的手臂。');
    lines.push('- **纯净光影与内孔镂空铁律**：无透视平行投影（Orthographic），360° 均匀漫射平光（无硬边落影/强高光白斑），浅色衣物保持闭合深色外轮廓线；抠为 RGBA 透明底时务必同步清理发环、蝴蝶结、颈侧发隙与双鞋之间的闭合纯白背景孤岛。');
    lines.push('');
  }

  const modPromptBlocks = new Map();
  if (g.modMeta?.promptRules) {
    modPromptBlocks.set(g.modMeta.id || 'graph-mod', {
      name: g.modMeta.name || (isEn ? 'Template Mod' : '画布模板 Mod'),
      author: g.modMeta.author || '',
      rules: g.modMeta.promptRules,
    });
  }
  const activeModsList = Array.isArray(globalThis.__morphogemLoadedMods) ? globalThis.__morphogemLoadedMods : [];
  for (const t of targets) {
    if (t.params?.modId && !modPromptBlocks.has(t.params.modId)) {
      const matched = activeModsList.find(m => m.enabled && m.id === t.params.modId && m.promptRules);
      if (matched) {
        modPromptBlocks.set(matched.id, {name: matched.name, author: matched.author, rules: matched.promptRules});
      }
    }
  }
  if (modPromptBlocks.size > 0) {
    lines.push(isEn ? '### 🧩 Active Mod Custom Craft Rules (MUST Follow!)' : '### 🧩 已启用 Mod 专属拆图工艺规范（必须一并遵循！）');
    for (const block of modPromptBlocks.values()) {
      lines.push(`#### 📦 Mod: ${block.name}${block.author ? ` (${block.author})` : ''}`);
      lines.push(block.rules);
      lines.push('');
    }
  }

  const propSpec = ensureGraphProportionSpec(g);
  const globalRatio = resolveGraphHeadBodyRatio(g);
  if (globalRatio) {
    const headPct = (100 / globalRatio).toFixed(1);
    const bodyUnits = Number(Math.max(0.5, globalRatio - 1).toFixed(2));
    const bodyPct = (100 - Number(headPct)).toFixed(1);
    const legPct = Math.round((propSpec.legRatio || 0.56) * 100);
    const torsoPct = 100 - legPct;
    if (isEn) {
      lines.push(`### 📏 HIGH-WEIGHT CUSTOM BODY PROPORTION LOCK: **${globalRatio} Heads Tall (${globalRatio}H)**`);
      lines.push(`- **Mandatory WYSIWYG Mannequin Ruler**: Read \`<directory>/work/graph_inputs/proportion_ruler_${globalRatio}H.png\` — this is the exact 1:1 silhouette sculpted by the artist! Match its crown/chin/shoulder/waist/hip/crotch/feet landmarks strictly.`);
      lines.push(`- **Vertical Ratio**: Total height = **${globalRatio} × Head Height** -> Head = **1.0H (${headPct}%)** | Neck (\`${propSpec.neckLen}H\`) + Torso + Legs = **${bodyUnits}H (${bodyPct}%)** | Torso : Legs split = **${torsoPct}% : ${legPct}%** of body height.`);
      lines.push(`- **Horizontal Silhouette Widths (in multiples of Head Width \`HW = ${propSpec.headWidth}H\`)**: **Shoulder Width = \`${propSpec.shoulderWidth} × HW\`** | **Chest = \`${propSpec.chestWidth} × HW\`** | **Waist = \`${propSpec.waistWidth} × HW\`** | **Hip / Pelvis = \`${propSpec.hipWidth} × HW\`** | **Limb/Hand/Foot Volume = \`${propSpec.limbThickness}×\`** | **Arm Length = \`${propSpec.armSpan}×\`**.`);
      if (globalRatio <= 3.5) {
        lines.push(`- **Chibi Re-Proportioning Override (CRITICAL)**: Override any tall limbs in the source concept art! Headless body height is ONLY **${bodyUnits}H** with shoulder width \`${propSpec.shoulderWidth}×HW\` — draw shortened rounded chibi limbs and torso matching the mannequin ruler!`);
      }
      lines.push('');
    } else {
      lines.push(`### 📏 最高权重自定义人体比例强约束：**严格锁定 ${globalRatio} 头身 (${globalRatio}H) 定制体态**`);
      lines.push(`- **必看 1:1 实时捏合标尺图**：\`export-inputs\` 已生成画师在界面实时调好确认的标尺人台图 \`<directory>/work/graph_inputs/proportion_ruler_${globalRatio}H.png\`，绘制全身及无头身体/服装躯干节点时**必须读取并严格对齐图中的肩宽、胸腰胯剪影、裆部高低与四肢粗细**！`);
      lines.push(`- **纵向分段硬指标**：全身总高 = **${globalRatio} 个头高** -> 头部 **1.0H (${headPct}%)** | 脖子(\`${propSpec.neckLen}H\`) + 躯干 + 双腿总长 = **${bodyUnits}H (${bodyPct}%)** | 无头身体内部 **躯干 : 腿长 = ${torsoPct}% : ${legPct}%**。`);
      lines.push(`- **横向体态宽度硬指标（以头宽 \`HW = ${propSpec.headWidth}×头高\` 为基准倍数）**：**肩宽 = \`${propSpec.shoulderWidth} × 头宽\`** | **胸廓宽 = \`${propSpec.chestWidth} × 头宽\`** | **腰宽 = \`${propSpec.waistWidth} × 头宽\`** | **胯宽/骨盆宽 = \`${propSpec.hipWidth} × 头宽\`** | **四肢手脚粗细系数 = \`${propSpec.limbThickness}×\`** | **臂长系数 = \`${propSpec.armSpan}×\`**。`);
      if (globalRatio <= 3.5) {
        lines.push(`- **Q版/盲盒体型强制改写（严禁沿用原画修长体型！）**：无头身体从领口到鞋底仅有 **${bodyUnits} 个头高**、肩宽仅 **${propSpec.shoulderWidth} 倍头宽**，必须严格按照标尺人台缩短大腿小腿与手臂并保持圆润体量！`);
      }
      lines.push('');
    }
  }

  targets.forEach((node, idx) => {
    const srcEdge = incomingEdges(g, node.id, 'source')[0];
    const maskEdge = incomingEdges(g, node.id, 'mask')[0];
    const styleEdge = incomingEdges(g, node.id, 'style')[0];
    const ratioEdge = incomingEdges(g, node.id, 'ratio')[0];
    const srcNode = srcEdge ? getNode(g, srcEdge.fromNode) : null;
    const maskNode = maskEdge ? getNode(g, maskEdge.fromNode) : null;
    const styleNode = styleEdge ? getNode(g, styleEdge.fromNode) : null;
    const ratioNode = ratioEdge ? getNode(g, ratioEdge.fromNode) : null;
    const effectiveNodeRatio = resolveNumericHeadBodyRatio(node.params?.headBodyRatio, node.params?.customHeadBodyRatio) || globalRatio;
    const hasMask = Boolean(maskNode?.data?.image || node.data?.maskImage);
    const maskMode = node.params?.maskMode || 'auto';
    const maskColor = node.params?.maskColor || '#ff3b30';

    const poseDesc = node.params?.pose === 'a'
      ? (isEn ? 'A-Pose (arms ~35°-45° downward, clear armpit/waist gaps)' : 'A-Pose（双臂斜向下约 35°~45° 对称张开，腋下与腰侧留足透明间隙）')
      : node.params?.pose === 't'
        ? (isEn ? 'T-Pose (arms 90° horizontal, clear gap between shoes)' : 'T-Pose（双臂水平 90° 展开，双脚微开留出鞋间间隙）')
        : (isEn ? 'Neutral Orthographic Upright Pose (90° vertical axis, zero perspective)' : '物件/局部自然正交标准姿态（主轴 90° 垂直端正、零透视）');
    const res = node.params?.resolution || 1024;
    const viewKeys = node.type === 'balance_views' ? GRAPH_VIEWS_3 : GRAPH_VIEWS_4;
    const craftRules = craftRulesForPart(node, isEn);
    const modCraftRules = Array.isArray(node.params?.modCraftRules) ? node.params.modCraftRules : [];

    if (isEn) {
      lines.push(`${idx + 1}. **Node ID**: \`${node.id}\` | **Target Component**: **"${node.params?.partName || 'Full-Body 3-View Guide'}"**${node.params?.modName ? ` *(Mod: ${node.params.modName})*` : ''}`);
      lines.push(`   - Output Views: ${viewKeys.map(k => `\`${k}\``).join(', ')} (${viewKeys.length} × \`${res}×${res}\` RGBA transparent PNGs)`);
      lines.push(`   - Pose Requirement: ${poseDesc}`);
      if (effectiveNodeRatio) {
        lines.push(`   - Locked Head-to-Body Ratio: **${effectiveNodeRatio}H** (reference \`<directory>/work/graph_inputs/proportion_ruler_${effectiveNodeRatio}H.png\`)`);
      }
      if (node.params?.promptHint) lines.push(`   - User Note: ${node.params.promptHint}`);
      if (hasMask) {
        const maskSrcLabel = maskNode
          ? `upstream Mask node \`${maskNode.id}\` (${maskNode.data?.image?.filename || 'mask'})`
          : `inline node Mask \`${node.id}_mask\` (${node.data?.maskImage?.filename || 'mask'})`;
        const modeExplain = maskMode === 'color'
          ? `Multi-Color ID Mask target color **\`${maskColor}\`**`
          : maskMode === 'alpha'
            ? 'Opaque Alpha pixels = target component'
            : maskMode === 'white'
              ? 'White foreground pixels = target component'
              : 'Auto-detected foreground mask region';
        lines.push(`   - 🎭 **MASK-GUIDED EXTRACTION CONTRACT (100% BOUNDARY PRIORITY)**:`);
        lines.push(`     * Mask Source: ${maskSrcLabel} | Mode: ${modeExplain}${maskNode?.params?.note ? ` | Legend: ${maskNode.params.note}` : ''}`);
        lines.push(`     * **MUST Inspect Composite Guide**: \`<directory>/work/graph_inputs/${node.id}_mask_overlay.png\` (target component is 100% bright inside the \`#00F0FF\` cyan contour; everything dimmed dark outside the mask MUST be excluded!).`);
        lines.push(`     * Reconstruct hidden inner/side/180°-back surfaces of ONLY this masked component cleanly with zero neighboring parts attached.`);
      }
      for (const rule of craftRules) lines.push(`   - 3D Part Rule: ${rule}`);
      for (const mRule of modCraftRules) lines.push(`   - 🧩 Mod Rule: ${mRule}`);
      lines.push(`   - Source Concept: \`${srcNode?.id || 'unconnected'}\` (${srcNode?.data?.image?.filename || 'none'})`);
      if (styleNode?.data?.image) {
        lines.push(`   - Style Reference: \`${styleNode.id}\` (${styleNode.data.image.filename}) — ${styleNode.params?.note || 'match linework & shading only'}`);
      }
      if (ratioNode?.data?.image) {
        lines.push(`   - Legacy Proportion Reference: \`${ratioNode.id}\` (${ratioNode.data.image.filename}) — ${ratioNode.params?.note || 'match head-to-body ratio only'}`);
      }
    } else {
      lines.push(`${idx + 1}. **节点 ID**: \`${node.id}\` | **目标拆出部件**: **「${node.params?.partName || '全身比例三视图'}」**${node.params?.modName ? ` *(来自 Mod: ${node.params.modName})*` : ''}`);
      lines.push(`   - 输出规格: ${viewKeys.map(k => `\`${k}\``).join(', ')}（共 ${viewKeys.length} 张 \`${res}×${res}\` 真实 RGBA 透明底 PNG）`);
      lines.push(`   - 姿态标准: ${poseDesc}`);
      if (effectiveNodeRatio) {
        lines.push(`   - 锁定头身比例: **严格执行 ${effectiveNodeRatio} 头身**（参照标尺图 \`<directory>/work/graph_inputs/proportion_ruler_${effectiveNodeRatio}H.png\`）`);
      }
      if (node.params?.promptHint) lines.push(`   - 用户补充要求: ${node.params.promptHint}`);
      if (hasMask) {
        const maskSrcLabel = maskNode
          ? `上游 Mask 节点 \`${maskNode.id}\` (${maskNode.data?.image?.filename || 'mask'})`
          : `本节点内嵌 Mask \`${node.id}_mask\` (${node.data?.maskImage?.filename || 'mask'})`;
        const modeExplain = maskMode === 'color'
          ? `多色 ID Mask 指定色块 **\`${maskColor}\`**`
          : maskMode === 'alpha'
            ? '不透明 Alpha 区域为目标部件'
            : maskMode === 'white'
              ? '白色高亮区域为目标部件'
              : '自动识别遮罩高亮前景';
        lines.push(`   - 🎭 **Mask 遮罩精准拆件强契约（最高边界优先级！）**:`);
        lines.push(`     * 遮罩来源: ${maskSrcLabel} | 识别规则: ${modeExplain}${maskNode?.params?.note ? ` | 分区说明: ${maskNode.params.note}` : ''}`);
        lines.push(`     * **必读高亮叠加引导图**: \`<directory>/work/graph_inputs/${node.id}_mask_overlay.png\`（图中 \`#00F0FF\` 青色轮廓线内 100% 正常亮度的区域即为本节点唯一要拆出的目标部件，外围压暗区域必须 100% 剔除剥离！）。`);
        lines.push(`     * 请严格仅提取该遮罩选区对应的独立部件，并按主立绘材质逻辑合理补全其在正/左/右/背视角下原本被其他部位遮挡的内部与背面闭环结构。`);
      }
      for (const rule of craftRules) lines.push(`   - 3D 拆件工艺要点: ${rule}`);
      for (const mRule of modCraftRules) lines.push(`   - 🧩 Mod 专属拆解规范: ${mRule}`);
      lines.push(`   - 主立绘输入: \`${srcNode?.id || '未连接'}\` (${srcNode?.data?.image?.filename || '未上传'})`);
      if (styleNode?.data?.image) {
        lines.push(`   - 画风参考输入: \`${styleNode.id}\` (${styleNode.data.image.filename}) — ${styleNode.params?.note || '严格对齐线条与上色质感，切勿混入其服饰发型'}`);
      } else {
        lines.push('   - 画风参考: 未单独连接，100% 保持主立绘的高完成度笔触与上色质感');
      }
      if (ratioNode?.data?.image) {
        lines.push(`   - 头身比参考输入: \`${ratioNode.id}\` (${ratioNode.data.image.filename}) — ${ratioNode.params?.note || '严格对齐头身比与四肢比例，切勿混入其外观设定'}`);
      }
    }
    lines.push('');
  });

  if (isEn) {
    lines.push('### Step 4: Run Mandatory Pixel-Exact Baseline Alignment (`align_views.py`)');
    lines.push('Run `align_views.py` on every node\'s raw views so all views share identical orthographic scale, `topY`, and `bottomY`:');
  } else {
    lines.push('### 第 4 步：强制执行像素级上下基准线对齐（必跑 `align_views.py`！）');
    lines.push('对每个视图节点的原始图运行对齐脚本，自动完成外围抠图、闭合白斑清理，并确保所有方向视图的 `topY` 与 `bottomY` 像素坐标严格一致：');
  }
  lines.push('```bash');
  for (const n of targets) {
    const res = n.params?.resolution || 1024;
    if (n.type === 'balance_views') {
      lines.push(`python "${alignScript}" --front "<directory>/work/${n.id}_raw_front.png" --side "<directory>/work/${n.id}_raw_side.png" --back "<directory>/work/${n.id}_raw_back.png" --out-dir "<directory>/images" --size ${res} --prefix "${n.id}"`);
    } else {
      lines.push(`python "${alignScript}" --front "<directory>/work/${n.id}_raw_front.png" --left "<directory>/work/${n.id}_raw_left.png" --right "<directory>/work/${n.id}_raw_right.png" --back "<directory>/work/${n.id}_raw_back.png" --out-dir "<directory>/images" --size ${res} --prefix "${n.id}"`);
    }
  }
  lines.push('```');
  lines.push('');

  if (isEn) {
    lines.push('### Step 5: Register Aligned PNGs into `.mgem` & Complete Session');
    lines.push('Write `<directory>/work/register-views.json`:');
  } else {
    lines.push('### 第 5 步：将对齐后的 PNG 写回 `.mgem` 节点并通知前端无损热刷新');
    lines.push('准备好 `<directory>/work/register-views.json`：');
  }
  lines.push('```json');
  lines.push(JSON.stringify({
    input: '<path>',
    nodes: targets.map(n => ({
      nodeId: n.id,
      views: Object.fromEntries(
        (n.type === 'balance_views' ? GRAPH_VIEWS_3 : GRAPH_VIEWS_4).map(k => [k, `<directory>/images/${n.id}-${k}.png`])
      ),
    })),
  }, null, 2));
  lines.push('```');
  lines.push(`node "${cliScript}" register-views "<directory>/work/register-views.json" "<path>"`);
  if (hasLive2D) {
    lines.push('');
    appendLive2DPromptSection(lines, {g, live2dPairs, normRoot, cliScript, isEn, isHybrid: true});
    if (isEn) {
      lines.push('### Final Step: Complete Session & Hot-Reload Both 3D & 2.5D Nodes');
    } else {
      lines.push('### 最终步骤：完成会话并通知前端无损热刷新（3D 与 2.5D 节点同步解锁）');
    }
  }
  lines.push(`node "${sessionScript}" complete ${origin} ${request.id}`);
  lines.push('');
  if (isEn) {
    lines.push(`Progress update: node "${sessionScript}" progress ${origin} ${request.id} "Generating & aligning views..."`);
    lines.push(`Abort & unlock on error: node "${sessionScript}" fail ${origin} ${request.id} "Reason"`);
  } else {
    lines.push(`进度汇报：node "${sessionScript}" progress ${origin} ${request.id} "正在绘制/对齐某部件视图..."`);
    lines.push(`异常中止（务必调用以解锁节点）：node "${sessionScript}" fail ${origin} ${request.id} "失败原因"`);
  }

  return lines.join('\n');
}
