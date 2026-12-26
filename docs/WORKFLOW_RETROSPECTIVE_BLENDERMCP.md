# MorphoGem × Auto_AI_Model 复杂硬表面多部件全流程实战复盘与加固说明

> 本文记录了极地冰晶重装要塞（12 部件、18 实例）的历史排错过程。当前操作步骤见[用户教程](TUTORIAL.zh-CN.md)和 [Blender Agent 指南](BLENDER_AGENT.zh-CN.md)。

---

## 一、全流程实战暴露的核心问题汇总

### 1. Stage 0 / Stage 1：BOM 拆件与内外层部件边界粘连
- **现象**：包含内外嵌套结构的建筑/场景（如中央核心指挥塔楼与正面外墙闸门堡垒）在初始拆件阶段容易将外墙门洞误并入内层建筑底部；同时对称或四角复用的同类武器挂件若未在 BOM 明确说明单母件复用，容易引发重复拆件与风格漂移。
- **改进方向**：在 `morphogem-auto-split-bom` 与 `morphogem-part-split-refine` 中明确「内外物理层级隔离」与「重复对称挂件单母件拆解 + 总装多实例复用」约束。

### 2. Stage 1：AI 生成参考网格拓扑缺陷与硬表面凹凸不平
- **现象**：依赖纯 2D 转 3D 黑盒体素重建的网格虽能贴合大轮廓，但极易产生波浪形表面凹凸、低模锐边折痕伪影以及非流形边（Non-Manifold Edges）；而纯手工参数化拼装在复杂机械细节轮廓上又较难一轮贴合视图。
- **工程对策**：采用**结构锚定 + 干净四边面重建 + Subdivision / Weighted Normal + 零非流形边（`nm=0`）检查**的混合硬表面范式，避免体素凹凸污染后续 UV 与法线烘焙。

### 3. 打分体系过拟合与 Stage 3 `material` 阶段光影-平图结构性失配
- **现象**：旧版 `vector_defect_scorer.py` 在 Stage 3（`material`）直接用受光强烈的 Cycles / AgX 摄影棚 3D 渲染与无方向性硬投影的 2D 概念平涂图逐像素计算全通道 CIELAB `ΔE`。高光提亮与暗部背阴直接触发大面积 L* 通道色差扣分，导致实际视觉已高度还原 PBR 质感的多部件总分停留在 `66%–73%`，若机械卡死在 95% 阈值会导致闭环无法晋级。
- **工程对策**：
  - 在代码层面为 `stage_mode == "material"` 引入**光照对比度归一化（`5%–95%` 亮度分位映射 + 降低亮度权重至 `0.35`，聚焦 `a*/b*` 色度保真度）**，同时完整保留严格全通道 `delta_e` 用于 Stage 2 平光 `coloring` 校验与真偏色拦截；
  - 在工作流规范层面强调「客观分数 + 诊断看板 + 人工视觉复核」结合，不盲从单一极高静态阈值。

### 4. Stage 2：`lookdev_pipeline.py` 运行期缺乏 `PIL` / `cv2` 及面心单色投射瑕疵
- **现象**：
  1. 本机绿色解压版 Blender 5.2 内置 Python（如 Python 3.13）仅内置 `numpy`，**既没有 `cv2` 也没有 `PIL`**。上游 `lookdev_pipeline.py` 在 `project_multiview_albedo_texture` 中直接 `from PIL import Image, ImageDraw`，导致 `--mode apply_coloring` 在标准 Blender 环境中直接触发 `ModuleNotFoundError` 崩溃；
  2. 原投射逻辑仅以每多边形中心 `poly.center` 采样单一像素并整面填色，导致大面四边面与斜坡装甲出现明显的块状单色马赛克，且完全被六视图遮挡的凹槽容易残留默认灰块。
- **工程对策**：
  - 新增纯 `numpy` + `bpy.data.images` 原生图元 I/O（系统 Python 优先用 `PIL`，无 `PIL` 时无缝走 Blender 内部图像 API），彻底移除 Blender 内部脚本对 `PIL` 与 `cv2` 的硬依赖；
  - 将 `project_multiview_albedo_texture` 升级为**三角形 UV 包围盒逐纹素重心坐标插值 + 双线性视角采样 + BVH 可见性探测 + 凹槽先填色后接缝外扩**。

### 5. Stage 3：统一标量 PBR 缺乏材质分化、暗槽自发光误判与 Blender 5.2 API 弃用警告
- **现象**：
  1. 仅用单一 `metallic_default / roughness_default` 标量无法同时表现冷钢装甲、深色枪铁、警示漆面、积雪霜冻与青蓝灯带；
  2. 基于固定 HSV 阈值的自发光提取在无发光炮塔、暗部天蓝色反射槽区域容易误标出大块伪高亮面积；
  3. Blender 5.2 对 `mat.use_nodes = True` 与 `world.use_nodes = True` 持续输出 `DeprecationWarning`（将在 Blender 6.0 移除）。
- **工程对策**：
  - 新增 `atomic_blender_mcp/pbr_map_generator.py`（提供 `synthesize_pbr_maps_from_albedo`），按语义拆分 `T_Metallic`、`T_Roughness`、`T_Bump`（含低对比噪点死区）与 `T_Emissive`（内置 8-连通域宽高与面积过滤，精准剔除大块环境反射伪影）；
  - 全链路改用兼容 Blender 4.x / 5.2+ 的 `_enable_nodes` 与 `getattr(..., "node_tree", None)` 检查。

