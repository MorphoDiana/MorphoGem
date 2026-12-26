# Live2D 拆层 / 绑骨 / 物理排障 16 条核心术语速查表

按「**画面现象 → 行业术语 → MorphoGem / PSD2Live 对应参数与修法**」整理，供拆层、绑骨、QA 验收与参数微调时快速定位根因。

| # | 画面现象（Symptom） | 专业术语（Term） | MorphoGem / PSD2Live 对应参数与修复动作 |
|---|---|---|---|
| 1 | 转头、抬手或刘海摆动时，图层边缘露出背景透明缝隙或黑线 | **遮挡底层不足 / 穿帮**<br>*(Occlusion / Underlayer Gap)* | 底层原图（`underlayer_face_clean`、`underlayer_body_core` 等）须向遮挡区内部多补绘 **15~30px**；复跑 `audit_rig.py` 确认 `seamless_composite` 缺口 `< 0.5%`。 |
| 2 | 在深色/OBS 透明背景下，角色边缘泛起一圈亮白毛边或灰边 | **白边光晕 / 预乘渗色**<br>*(White Halo / Alpha Fringe)* | 纯白底源图在 `cut_plan.json` 保持 `"decontaminate": true`；原生 RGBA 图走直通路径并执行 `bleed_transparent_rgb` 透明扩边；检查 `audit_rig.py` 的 `edge_decontamination` 均值 `< 12%`。 |
| 3 | 图层背景被 AI 画满了灰白相间小方格，抠图失效 | **假棋盘格透明**<br>*(Fake Checkerboard Transparency)* | `slice_layers.py` 已内置 `detect_fake_checkerboard` 拦截并在 `warnings` 报警；必须重绘为**真 Alpha 透明 PNG** 或**纯平 `#FFFFFF` 白底**，严禁强行色度抠图。 |
| 4 | 发丝缝隙、腋下、丝带环内残留一块死白，深色背景极刺眼 | **封闭死白空腔**<br>*(Trapped White Cavity)* | 在 `cut_plan.json` 对非白色部件开启 `"punchCavities": true`（可调 `cavityMinArea`），并用 `"cavityKeep"` 保护眼白/牙齿/白衣；对照 `audit_rig.py` 的 `cavity_cleanup`。 |
| 5 | 眼球左右看时，眼白角落露出原瞳孔颜色的淡淡鬼影环 | **眼白彩边残留**<br>*(Sclera Iris Bleed)* | 在 `cut_plan.json` 眼白层开启 `"purifySclera": true`，调用 `purify_sclera` 洗净 `chroma > 16` 或 `luma < 192` 的脏像素并重绘上冷下暖柔和眼白微渐变。 |
| 6 | 眼球转到边缘时瞳孔跑出眼眶外，盖到脸颊皮肤上 | **裁切蒙版失效 / 越界**<br>*(Clipping Mask Overflow)* | 在 `rig.json` 为 `eye_r/l_iris` 配置 `"clipTo": "eye_r_white"` / `"eye_l_white"`，且确保眼白层 `zIndex` 严格小于虹膜层；PSD2Live 下保证标准命名 `EyeBall_R/L` + `EyeWhite_R/L`。 |
| 7 | 半闭眼时眼白被强行纵向压扁，出现锯齿或下睫毛穿透瞳孔 | **眼皮遮挡帘缺失**<br>*(Eyelid Skin Curtain)* | 增加 `eyelid_skin_r/l`（PSD2Live 映射 `EyelidSkin_R/L`）置于虹膜上方、睫毛下方，随 `ParamEyeROpen/LOpen` 下拉盖住眼眶，再平滑切换 `eye_r/l_closed`。 |
| 8 | 切换闭眼/笑眼/张嘴表情时，周围刘海发丝跟着出现重影或轻微跳动 | **差分漂移 / 带发丝重影**<br>*(Expression Diff Ghosting)* | 表情层在 `cut_plan.json` 改用 `"diffFrom": "base"` + `"diffRoi": [x0,y0,x1,y1]`，由 `extract_diff_patch` 锁 ROI 外部像素跑 `cv2.findTransformECC` 对齐后再软椭圆抠出。 |
| 9 | 眨左眼实际眨了右眼、抬右臂实际动了左臂 | **解剖左右与画面左右混淆**<br>*(Anatomical L/R Convention)* | Live2D 统一以**角色自身视角**命名：画面左侧 = `_R`（角色右），画面右侧 = `_L`（角色左）。使用 `split_left_right` / `"splitSide": "right"|"left"` 自动严格遵循此规范。 |
| 10 | 变体图与母版整体差了 2~5px，切出来的嘴和眼睛位置对不上 | **画布漂移 / 失锁**<br>*(Canvas Pixel-Lock Drift)* | 生成前锁死分辨率与参考母版，出图后必过 `align_check.py`（`MAE < 3.0`、`|shift| < 1.0px`）；对小幅纯平移可按 `suggestedIntegerShift` 校准，禁止放宽阈值。 |
| 11 | 导进 PSD2Live 后发现闭眼、笑眼或口型差分层全部失踪 | **隐藏层被自动略过**<br>*(PSD2Live Hidden Layer Skip)* | PSD2Live 默认忽略 PSD 中不可见的隐藏图层；打包时传 `pack_cubism_psd.py --preset psd2live --all-visible`（或留意 JSON 中的 `hiddenLayerWarning`）。 |
| 12 | 转头时像硬纸板左右平移，缺乏 3D 立体纵深与五官透视 | **视差深度与圆柱透视不足**<br>*(2.5D Depth Parallax & Perspective)* | 按前后层次拉开 `rig.json` 各层 `depth`（后发 `-0.6`、躯干 `0.0`、脸 `+0.3`、五官 `+0.5`、前发 `+0.8`），头部绑定 `perspectiveX/Y`，大角度转头配合 `build_morph.py` 多视角光流。 |
| 13 | 手臂弯曲或长发大幅摆动时出现生硬折痕、锯齿或关节断裂 | **网格密度不足 / 枢轴偏移**<br>*(Low MeshGrid / Pivot Mismatch)* | 头发/长裙/四肢加密 `meshGrid`（如 `[6, 12]` ~ `[8, 16]`），父子部件 `pivot` 放在重叠圆心处（重叠 `>= 12px`），并用 `qa_live_mesh.png` 检查实时网格分布。 |
| 14 | 机甲护甲、胸针或头饰跟着呼吸或摆动像果冻一样软塌塌变形 | **硬表面果冻化**<br>*(Rigid Surface Jelly Distortion)* | 刚性部件网格保持低密度（`[2,2]`~`[4,4]`），**禁止**对其绑定 `breatheExpand`、`swayBottom` 或 `arcBend`，只做随父骨骼的刚体平移与旋转。 |
| 15 | 头发/耳朵/呆毛不停高频抽搐、发散飞出画布或久久停不下来 | **弹簧欠阻尼 / 物理反馈环**<br>*(Under-Damping / Feedback Loop)* | 阻尼遵循临界稳定经验公式 `damping ≈ (0.5~0.7) × 2 × sqrt(stiffness)`；严禁让物理规则的 `outputParam` 再作为另一条物理规则的 `inputParams`（`audit_rig.py` 会直接拦截）。 |
| 16 | 待机呼吸循环到结尾突然抽动一下，或切换表情后参数回不去 | **循环接缝跳帧 / 参数残留**<br>*(Loop Seam Pop / Param Latch)* | 所有 `loop: true` 动作的首尾关键帧 `params` 键与值必须完全相等；验收时用 `qa_render_studio.mjs` 触发 `setDeterministic(true)` 与全表情网格核对每个状态是否独立干净。 |
