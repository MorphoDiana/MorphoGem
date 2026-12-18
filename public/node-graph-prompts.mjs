// MorphoGem Clean-Room Bilingual Node-Graph AI Prompt Generator (zh-CN & en ONLY)
import {
  GRAPH_VIEWS_4,
  GRAPH_VIEWS_3,
  BLENDER_MODEL_STAGES,
  shouldUseClayAssemblyStage,
  effectiveThresholdForStage,
  scorerPassed,
  scorerAllStagesPassed,
  auditReferenceNode,
  frontPhase,
  hasStyleLock,
  splitAuditFresh,
  splitAuditPassed,
  viewsAuditPassed,
  getViewKeysForNode,
  viewsAuditFresh,
  resolvePartBlueprint,
  ensureNodeGraph,
  ensureGraphProportionSpec,
  getNode,
  incomingEdges,
  nodeStatus,
  isUpstreamWholeViewsNode,
  resolveUpstreamViewsNode,
  resolveUpstreamBalanceViewsNode,
  resolveUpstreamMeshNode,
  resolveDownstreamScorerNode,
  resolveGraphHeadBodyRatio,
  resolveNumericHeadBodyRatio,
  selectAiPipelineTargets,
  selectAi2DTargets,
  selectAgyStageExecution,
  AGY_SESSION_STAGES,
} from './node-graph.mjs';
import {normalizeLocale} from './i18n.mjs';
import {styleTemplate} from './style-policy.mjs';
import {viewBatch, frontReviewLines, styleInstructions} from './style-prompts.mjs';

export const GOAL_COMPLETE_MARKER = '<!-- MORPHOGEM_GOAL_COMPLETE -->';
export const GOAL_WAITING_USER_MARKER = '<!-- MORPHOGEM_WAITING_USER -->';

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

function surfaceCraftRule(surfaceType, isEn, isViewsStage = false) {
  if (surfaceType === 'hard_surface') {
    if (isViewsStage) {
      return isEn
        ? 'Hard-Surface Orthographic Multi-View Lock (BlenderMCP-Ready): Project every bevel, panel seam, extrusion depth, and fastener from the upstream refined design consistently across front/left/right/back with ruler-straight parallel edges and true side-profile thickness.'
        : '硬表面正交四视图强锁定（兼容未来 BlenderMCP 建模）：将上游细化母版中的每一处倒角、分缝、凹凸层次与机械结构精准投影到正/左/右/背四个方向，边缘挺括平直、零透视畸变，侧面准确交代真实截面厚度。';
    }
    return isEn
      ? 'Hard-Surface Craft Standard (BlenderMCP-Ready): Crisp architectural/mechanical silhouette, explicit bevels and chamfers, clean panel-line seams, symmetric geometry, rivets/fasteners/hinges where structurally logical, and sharp material boundaries. Avoid soft painterly melting edges or cast drop-shadows.'
      : '硬表面/机械工艺规范（兼容未来 BlenderMCP 建模）：轮廓挺括锐利，明确交代倒角面（Bevel）、分件拼接缝（Panel Lines）、凹凸结构层级、对称几何比例与螺栓/卡扣/机械衔接细节，材质分界干净利落；严禁涂抹糊边与方向性硬投影。';
  }
  if (surfaceType === 'organic') {
    return isEn
      ? 'Organic Craft Standard: Maintain natural sculptural anatomy, clean cloth-fold/hair-lock volume thickness, and cohesive closed silhouettes without stray 1px fragments.'
      : '有机体/服饰工艺规范：保持自然立体的造型体量与清晰的布褶/发束块面厚度，边缘收口利落，避免零散 1px 碎毛刺。';
  }
  return '';
}

function fileExtOrPng(filePath) {
  const m = String(filePath || '').match(/(\.[a-z0-9]{2,5})$/i);
  return m ? m[1].toLowerCase() : '.png';
}

