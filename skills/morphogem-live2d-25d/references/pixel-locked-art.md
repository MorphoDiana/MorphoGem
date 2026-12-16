# 像素锁定多轮出图与锚区校验指南 (Pixel-Locked Multi-Pass Art Synthesis)

本指南用于 MorphoGem 2.5D/Live2D 拆层与表情/口型/转头素材合成。核心原则：**只生成一次构图（Canonical Master），后续全部底层与变体均以 Master 为输入做局部像素锁定编辑**，使全部图片天然共享同一像素网格，免去手工对齐。

---

## 0. 全局硬规则

| 规则 | 原因 |
|---|---|
| 所有原图与变体必须**完全同分辨率**（等于 `rig.json.canvas`） | `slice_layers.py` 直接按 canonical 坐标裁切 `bbox` |
| **纯白 `#FFFFFF` 背景**、无地面投影、无渐变、无噪点纹理 | 保证四边泛洪抠图与反混合去白边（`decontaminate_white`）精准无误 |
| **360° 均匀平光**（与 `morphogem-albedo-shading` 一致） | 实时打光交由 `lighting/normal_map.png` 驱动，避免烘焙单侧强阴影 |
| **轮廓线清晰闭合**，无发光雾边、无景深模糊 | 防止柔边在去白边后产生半透明灰边 |
| 每次编辑**只改动一个明确区域**，其余像素声明 `pixel-identical` | 防止图像编辑模型重绘整图导致整体漂移 |
| **无损 PNG 输出** | JPEG 压缩块会引入 1~2 级 MAE 噪声，压缩 `align_check.py` 容错余量 |

---

## 1. Pass 1 · Canonical Master（无遮挡标准母版 `generated/base_neutral.png`）

通用英文提示词骨架（模型遵循度最高）：

```text
Full-body character illustration of <character summary, palette, key accessories>.
Canonical Live2D rigging master sheet: front-facing, neutral relaxed expression,
eyes open looking directly at the viewer, mouth gently closed.
Pose: <archetype pose>, every movable part clearly separated from the torso with clean visible gaps,
no hand/hair/accessory overlapping the eyes or mouth.
Pure flat white #FFFFFF background, no ground shadow, no gradient, no text, no watermark.
Even flat studio ambient lighting, crisp closed outlines, consistent line weight.
Entire character inside the frame with at least 6% empty margin on all four sides.
Exact canvas <W>x<H>, centered.
```

形态专属姿势要点：
- **humanoid / chibi**：A-Pose，双臂离开身体 20°~30°，手指自然微张（严禁握拳或手指围成死白闭环），双腿微分。
- **mascot-blob**：正面居中、左右对称，短小手足/耳朵/头顶叶子与身体留出空隙。
- **quadruped**：正侧或 3/4 侧，四条腿清晰分离不叠压，尾巴向外舒展。
- **mecha**：正面，关节缝清晰可见，背包/武器/天线不遮挡躯干与护目镜。
- **floating-object**：主体居中，光环/浮游件与本体间保留清晰透明间隙。

---

## 2. Pass 2 · Occluded Underlayers（被遮挡底层补全）

运动时会暴露出的区域必须提前补画，且补全边界需**超出原遮挡区 15~30px**，为 4px bleed 与网格变形留足余量：

```text
Edit the input image. Remove <occluding part> completely and paint the <occluded surface> underneath it,
continuing its exact shape, colors, flat shading, and outline naturally.
Keep EVERY other pixel strictly identical to the input: same canvas size, same position, same pose,
same colors, same line art, same pure white #FFFFFF background. Do not move, resize, or restyle anything else.
```

常用底层清单：
- `underlayer_face_clean.png`：去刘海 → 补全额头与完整眉毛。
- `underlayer_eye_sclera.png`：去虹膜瞳孔 → 补全干净眼白（供虹膜 `clipTo` 裁切）。
- `underlayer_mouth_cavity.png`：去闭合嘴唇 → 补全口腔内壁/牙齿/舌头。
- `underlayer_body_core.png`：去头颈与前景手臂 → 补全圆润肩窝与胸口衣领。
- `underlayer_tail_root.png`：去尾巴/披风 → 补全臀部或背部衣物。

