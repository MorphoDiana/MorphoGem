# MorphoGem 2.5D / Live2D Rig Contract（v1.0，完全兼容 Kinetic2D）

本契约定义了 MorphoGem 2.5D/Live2D 节点管线与实时变形引擎所消费的标准化数据结构：`rig.json`、`head_morph.json`、`manifest.json`，以及向 `.mgem` 工程写回时的 `register-live2d.json` 配置格式。

> 所有空间坐标一律采用 **canonical canvas 像素坐标**（原点在画布左上角，X 向右，Y 向下），与 `base_neutral.png` 及 `rig.json.canvas` 保持 1:1 像素一致。

---

## 1. `rig.json`

```ts
interface RigDocument {
  version: "1.0";
  characterId: string;                 // 小写 kebab-case，与角色目录名一致
  name: string;                        // 角色显示名称
  subtitle?: string;
  canvas: { width: number; height: number };
  bones: RigBone[];
  layers: RigLayer[];
  parameters: RigParameter[];
  physics: PhysicsRule[];
  expressions: ExpressionPreset[];
  motions: MotionClip[];

  // ---- 可选扩展字段 ----
  variantToggle?: RigVariantToggle;    // A/B 或多姿态切换开关
  quickActionIds?: string[];           // 快捷动作按钮（motion/expression id）
  parameterGroups?: string[];          // 参数面板分组顺序
  creator?: string;
  archetype?: string;                  // 形态原型标签
  multiViewHead?: string;              // 相对路径，例 "multiview/head_morph.json"
  lighting?: RigLightingAssets;
  backdropImage?: string;              // 相对路径，例 "backdrop/scene.png"
}
```

### 1.1 Bones（骨骼树）

```ts
interface RigBone {
  id: string;                          // snake_case，全局唯一
  name: string;
  parentId: string | null;             // 必须且仅允许 1 个 root（parentId: null），严禁成环
  pivot: { x: number; y: number };     // canonical 坐标；关节旋转/缩放中心
  bindings: ParameterBinding[];        // 作用于当前骨骼及全部子孙节点
}
```

### 1.2 Layers（图层与网格）

```ts
interface RigLayer {
  id: string;                          // snake_case，全局唯一，对应 layers/<id>.png
  cubismId: string;                    // 唯一 ASCII 标识，字母开头，例 "ArtMeshFace"
  name: string;
  group: string;                       // Cubism PSD 分组文件夹，例 "Face"、"Eyes_L"、"Body"
  src: string;                         // 相对路径："layers/<id>.png"
  zIndex: number;                      // 从底到顶的绘制次序（建议以 10 为步长）
  depth: number;                       // -1.0..+1.0 视差深度（负值在后，正值在前）
  bbox: { x: number; y: number; width: number; height: number }; // 严格等于 PNG 紧裁尺寸与画布偏移
  pivot: { x: number; y: number };     // 局部变形中心
  boneId: string;                      // 所属骨骼 id
  clipTo?: string;                     // Alpha 裁切遮罩目标图层 id（目标 zIndex 必须更小）
  meshGrid: [number, number];          // 网格划分 [cols, rows]
  defaultVisible: boolean;
  defaultOpacity?: number;             // 0..1，默认 1.0
  blendMode?: "normal" | "multiply" | "screen";
  stanceGroup?: "always" | "relaxed" | "guard";
  bindings: ParameterBinding[];
}
```

`stanceGroup` 槽位语义：
- `"always"`（默认）：所有姿态都可见；
- `"relaxed"`：姿态 A（默认姿态）专属层；
- `"guard"`：姿态 B（`variantToggle` 激活时）专属层（声明 `"guard"` 时必须同时声明 `rig.variantToggle`）。

### 1.3 Parameters & Bindings（参数与驱动绑定）

```ts
interface RigParameter {
  id: string;                          // 优先标准 Cubism ID（ParamAngleX 等），自定义用 Param+PascalCase
  name: string;
  group: "Head" | "Eyes" | "Brows" | "Mouth" | "Body" | "Combat" | "Action" | "Physics";
  min: number;
  max: number;
  default: number;                     // 必须满足 min <= default <= max
  step?: number;
}

interface ParameterBinding {
  param: string;                       // 已声明的参数 id
  property:
    | "tx" | "ty" | "rotation" | "scaleX" | "scaleY" | "opacity"
    | "skewX" | "skewY" | "perspectiveX" | "perspectiveY"
    | "breatheExpand" | "swayBottom" | "squashY" | "arcBend";
  inputRange: [number, number];
  outputRange: [number, number];
  easing?: "linear" | "smooth" | "easeIn" | "easeOut";
}
```

| `property` | 单位与语义 | 典型用途 |
|---|---|---|
| `tx` / `ty` | canonical 像素叠加偏移 | 眼球注视、呼吸起伏、转头微移 |
| `rotation` | 角度（度），绕 owner `pivot` 旋转 | 歪头、抬臂、尾巴/耳朵摆动 |
| `scaleX` / `scaleY` | 乘法缩放因子（中性值 1） | 张嘴拉伸、团子体积守恒挤压 |
| `opacity` | 0..1 乘法不透明度 | 闭眼/睁眼切换、AEIOU 口型、腮红/特效符号 |
| `skewX` / `skewY` | `|v| > 1` 视为度，否则为剪切系数 | 躯干侧倾、透视错切 |
| `perspectiveX` / `perspectiveY` | 归一化转向（1.0 ≈ 30°） | 2.5D 圆柱投影 + 视差位移 |
| `breatheExpand` | 0..1 呼吸膨胀量 | 胸廓/身体中段自然起伏 |
| `swayBottom` | 底部横向摆动（`±1.5` 内按高度归一化） | 头发、飘带、裙摆、尾尖物理 |
| `squashY` | 0..1 向 `pivot` 纵向压扁 | 眨眼、团子着地压缩 |
| `arcBend` | 抛物线弯曲像素（正值两端上翘） | 微笑/撇嘴、挑眉/皱眉 |