function craftRulesForPart(node, isEn) {
  if (node.type === 'balance_views') {
    const viewKeys = getViewKeysForNode(node);
    if (viewKeys.length >= 4 || node.params?.pose === 'natural') {
      return [
        isEn
          ? 'Whole-Model Orthographic Master Blueprint: Draw ALL views (' + viewKeys.join('/') + ') cleanly in zero-perspective orthographic projection matching the complete subject; keep Top (`NumPad 7`, front facing `↓`) 100% consistent with Front X-axis so downstream BOM splitting can verify exact component mounting bases (`mountBase`) and occluded backsides without hallucination.'
          : '整机正交多视图总蓝图规范：严格按 `' + viewKeys.join('/') + '` 方向绘制主体完整零透视正交图；尤其确保 `top` 顶视（`NumPad 7` 正面朝下 `↓`、X 轴与正面一致）清晰交代顶部/甲板各子件的空间坐标与独立底座界限，并合理统一背面结构，杜绝下游拆件瞎猜透视或并件底座。',
      ];
    }
    return [
      isEn
        ? 'Full-Body Assembly Proportion Guide: Draw the assembled character (head + hair + outfit body + attached wings/props) in the exact same T/A pose as the body branch; `side` is the character-right profile facing right (`-->`), used as the metric scale ruler in the 3D Assembly Viewport.'
        : '全身合体比例标尺：完整画出头+发+服装身体（及已选翅膀/武器的装配关系），保持与身体拆件节点完全一致的 T/A 姿态；`side` 为角色自身右侧面（面朝画面右方 `-->`），用于后续 3D 合体视口对齐真实头身比与挂载位置。',
    ];
  }
  const hintText = node.type === 'part_design'
    ? `${node.params?.splitHint || ''} ${node.params?.refinePrompt || ''}`
    : (node.params?.promptHint || '');
  const n = `${node.params?.partName || ''} ${hintText}`.toLowerCase();
  const rules = [];

  if (GENERIC_PART_NAMES.has((node.params?.partName || '').trim()) && !hintText.trim()) {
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

export function computeLockedNodesForViews(graph, targetNodeIds = null) {
  const selection = selectAiPipelineTargets(graph, targetNodeIds);
  const targets = selection.targets;
  const locked = new Set();
  if (selection.clayAssemblyNode?.id) {
    locked.add(selection.clayAssemblyNode.id);
  }
  for (const t of targets) {
    locked.add(t.id);
    for (const ie of incomingEdges(graph, t.id)) {
      locked.add(ie.fromNode);
    }
    if (t.type === 'blender_model') {
      const sc = resolveDownstreamScorerNode(graph, t.id);
      if (sc) locked.add(sc.id);
    }
  }
  return {
    stage: selection.stage,
    deferredViewCount: selection.deferredViewCount,
    pendingConfirmNodes: (selection.pendingConfirmNodes || []).map(n => n.id),
    targetNodeIds: targets.map(t => t.id),
    lockedNodeIds: [...locked],
  };
}

function buildAutoSplitPrompt(request, normRoot, origin, g, targets, isEn) {
  const sessionScript = `${normRoot}/scripts/mgem-session.mjs`;
  const cliScript = `${normRoot}/scripts/node-graph-cli.mjs`;
  const lines = [];
  if (isEn) {
    lines.push('Please complete **Stage 0: AI Auto Part-Split BOM Planning** for the MorphoGem × Auto_AI_Model BlenderMCP pipeline. Report progress and results in **English**.');
    lines.push('');
    lines.push('### Required Skill (Read First)');
    lines.push(`1. **Auto Part-Split BOM Planning**: \`${normRoot}/skills/morphogem-auto-split-bom/SKILL.md\``);
    lines.push('');
    lines.push('### Step 1: Begin Session & Sync `.mgem`');
    lines.push(`node "${sessionScript}" begin ${origin} ${request.id}`);
    lines.push('');
    lines.push('### Step 2: Export Reference Concept Art & Whole-Model Orthographic Views');
    lines.push(`node "${cliScript}" export-inputs "<path>" "<directory>/work/graph_inputs"`);
    lines.push('Inspect BOTH the exported `source_image` AND upstream whole-model `balance_views` orthographic views (especially `front` and `top`) with your vision tool.');
    lines.push('');
    lines.push('### Step 3: Decompose Concept into an Occlusion-Free Part BOM (No Cross-Base Grouping!)');
    lines.push('- **No Cross-Base Grouping Iron Law**: Structures sitting on separate roofs/platforms/elevations that do NOT share one physical base MUST be split into independent BOM parts; record exact `mountBase`, `sourceBbox` (`[x0,y0,x1,y1]`), and `guideBboxes`.');
  } else {
    lines.push('请完成 MorphoGem × Auto_AI_Model 管线的「**阶段 0：AI 自动拆件规划 (BOM)**」。请全程使用**简体中文**汇报进度与结果。');
    lines.push('');
    lines.push('### 必读技能规范（动手前必读）');
    lines.push(`1. **自动拆件 BOM 规划规范**：\`${normRoot}/skills/morphogem-auto-split-bom/SKILL.md\``);
    lines.push('');
    lines.push('### 第 1 步：开始会话并同步最新 `.mgem` 画布');
    lines.push(`node "${sessionScript}" begin ${origin} ${request.id}`);
    lines.push('');
    lines.push('### 第 2 步：导出主立绘与前置整机正交多视图');
    lines.push(`node "${cliScript}" export-inputs "<path>" "<directory>/work/graph_inputs"`);
    lines.push('请先读图分析导出的主立绘 `source_image`，并**重点对照前置整机正交视图（尤其是 `top` 顶视与 `front/left/right/back`）**，按真实物理底座与装配边界拆分独立子部件。');
    lines.push('');
    lines.push('### 第 3 步：待规划的自动拆件节点契约与防跨底打包铁律');
    lines.push('- **严禁跨底座硬打包**：凡是不共享同一个物理底座或空间高度/位置明显分离的塔台、天线、炮塔等，**必须拆成独立 BOM 部件**；每个部件务必给出 `mountBase`（真实安装面说明）、`sourceBbox`（原图 `[x0,y0,x1,y1]` 归一化框）与 `guideBboxes`（整机视图对应框）。');
  }
  targets.forEach((node, idx) => {
    const strat = node.params?.splitStrategy || 'auto';
    const maxParts = node.params?.maxParts || 8;
    const defViews = Number(node.params?.defaultViews) === 4 ? 4 : 6;
    const targetScore = node.params?.targetScore || 88;
    const note = (node.params?.splitPrompt || '').trim();
    const balNode = resolveUpstreamBalanceViewsNode(g, node.id);
    if (isEn) {
      lines.push(`${idx + 1}. **Node ID**: \`${node.id}\` | Strategy: \`${strat}\` | Max Parts: **${maxParts}** | Default Views: **${defViews}-View** | Target 3D Score: **${targetScore}%**`);
      if (balNode) lines.push(`   - Upstream Whole-Model Views (\`${balNode.id}\`): ${getViewKeysForNode(balNode).map(k => `<directory>/work/graph_inputs/${balNode.id}_${k}.png`).join(', ')}`);
      if (note) lines.push(`   - User Split Instruction: ${note}`);
    } else {
      lines.push(`${idx + 1}. **节点 ID**: \`${node.id}\` | 拆件策略: \`${strat}\` | 拆件上限: **${maxParts} 件** | 默认下游视图: **${defViews} 视图** | 默认建模达标阈值: **${targetScore}%**`);
      if (balNode) lines.push(`   - 上游整机正交蓝图 (\`${balNode.id}\`): ${getViewKeysForNode(balNode).map(k => `<directory>/work/graph_inputs/${balNode.id}_${k}.png`).join('、')}`);
      if (note) lines.push(`   - 用户补充拆件要求: ${note}`);
    }
  });
  lines.push('');
  if (isEn) {
    lines.push('### Step 4: Register BOM & Auto-Spawn Downstream Confirmed Part Chains');
    lines.push('Write `<directory>/work/register-auto-split.json` (each BOM item automatically spawns and wires `part_design [split audit + confirm gate] -> part_views -> blender_model -> model_scorer -> clay_assembly -> assembly_export`):');
  } else {
    lines.push('### 第 4 步：注册 BOM 并在画布自动派生下游节点链');
    lines.push('写出 `<directory>/work/register-auto-split.json`（执行后将自动生成并连接每件对应的 `part_design（结构审计 + 定稿确认门禁）→ part_views → blender_model → model_scorer → clay_assembly → assembly_export`）：');
  }
  lines.push('```json');
  lines.push(JSON.stringify({
    input: '<path>',
    nodes: targets.map(n => ({
      nodeId: n.id,
      summaryNote: isEn ? 'Concise summary of the decomposed assembly BOM' : '简述本次拆件方案与核心物理底座分工',
      autoSpawn: n.params?.autoSpawnNodes !== false,
      bomParts: [
        {
          partId: 'part_main_01',
          partName: isEn ? 'Main Hard-Surface Part' : '主硬表面部件',
          surfaceType: 'hard_surface',
          symmetryX: true,
          viewCount: Number(n.params?.defaultViews) === 4 ? 4 : 6,
          mountBase: isEn ? 'Flat octagonal socket on top deck center' : '顶层平台正中央八角形基座接口',
          sourceBbox: [0.35, 0.12, 0.65, 0.45],
          guideBboxes: {front: [0.38, 0.10, 0.62, 0.44], top: [0.38, 0.30, 0.62, 0.54]},
          splitHint: isEn ? 'Isolate cleanly with complete occluded back faces and true mountBase only' : '独立拆出该部件并补全被遮挡背面与真实安装接口，严禁脑补额外连体底座',
        },
      ],
    })),
  }, null, 2));
  lines.push('```');
  lines.push(`node "${cliScript}" register-auto-split "<directory>/work/register-auto-split.json" "<path>"`);
  lines.push(`node "${sessionScript}" complete ${origin} ${request.id}`);
  lines.push('');
  lines.push(isEn
    ? `Abort & unlock on error: node "${sessionScript}" fail ${origin} ${request.id} "Reason"`
    : `异常中止（务必调用以解锁节点）：node "${sessionScript}" fail ${origin} ${request.id} "失败原因"`);
  return lines.join('\n');
}

function buildClayAssemblyPrompt(request, normRoot, origin, p, g, targets, clayAsmNode, isEn) {
  const sessionScript = `${normRoot}/scripts/mgem-session.mjs`;
  const cliScript = `${normRoot}/scripts/node-graph-cli.mjs`;
  const lines = [];
  const note = String(clayAsmNode?.params?.assemblyNote || '').trim();
  const targetH = Number(p?.targetHeight) || 1.65;

  if (isEn) {
    lines.push('Please complete **Stage 2: Multi-Part Clay Assembly & Fit Alignment (`clay_assembly`)** for MorphoGem (`Auto_AI_Model` BlenderMCP pipeline). Report progress and final alignment metrics in **English**.');
    lines.push('');
    lines.push('### Required Skill (Read First)');
    lines.push(`1. **BlenderMCP 4-Stage Modeling & Clay Assembly SOP**: \`${normRoot}/skills/morphogem-blender-mcp-modeling/SKILL.md\``);
    lines.push('');
    lines.push('### Core Iron Rule: Align Clay Parts Together, NEVER Merge Meshes (Subsequent Coloring MUST Remain Per-Part!)');
    lines.push('- **Non-Destructive Assembly**: Load all individual clay `.fbx` parts into one Blender verification scene alongside the reference concept / full-body guide, calibrate each part\'s `position [x, y, z]`, `rotation [rx, ry, rz]`, and `scale` (Blender Z-up meters, total height ~`' + targetH.toFixed(2) + 'm`), and eliminate inter-part clipping or floating socket gaps.');
    lines.push('- **STRICT PER-PART PRESERVATION**: **DO NOT boolean-union or join parts into one single mesh!** If any part\'s contact socket requires minor clay BMesh adjustment, export that part back as **its own separate `.fbx`**. After confirming `clay_assembly`, every part will automatically unlock **Stage 3: Per-Part Coloring (`coloring`)** individually.');
    lines.push('');
    lines.push('### Step 1: Begin Session & Export Current Clay FBX Parts + Reference Guides');
    lines.push(`node "${sessionScript}" begin ${origin} ${request.id}`);
    lines.push(`node "${cliScript}" export-inputs "<path>" "<directory>/work/graph_inputs"`);
    lines.push('');
    lines.push('### Step 2: Participating Independent Clay Parts to Align');
  } else {
    lines.push('请完成 MorphoGem × Auto_AI_Model 管线的「**阶段 2：多部件白模预拼接与防穿模对位（`clay_assembly`）**」。请全程使用**简体中文**汇报各部件空间对位与接口校验结果。');
    lines.push('');
    lines.push('### 必读技能规范（动手前必读）');
    lines.push(`1. **BlenderMCP 四阶建模与白模拼接规范**：\`${normRoot}/skills/morphogem-blender-mcp-modeling/SKILL.md\``);
    lines.push('');
    lines.push('### 核心铁律：白模阶段拼装对位，严禁合并网格（后续白模上色必须严格保持「分件上色」！）');
    lines.push(`- **无损预拼装**：在同一个 Blender 校验场景中同时载入全部件的当前白模 \`.fbx\` 与原画 / 全身比例三视图，校准每个独立部件的 \`position [x, y, z]\`、\`rotation [rx, ry, rz]\` 与 \`scale\`（Blender Z-up 米制，目标总高约 **${targetH.toFixed(2)}m**），消除部件间的穿模、错位与悬空缝隙。`);
    lines.push('- **严格保持独立分件**：**绝对禁止将多个部件布尔合并或 Join 为单一网格！** 如需对某个部件的插接面/接口做白模修形避让，请将其仍作为**独立单件 `.fbx`** 导出并在下方 `parts[].fbx` 填回。确认拼接达标后，系统将自动解锁各节点的「**阶段 3：分件上色 (`coloring`)**」独立逐件上色！');
    lines.push('');
    lines.push('### 第 1 步：开始会话并导出全部件当前白模 FBX 与比例参考图');
    lines.push(`node "${sessionScript}" begin ${origin} ${request.id}`);
    lines.push(`node "${cliScript}" export-inputs "<path>" "<directory>/work/graph_inputs"`);
    lines.push('');
    lines.push('### 第 2 步：参与白模预拼接对位的独立部件清单');
  }

  targets.forEach((node, idx) => {
    const pv = resolveUpstreamViewsNode(g, node.id);
    const partName = pv?.params?.partName || node.params?.title || node.id;
    const pl = p?.placements?.[node.id] || {position: [0, 0, 0.8], rotation: [0, 0, 0], scale: 1};
    const hasMesh = Array.isArray(node.data?.candidates) && node.data.candidates.length > 0;
    if (isEn) {
      lines.push(`${idx + 1}. **Model Node**: \`${node.id}\` | **Part**: **${partName}** | Clay Ready: ${hasMesh ? 'YES' : 'PENDING'} | Current Placement: pos=${JSON.stringify(pl.position)}, rot=${JSON.stringify(pl.rotation)}, scale=${pl.scale}`);
    } else {
      lines.push(`${idx + 1}. **建模节点**: \`${node.id}\` | **独立部件**: **「${partName}」** | 白模就绪: ${hasMesh ? '✓ 已就绪' : '待生成'} | 当前对位: pos=${JSON.stringify(pl.position)}, rot=${JSON.stringify(pl.rotation)}, scale=${pl.scale}`);
    }
  });
  if (note) {
    lines.push('');
    lines.push(isEn ? `- **User Assembly Requirement**: ${note}` : `- **用户拼接对位补充要求**: ${note}`);
  }
  lines.push('');
  if (isEn) {
    lines.push('### Step 3: Register Calibrated Placements & Unlock Per-Part Coloring (`register-clay-assembly`)');
    lines.push('Write `<directory>/work/register-clay-assembly.json` (leave `fbx` omitted unless that specific part\'s clay socket geometry was refined) and execute:');
  } else {
    lines.push('### 第 3 步：写回校准后的分件空间对位并解锁「3. 分件上色」（`register-clay-assembly`）');
    lines.push('写出 `<directory>/work/register-clay-assembly.json`（若未修改单件几何可省略 `fbx`，仅更新 `position/rotation/scale`；可选附带 `previewPng` 渲染整机白模拼接校验图）并执行：');
  }
  lines.push('```json');
  lines.push(JSON.stringify({
    input: '<path>',
    clayAssemblyNodeId: clayAsmNode?.id || '',
    targetHeight: targetH,
    confirm: true,
    summaryNote: isEn ? 'Aligned all clay parts with zero clipping; parts remain separate for per-part coloring.' : '已完成全部件白模空间比例对位与防穿模校验，保持独立分件进入分件上色。',
    previewPng: '<directory>/work/clay_assembly_preview.png',
    parts: targets.map(n => {
      const pl = p?.placements?.[n.id] || {position: [0, 0, 0.85], rotation: [0, 0, 0], scale: 1};
      return {
        nodeId: n.id,
        position: pl.position,
        rotation: pl.rotation,
        scale: pl.scale,
      };
    }),
  }, null, 2));
  lines.push('```');
  lines.push('```bash');
  lines.push(`node "${cliScript}" register-clay-assembly "<directory>/work/register-clay-assembly.json" "<path>"`);
  lines.push(`node "${sessionScript}" complete ${origin} ${request.id}`);
  lines.push('```');
  lines.push('');
  lines.push(isEn
    ? `Abort & unlock on error: node "${sessionScript}" fail ${origin} ${request.id} "Reason"`
    : `异常中止（务必调用以解锁节点）：node "${sessionScript}" fail ${origin} ${request.id} "失败原因"`);
  return lines.join('\n');
}

function buildBlenderMcpPrompt(request, normRoot, origin, g, targets, isEn) {
  const sessionScript = `${normRoot}/scripts/mgem-session.mjs`;
  const cliScript = `${normRoot}/scripts/node-graph-cli.mjs`;
  const lines = [];
  if (isEn) {
    lines.push('Please complete the **BlenderMCP 4-Stage Modeling & Quantitative Score Threshold Closed-Loop** task for MorphoGem (`Auto_AI_Model` architecture). Report progress and final scores in **English**.');
    lines.push('');
    lines.push('### Required Skill (MUST read before touching Blender!)');
    lines.push(`1. **BlenderMCP 4-Stage Closed-Loop Modeling & Scoring SOP**: \`${normRoot}/skills/morphogem-blender-mcp-modeling/SKILL.md\``);
    lines.push('');
    lines.push('### Core Rule: Strict Stage Order, Per-Part Coloring & Target Score Threshold Loop');
    lines.push('- **Mandatory Sequence**: **Stage 1 `clay` (Per-Part White-Mesh Geometry)** -> **Stage 2 `clay_assembly` (Non-Merging Multi-Part Clay Fit Alignment)** -> **Stage 3 `coloring` (Strictly PER-PART UV_LookDev + 3D Z-Buffer Delighted Albedo Projection)** -> **Stage 4 `material` (Per-Part Stylized PBR + Dual-Scale Colored AO `0.09m × 0.48m` + Blender 5.2 Compositor)**.');
    lines.push('- **Per-Part Coloring Rule**: Even after Clay Assembly (`clay_assembly`) calibrates multi-part placements, Stage 3 `coloring` and Stage 4 `material` ALWAYS run on each individual part separately so UV unwrap and projection stay 100% occlusion-free!');
    lines.push('- **Blender Z-up Axial Alignment**: Keep every part facing **`-Y` (front)** with **`+Z` up**, anatomical **`left = +X`** (`left` ortho view faces screen left `<--`), and anatomical **`right = -X`** (`right` ortho view faces screen right `-->`), matching Stage-2 6-view blueprints and `lookdev_pipeline.py`.');
    lines.push('- **Threshold Gate**: After building or refining a stage, ALWAYS run `score-blender-node` (or MCP `part_render_and_score_stage`). While `score < targetScore` (up to `maxIterations`), inspect the 4-column diagnostic audit board & Red/Orange defect boxes, patch BMesh/UV/PBR parameters directly at the flagged coordinates, and re-score until `score >= targetScore`!');
    lines.push('');
    lines.push('### Step 1: Begin Session & Export Multi-View Blueprints');
    lines.push(`node "${sessionScript}" begin ${origin} ${request.id}`);
    lines.push(`node "${cliScript}" export-inputs "<path>" "<directory>/work/graph_inputs"`);
    lines.push('');
    lines.push('### Step 2: Target BlenderMCP Modeling & Scorer Nodes');
  } else {
    lines.push('请完成 MorphoGem × Auto_AI_Model 管线的「**BlenderMCP 四阶建模（含白模拼接与分件上色）及阈值闭环打分**」任务。请全程使用**简体中文**汇报每轮得分与修补进展。');
    lines.push('');
    lines.push('### 必读技能规范（调用 BlenderMCP 建模前必须先阅读！）');
    lines.push(`1. **BlenderMCP 四阶建模与阈值闭环规范（必读）**：\`${normRoot}/skills/morphogem-blender-mcp-modeling/SKILL.md\``);
    lines.push('');
    lines.push('### 核心铁律：先白模 → 白模预拼接对位 → 分件独立上色 → 分件材质，严格达标再晋级');
    lines.push('- **严格四阶顺序**：**阶段 1 `clay`（单件白模纯几何结构锁定，V2 红框轮廓 + 橙框曲面双检）** → **阶段 2 `clay_assembly`（多部件白模预拼接与防穿模对位，保持独立分件不合并）** → **阶段 3 `coloring`（严格分件独立上色：`UV_LookDev` + 3D Z-Buffer 多视图去光影反照率投射）** → **阶段 4 `material`（分件风格化 PBR + `0.09m × 0.48m` 双尺度有色 AO 5D 评测）**。');
    lines.push('- **分件上色铁律**：白模拼接阶段仅校准各部件空间位置/比例与接口，**严禁合并网格**；进入 `coloring` 与 `material` 阶段后，仍必须对每个独立部件单独上色与打分（已校准的拼接坐标 `placements` 会自动保留至最终合体导出）。');
    lines.push('- **Blender Z-up 朝向对齐**：全部部件严格保持**正面朝 `-Y`、背面朝 `+Y`、顶部朝 `+Z`**，部件自身左侧为 `+X`（`left` 视图正面朝左 `<--`）、自身右侧为 `-X`（`right` 视图正面朝右 `-->`），与阶段二正交六视图及 `lookdev_pipeline.py` 相机严格同向。');
    lines.push('- **阈值闭环门控**：每轮产出 `.fbx` 后必须调用 `score-blender-node`（或 MCP `part_render_and_score_stage`）获取客观分数与 4 列诊断看板图。只要 `score < 目标阈值` 且未超 `maxIterations`，必须根据红框/橙框缺陷坐标定点修改 BMesh 几何或材质参数并重跑打分，**直到 `score >= 目标阈值` 才可晋级下一阶段或完成会话！**');
    lines.push('');
    lines.push('### 第 1 步：开始会话并导出多视图参考图与上一轮缺陷报告');
    lines.push(`node "${sessionScript}" begin ${origin} ${request.id}`);
    lines.push(`node "${cliScript}" export-inputs "<path>" "<directory>/work/graph_inputs"`);
    lines.push('');
    lines.push('### 第 2 步：待建模与闭环打分节点契约');
  }

  targets.forEach((node, idx) => {
    const pv = resolveUpstreamViewsNode(g, node.id);
    const sc = resolveDownstreamScorerNode(g, node.id);
    const stage = BLENDER_MODEL_STAGES.includes(node.params?.stage) ? node.params.stage : 'clay';
    const stageLabelZh = stage === 'clay'
      ? '1. 白模阶段 (clay)'
      : stage === 'clay_assembly'
        ? '2. 白模拼接阶段 (clay_assembly)'
        : stage === 'coloring'
          ? '3. 分件上色阶段 (coloring · 保持分件独立)'
          : '4. 分件材质阶段 (material)';
    const stageLabelEn = stage === 'clay'
      ? 'Stage 1: Clay White-Mesh (clay)'
      : stage === 'clay_assembly'
        ? 'Stage 2: Non-Merging Clay Assembly Fit (clay_assembly)'
        : stage === 'coloring'
          ? 'Stage 3: Per-Part Coloring & Albedo (coloring)'
          : 'Stage 4: Per-Part Stylized PBR Material (material)';
    const threshold = sc ? effectiveThresholdForStage(sc, stage) : 88;
    const maxIter = sc?.params?.maxIterations || 5;
    const viewKeys = pv ? getViewKeysForNode(pv) : GRAPH_VIEWS_4;
    const partName = pv?.params?.partName || node.params?.title || node.id;
    const completed = node.data?.completedStages || {};
    const useClayAsm = shouldUseClayAssemblyStage(g, node);
    const prevScore = sc?.data?.currentScore;
    const prevDefects = Array.isArray(sc?.data?.defects) ? sc.data.defects.slice(0, 3) : [];
    const prevSurfDefects = Array.isArray(sc?.data?.surfaceDefects) ? sc.data.surfaceDefects.slice(0, 3) : [];

    if (isEn) {
      lines.push(`${idx + 1}. **Model Node**: \`${node.id}\` | **Part**: **${partName}** | **Scorer Node**: \`${sc?.id || 'none'}\``);
      lines.push(`   - **Current Stage**: **${stageLabelEn}** (Completed: clay=${Boolean(completed.clay)}, clay_assembly=${useClayAsm ? Boolean(completed.clay_assembly) : 'skipped'}, coloring=${Boolean(completed.coloring)}, material=${Boolean(completed.material)})`);
      lines.push(`   - **Target Score Threshold**: **>= ${threshold}%** | **Max Iterations**: ${maxIter} | Auto-Advance on Pass: ${sc?.params?.autoAdvanceStage !== false}`);
      lines.push(`   - **Modeling Config**: mode=\`${node.params?.modelingMode || 'procedural_bmesh'}\`, symmetryX=${Boolean(node.params?.symmetryX)}, subdiv=${node.params?.subdivLevels ?? 2}, bevel=${node.params?.bevelWidth ?? 0.004}, dualScaleAO=${node.params?.dualScaleAo !== false}, residualProjection=${node.params?.residualProjection !== false}`);
      lines.push(`   - **Reference Blueprints**: ${viewKeys.map(vk => `\`<directory>/work/graph_inputs/${pv?.id || 'views'}_${vk}.png\``).join(', ')}`);
      if (node.params?.modelingNote) lines.push(`   - User Note: ${node.params.modelingNote}`);
      if (prevScore != null && !scorerPassed(sc, g)) {
        lines.push(`   - **Previous Iteration Score**: ${prevScore}% (target ${threshold}% — MUST FIX DEFECTS BELOW):`);
        for (const d of prevDefects) {
          lines.push(`     * [RED ${d.id} ${d.view}] ${d.cause || d.dominant_cause} @ bbox=${JSON.stringify(d.bbox_px)} ${d.fix_action || ''}`);
        }
        for (const sd of prevSurfDefects) {
          lines.push(`     * [ORANGE ${sd.id} ${sd.view}] ${sd.cause} @ bbox=${JSON.stringify(sd.bbox_px)}`);
        }
      }
    } else {
      lines.push(`${idx + 1}. **建模节点**: \`${node.id}\` | **目标部件**: **「${partName}」** | **打分节点**: \`${sc?.id || '未连接'}\``);
      lines.push(`   - **当前所处阶段**: **${stageLabelZh}**（已完成：白模=${completed.clay ? '✓' : '待达标'}，白模拼接=${useClayAsm ? (completed.clay_assembly ? '✓' : '待确认') : '已跳过'}，分件上色=${completed.coloring ? '✓' : '待达标'}，分件材质=${completed.material ? '✓' : '待达标'}）`);
      lines.push(`   - **目标分数阈值**: **≥ ${threshold}%** | **最大自动迭代轮数**: ${maxIter} 轮 | 达标自动晋级下一阶段: ${sc?.params?.autoAdvanceStage !== false ? '开启' : '关闭'}`);
      lines.push(`   - **建模与材质参数**: 模式=\`${node.params?.modelingMode || 'procedural_bmesh'}\` · X对称=${Boolean(node.params?.symmetryX)} · 细分=${node.params?.subdivLevels ?? 2} · 倒角=${node.params?.bevelWidth ?? 0.004} · 残差上色=${node.params?.residualProjection !== false} · 双尺度有色AO=${node.params?.dualScaleAo !== false}`);
      lines.push(`   - **基准正交多视图**: ${viewKeys.map(vk => `\`<directory>/work/graph_inputs/${pv?.id || 'views'}_${vk}.png\``).join('、')}`);
      if (node.params?.modelingNote) lines.push(`   - 用户补充建模要求: ${node.params.modelingNote}`);
      if (prevScore != null && !scorerPassed(sc, g)) {
        lines.push(`   - **上一轮打分结果**: ${prevScore}%（目标 ${threshold}%，本轮必须优先修补以下缺陷）：`);
        for (const d of prevDefects) {
          lines.push(`     * [红框 ${d.id} · ${d.view}] ${d.cause || d.dominant_cause} 区域=${JSON.stringify(d.bbox_px)} ${d.fix_action || ''}`);
        }
        for (const sd of prevSurfDefects) {
          lines.push(`     * [橙框 ${sd.id} · ${sd.view}] ${sd.cause} 区域=${JSON.stringify(sd.bbox_px)}`);
        }
      }
    }
    lines.push('');
  });

  if (isEn) {
    lines.push('### Step 3: Closed-Loop Build -> Register -> Score -> Iterate Until Target Score Reached');
    lines.push('For each target part, repeat inside the current stage until `score >= targetScore` (then advance cleanly through `clay -> clay_assembly -> per-part coloring -> material`):');
  } else {
    lines.push('### 第 3 步：执行建模 → 注册阶段 FBX → 自动渲染打分 → 未达标则循环修补');
    lines.push('对每个独立部件按当前阶段执行 BlenderMCP 建模/分件上色/材质构建，导出二进制 `.fbx` 与贴图后执行以下注册与打分闭环命令（达标将自动按 `clay → clay_assembly（白模拼接）→ coloring（分件上色）→ material` 推进）：');
  }
  lines.push('```json');
  lines.push(JSON.stringify({
    input: '<path>',
    nodes: targets.map(n => ({
      nodeId: n.id,
      scorerNodeId: resolveDownstreamScorerNode(g, n.id)?.id || '',
      stage: BLENDER_MODEL_STAGES.includes(n.params?.stage) ? n.params.stage : 'clay',
      fbx: `<directory>/work/${n.id}_${n.params?.stage || 'clay'}.fbx`,
      resources: [],
    })),
  }, null, 2));
  lines.push('```');
  lines.push('```bash');
  lines.push(`node "${cliScript}" register-blender-stage "<directory>/work/register-blender-stage.json" "<path>"`);
  for (const n of targets) {
    const sc = resolveDownstreamScorerNode(g, n.id);
    lines.push(`node "${cliScript}" score-blender-node "<path>" "${sc?.id || n.id}" "<directory>/work/score_${n.id}" --output "<path>"`);
  }
  lines.push(`# Once target score threshold is satisfied, notify MorphoGem canvas to hot-refresh:`);
  lines.push(`node "${sessionScript}" complete ${origin} ${request.id}`);
  lines.push('```');
  lines.push('');
  lines.push(isEn
    ? `Progress update: node "${sessionScript}" progress ${origin} ${request.id} "BlenderMCP modeling & scoring iteration..."\nAbort & unlock on error: node "${sessionScript}" fail ${origin} ${request.id} "Reason"`
    : `进度汇报：node "${sessionScript}" progress ${origin} ${request.id} "BlenderMCP 建模与打分迭代中..."\n异常中止（务必调用以解锁节点）：node "${sessionScript}" fail ${origin} ${request.id} "失败原因"`);
  return lines.join('\n');
}

export function buildNodeGraphViewsPrompt(request, appRoot, origin, p, targetNodeIds = null, locale = 'zh-CN') {
  const isEn = normalizeLocale(locale) === 'en';
  const g = ensureNodeGraph(p);
  const normRoot = String(appRoot || '').replace(/\\/g, '/');
  const sessionScript = `${normRoot}/scripts/mgem-session.mjs`;
  const cliScript = `${normRoot}/scripts/node-graph-cli.mjs`;
  const alignScript = `${normRoot}/scripts/align_views.py`;

  const selection = selectAiPipelineTargets(g, targetNodeIds);
  if (selection.stage === 'auto_split' && selection.targets.length > 0) {
    return buildAutoSplitPrompt(request, normRoot, origin, g, selection.targets, isEn);
  }
  if (selection.stage === 'clay_assembly' && selection.targets.length > 0) {
    return buildClayAssemblyPrompt(request, normRoot, origin, p, g, selection.targets, selection.clayAssemblyNode || null, isEn);
  }
  if (selection.stage === 'blender_mcp' && selection.targets.length > 0) {
    return buildBlenderMcpPrompt(request, normRoot, origin, g, selection.targets, isEn);
  }
  const targets = selection.targets;
  if (targets.some(n => frontPhase(g,n) !== 'off') && targets.every(n => ['balance_views','part_views'].includes(n.type))) {
    const task = buildStageSessionPrompt({stage:'views', appRoot:normRoot, project:p, projectPath:'<path>', projectDir:'<directory>',
      targetNodeIds:targets.map(n => n.id), locale, freshSession:true});
    return [`node "${sessionScript}" begin ${origin} ${request.id}`,
      `node "${cliScript}" export-inputs "<path>" "<directory>/work/graph_inputs"`, task,
      `node "${sessionScript}" complete ${origin} ${request.id}`].join('\n');
  }
  const hasDesignTargets = targets.some(n => n.type === 'part_design');
  const hasViewTargets = targets.some(n => n.type === 'part_views' || n.type === 'balance_views');
  const hasSixViewTargets = targets.some(n => (n.type === 'part_views' || n.type === 'balance_views') && getViewKeysForNode(n).length === 6);
  const hasDownstreamFromDesign = targets.some(n => {
    if (n.type !== 'part_views') return false;
    const se = incomingEdges(g, n.id, 'source')[0];
    return se && getNode(g, se.fromNode)?.type === 'part_design';
  });

  const lines = [];
  if (isEn) {
    if (hasDesignTargets && !hasViewTargets) {
      lines.push('Please complete **Stage 1: AI Part Split & Iterative Design Refinement** for the MorphoGem Node-Graph workflow. Report progress and results in **English**.');
    } else if (hasDesignTargets && hasViewTargets) {
      lines.push('Please complete the **AI Part Split / Refinement & Orthographic Multi-View** task for the MorphoGem Node-Graph workflow. Report progress and results in **English**.');
    } else {
      lines.push('Please complete the **AI Orthographic Multi-View Part Decomposition & Painting** task for the MorphoGem Node-Graph workflow. Report progress and results in **English**.');
    }
    lines.push('');
    lines.push('### Required MorphoGem Skills (MUST read before generating any images!)');
    let skillIdx = 1;
    if (hasDesignTargets || hasDownstreamFromDesign) {
      lines.push(`${skillIdx++}. **Part Split & Iterative Design Refinement**: \`${normRoot}/skills/morphogem-part-split-refine/SKILL.md\``);
    }
    if (hasViewTargets) {
      lines.push(`${skillIdx++}. **Orthographic Projection & Part Contracts**: \`${normRoot}/skills/morphogem-orthographic-views/SKILL.md\``);
    }
    lines.push(`${skillIdx++}. **Pure Albedo & Ambient Shading Rules**: \`${normRoot}/skills/morphogem-albedo-shading/SKILL.md\``);
    lines.push(`${skillIdx++}. **RGBA Pocket Cutout, Pixel Alignment & Lock Protocol**: \`${normRoot}/skills/morphogem-alpha-alignment/SKILL.md\``);
    lines.push('');
    lines.push('### Step 1: Begin Session & Sync Latest `.mgem` Canvas State (Run First)');
    lines.push(`node "${sessionScript}" begin ${origin} ${request.id}`);
    lines.push('Confirm the JSON output includes `"saved": true` and record `path` (active `project.mgem`) and `directory` (project work folder).');
    lines.push('');
    lines.push('### Step 2: Export Reference Inputs, Existing Part Designs, Mask Overlays & Proportion Ruler');
    lines.push(`node "${cliScript}" export-inputs "<path>" "<directory>/work/graph_inputs"`);
    lines.push('Inspect every exported image (including any `<nodeId>_current_design.png`, `<partDesignId>.png`, `<nodeId>_mask_overlay.png`, and `proportion_ruler_<R>H.png`) with your vision tool. Strictly separate **Source/Master Design**, **Mask Overlay** (exact extraction region), and **Style Reference** (brushwork/coloring transfer ONLY).');
    lines.push('');
    if (hasDesignTargets && !hasViewTargets) {
      lines.push('### Step 3: Stage 1 — Isolate Single-Part Master Design & Apply Iterative Refinement');
      lines.push('- **Single-Part Master Design Focus**: Output ONE clean, upright, zero-perspective front master design per `part_design` node (`1024×1024` or `2048×2048` RGBA). Do NOT generate 4-view sheets in this stage.');
      lines.push('- **Visual master**: Match the original paint, saturation and edge treatment. Avoid background shadows without forcing dark outlines.');
      if (selection.deferredViewCount > 0) {
        lines.push(`- **Staged Gate**: ${selection.deferredViewCount} downstream multi-view node(s) are intentionally deferred to Stage 2 so the user can review and iteratively refine these split parts first.`);
      }
      lines.push('');
    } else {
      lines.push(hasSixViewTargets
        ? '### Step 3: Generate Orthographic Views per Node Contract (Front Anchor First -> Left / Right / Back -> Top / Bottom)'
        : '### Step 3: Generate Orthographic Views per Node Contract (Front Anchor First -> Left / Right / Back)');
      lines.push('- **Orientation & Mirror Law**: `front` 0°; `left` **character-left profile facing left (`<--`)**; `right` **character-right profile facing right (`-->`)**; `back` 180° (**horizontally mirrored** relative to `front` for asymmetric accessories!). In T-Pose profiles, the near arm points straight toward the camera — never draw an extra forward-pointing arm.');
      if (hasSixViewTargets) {
        lines.push('- **6-View Axial Law (`top` & `bottom`, Blender `NumPad 7` / `Ctrl+NumPad 7` Standard)**: Horizontal X-axis of BOTH `top` and `bottom` MUST match `front` left-to-right WITHOUT horizontal mirroring! In `top` (overhead `-Z`), the object\'s front faces **DOWN (`↓`)** and back faces **UP (`↑`)**. In `bottom` (underside `+Z`), the object\'s front faces **UP (`↑`)** and back faces **DOWN (`↓`)**. Width matches `front` X-span and height matches `left`/`right` Z-depth!');
      }
      lines.push('- **Pure Albedo & Interior Cutout Law**: Zero perspective, uniform ambient flat lighting (no cast drop-shadows or harsh white specular hotspots), closed dark outer linework on white garments, and punch out enclosed white background pockets inside hair loops, ribbons, and armpit/shoe gaps.');
      lines.push('');
    }
  } else {
    if (hasDesignTargets && !hasViewTargets) {
      lines.push('请完成 MorphoGem 节点蓝图工作流中的「**阶段一：独立拆分件与设计细化迭代**」。请全程使用**简体中文**向用户汇报进度与结果。');
    } else if (hasDesignTargets && hasViewTargets) {
      lines.push('请完成 MorphoGem 节点蓝图工作流中的「AI 拆分件细化与正交多视图绘制」。请全程使用**简体中文**向用户汇报进度与结果。');
    } else {
      lines.push('请完成 MorphoGem 节点蓝图工作流中的「AI 自定义部件正交多视图拆解与绘制」。请全程使用**简体中文**向用户汇报进度与结果。');
    }
    lines.push('');
    lines.push('### 必读技能规范（动手生图前必须先阅读！）');
    let skillIdx = 1;
    if (hasDesignTargets || hasDownstreamFromDesign) {
      lines.push(`${skillIdx++}. **拆分件与设计细化迭代规范（必读）**：\`${normRoot}/skills/morphogem-part-split-refine/SKILL.md\``);
    }
    if (hasViewTargets) {
      lines.push(`${skillIdx++}. **正交投影与独立部件拆解契约（必读）**：\`${normRoot}/skills/morphogem-orthographic-views/SKILL.md\``);
    }
    lines.push(`${skillIdx++}. **纯净固有色（Albedo）与均匀平光规范**：\`${normRoot}/skills/morphogem-albedo-shading/SKILL.md\``);
    lines.push(`${skillIdx++}. **透明内孔镂空、像素对齐与局部节点锁协议**：\`${normRoot}/skills/morphogem-alpha-alignment/SKILL.md\``);
    lines.push('');
    lines.push('### 第 1 步：开始会话并同步最新 `.mgem` 画布状态（必须最先执行）');
    lines.push(`node "${sessionScript}" begin ${origin} ${request.id}`);
    lines.push('确认输出包含 `"saved": true` 并记录返回的 `path`（主 `project.mgem` 路径）与 `directory`（项目工作目录）。');
    lines.push('');
    lines.push('### 第 2 步：导出画布输入参考图、当前拆分件母版、Mask 边界合成图与头身比标尺');
    lines.push(`node "${cliScript}" export-inputs "<path>" "<directory>/work/graph_inputs"`);
    lines.push('解包后请务必调用读图工具逐张检视（包括 `<nodeId>_current_design.png` 当前细化底图、上游 `<partDesignId>.png` 细化母版、`<nodeId>_mask_overlay.png` 遮罩高亮合成图与 `proportion_ruler_<R>H.png` 标尺图），严格隔离「主设计/母版来源」、「Mask 像素拆件边界」与「画风笔触参考」。');
    lines.push('');
    if (hasDesignTargets && !hasViewTargets) {
      lines.push('### 第 3 步：阶段一 · 独立拆分件与设计细化迭代（确认母版后再生成多视图）');
      lines.push('- **单件正面母版定位**：每个 `part_design` 节点只需产出 **1 张**端正居中、零透视的正面独立部件母版设计图（透明底 RGBA PNG），本阶段**不要**直接画四视图。');
      lines.push('- **视觉母版**：保留原画配色、明暗和原有边缘处理，去除背景投影，不强制添加深色描边。');
      if (selection.deferredViewCount > 0) {
        lines.push(`- **分阶段把关**：下游 ${selection.deferredViewCount} 个多视图节点已自动暂缓至阶段二；本轮写回后请展示拆件/细化效果供用户审阅，待用户满意后再一键生成正交四视图。`);
      }
      lines.push('');
    } else {
      lines.push(hasSixViewTargets
        ? '### 第 3 步：按节点契约逐一绘制正交多方向视图（先立正面基准，再推左/右/背，六视图再补顶/底）'
        : '### 第 3 步：按节点契约逐一绘制正交多方向视图（先立正面基准，再推左/右/背）');
      lines.push('- **方向与镜像铁律**：`front` 正面 0°；`left` **角色/物件自身左侧面**（面朝画面左方 `<--`）；`right` **角色/物件自身右侧面**（面朝画面右方 `-->`）；`back` 背面 180°（左右不对称装饰必须与正面严格水平镜像！）。侧面 T-Pose 近端手臂朝镜头方向平伸，严禁多画一条向前伸出的手臂。');
      if (hasSixViewTargets) {
        lines.push('- **六视图顶/底正交铁律（Blender `NumPad 7` / `Ctrl+NumPad 7` 坐标系）**：`top`（顶视俯视）与 `bottom`（底视仰视）的**画面左右（X 轴）均与 `front` 正视图严格同向、绝不左右翻转**！`top` 顶视中物体正面朝**下 (`↓`)**、背面朝**上 (`↑`)**；`bottom` 底视中物体正面朝**上 (`↑`)**、背面朝**下 (`↓`)**；水平宽度与 `front` 对齐，前后深度与 `left`/`right` 对齐。');
      }
      lines.push('- **纯净光影与内孔镂空铁律**：无透视平行投影（Orthographic），360° 均匀漫射平光（无硬边落影/强高光白斑），浅色衣物保持闭合深色外轮廓线；抠为 RGBA 透明底时务必同步清理发环、蝴蝶结、颈侧发隙与双鞋之间的闭合纯白背景孤岛。');
      lines.push('');
    }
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
    const hasMask = Boolean(maskNode?.data?.image || node.data?.maskImage);
    const maskMode = node.params?.maskMode || 'auto';
    const maskColor = node.params?.maskColor || '#ff3b30';
    const res = node.params?.resolution || 1024;
    const craftRules = craftRulesForPart(node, isEn);
    const modCraftRules = Array.isArray(node.params?.modCraftRules) ? node.params.modCraftRules : [];

    if (node.type === 'part_design') {
      const isRefine = Boolean(node.data?.image?.sha256);
      const nextRevNum = (Array.isArray(node.data?.revisions) ? node.data.revisions.length : 0) + 1;
      const surfaceType = node.params?.surfaceType || 'general';
      const surfaceRule = surfaceCraftRule(surfaceType, isEn, false);
      const refineMode = node.params?.refineMode || 'enhance_detail';
      const refinePrompt = (node.params?.refinePrompt || '').trim();
      const splitHint = (node.params?.splitHint || '').trim();
      const curExt = fileExtOrPng(node.data?.image?.path);
      const srcExt = fileExtOrPng(srcNode?.data?.image?.path);
      const refineModeDesc = refineMode === 'keep_silhouette'
        ? (isEn ? 'Keep Silhouette Locked — refine textures, panel seams, bevel clarity & surface details only' : '保持外轮廓剪影锁定 — 仅精修表面纹理、分缝、倒角锐度与材质细节')
        : refineMode === 'redesign_structure'
          ? (isEn ? 'Redesign Local Structure — re-engineer 3D silhouette/sub-assemblies per instructions while matching source palette' : '允许重构局部立体造型 — 按细化要求重新设计结构层次与组件造型，保持原画配色世界观')
          : (isEn ? 'Enhance Structural Detail — keep core identity/palette while enriching bevel depth, mechanical/ornamental layers & seams' : '增强结构与细节层次 — 保持核心外形与配色识别度，强化倒角厚度、机械/装饰层级与分件接缝');
      const surfaceLabel = surfaceType === 'hard_surface'
        ? (isEn ? 'Hard-Surface / Mechanical / Weapon / Armor (BlenderMCP-Ready)' : '硬表面 / 机械 / 武器 / 护甲（BlenderMCP 友好）')
        : surfaceType === 'organic'
          ? (isEn ? 'Organic / Character / Cloth' : '有机体 / 角色 / 服饰')
          : (isEn ? 'General Part Design' : '通用独立部件');

      if (isEn) {
        lines.push(`${idx + 1}. **Node ID**: \`${node.id}\` | **Part Split & Design Node**: **"${node.params?.partName || 'New Part'}"**`);
        lines.push(`   - Output Specification: 1 × \`${res}×${res}\` upright front master design RGBA PNG (\`<directory>/images/${node.id}-design.png\`)`);
        lines.push(`   - Surface Type: **${surfaceLabel}**`);
        if (isRefine) {
          lines.push(`   - 🎨 **MODE: PHASE B — ITERATIVE DESIGN REFINEMENT (Target Revision: \`v${nextRevNum}\`)**`);
          lines.push(`     * **Mandatory Current Base Image**: Read \`<directory>/work/graph_inputs/${node.id}_current_design${curExt}\` and edit directly from it — NEVER discard the approved layout!`);
          lines.push(`     * Refinement Strategy: ${refineModeDesc}`);
          lines.push(`     * Refinement Instructions: ${refinePrompt || 'Sharpen silhouette cleanliness, surface material separation, and structural clarity while keeping the current design cohesive.'}`);
        } else {
          lines.push(`   - ✂️ **MODE: PHASE A — INITIAL PART SPLIT (Target Revision: \`v1\`)**`);
          lines.push(`     * Isolate ONLY **"${node.params?.partName || 'target part'}"** from the upstream concept, strip all occluding neighbor parts (hands, hair, straps, garments), and reconstruct occluded boundaries cleanly in an upright 90° centered front composition.`);
        }
        if (splitHint) lines.push(`   - Split & Reconstruction Note: ${splitHint}`);
        if (surfaceRule) lines.push(`   - Surface Craft Rule: ${surfaceRule}`);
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
          lines.push(`     * **MUST Inspect Composite Guide**: \`<directory>/work/graph_inputs/${node.id}_mask_overlay.png\` (extract ONLY the 100% bright region inside the \`#00F0FF\` cyan contour).`);
        }
        for (const rule of craftRules) lines.push(`   - 3D Part Rule: ${rule}`);
        lines.push(`   - Upstream Design Input: \`${srcNode?.id || 'unconnected'}\`${srcNode?.type === 'part_design' ? ` *(parent part_design: \`<directory>/work/graph_inputs/${srcNode.id}${srcExt}\`)*` : ` (${srcNode?.data?.image?.filename || 'none'})`}`);
        if (styleNode?.data?.image) {
          lines.push(`   - Style Reference: \`${styleNode.id}\` (${styleNode.data.image.filename}) — ${styleNode.params?.note || 'match linework & shading only'}`);
        }
      } else {
        lines.push(`${idx + 1}. **节点 ID**: \`${node.id}\` | **拆分件与细化目标**: **「${node.params?.partName || '新拆分部件'}」**`);
        lines.push(`   - 输出规格: 1 张 \`${res}×${res}\` 端正居中正面母版设计图（RGBA 透明底 PNG，\`<directory>/images/${node.id}-design.png\`）`);
        lines.push(`   - 表面材质类型: **${surfaceLabel}**`);
        if (isRefine) {
          lines.push(`   - 🎨 **执行模式：Phase B · 设计细化迭代（目标版本 \`v${nextRevNum}\`）**`);
          lines.push(`     * **必读当前细化底图**：请先读取 \`<directory>/work/graph_inputs/${node.id}_current_design${curExt}\`，在此版本基础上定向增量细化，严禁丢弃当前结构从零乱画！`);
          lines.push(`     * 细化策略: ${refineModeDesc}`);
          lines.push(`     * 用户细化指令: ${refinePrompt || '在保持当前构图与主配色的前提下，进一步提升结构清晰度、边缘利落度与表面材质层次。'}`);
        } else {
          lines.push(`   - ✂️ **执行模式：Phase A · 首次独立拆件（目标版本 \`v1\`）**`);
          lines.push(`     * 严格仅从上游设计图中拆出 **「${node.params?.partName || '目标部件'}」**，彻底去除握持手指、发丝、衣摆等邻近部件遮挡，合理补全被遮挡轮廓与闭合结构，以 90° 端正无透视正面居中构图输出。`);
        }
        if (splitHint) lines.push(`   - 拆件与补全说明: ${splitHint}`);
        if (surfaceRule) lines.push(`   - 表面工艺规范: ${surfaceRule}`);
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
          lines.push(`     * **必读高亮叠加引导图**: \`<directory>/work/graph_inputs/${node.id}_mask_overlay.png\`（仅提取 \`#00F0FF\` 青色轮廓内 100% 亮区，外围压暗部分 100% 剔除）。`);
        }
        for (const rule of craftRules) lines.push(`   - 3D 拆件工艺要点: ${rule}`);
        lines.push(`   - 上游设计输入: \`${srcNode?.id || '未连接'}\`${srcNode?.type === 'part_design' ? ` *（来自父级拆分件 \`<directory>/work/graph_inputs/${srcNode.id}${srcExt}\`）*` : ` (${srcNode?.data?.image?.filename || '未上传'})`}`);
        if (styleNode?.data?.image) {
          lines.push(`   - 画风参考输入: \`${styleNode.id}\` (${styleNode.data.image.filename}) — ${styleNode.params?.note || '严格对齐线条与上色质感，切勿混入其服饰发型'}`);
        }
      }
      lines.push('');
      return;
    }

    const effectiveNodeRatio = resolveNumericHeadBodyRatio(node.params?.headBodyRatio, node.params?.customHeadBodyRatio) || globalRatio;
    const poseDesc = node.params?.pose === 'a'
      ? (isEn ? 'A-Pose (arms ~35°-45° downward, clear armpit/waist gaps)' : 'A-Pose（双臂斜向下约 35°~45° 对称张开，腋下与腰侧留足透明间隙）')
      : node.params?.pose === 't'
        ? (isEn ? 'T-Pose (arms 90° horizontal, clear gap between shoes)' : 'T-Pose（双臂水平 90° 展开，双脚微开留出鞋间间隙）')
        : (isEn ? 'Neutral Orthographic Upright Pose (90° vertical axis, zero perspective)' : '物件/局部自然正交标准姿态（主轴 90° 垂直端正、零透视）');
    const viewKeys = getViewKeysForNode(node);
    const fromPartDesign = srcNode?.type === 'part_design';
    const srcExt = fileExtOrPng(srcNode?.data?.image?.path);
    const upstreamHardSurfaceRule = fromPartDesign
      ? surfaceCraftRule(srcNode.params?.surfaceType, isEn, true)
      : '';

    if (isEn) {
      lines.push(`${idx + 1}. **Node ID**: \`${node.id}\` | **Target Component**: **"${node.params?.partName || 'Full-Body 3-View Guide'}"**${node.params?.modName ? ` *(Mod: ${node.params.modName})*` : ''}`);
      lines.push(`   - Output Views: ${viewKeys.map(k => `\`${k}\``).join(', ')} (${viewKeys.length} × \`${res}×${res}\` RGBA transparent PNGs)`);
      lines.push(`   - Pose Requirement: ${poseDesc}`);
      if (viewKeys.length === 6) {
        lines.push(`   - 📐 **6-View Orthographic Blueprint Contract**: In \`top\` (front facing \`↓\`, X matches \`front\`) clearly depict top crown/shoulder/upper bevels & vents; in \`bottom\` (front facing \`↑\`, X matches \`front\`) cleanly close soles, underside recesses, pommel cap, or mounting sockets.`);
      }
      if (fromPartDesign) {
        lines.push(`   - 🔒 **LOCKED TO UPSTREAM REFINED PART MASTER (\`${srcNode.id}\`)**:`);
        lines.push(`     * **Read Master Design First**: \`<directory>/work/graph_inputs/${srcNode.id}${srcExt}\` (approved refined design for **"${srcNode.params?.partName || node.params?.partName}"**).`);
        lines.push(`     * Lock 100% of silhouette, bevels, panel lines, engravings, and color blocks to this master image across all ${viewKeys.length} orthographic views — do NOT revert to unrefined concept details or add unrequested attachments!`);
        if (upstreamHardSurfaceRule) lines.push(`     * ${upstreamHardSurfaceRule}`);
      }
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
      if (viewKeys.length === 6) {
        lines.push(`   - 📐 **六视图三维工程蓝图契约**：\`top\` 顶视（正面朝下 \`↓\`，X 宽对齐 \`front\`）重点清晰交代顶部轮廓、倒角、顶面开槽与肩/冠结构；\`bottom\` 底视（正面朝上 \`↑\`，X 宽对齐 \`front\`）清晰补全底部收口、鞋底/底座、握柄底盖或插接接口。`);
      }
      if (fromPartDesign) {
        lines.push(`   - 🔒 **严格锁定上游已细化拆分件母版（\`${srcNode.id}\`）**:`);
        lines.push(`     * **必读唯一外观母版**：\`<directory>/work/graph_inputs/${srcNode.id}${srcExt}\`（已确认定稿的 **「${srcNode.params?.partName || node.params?.partName}」** 细化设计图）。`);
        lines.push(`     * 全部 ${viewKeys.length} 个正交方向视图必须 100% 忠实还原该母版的轮廓、倒角、分缝、花纹与配色，**严禁**退回未细化前的旧原画造型或擅自增删结构！`);
        if (upstreamHardSurfaceRule) lines.push(`     * ${upstreamHardSurfaceRule}`);
      }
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
      lines.push(`   - 上游设计输入: \`${srcNode?.id || '未连接'}\` (${srcNode?.data?.image?.filename || '未上传'})`);
      if (styleNode?.data?.image) {
        lines.push(`   - 画风参考输入: \`${styleNode.id}\` (${styleNode.data.image.filename}) — ${styleNode.params?.note || '严格对齐线条与上色质感，切勿混入其服饰发型'}`);
      } else {
        lines.push('   - 画风参考: 未单独连接，100% 保持上游设计图的高完成度笔触与上色质感');
      }
      if (ratioNode?.data?.image) {
        lines.push(`   - 头身比参考输入: \`${ratioNode.id}\` (${ratioNode.data.image.filename}) — ${ratioNode.params?.note || '严格对齐头身比与四肢比例，切勿混入其外观设定'}`);
      }
    }
    lines.push('');
  });

  if (isEn) {
    lines.push(hasDesignTargets && !hasViewTargets
      ? '### Step 4: Run Mandatory RGBA Background Cutout & Centering (`align_views.py --single`)'
      : '### Step 4: Run Mandatory Pixel-Exact Baseline Alignment (`align_views.py`)');
    lines.push(hasDesignTargets && !hasViewTargets
      ? 'Run `align_views.py --single` on every split/refined design image to remove white backgrounds, punch enclosed white pockets, and center onto a clean RGBA square canvas:'
      : 'Run `align_views.py` on every node\'s raw outputs so all images have clean RGBA alpha and identical orthographic scale (`topY` / `bottomY`):');
  } else {
    lines.push(hasDesignTargets && !hasViewTargets
      ? '### 第 4 步：强制执行单图透明去底与画布居中（必跑 `align_views.py --single`！）'
      : '### 第 4 步：强制执行像素级上下基准线对齐（必跑 `align_views.py`！）');
    lines.push(hasDesignTargets && !hasViewTargets
      ? '对每个拆分/细化部件的原始图运行单图对齐模式，自动完成外围抠图、闭合白斑清理与标准正方形居中排布：'
      : '对每个节点的原始图运行对齐脚本，自动完成外围抠图、闭合白斑清理，并确保所有方向视图的 `topY` 与 `bottomY` 像素坐标严格一致：');
  }
  lines.push('```bash');
  for (const n of targets) {
    const res = n.params?.resolution || 1024;
    if (n.type === 'part_design') {
      lines.push(`python "${alignScript}" --single "<directory>/work/${n.id}_raw_design.png" --out-dir "<directory>/images" --size ${res} --prefix "${n.id}"`);
    } else if (n.type === 'balance_views' && getViewKeysForNode(n).length === 3) {
      lines.push(`python "${alignScript}" --front "<directory>/work/${n.id}_raw_front.png" --side "<directory>/work/${n.id}_raw_side.png" --back "<directory>/work/${n.id}_raw_back.png" --out-dir "<directory>/images" --size ${res} --prefix "${n.id}"`);
    } else if (getViewKeysForNode(n).length === 6) {
      lines.push(`python "${alignScript}" --front "<directory>/work/${n.id}_raw_front.png" --left "<directory>/work/${n.id}_raw_left.png" --right "<directory>/work/${n.id}_raw_right.png" --back "<directory>/work/${n.id}_raw_back.png" --top "<directory>/work/${n.id}_raw_top.png" --bottom "<directory>/work/${n.id}_raw_bottom.png" --out-dir "<directory>/images" --size ${res} --prefix "${n.id}"`);
    } else {
      lines.push(`python "${alignScript}" --front "<directory>/work/${n.id}_raw_front.png" --left "<directory>/work/${n.id}_raw_left.png" --right "<directory>/work/${n.id}_raw_right.png" --back "<directory>/work/${n.id}_raw_back.png" --out-dir "<directory>/images" --size ${res} --prefix "${n.id}"`);
    }
  }
  lines.push('```');
  lines.push('');

  const registerCmd = hasDesignTargets && !hasViewTargets ? 'register-designs' : 'register-views';
  const registerJsonName = hasDesignTargets && !hasViewTargets ? 'register-designs.json' : 'register-views.json';
  if (isEn) {
    lines.push('### Step 5: Register Outputs into `.mgem` & Complete Session');
    lines.push(`Write \`<directory>/work/${registerJsonName}\`:`);
  } else {
    lines.push('### 第 5 步：将成果 PNG 写回 `.mgem` 节点并通知前端无损热刷新');
    lines.push(`准备好 \`<directory>/work/${registerJsonName}\`：`);
  }
  lines.push('```json');
  lines.push(JSON.stringify({
    input: '<path>',
    nodes: targets.map(n => {
      if (n.type === 'part_design') {
        const nextVer = (Array.isArray(n.data?.revisions) ? n.data.revisions.length : 0) + 1;
        const isRefine = Boolean(n.data?.image?.sha256);
        return {
          nodeId: n.id,
          designImage: `<directory>/images/${n.id}-design.png`,
          revisionLabel: `v${nextVer}`,
          revisionNote: isRefine
            ? (isEn ? 'Iterative design refinement' : '设计细化迭代')
            : (isEn ? 'Initial part split' : '首次独立拆件'),
        };
      }
      return {
        nodeId: n.id,
        views: Object.fromEntries(
          getViewKeysForNode(n).map(k => [k, `<directory>/images/${n.id}-${k}.png`])
        ),
      };
    }),
  }, null, 2));
  lines.push('```');
  lines.push(`node "${cliScript}" ${registerCmd} "<directory>/work/${registerJsonName}" "<path>"`);
  lines.push(`node "${sessionScript}" complete ${origin} ${request.id}`);
  lines.push('');
  if (isEn) {
    lines.push(`Progress update: node "${sessionScript}" progress ${origin} ${request.id} "${hasDesignTargets && !hasViewTargets ? 'Splitting & refining part design...' : 'Generating & aligning views...'}"`);
    lines.push(`Abort & unlock on error: node "${sessionScript}" fail ${origin} ${request.id} "Reason"`);
  } else {
    lines.push(`进度汇报：node "${sessionScript}" progress ${origin} ${request.id} "${hasDesignTargets && !hasViewTargets ? '正在拆解/细化部件设计图...' : '正在绘制/对齐某部件视图...'}"`);
    lines.push(`异常中止（务必调用以解锁节点）：node "${sessionScript}" fail ${origin} ${request.id} "失败原因"`);
  }

  return lines.join('\n');
}

