---
name: morphogem-blender-mcp-modeling
description: MorphoGem BlenderMCP 3-Stage Closed-Loop Modeling & Quantitative Scoring Skill — executes Clay (V2 Dual-Box) -> Coloring (UV_LookDev + 3D Z-Buffer Delighted Albedo) -> Material (Stylized PBR + Dual-Scale Colored AO 0.09m x 0.48m + Blender 5.2 Compositor) until reaching the user's targetScore threshold.
---

# MorphoGem × Auto_AI_Model：BlenderMCP 三阶闭环建模与阈值打分规范

本技能凝练 `Auto_AI_Model`（`atomic_blender_mcp`）核心工程范式，取代不可控的黑盒网格生成，使用 **Blender 4.2+/5.2+ 原子建模 + 定量图像打分闭环** 按 **「先白模 → 后上色 → 再材质，严格达到目标分数阈值再晋级」** 的三阶段完成高质量三维部件制作。

## 0. 铁律：阶段顺序门控与阈值闭环
1. **绝对禁止跳过白模直接上色**：必须在第一阶段 `clay`（中性粘土白模，零色彩干扰）下把外轮廓、卡尺宽度、倒角棱线和曲面法线做到 `score >= targetScore`，系统自动解锁后才允许进入 `coloring`（上色阶段）与 `material`（材质阶段）。
2. **禁止低分强行过关**：每一轮建模或材质修改后，必须在隔离的 `scoring` 会话（或直接调用 `score-blender-node`）获取真实分数与 4 列诊断看板图。只要 `score < targetScore` 且未达最大迭代轮数 `maxIterations`，必须在 `clay` / `uv_coloring` 会话读取红框/橙框缺陷报告定点修补后重跑 `scoring` 打分，**直到 `score >= targetScore` 为止**！
3. **全流程软件内 CLI 执行（无外部 MCP 跨软件依赖）**：所有 BMesh 建模、`UV_LookDev` projection 上色、Dual-Scale AO PBR 材质升级与渲染打分均直接通过 `scripts/blender-ops-cli.mjs` 与 `scripts/node-graph-cli.mjs` 调用本机 `blender.exe --background` 在软件内完成；若用户已开启实时视口桥接（`127.0.0.1:9879`），亦可同步预览。
4. **Blender Z-up 六视图朝向铁律（防止左右侧打分与上色反向）**：所有建模部件必须保持**正面朝 `-Y`、背面朝 `+Y`、顶部朝 `+Z`**；角色/部件**自身左侧为世界 `+X`**（`left` 相机位于 `+X` 看向 `-X`，`Euler(90°,0°,+90°)`，正面 `-Y` 朝画面**左方 `<--`**），**自身右侧为世界 `-X`**（`right`/`side` 相机位于 `-X` 看向 `+X`，`Euler(90°,0°,-90°)`，正面 `-Y` 朝画面**右方 `-->`**），与阶段二正交六视图及 `lookdev_pipeline.py` 100% 一致。
5. **视觉复核**：材质阶段结合光照归一化色度分与诊断看板复核；不要为追逐静态分数无限修改网格。
6. **中文路径与依赖**：外部 Python 用 PIL 处理中文图像路径；Blender 内部用 `bpy.data.images` 与 NumPy，避免硬依赖 OpenCV / PIL。
7. **写回前备份**：批量注册或覆盖节点候选前备份 `.mgem`，写回后用 `unpackProject` 核验完整性。

---

