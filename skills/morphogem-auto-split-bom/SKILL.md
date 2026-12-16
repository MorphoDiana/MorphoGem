---
name: morphogem-auto-split-bom
description: MorphoGem Stage 0 Auto Part-Split BOM Planning Skill — analyzes concept art into an occlusion-free Part BOM (`auto_split`) and automatically spawns confirmed downstream `part_design -> part_views -> blender_model -> model_scorer` chains.
---

# MorphoGem 自动拆件规划（Auto-Split BOM）规范

本技能用于驱动 MorphoGem 的 **`auto_split`（AI 自动拆件规划）** 节点，在进入单件设计细化与 BlenderMCP 三阶建模之前，先把复杂原画科学拆解为结构独立、边界清晰、适合程序化/细分建模的部件清单（BOM）。

## 1. 拆件原则（硬表面优先与无粘连边界）
1. **按真实物理装配体拆件**：优先沿接缝、关节、护甲分片、武器挂载点、独立机械模组切分，禁止把紧贴在一起的不同材质刚体强行混成一个整体。
2. **明确标记 `surfaceType`**：
   - `hard_surface`：机械结构、武器、护甲、载具外壳、盾牌、机械翼、发冠/金属配饰（默认推荐 **6 视图** + `procedural_bmesh` / `subd_hard_surface` 建模）。
   - `organic`：头雕、发束、柔体布料、羽翼或生物肌肉体量。
   - `general`：软硬混合部件（如武装服饰躯干）。
3. **识别左右对称性 (`symmetryX`)**：对于左右镜像对称的部件（胸甲、双翼、机翼、头盔、对称刀剑护手），将 `symmetryX` 设为 `true`，供后续 BlenderMCP 开启 X 轴对称建模。
4. **控制拆件数量在 `maxParts` 以内**：通常 2~6 个核心独立部件即可兼顾装配精度与迭代速度，避免把零碎小螺丝拆成几十个孤立节点。
5. **重复与对称挂件单母件拆解**：对于左右成对或四角部署的同型挂件（如炮塔、导弹巢、对称机炮与翼片），BOM 中只需定义 **1 个母件节点** 并在 `splitHint` 注明「单组母件拆解、总装多实例镜像复用」，切勿重复拆出多个完全相同的节点造成造型漂移与算力浪费。
6. **内外层级物理隔离**：当整体存在嵌套包络关系（如外围围墙、前侧门楼、内部主体塔楼、外部冰晶/地台）时，各自独立成件并在 `splitHint` 中明确声明需要剥离的遮挡层与需要补全的交接内壁。

## 2. 注册 BOM 并自动派生下游节点链
生成 BOM 后，写出 `auto_split_config.json`：

```json
{
  "input": "<active_project.mgem>",
  "nodes": [
    {
      "nodeId": "<auto_split_node_id>",
      "summaryNote": "全图共拆分为 3 个独立组件：主武器（硬表面6视图）、肩甲护盾（硬表面对称6视图）、服饰主体（4视图）",
      "autoSpawn": true,
      "bomParts": [
        {
          "partId": "weapon_blade",
          "partName": "主武器长剑",
          "surfaceType": "hard_surface",
          "symmetryX": true,
          "viewCount": 6,
          "splitHint": "剥离手部与衣袖遮挡，垂直居中展示完整剑身、护手倒角与握柄结构"
        }
      ]
    }
  ]
}
```

然后执行注册命令与会话完成回传：
```bash
node scripts/node-graph-cli.mjs register-auto-split auto_split_config.json "<active_project.mgem>"
node scripts/mgem-session.mjs complete <origin> <request_id>
```

执行后，MorphoGem 会自动把 BOM 部件同步成右侧连好线的 **`part_design（需用户确认定稿） → part_views → blender_model → model_scorer → assembly_export`** 节点链，用户可在画布中增删改部件后继续进入下一阶段。
