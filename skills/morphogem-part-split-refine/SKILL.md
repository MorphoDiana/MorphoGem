---
name: morphogem-part-split-refine
description: MorphoGem「先拆件 → 设计细化迭代 → 正交多视图」两阶段工作流规范（独立部件拆解、遮挡补全、多轮设计细化、硬表面工业结构与下游四视图锚定）
---

# MorphoGem 拆分件与设计细化规范 (Part Split & Iterative Design Refinement)

本规范定义了在生成正交四视图之前，先通过 `part_design`（拆分细化）节点将目标部件从主立绘中独立拆出、补全被遮挡区域，并支持多轮设计迭代细化的工艺标准。该流程特别适合需要二次推敲结构的武器、护甲、机械硬表面、复杂头饰与多层服饰部件，并为后续正交四视图及未来 BlenderMCP 硬表面建模提供高清晰度、结构明确的单件母版设计图。

## 1. 两阶段工作流定位

1. **阶段一：拆分件与迭代细化 (`part_design`)**
   - 每次只聚焦一个独立部件的**单张正面标准设计母版图**（`1024×1024` 或 `2048×2048` 透明底 RGBA PNG）。
   - 用户可在画布中直接审阅拆出结果、填写细化要求（`refinePrompt`）、选择细化策略（`refineMode`），反复迭代 `v1 → v2 → v3`，也可手绘精修后直接回传覆盖；可随时点击版本徽标在历史版本间自由回滚。
2. **阶段二：锁定母版生成受控多视图 (`part_views`)**
   - 当确认 `part_design` 的最终版本后，下游 `part_views` 以该母版为唯一外观基准生成正交视图。
   - **优先采用单张 `2×2` 四宫格联动生图（`iso,top,front,left` 或 `iso,top,front,right`）**，借助同图自注意力锁死长宽高比例与水平基线，再用 `python scripts/align_views.py --sheet-2x2 raw_sheet.png --layout iso,top,front,left --out-dir ...` 自动切分去白底、抠除封闭白洞并锁定正交世界尺度；背面存在独立非对称结构时再补 `back`。
   - **默认严禁凭空生成 2D `bottom` 底视图**：单张概念图缺乏底面遮挡真值，AI 极易把底视图画成上下颠倒的顶视/斜视图（导致底座无法遮挡上方炮管/机匣并污染底板 UV 贴图）。底面结构与封口统一在建模阶段通过 Blender 真实 3D `underside` 斜视渲染核验；仅当需求明确包含底部推进器/底盘特写时才按需生成并通过遮挡一致性体检。

## 2. Phase A：双参考首次独立拆件（Initial Split）

当 `part_design` 节点尚未生成任何图片时，执行首次拆件任务：

1. **双参考锚定（锁死底座布局 + 保留局部高清细节）**：
   - **空间拓扑与真实底座锚定**：优先查看上游 `balance_views` 整机正交视图（以及自动裁剪出的 `<nodeId>_guide_<view>_crop.png`）和节点的 `mountBase`（真实安装底座），严格对齐组件数量、高低错落、左右前后关系。**严禁**为了把分散子件凑在一起而无中生有补出一整块平铺假底座！
   - **材质固有色与高清细节锚定**：读取 `export-inputs` 生成的原画红框定位图 `<nodeId>_source_locator.png` 与高清局部放大裁剪图 `<nodeId>_source_crop.png`（若无 bbox 则看原主立绘 `source_image`），避免小部件在整机图里像素糊掉而脑补失真。
   - **Mask 边界提取**：若接入了 Mask 遮罩（`mask_ref` 或节点内嵌 Mask），必须读取 `<nodeId>_mask_overlay.png`：`#00F0FF` 青色轮廓内 `100%` 亮区为唯一提取边界，外围压暗区域 `100%` 剔除。
   - 彻底移除握持手指、垂落发丝、肩带、衣摆或相邻建筑遮挡，按原画材质逻辑补全闭合结构与真实底面接口。
   - **嵌套组件**：内层件只保留自身底盘与独立接口，不把外层门墙、护甲或邻近部件融合进单件母版。
2. **端正居中构图（面向后续正交四/六视图）**：
   - 使用零透视（正面平视）标准构图，部件主轴严格 90° 垂直或水平居中摆放，**严禁** 45° 斜放、大广角仰俯视或裁切出画框。
   - 保持均匀平光固有色（Pure Albedo），避免强方向性硬边投影与过曝高光遮盖真实结构分界。
