---
name: morphogem-blender-mcp-modeling
description: MorphoGem BlenderMCP 3-Stage Closed-Loop Modeling & Quantitative Scoring Skill — executes Clay (V2 Dual-Box) -> Coloring (UV_LookDev + 3D Z-Buffer Delighted Albedo) -> Material (Stylized PBR + Dual-Scale Colored AO 0.09m x 0.48m + Blender 5.2 Compositor) until reaching the user's targetScore threshold.
---

# MorphoGem × Auto_AI_Model：BlenderMCP 三阶闭环建模与阈值打分规范

本技能凝练 `Auto_AI_Model`（`atomic_blender_mcp`）核心工程范式，取代不可控的黑盒网格生成，使用 **Blender 4.2+/5.2+ 原子建模 + 定量图像打分闭环** 按 **「先白模 → 后上色 → 再材质，严格达到目标分数阈值再晋级」** 的三阶段完成高质量三维部件制作。

## 0. 铁律：阶段顺序门控与阈值闭环
1. **绝对禁止跳过白模直接上色**：必须在第一阶段 `clay`（中性粘土白模，零色彩干扰）下把外轮廓、卡尺宽度、倒角棱线和曲面法线做到 `score >= targetScore`，系统自动解锁后才允许进入 `coloring`（上色阶段）与 `material`（材质阶段）。
2. **禁止低分强行过关**：每一轮建模或材质修改后，必须调用 `score-blender-node`（或 MCP 工具 `part_render_and_score_stage`）获取真实分数与 4 列诊断看板图。只要 `score < targetScore` 且未达最大迭代轮数 `maxIterations`，必须读取红框/橙框缺陷报告定点修补后重跑打分，**直到 `score >= targetScore` 为止**！
3. **支持实时观察与无头兜底**：若用户已通过 MorphoGem 顶栏开启了 Blender 实时桥接窗口（`127.0.0.1:9879`），`atomic_blender_mcp` 会自动实时推流至用户眼前的 Blender 视口；若未开启，则自动无头调用本机 `blender.exe --background`。
4. **Blender Z-up 六视图朝向铁律（防止左右侧打分与上色反向）**：所有建模部件必须保持**正面朝 `-Y`、背面朝 `+Y`、顶部朝 `+Z`**；角色/部件**自身左侧为世界 `+X`**（`left` 相机位于 `+X` 看向 `-X`，`Euler(90°,0°,+90°)`，正面 `-Y` 朝画面**左方 `<--`**），**自身右侧为世界 `-X`**（`right`/`side` 相机位于 `-X` 看向 `+X`，`Euler(90°,0°,-90°)`，正面 `-Y` 朝画面**右方 `-->`**），与阶段二正交六视图及 `lookdev_pipeline.py` 100% 一致。
5. **理性使用阈值与人工视觉复核**：若阶段三（`material`）使用带受光反射的真实渲染直接对比无光照 2D 原画，除参考光照归一化色度分外，**禁止盲从极端静态高分而无限盲改网格**，必须结合 4 列诊断看板与人工视觉检查综合把关。
6. **Windows 中文路径与依赖兼容性铁律**：含中文工程路径的图片读写**严禁**使用 OpenCV `cv2.imread` / `cv2.imwrite`（会静默返回失败），统一使用 `PIL` 或 Blender 原生 `bpy.data.images`；Blender 内部脚本（如 `lookdev_pipeline.py`）必须保持零 `cv2` / `PIL` 硬依赖。
7. **写回前备份工程快照**：批量运行 `register-blender-stage` 或覆盖已有 `.mgem` 节点候选前，优先备份 `.bak` 文件并在写回后用 `zipfile` / `unpackProject` 核验完整性。

---

## 1. 第一阶段：白模阶段（`clay` — Structure-First Clay Lock）
- **建模手段**：
  - 通过 `atomic_blender_mcp`（`part_execute_bmesh_script` / `part_create_lathe` / `part_create_pipe` / `part_create_box_assembly` / `part_modify_transform`）构建干净四边面 BMesh / Subdivision(2) / Exact Boolean / Weighted Normal 硬表面与体积拓扑。
  - **混合四边面与零非流形标准**：硬表面部件必须优先输出平整干净的四边面卡线拓扑并校验 `non_manifold == 0`，严禁仅做粗糙体素重构导致表面波浪凹凸不平；有机体积部件（如冰晶、岩石、毛发）单独保留锐利雕塑块面。
  - 若 `symmetryX: true`，严格保持左右 X 轴对称并及时清理重合顶点与反转法线。
- **V2 纯几何双框打分（`strict_structure_scorer.py`）**：
  - 在中性 AO+Bevel Clay 材质覆盖下渲染与上游 `part_views` 同方向的 4/6 视图透明底正交图。
  - **红框 `#1..#3`（外轮廓缺陷）**：`MISSING_GEOMETRY`（外扩补体积）或 `EXTRA_PROTRUSION`（内收切削轮廓）。
  - **橙框 `S1..S3`（内部表面质量缺陷）**：
    - `HARD_FACET_OR_EXTRA_CREASE`：低模硬折面伪影 → 补 `Subdivision(2)`、`Shade Smooth`、`Weighted Normal` 或加平滑环切！
    - `MISSING_SURFACE_DETAIL`：缺失真实板缝、凹槽、倒角棱线或铆钉 → 用 Exact Boolean / Extrude / Inset 补实三维起伏！
    - `SHADING_CURVATURE_MISMATCH`：曲面鼓度/高光过渡不对 → 调整纵横截面曲率半径。
- **过关条件**：`clay` 得分 `>= clayThreshold`（默认 `targetScore`）→ 自动锁定单件白模几何并进入 **`clay_assembly`（白模预拼接对位阶段）**（若节点关闭了白模拼接开关则直接进入 `coloring`）。

