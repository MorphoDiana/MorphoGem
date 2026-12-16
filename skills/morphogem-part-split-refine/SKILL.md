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
2. **阶段二：锁定母版生成正交多视图 (`part_views`)**
   - 当用户确认 `part_design` 的最终版本后，下游 `part_views` 会以该节点的输出图（`<part_design_id>.png`）作为唯一外观母版，100% 锁定其全部造型、分缝、倒角、刻纹与配色来生成正交**四视图**（`front/left/right/back`）或**六视图**（`+ top/bottom`，硬表面分支默认启用，提供完整 XYZ 三维空间覆盖以适配后续 BlenderMCP 建模）。

## 2. Phase A：首次独立拆件（Initial Split）

当 `part_design` 节点尚未生成任何图片时，执行首次拆件任务：

1. **精准剥离与遮挡补全**：
   - 严格以主设计图（`source_image` 或上游 `part_design` 输出）为唯一设定依据，只提取本节点 `partName` 指定的单一独立部件。
   - 若接入了 Mask 遮罩（`mask_ref` 或节点内嵌 Mask），必须先读取 `export-inputs` 生成的 `<nodeId>_mask_overlay.png`：`#00F0FF` 青色轮廓内 100% 亮区为唯一提取边界，外围压暗区域必须 100% 剔除。
   - 彻底移除握持手指、垂落发丝、肩带、衣摆等其他相邻部件的遮挡，并按原画材质与结构逻辑合理补全被遮挡部位与外轮廓闭合边界。
   - **内外层级建筑/嵌套组件防融合铁律**：涉及内外嵌套结构（如内部核心塔楼与外围闸门堡垒、内胆与外甲）时，内层件严格仅保留其自身底盘与独立台阶接口，严禁将外层大门、外墙或邻近炮台融合进同一单件母版中。
2. **端正居中构图（面向后续正交四视图）**：
   - 使用零透视（或极弱透视的正面平视）标准构图，部件主轴严格 90° 垂直或水平居中摆放，**严禁** 45° 斜放、大广角仰俯视或裁切出画框。
   - 保持均匀平光固有色（Pure Albedo），避免强方向性硬边投影与过曝高光遮盖真实结构分界。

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
2. 将 `<directory>/images/<nodeId>-design.png` 写入 `register-views.json`（含 `nodeId`、`designImage`、`revisionLabel`、`revisionNote`），运行 `node-graph-cli.mjs register-designs`（或 `register-views`）并执行 `mgem-session.mjs complete` 通知前端热刷新。
3. 本轮若仅为阶段一拆件/细化，写回完成后直接向用户展示拆出/细化成果，引导用户审阅、继续填写细化指令迭代，或满意后一键触发下游 `part_views` 正交四视图生成。