## 1. 第一阶段：白模阶段（`clay` — Structure-First Clay Lock · `clay` 独立会话）
- **整机复核**：同支路有已确认的 `balance_views` 时，逐角度对照整机局部裁剪与 `part_views`，核验白模轮廓、比例、朝向及 BOM `mountBase` 接口；分件视图与整机冲突时退回上游修正。
- **建模手段**：
  - 编写干净的 Blender Python / BMesh 构建脚本，并通过软件内执行器运行导出标准化 `.fbx`：
    `node scripts/blender-ops-cli.mjs run-bmesh --script build_part.py --blend part.blend --out-fbx part.fbx --part-id "part_01" --clear`
  - 构建干净四边面 BMesh / Subdivision(2) / Exact Boolean / Weighted Normal 硬表面与体积拓扑。
  - 硬表面优先四边面卡线，闭合部件校验 `non_manifold == 0`；避免用粗糙体素重构代替干净的表面拓扑。
  - 若 `symmetryX: true`，严格保持左右 X 轴对称并及时清理重合顶点与反转法线。
- **禁止填实心柱子骗分与逐区上下一致性铁律**：
  - **绝对禁止**为了遮盖上游蓝图镂空处未抠除的白色孔洞，而在开放式桁架、格栅或支架里面塞入实心圆柱/方柱来骗取高轮廓 IoU！若参考图存在 `[WHITE-HOLE]` / `unpunched_white_px > 0`，必须先对蓝图重新运行 `align_views.py` 抠透内孔，白模保持真正通透的斜撑杆件。
  - 严禁把正面独有结构（如正面排管）直接复制到背面（`+Y`），也严禁在侧面（`-X`/`+X`）凭空把竖直墙体改为斜坡舱盖；必须同时核对六张参考图的**上半部与下半部**以及 `top` 顶视前后轮廓。
- **建模前图纸自洽体检与公制坐标标尺包络（`agent_view_gate.py` + `agent_metric_rulers.py`）**：
  - 所有参考视图在进入 `clay` 建模与 `coloring` UV 投影前，统一完成纯白/纯色摄影棚背景抠图、封闭白洞穿透、三维正交宽高闭合率（$R_{top}\times R_{side}\div R_{front}=1$）、`224³` Visual Hull 体素解释率及底/背遮挡反转检测，输出每张视图独立的 `geometry`（建模参考权）与 `projection`（UV 投影权）可信等级。
  - 系统基于可信正交视图自动生成 **`rulers.png`（公制网格标尺图）**、**`rulers.json`（含 Bulk/Full 自适应配准包围盒与 X/Y/Z 三轴各 21 层保留独立分离区间的截面表 `x_intervals`/`y_intervals`）**、**`hull_slices.json`（米制 2D 等高截面多边形轮廓，区分外圈与内孔）** 及参考包络 `visual_hull.obj`（`MG_REFERENCE_HULL`，仅作空间边界参考，严禁直接导出冒充模型）。新分件默认使用**底部中心局部原点**（`X ∈ [-W/2, W/2], Y ∈ [-D/2, D/2], Z ∈ [0, H]`, 正面朝 `-Y`）。
  - 被判定为遮挡反转（如假底图透出上方结构）、镜像反相或严重比例冲突的视图自动隔离出硬性门槛与 UV 投影集合；核心三视图比例闭合严重失真时优先回退重绘问题视图，绝不强迫三维网格扭曲迁就坏图纸。