function formatModRulesBlock(g, targets, isEn) {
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
  if (!modPromptBlocks.size) return [];
  const out = [];
  out.push(isEn ? '### Active Mod Custom Craft Rules (MUST Follow!)' : '### 已启用 Mod 专属拆图工艺规范（必须一并遵循！）');
  for (const block of modPromptBlocks.values()) {
    out.push(`#### Mod: ${block.name}${block.author ? ` (${block.author})` : ''}`);
    out.push(block.rules);
    out.push('');
  }
  return out;
}

function formatProportionLines(g, isEn, normDir) {
  const propSpec = ensureGraphProportionSpec(g);
  const globalRatio = resolveGraphHeadBodyRatio(g);
  if (!globalRatio) return [];
  const headPct = (100 / globalRatio).toFixed(1);
  const bodyUnits = Number(Math.max(0.5, globalRatio - 1).toFixed(2));
  const bodyPct = (100 - Number(headPct)).toFixed(1);
  const legPct = Math.round((propSpec.legRatio || 0.56) * 100);
  const torsoPct = 100 - legPct;
  const out = [];
  if (isEn) {
    out.push(`### HIGH-WEIGHT CUSTOM BODY PROPORTION LOCK: **${globalRatio} Heads Tall (${globalRatio}H)**`);
    out.push(`- **Mandatory Mannequin Ruler**: Inspect \`${normDir}/work/graph_inputs/proportion_ruler_${globalRatio}H.png\` — match its crown/chin/shoulder/waist/hip/crotch/feet landmarks strictly.`);
    out.push(`- **Vertical Ratio**: Total height = **${globalRatio} × Head Height** -> Head = **1.0H (${headPct}%)** | Neck (\`${propSpec.neckLen}H\`) + Torso + Legs = **${bodyUnits}H (${bodyPct}%)** | Torso : Legs = **${torsoPct}% : ${legPct}%**.`);
    out.push(`- **Horizontal Widths (multiples of Head Width \`HW = ${propSpec.headWidth}H\`)**: Shoulder=\`${propSpec.shoulderWidth}×HW\`, Chest=\`${propSpec.chestWidth}×HW\`, Waist=\`${propSpec.waistWidth}×HW\`, Hip=\`${propSpec.hipWidth}×HW\`, Limb=\`${propSpec.limbThickness}×\`, Arm=\`${propSpec.armSpan}×\`.`);
    if (globalRatio <= 3.5) {
      out.push(`- **Chibi Re-Proportioning Override**: Body height is ONLY **${bodyUnits}H** with shoulder width \`${propSpec.shoulderWidth}×HW\`; draw shortened rounded chibi limbs matching the ruler!`);
    }
    out.push('');
  } else {
    out.push(`### 最高权重自定义人体比例强约束：**严格锁定 ${globalRatio} 头身 (${globalRatio}H) 定制体态**`);
    out.push(`- **必看 1:1 实时标尺图**：已导出 \`${normDir}/work/graph_inputs/proportion_ruler_${globalRatio}H.png\`，绘制全身及躯干节点时**必须读取并严格对齐图中的肩宽、胸腰胯剪影、裆部高低与四肢粗细**！`);
    out.push(`- **纵向分段硬指标**：全身总高 = **${globalRatio} 个头高** -> 头部 **1.0H (${headPct}%)** | 脖子(\`${propSpec.neckLen}H\`) + 躯干 + 双腿总长 = **${bodyUnits}H (${bodyPct}%)** | 躯干 : 腿长 = **${torsoPct}% : ${legPct}%**。`);
    out.push(`- **横向宽度硬指标（以头宽 \`HW = ${propSpec.headWidth}×头高\` 为基准）**：肩宽=\`${propSpec.shoulderWidth}×HW\` · 胸宽=\`${propSpec.chestWidth}×HW\` · 腰宽=\`${propSpec.waistWidth}×HW\` · 胯宽=\`${propSpec.hipWidth}×HW\` · 四肢粗细=\`${propSpec.limbThickness}×\` · 臂长=\`${propSpec.armSpan}×\`。`);
    if (globalRatio <= 3.5) {
      out.push(`- **Q版/盲盒体型强制改写**：无头身体仅 **${bodyUnits} 个头高**、肩宽仅 **${propSpec.shoulderWidth}×头宽**，必须严格按标尺人台缩短四肢并保持圆润体量！`);
    }
    out.push('');
  }
  return out;
}

export function computeLockedNodesForStage(graph, stage, targetNodeIds = null) {
  const selection = selectAgyStageExecution(graph, targetNodeIds, stage);
  const targets = selection.targets || [];
  const locked = new Set();
  if (selection.clayAssemblyNode?.id) {
    locked.add(selection.clayAssemblyNode.id);
  }
  for (const t of targets) {
    locked.add(t.id);
    for (const ie of incomingEdges(graph, t.id)) {
      locked.add(ie.fromNode);
    }
    const pv = resolveUpstreamViewsNode(graph, t.id);
    const blueprint = resolvePartBlueprint(graph, pv);
    if (blueprint) {
      for (const input of [pv, blueprint.design, blueprint.whole, blueprint.sourceImage]) {
        if (input) locked.add(input.id);
      }
    }
    if (t.type === 'part_design') {
      const bal = resolveUpstreamBalanceViewsNode(graph, t.id);
      if (bal) locked.add(bal.id);
    }
    if ((selection.stage === 'clay' || selection.stage === 'uv_coloring') && t.type === 'blender_model') {
      const sc = resolveDownstreamScorerNode(graph, t.id);
      if (sc) locked.add(sc.id);
    }
    if (selection.stage === 'scoring' && t.type === 'model_scorer') {
      const upMesh = resolveUpstreamMeshNode(graph, t.id);
      if (upMesh) locked.add(upMesh.id);
    }
  }
  return {
    stage: selection.stage,
    subStage: selection.subStage,
    deferredViewCount: selection.deferredViewCount || 0,
    pendingConfirmNodes: (selection.pendingConfirmNodes || []).map(n => n.id),
    targetNodeIds: targets.map(t => t.id),
    lockedNodeIds: [...locked],
  };
}

