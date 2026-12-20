# 2.5D / Live2D 分层工业协议：生图路线、17→36 自动拆层、PSD2Live 与 CDP 动态验收

本协议融合 MorphoGem 确定性 Python 管线与开源 `whitebox-live2d` 生产实践，覆盖从 **4 选 1 Nano Banana 3 生图接入**、**纯白底/原生 RGBA 双模式防呆**、**17 张底件自动拆 36 层**、**眼白净化与锁外部 ECC 差分**，到 **PSD2Live 一键编译 `.moc3` 进 VTube Studio** 及 **无头 Edge/Chrome CDP 9 宫格验收** 的完整落地规范。

---

## 1. 四选一 Nano Banana 3 生图接入路线

不同创作者的算力与环境各异，MorphoGem 统一只消费 `<charDir>/generated/` 下的无损同分辨率 PNG，生图环节支持以下 4 条接入路线任选其一：

| 路线 | 适用场景 | 核心做法 | 优点与注意 |
|---|---|---|---|
| **① Google AI Studio API** | 持有 Gemini / Nano Banana 3 API Key，需全自动批处理 | 脚本直调 API，固定参考母版 + 宽高比 + 种子/指令批量吐图进 `generated/` | 自动化程度最高、画布锁最稳；注意按配额控制并发 |
| **② Google Flow + Pond（0 积分路线）** | 零成本个人创作者 / 批量多底件探索 | 通过 Google Flow / Pond 免费工作流加载母版图，按提示词逐件生成并保存无损 PNG | 0 成本高频试错；下载后务必检查是否被自动转成 JPEG 或改了分辨率 |
| **③ 浏览器自动化（MCP / Playwright）** | 网页端生图服务无 API、需保留会话登录态 | 由 Agent 通过浏览器子代理或 Playwright 自动上传母版、填入提示词并下载原图 | 兼顾零 API 成本与半自动批处理；遇到验证码/人机校验时交由用户手动完成 |
| **④ 手工提示词（通用兜底）** | 任意本地/云端绘图软件（PS / ComfyUI / Midjourney / NAI 等） | 复制 `pixel-locked-art.md` 模板手动出图，按约定文件名放入 `generated/` | 零外部依赖、美术可控性最高；放齐后直接接 `align_check.py` 与 `slice_layers.py` |

---

## 2. 纯白底四件套 + 原生 RGBA 透明双模式与画布锁

`slice_layers.py` 与 `k2d_imaging.py` 原生支持两种输入模式无缝共存，且强制执行**画布锁（Canvas Lock）**：

### 模式 A：纯白底四件套（推荐 AI 局部编辑）
1. **标准母版**：`base_neutral.png`（纯白 `#FFFFFF`、无阴影、四边留白 `>= 6%`）。
2. **被遮挡底层**：`underlayer_face_clean.png`、`underlayer_body_core.png`、`underlayer_hair_back.png`、`underlayer_sclera.png` 等（补全边向外溢画 `15~30px`）。
3. **表情与口型变体**：`variant_eyes_closed.png`、`variant_eyes_smile.png`、`viseme_a/i/u/e/o.png`。
4. **独立部件底件**：双臂、双侧发、双马尾、双耳等对称部件（每对只需画 1 张对称底件）。
- 抠图由 `extract_fg_alpha`（0px 四边连通泛洪，天然保护眼白/牙齿/白衣）+ `decontaminate_white`（反混合去白晕 + 距离变换透明扩边）+ `punch_cavities`（封闭死白空腔打孔）确定性完成。

### 模式 B：原生 RGBA 透明直通 + 假棋盘格硬拦截
- 若源 PNG 已带真实透明通道（边界透明像素占比 `>= 10%`），`slice_layers.py` 自动走 **RGBA 直通路径**：保留原图 Alpha 柔边、默认跳过白底反混合（避免误啃彩边）、自动运行 `bleed_transparent_rgb` 补齐透明区 RGB 扩边。
- **假棋盘格硬拦截（`detect_fake_checkerboard`）**：许多生图模型被要求「transparent background」时会在 RGB 画面上画一层伪灰白棋盘格而无真实 Alpha。`slice_layers.py` 加载每个源图时默认自动检测边缘是否存在「无真透明通道 + 高比例低饱和灰白双向交替跳变」，命中即写入输出 JSON 的 `warnings` 并拒绝将其误判为真透明图（仅在极特殊纹理图才允许在 `cut_plan.json` 设 `"checkFakeCheckerboard": false`）。