- **70/30 双轨融合评分 + 6 位防伪码独立盲审 + 微透视豁免（全三阶 `clay / coloring / material` 生效）**：
  - **70% 确定性几何与投影轨道**：白模阶段考核可信正交视图 `±3px` 轮廓/卡尺拟合（`Geometry Fit`）+ 真实 FBX 射线投射多尺度法线/深度结构（`True 3D Structure`），硬性否决平板拉伸体（`flat_extrusion_veto`）与直接导出参考 Visual Hull 作弊（`reference_hull_veto`）；上色与材质阶段考核 CIELAB 色差 `ΔE`（含深层核心区 `core_delta_e`）与 5D 高光/凹凸一致性。
  - **30% 独立三维盲审轨道（`agent_critic_board.py` + `agent-critic.mjs`）**：在完全隔离脚本分数、目标阈值与 2D 正交草图的纯净目录中，独立 Critic 仅审阅带右上角 6 位随机像素防伪码的 `critic_sheet.png`（原概念/部件母版 vs `iso` 前 3/4、`iso_back` 后 3/4、`underside` 底面斜视），回填精确 6 位防伪码并按阶段三维量表打分（白模 `shape/volume/clean`、上色 `palette/placement/clean`、材质 `response/relief/clean`，执行短板封顶 `min(加权分, 10*(最低项+1))` 与 `<7/<7/<6` 硬底线否决）。
  - **微透视豁免（Micro-Perspective Waiver）**：当 `target ∈ [85, 95]`、脚本得分达硬底线 `>= target - 6`、确定性证据确认误差仅属 2D 微透视/描边偏移（`±6px` 轮廓匹配率恢复至 `>= 92.5%` 且真三维结构/内部核心色差稳定）、且独立盲审极优（`agentScore >= 94`、各分项 `>= 9`、无主缺陷、融合分 `>= target - 3`）时，自动予以微透视豁免达标，避免为迎合 2D 透视误差扭曲正确的三维结构。
- **过关条件**：`clay` 得分 `>= clayThreshold`（默认 `targetScore`）→ 自动锁定单件白模几何并进入 **`clay_assembly`（白模预拼接对位阶段）**（若节点关闭了白模拼接开关则直接进入 `coloring`）。

---

## 1.5 第二阶段：白模预拼接与防穿模对位（`clay_assembly` — 保持分件独立、严禁合并网格）
- **目的**：在耗费算力展开 UV 与上色之前，把全部已达标的独立白模在同一个 Blender 场景中按真实总高与参考三视图拼装对位，检查各部件比例、接口衔接与穿模/悬空问题。
- **整机复核**：同支路有已确认的 `balance_views` 时，将拼接结果按对应角度正交投影，对照整机蓝图复核整体轮廓、相对尺度、方位、间隙及 BOM `mountBase` 落位。
- **核心铁律（分件上色前提）**：
  1. **绝对禁止将多个部件布尔合并或 Join 为单一网格**！本阶段只校准每个部件的 `placements`（`position / rotation / scale`），或对个别部件接口做局部 BMesh 修形并仍作为**独立单件 `.fbx`** 导出。
  2. 写回命令：`node scripts/node-graph-cli.mjs register-clay-assembly register-clay-assembly.json "<active_project.mgem>"`。
  3. 确认后系统将保留所有已校准的拼接坐标，并将各部件分别推进至 **第三阶段：分件上色（`coloring`）**，互不遮挡地逐件独立上色！

---

## 2. 第三阶段：分件上色阶段（`coloring` — Compact UV & 3D Z-Buffer Delighted Albedo · `uv_coloring` 独立会话）
- **前提**：已锁定的达标白模几何（严禁破坏已达标的外轮廓）。
- **核心工艺**：
  1. 展开紧凑无重叠的 **`UV_LookDev`**（`smart_project(angle_limit=58°, island_margin=0.002)`）。
  2. 利用 `extract_part_color_palette` 从上游正交多视图提取主色板与分色边界。
  3. 通过 `node scripts/blender-ops-cli.mjs apply-uv-coloring "<active_project.mgem>" "<model_node_id>" "<directory>/work/uv_run" --output "<active_project.mgem>" --tex-size 1024` 执行 **逐纹素 3D Z-Buffer 遮挡检测 + 多视角双线性采样与法线加权反照率投射**，先填充内凹遮挡区，再生成无接缝溢出（6-pass 边缘扩张）的 `T_Albedo_<part>.png` 并绑定到 `Principled BSDF Base Color` 与 `.mgem`。
- **上色阶段打分（`vector_defect_scorer.py` coloring 模式）**：
  - 平光无阴影正交渲染，重点考核 **CIELAB 色差 `ΔE` (`Col%` 权重 48%) + 轮廓 `Sil%` + 分色边缘 `Edge%`**。
  - 若 `COLOR_DELTA_E` 黄区集中，校准对应材质槽 BaseColor 饱和度/明度或修正投射纹理边缘，直至 `score >= coloringThreshold` → 自动解锁 `material` 阶段！