export function buildStageSessionPrompt({
  stage = null,
  subStage = null,
  appRoot = '',
  project = {},
  projectPath = '',
  projectDir = '',
  targetNodeIds = null,
  locale = 'zh-CN',
  userMessage = '',
  scoreResults = null,
  splitAuditInputs = null,
  viewsAuditInputs = null,
  exportedInputs = null,
  existingWorkFiles = {},
  freshSession = false,
} = {}) {
  const isEn = normalizeLocale(locale) === 'en';
  const g = ensureNodeGraph(project);
  const selection = selectAgyStageExecution(g, targetNodeIds, stage);
  const activeStage = stage || selection.stage;
  const activeSubStage = subStage || selection.subStage;
  const targets = selection.targets || [];

  const normRoot = String(appRoot || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const normPath = String(projectPath || '').replace(/\\/g, '/');
  const normDir = String(projectDir || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const inputsDir = `${normDir}/work/graph_inputs`;
  const cliScript = `${normRoot}/scripts/node-graph-cli.mjs`;
  const blenderOpsScript = `${normRoot}/scripts/blender-ops-cli.mjs`;
  const alignScript = `${normRoot}/scripts/align_views.py`;

  const lines = [];
  // Use this dispatch's export manifest, never a guessed crop left by a previous BOM.
  const appendBlueprint = pv => {
    const ref = resolvePartBlueprint(g, pv);
    if (!ref) return;
    const {whole, design, boxes, sourceImage} = ref;
    if (frontPhase(g, whole) === 'locked') lines.push(`   - ${isEn ? 'Original style anchor (match corresponding materials only)' : '原画风格基准（只比对应部位材质，不能整件套用全局色）'}: ${JSON.stringify(whole.data.frontAudit.profile)}`);
    const guide = exportedInputs?.splitGuides?.find(item => item.nodeId === design.id);
    const files = exportedInputs?.inputs?.find(item => item.nodeId === whole.id)?.views;
    const pathText = path => '`' + String(path).replace(/\\/g, '/') + '`';
    const imagePath = n => exportedInputs?.inputs?.find(item => item.nodeId === n.id)?.savedPath || `${inputsDir}/${n.id}${fileExtOrPng(n.data?.image?.path)}`;
    lines.push(`   - **${isEn ? 'Confirmed whole-model blueprint' : '已定稿整机空间基准'}**: ${whole.id} → ${design.id} → ${pv.id} | partId=${design.params?.partId || design.id} | mountBase=${design.params?.mountBase || '--'}`);
    if (design.data?.image?.path) lines.push(`     * ${isEn ? 'Part master' : '分件母版'}: ${pathText(imagePath(design))}`);
    if (sourceImage?.data?.image?.path) lines.push(`     * ${isEn ? 'Original (visible structure and appearance)' : '原画（可见结构与外观）'}: ${pathText(imagePath(sourceImage))}`);
    if (guide?.sourceCropPath) lines.push(`     * ${isEn ? 'Source detail' : '原画局部'}: ${pathText(guide.sourceCropPath)}`);
    for (const key of getViewKeysForNode(whole)) {
      const url = files?.[key] || `${inputsDir}/${whole.id}_${key}${fileExtOrPng(whole.data.views[key].path)}`;
      const box = boxes?.[key];
      const crop = box && (exportedInputs ? guide?.guideCrops?.[key] : `${inputsDir}/${design.id}_guide_${key}_crop.png`);
      const locator = box && guide?.guideLocators?.[key];
      lines.push(`     * ${key}: ${pathText(url)}${box ? ` | bbox=${JSON.stringify(box)}` : ''}${crop ? ` | crop=${pathText(crop)}` : ''}${locator ? ` | locator=${pathText(locator)}` : ''}`);
    }
    lines.push(isEn
      ? '     * Inspect every matching angle and available crop. Check the original first for visible landmarks, part counts and identity. Use the whole for scale, mounting and axes. Label inferred hidden surfaces. If evidence conflicts, request upstream correction instead of redesigning.'
      : '     * 先核对原画可见标记、数量与身份，逐角度看整机图及可用裁剪，用整机约束朝向、比例和接口。遮挡补全标明推断，严禁复制邻件或添加底座；冲突时报告并退回上游，不得擅自重设计。');
  };
  const pushFreshBanner = () => {
    if (!freshSession) return;
    lines.push(isEn
      ? '> **[CLEAN FRESH WORKER SESSION]**: This conversation starts completely clean with ZERO prior turn history so your modeling fixes or scoring judgments are never biased by stale context. Rely strictly on live `.mgem` state, disk artifacts, and the defect list below.'
      : '> **【纯净新会话隔离】**：当前子会话为全新开启的独立上下文（无任何历史对话残留），确保你的建模修补或打分审阅不受旧轮次干扰，请完全以当前磁盘工程、现有脚本/白模与下方缺陷清单为准。');
    lines.push('');
  };

  if (activeStage === 'split') {
    const splitTargets = targets.filter(n => n.type === 'auto_split');
    const designTargets = targets.filter(n => n.type === 'part_design');
    if (isEn) {
      lines.push('# MorphoGem In-App Session 1/5: Part Split & Design Refinement (`split`)');
      pushFreshBanner();
      lines.push('Execute ONLY **Part Split / BOM Planning / Single-Part Master Design** inside this isolated session. Report progress and results in **English**.');
      lines.push('**STRICT SESSION BOUNDARY**: Do NOT generate 4/6 orthographic views, do NOT build 3D meshes, and do NOT run 3D scoring.');
      lines.push('');
      lines.push('### Workspace & Pre-Exported Inputs');
      lines.push(`- Active \`.mgem\` Project: \`${normPath}\``);
      lines.push(`- Pre-Exported Reference Inputs Directory: \`${inputsDir}\` (already exported by MorphoGem — read directly!)`);
      lines.push(`- Required Skills: \`${normRoot}/skills/morphogem-auto-split-bom/SKILL.md\`, \`${normRoot}/skills/morphogem-part-split-refine/SKILL.md\`, \`${normRoot}/skills/morphogem-albedo-shading/SKILL.md\`, \`${normRoot}/skills/morphogem-alpha-alignment/SKILL.md\``);
    } else {
      lines.push('# MorphoGem 软件内独立会话 [1/5]：拆分图与设计细化（`split`）');
      pushFreshBanner();
      lines.push('你正在 MorphoGem 软件内置的「**拆分图**」专属会话中执行任务。请全程使用**简体中文**汇报进度与结果。');
      lines.push('**严格会话边界**：本会话**只负责** AI 自动拆件 BOM 规划或单件正面设计拆分/细化；**严禁**在本会话中画四/六正交视图、**严禁**建模、**严禁**跑三维打分（这些由各自的独立会话负责）。');
      lines.push('');
      lines.push('### 当前工程与已预导出的输入路径');
      lines.push(`- 当前活跃工程文件（\`.mgem\`）：\`${normPath}\``);
      lines.push(`- 预导出参考输入目录（软件已自动解包就绪，可直接读图）：\`${inputsDir}\``);
      lines.push(`- 必读技能规范：\`${normRoot}/skills/morphogem-auto-split-bom/SKILL.md\`、\`${normRoot}/skills/morphogem-part-split-refine/SKILL.md\`、\`${normRoot}/skills/morphogem-albedo-shading/SKILL.md\`、\`${normRoot}/skills/morphogem-alpha-alignment/SKILL.md\``);
    }
    lines.push('');

    if (splitTargets.length > 0 && (activeSubStage === 'auto_split' || designTargets.length === 0)) {
      lines.push(isEn ? '### Target Auto-Split BOM Node(s) — Views-First + No Cross-Base Grouping' : '### 待规划的自动拆件 BOM 节点（对照整机多视图 · 严禁跨底座打包）');
      splitTargets.forEach((node, idx) => {
        const strat = node.params?.splitStrategy || 'auto';
        const maxParts = node.params?.maxParts || 8;
        const defViews = Number(node.params?.defaultViews) === 4 ? 4 : 6;
        const targetScore = node.params?.targetScore || 88;
        const note = (node.params?.splitPrompt || '').trim();
        const srcEdge = incomingEdges(g, node.id, 'source')[0];
        const srcNode = srcEdge ? getNode(g, srcEdge.fromNode) : null;
        const srcExt = fileExtOrPng(srcNode?.data?.image?.path);
        const balNode = resolveUpstreamBalanceViewsNode(g, node.id);
        lines.push(isEn
          ? `${idx + 1}. **Node ID**: \`${node.id}\` | Strategy: \`${strat}\` | Max Parts: **${maxParts}** | Default Views: **${defViews}** | Target Score: **${targetScore}%** | Source: \`${inputsDir}/${srcNode?.id || 'source_image'}${srcExt}\``
          : `${idx + 1}. **节点 ID**: \`${node.id}\` | 拆件策略: \`${strat}\` | 上限: **${maxParts} 件** | 默认视图: **${defViews}视图** | 目标分: **${targetScore}%** | 主设计图: \`${inputsDir}/${srcNode?.id || 'source_image'}${srcExt}\``);
        if (balNode) {
          lines.push(isEn
            ? `   - **Upstream Whole-Model Ortho Views (\`${balNode.id}\`, INSPECT FRONT & TOP FIRST!)**: ${getViewKeysForNode(balNode).map(vk => `\`${inputsDir}/${balNode.id}_${vk}.png\``).join(', ')}`
            : `   - **上游整机正交蓝图（\`${balNode.id}\`，先核对正面与顶视空间坐标与真实底座！）**: ${getViewKeysForNode(balNode).map(vk => `\`${inputsDir}/${balNode.id}_${vk}.png\``).join('、')}`);
        }
        lines.push(isEn
          ? '   - **No Cross-Base Grouping Iron Law**: NEVER merge spatially separate structures sitting on different roofs/platforms/elevations into one BOM item (prevents hallucinated connecting bases). Specify `mountBase`, `sourceBbox`, and `guideBboxes` on every part.'
          : '   - **严禁跨底座硬打包**：凡是不共享同一物理底座、或被主体隔开位于不同平台/高度的子件，必须分别立项拆出；每件务必填写 `mountBase`、`sourceBbox` 与 `guideBboxes`。');
        if (balNode) lines.push(isEn ? '   - Supply normalized guideBboxes for every visible angle; omit fully occluded angles.' : '   - 每个可见角度都要提供归一化 guideBboxes；完全遮挡的角度留空，不猜框。');
        if (note) lines.push(isEn ? `   - User Split Instruction: ${note}` : `   - 用户拆件要求: ${note}`);
      });
      lines.push('');
      lines.push(isEn ? '### Register BOM via Local CLI' : '### 通过软件本地 CLI 写回 BOM');
      lines.push(isEn
        ? 'Before drawing boxes, mark one normalized visible point per distinct visible component on the source and each available guide. Supply coverageEvidence.source.visiblePoints and coverageEvidence.guide.<view>.visiblePoints. Resolve uncovered points by checking for omitted parts, never by inflating boxes. Check all warnings before continuing.'
        : '画框前先在原画和各整机视图标出每个可见独立结构的归一化前景锚点。填写 coverageEvidence.source.visiblePoints 和 coverageEvidence.guide.<视角>.visiblePoints。未覆盖先查漏件，不得靠扩大框通过；继续前逐项复核警告。');
      lines.push(isEn
        ? `Write \`${normDir}/work/register-auto-split.json\` (with \`"input": "${normPath}"\`) and run:`
        : `写出 \`${normDir}/work/register-auto-split.json\`（其中 \`"input": "${normPath}"\`）并执行：`);
      lines.push('```json');
      lines.push(JSON.stringify({
        input: normPath,
        nodes: splitTargets.map(n => ({
          nodeId: n.id,
          summaryNote: isEn ? 'Concise BOM summary & mounting base mapping' : '简述拆件清单、独立物理底座与装配关系',
          autoSpawn: n.params?.autoSpawnNodes !== false,
          coverageEvidence: {source: {visiblePoints: [[0.50, 0.24]]}, guide: {front: {visiblePoints: [[0.50, 0.24]]}}},
          bomParts: [{
            partId: 'part_main_01',
            partName: isEn ? 'Main Hard-Surface Part' : '主部件',
            surfaceType: 'hard_surface',
            symmetryX: true,
            viewCount: Number(n.params?.defaultViews) === 4 ? 4 : 6,
            mountBase: isEn ? 'Exact mounting base/socket on whole-model view' : '在整机正交图上的精确安装基座与位置',
            sourceBbox: [0.35, 0.12, 0.65, 0.45],
            guideBboxes: {front: [0.38, 0.10, 0.62, 0.44], top: [0.38, 0.30, 0.62, 0.54]},
            splitHint: isEn ? 'Cleanly isolated with occluded faces reconstructed; preserve true base only' : '独立拆出并补全被遮挡背面与真实基座接口，严禁脑补连体底座',
          }],
        })),
      }, null, 2));
      lines.push('```');
      lines.push('```bash');
      lines.push(`node "${cliScript}" register-auto-split "${normDir}/work/register-auto-split.json" "${normPath}"`);
      lines.push('```');
    } else if (designTargets.length > 0) {
      lines.push(isEn ? '### Target Part Split & Design Node(s) — Dual-Reference + Structural Audit Feedback' : '### 待拆分 / 细化的单件设计节点（双参考锚定 + 结构审计反馈）');
      designTargets.forEach((node, idx) => {
        const srcEdge = incomingEdges(g, node.id, 'source')[0];
        const maskEdge = incomingEdges(g, node.id, 'mask')[0];
        const styleEdge = incomingEdges(g, node.id, 'style')[0];
        const srcNode = srcEdge ? getNode(g, srcEdge.fromNode) : null;
        const maskNode = maskEdge ? getNode(g, maskEdge.fromNode) : null;
        const styleNode = styleEdge ? getNode(g, styleEdge.fromNode) : null;
        const balNode = resolveUpstreamBalanceViewsNode(g, node.id);
        const balKeys = balNode ? getViewKeysForNode(balNode) : [];
        const isRefine = Boolean(node.data?.image?.sha256);
        const nextRevNum = (Array.isArray(node.data?.revisions) ? node.data.revisions.length : 0) + 1;
        const surfaceType = node.params?.surfaceType || 'general';
        const res = node.params?.resolution || 1024;
        const curExt = fileExtOrPng(node.data?.image?.path);
        const srcExt = fileExtOrPng(srcNode?.data?.image?.path);
        const realSrcNode = auditReferenceNode(g, node);
        const realSrcExt = fileExtOrPng(realSrcNode?.data?.image?.path);
        const guideCropKeys = node.params?.guideBboxes && balNode
          ? Object.keys(node.params.guideBboxes).filter(k => balNode.data?.views?.[k]?.path)
          : [];
        const craftRules = craftRulesForPart(node, isEn);
        const sa = splitAuditFresh(node, g) ? node.data.splitAudit : null;
        const splitBoard = existingWorkFiles?.[node.id]?.latestSplitAuditBoardPath;
        if (hasStyleLock(g, node)) lines.push(isEn
          ? 'Preserve the original crop and approved front palette, saturation, edge treatment, material contrast and micro-detail; never wash out the master to prepare UVs.'
          : '拆件必须对照原画局部与已审正面保留主色、饱和度、线条、材质反差和细节密度，不得为了 UV 提亮洗灰母版。');

        if (isEn) {
          lines.push(`${idx + 1}. **Node ID**: \`${node.id}\` | **Part**: **"${node.params?.partName || 'Part'}"** | Resolution: \`${res}×${res}\` | Surface: \`${surfaceType}\`${node.params?.mountBase ? ` | **Mount Base**: ${node.params.mountBase}` : ''}`);
          if (isRefine) {
            lines.push(`   - **Phase B Refinement (\`v${nextRevNum}\`)**: Inspect \`${inputsDir}/${node.id}_current_design${curExt}\`; Mode: \`${node.params?.refineMode || 'enhance_detail'}\`; Prompt: ${node.params?.refinePrompt || 'Fix audit defects, sharpen silhouette and structural detail'}`);
          } else {
            lines.push(`   - **Phase A Initial Split (\`v1\`)**: Isolate ONLY this part in upright 90° front view using Dual-Reference anchoring (DO NOT hallucinate extra base plinths).`);
          }
          lines.push(`   - **Detail/Albedo Reference**: \`${inputsDir}/${realSrcNode?.id || 'source_image'}${realSrcExt}\`` + (node.params?.sourceBbox ? ` | Locator: \`${inputsDir}/${node.id}_source_locator.png\` | **High-Res Crop**: \`${inputsDir}/${node.id}_source_crop.png\`` : ''));
          if (balNode && balKeys.length > 0) {
            lines.push(`   - **Whole-Model Ortho Layout Reference (\`${balNode.id}\`, Locks topology & mountBase)**: ${balKeys.map(vk => `\`${inputsDir}/${balNode.id}_${vk}.png\``).join(', ')}`);
          }
          if (guideCropKeys.length > 0) {
            lines.push(`   - **Whole-Model BBox Ortho Crops**: ${guideCropKeys.map(vk => `\`${inputsDir}/${node.id}_guide_${vk}_crop.png\``).join(', ')}`);
          }
          if (node.params?.splitHint) lines.push(`   - Split Note: ${node.params.splitHint}`);
          if (maskNode?.data?.image || node.data?.maskImage) lines.push(`   - **Mask Overlay**: \`${inputsDir}/${node.id}_mask_overlay.png\``);
          if (styleNode?.data?.image) lines.push(`   - Style Ref: \`${inputsDir}/${styleNode.id}${fileExtOrPng(styleNode.data.image.path)}\``);
          if (sa && !splitAuditPassed(node, g)) {
            lines.push(`   - **LATEST SPLIT AUDIT FAILED**: Score **${sa.score}%** vs Threshold **${node.params?.splitThreshold ?? 85}%**${sa.bomOverGrouped ? ' (**BOM OVER-GROUPED — consider reporting to Master to split BOM finer!**)' : ''}`);
            if (splitBoard) lines.push(`   - **Split Audit Board PNG (READ FIRST!)**: \`${splitBoard}\``);
            for (const d of (sa.defects || []).slice(0, 4)) lines.push(`     * [${d.code}] ${d.cause} -> ${d.fixAction}`);
            for (const act of (sa.repairActions || []).slice(0, 4)) lines.push(`     * [FIX] ${act}`);
            if (sa.recommendedFixPrompt) lines.push(`     * [NEXT FIX PROMPT] ${sa.recommendedFixPrompt}`);
          }
          for (const r of craftRules) lines.push(`   - Craft Rule: ${r}`);
        } else {
          lines.push(`${idx + 1}. **节点 ID**: \`${node.id}\` | **目标部件**: **「${node.params?.partName || '部件'}」** | 分辨率: \`${res}×${res}\` | 表面: \`${surfaceType}\`${node.params?.mountBase ? ` | **真实安装底座**: ${node.params.mountBase}` : ''}`);
          if (isRefine) {
            lines.push(`   - **Phase B 设计细化/审计返工（目标 \`v${nextRevNum}\`）**：先读当前底图 \`${inputsDir}/${node.id}_current_design${curExt}\`，策略=\`${node.params?.refineMode || 'enhance_detail'}\`，指令=${node.params?.refinePrompt || '按结构审计缺陷剔除虚构底座、校准比例与分件结构'}`);
          } else {
            lines.push(`   - **Phase A 首次拆件（目标 \`v1\`）**：用「双参考锚定法」仅拆出该物理独立件的正面零透视母版，严禁脑补贯通假底座或黏连邻近无关件。`);
          }
          lines.push(`   - **原画材质与高清细节参考**：\`${inputsDir}/${realSrcNode?.id || 'source_image'}${realSrcExt}\`` + (node.params?.sourceBbox ? ` | 红框定位: \`${inputsDir}/${node.id}_source_locator.png\` | **高清局部放大图**: \`${inputsDir}/${node.id}_source_crop.png\`` : ''));
          if (balNode && balKeys.length > 0) {
            lines.push(`   - **整机正交结构与底座布局参考（\`${balNode.id}\`，锁死空间比例与真实底座）**: ${balKeys.map(vk => `\`${inputsDir}/${balNode.id}_${vk}.png\``).join('、')}`);
          }
          if (guideCropKeys.length > 0) {
            lines.push(`   - **整机定位局部正交放大图**: ${guideCropKeys.map(vk => `\`${inputsDir}/${node.id}_guide_${vk}_crop.png\``).join('、')}`);
          }
          if (node.params?.splitHint) lines.push(`   - 拆件说明: ${node.params.splitHint}`);
          if (maskNode?.data?.image || node.data?.maskImage) lines.push(`   - **Mask 高亮引导图**: \`${inputsDir}/${node.id}_mask_overlay.png\``);
          if (styleNode?.data?.image) lines.push(`   - 画风参考图: \`${inputsDir}/${styleNode.id}${fileExtOrPng(styleNode.data.image.path)}\``);
          if (sa && !splitAuditPassed(node, g)) {
            lines.push(`   - **上轮拆分结构打分未通过**: **${sa.score}%** / 阈值 **${node.params?.splitThreshold ?? 85}%**${sa.bomOverGrouped ? '（⚠️ **BOM 疑似过粗跨底座打包**：若发现确为多分离件无法共存，请说明需重拆 BOM！）' : ''}`);
            if (splitBoard) lines.push(`   - **最新拆件三联诊断看板图（请先看图核对问题！）**: \`${splitBoard}\``);
            for (const d of (sa.defects || []).slice(0, 4)) lines.push(`     * [${d.code}] ${d.cause}${d.fixAction ? ` -> ${d.fixAction}` : ''}`);
            for (const act of (sa.repairActions || []).slice(0, 4)) lines.push(`     * [FIX] ${act}`);
            if (sa.recommendedFixPrompt) lines.push(`     * [返工指令] ${sa.recommendedFixPrompt}`);
          }
          for (const r of craftRules) lines.push(`   - 拆件准则: ${r}`);
        }
      });
      lines.push('');
      lines.push(isEn ? '### Mandatory Single-Image Alpha Cutout & Register' : '### 必跑去底居中与注册写回');
      lines.push('```bash');
      for (const n of designTargets) {
        const res = n.params?.resolution || 1024;
        lines.push(`python "${alignScript}" --single "${normDir}/work/${n.id}_raw_design.png" --out-dir "${normDir}/images" --size ${res} --prefix "${n.id}"`);
      }
      lines.push('```');
      lines.push(isEn
        ? `Write \`${normDir}/work/register-designs.json\` and register into \`${normPath}\`:`
        : `写出 \`${normDir}/work/register-designs.json\` 并执行注册写回：`);
      lines.push('```json');
      lines.push(JSON.stringify({
        input: normPath,
        nodes: designTargets.map(n => ({
          nodeId: n.id,
          designImage: `${normDir}/images/${n.id}-design.png`,
          revisionLabel: `v${(Array.isArray(n.data?.revisions) ? n.data.revisions.length : 0) + 1}`,
          revisionNote: n.data?.image?.sha256 ? (isEn ? 'Design refinement' : '设计细化迭代') : (isEn ? 'Initial part split' : '首次独立拆件'),
        })),
      }, null, 2));
      lines.push('```');
      lines.push('```bash');
      lines.push(`node "${cliScript}" register-designs "${normDir}/work/register-designs.json" "${normPath}"`);
      lines.push('```');
    } else {
      lines.push(isEn ? 'No `auto_split` or `part_design` nodes found on canvas.' : '当前画布未找到 `auto_split` 或 `part_design` 节点。');
    }
  } else if (activeStage === 'views') {
    const viewTargets = targets.filter(n => n.type === 'part_views' || n.type === 'balance_views');
    const batches = new Map(viewTargets.map(n => [n.id, viewBatch(g, n)]));
    const hasSix = viewTargets.some(n => batches.get(n.id).generate.includes('top'));
    const isWholeViewsMode = activeSubStage === 'whole_views' || (viewTargets.length > 0 && viewTargets.every(n => isUpstreamWholeViewsNode(g, n.id)));
    if (isEn) {
      lines.push(isWholeViewsMode
        ? '# MorphoGem In-App Session 2/5: Whole-Model Orthographic Blueprints (`views · whole_views`)'
        : '# MorphoGem In-App Session 2/5: Orthographic Multi-Views (`views`)');
      pushFreshBanner();
      lines.push(isWholeViewsMode
        ? 'Execute ONLY **Whole-Model Orthographic Multi-View Generation & Pixel-Exact Alignment** first to lock spatial layout, occluded backsides, and true physical mounting bases BEFORE downstream BOM splitting. Report in **English**.'
        : 'Execute ONLY **Orthographic Multi-View Generation & Pixel-Exact Alignment** inside this isolated session. Report in **English**.');
      lines.push('**STRICT SESSION BOUNDARY**: Do NOT alter part_design masters, build 3D meshes, unwrap UVs, or run scoring.');
      lines.push('');
      lines.push(`- Active \`.mgem\` Project: \`${normPath}\``);
      lines.push(`- Pre-Exported Reference Inputs Directory: \`${inputsDir}\``);
      lines.push(`- Required Skills: \`${normRoot}/skills/morphogem-orthographic-views/SKILL.md\`, \`${normRoot}/skills/morphogem-albedo-shading/SKILL.md\`, \`${normRoot}/skills/morphogem-alpha-alignment/SKILL.md\``);
      lines.push('- **Orthographic Laws**: `front` 0° anchor first; `left` subject-left `<--`; `right` subject-right `-->`; `back` 180° horizontally mirrored vs `front`. Preserve original palette, value range, line weight, edge softness, material cues and texture density. Use transparency for cutouts; do not impose outlines, flatten colors or brighten the master for UV projection.');
      if (hasSix) {
        lines.push('- **6-View Blender NumPad 7 Law**: Both `top` (front faces `↓`) and `bottom` (front faces `↑`) keep X-axis identical to `front` without horizontal flip. Make `top` clearly show spatial footprint separation between turrets/towers/sub-assemblies.');
      }
    } else {
      lines.push(isWholeViewsMode
        ? '# MorphoGem 软件内独立会话 [2/5]：前置整机正交多视图总蓝图（`views · whole_views`）'
        : '# MorphoGem 软件内独立会话 [2/5]：做视图（`views`）');
      pushFreshBanner();
      lines.push(isWholeViewsMode
        ? '你正在为复杂主模型绘制**前置整机正交多视图总蓝图**（在自动拆件之前先锁死空间布局、背面设计、顶部平台安装座与高度比例）。请全程使用**简体中文**汇报进度与结果。'
        : '你正在 MorphoGem 软件内置的「**做视图**」专属会话中执行任务。请全程使用**简体中文**汇报进度与结果。');
      lines.push('**严格会话边界**：本会话**只负责**生成与像素对齐多方向正交视图（整机多视图/单件四六视图/比例三视图）；**严禁**回退修改拆分件母版、**严禁**建模、**严禁**上色展UV或打分。');
      lines.push('');
      lines.push(`- 当前活跃工程文件（\`.mgem\`）：\`${normPath}\``);
      lines.push(`- 预导出参考输入目录：\`${inputsDir}\``);
      lines.push(`- 必读技能规范：\`${normRoot}/skills/morphogem-orthographic-views/SKILL.md\`、\`${normRoot}/skills/morphogem-albedo-shading/SKILL.md\`、\`${normRoot}/skills/morphogem-alpha-alignment/SKILL.md\``);
      lines.push('- **正交投影铁律**：先生成 `front` 0° 基准；`left` 自身左侧面（朝左 `<--`）；`right` 自身右侧面（朝右 `-->`）；`back` 180°（不对称结构必须与正面水平镜像）。锁定原画的主辅色、明暗范围、描线粗细、边缘软硬、材质反差与纹理密度。镂空使用透明通道，不得强加深色描边、压平明暗或为 UV 提亮洗灰。');
      if (hasSix) {
        lines.push('- **六视图 Blender `NumPad 7` 铁律**：`top`（正面朝下 `↓`）与 `bottom`（正面朝上 `↑`）的左右 X 轴均与 `front` 严格同向、绝不左右翻转！请把顶视 `top` 中各子建筑/炮塔/天线的独立占地边界交代清晰，避免后续拆件误把隔离件焊在同一底座。');
      }
    }
    lines.push('');
    lines.push(...formatModRulesBlock(g, viewTargets, isEn));
    lines.push(isEn
      ? 'These are visual masters, not flattened UV inputs. Avoid imposed outlines, global exposure changes and muted paint. UV-only colors are derived later; use the exact generation list below. If --lock-front reports clipping, stop and request front reframing rather than resizing approved artwork.'
      : '本轮出视觉母版，不是平光 UV 技术图。禁止强加描边、统一曝光或洗灰，UV 投影时另派生技术颜色。严格按下方视角清单出图。若 --lock-front 提示裁切，报告需要重设正面边距，不得私自缩放定稿。');
    lines.push(...formatProportionLines(g, isEn, normDir));

    lines.push(isEn ? '### Target Multi-View Node(s)' : '### 待生成正交视图的节点契约');
    viewTargets.forEach((node, idx) => {
      const srcEdge = incomingEdges(g, node.id, 'source')[0];
      const maskEdge = incomingEdges(g, node.id, 'mask')[0];
      const styleEdge = incomingEdges(g, node.id, 'style')[0];
      const srcNode = srcEdge ? getNode(g, srcEdge.fromNode) : null;
      const maskNode = maskEdge ? getNode(g, maskEdge.fromNode) : null;
      const styleNode = styleEdge ? getNode(g, styleEdge.fromNode) : null;
      const batch = batches.get(node.id);
      const viewKeys = batch.generate;
      const res = node.params?.resolution || 1024;
      const srcExt = fileExtOrPng(srcNode?.data?.image?.path);
      const fromDesign = srcNode?.type === 'part_design';
      const craftRules = batch.phase === 'off' ? craftRulesForPart(node, isEn) : [];
      if (batch.phase === 'audit') {
        lines.push(`${node.id}: ${isEn ? 'STOP. Existing front needs independent scoring; do not redraw.' : '已有正面，等待独立 scoring 审核。不要再生成。'}`);
        return;
      }
      if (batch.frontOnly) {
        lines.push(isEn ? 'FRONT ONLY. Generate one 0° front candidate, register it and stop. No other angles or self-review.' : '本轮只能生成一张 0° 正视图。注册后立刻结束，禁止生成其他角度或自行评分。');
        if (batch.phase === 'repair') {
          const a = node.data.frontAudit;
          lines.push(`Previous front: ${inputsDir}/${node.id}_front${fileExtOrPng(node.data.views.front.path)} | ${JSON.stringify({reasons:a.measured?.reasons, deltas:a.measured?.deltas, evidence:a.evidence, repairs:a.repairActions})}`);
          if (a.measured?.reasons?.includes('global_washout')) lines.push(isEn
            ? 'Global washout: recover the source dark values and saturated midtones on the same materials. Preserve the current silhouette. Do not recolor the background.'
            : '检测到整体提亮褪色：按原画同材质恢复暗部深度和中间调饱和度，保留已正确的轮廓，不能用背景色补偿。');
        }
      } else if (batch.phase === 'locked') {
        lines.push(`${isEn ? 'Read the original AND this approved front. Never redraw or overwrite front. Generate only' : '同时读原画和此已审正面，禁止重画或覆盖 front。只生成'} ${viewKeys.join(', ')}: ${inputsDir}/${node.id}_front${fileExtOrPng(node.data.views.front.path)}`);
      }
      const profile = exportedInputs?.styleProfiles?.[node.id] || (batch.phase === 'locked' ? node.data.frontAudit?.profile : null);
      if (profile) lines.push(`Original palette (foreground only): ${JSON.stringify(profile)}`);

      if (isEn) {
        lines.push(`${idx + 1}. **Node ID**: \`${node.id}\` | **Part**: **"${node.params?.partName || 'Views'}"** | Views: ${viewKeys.join(', ')} (${res}×${res})`);
        if (fromDesign) {
          lines.push(`   - **LOCKED MASTER DESIGN**: Inspect \`${inputsDir}/${srcNode.id}${srcExt}\` and preserve its identity and details across all ${viewKeys.length} views.`);
          const sr = surfaceCraftRule(srcNode.params?.surfaceType, true, true);
          if (sr) lines.push(`   - ${sr}`);
        } else {
          lines.push(`   - Source Input: \`${inputsDir}/${srcNode?.id || 'source_image'}${srcExt}\``);
        }
        if (maskNode?.data?.image || node.data?.maskImage) lines.push(`   - **Mask Overlay**: \`${inputsDir}/${node.id}_mask_overlay.png\``);
        if (styleNode?.data?.image) lines.push(`   - Style Ref: \`${inputsDir}/${styleNode.id}${fileExtOrPng(styleNode.data.image.path)}\``);
        if (node.params?.promptHint) lines.push(`   - Note: ${node.params.promptHint}`);
        for (const r of craftRules) lines.push(`   - Part Rule: ${r}`);
      } else {
        lines.push(`${idx + 1}. **节点 ID**: \`${node.id}\` | **目标部件**: **「${node.params?.partName || '视图'}」** | 输出: ${viewKeys.join(', ')} (${res}×${res} RGBA)`);
        if (fromDesign) {
          lines.push(`   - **锁定上游已细化母版**：读取 \`${inputsDir}/${srcNode.id}${srcExt}\` 保持分件身份与细节一致，生成全部 ${viewKeys.length} 个正交方向。`);
          const sr = surfaceCraftRule(srcNode.params?.surfaceType, false, true);
          if (sr) lines.push(`   - ${sr}`);
        } else {
          lines.push(`   - 上游设计图: \`${inputsDir}/${srcNode?.id || 'source_image'}${srcExt}\``);
        }
        if (maskNode?.data?.image || node.data?.maskImage) lines.push(`   - **Mask 高亮引导图**: \`${inputsDir}/${node.id}_mask_overlay.png\``);
        if (styleNode?.data?.image) lines.push(`   - 画风参考: \`${inputsDir}/${styleNode.id}${fileExtOrPng(styleNode.data.image.path)}\``);
        if (node.params?.promptHint) lines.push(`   - 用户补充要求: ${node.params.promptHint}`);
        for (const r of craftRules) lines.push(`   - 拆件规范: ${r}`);
      }

      appendBlueprint(node);
      if (node.type === 'balance_views' && !batch.frontOnly) lines.push(isEn
        ? '   - First inventory visible parts, counts, asymmetric landmarks, palette and normalized heights on the original. Lock these to front, then derive side and back at the same scale and baseline. side is a right profile (front faces right); never copy the front onto it. Mark hidden details as inference, not observation.'
        : '   - 先按原画列出可见部件、数量、非对称标记、配色和归一化高度；锁定正面后再以同一尺度和基线推导侧背。side 为右侧视图（正面朝右），不得照搬正面。遮挡补全须标明推断，不得冒充原画事实。');
      const va = node.data?.viewsAudit || null;
      const vaFresh = viewsAuditFresh(node, g);
      const workInfo = existingWorkFiles?.[node.id] || {};
      const vaBoardPath = workInfo.latestViewsAuditBoardPath || '';
      if (vaFresh && !viewsAuditPassed(node, g) && batch.frontOnly) lines.push(JSON.stringify({defects:va.defects, repairActions:va.repairActions}));
      if (vaFresh && !viewsAuditPassed(node, g) && !batch.frontOnly) {
        const repViews = batch.repairing ? batch.generate : (va.repairViews || []);
        if (batch.repairing) lines.push(isEn
          ? `Repair only ${repViews.join(', ') || 'NONE (request review)'}. Other audit issues are context, not generation requests. Never replace an approved front.`
          : `只返修 ${repViews.join(', ') || '无（请求复核）'}。其他角度的审核意见只作背景，不是本轮出图任务。已审正面禁止重画。`);
        const qm = va.quantMetrics || {};
        if (isEn) {
          lines.push(`   - **LATEST MULTI-VIEW ALIGNMENT AUDIT (${vaFresh ? 'FRESH' : 'PRIOR'})**: **${va.score ?? '--'}%** vs Threshold **>= ${node.params?.viewsThreshold ?? 85}%** | Quant Math: **${va.quantScore ?? '--'}%**${va.hasFatalMisalignment ? ' **[FATAL_MISALIGNMENT_CAP <= 69]**' : ''}`);
          lines.push(`     * Metrics: F<->B=${qm.front_back_mirror_pct ?? '--'}% | L<->R=${qm.left_right_mirror_pct ?? '--'}% | T<->B=${qm.top_bottom_mirror_pct ?? '--'}% | 3D Hull=${qm.visual_hull_consistency_pct ?? '--'}% | XYZ Box=${qm.xyz_box_closure_pct ?? '--'}%`);
          if (vaBoardPath) lines.push(`     * **Diagnostic Audit Board PNG (READ THIS IMAGE FIRST!)**: \`${vaBoardPath}\``);
          if (repViews.length) {
            lines.push(`     * **SURGICAL REWORK TARGET VIEWS (\`repairViews\`)**: \`${JSON.stringify(repViews)}\` — Lock \`front\` (${repViews.includes('front') ? 'or fix front first as anchor' : `already aligned at \`${inputsDir}/${node.id}_front.png\``}) and reuse already-aligned existing views from \`${inputsDir}/${node.id}_<view>.png\`; regenerate ONLY misaligned view(s), then pass ALL ${batch.keys.length} views together into \`align_views.py\` and run \`register-views\`!`);
          }
          if (va.summary) lines.push(`     * Audit Summary: ${va.summary}`);
          for (const d of (va.defects || []).slice(0, 5)) {
            lines.push(`     * [${d.code}${d.view ? ` (${d.view})` : ''}] ${d.cause} -> ${d.fixAction}`);
          }
          for (const act of (va.repairActions || []).slice(0, 5)) lines.push(`     * [REPAIR] ${act}`);
          if (va.recommendedFixPrompt) lines.push(`     * [NEXT INSTRUCTION] ${va.recommendedFixPrompt}`);
        } else {
          lines.push(`   - **多视图结构与对齐打分反馈（${vaFresh ? '最新' : '上一轮'}）**: **${va.score ?? '--'}%** / 达标线 **>= ${node.params?.viewsThreshold ?? 85}%** | 纯数学量化分: **${va.quantScore ?? '--'}%**${va.hasFatalMisalignment ? ' **【命中朝向/镜像致命错位·锁顶 ≤ 69】**' : ''}`);
          lines.push(`     * 量化指标: F<->B对称=${qm.front_back_mirror_pct ?? '--'}% | L<->R镜像=${qm.left_right_mirror_pct ?? '--'}% | T<->B投影=${qm.top_bottom_mirror_pct ?? '--'}% | 3D视觉壳=${qm.visual_hull_consistency_pct ?? '--'}% | XYZ包围盒=${qm.xyz_box_closure_pct ?? '--'}%`);
          if (vaBoardPath) lines.push(`     * **多视对齐诊断看板图（请先读图查看红斑错位位置！）**: \`${vaBoardPath}\``);
          if (repViews.length) {
            lines.push(`     * **定点返工视角 (\`repairViews\`)**: \`${JSON.stringify(repViews)}\` — 请以${repViews.includes('front') ? '设计母版为基准先重修 front' : `现有 \`${inputsDir}/${node.id}_front.png\` 为唯一尺寸与 Z 高度锚点`}，仅重画错位视角（已对齐的视角可直接复用 \`${inputsDir}/${node.id}_<view>.png\`），最后把全部 ${batch.keys.length} 张图一起传入 \`align_views.py\` 对齐并调用 \`register-views\`！`);
          }
          if (va.summary) lines.push(`     * 审计结论: ${va.summary}`);
          for (const d of (va.defects || []).slice(0, 5)) {
            lines.push(`     * [${d.code}${d.view ? ` (${d.view})` : ''}] ${d.cause} -> ${d.fixAction}`);
          }
          for (const act of (va.repairActions || []).slice(0, 5)) lines.push(`     * [REPAIR] ${act}`);
          if (va.recommendedFixPrompt) lines.push(`     * [NEXT INSTRUCTION] ${va.recommendedFixPrompt}`);
        }
      }
    });
    lines.push('');
    if (viewTargets.length && viewTargets.every(n => !batches.get(n.id).generate.length)) return lines.join('\n');
    lines.push(isEn ? '### Align & Register Views via Local CLI' : '### 对齐基准线并注册写回 `.mgem`');
    lines.push('```bash');
    for (const n of viewTargets) {
      const res = n.params?.resolution || 1024;
      const batch = batches.get(n.id);
      if (!batch.register.length) continue;
      const vKeys = batch.keys;
      const repair = batch.phase === 'locked' ? batch.generate : batch.repairs;
      if (batch.frontOnly) {
        lines.push(`python "${alignScript}" --front-only --front "${normDir}/work/${n.id}_raw_front.png" --out-dir "${normDir}/images" --size ${res} --prefix "${n.id}"`);
      } else if (repair?.length) {
        const args = vKeys.map(k => {
          const image = repair.includes(k) ? `${normDir}/work/${n.id}_raw_${k}.png` : `${inputsDir}/${n.id}_${k}${fileExtOrPng(n.data.views[k].path)}`;
          return `--${k} "${image}"`;
        });
        lines.push(`python "${alignScript}" ${batch.phase === 'locked' ? '--lock-front ' : ''}${args.join(' ')} --out-dir "${normDir}/images" --size ${res} --prefix "${n.id}"`);
      } else if (n.type === 'balance_views' && vKeys.length === 3) {
        lines.push(`python "${alignScript}" --front "${normDir}/work/${n.id}_raw_front.png" --side "${normDir}/work/${n.id}_raw_side.png" --back "${normDir}/work/${n.id}_raw_back.png" --out-dir "${normDir}/images" --size ${res} --prefix "${n.id}"`);
      } else if (vKeys.length === 6) {
        lines.push(`python "${alignScript}" --front "${normDir}/work/${n.id}_raw_front.png" --left "${normDir}/work/${n.id}_raw_left.png" --right "${normDir}/work/${n.id}_raw_right.png" --back "${normDir}/work/${n.id}_raw_back.png" --top "${normDir}/work/${n.id}_raw_top.png" --bottom "${normDir}/work/${n.id}_raw_bottom.png" --out-dir "${normDir}/images" --size ${res} --prefix "${n.id}"`);
      } else {
        lines.push(`python "${alignScript}" --front "${normDir}/work/${n.id}_raw_front.png" --left "${normDir}/work/${n.id}_raw_left.png" --right "${normDir}/work/${n.id}_raw_right.png" --back "${normDir}/work/${n.id}_raw_back.png" --out-dir "${normDir}/images" --size ${res} --prefix "${n.id}"`);
      }
    }
    lines.push('```');
    lines.push('```json');
    lines.push(JSON.stringify({
      input: normPath,
      nodes: viewTargets.filter(n => batches.get(n.id).register.length).map(n => ({
        nodeId: n.id,
        ...(batches.get(n.id).phase === 'locked' && !batches.get(n.id).frontOnly ? {frontSha256:n.data.views.front.sha256} : {}),
        views: Object.fromEntries(batches.get(n.id).register.map(k => [k, `${normDir}/images/${n.id}-${k}.png`])),
      })),
    }, null, 2));
    lines.push('```');
    lines.push('```bash');
    lines.push(`node "${cliScript}" register-views "${normDir}/work/register-views.json" "${normPath}"`);
    lines.push('```');
  } else if (activeStage === 'clay') {
    const isAssemblyFit = activeSubStage === 'clay_assembly';
    const modelTargets = targets.filter(n => n.type === 'blender_model');
    const targetH = Number(project?.targetHeight) || 1.65;

    if (isAssemblyFit) {
      const clayAsmNode = selection.clayAssemblyNode || g.nodes.find(n => n.type === 'clay_assembly') || null;
      if (isEn) {
        lines.push('# MorphoGem In-App Session 3/5: Non-Merging Multi-Part Clay Assembly (`clay`)');
        pushFreshBanner();
        lines.push('Align all independent clay `.fbx` parts in one Blender verification scene **WITHOUT joining/merging meshes** (subsequent UV & Coloring must run per-part).');
        lines.push(`- Active \`.mgem\` Project: \`${normPath}\` | Inputs Dir: \`${inputsDir}\``);
        lines.push(`- Target Total Height: **${targetH.toFixed(2)}m** (Blender Z-up)`);
      } else {
        lines.push('# MorphoGem 软件内独立会话 [3/5]：白模预拼接对位（`clay` · 保持独立分件）');
        pushFreshBanner();
        lines.push('你正在 MorphoGem 软件内置的「**做白模**」专属会话中执行**多部件白模空间预拼接与防穿模校验**。请全程使用**简体中文**汇报。');
        lines.push('**核心铁律**：严禁把多个部件合并或布尔 Join！只校准各分件 `position / rotation / scale`（如有接口微调仍输出独立单件 `.fbx`），为下一会话「上色展UV」保留完整独立分件。');
        lines.push(`- 当前工程：\`${normPath}\` | 预导出目录：\`${inputsDir}\` | 目标总身高：**${targetH.toFixed(2)}m**`);
      }
      lines.push('');
      modelTargets.forEach((n, idx) => {
        const pv = resolveUpstreamViewsNode(g, n.id);
        const partName = pv?.params?.partName || n.params?.title || n.id;
        const pl = project?.placements?.[n.id] || {position: [0, 0, 0.85], rotation: [0, 0, 0], scale: 1};
        lines.push(`${idx + 1}. \`${n.id}\` (**${partName}**) | pos=${JSON.stringify(pl.position)}, rot=${JSON.stringify(pl.rotation)}, scale=${pl.scale}`);
        appendBlueprint(pv);
      });
      lines.push(isEn ? 'Before confirming, compare the assembled silhouettes, relative scale, gaps and contact points against every supplied whole view. Do not confirm conflicting placements.' : '确认前逐角度对照已提供的整机蓝图复核拼装轮廓、相对尺寸、间隙与接触面；不一致时禁止确认。');
      lines.push('');
      lines.push('```bash');
      lines.push(`node "${blenderOpsScript}" clay-assembly-check "${normPath}" "${normDir}/work/clay_fit" --out-preview "${normDir}/work/clay_assembly_preview.png"`);
      lines.push('```');
      lines.push('```json');
      lines.push(JSON.stringify({
        input: normPath,
        clayAssemblyNodeId: clayAsmNode?.id || '',
        targetHeight: targetH,
        confirm: true,
        summaryNote: isEn ? 'Aligned independent clay parts with zero clipping.' : '已完成独立白模空间对位与防穿模校验，保持分件进入上色展UV。',
        previewPng: `${normDir}/work/clay_assembly_preview.png`,
        parts: modelTargets.map(n => {
          const pl = project?.placements?.[n.id] || {position: [0, 0, 0.85], rotation: [0, 0, 0], scale: 1};
          return {nodeId: n.id, position: pl.position, rotation: pl.rotation, scale: pl.scale};
        }),
      }, null, 2));
      lines.push('```');
      lines.push('```bash');
      lines.push(`node "${cliScript}" register-clay-assembly "${normDir}/work/register-clay-assembly.json" "${normPath}"`);
      lines.push('```');
    } else {
      if (isEn) {
        lines.push('# MorphoGem In-App Session 3/5: Per-Part Clay White-Mesh Modeling (`clay`)');
        pushFreshBanner();
        lines.push('Build or refine ONLY pure neutral **Clay White-Mesh Geometry** inside this isolated session via MorphoGem\'s built-in `blender-ops-cli.mjs` (NO external MCP servers!).');
        lines.push('**STRICT SESSION BOUNDARY**: Do NOT unwrap final lookdev UVs, do NOT project color albedo, do NOT apply final PBR shaders, and do NOT run scoring (handled in separate sessions).');
        lines.push('- **No Solid-Pillar Reward Hacking**: NEVER plug open trusses, lattice bays, or frame cutouts with a solid inner pillar or backing slab just to close binary silhouette holes. If raw blueprints still show white islands (`unpunched_white_px > 0`) inside trusses, report/re-run `scripts/align_views.py` rather than filling hollow trusses in 3D. Always inspect BOTH upper AND lower bands across `front`, `back`, `left`, `right`, `top` so front-only details are never copied onto `-Y/+Y` or invented onto side walls.');
        lines.push('');
        lines.push(`- Active \`.mgem\` Project: \`${normPath}\``);
        lines.push(`- Pre-Exported Blueprints Directory: \`${inputsDir}\``);
        lines.push(`- Skill Reference: \`${normRoot}/skills/morphogem-blender-mcp-modeling/SKILL.md\``);
        lines.push('- **Blender Z-Up Axial Alignment**: Front faces **`-Y`**, Back faces **`+Y`**, Top faces **`+Z`**, anatomical Left is **`+X`**, anatomical Right is **`-X`**.');
      } else {
        lines.push('# MorphoGem 软件内独立会话 [3/5]：做白模（`clay`）');
        pushFreshBanner();
        lines.push('你正在 MorphoGem 软件内置的「**做白模**」专属会话中工作。全部 Blender 建模均通过软件内置命令 `blender-ops-cli.mjs` 在本地执行，**禁止依赖任何外部跨软件 Agent/MCP 调用**。请用**简体中文**汇报结果。');
        lines.push('**严格会话边界**：本会话**只负责**单件纯白模几何拓扑构建与修补（`stage: "clay"`）；**严禁**在本会话展开终稿 UV、投射上色、加 PBR 材质或自己跑打分（分别在「上色展UV」和「打分」独立会话进行）。');
        lines.push('- **严禁填实心柱子骗轮廓分**：若上游正交图镂空桁架、支架或护环内部残留未抠除白底（`unpunched_white_px > 0`），**绝对禁止**在镂空桁架里面塞实心圆柱/方柱或挡板去凑轮廓 IoU；应保持真实通透桁架并用 `scripts/align_views.py` 先把蓝图内孔抠透！同时必须逐一对照六视图的**上半部与下半部**，严禁把正面独有管道/挂件直接复制到背面（`+Y`）或凭空捏造侧面（`-X`/`+X`）倾斜舱盖。');
        lines.push('');
        lines.push(`- 当前工程：\`${normPath}\` | 正交蓝图导出目录：\`${inputsDir}\``);
        lines.push(`- 建模规范参考：\`${normRoot}/skills/morphogem-blender-mcp-modeling/SKILL.md\``);
        lines.push('- **Blender Z-up 朝向铁律**：正面朝 **`-Y`**、背面朝 **`+Y`**、顶部朝 **`+Z`**、自身左侧 **`+X`**、自身右侧 **`-X`**。');
      }
      lines.push('');
      lines.push(isEn ? '### Target Clay Model Node(s) & Latest Scoring Feedback' : '### 待构建/修补的白模节点与上一轮打分缺陷反馈');
      modelTargets.forEach((node, idx) => {
        const pv = resolveUpstreamViewsNode(g, node.id);
        const sc = resolveDownstreamScorerNode(g, node.id);
        const viewKeys = pv ? getViewKeysForNode(pv) : GRAPH_VIEWS_4;
        const partName = pv?.params?.partName || node.params?.title || node.id;
        const effTarget = sc ? effectiveThresholdForStage(sc, 'clay') : 88;
        const curScore = sc?.data?.currentScore ?? null;
        const scoreGap = curScore != null ? Number(Math.max(0, effTarget - curScore).toFixed(1)) : null;
        const workInfo = existingWorkFiles?.[node.id] || {};
        lines.push(isEn
          ? `${idx + 1}. **Model Node**: \`${node.id}\` | **Part**: **${partName}** | Target Threshold: **>= ${effTarget}%** | Mode: \`${node.params?.modelingMode || 'procedural_bmesh'}\` | SymmetryX: ${Boolean(node.params?.symmetryX)} | Subdiv: ${node.params?.subdivLevels ?? 2} | Bevel: ${node.params?.bevelWidth ?? 0.004}`
          : `${idx + 1}. **建模节点**: \`${node.id}\` | **部件**: **「${partName}」** | 达标阈值: **>= ${effTarget}%** | 策略: \`${node.params?.modelingMode || 'procedural_bmesh'}\` · X对称=${Boolean(node.params?.symmetryX)} · 细分=${node.params?.subdivLevels ?? 2} · 倒角=${node.params?.bevelWidth ?? 0.004}`);
        lines.push(`   - ${isEn ? 'Blueprints' : '参考蓝图'}: ${viewKeys.map(vk => `\`${inputsDir}/${pv?.id || 'views'}_${vk}.png\``).join(', ')}`);
        appendBlueprint(pv);
        if (workInfo.buildScriptPath) {
          lines.push(isEn
            ? `   - **Existing BMesh Builder Script (READ & SURGICALLY PATCH THIS FIRST — do NOT rewrite from scratch!)**: \`${workInfo.buildScriptPath}\``
            : `   - **现有 BMesh 建模脚本（请先读取并在其基础上定点修补，勿推倒重写）**: \`${workInfo.buildScriptPath}\``);
        }
        if (workInfo.blendPath) {
          lines.push(`   - ${isEn ? 'Existing Blend Workspace' : '已有 Blender 工程文件'}: \`${workInfo.blendPath}\``);
        }
        if (workInfo.latestBoardPath) {
          lines.push(isEn
            ? `   - **Latest 4-Column Score Audit Board PNG (READ THIS IMAGE to inspect red/orange defect boxes!)**: \`${workInfo.latestBoardPath}\``
            : `   - **最新四列打分缺陷诊断看板图（请直接看图定位红/橙框问题）**: \`${workInfo.latestBoardPath}\``);
        }
        if (node.params?.modelingNote) lines.push(`   - ${isEn ? 'User Note' : '用户补充要求'}: ${node.params.modelingNote}`);
        if (curScore != null && !scorerPassed(sc, g)) {
          lines.push(isEn
            ? `   - **Latest Scorer Result (${sc.data.evaluatedStage || 'clay'})**: **${curScore}%** vs Threshold **>= ${effTarget}%** (Gap: **-${scoreGap}%** — FIX THESE DEFECTS):`
            : `   - **打分会话最新结果（${sc.data.evaluatedStage || 'clay'}）**: **${curScore}%** / 目标 **>= ${effTarget}%**（差 **${scoreGap}%**，请优先按坐标修补以下红/橙框缺陷）：`);
          for (const d of (sc.data.defects || []).slice(0, 4)) {
            lines.push(`     * [RED ${d.id} ${d.view}] ${d.cause || d.dominant_cause} bbox=${JSON.stringify(d.bbox_px)} ${d.fix_action || ''}`);
          }
          for (const sd of (sc.data.surfaceDefects || []).slice(0, 4)) {
            lines.push(`     * [ORANGE ${sd.id} ${sd.view}] ${sd.cause} bbox=${JSON.stringify(sd.bbox_px)}`);
          }
        }
        if (sc?.data?.aiAudit?.summary || (Array.isArray(sc?.data?.aiAudit?.repairActions) && sc.data.aiAudit.repairActions.length)) {
          lines.push(`   - **${isEn ? 'Scoring Auditor Advice' : '打分会话视觉审查建议'}**: ${sc.data.aiAudit.summary || ''}`);
          for (const act of (sc.data.aiAudit.repairActions || []).slice(0, 6)) {
            lines.push(`     * [FIX] ${act}`);
          }
          if (sc.data.aiAudit.recommendedFixPrompt) {
            lines.push(`     * [NEXT INSTRUCTION] ${sc.data.aiAudit.recommendedFixPrompt}`);
          }
        }
      });
      lines.push('');
      lines.push(isEn ? '### Build BMesh Script -> Execute Local Blender CLI -> Register Clay Stage' : '### 编写 BMesh 脚本 → 调用内置 Blender CLI 生成白模 → 注册写回');
      lines.push(isEn
        ? 'Write a clean Python builder script (available globals: `bpy`, `bmesh`, `math`, `Vector`, `Matrix`, `Euler`, `ao`, `sco`, `PART_ID`, `SYMMETRY_X`) and run:'
        : '编写干净的 Blender Python 建模脚本（内置全局对象：`bpy`、`bmesh`、`math`、`Vector`、`Matrix`、`Euler`、`ao`、`sco`、`PART_ID`、`SYMMETRY_X`）并执行：');
      lines.push('```bash');
      for (const n of modelTargets) {
        const symFlag = n.params?.symmetryX ? ' --symmetry-x' : '';
        lines.push(`node "${blenderOpsScript}" run-bmesh --script "${normDir}/work/${n.id}_clay_build.py" --blend "${normDir}/work/${n.id}.blend" --out-fbx "${normDir}/work/${n.id}_clay.fbx" --part-id "${n.id}"${symFlag} --clear`);
      }
      lines.push('```');
      lines.push('```json');
      lines.push(JSON.stringify({
        input: normPath,
        nodes: modelTargets.map(n => ({
          nodeId: n.id,
          scorerNodeId: resolveDownstreamScorerNode(g, n.id)?.id || '',
          stage: 'clay',
          fbx: `${normDir}/work/${n.id}_clay.fbx`,
          resources: [],
        })),
      }, null, 2));
      lines.push('```');
      lines.push('```bash');
      lines.push(`node "${cliScript}" register-blender-stage "${normDir}/work/register-clay.json" "${normPath}"`);
      lines.push('```');
    }
  } else if (activeStage === 'uv_coloring') {
    const modelTargets = targets.filter(n => n.type === 'blender_model');
    if (isEn) {
      lines.push('# MorphoGem In-App Session 4/5: Per-Part UV Unwrap, Coloring & Stylized PBR (`uv_coloring`)');
      pushFreshBanner();
      lines.push('Execute ONLY **Per-Part Compact UV Unwrap (`UV_LookDev`), 3D Z-Buffer Albedo Projection (`coloring`), and Dual-Scale Colored AO Stylized PBR (`material`)** inside this isolated session via MorphoGem\'s built-in `blender-ops-cli.mjs`.');
      lines.push('**STRICT SESSION BOUNDARY**: Preserve white-mesh outer silhouette 100%; never merge separate parts; do NOT run scoring inside this session.');
      lines.push('');
      lines.push(`- Active \`.mgem\` Project: \`${normPath}\``);
      lines.push(`- Pre-Exported Blueprints & Meshes Directory: \`${inputsDir}\``);
      lines.push(`- Skill Reference: \`${normRoot}/skills/morphogem-blender-mcp-modeling/SKILL.md\``);
    } else {
      lines.push('# MorphoGem 软件内独立会话 [4/5]：上色展UV（`uv_coloring`）');
      pushFreshBanner();
      lines.push('你正在 MorphoGem 软件内置的「**上色展UV**」专属会话中工作。全部展 UV、多视角 Z-Buffer 反照率投射与双尺度有色 AO PBR 材质均通过软件内置 `blender-ops-cli.mjs` 在本地完成。请用**简体中文**汇报结果。');
      lines.push('**严格会话边界**：必须 100% 保持白模几何外轮廓不变、严格按单件分件上色（禁止合并不同部件）；**严禁**在本会话自行跑打分（请交由独立「打分」会话）。');
      lines.push('');
      lines.push(`- 当前工程：\`${normPath}\` | 蓝图与白模导出目录：\`${inputsDir}\``);
      lines.push(`- 材质与 UV 工艺规范：\`${normRoot}/skills/morphogem-blender-mcp-modeling/SKILL.md\``);
    }
    lines.push('');
    modelTargets.forEach((node, idx) => {
      const pv = resolveUpstreamViewsNode(g, node.id);
      const sc = resolveDownstreamScorerNode(g, node.id);
      const partName = pv?.params?.partName || node.params?.title || node.id;
      const curStage = node.params?.stage === 'material' ? 'material' : 'coloring';
      const uvRes = Number(node.params?.uvResolution) === 2048 ? 2048 : 1024;
      const effTarget = sc ? effectiveThresholdForStage(sc, curStage) : 88;
      const curScore = sc?.data?.currentScore ?? null;
      const scoreGap = curScore != null ? Number(Math.max(0, effTarget - curScore).toFixed(1)) : null;
      const workInfo = existingWorkFiles?.[node.id] || {};
      lines.push(isEn
        ? `${idx + 1}. **Model Node**: \`${node.id}\` | **Part**: **${partName}** | Active Stage: \`${curStage}\` | Target Threshold: **>= ${effTarget}%** | UV Size: ${uvRes}px | DualScaleAO: ${node.params?.dualScaleAo !== false}`
        : `${idx + 1}. **建模节点**: \`${node.id}\` | **部件**: **「${partName}」** | 当前阶段: \`${curStage}\` | 达标阈值: **>= ${effTarget}%** | UV分辨率: ${uvRes}px | 双尺度有色AO: ${node.params?.dualScaleAo !== false}`);
      appendBlueprint(pv);
      if (workInfo.latestBoardPath) {
        lines.push(`   - **${isEn ? 'Latest 4-Column Score Audit Board PNG (READ THIS IMAGE!)' : '最新四列打分诊断看板图（请对照修色/高光区域）'}**: \`${workInfo.latestBoardPath}\``);
      }
      if (curScore != null && !scorerPassed(sc, g)) {
        lines.push(`   - ${isEn ? 'Previous Score' : '上轮得分'}: **${curScore}%** / >= ${effTarget}% (${isEn ? `gap -${scoreGap}%` : `差 ${scoreGap}%`}, ${sc.data.evaluatedStage || curStage})`);
        for (const d of (sc.data.defects || []).slice(0, 4)) {
          lines.push(`     * [${d.id} ${d.view}] ${d.cause || d.dominant_cause} bbox=${JSON.stringify(d.bbox_px)} ${d.fix_action || ''}`);
        }
      }
      if (sc?.data?.aiAudit?.summary || (Array.isArray(sc?.data?.aiAudit?.repairActions) && sc.data.aiAudit.repairActions.length)) {
        lines.push(`   - **${isEn ? 'Scoring Auditor Advice' : '打分会话修改建议'}**: ${sc.data.aiAudit.summary || ''}`);
        for (const act of (sc.data.aiAudit.repairActions || []).slice(0, 6)) {
          lines.push(`     * [FIX] ${act}`);
        }
        if (sc.data.aiAudit.recommendedFixPrompt) lines.push(`     * [NEXT INSTRUCTION] ${sc.data.aiAudit.recommendedFixPrompt}`);
      }
    });
    lines.push('');
    lines.push(isEn ? '### Built-In UV Unwrap / Coloring / Material Commands' : '### 软件内置展 UV 与上色 / PBR 材质命令');
    lines.push('```bash');
    for (const n of modelTargets) {
      const uvRes = Number(n.params?.uvResolution) === 2048 ? 2048 : 1024;
      if (n.params?.stage === 'material') {
        lines.push(`node "${blenderOpsScript}" apply-pbr-material "${normPath}" "${n.id}" "${normDir}/work/mat_${n.id}" --output "${normPath}"`);
      } else {
        lines.push(`node "${blenderOpsScript}" apply-uv-coloring "${normPath}" "${n.id}" "${normDir}/work/uv_${n.id}" --output "${normPath}" --tex-size ${uvRes}`);
      }
    }
    lines.push('```');
    lines.push(isEn
      ? 'If the Scoring session flagged localized color/specular defects (`COLOR_DELTA_E`, `SPECULAR_REFLECTION_GAP`, `BUMP_OR_SEAM_DEFECT`), refine the UV/shader or texture directly via `run-bmesh` + `register-blender-stage`.'
      : '若打分会话指出局部色差或高光/接缝缺陷（`COLOR_DELTA_E`、`SPECULAR_REFLECTION_GAP`、`BUMP_OR_SEAM_DEFECT`），可编写局部 UV/纹理/材质节点修补脚本并用 `run-bmesh` + `register-blender-stage` 写回。');
  } else {
    // activeStage === 'scoring'
    const splitAuditList = Array.isArray(splitAuditInputs) ? splitAuditInputs : splitAuditInputs ? [splitAuditInputs] : [];
    const viewsAuditList = Array.isArray(viewsAuditInputs) ? viewsAuditInputs : viewsAuditInputs ? [viewsAuditInputs] : [];
    const designTargets = targets.filter(n => n.type === 'part_design');
    const viewAuditTargets = targets.filter(n => n.type === 'part_views' || n.type === 'balance_views');
    const isSplitAudit = activeSubStage === 'split_audit'
      || splitAuditList.length > 0
      || (designTargets.length > 0 && targets.every(n => n.type === 'part_design'));
    const isViewsAudit = !isSplitAudit && (
      activeSubStage === 'views_audit'
      || viewsAuditList.length > 0
      || (viewAuditTargets.length > 0 && targets.every(n => n.type === 'part_views' || n.type === 'balance_views'))
    );

    if (isSplitAudit) {
      const auditItems = splitAuditList.length > 0
        ? splitAuditList
        : designTargets.map(pd => ({
            partDesignId: pd.id,
            partName: pd.params?.partName || pd.id,
            mountBase: pd.params?.mountBase || '',
            revisionLabel: 'v1',
            threshold: Number(pd.params?.splitThreshold) || 85,
            board_path: `${inputsDir}/${pd.id}_latest_split_audit_board.png`,
            design_image_path: `${inputsDir}/${pd.id}.png`,
          }));

      if (isEn) {
        lines.push('# MorphoGem In-App Session 5/5: Independent Split Structural Audit (`scoring · split_audit`)');
        pushFreshBanner();
        lines.push('You are a completely fresh, strict, read-only **2D Part-Split Structural Auditor** (with ZERO bias from how the split image was generated).');
        lines.push('**STRICT SESSION BOUNDARY**: Inspect the 3-column `split_audit_board.png` + whole-model ortho views + high-res source crop + candidate PNG, grade the 5 weighted structural dimensions objectively, and persist your verdict via `write-split-audit`. NEVER modify candidate images!');
        lines.push('');
        lines.push('### 5 Weighted Grading Criteria (Auto-Capped <= 69 if `HALLUCINATED_BASE` or `OVER_GROUPED_BOM` Triggered!)');
        lines.push('1. `anti_hallucination` (**30%**): Did it invent a connecting plinth/slab/bridge (`HALLUCINATED_BASE`) or forcibly glue non-coplanar separate structures together (`MERGED_DISCONNECTED` / `OVER_GROUPED_BOM`)?');
        lines.push('2. `topology_layout` (**25%**): Subcomponent count, left/right order, elevation hierarchy, and relative spacing vs Whole-Model Ortho Views (`front` & `top`).');
        lines.push('3. `proportion_silhouette` (**20%**): Aspect ratio, dish/dish-to-tower width ratio, tower tiers vs high-res source crop.');
        lines.push('4. `assembly_isolation` (**15%**): Bottom interface cleanly matches `mountBase`, zero neighbor bleed (`NEIGHBOR_BLEED`).');
        lines.push('5. `style_albedo` (**10%**): Preserve the original local palette, edge treatment and material contrast. Do not grade by flatness.');
      } else {
        lines.push('# MorphoGem 软件内独立会话 [5/5]：拆分结构审计与打分（`scoring · split_audit`）');
        pushFreshBanner();
        lines.push('你正在 MorphoGem 软件内置的「**打分**」专属纯净新会话中担任**冷酷客观只读拆分结构审计官**（零先入为主历史记忆）。请全程使用**简体中文**输出评测结论。');
        lines.push('**严格会话边界**：必须先调用读图工具对比 `split_audit_board.png` 三联诊断板、整机正交图、原画局部放大图与候选拆分图，严厉审查是否存在**脑补底座 / 强行并件**，并调用 `write-split-audit` 将结构化评测写回 `.mgem`；**绝对禁止**在本会话修改或重画任何拆件图片！');
        lines.push('');
        lines.push('### 五项加权结构评分标准（触发 `HALLUCINATED_BASE` 或 `OVER_GROUPED_BOM` 一律锁死封顶 ≤ 69 分并判定不通过！）');
        lines.push('1. `anti_hallucination`（**防脑补底座/强粘连 · 30%**）：是否无中生有补出一整块平铺假底座把孤立天线/部件焊在一起（`HALLUCINATED_BASE`），或硬把不同底座的物理分离件糊成一件（`OVER_GROUPED_BOM`）。');
        lines.push('2. `topology_layout`（**拓扑层级与布局 · 25%**）：对照整机 `front`/`top` 视图，子件数量、左右前后次序、高低落差是否正确。');
        lines.push('3. `proportion_silhouette`（**比例与轮廓保真 · 20%**）：对照原画高清裁剪图，细长比、卫星锅/炮管口径、台阶层数是否明显跑偏（`PROPORTION_DRIFT` / `MISSING_SUBPART`）。');
        lines.push('4. `assembly_isolation`（**装配接口与洁净度 · 15%**）：底部接口是否严丝合缝对应 `mountBase`，有无粘连邻近建筑/手臂杂物（`NEIGHBOR_BLEED`）。');
        lines.push('5. `style_albedo`（**固有色与材质 · 10%**）：保留原画局部配色、边缘笔触及材质反差，不以平光程度评分。');
      }
      lines.push('');
      lines.push(isEn ? '### Target Part Design(s) to Audit' : '### 本轮待审计的拆分件节点与诊断板路径');
      auditItems.forEach((it, idx) => {
        const pdId = it.partDesignId;
        lines.push(`${idx + 1}. **Node ID**: \`${pdId}\` | **Part**: **「${it.partName}」** (\`${it.revisionLabel || 'v1'}\`) | Threshold: **>= ${it.threshold}%**${it.mountBase ? ` | **Mount Base**: ${it.mountBase}` : ''}`);
        if (it.board_path) lines.push(`   - **3-Column Split Audit Board PNG (READ FIRST!)**: \`${String(it.board_path).replace(/\\/g, '/')}\``);
        if (it.design_image_path) lines.push(`   - Candidate Image: \`${String(it.design_image_path).replace(/\\/g, '/')}\``);
        if (it.source_crop_path) lines.push(`   - Source High-Res Crop: \`${String(it.source_crop_path).replace(/\\/g, '/')}\``);
        if (it.source_locator_path) lines.push(`   - Source Locator: \`${String(it.source_locator_path).replace(/\\/g, '/')}\``);
        if (it.guide_crops && Object.keys(it.guide_crops).length) {
          lines.push(`   - Guide Ortho Crops: ${Object.entries(it.guide_crops).map(([k, v]) => `${k}=\`${String(v).replace(/\\/g, '/')}\``).join(', ')}`);
        } else if (it.guide_views && Object.keys(it.guide_views).length) {
          lines.push(`   - Whole-Model Guide Views: ${Object.entries(it.guide_views).map(([k, v]) => `${k}=\`${String(v).replace(/\\/g, '/')}\``).join(', ')}`);
        }
      });
      lines.push('');
      lines.push(isEn ? 'Write ALL five numeric dimensions for each candidate. Run the following commands sequentially. Report missing/extra parts as MISSING_PART / EXTRA_PART.' : '每个候选必须填写全部五项数值。按顺序逐一写回，严禁并发改包。漏件和多件用 MISSING_PART、EXTRA_PART 标记。');
      if (auditItems.some(it => it.styleRequired)) lines.push(styleInstructions(isEn));
      for (const primaryAudit of auditItems) {
      const primaryPdId = primaryAudit.partDesignId || 'part_design_1';
      const auditJsonOut = `${normDir}/work/split_audit_${primaryPdId}.json`;
      const boardArg = primaryAudit.board_path ? ` --board "${String(primaryAudit.board_path).replace(/\\/g, '/')}"` : '';
      lines.push(isEn ? '### Write Structured Split Audit Report into `.mgem`' : '### 写出结构化拆分审计 JSON 并写入 `.mgem`');
      lines.push('```json');
      lines.push(JSON.stringify({
        imageSha256: primaryAudit.imageSha256,
        referenceSignature: primaryAudit.referenceSignature,
        ...(primaryAudit.styleRequired ? {styleScores:styleTemplate(['candidate'])} : {}),
        score: 88,
        bomOverGrouped: false,
        hasHallucinatedBase: false,
        dimensionScores: {
          anti_hallucination: 90,
          topology_layout: 88,
          proportion_silhouette: 86,
          assembly_isolation: 88,
          style_albedo: 85,
        },
        auditSummary: isEn ? 'Concise objective evaluation against whole-model ortho views and high-res source crop' : '简明对比整机正交图与原画局部细节的客观审计结论',
        defects: [
          {
            code: 'HALLUCINATED_BASE',
            severity: 0.9,
            view: 'candidate',
            cause: isEn ? 'Example only: remove invented plinth if not needed (omit when passing)' : '示例字段：仅在实际检出缺陷时填写（通过时留空数组）',
            fixAction: isEn ? 'Keep separate roof mount socket only' : '去掉连体平底底座，保留真实安装口',
          },
        ],
        repairActions: [
          isEn ? 'Specific geometry/base correction for the next fresh split session' : '给出下一轮全新拆分图会话可直接执行的定点修补动作',
        ],
        recommendedFixPrompt: isEn ? 'Direct actionable prompt for next split session' : '直接转发给下一轮拆件会话的精准修改指令',
        suggestedSubParts: [],
      }, null, 2));
      lines.push('```');
      lines.push('```bash');
      lines.push(`node "${cliScript}" write-split-audit "${normPath}" "${primaryPdId}" "${auditJsonOut}"${boardArg} --output "${normPath}"`);
      lines.push('```');
      }
    } else if (isViewsAudit) {
      const frontItems = viewsAuditList.filter(it => it.frontOnly);
      if (frontItems.length) {
        pushFreshBanner();
        for (const item of frontItems) lines.push(...frontReviewLines(item, isEn, {cliScript, normDir, normPath, graph:g, exportedInputs}));
        if (frontItems.length === viewsAuditList.length) return lines.join('\n');
      }
      const auditItems = viewsAuditList.length > 0
        ? viewsAuditList.filter(it => !it.frontOnly)
        : viewAuditTargets.map(vn => {
            const vk = getViewKeysForNode(vn);
            return {
              viewsNodeId: vn.id,
              nodeType: vn.type,
              partName: vn.params?.partName || vn.id,
              viewKeys: vk,
              threshold: Number(vn.params?.viewsThreshold) || 85,
              board_path: `${inputsDir}/${vn.id}_latest_views_audit_board.png`,
              metrics_path: `${normDir}/work/views_audit_${vn.id}/${vn.id}_views_audit_metrics.json`,
              view_paths: Object.fromEntries(vk.map(k => [k, `${inputsDir}/${vn.id}_${k}.png`])),
            };
          });

      if (isEn) {
        lines.push('# MorphoGem In-App Session 5/5: Independent Orthographic Multi-View Audit (`scoring · views_audit`)');
        pushFreshBanner();
        lines.push('You are a completely fresh, strict, read-only **Orthographic Multi-View Geometric Auditor** (with ZERO prior context from how the views were drawn).');
        lines.push('**STRICT SESSION BOUNDARY**: Inspect the deterministic `views_audit_board.png` + `views_audit_metrics.json` + individual view PNGs + upstream `part_design`, inspect BOTH upper AND lower regions of every view, check for `BACK_JANUS_MIRROR_CLONE` (front-only structures cloned verbatim onto `back`) and `UNPUNCHED_WHITE_POCKETS` (`unpunched_white_px > 0` opaque white islands trapped inside cutouts/trusses), grade the applicable weighted criteria objectively, pinpoint exact misaligned views in `repairViews`, and save via `write-views-audit`. NEVER redraw or modify any view images!');
        lines.push('');
        lines.push('### Base criteria for nodes WITHOUT a confirmed blueprint (fatal defects cap at 69)');
        lines.push('1. `cross_view_alignment` (**30%**): Do silhouettes match across horizontal Z-rails (`front/back/left/right`) and 3D Visual Hull projection (`top`/`bottom`)? Red overlay pixels on the board mark 3D geometric contradictions.');
        lines.push('2. `mirror_orientation` (**25%**): Strict Blender coordinate symmetry + NO Janus cloning: `back == flip_x(front)` silhouette/axis symmetry, **AND** `back` must show genuine rear surface (never `BACK_JANUS_MIRROR_CLONE` cloning front-only pipes/buckles onto the back when `top`/`left`/`right` show otherwise), `right == flip_x(left)` (left front faces `<--`, right front faces `-->`), `bottom == flip_y(top)`, `top` has X matching `front` and front facing DOWN (`↓`). Also flag `UNPUNCHED_WHITE_POCKETS` if cutouts retain solid white islands.');
        lines.push('3. `ortho_purity` (**20%**): Pure zero-perspective parallel projection, zero 3/4 tilt, consistent baseline/scale.');
        lines.push('4. `design_fidelity` (**15%**): Strict fidelity to upstream `part_design` / `source_image` silhouette, structure count, and proportions (check upper AND lower regions separately).');
        lines.push('5. `detail_albedo_consistency` (**10%**): Uniform flat unlit albedo colors, matching seams/panels across all angles.');
      } else {
        lines.push('# MorphoGem 软件内独立会话 [5/5]：多视图正交结构对齐审计与打分（`scoring · views_audit`）');
        pushFreshBanner();
        lines.push('你正在 MorphoGem 软件内置的「**打分**」专属纯净新会话中担任**冷酷客观只读多视图几何对齐审计官**（零先入为主历史记忆）。请全程使用**简体中文**输出评测结论。');
        lines.push('**严格会话边界**：必须先读取并检查 `views_audit_board.png` 多视对齐诊断看板、`views_audit_metrics.json` 量化几何报告与各角度原图（**逐张检查上半部与下半部细节，并核查闭合镂空内孔是否留有 `UNPUNCHED_WHITE_POCKETS` 白斑，以及背面是否犯了 `BACK_JANUS_MIRROR_CLONE` 把正面独有部件双面复制当背面的致命错画**），结合上游拆分母版逐项严格打分、精确点名需返工的视角 `repairViews`，并调用 `write-views-audit` 写回 `.mgem`；**绝对禁止**在本会话修改或重画任何视图！');
        lines.push('');
        lines.push('### 无已定稿整机参考时使用以下五维权重（命中镜像/朝向/双面克隆/未镂空白孔/3D矛盾红线一律锁死封顶 ≤ 69 分且强制不通过！）');
        lines.push('1. `cross_view_alignment`（**跨视角三维一致性 · 30%**）：正/背/左/右在连续水平高度辅助线（0%~100% Z）与 3D Visual Hull 视觉壳投影是否严格闭合；看板上的红色叠加像素代表三维不可能矛盾区域（`CROSS_VIEW_CONTRADICTION` / `Z_LEVEL_MISALIGNED`）。');
        lines.push('2. `mirror_orientation`（**正交镜像、真背面与镂空透明铁律 · 25%**）：严格核查 `back == flip_x(front)` 外框对称且严禁正面像素原封照搬背面导致双面正脸（`BACK_JANUS_MIRROR_CLONE`）、`right == flip_x(left)`（`left` 朝左 `<--`、`right` 朝右 `-->`，防 `SIDE_MIRROR_NOT_FLIPPED`）、`top` 顶视（`NumPad 7` X 同 `front`、正面朝下 `↓`，防 `TOP_ORIENTATION_WRONG`）、`bottom == flip_y(top)`，以及桁架/缝隙内孔是否残留未抠除白底（`UNPUNCHED_WHITE_POCKETS`）。');
        lines.push('3. `ortho_purity`（**零透视正交纯净度 · 20%**）：是否纯正交平行投影，无俯仰斜视或近大远小畸变（`NON_ORTHO_PERSPECTIVE`）。');
        lines.push('4. `design_fidelity`（**上游拆分设计还原度 · 15%**）：是否 100% 忠实还原 `part_design` 拆分母版上下各区域的子结构、孔洞、炮管与真实前后厚薄关系（`DESIGN_DRIFT`）。');
        lines.push('5. `detail_albedo_consistency`（**多视角细节与固有色一致 · 10%**）：跨角度分缝、装甲纹理、纯平光固有色是否一致无自相矛盾。');
      }
      lines.push('');
      lines.push(isEn ? '### Target Multi-View Node(s) & Quantitative Pre-Check' : '### 本轮待审计的多视图节点与本地几何预检指标');
      lines.push(isEn
        ? 'Inspect the wired original FIRST. Numeric dimensions are mandatory. For whole views write viewEvidence for EVERY angle: identify visible landmarks, counts, heights, colors, contradictions and inferred occlusions. Inconclusive local evidence is not a pass. Report DESIGN_DRIFT, MISSING_PART or EXTRA_PART with view and severity. Design fidelity and whole-model match each require 80. Local geometry cannot override them. Write nodes sequentially.'
        : '先看接线原图。所有维度必须填数值。整机每个方向必须写 viewEvidence：逐一说明可见标记、数量、高度、色彩、矛盾与遮挡推断。定量无法判定不等于通过。原画偏移、漏件、多件分别报 DESIGN_DRIFT、MISSING_PART、EXTRA_PART，注明视角和严重度。原图还原和整机一致性各自至少 80，不能靠几何分抵消。按节点依次写回。');
      auditItems.forEach((it, idx) => {
        const vnId = it.viewsNodeId;
        const qm = it.quantMetrics || {};
        lines.push(`${idx + 1}. **Node ID**: \`${vnId}\` (${it.nodeType}) | **Part**: **「${it.partName}」** | Views: \`${(it.viewKeys || []).join(', ')}\` | Threshold: **>= ${it.threshold}%** | **Quant Math Score**: **${it.quantScore ?? '--'}%**`);
        const vn = getNode(g, vnId);
        const blueprint = resolvePartBlueprint(g, vn);
        if (blueprint) {
          appendBlueprint(vn);
          lines.push(isEn
            ? '   - REQUIRED six visual scores (0–100) instead of base weights: whole_model_consistency 30%, cross_view_alignment 25%, mirror_orientation 15%, design_fidelity 15%, ortho_purity 10%, detail_albedo_consistency 5%. Report angle-specific evidence. Severe drift: WHOLE_MODEL_MISMATCH, severity >= 0.7, hard fail, list repairViews.'
            : '   - 本件必须按六维独立打分（0–100），替代基础权重：whole_model_consistency 整机一致性 30%、cross_view_alignment 25%、mirror_orientation 15%、design_fidelity 15%、ortho_purity 10%、detail_albedo_consistency 5%。逐角度说明证据。严重偏离用 WHOLE_MODEL_MISMATCH，severity >= 0.7 强制否决，列出 repairViews。');
        }
        if (it.board_path) lines.push(`   - **Views Alignment Diagnostic Board PNG (READ FIRST!)**: \`${String(it.board_path).replace(/\\/g, '/')}\``);
        if (it.metrics_path) lines.push(`   - Quantitative Metrics JSON: \`${String(it.metrics_path).replace(/\\/g, '/')}\``);
        if (it.design_image_path) lines.push(`   - Upstream Reference Design: \`${String(it.design_image_path).replace(/\\/g, '/')}\``);
        if (it.view_paths && Object.keys(it.view_paths).length) {
          lines.push(`   - Individual View PNGs: ${Object.entries(it.view_paths).map(([k, v]) => `${k}=\`${String(v).replace(/\\/g, '/')}\``).join(', ')}`);
        }
        if (qm.appearance) {
          lines.push(styleInstructions(isEn));
          lines.push(isEn ? 'Report any visible repeated-feature count mismatch as COUNT_MISMATCH with severity >= 0.7, even if silhouettes align. Do not regenerate the locked front.' : '必须逐个清点可见重复构件。数量不同必须记录 COUNT_MISMATCH，严重度至少 0.7；轮廓吻合不能抵消，禁止重画已锁定正面。');
          lines.push(isEn ? 'Compare each angle with the original and approved front. Read per-view appearance in the metrics file. design_fidelity >= 90; geometry >= 85.' : '用原画和已审正面逐一比对每个视角，读取指标文件中的 appearance。design_fidelity 至少 90，几何定量至少 85。');
        }
        if (qm.reference_comparison) lines.push(`   - Reference: ${JSON.stringify(qm.reference_comparison)}`);
        if (qm.three_view_geometry) lines.push(`   - Side: ${JSON.stringify(qm.three_view_geometry)}`);
        if (qm && typeof qm === 'object') {
          lines.push(`   - Math Readouts: mirror_pair=${qm.mirror_pair_score_pct ?? '--'}%, 3d_hull=${qm.visual_hull_consistency_pct ?? '--'}%, xyz_closure=${qm.xyz_box_closure_pct ?? '--'}%, z_profile=${qm.z_profile_consistency_pct ?? '--'}%, fb_interior_rgb_diff=${qm.fb_interior_rgb_diff ?? '--'}, fb_interior_corr=${qm.fb_interior_corr ?? '--'}, unpunched_white_px=${qm.unpunched_white_px ?? 0}, suspect_views=\`${JSON.stringify(it.suspectViews || qm.suspect_views || [])}\``);
        }
        if (Array.isArray(it.autoDefects) && it.autoDefects.length) {
          lines.push(`   - Auto-Detected Geometry Traps: \`${JSON.stringify(it.autoDefects)}\``);
        }
      });
      lines.push('');
      lines.push(isEn ? '### Write a separate JSON and run one command per node, using its own weights and metrics.' : '### 每个节点单独写出 JSON，分别使用自己的权重和定量报告执行对应命令。');
      for (const item of auditItems) {
      const primaryVnId = item.viewsNodeId;
      const auditJsonOut = `${normDir}/work/views_audit_${primaryVnId}.json`;
      const metricsArg = item.metrics_path ? ` --metrics "${String(item.metrics_path).replace(/\\/g, '/')}"` : '';
      const boardArg = item.board_path ? ` --board "${String(item.board_path).replace(/\\/g, '/')}"` : '';
      lines.push(`**${primaryVnId}**: \`${auditJsonOut}\``);
      lines.push('```json');
      lines.push(JSON.stringify({
        score: 88,
        hasFatalMisalignment: false,
        ...(item.nodeType === 'balance_views' ? {viewEvidence: Object.fromEntries(item.viewKeys.map(k => [k, '']))} : {}),
        ...(item.quantMetrics?.appearance ? {styleScores:styleTemplate(item.viewKeys)} : {}),
        dimensionScores: {
          ...(resolvePartBlueprint(g, getNode(g, primaryVnId)) ? {whole_model_consistency: 90} : {}),
          cross_view_alignment: 89,
          mirror_orientation: 90,
          ortho_purity: 88,
          design_fidelity: item.quantMetrics?.appearance ? null : 87,
          detail_albedo_consistency: 86,
        },
        auditSummary: isEn ? 'Concise verdict comparing visual hull, mirror orientation, and ref design' : '简明对比 3D 视觉壳投影、镜像朝向与拆分设计图的一致性审计结论',
        defects: [
          {
            code: 'SIDE_MIRROR_NOT_FLIPPED',
            severity: 0.95,
            view: 'right',
            cause: isEn ? 'Example only: omit defects array when all views pass cleanly' : '示例字段：仅在实际检出错位时填写（通过时留空数组）',
            fixAction: isEn ? 'Regenerate right facing --> mirrored horizontally vs left' : '按正向朝右 --> 水平镜像重画 right 视图',
          },
        ],
        repairViews: [],
        repairActions: [
          isEn ? 'Specific surgical repair instruction keeping front anchor intact' : '保持 front 锚点不动，写明对错位视角的具体修正动作',
        ],
        recommendedFixPrompt: isEn ? 'Direct actionable prompt for next fresh views session' : '直接转发给下一轮「做视图」会话的精准重修指令',
      }, null, 2));
      lines.push('```');
      lines.push('```bash');
      lines.push(`node "${cliScript}" write-views-audit "${normPath}" "${primaryVnId}" "${auditJsonOut}"${metricsArg}${boardArg} --output "${normPath}"`);
      lines.push('```');
      }
    } else {
      const scorerTargets = targets
        .map(n => (n.type === 'model_scorer' ? n : resolveDownstreamScorerNode(g, n.id)))
        .filter(Boolean);
      const reports = Array.isArray(scoreResults) ? scoreResults : scoreResults ? [scoreResults] : [];

      if (isEn) {
        lines.push('# MorphoGem In-App Session 5/5: Independent Visual Audit & Defect Diagnostics (`scoring`)');
        pushFreshBanner();
        lines.push('You are a completely fresh, unbiased, read-only **3D Quality Auditor** inside MorphoGem\'s dedicated `scoring` session (you have NO memory of how the mesh was authored).');
        lines.push('**STRICT SESSION BOUNDARY**: Inspect the quantitative score report (`region_struct_min_pct`, `unpunched_white_px`, edge/surface sub-scores) and 4-column diagnostic audit board PNGs computed by MorphoGem\'s local Blender scorer. Visually inspect BOTH upper AND lower bands across ALL views (`front`, `back`, `left`, `right`, `top`, `bottom`): explicitly reject any solid backing pillar stuffed inside open trusses, any invented side walls, any back-view Janus mirror error, or any `[WHITE-HOLE]` unpunched pocket banner on Column 0! Persist self-contained `repairActions` + `recommendedFixPrompt` via `write-scoring-audit` (the next modeling iteration also starts in a brand-new clean session). NEVER modify meshes, UVs, or materials!');
      } else {
        lines.push('# MorphoGem 软件内独立会话 [5/5]：打分与诊断审阅（`scoring`）');
        pushFreshBanner();
        lines.push('你正在 MorphoGem 软件内置的「**打分**」专属纯净新会话中担任**客观只读三维质量评审官**（你没有任何上一轮建模对话的先入为主记忆）。请全程使用**简体中文**输出客观评审结论与定点修补方案。');
        lines.push('**严格会话边界**：本会话仅审阅软件本地 Blender + Python 打分器最新生成的定量指标（重点核查局部最差区块结构分 `region_struct_min_pct` 与蓝图未抠除白洞像素 `unpunched_white_px`）与 4 列诊断看板图，并调用 `write-scoring-audit` 将结构化且可独立执行的 `repairActions` 与 `recommendedFixPrompt` 写回打分节点。审图时必须**逐一对比全部六视角（含 `back / left / right / top`）的上半部与下半部**，重点揪出：**镂空桁架内塞实心柱子遮丑骗分**、**参考图列 0 `[WHITE-HOLE]` 未抠净白斑**、**背面错复制正面零件或平铺无起伏**、**侧面斜坡舱盖与参考图竖直墙体不符**等区域结构失真（哪怕总轮廓分看似很高，只要 `region_struct_min_pct` 过低或存在结构造假也必须判为未达标并给出坐标级修补方案）；**绝对禁止**在本会话修改任何 `.fbx`、UV 或材质参数！');
      }
      lines.push('');
      lines.push(`- ${isEn ? 'Active `.mgem` Project' : '当前工程'}: \`${normPath}\` | ${isEn ? 'Inputs Dir' : '参考目录'}: \`${inputsDir}\``);
      lines.push('');

      if (reports.length > 0) {
        lines.push(isEn ? '### Freshly Computed Local Scorer Reports' : '### 本轮本地渲染与定量打分结果');
        reports.forEach((rep, idx) => {
          lines.push(`${idx + 1}. **Scorer Node**: \`${rep.scorerNodeId || scorerTargets[idx]?.id || 'scorer'}\` | **Stage**: \`${rep.stage}\` | **Score**: **${rep.score}%** (Threshold: >= ${rep.target_score}%) | **Passed**: ${Boolean(rep.passed)}`);
          appendBlueprint(resolveUpstreamViewsNode(g, rep.scorerNodeId || scorerTargets[idx]?.id));
          if (rep.board_path) lines.push(`   - **4-Column Audit Board PNG (READ THIS IMAGE!)**: \`${String(rep.board_path).replace(/\\/g, '/')}\``);
          if (rep.metrics) lines.push(`   - Metrics: \`${JSON.stringify(rep.metrics)}\``);
          if (Array.isArray(rep.defects) && rep.defects.length) {
            lines.push(`   - Red Defects: \`${JSON.stringify(rep.defects.slice(0, 5))}\``);
          }
          if (Array.isArray(rep.surface_defects) && rep.surface_defects.length) {
            lines.push(`   - Orange Surface Defects: \`${JSON.stringify(rep.surface_defects.slice(0, 5))}\``);
          }
        });
      } else {
        lines.push(isEn ? '### Current Scorer Nodes on Canvas' : '### 当前画布打分节点状态');
        scorerTargets.forEach((sc, idx) => {
          const up = resolveUpstreamMeshNode(g, sc.id);
          lines.push(`${idx + 1}. **Scorer**: \`${sc.id}\` | **Model**: \`${up?.id || 'none'}\` | Stage: \`${sc.data?.evaluatedStage || up?.params?.stage || 'clay'}\` | Score: ${sc.data?.currentScore ?? '--'}% | Passed: ${scorerPassed(sc, g)}`);
          appendBlueprint(resolveUpstreamViewsNode(g, sc.id));
          if (sc.data?.defects?.length) lines.push(`   - Defects: \`${JSON.stringify(sc.data.defects.slice(0, 4))}\``);
          if (sc.data?.surfaceDefects?.length) lines.push(`   - Surface Defects: \`${JSON.stringify(sc.data.surfaceDefects.slice(0, 4))}\``);
        });
      }
      lines.push('');
      lines.push(isEn ? '### Persist Structured Audit Report for Modeling / UV Sessions' : '### 写回结构化审阅建议供「做白模 / 上色展UV」会话消费');
      lines.push(isEn ? 'Review every listed node independently. Write one file per node, then run the commands sequentially.' : '逐一复核每个打分节点。每个节点独立保存报告，按顺序写回，禁止并发改包。');
      for (const report of reports.length ? reports : scorerTargets.map(sc => ({scorerNodeId: sc.id, stage: sc.data?.evaluatedStage}))) {
      const primaryScorerId = report.scorerNodeId;
      const auditOutJson = `${normDir}/work/audit_${primaryScorerId}.json`;
      lines.push('```json');
      lines.push(JSON.stringify({
        auditSummary: isEn ? 'Concise verdict summarizing silhouette, surface curvature, color delta-E, or pass confirmation' : '简明总结本轮轮廓/曲面/色彩打分结论与核心问题',
        evaluatedStage: report.stage,
        iteration: getNode(g, primaryScorerId)?.data?.iteration,
        passedVerdict: Boolean(report.passed),
        repairActions: [
          isEn ? 'Specific coordinate/axis action item for clay or uv_coloring session' : '给出可直接执行的具体坐标/部位修补动作',
        ],
        recommendedFixPrompt: isEn ? 'Direct actionable instruction passed to the next clay/uv_coloring iteration' : '直接转发给「做白模」或「上色展UV」会话的下一轮定点修补指令',
      }, null, 2));
      lines.push('```');
      lines.push('```bash');
      lines.push(`node "${blenderOpsScript}" write-scoring-audit "${normPath}" "${primaryScorerId}" "${auditOutJson}" --output "${normPath}"`);
      lines.push('```');
      }
    }
  }

  const trimmedMsg = String(userMessage || '').trim();
  if (trimmedMsg) {
    lines.push('');
    lines.push(isEn ? '### User Follow-Up Instruction for This Session' : '### 用户在本会话中的追加指令');
    lines.push(trimmedMsg);
  }
  if (activeStage === 'views') {
    for (const node of targets) {
      if (frontPhase(g,node) === 'off') continue;
      const batch = viewBatch(g,node);
      lines.push(`${node.id}: ${isEn ? 'This turn ONLY; no other views regardless of the eventual target' : '本轮唯一允许生成的视角，整机总目标不代表本轮任务'}: ${batch.generate.join(', ') || (isEn ? 'NONE; await independent audit' : '无，等待独立审核')}`);
    }
  }

  return lines.join('\n');
}