---

## 1.5 第二阶段：白模预拼接与防穿模对位（`clay_assembly` — 保持分件独立、严禁合并网格）
- **目的**：在耗费算力展开 UV 与上色之前，把全部已达标的独立白模在同一个 Blender 场景中按真实总高与参考三视图拼装对位，检查各部件比例、接口衔接与穿模/悬空问题。
- **核心铁律（分件上色前提）**：
  1. **绝对禁止将多个部件布尔合并或 Join 为单一网格**！本阶段只校准每个部件的 `placements`（`position / rotation / scale`），或对个别部件接口做局部 BMesh 修形并仍作为**独立单件 `.fbx`** 导出。
  2. 写回命令：`node scripts/node-graph-cli.mjs register-clay-assembly register-clay-assembly.json "<active_project.mgem>"`。
  3. 确认后系统将保留所有已校准的拼接坐标，并将各部件分别推进至 **第三阶段：分件上色（`coloring`）**，互不遮挡地逐件独立上色！

---

## 2. 第三阶段：分件上色阶段（`coloring` — Compact UV & 3D Z-Buffer Delighted Albedo）
- **前提**：已锁定的达标白模几何（严禁破坏已达标的外轮廓）。
- **核心工艺**：
  1. 展开紧凑无重叠的 **`UV_LookDev`**（`smart_project(angle_limit=58°, island_margin=0.002)`）。
  2. 利用 `extract_part_color_palette` 从上游正交多视图提取主色板与分色边界。
  3. 通过 `part_apply_coloring_projection`（或 `lookdev_pipeline.py --mode apply_coloring`）执行 **逐纹素重心坐标 3D Z-Buffer 遮挡检测 + 多视角双线性加权反照率投射**（严禁退回粗糙面心单色块填色），对被遮挡内凹先做邻域扩散填色再补 6-pass UV 接缝外扩，生成 2K `T_Albedo_<part>.png` 并绑定到 `Principled BSDF Base Color`。
- **上色阶段打分（`vector_defect_scorer.py` coloring 模式）**：
  - 平光无阴影正交渲染，重点考核 **CIELAB 色差 `ΔE` (`Col%` 权重 48%) + 轮廓 `Sil%` + 分色边缘 `Edge%`**。
  - 若 `COLOR_DELTA_E` 黄区集中，校准对应材质槽 BaseColor 饱和度/明度或修正投射纹理边缘，直至 `score >= coloringThreshold` → 自动解锁 `material` 阶段！

---

## 3. 第三阶段：材质阶段（`material` — Stylized PBR + Dual-Scale Colored AO + Blender 5.2 Studio）
- **核心工艺**：
  1. 调用 `part_apply_stylized_pbr_material`（或 `lookdev_pipeline.py --mode apply_material --auto_pbr_maps`）借助 `synthesize_pbr_maps_from_albedo` 生成多通道语义贴图并构建风格化 PBR 材质树：
     - **语义分通道 PBR 与降噪死区**：区分冷钢护甲、深色枪铁、暖色烤漆与积雪霜冻的 `Metallic` / `Roughness` / `Bump`（平坦装甲区开启高频死区抑噪）；自发光 `Emissive` 掩码必须经过 8-连通域宽高与面积过滤，防止大块暗槽环境反射伪影误点亮。
     - **双尺度有色 AO**：Tight Micro Contact (`0.09m`) × Broad Macro Sculptural (`0.48m`)，用有色阴影（冷紫/暖褐，严禁死黑）叠乘反照率；
     - **凹槽粗糙度抬升（Cavity Roughness Lift）**：缝隙更哑光、外露倒角更有金属/清漆高光；
     - **Bevel + Bump 法线柔化**：微倒角平滑反光边并串联微凹凸细节。
  2. **Blender 5.2+ 兼容铁律**：
     - 节点树开启必须使用兼容 `bpy.app.version < (5, 0, 0)` 的安全封装，严禁裸写已弃用的 `use_nodes = True`；
     - 合成器必须使用 `scene.compositing_node_group` + `NodeGroupOutput`（严禁使用 5.2 已移除的 `CompositorNodeComposite`）；
     - `CompositorNodeGlare` 枚举使用 Title-Case（如 `"Bloom"`、`"High"`），渲染输出保持 `film_transparent = True`。
- **材质阶段 5D 打分与总装对位规范**：
  - 重点排查 `SPECULAR_REFLECTION_GAP`（调整 Metallic / Roughness / Coat Weight）与 `BUMP_OR_SEAM_DEFECT`；评分引擎在 `material` 阶段已解耦受光明暗对比度，仍严厉拦截真实色相偏移；
  - 进入多实例总装导出时，**必须实测父级承重面高度与旋转底环局部原点偏心**（如塔顶平台中心、炮座圆环偏移），对外围有机包裹件做内庭/门洞防穿插顶点约束，且重复镜像实例各自持有独立 `Mesh` 数据块复制，确保 FBX 导出零材质槽警告。

---

## 4. 标准化打分与注册回传命令
在每轮产出 `part.fbx`（及贴图资源）后，优先使用一键打分与注册命令自动完成渲染、打分、看板生成与阶段推进：

```bash
# 方式 A：先用 register-blender-stage 注册候选模型，再用 score-blender-node 自动调用 Blender 渲染+Python 打分+推进阶段
node scripts/node-graph-cli.mjs register-blender-stage blender_stage_config.json "<active_project.mgem>"
node scripts/node-graph-cli.mjs score-blender-node "<active_project.mgem>" "<scorer_node_id>" "<directory>/work/score_run" --output "<active_project.mgem>"

# 达标封板后通知画布无损热刷新并解锁：
node scripts/mgem-session.mjs complete <origin> <request_id>
```