### 画布锁铁律
- 所有 `sources` 必须与 `rig.json.canvas` **像素尺寸 1:1 完全一致**（尺寸不符 `slice_layers.py` 直接报错退出）。
- 表情/底层变体必须先过 `align_check.py`（锚区 `MAE < 3.0`、FFT 相位漂移 `< 1.0px`）；对极微小局部漂移，再由下文 `extract_diff_patch` 外部锁 ECC 二次消除。

---

## 3. 17 张底件 → 36 层自动拆层工艺与三大抗穿帮利器

### 3.1 对称底件自动左右切分（`splitSide` + `split_left_right`）
遵循 Live2D 国际解剖学左右约定：**角色右侧 `_R` = 画面左侧（`x < centerX`），角色左侧 `_L` = 画面右侧（`x >= centerX`）**。

只需准备 **17 张核心底件**，对双臂、双耳、双侧发、双马尾、双眼白、双虹膜、双睫毛、双闭眼、双笑眼、双上眼皮帘、双眉等对称底件，在 `cut_plan.json` 复用同一个 `source`，分别写 `"splitSide": "right"` 与 `"splitSide": "left"`（可选 `"splitCenterX"` 指定面部中轴）：

```json
{
  "id": "hair_side_r",
  "source": "hair_side_pair",
  "splitSide": "right",
  "splitCenterX": 768
},
{
  "id": "hair_side_l",
  "source": "hair_side_pair",
  "splitSide": "left",
  "splitCenterX": 768
}
```

- `split_left_right` 基于 **8 邻域连通域**：完全在单侧的部件整块归入对应侧（0 串色）；跨中线连通的部件沿 `center_x` 做 **2px 抗锯齿平滑羽化切开**，且两边自动做 `bleed_transparent_rgb` 防止切缝渗色。
- **17 底件 → 36 层典型映射**：
  - 中心独件（6 张 → 6 层）：`hair_back`、`torso`、`neck`、`face_base`、`hair_front`、`ahoge`
  - 嘴部与脸颊（4 张 → 5 层）：`mouth_closed`、`mouth_a`、`mouth_o`、`mouth_smile`、`blush`
  - 对称部件（7 张对称底件 × 2 = 14 层，或含闭眼/笑眼/眼皮帘/双腿扩展至 12 对 = 24+ 层）：`arm_r/l`、`ear_r/l`、`hair_side_r/l`、`brow_r/l`、`eye_r/l_white`、`eye_r/l_iris`、`eye_r/l_lash`、`eyelid_skin_r/l`、`eye_r/l_closed`、`eye_r/l_smile` 等，合计轻松达到 **36 层全功能 Live2D 拆层**。

### 3.2 `eyelid_skin` 眼皮肤色遮挡帘（告别眨眼锯齿与穿帮）
- 传统新手仅靠对眼白/虹膜做 `squashY` 压扁实现眨眼，在半闭眼区间容易出现网格锯齿或虹膜边缘露出。
- **标准做法**：在 `eye_r/l_iris` 与 `eye_r/l_white` **上方**、`eye_r/l_lash` **下方**插入同肤色矩形/弧形遮挡帘 `eyelid_skin_r` / `eyelid_skin_l`（贴合上眼眶肤色）。
- 眨眼时 `ParamEyeROpen / ParamEyeLOpen` 驱动上睫毛下移、同时驱动 `eyelid_skin` 向下平移覆盖眼球上半部，闭合至 `< 0.15` 时平滑淡入 `eye_r/l_closed`，全程丝滑零穿帮。

