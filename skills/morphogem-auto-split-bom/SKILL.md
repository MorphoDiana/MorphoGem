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
3. **明确标记 `surfaceType` 与 `symmetryX`**：
   - `hard_surface`：机械结构、武器、护甲、载具外壳、通讯塔、炮塔、雷达天线（默认推荐 **6 视图** + `procedural_bmesh` / `subd_hard_surface`）。
   - `organic`：头雕、发束、柔体布料、羽翼或生物肌肉体量。
   - `general`：软硬混合部件（如武装服饰躯干）。
4. **合理控制拆件粒度 (`1 ~ maxParts`)**：复杂建筑/机甲通常 6~12 个物理独立单元即可，宁可把不同底座的小炮台/天线拆开，也不要跨越不共面主体强行并件。

## 2. 建分支前核对完整性
- 逐视图从原画与已确认的整机蓝图独立盘点主体、两端外轮廓、背面、悬挂件和连接件，再逐项对照 BOM。`partId` 仅用英文字母、数字、`_`、`-`，规范化后仍须唯一；`partName` 不得为空。相同名称、同一安装位、所有共有投影几乎重合的条目按重复件处理。
- 前后遮挡、分层护甲和左右对称件可投影重叠。用真实的 `mountBase` 与能区分装配深度的另一视图说明区别。若提示投影断层，检查是否漏掉轴、支架或主体；确有空隙时不要补造零件。旧项目缺定位框只表示空间覆盖未知，不代表已验证完整。
- 可在每个节点的 `bomParts` 同级提供 `coverageEvidence`。**先看图取点，再核框**：在可见实体内部选取归一化 `[x,y]`（左上为原点），尤其覆盖细小附件和疑似漏拆区；禁止取背景、从 BOM 框反推点或放大框骗过检查。原画用 `source`，整机蓝图按 `guide` 下各视图分别取点；无证据的视图省略，不传空列表。每个点必须落入对应图至少一个部件框内，否则回查漏件或错误坐标，修正后再注册。抽样覆盖不能证明精确轮廓或三维无碰撞。

## 3. 注册 BOM 并自动派生下游节点链
生成 BOM 后，写出 `auto_split_config.json`（下例仅节选一件及相关锚点，实际须填入全量清单）：

```json
{
  "input": "<active_project.mgem>",
  "nodes": [
    {
      "nodeId": "<auto_split_node_id>",
      "summaryNote": "对照整机六视图共拆分为 6 个独立物理组件（严格按真实底座切分，不跨平台并件）",
      "autoSpawn": true,
      "coverageEvidence": {
        "source": {"visiblePoints": [[0.65, 0.11]]},
        "guide": {
          "front": {"visiblePoints": [[0.48, 0.13]]},
          "top": {"visiblePoints": [[0.49, 0.20]]}
        }
      },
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