### 1.4 Physics / Expressions / Motions / VariantToggle / Lighting

- **`PhysicsRule`**：`{ id, name, inputParams: [{ param, weight }], outputParam, stiffness, damping, scale, min, max }`。严禁出现物理反馈环（任何 `inputParams` 不得引用另一条物理规则的 `outputParam`）。
- **`ExpressionPreset`**：`{ id, name, hotkey?, description?, params: Record<string, number> }`。
- **`MotionClip`**：`{ id, name, duration, loop, category, keyframes: [{ time, params, easing? }] }`。
  - 至少包含 1 个 `loop: true` 且 `category: "idle"` 的待机循环；
  - 所有 `loop: true` 动作的首尾关键帧 `params` 键集合与数值必须严格相等，防止循环跳帧。
- **`RigLightingAssets`**：
  - `normalMap`: `"lighting/normal_map.png"`（canvas 尺寸，单位化 OpenGL 切线空间法线，轮廓外严格为 `(128, 128, 255)`）；
  - `specularMask`: `"lighting/specular_mask.png"`（R=光泽，G=湿润/特效高光，B=法线曲率轮廓光）；
  - `depthMapBase` / `depthMapGuard`: `"lighting/depth_base.png"`（白近黑远，轮廓外严格为 0）。

---

## 2. `multiview/head_morph.json`（多视角光流形变包）

由 `scripts/live2d/build_morph.py` 自动生成（支持 AI 多视角图与 MorphoGem 3D 视口渲染快照）：

```ts
interface HeadMorphBundle {
  version: "1.0";
  boneId: string;                      // 承载形变的骨骼（通常为 "head" 或 "body"）
  bbox: { x: number; y: number; width: number; height: number };
  meshGrid: [number, number];          // [cols, rows]，默认 [22, 26]
  frontSrc: string;                    // "multiview/head_front.png"
  views: Partial<Record<
    "left" | "right" | "up" | "down" | "up_left" | "up_right" | "down_left" | "down_right",
    { src: string; fwdFlow: number[]; revFlow: number[] }
  >>;
  bakedLayers: string[];               // 已烘焙进多视角图的图层（形变激活时自动隐藏）
  overlayLayers: string[];             // 保持实时绘制并跟随形变位移的图层（眼、眉、嘴）
}
```

- `fwdFlow` / `revFlow` 长度必须严格等于 `(cols + 1) * (rows + 1) * 2`，按行优先存储 `[dx0, dy0, dx1, dy1, ...]`（局部 bbox 像素位移）。
- `bakedLayers` 与 `overlayLayers` 严禁重叠，且所有 id 必须在 `rig.json.layers` 中存在。

---

## 3. `manifest.json`（由 `audit_rig.py` 自动生成）

`python scripts/live2d/audit_rig.py --character-dir <dir> --strict --json` 依次执行 11 项等权审计（总分 `0..100`）：

| # | Check ID | 判定标准 |
|---|---|---|
| 1 | `canvas_alignment` | 所有图层 PNG 尺寸与 `bbox` 像素一致，且位于画布内（20px 容差） |
| 2 | `rgba_alpha` | 所有图层均为 8-bit 直通 RGBA PNG |
| 3 | `cubism_naming` | `cubismId` 唯一、ASCII、字母开头；分组数 `>= --min-groups`（默认 3） |
| 4 | `rig_structure` | ID 唯一、单一 root、无环、所有骨骼/参数/物理/表情/动作/切换引用有效 |
| 5 | `clip_masks` | `clipTo` 目标存在、非自身、且 `zIndex` 小于被裁切层 |
| 6 | `edge_decontamination` | 非白色图层半透明边缘亮白占比均值 `< 12%` 且单层最差 `< 35%` |
| 7 | `cavity_cleanup` | 非白色图层内部无大面积纯白封闭空腔 |
| 8 | `seamless_composite` | 默认可见层叠合相对 `base_neutral` 缺口 `< 0.5%`、MAE `< 14` |
| 9 | `motion_coverage` | `>= 1` 个循环 `idle`、`>= 1` 个 `expression`、所有循环首尾一致 |
| 10 | `optional_assets` | `multiViewHead`、`lighting`、`backdropImage` 引用文件齐全且维度合法 |
| 11 | `psd_integrity` | `export/<characterId>-cubism.psd` 图层数与画布尺寸与 `rig.json` 严格一致 |

---

## 4. MorphoGem `.mgem` 写回注册配置 (`register-live2d.json`)

完成 `audit_rig.py --strict`（目标 100/100）后，编写 `<directory>/work/register-live2d.json` 并调用 `node scripts/node-graph-cli.mjs register-live2d` 将产出的 `layers/`、`rig.json`、`multiview/`、`lighting/`、`manifest.json` 无损写入 `.mgem` 工程中的 `live2d_layers` 与 `live2d_rig` 节点：

```json
{
  "input": "../project.mgem",
  "layersNodeId": "<live2d_layers nodeId>",
  "rigNodeId": "<live2d_rig nodeId>",
  "characterDir": "./live2d/<characterId>"
}
```

> `register-live2d` 会自动扫描 `<characterDir>` 下的 `generated/base_neutral.png`、`layers/*.png`、`rig.json`、`manifest.json`、`generated/align_report.json`、`multiview/head_morph.json` + `multiview/*.png`、`lighting/*.png` + `lighting/lighting.json`，并按内容寻址写回 `.mgem`。
