---
name: morphogem-auto-split-bom
description: MorphoGem Stage 0 Auto Part-Split BOM Planning Skill — analyzes concept art into an occlusion-free Part BOM (`auto_split`) and automatically spawns confirmed downstream `part_design -> part_views -> blender_model -> model_scorer` chains.
---

# MorphoGem 自动拆件规划（Auto-Split BOM）规范

本技能用于驱动 MorphoGem 的 **`auto_split`（AI 自动拆件规划）** 节点。在升级后的「**先整机正交多视图 → 再 BOM 拆件**」管线中，若上游已接入并确认 `balance_views` 整机四/六视图，必须结合整机正交视图（尤其是 `top` 顶视与 `front/left/right/back`）和原画主立绘，科学拆解出结构独立、底座真实、适合程序化/细分建模的部件清单（BOM）。

## 1. 拆件铁律（严禁跨底座硬打包）
1. **按真实物理底座与装配边界拆件**：优先沿接缝、关节、护甲分片、屋顶平台、独立底座、武器挂载点切分。**绝对禁止**把位于不同屋顶/阶梯高度、或被其他主体隔开的孤立天线/炮台硬捆成一个 BOM 部件（会诱发下游生图脑补出一整块平铺假底座把孤立件焊死在一起！）。
2. **明确 `mountBase` 与空间定位框 (`sourceBbox` / `guideBboxes`)**：
   - `mountBase`：用精简中文/英文写出该部件真实贴合的基座面（例如「顶层指挥平台右后角方形石基座」或「胸甲左侧肩轴插槽」），告诫下游禁止虚构额外底座。
   - `sourceBbox`：`[x0, y0, x1, y1]`（`0~1` 归一化坐标），供 `export-inputs` 自动生成原图红框定位与 2x~4x 局部高清放大裁剪图。
   - `guideBboxes`：整机正交图上的定位框（如 `{"front": [...], "top": [...]}`），供 `split` 与结构审计三联板锁死拓扑坐标。
3. **明确标记 `surfaceType`、`symmetryX` 与成对镜像 `mirrorOf`**：
   - `hard_surface`：机械结构、武器、护甲、载具外壳、通讯塔、炮塔、雷达天线（默认推荐 **`front + left/right + top + iso` 四视图/2×2 联动图纸**，仅在背面有显著独立结构时补 `back`，**默认不生成 2D `bottom` 底视图**，底面改由 Blender 3D `underside` 斜视渲染验收）。
   - `organic`：头雕、发束、柔体布料、羽翼或生物肌肉体量。
   - `general`：软硬混合部件（如武装服饰躯干）。
   - **成对对称实例化 (`mirrorOf`) 与公制尺寸锚定 (`dimensions` / `placement`)**：在 Blender Agent 拆件清单中，推荐在顶层给出整机 `"dimensions": [W, D, H]`（米，`units: "m"`）并在各部件标注局部 `"dimensions": [w, d, h]`（或最大边 `"size"`）与装配落位 `"placement": {"position": [x, y, z]}`，驱动下游 `agent_metric_rulers.py` 生成跨部件尺度严格对齐的公制坐标标尺与 21 层截面表；对于左右完全镜像对称的独立分件（如左/右电磁炮台、左/右城墙堡垒、左/右肩甲），将主侧设为母件建模上色，另一侧声明 `"mirrorOf": "<主侧partId>"` 与 `"mirrorAxis": "x"`，主机自动完成精准几何+法线+UV 镜像实例化与双轨评分继承。
4. **合理控制拆件粒度 (`1 ~ maxParts`)**：复杂建筑/机甲通常 6~12 个物理独立单元即可，宁可把不同底座的小炮台/天线拆开，也不要跨越不共面主体强行并件。

5. **重复与对称挂件**：同型挂件只设计一个母件，在 `splitHint` 中注明总装多实例复用。需要单独落位的对称节点用 `mirrorOf` 引用母件，不独立重绘。
6. **内外层级物理隔离**：嵌套件各自独立成件，在 `splitHint` 中明确需要剥离的遮挡层与需要补全的交接内壁。

## 2. 注册 BOM 并自动派生下游节点链
生成 BOM 后，写出 `auto_split_config.json`：

```json
{
  "input": "<active_project.mgem>",
  "nodes": [
    {
      "nodeId": "<auto_split_node_id>",
      "summaryNote": "对照整机六视图共拆分为 6 个独立物理组件（严格按真实底座切分，不跨平台并件）",
      "autoSpawn": true,
      "bomParts": [
        {
          "partId": "comm_truss_tower",
          "partName": "后方桁架通讯塔",
          "surfaceType": "hard_surface",
          "symmetryX": true,
          "viewCount": 6,
          "mountBase": "塔顶后侧中央偏左小型正方形基座",
          "sourceBbox": [0.58, 0.05, 0.72, 0.25],
          "guideBboxes": {
            "front": [0.42, 0.04, 0.56, 0.24],
            "top": [0.42, 0.14, 0.56, 0.28]
          },
          "splitHint": "仅拆出该独立桁架通讯塔与其自带小方座，绝不粘连右侧独立卫星锅天线"
        }
      ]
    }
  ]
}
```

然后执行 BOM 注册命令（软件内 `split` 独立会话结束后画布将自动热刷新并解锁）：
```bash
node scripts/node-graph-cli.mjs register-auto-split auto_split_config.json "<active_project.mgem>"
```

执行后，MorphoGem 会自动把 BOM 部件同步成右侧连好线的 **`part_design（双参考拆件 + 结构打分审计 + 人工定稿确认） → part_views → blender_model → model_scorer → clay_assembly → assembly_export`** 节点链。
