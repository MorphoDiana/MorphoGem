# 角色形态原型配方 (Morphology Archetypes)

本参考为 6 类常见角色形态提供标准拆层顺序、骨骼层级、网格密度（`meshGrid`）、视差深度（`depth`）、物理阻尼与参数绑定配方。像素幅值基于 `1536×2048` 画布；画布尺寸变化时，像素位移等比缩放，角度与归一化参数保持不变。

---

## 通用设计法则

- **根骨骼链**：始终保留唯一 `root`（`parentId: null`），推荐主干 `root → hip → torso → neck → head`（非人形可精简中间骨骼）。
- **视差深度 `depth`（`-1.0` ~ `+1.0`）**：后发/远侧肢体/尾根 `-0.8 ~ -0.4`，躯干 `0.0`，脸底 `+0.3`，五官 `+0.45 ~ +0.55`，前发/前景配饰 `+0.8 ~ +1.0`。
- **网格密度建议**（单角色总顶点控制在 `< 25k`，轻量化 Web 挂件 `< 12k`）：
  - 刚性饰品/徽章/硬表面甲片：`[2, 2]` ~ `[4, 4]`
  - 眼白/虹膜/眉毛/嘴唇：`[6, 4]` ~ `[8, 6]`
  - 脸部/头部主体：`[12, 14]` ~ `[16, 18]`（支持 `perspectiveX/Y` 圆柱投影）
  - 躯干：`[10, 12]`（支持 `breatheExpand`）
  - 头发/尾巴/裙摆/飘带：`[6, 10]` ~ `[8, 16]`（支持 `swayBottom` 柔和摆动）
  - 四肢：`[4, 10]`（关节附近保留足够纵向分段防折角）
- **物理稳定阻尼比**：推荐 `damping ≈ (0.5 ~ 0.7) × 2 × sqrt(stiffness)`。轻柔发丝/耳朵 `stiffness 60~120, damping 8~14`；重型披风/长尾 `stiffness 30~60, damping 6~10`；硬质天线/线缆 `stiffness 150~260, damping 14~22`。

---

## 1. `humanoid`（标准比例人形）

- **典型层序（后 → 前）**：后发 → 远侧手臂 → 双腿 → 躯干底层/躯干 → 颈部 → 脸底/双耳 → 眼白 → 虹膜（`clipTo` 眼白）→ 上眼睑 → 闭眼 → 眉毛 → 鼻子 → 闭合嘴/张开嘴/口型 → 腮红 → 侧发 → 前发 → 近侧手臂 → 前景配饰。
- **骨骼树**：`root → hip → torso → neck → head`，`torso` 下挂左右上臂→前臂→手，`hip` 下挂左右腿（全身动腿时）。
- **核心绑定**：
  - `head`：`ParamAngleX (-30..30) → perspectiveX (±0.62) + tx (±5px)`，`ParamAngleY → perspectiveY (±0.52) + ty (+4..-4px)`，`ParamAngleZ → rotation (±10°)`。大角度转头配合 `build_morph.py` 多视角形变。
  - 眨眼：`ParamEyeLOpen (0..1)` 同时驱动眼白 `squashY (0.9..0)`、上眼睑 `ty` + `opacity` 与闭眼层反向 `opacity (1..0)`。
- **起步模板**：`templates/rig.skeleton.humanoid.json`。

## 2. `chibi`（2~3 头身 Q 版 / 盲盒）

- 延续 `humanoid` 架构，但头部占画面 45%~60%：脸部网格加密至 `[16, 18]`，`perspectiveX` 可增至 `±0.75` 突出圆润感。
- 短小四肢可合并为单层单骨骼（`arm_l` / `arm_r`，`meshGrid: [4, 6]`）。
- 弹跳动作利用 `root.ty` + 躯干 `squashY`，并在关键帧中让头部延迟 `0.06~0.10s` 营造弹性追随。

## 3. `mascot-blob`（团子 / 果冻 / 豆子 / 云朵吉祥物）

- **骨骼树**：`root → body → face`，`body` 下挂 `appendage_l/r` 与 `top_accessory`（呆毛/叶子/小角）。
- **核心绑定**：
  - `body`（`[14, 14]`）：大幅 `ParamBreath → breatheExpand`，自定义 `ParamSquash (-1..1) → squashY + 反向 scaleX` 实现体积守恒弹跳。
  - `face`：`ParamAngleX → tx (±18px) + perspectiveX (±0.6)`，让五官沿球面滑动制造立体转向。
- **起步模板**：`templates/rig.skeleton.mascot.json`。

## 4. `quadruped`（四足宠物 / 兽类）

- **骨骼树**：`root → body → neck → head → ear_far / ear_near / jaw`；`body` 下挂 4 条腿与多节尾巴 `tail_base → tail_mid → tail_tip`。
- **防撕裂要点**：尾巴与肢体分段时，`pivot` 落在父子重叠区中心，重叠量 `>= 12px`，子部件根部画圆润闭合端。
- **情绪核心**：耳朵旋转 `ParamEarL/R (±15°)` 与尾巴摆动 `ParamTailSway` 承担主要情绪反馈。

## 5. `mecha`（机甲 / 机器人 / 硬表面）

- **硬表面原则**：装甲外壳网格 `<= [6, 6]`，**禁止**绑定 `breatheExpand` 与 `swayBottom` 避免“果冻铁皮”；仅软管、线缆与披风使用高密度柔体网格。
- **关节内骨架**：在肩/肘/髋外壳下放置深色圆轴内骨架层，大幅旋转时露出机械结构而非背景空洞。
- **特效表现**：护目镜光带使用 `blendMode: "screen"` 并 `clipTo` 护目镜底层；待机使用小幅伺服 `ty (±2px)` 与推进器微闪。

## 6. `floating-object`（漂浮精灵 / 魔导器 / 品牌 Logo 吉祥物）

- **骨骼树**：`root → float → core → face`，环绕星点/光环挂在 `float` 下并以主体中心为 `pivot`。
- **悬浮联动**：`ParamFloat (-1..1) → float.ty (±16px)`，同时地面阴影层反向缩小 `scaleX` 并降低 `opacity`。
- **品牌保护**：Logo 主体图形只做刚体运动或极小 `perspectiveX (<= 0.25)`，防止品牌识别变形。

---

## 白话蓝图表模板（拆层前与用户对齐）

| 部件 | 图层数 | 呼吸时 | 转头/转身时 | 情绪/动作时 | 物理摆动 |
|---|---|---|---|---|---|
| 脸与五官 | 9 | 轻微上浮 | 立体视差转向 | 眨眼 / 注视 / 口型 | 无 |
| 前发 / 后发 | 2 | 轻微跟随 | 前后分层视差 | 随歪头摆动 | 有（中弹性） |
| 身体与双臂 | 6 | 胸廓柔和起伏 | 微幅侧倾 | 挥手 / 招手 | 无 |
