# 原画还原与质量验收

## 从三视图开始

1. 把原画连到整机 `balance_views`，将视图数设为 3，开启多视图审核。正面为高度基准，`side` 是右侧视图，正面朝画面右侧，背面不是正面图像的简单翻转。复杂遮挡或独立底座需要更多证据时改用四/六视图。
2. 生成后派发独立 `scoring`，核对接线原图与所有角度。`viewEvidence` 每个角度要区分原画可见事实和遮挡推断。定量几何检查与视觉还原分不能互相替代。原图还原和适用时的整机一致性均至少 80，镜像方向、跨视角一致性、正交性各至少 75。阈值是初始工程策略，不是经人工标注校准的准确率。
3. 本地 `reference_comparison` 对有可靠透明前景且未裁切的图，检查所有立面是否同时存在强烈的主色和轮廓矛盾。`compared` 仅表示没有发现这种冲突。无可靠透明通道、明显裁切等情况返回 `inconclusive`，必须目视复核。缺 Python、Pillow、NumPy 不生成替代分数。更换参考后重新准备报告；旧版无签名的审核可能需要重评。手动放行是用户覆盖，不是自动验收通过。
4. 拆件前先独立标出原图及整机图中组件的可见点，再用 `coverageEvidence` 对照 BOM 框；没有标点时只能查结构冲突，不能证明没有漏件。拆件图审核必须给齐五维数值并使用当次 `prepare-split-audit` 的看板（连同 `.inputs.json`）。分件视图使用母版，并对照同支路整机参考。
5. 建模后 `score-blender-node` 只给定量结果。检查逐视角 `failed_views`、`failure_reasons` 和看板，独立会话执行 `write-scoring-audit`。不要把 `quantPassed` 或均分当作最终晋级。上色和材质默认跳过导出前的重复预览，显式 `--preview` 可恢复。正式评分仍然从导出模型重新渲染。

## 只读整机复核

在仓库根目录执行，需配置 Blender 及 Pillow、NumPy、OpenCV：

```sh
node scripts/assembly-review.mjs project.mgem work/review
node scripts/assembly-review.mjs project.mgem work/review --mesh assembled.glb
node scripts/assembly-review.mjs project.mgem work/review --candidate front.png --candidate angle.png
```

多条支路使用 `--assembly-node ID --source-node ID` 指定连线。默认从工程导出整机，或直接使用 `--mesh` 给定的 GLB/FBX，在两种仰角和 12 种水平角度下比较正交投影；`--candidate` 使用已有渲染、不启动 Blender。检查输出 JSON 中的 `sourceImage`、`alignedRender`、`board`、`report` 与 `warnings`。先核验背景掩膜和视角，再看缺失/多余轮廓、色差、局部明暗与高光。`fitRank` 只用于选择候选，不能证明相机、材质或不可见面的真实性。工具不修改工程、不会自动签发合格结论。

## 复现与计时

```sh
node --test test/fidelity-pipeline.test.mjs test/worker-handoff.test.mjs
npm test
python -B -m unittest discover -s scripts -p "test_*.py" -v
```

为 `BLENDER` 环境变量指定可执行文件可启用实机装配导出测试。合成样本全部位于临时目录。`dispatches[].timings` 的 `exportMs`、`auditPrepMs`、`auditCacheHits`、`localScoreMs`、`pendingBoardsReused` 按适用阶段记录；缓存命中只省本地计算，不代替 AI 复核。只读诊断板任务最多并发两个，模型评分与同一工程写回保持串行。

真实项目做 A/B 比较时，固定输入、模型、图像分辨率与硬件；记录首次通过率、漏件和错误放行数、各视角返工次数、最终原画视角盲评与端到端耗时。分开统计首次和缓存命中，不以合成样本速度估计全流程倍数。