---

## 3. 第三阶段：材质阶段（`material` — Stylized PBR + Dual-Scale Colored AO + Blender 5.2 Studio · `uv_coloring` 独立会话）
- **核心工艺**：
  1. 调用 `node scripts/blender-ops-cli.mjs apply-pbr-material "<active_project.mgem>" "<model_node_id>" "<directory>/work/mat_run" --output "<active_project.mgem>"` 构建风格化 PBR 材质树：
     - **双尺度有色 AO**：Tight Micro Contact (`0.09m`) × Broad Macro Sculptural (`0.48m`)，用有色阴影（冷紫/暖褐，严禁死黑）叠乘反照率；
     - **凹槽粗糙度抬升（Cavity Roughness Lift）**：缝隙更哑光、外露倒角更有金属/清漆高光；
     - **Bevel + Bump**：微倒角平滑反光边并串联微凹凸细节。用 `lookdev_pipeline.py --mode apply_material --auto_pbr_maps` 时按语义生成金属度、粗糙度与凹凸贴图，平坦区抑噪，自发光掩码进行连通域过滤。
  2. **Blender 5.2+ 兼容铁律**：
     - 只在 `bpy.app.version < (5, 0, 0)` 时设置 `use_nodes = True`；
     - 合成器必须使用 `scene.compositing_node_group` + `NodeGroupOutput`（严禁使用 5.2 已移除的 `CompositorNodeComposite`）；
     - `CompositorNodeGlare` 枚举使用 Title-Case（如 `"Bloom"`、`"High"`），渲染输出保持 `film_transparent = True`。
- **材质阶段 5D 打分（`Sil% / Edge% / Col% / Spec% / Bump%`）**：
  - 重点排查 `SPECULAR_REFLECTION_GAP`（调整 Metallic / Roughness / Coat Weight）与 `BUMP_OR_SEAM_DEFECT`，由 `scoring` 独立会话定量打分并记录审计摘要直至 `score >= materialThreshold` 达标封板！

---

多实例总装时实测父级承重面高度与旋转底环原点偏移，检查内壁穿插；重复实例各自复制独立 `Mesh` 数据块，防止 FBX 导出材质槽错配。

## 4. 软件内标准化分会话执行命令
```bash
# 1. [clay 会话] 执行 BMesh 脚本导出 FBX 并注册到节点，或检查白模拼接
node scripts/blender-ops-cli.mjs run-bmesh --script build_part.py --blend part.blend --out-fbx part.fbx --part-id "part_01" --clear
node scripts/node-graph-cli.mjs register-blender-stage blender_stage_config.json "<active_project.mgem>"
node scripts/blender-ops-cli.mjs clay-assembly-check "<active_project.mgem>" "<directory>/work/clay_check"

# 2. [uv_coloring 会话] 本机自动展开 UV_LookDev + 3D 投影上色 / Dual-Scale PBR
node scripts/blender-ops-cli.mjs apply-uv-coloring "<active_project.mgem>" "<model_node_id>" "<directory>/work/uv_run" --output "<active_project.mgem>" --tex-size 1024
node scripts/blender-ops-cli.mjs apply-pbr-material "<active_project.mgem>" "<model_node_id>" "<directory>/work/mat_run" --output "<active_project.mgem>"

# 3. [scoring 会话] 本地渲染打分 + 写回只读视觉审计结论（严禁在本会话篡改模型）
node scripts/node-graph-cli.mjs score-blender-node "<active_project.mgem>" "<scorer_node_id>" "<directory>/work/score_run" --output "<active_project.mgem>"
node scripts/blender-ops-cli.mjs write-scoring-audit "<active_project.mgem>" "<scorer_node_id>" "<directory>/work/audit.json" --output "<active_project.mgem>"
```