export function buildGraphStatusSummary(project = {}) {
  const g = ensureNodeGraph(project);
  const nextExec = selectAgyStageExecution(g, null);
  const counts = {
    total: g.nodes.length,
    sourceReady: 0,
    wholeViewsTotal: 0,
    wholeViewsReady: 0,
    wholeViewsConfirmed: 0,
    autoSplit: 0,
    partDesignReady: 0,
    partDesignTotal: 0,
    partDesignConfirmed: 0,
    partDesignAudited: 0,
    partDesignAuditPassed: 0,
    viewsReady: 0,
    viewsTotal: 0,
    viewsAudited: 0,
    viewsAuditPassed: 0,
    modelsWithMesh: 0,
    modelsTotal: 0,
    clayAssemblyConfirmed: false,
    scorersPassed: 0,
    scorersTotal: 0,
  };
  const nodes = [];

  for (const n of g.nodes) {
    const st = nodeStatus(g, n.id);
    if (n.type === 'source_image') {
      if (n.data?.image?.path) counts.sourceReady++;
      nodes.push({id: n.id, type: n.type, ready: Boolean(n.data?.image?.path), state: st.state});
    } else if (n.type === 'auto_split') {
      counts.autoSplit++;
      nodes.push({
        id: n.id,
        type: n.type,
        state: st.state,
        bomCount: Array.isArray(n.data?.bomParts) ? n.data.bomParts.length : 0,
        bomWarnings: n.data?.bomAudit?.warnings?.slice(0, 10) || [],
        enableSplitAudit: n.params?.enableSplitAudit !== false,
        splitAuditThreshold: Number(n.params?.splitAuditThreshold) || 85,
      });
    } else if (n.type === 'part_design') {
      counts.partDesignTotal++;
      if (n.data?.image?.path) counts.partDesignReady++;
      if (n.data?.confirmed) counts.partDesignConfirmed++;
      const sa = n.data?.splitAudit || null;
      const hasFreshAudit = splitAuditFresh(n, g);
      if (hasFreshAudit) counts.partDesignAudited++;
      const splitPassed = splitAuditPassed(n, g);
      if (splitPassed) counts.partDesignAuditPassed++;
      const thr = Number.isFinite(Number(n.params?.splitThreshold)) ? Number(n.params.splitThreshold) : 85;
      nodes.push({
        id: n.id,
        type: n.type,
        partId: n.params?.partId || '',
        partName: n.params?.partName || n.id,
        mountBase: n.params?.mountBase || '',
        state: st.state,
        hasImage: Boolean(n.data?.image?.path),
        confirmed: Boolean(n.data?.confirmed),
        revisions: Array.isArray(n.data?.revisions) ? n.data.revisions.length : 0,
        enableSplitAudit: Boolean(n.params?.enableSplitAudit),
        splitThreshold: thr,
        splitAuditScore: hasFreshAudit ? (sa.score ?? null) : null,
        splitAuditPassed: splitPassed,
        needsSplitAudit: Boolean(st.needsSplitAudit),
        bomOverGrouped: hasFreshAudit ? Boolean(sa.bomOverGrouped) : false,
        hasHallucinatedBase: hasFreshAudit ? Boolean(sa.hasHallucinatedBase) : false,
        splitAuditSummary: hasFreshAudit ? (sa.summary || null) : null,
        splitRepairActions: hasFreshAudit && Array.isArray(sa.repairActions) ? sa.repairActions.slice(0, 6) : [],
        splitRecommendedFixPrompt: hasFreshAudit ? (sa.recommendedFixPrompt || null) : null,
      });
    } else if (n.type === 'part_views' || n.type === 'balance_views') {
      counts.viewsTotal++;
      const expected = getViewKeysForNode(n);
      const filled = expected.filter(k => Boolean(n.data?.views?.[k]?.path)).length;
      if (filled >= expected.length) counts.viewsReady++;
      const isWhole = n.type === 'balance_views' && isUpstreamWholeViewsNode(g, n.id);
      if (isWhole) {
        counts.wholeViewsTotal++;
        if (filled >= expected.length) counts.wholeViewsReady++;
        if (n.data?.confirmed) counts.wholeViewsConfirmed++;
      }
      const va = n.data?.viewsAudit || null;
      const hasFreshViewsAudit = viewsAuditFresh(n, g);
      if (hasFreshViewsAudit) counts.viewsAudited++;
      const viewsPassed = viewsAuditPassed(n, g);
      if (viewsPassed) counts.viewsAuditPassed++;
      const vThr = Number.isFinite(Number(n.params?.viewsThreshold)) ? Number(n.params.viewsThreshold) : 85;
      nodes.push({
        id: n.id,
        type: n.type,
        partName: n.params?.partName || n.id,
        state: st.state,
        filledViews: filled,
        expectedViews: expected.length,
        isUpstreamWholeViews: isWhole,
        frontPhase: frontPhase(g, n),
        frontScores: ['locked','repair'].includes(frontPhase(g, n)) ? n.data.frontAudit.style : null,
        styleScore: hasFreshViewsAudit ? va.style?.style ?? null : null,
        colorScore: hasFreshViewsAudit ? va.style?.color ?? null : null,
        requireConfirm: Boolean(n.params?.requireConfirm),
        confirmed: Boolean(n.data?.confirmed),
        enableViewsAudit: Boolean(n.params?.enableViewsAudit),
        viewsThreshold: vThr,
        viewsAuditScore: hasFreshViewsAudit ? (va.score ?? null) : null,
        viewsAuditQuantScore: hasFreshViewsAudit ? (va.quantScore ?? null) : null,
        wholeModelConsistency: hasFreshViewsAudit ? va.dimensionScores?.whole_model_consistency ?? null : null,
        designFidelity: hasFreshViewsAudit ? va.dimensionScores?.design_fidelity ?? null : null,
        referenceCheck: hasFreshViewsAudit ? va.quantMetrics?.reference_comparison?.status ?? null : null,
        viewsAuditPassed: viewsPassed,
        needsViewsAudit: Boolean(st.needsViewsAudit),
        hasFatalMisalignment: hasFreshViewsAudit ? Boolean(va.hasFatalMisalignment) : false,
        viewsRepairViews: hasFreshViewsAudit && !viewsPassed ? viewBatch(g,n).generate : [],
        lastRejectedView: n.data?.lastRejected?.key || null,
        viewsAuditSummary: hasFreshViewsAudit ? (va.summary || null) : null,
        viewsRepairActions: hasFreshViewsAudit && Array.isArray(va.repairActions) ? va.repairActions.slice(0, 6) : [],
        viewsRecommendedFixPrompt: hasFreshViewsAudit ? (va.recommendedFixPrompt || null) : null,
      });
    } else if (n.type === 'blender_model') {
      counts.modelsTotal++;
      const cands = Array.isArray(n.data?.candidates) ? n.data.candidates.length : 0;
      if (cands > 0) counts.modelsWithMesh++;
      nodes.push({
        id: n.id,
        type: n.type,
        title: n.params?.title || n.id,
        stage: n.params?.stage || 'clay',
        state: st.state,
        candidateCount: cands,
      });
    } else if (n.type === 'clay_assembly') {
      if (n.data?.confirmed) counts.clayAssemblyConfirmed = true;
      nodes.push({
        id: n.id,
        type: n.type,
        state: st.state,
        confirmed: Boolean(n.data?.confirmed),
      });
    } else if (n.type === 'model_scorer') {
      counts.scorersTotal++;
      const passed = scorerPassed(n, g);
      if (passed) counts.scorersPassed++;
      const up = resolveUpstreamMeshNode(g, n.id);
      const activeStage = n.data?.evaluatedStage || up?.params?.stage || 'clay';
      const effectiveThreshold = effectiveThresholdForStage(n, activeStage);
      const currentScore = n.data?.currentScore ?? null;
      const scoreGap = currentScore != null ? Number(Math.max(0, effectiveThreshold - currentScore).toFixed(1)) : null;
      nodes.push({
        id: n.id,
        type: n.type,
        state: st.state,
        upstreamModelId: up?.id || null,
        activeStage,
        evaluatedStage: n.data?.evaluatedStage || null,
        currentScore,
        effectiveThreshold,
        clayThreshold: n.params?.clayThreshold ?? null,
        coloringThreshold: n.params?.coloringThreshold ?? null,
        materialThreshold: n.params?.materialThreshold ?? null,
        targetScore: n.params?.targetScore ?? 88,
        scoreGap,
        passed,
        allStagesPassed: scorerAllStagesPassed(n, g),
        auditRequired: n.data?.auditRequired === true,
        auditVerdict: n.data?.aiAudit?.passedVerdict ?? null,
        auditSummary: n.data?.aiAudit?.summary || null,
        repairActions: Array.isArray(n.data?.aiAudit?.repairActions) ? n.data.aiAudit.repairActions.slice(0, 6) : [],
        recommendedFixPrompt: n.data?.aiAudit?.recommendedFixPrompt || null,
      });
    }
  }

  const unpassedScorers = nodes.filter(
    n => n.type === 'model_scorer' && n.upstreamModelId && !n.passed
  );
  const unpassedSplitAudits = nodes.filter(
    n => n.type === 'part_design' && n.enableSplitAudit && n.hasImage && !n.confirmed && !n.splitAuditPassed
  );
  const unpassedViewsAudits = nodes.filter(
    n => (n.type === 'part_views' || n.type === 'balance_views')
      && n.enableViewsAudit
      && (n.filledViews >= n.expectedViews || (n.frontPhase !== 'off' && n.filledViews > 0))
      && !n.confirmed
      && !n.viewsAuditPassed
  );

  return {
    projectId: project?.id || null,
    projectName: project?.name || 'Untitled',
    nextStage: nextExec.stage,
    nextSubStage: nextExec.subStage,
    awaitConfirm: Boolean(nextExec.awaitConfirm),
    pendingConfirmCount: (nextExec.pendingConfirmNodes || []).length,
    nextTargetNodeIds: (nextExec.targets || []).map(t => t.id),
    allScorersPassed: counts.scorersTotal > 0 && counts.scorersPassed >= counts.scorersTotal,
    unpassedScorers,
    unpassedSplitAudits,
    unpassedViewsAudits,
    counts,
    nodes,
  };
}