---

## 3. Pass 3 & 4 · 表情变体与 AEIOU 口型

```text
Edit the input image. Change ONLY the facial expression to "<expression>": <eyes>, <brows>, <mouth>,
<optional blush/symbol>. Keep the head silhouette, hair, body, pose, line art, colors, and pure white
#FFFFFF background pixel-identical to the input. Exact same canvas size.
```

- **必备基础变体**：`variant_eyes_closed.png`（自然闭合弧线）、`variant_eyes_squint.png`（开心/眯眼）。
- **AEIOU 口型（`viseme_a/e/i/o/u.png`）**：仅改嘴部区域；宠物/团子可精简为 `closed / half / open`。
- **招牌动作 B 姿态**（仅限网格无法变形的换手势/展开翅膀/召唤道具）：归入 `stanceGroup: "guard"` + `variantToggle`。

---

## 4. Pass 5 (可选) · 多视角转头/转身（AI 编辑或 MorphoGem 3D 视口采集）

MorphoGem 同时支持两种多视角来源，均由 `scripts/live2d/build_morph.py` 统一构建 `multiview/head_morph.json`：

1. **AI 局部编辑多视角**：以 `base_neutral.png` 为底图，仅转动头部 `15°~25°`（切忌转角过大导致光流失配），生成 `view_left` / `view_right` / `view_up` / `view_down`（以及 4 个对角视角），并在 `multiview/landmarks.json` 中标注同顺序关键点（双眼中点、眼角、鼻尖、嘴角、下巴、左右脸颊轮廓、头顶）。
2. **MorphoGem 3D 视口多视角渲染**：如果工程已有上游 Tripo 3D 网格，可直接从 MorphoGem 3D 视口以正交/弱透视相机渲染 `front` + `left / right / up / down` 透明 RGBA 快照，直接传入：
   ```bash
   python "<MorphoGemRoot>/scripts/live2d/build_morph.py" \
     --character-dir "<charDir>" --bbox auto \
     --front "<dir>/head_front.png" --left "<dir>/head_left.png" --right "<dir>/head_right.png" \
     --baked face_base,hair_front --overlay eye_l_white,eye_l_iris,eye_r_white,eye_r_iris,mouth_closed --update-rig
   ```

---

## 5. Pass 6 (可选) · 法线图与深度图 (`build_lighting.py`)

- **法线图提示词要点**：OpenGL 切线空间法线，`R=+X`（右）、`G=+Y`（上）、`B=+Z`（朝向镜头），平面对齐 `#8080FF`，无光照阴影，背景纯 `#8080FF`。
- **深度图提示词要点**：灰度图，越靠近镜头越白，越远越深，背景纯黑 `#000000`，无描边与纹理。
- 生成后务必运行 `scripts/live2d/build_lighting.py` 完成单位化归一化、轮廓外强制 `(128,128,255)` / 深度归零与 `--focus-box` 校准。

---

## 6. 锚区漂移自动门禁 (`align_check.py`)

每生成一批变体图，必须立刻编写 `generated/regions.json`（声明各变体允许改动的 `[x, y, w, h]` 区域）并执行校验：

```bash
python "<MorphoGemRoot>/scripts/live2d/align_check.py" \
  --base "<charDir>/generated/base_neutral.png" \
  "<charDir>/generated/variant_"*.png "<charDir>/generated/underlayer_"*.png \
  --regions "<charDir>/generated/regions.json" \
  --contact-sheet "<charDir>/generated/_contact_sheet.png"
```

- **硬门禁**：锚区 MAE `< 3.0`（0..255）且 FFT 相位相关平移 `< 1.0px`。
- **失败处理**：
  1. 优先重生成并强化 `pixel-identical` 约束；
  2. 若仅为 `<= 2px` 纯整数平移且内容一致，可按 `suggestedIntegerShift` 平移后再复验；
  3. 严禁通过调高 `--threshold` 或 `--max-shift` 掩盖漂移！