### 6. 预览缓存键、打分 `.fbm` 纹理挂载、中文路径 I/O 与合体导出脚本缺陷
- **现象**：
  1. `server/server-blender.mjs` 的 `generatePreviewGlbFromBuffer` 仅以 FBX 的 `sha256` 命名缓存 `.glb`，更换/更新外部 PBR 贴图后仍会错误命中旧白模预览缓存；
  2. `scripts/node-graph-cli.mjs` 的 `runScoreBlenderNode` 未同步创建 `<fbx_stem>.fbm` 贴图目录，部分 FBX 导入场景仅按 `.fbm` 相对路径查找贴图时易丢失材质；
  3. Windows 含中文工程目录（如中文角色名路径）下调用 OpenCV `cv2.imread`/`cv2.imwrite` 会静默失败并返回 `None`；
  4. `scripts/export-node-graph.py` 存在目标贴图已存在时自拷自抛 `shutil.SameFileError` 的漏洞，且 `placements` 仅支持单实例与单标量缩放。
- **工程对策**：
  - 导出 `computePreviewCacheKey(sha256, resources)` 并纳入排序后的贴图内容哈希（无贴图时保持原键向后兼容）；
  - 打分暂存同步填充 `<fbx_stem>.fbm`；
  - Python 管线文件读写全面改用 `PIL` 或 `bpy.data.images`；
  - 修复 `export-node-graph.py` 同路径拷贝判断，支持 `[sx, sy, sz]` 三轴缩放与可选多实例数组，且每个实例复制独立网格数据块，彻底消除 FBX 导出多用户材质槽索引警告。

### 7. 多实例总装对位：承重面探测、底环偏心与测试环境隔离
- **现象**：多部件总装时仅依赖包围盒中心对齐会导致顶平台前后偏心或炮台底环悬空/偏位；外围有机装饰（冰晶簇）需要按内庭/门洞边界安全约束以防穿模；同时节点自动化测试在安装有 Blender 的机器上会因 128B 占位 FBX 触发真实 Blender 报错而误红。
- **工程对策**：
  - 在技能规范中沉淀「局部承重平台高度探测 + 底环中心偏心补偿 + 包络防穿插」总装方法论；
  - 在 `test/blender-mcp-pipeline.test.mjs` 中为 CLI 子进程隔离 `MORPHOGEM_SETTINGS_FILE` 与 `BLENDER` 环境变量并补充全链路回归单测。

---

## 二、本 PR 修改清单与验证覆盖

| 模块/文件 | 核心改动 | 对应验证 |
| :--- | :--- | :--- |
| `atomic_blender_mcp/pbr_map_generator.py`（新增） | 纯 NumPy + PIL/Blender 无 `cv2` 依赖的图像 I/O 与语义 PBR 四/五通道贴图生成 + 自发光大块伪影连通域过滤 | `test/python/test_blender_scorer.py` 单测通过 |
| `atomic_blender_mcp/lookdev_pipeline.py` | 零 `PIL`/`cv2` 逐纹素重心多视图投影、凹槽先填色后外扩、`apply_dual_scale_stylized_pbr` 自动贴图绑定、Blender 5.2 `_enable_nodes` | `test_headless_blender_asymmetric_left_right_render_and_coloring` + 无头 Material 冒烟通过 |
| `atomic_blender_mcp/vector_defect_scorer.py` | Stage 3 `material` 模式 `5%-95%` 亮度对比度归一化 + 色度感知 `ΔE`（保持 `coloring` 严格校色不变） | 新增光影容错 vs 偏色拦截单测通过 |
| `atomic_blender_mcp/blender_atomic_ops.py` | 兼容 Blender 5.2+ 的 `node_tree` / `use_nodes` 安全检查 | `py_compile` + 单测通过 |
| `server/server-blender.mjs` | 新增并导出 `computePreviewCacheKey(sha256, resources)` 防止换贴图命中旧预览缓存 | `test/blender-mcp-pipeline.test.mjs` 新增单测通过 |
| `scripts/node-graph-cli.mjs` | `runScoreBlenderNode` 同步生成 `<fbx_stem>.fbm` 贴图目录 | `test/blender-mcp-pipeline.test.mjs` 通过 |
| `scripts/export-node-graph.py` | 修复 `SameFileError`、支持三轴缩放与多实例独立网格导出、兼容 Blender 5.2 节点 API | `py_compile` 通过 |
| `skills/`（3 份规范）& `test/` / `scripts/` | 沉淀全流程经验至规范文档，隔离测试环境变量并补齐中文路径/PBR/缓存单测 | `npm test` + `unittest` 全绿 |

---

## 三、后续建议路线图
1. 在画布前端总装节点中逐步开放多实例变换编辑 UI（对应 `placements[nodeId].instances`）；
2. 在工程管理器或节点右键菜单提供「自动备份 `.mgem` 快照」入口，降低大规模批量写入风险；
3. 为复杂硬表面多部件场景引入标准承重面锚点元数据，进一步减少总装人工微调轮数。