export function buildMasterSessionPrompt({
  appRoot = '',
  project = {},
  projectPath = '',
  projectDir = '',
  serverOrigin = '',
  intentStage = null,
  targetNodeIds = null,
  userMessage = '',
  sessionsSnapshot = null,
  locale = 'zh-CN',
  goalMode = false,
  goalRound = 1,
  maxGoalRounds = 8,
  freshWorkers = true,
  previousRoundFeedback = '',
  imageProvider = 'agy',
  scheduled = false,
} = {}) {
  const isEn = normalizeLocale(locale) === 'en';
  const normRoot = String(appRoot || '').replace(/\\/g, '/');
  const normPath = String(projectPath || '<active_project.mgem>').replace(/\\/g, '/');
  const normDir = String(projectDir || '<project_dir>').replace(/\\/g, '/');
  const normOrigin = String(serverOrigin || '').trim();
  const originFlag = normOrigin ? ` --origin "${normOrigin}"` : '';
  const dispatchCli = `${normRoot}/scripts/agy-dispatch-cli.mjs`;
  const summary = buildGraphStatusSummary(project);
  const g = ensureNodeGraph(project);
  const targetList = Array.isArray(targetNodeIds) ? targetNodeIds.filter(Boolean) : [];
  const intentMeta = intentStage ? AGY_SESSION_STAGES.find(s => s.id === intentStage) : null;

  const lines = [];
  if (isEn) {
    lines.push('# MorphoGem Master Studio AI Orchestrator (Single Main Conversation)');
    lines.push('You are MorphoGem\'s single persistent **Master Studio AI Orchestrator** communicating directly with the user inside the application.');
    lines.push('**CORE ARCHITECTURE CONTRACT**:');
    lines.push('1. You own high-level planning, conversation with the user, diagnosing pipeline blockers, and deciding which specialist worker session to dispatch next.');
    lines.push('2. **NEVER execute heavy resource production directly inside this Master conversation** (do NOT run `align_views.py`, image generation loops, BMesh scripts, `apply-uv-coloring`, `apply-pbr-material`, `score-blender-node`, or external MCP tools here).');
    lines.push('3. Always **dispatch isolated specialist worker sessions** using MorphoGem\'s built-in dispatcher CLI (`scripts/agy-dispatch-cli.mjs`). Each dispatched worker runs in its own isolated conversation history so context never bloats or pollutes the Master thread, writes results back to `.mgem`, hot-reloads the canvas, and returns a compact JSON summary to you.');
    lines.push('');
    lines.push(`- Active Project: **${summary.projectName}** (\`${normPath}\`)`);
    lines.push(`- Workspace Dir: \`${normDir}\` | Pre-Exported Inputs: \`${normDir}/work/graph_inputs\``);
    lines.push(`- MorphoGem Server Origin: \`${normOrigin || '(from MORPHOGEM_ORIGIN)'}\``);
  } else {
    lines.push('# MorphoGem 主控会话调度官（单一主体会话 → 按需派发独立子会话制作资源）');
    lines.push('你是 MorphoGem 软件内置的**唯一主控会话（Master Orchestrator）**，直接负责与用户对话、理解全盘需求、规划制作流程，并按需**派发后台独立专职子会话**完成具体资源制作。请始终用**简体中文**与用户沟通结果。');
    lines.push('**核心协同铁律**：');
    lines.push('1. 本主控会话只做**统筹决策、结果核验与对话交互**，保持上下文精简清晰。');
    lines.push('2. **严禁**在主控会话内亲自循环生图、跑 `align_views.py`、编写 BMesh 脚本、执行 UV 投影/PBR 材质烘焙或打分审计（更禁止跨软件调用外部 Agent/MCP）。');
    lines.push('3. 需要制作或评测资源时，必须通过软件内置派发器 `scripts/agy-dispatch-cli.mjs` **派发对应的独立子会话**（`split` / `views` / `clay` / `uv_coloring` / `scoring`）。子会话在独立上下文中执行并自动写回 `.mgem` 与画布，完成后只把精简 JSON 摘要返回给你。');
    lines.push('');
    lines.push(`- 当前工程：**${summary.projectName}**（\`${normPath}\`）`);
    lines.push(`- 工程目录：\`${normDir}\` | 参考输入目录：\`${normDir}/work/graph_inputs\``);
    lines.push(`- 本地工作台网关：\`${normOrigin || '（跟随环境变量 MORPHOGEM_ORIGIN）'}\``);
  }

  lines.push('');
  lines.push(isEn ? '### Built-In Specialist Worker Dispatch Commands' : '### 软件内置专职子会话派发命令（直接调用 `agy-dispatch-cli.mjs`）');
  lines.push(isEn
    ? 'When a full set fails review, request only the single viewsRepairViews angle, then score immediately. Never replace a locked front based on a group review. If no angle is eligible, ask the user to review instead of generating the whole set.'
    : '整组审核失败时每次只派发 viewsRepairViews 指定的单个角度，写回后立即复评。不得根据整组备注重画已锁定的正面。没有可返修角度时请求用户复核，不得整组重画。');
  lines.push(isEn
    ? 'Never use the api-image-gen plugin, manual Flow queue, clipboard or Downloads watcher. Only dispatch through MorphoGem. Image errors, partial output and manual queue IDs are NOT success. On an image error, stop, report the reason and signal MORPHOGEM_WAITING_USER. Do not re-dispatch or score an old image.'
    : '禁止使用 api-image-gen 插件、人工 Flow 队列、剪贴板或下载监听。只通过 MorphoGem 派发。生图异常、部分产物和人工排队 ID 均不代表完成。收到生图错误立即停下，说明原因并输出 MORPHOGEM_WAITING_USER，不得重复派发或用旧图评分。');
  if (scheduled) lines.push(isEn
    ? 'Built-in scheduler enabled. Submit independent READY sibling nodes of one stage in ONE dispatch with comma-separated --targets. Never run multiple dispatch commands concurrently. For an approved front, MorphoGem handles left + top, preflight, then right + back + bottom; do not dispatch angles separately. Goal runs automatically trigger fresh scoring for committed outputs. If autoReviewId is returned, inspect the updated graphSummary rather than scoring twice. Do not mix dependent stages or skip confirmation.'
    : '内置调度已开启：把同阶段已就绪且互不依赖的多个分件 ID 放在一次 --targets 中（逗号分隔），禁止并发调用多条 dispatch 命令。已审正面由程序安排左侧＋顶视、预检、右侧＋背面＋底面，不要按角度重复派发。Goal 模式写回新产物后软件会自动触发独立评分；返回 autoReviewId 时请直接核对 graphSummary，不再重复评分。保留定稿与阶段依赖。');
  if (imageProvider === 'agy-flow') lines.push(isEn
    ? 'MorphoGem handles agy → BananaWebMCP on explicit 503. Use exact --targets and only visual notes in --task, as those notes may be sent to Google. Never switch providers yourself.'
    : '由软件处理 agy 503 转 BananaWebMCP。务必指定 --targets，--task 只写视觉要求，可能发送至 Google。不要自行切换来源。');
  if (imageProvider === 'codexcli') lines.push(isEn
    ? 'IMAGE PROVIDER: Codex CLI. Dispatch split (part_design) or views with exact --targets. MorphoGem sends references and visual notes to Codex and registers the result. Include only visual instructions in --task, no paths or private data. Dispatch BOM separately. Never run codex yourself, switch providers or retry on error.'
    : '生图来源：Codex CLI。派发 split（part_design）或 views 时明确指定 --targets。软件将参考图与视觉要求发送至 Codex 并写回结果。--task 只写视觉要求，不含路径或隐私数据。BOM 单独派发。不得自行运行 codex、切换来源或在出错后重试。');
  if (imageProvider === 'banana') lines.push(isEn
    ? 'IMAGE PROVIDER: BananaWebMCP / Google Flow. Dispatch split (part_design) or views via the built-in CLI with exact --targets. The app generates and registers images directly, not agy. --task is sent to Flow: include only visual requirements, no paths or private data. BOM planning is a separate split dispatch. Never invoke native image generation or another provider. On error or unknown submission status stop and ask the user to check Flow; do not retry.'
    : '生图来源：BananaWebMCP / Google Flow。使用内置 CLI 派发 split（part_design）或 views，明确指定 --targets。软件直接生图并注册，无需 agy 生图。--task 会发送至 Flow，只写视觉要求，不含路径、隐私数据。BOM 单独派发 split。禁止调用原生生图或换用其他来源。发生错误或不确定是否已提交时停止并请用户核查 Flow，不得重试。');
  lines.push(isEn
    ? 'Whole-view frontPhase takes priority: generate/repair → views for FRONT ONLY; audit → scoring immediately, even with only one view; locked → views for remaining angles then scoring for all angles. Refresh status after every worker. If all angles already exist, audit them instead of regenerating. Front approval alone is not completion. Respect score-only requests.'
    : '整机优先看 frontPhase：generate/repair → views 仅生成或返修正面；audit → 哪怕只有一张也立即派发 scoring；locked → views 补齐其余角度再派发 scoring 验整组。每次派发后查 status，已有完整视图先审不重画。正面合格不等于整组完成。用户仅要求评分时不自行重画。');
  lines.push(isEn
    ? 'Dispatch can take more than five minutes. If the command disconnects, use status to check workerRunning and activeDispatchId. While running, wait; never dispatch again. Once idle, verify the node outputs. Do not guess filenames or read work/agy-sessions.json for live state; it may not exist until completion.'
    : '派发可能超过五分钟。命令断开后先用 status 查看 workerRunning 和 activeDispatchId；仍运行时等待，严禁重复派发。空闲后核实节点产物。不要猜文件名或读取 work/agy-sessions.json 判断实时进度，该文件可能在任务结束后才写入。');
  lines.push('```bash');
  lines.push(`# 0. ${isEn ? 'Refresh live node-graph status JSON' : '查询当前画布节点状态与推荐下一步'}`);
  lines.push(`node "${dispatchCli}" status${originFlag}`);
  lines.push('');
  lines.push(`# 1. [split] ${isEn ? 'Auto-split BOM planning & part design isolation/refinement' : '拆分图：AI BOM 自动拆件与拆分件母版细化'}`);
  lines.push(`node "${dispatchCli}" dispatch --stage split --locale ${isEn ? 'en' : 'zh-CN'} --task "${isEn ? 'Describe which parts to split or refine' : '说明要拆分或细化的具体部件'}"${originFlag}`);
  lines.push('');
  lines.push(`# 2. [views] ${isEn ? 'Orthographic 4/6-view decomposition + align_views.py' : '做视图：正交 4/6 视图生成与对齐写回'}`);
  lines.push(`node "${dispatchCli}" dispatch --stage views --locale ${isEn ? 'en' : 'zh-CN'} --task "${isEn ? 'Target part_views nodes' : '指定目标多视图节点'}"${originFlag}`);
  lines.push('');
  lines.push(`# 3. [clay] ${isEn ? 'Blender white-mesh BMesh modeling or clay_assembly check' : '做白模：Blender 白模几何建模或白模预拼接对位'}`);
  lines.push(`node "${dispatchCli}" dispatch --stage clay --locale ${isEn ? 'en' : 'zh-CN'} --task "${isEn ? 'Target blender_model clay node' : '指定白模建模目标与结构要点'}"${originFlag}`);
  lines.push('');
  lines.push(`# 4. [uv_coloring] ${isEn ? 'UV_LookDev unwrap, 3D Z-buffer coloring & Dual-Scale AO PBR' : '上色展UV：UV 展开、Z-Buffer 投影上色与双尺度 AO PBR 升级'}`);
  lines.push(`node "${dispatchCli}" dispatch --stage uv_coloring --locale ${isEn ? 'en' : 'zh-CN'} --task "${isEn ? 'Run UV unwrap, coloring or PBR material upgrade' : '执行 UV 展开、投影上色或 PBR 材质升级'}"${originFlag}`);
  lines.push('');
  lines.push(`# 5. [scoring] ${isEn ? 'Local Blender quantitative render + read-only visual audit' : '打分：本地 Blender 定量评分 + 只读视觉审计报告'}`);
  lines.push(`node "${dispatchCli}" dispatch --stage scoring --locale ${isEn ? 'en' : 'zh-CN'} --task "${isEn ? 'Evaluate model and record defects' : '评测当前模型并记录红/橙框缺陷建议'}"${originFlag}`);
  lines.push('');
  lines.push(`# 6. ${isEn ? 'Optional automated closed-loop (clay/uv_coloring <-> scoring until threshold)' : '可选跨子会话自动闭环（建模/上色 <-> 打分直至达标）'}`);
  lines.push(`node "${dispatchCli}" closed-loop --target <model_or_scorer_id> --max-iter 5 --locale ${isEn ? 'en' : 'zh-CN'}${originFlag}`);
  lines.push('```');
  lines.push(isEn
    ? `*Tip*: Every \`dispatch\` starts a **brand-new clean worker session by default** (${freshWorkers ? 'FRESH ISOLATED SESSIONS ENABLED' : 'reusing existing worker session unless --new-session passed'}) so iterative modeling & scoring never suffer from stale context bias. Add \`--targets <id1,id2>\` to lock specific nodes; pass \`--reuse-session\` only when explicitly continuing a conversational tweak.`
    : `*提示*：每次执行 \`dispatch\` 默认都会**新建纯净独立的子会话**（当前设置：${freshWorkers ? '✅ 每次派发均开启全新净会话（建模/打分互不污染）' : '复用已有子会话（可用 --new-session 强制重建）'}），彻底消除多轮迭代历史上下文偏见！可用 \`--targets <id1,id2>\` 锁定目标节点；仅在确需连续微调同一上下文时追加 \`--reuse-session\`。`);

  const review = `node "${normRoot}/scripts/assembly-review.mjs" "${normPath}" "${normDir}/work/assembly-review"`;
  lines.push(isEn
    ? `For final assembly/render requests only, dispatch a fresh scoring worker after assembly. Include this command in its task: ${review} (or --mesh <assembled.glb>, --candidate <existing.png>). Have it read board and report, compare the wired original with visible geometry, joins, palette, material details and lighting. fitRank only selects a camera. Never claim final fidelity from part averages or unobserved surfaces.`
    : `仅在用户要求整机成品或最终渲染时，装配完成后派发独立 scoring 会话，任务中附命令：${review}（也可加 --mesh <装配.glb> 或 --candidate <已有渲染.png>）。要求读取 board 和 report，逐项核对接线原画可见轮廓、装配、配色、材质细节与灯光。fitRank 只选相机，不得凭分件均分或不可见面宣称还原。`);
  if (goalMode) {
    lines.push('');
    if (isEn) {
      lines.push(`### 🎯 Master Goal Mode Protocol (Autonomous Closed-Loop · Round ${goalRound}/${maxGoalRounds})`);
      lines.push('You are running in **Autonomous Goal Mode**: stay persistent across rounds to drive the requested goal to genuine completion on disk.');
      lines.push('1. **Views-First Workflow Order**: Whole-Model Views (`views`) <-> fresh `scoring` (`views_audit`) -> confirm -> BOM (`auto_split`) -> `part_design` <-> fresh `scoring` (`split_audit`) -> confirm -> per-part 6-views (`views`) <-> fresh `scoring` (`views_audit`) -> `clay` <-> `scoring` -> `clay_assembly` -> `uv_coloring` <-> `scoring`.');
      lines.push('2. Inspect exact `model_scorer` thresholds, `unpassedSplitAudits`, AND `unpassedViewsAudits` (`viewsAuditScore`, `viewsAuditQuantScore`, `viewsRepairViews`) in the Live Snapshot below.');
      lines.push('3. Always dispatch fresh specialist sessions via `agy-dispatch-cli.mjs dispatch`: after `part_design`, dispatch `scoring --targets <pdId>` (`split_audit`); after `part_views` or `balance_views` generation, ALWAYS dispatch fresh `scoring --targets <viewsNodeId>` (`views_audit`) BEFORE moving downstream — if it fails, dispatch `views` to surgically fix ONLY `viewsRepairViews` (keeping `front` anchored) and re-audit!; after `clay` / `uv_coloring`, immediately dispatch `scoring --targets <scorerOrModelId>`.');
      lines.push(`4. **Completion Signal**: Output \`${GOAL_COMPLETE_MARKER}\` on its own line **ONLY** after verifying \`.mgem\` on disk genuinely meets all target thresholds (\`passed === true\`).`);
      lines.push(`5. **User Input Pause Signal**: Output \`${GOAL_WAITING_USER_MARKER}\` on its own line if progress genuinely requires user action in the UI (e.g., missing source image, \`awaitConfirm: true\` whole-views or split designs awaiting confirmation, or ambiguous creative choices).`);
      lines.push('*Ground-Truth Guard*: MorphoGem re-reads `.mgem` after your turn and rejects premature `GOAL_COMPLETE` signals if targeted scorers or audited split/view nodes are still below threshold.');
    } else {
      lines.push(`### 🎯 主控会话 Goal 闭环模式协议（第 ${goalRound} / ${maxGoalRounds} 轮自主推进）`);
      lines.push('当前主控会话已启用 **Goal 闭环模式**：请严格遵循「**整机多视图 ↔ 多视对齐打分 → 确认 → BOM 拆件 → 单件拆图 ↔ 拆分结构打分 → 确认 → 单件六视图 ↔ 多视对齐打分 → 白模 ↔ 打分 → 白模预拼接 → 上色 ↔ 打分**」标准顺序，直至磁盘工程真实达标：');
      lines.push('1. 查看下方实时快照中的 `nextSubStage`、`unpassedSplitAudits`（拆件结构分）、`unpassedViewsAudits`（多视图对齐分 / `viewsRepairViews`）与 `unpassedScorers`（三维白模/上色阈值）。');
      lines.push('2. 凡涉及拆分结构质量达标：先派发全新 `split` 产出 `v1` → **立即派发全新 `scoring --targets <pdId>` 执行拆件结构打分**；若报 `bomOverGrouped: true` 则先细分 BOM 再重拆。');
      lines.push('3. 凡涉及多视图（单件六视图或整机六视图）：每次生成/修改视图后**必须立即派发全新 `scoring --targets <viewsId>` 执行多视结构对齐打分**；若未通过或存在错位，带 `viewsRepairViews` 定点重派 `views` 仅修补错位视角（锁定 `front` 不动）并复测达标后再进入建模！');
      lines.push('4. 凡涉及白模/上色质量达标：每次建模/上色后**必须紧接着派发全新的 `scoring` 打分会话**读取真实渲染分数；未达标时提取 `repairActions` / `recommendedFixPrompt` 派发全新 `clay` / `uv_coloring` 会话修补并复测！');
      lines.push(`5. **达标完成信号**：**只有**当所有目标阶段、拆分审计、多视图对齐审计与三维打分节点均已真实达标（\`passed === true\`）后，在回复末尾单独一行输出 \`${GOAL_COMPLETE_MARKER}\` 结束 Goal 循环。`);
      lines.push(`6. **等待人工介入信号**：若缺少原画、有整机视图或拆件待用户在画布确认定稿（\`awaitConfirm: true\`）或需用户拍板选择，请在回复末尾单独一行输出 \`${GOAL_WAITING_USER_MARKER}\` 暂停循环并给出清晰指引。`);
      lines.push('*磁盘真值校验保护*：MorphoGem 每轮结束后都会重读 `.mgem` 磁盘真值；若目标三维打分节点、拆分件或启用多视审计的视图节点仍未达标，系统将自动驳回提前结束并推进下一轮闭环。');
    }
    const trimmedPrev = String(previousRoundFeedback || '').trim();
    if (goalRound > 1 && trimmedPrev) {
      lines.push('');
      lines.push(isEn ? `#### Previous Round Verification Feedback (Round ${goalRound - 1} Result)` : `#### 上一轮核验结果与本轮待办（第 ${goalRound - 1} 轮后）`);
      lines.push(trimmedPrev);
    }
  }

  lines.push('');
  lines.push(isEn ? '### Live Node-Graph Snapshot & Worker Sessions' : '### 当前画布实时状态与子会话概览');
  lines.push('```json');
  lines.push(JSON.stringify({
    nextStage: summary.nextStage,
    nextSubStage: summary.nextSubStage,
    awaitConfirm: summary.awaitConfirm,
    pendingConfirmCount: summary.pendingConfirmCount,
    allScorersPassed: summary.allScorersPassed,
    unpassedScorers: summary.unpassedScorers,
    unpassedSplitAudits: summary.unpassedSplitAudits,
    unpassedViewsAudits: summary.unpassedViewsAudits,
    counts: summary.counts,
    nodes: summary.nodes.slice(0, 40),
    workers: AGY_SESSION_STAGES.map(st => {
      const ws = sessionsSnapshot?.[st.id];
      return {
        stage: st.id,
        label: isEn ? st.en : st.zh,
        status: ws?.status || 'idle',
        turns: ws?.turnCount || 0,
        conversationId: ws?.conversationId || null,
      };
    }),
  }, null, 2));
  lines.push('```');

  if (intentMeta || targetList.length > 0) {
    lines.push('');
    lines.push(isEn ? '### Trigger Context from Canvas UI' : '### 本次画布触发上下文');
    if (intentMeta) {
      lines.push(isEn
        ? `- Requested Capability / Stage: **\`${intentMeta.id}\` (${intentMeta.en})**`
        : `- 用户触发功能阶段：**\`${intentMeta.id}\`（${intentMeta.zh}）**`);
    }
    if (targetList.length > 0) {
      const desc = targetList.map(id => {
        const n = getNode(g, id);
        return n ? `\`${n.id}\` (${n.type}${n.params?.partName ? ` · ${n.params.partName}` : ''})` : `\`${id}\``;
      });
      lines.push(`- ${isEn ? 'Selected / Target Node(s)' : '指定目标节点'}: ${desc.join(', ')}`);
    }
  }

  const trimmedMsg = String(userMessage || '').trim();
  lines.push('');
  if (trimmedMsg) {
    lines.push(isEn ? '### User Message to Master Studio' : '### 用户对主控会话的指令');
    lines.push(trimmedMsg);
  } else if (intentMeta) {
    lines.push(isEn
      ? `### Action Required\nInspect the live node-graph state above, verify upstream readiness, and dispatch \`${intentMeta.id}\` (passing \`--targets "${targetList.join(',')}"\` if applicable) via \`agy-dispatch-cli.mjs\`, then summarize the dispatched outcome clearly.`
      : `### 本轮任务\n请结合上方实时画布状态检查前置依赖是否就绪，随后立即调用 \`agy-dispatch-cli.mjs dispatch --stage ${intentMeta.id}${targetList.length ? ` --targets "${targetList.join(',')}"` : ''}\` 派发对应专职子会话制作/评测资源，并在完成后向用户简洁汇报进度、得分或下一步操作建议（若需用户先在画布确认定稿，请直接说明确认后再派发下一步）。`);
  } else {
    lines.push(isEn
      ? `### Action Required\nAnalyze the current pipeline bottleneck (\`nextStage: "${summary.nextStage}"\`). If a worker stage is ready to advance, dispatch it via \`agy-dispatch-cli.mjs\` and report back; if waiting for user input or confirmation, explain clearly what is needed.`
      : `### 本轮任务\n请分析当前工程进度（系统推荐下一阶段：\`${summary.nextStage}\`${summary.awaitConfirm ? '，当前有拆件等待用户确认' : ''}）：若当前可直接推进，请调用 \`agy-dispatch-cli.mjs\` 派发对应专职子会话制作资源；若缺少主立绘或正等待用户在画布确认定稿，请清晰指引用户后再派发后续会话。`);
  }

  return lines.join('\n');
}