3. **拆件结构打分审计闭环（启用 `enableSplitAudit` 时）**：
   - `split` 产出的候选图可交由纯净只读 `scoring` 会话对照 `split_audit_board.png`（主/整机红框定位 | 双参考对照 | 候选拆件）进行 5 项打分（防脑补 30% / 拓扑布局 25% / 比例轮廓 20% / 接口洁净度 15% / 固有色倒角 10%）。
   - 若审计指出 `HALLUCINATED_BASE`（虚构底座）或 `PROPORTION_DRIFT` 等缺陷，下一轮全新 `split` 会话应先读取 `<nodeId>_latest_split_audit_board.png` 与 `repairActions` 定点修图；若指出 `OVER_GROUPED_BOM`（不同底座件被误打包），应反馈主会话先回到 `auto_split` 细分 BOM 再独立拆图。

## 3. Phase B：设计细化迭代（Iterative Refinement）

当 `part_design` 节点已有当前设计图时，执行增量细化迭代任务：

1. **严格锚定当前母版**：
   - `export-inputs` 会导出 `<nodeId>_current_design.<ext>`，动手生图前**必须**先用读图工具审阅当前版本图，并以该图作为直接修改底图，绝不可丢弃前版从零乱画。
2. **严格遵守细化模式 (`refineMode`)**：
   - `keep_silhouette`（保持外轮廓精修细节）：100% 锁定当前剪影比例与大块面分布，仅提升内部纹理精度、分件刻线、材质质感与局部装饰清晰度。
   - `enhance_detail`（增强结构与细节层次）：在保持核心外形识别度与配色体系的前提下，增加倒角厚度、层叠装甲片、机械紧固件、浮雕花纹与真实装配缝隙。
   - `redesign_structure`（允许重构局部立体造型）：按用户的 `refinePrompt` 对指定区域进行较大胆的立体结构重设计，但保持与主立绘世界观、色彩体系及整体比例的和谐统一。
3. **版本追溯规范**：
   - 每次写回结果时，通过 `register-designs` / `register-views` 附带 `revisionLabel`（如 `v2`）与简短的 `revisionNote`（概括本轮改动），CLI 会自动追加到节点的 `revisions` 版本历史列表而不会覆盖旧版，方便用户随时对比回退。

## 4. 表面类型专属工艺规范 (`surfaceType`)

- **硬表面 / 机械 / 武器 / 护甲 (`hard_surface`) — BlenderMCP 友好标准**：
  - 轮廓线必须挺括锐利，圆弧与折角曲率干净统一，杜绝“融化感”或手绘涂抹糊边。
  - 明确交代**倒角面（Bevel）**、**分件拼接缝（Panel Lines）**、**凹凸层级（Extrusion / Inset）**、**螺栓/铆钉/铰链/卡扣**等可装配工业细节。
  - 左右对称部件严格保持几何对称，不同材质区块（哑光金属、烤漆护板、发光能量槽、橡胶握柄）之间边界清晰，便于后续自动四视图投影对齐以及未来交由 BlenderMCP Agent 进行精准硬表面建模。
- **有机体 / 角色 / 生物 / 服饰 (`organic`)**：
  - 强调自然流畅的解剖比例、体积感清晰的发束/布褶厚度与合理的边缘收口，避免 1px 零散碎毛刺。
- **通用设计 (`general`)**：
  - 兼顾清晰轮廓、干净分色与可立体化的结构交代，确保每一处表面装饰都能在正/侧/背正交视图中合理闭合。

## 5. 去底居中对齐与写回闭环

1. 原始单图生成完毕后，**必须**调用单图对齐模式去除纯白背景与封闭白斑并规范化居中画布：
   ```bash
   python "<appRoot>/scripts/align_views.py" --single "<directory>/work/<nodeId>_raw_design.png" --out-dir "<directory>/images" --size <resolution> --prefix "<nodeId>"
   ```
   脚本会输出 `<directory>/images/<nodeId>-design.png`（标准正方形 RGBA 透明底 PNG）。
2. 将 `<directory>/images/<nodeId>-design.png` 写入 `register-views.json`（含 `nodeId`、`designImage`、`revisionLabel`、`revisionNote`），运行 `node scripts/node-graph-cli.mjs register-designs <json> "<active_project.mgem>"`（或 `register-views`），当前 `split` 独立会话结束时前端将自动热刷新并解锁。
3. 本轮若仅为阶段一拆件/细化，完成后可直接让用户审阅、在 `split` 会话继续追问微调，或确认定稿后切换到 `views` 独立会话生成下游正交多视图。