### 3.3 `purify_sclera` 眼白净化
- AI 去除虹膜生成的眼白常残留淡青/淡紫彩边或灰色暗影，导致眼球转动时眼白出现“鬼影残圈”。
- 在 `cut_plan.json` 眼白层配置 `"purifySclera": true`：
  - `purify_sclera` 自动识别眼白有效像素内 `chroma > 16` 或 `luma < 192` 的脏像素；
  - 用自然二次元眼白**上冷下暖微渐变**（顶部淡淡上睑冷灰阴影 `#EAEFF6` → 底部柔和暖白 `#FBF9F7`）平滑替换；
  - 自动经过边缘去白晕与透明区 RGB 扩边。

### 3.4 锁外部 ECC 差分提取（`diffFrom` + `diffRoi`）
- 传统像素相减提取闭眼/笑眼/张嘴补丁时，只要 AI 重绘导致整图偏移 `0.5~2px`，就会把周边刘海、脸颊轮廓一起抠出来，叠加到原图时出现重影与硬边。
- 在 `cut_plan.json` 对差分表情层改用：
  ```json
  {
    "id": "eye_r_closed",
    "source": "eyes_closed",
    "diffFrom": "base",
    "diffRoi": [560, 500, 740, 620],
    "diffLow": 14.0,
    "diffHigh": 38.0
  }
  ```
- `extract_diff_patch` 先用 `diffRoi` **外部**（头发/轮廓/背景）像素跑 `cv2.findTransformECC`（`MOTION_TRANSLATION`）做亚像素平移配准，再**严格限制在软椭圆 ROI 内**以 RGB 欧氏距离提取差分 Alpha 并剔除 1~3px 孤立噪点，彻底根治表情差分重影与带发丝问题。

---

## 4. PSD2Live 一键编译 `.moc3` 进 VTube Studio

除标准 Cubism 分组 PSD（`pack_cubism_psd.py --preset standard`）外，MorphoGem 内置对开源自动绑骨编译器 **PSD2Live** 的原生支持：

1. **规范层名扁平打包**：
   ```bash
   python scripts/live2d/pack_cubism_psd.py --character-dir "<charDir>" --preset psd2live --all-visible
   ```
   - 自动将 `hair_back -> HairBack`、`face_base -> Face`、`torso -> Body`、`arm_r* -> Arm_R`、`eye_r_white -> EyeWhite_R`、`eye_r_iris -> EyeBall_R`、`eye_r_lash -> EyeLash_R`、`eye_r_closed -> EyeClose_R`、`eye_r_smile -> EyeSmile_R`、`eyelid_skin_r -> EyelidSkin_R`、`brow_r -> Brow_R`、`mouth_closed -> Mouth`、`mouth_a -> MouthOpen`、`mouth_o -> MouthO`、`hair_front -> HairFront`、`hair_side_r -> HairSide_R`、`blush -> Cheek`、`ahoge -> Ahoge` 等映射为 PSD2Live 识别率最高的平铺顶层结构。
   - 若存在默认隐藏的差分层且未传 `--all-visible`，JSON 自动输出 `hiddenLayerWarning` 提醒（PSD2Live 默认跳过隐藏层）。

2. **自动探测与编译 `.moc3`**：
   ```bash
   python scripts/live2d/export_psd2live.py --character-dir "<charDir>" --out-dir "<outDir>"
   ```
   - 自动按 `--psd2live-bin` → 环境变量 `PSD2LIVE_BIN` → MorphoGem 托管工具目录（`%LOCALAPPDATA%\MorphoGem\tools\psd2live\` / `~/.local/share/MorphoGem/tools/psd2live/`）→ 系统 `PATH` → Windows 常见目录查找本机编译器。
   - 检测到时直接执行 `psd2live --input <psd> --output <outDir>/vts`，汇总 `.moc3` / `.cmo3` / `.model3.json` / `.physics3.json` 及 `*.psd2live.json` 报告。
   - **方案 A（推荐 · 零 `.exe` 增重、零 GPL 污染）**：由于 `PSD2Live` 为 GPL-3.0 协议，MorphoGem 不将其硬打包进 `.exe`，而是提供 `GET /api/node-graph/live2d/psd2live/status`、`GET .../progress`、`POST .../install` 一键按需下载接口——用户首次点击 `🎮 导出 VTS (.moc3 / PSD2Live)` 时弹出进度弹窗，自动从官方 GitHub Releases 拉取当前平台官方包（Windows 便携版约 `115 MB`、Linux 完整包约 `121 MB`、macOS 无头版约 `75 MB`）并严格校验 `SHA256SUMS.txt` 与内置算法插件完整度，原子解压到本地托管目录后即刻自动编译 `.moc3`；也可选择先仅导出规范 PSD。
   - Web 工作室可通过 `POST /api/node-graph/live2d/export-vts`（头 `x-node-id`、`x-vts-mode: auto|psd-only`）一键触发并下载 ZIP。

---

## 5. 无头 Edge/Chrome CDP 9 宫格动态验收必过关

在把 2.5D 皮套交付用户或写回 `.mgem` 完成任务前，**必须**执行动态视口验收（零 npm 依赖，自动调用本机 Edge/Chrome SwiftShader WebGL2）：

```bash
node scripts/live2d/qa_render_studio.mjs \
  --project "<path/to/project.mgem>" \
  --out "<charDir>/export/qa"
```
（无 `.mgem` 时可传 `--demo` 验证内置演示角色，或用 `--url http://127.0.0.1:8769` 连接运行中的工作室。）

脚本将自动产出并要求人工/Agent 读图复核以下 5 份交付物：
1. **`qa_turn_9grid.png`**：3×3 极限转头九宫格（`ParamAngleX: -26 / 0 / +26` × `ParamAngleY: +18 / 0 / -18`，`ParamAngleZ: ±6`）——检查极限角度是否撕裂、露底、五官错位、发丝穿模。
2. **`qa_expressions_grid.png`**：全快捷表情网格（最多 8 项）——检查闭眼/笑眼/张嘴是否存在残影、眼白脏边或参数互斥失灵。
3. **`qa_exploded_cel.png`**：`viewMode: 'exploded'` 3D 亚克力胶片拆层图——检查 `zIndex` 前后层次与 `depth` 视差梯度是否合理。
4. **`qa_live_mesh.png`**：`viewMode: 'mesh'` 轮廓裁剪实时网格图——检查网格密度分配、关节 pivot 位置与透明空腔是否干净。
5. **`qa_report.json`**：确认 `ok === true`，`runtimeExceptions` 与 `consoleErrors` 均为 `[]`（存在任何异常脚本返回退出码 `2`，视为验收不通过，严禁放行）。

---

## 6. 多视角光流转头（`head_morph.json`）防脱帽与防闭眼穿帮铁律

当使用纯白底裸头（`bakedLayers: ["face_base"]`）配合 `build_morph.py --landmarks`（SciPy TPS + DIS 光流）构建 4 向转头时，必须严格遵守以下 3 条硬规则：
1. **前发与呆毛必须一并纳入 `overlayLayers`**：不能只把五官放进 `overlayLayers` 而让 `hair_front` / `ahoge` 单独走球面 `perspectiveX`——否则两套位移幅度不一致会导致极端转头时前发“假发滑脱”、露出头侧光头并盖住眼睛。
2. **光流算完后对 5 张 `multiview/head_*.png` 底图眼眶做平滑净肤**：生成 4 向裸头时保留空眼白与睫毛作为 16 点 TPS+DIS 精准对齐锚点；`head_morph.json` 产出后保持光流矢量不变，仅对 5 张最终纹理的眼眶内区做 Telea 净肤，确保大角度转头同时闭眼/眨眼时下方为纯净皮肤、绝不透出底图暗睫毛。
3. **禁止用无羽化硬多边形强行挖切前发/后发边缘**：局部微修必须在原始透明件边界上自然保留完整发丝弧线，切勿在头侧或鬓角硬切直线，以免在极端转头时暴露像素锯齿或水平缺口。
