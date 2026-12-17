# 原画还原与质量验收

## 可选生图来源：BananaWebMCP / Google Flow

- **Antigravity (agy)**：只使用内置生图。503 时暂停，绝不由软件自动切换或要求手工下载。MorphoGem 启动 agy 时通过本次 `--settings` 拒绝 `api-image-gen_gateway` 的人工队列工具，不改全局设置，不接管已存在的外部任务。以前的人工队列任务请在相应插件里自行取消。
- **Banana (Google Flow)**：直连本机 BananaWebMCP，不经过 agy 生图，仍由主控安排步骤和审核。
- **agy 优先 · 仅 503 时转 Flow**：主动选择并保存才启用。仅当生图会话返回约定的独立 503 标记、本轮工作目录为空且工程未变化时，自动交给 Banana 一次。普通错误、配额不足、断网、已有部分结果或人工排队 ID 都不会触发切换。自动转交也会向 Google 上传参考图，沿用下方每张报价上限。

Flow 已下载的图在写回前逐张记录进度。失败后核查网页，再以同一工程、节点、提示、参考图、分辨率重新运行，可复用匹配且校验通过的已下载图片。若之前用了混合模式，建议续跑时直接选 Banana。未确认下载的云端任务不要盲目重复提交。成功写回后清除本批进度。

默认仍使用 agy。要切换，先双击本机可信的 `BananaWebMCP.exe`，按网页提示登录 Flow、完成引导，然后关闭该专用浏览器窗口。在 MorphoGem「设置 → 生图来源」选择 Banana，填写 `dist` 目录或 EXE 绝对路径。点击「检测 Banana」只会通过本地 stdio 调用初始化、列工具和 `status`，不能证明登录或额度有效。选择 1K/2K 和单张报价上限，点击「保存生图设置」，下一次新任务生效。路径留空时默认查找安装盘根目录下 `BananaWebMCP/dist/BananaWebMCP.exe`。EXE 由用户单独提供，不打入安装包。

- 仅拆件出图、细化、整机与分件视图走 `generate_image`。主控、BOM 规划、独立评分和建模继续使用 agy；无须再把 Banana 配进 agy。正面先审、局部返修、对齐、登记和历史版本规则不变。
- 提示词和选取的参考图会发送到 Google Flow。只用允许上传的素材。每次生成一张 1:1 图，最多带 8 张参考，按顺序执行。不能保证 Flow 与其他服务的额度完全独立。0 表示只接受网页报价 0 点，并不代表无限次数；非零上限是**每张**的预估报价上限，并非总预算。每次生成或审核后返修都可能占用次数。
- 遇到授权、网页验证、通道失败或超时，先核查 Flow 项目。已提交的请求不能撤销。程序不自动重试故障请求，不回落 agy；本批已下载的原图在工程 `work/banana_<派发ID>/`，全部完成后统一写入 `.mgem`，失败不覆盖原有工程。切回 agy 后记得再次保存。

## 并发调度和恢复

在「设置 → 任务调度」中保存。默认 agy 生图 2、独立视觉审核 2、Blender 1、本地计算 4；Flow 始终 1。关闭并发可退回按派发串行执行。并行不增加账号额度。503 降载默认开启，在本次进程中将后续 agy 生图并发减半（最低 1），15 分钟后恢复。失败任务不自动重发。

- 整机正面独立验收通过后，六视图按 **左 + 顶 → 几何预检 → 右 + 背 + 底** 两批执行。四视图先左，三视图先侧；单视角返修走原定点路径。预检根据前景框检查宽高、深高和宽深比闭合，不能代替最终联合审核。
- 对同阶段就绪分件使用一次派发 `--targets id1,id2`。每个并行生图任务只在自己的目录读编号参考图、产出 `candidate.png`，对齐后由软件统一登记。独立白模、上色和审核在工程副本中执行，只合并校验过的目标节点、配对打分节点及文档。装配与人工确认仍串行。不要对同一工程并发调用多条 dispatch。
- 主控 Goal 下生成或模型实际写回后，软件对启用审核的目标派发独立评分。返回 `autoReviewId` 后看 `graphSummary`，不必重复打分。单独调用工作会话不会擅自追加收费的视觉审核。
- `work/view-pending` 暂存逐角产物，`work/branch-workspaces` 存放已验证的分支差量。手动续跑时仅复用输入、参数与任务匹配的结果。工程已改动会拒绝过期写入。每个独立建模任务需要内存、显存和临时磁盘空间，请按硬件调整。

## 从三视图开始

1. 把原画连到整机 `balance_views`，将视图数设为 3，开启多视图审核。正面为高度基准，`side` 是右侧视图，正面朝画面右侧，背面不是正面图像的简单翻转。复杂遮挡或独立底座需要更多证据时改用四/六视图。
2. 开启整机审核时，先单独出 `front`，立即派发独立 `scoring` 核对接线原图。只有 `frontPhase=locked` 才能写入其余角度。旧工程已有全套图，可点「先审正面并继续做视图」，或只点「正面审核」看结果。正面通过且其余图已存在时先整组复核，不必全部重画。正面重新生成后上一套多视图会保留一份，画布可切回重审。
3. 本地 `reference_comparison` 对有可靠透明前景且未裁切的图，检查所有立面是否同时存在强烈的主色和轮廓矛盾。`compared` 仅表示没有发现这种冲突。无可靠透明通道、明显裁切等情况返回 `inconclusive`，必须目视复核。缺 Python、Pillow、NumPy 不生成替代分数。更换参考后重新准备报告；旧版无签名的审核可能需要重评。手动放行是用户覆盖，不是自动验收通过。
4. 拆件前先独立标出原图及整机图中组件的可见点，再用 `coverageEvidence` 对照 BOM 框；没有标点时只能查结构冲突，不能证明没有漏件。拆件图审核必须给齐五维数值并使用当次 `prepare-split-audit` 的看板（连同 `.inputs.json`）。分件视图使用母版，并对照同支路整机参考。
5. 建模后 `score-blender-node` 只给定量结果。检查逐视角 `failed_views`、`failure_reasons` 和看板，独立会话执行 `write-scoring-audit`。不要把 `quantPassed` 或均分当作最终晋级。上色和材质默认跳过导出前的重复预览，显式 `--preview` 可恢复。正式评分仍然从导出模型重新渲染。

## 画风与正面锁定

- `generate` / `repair`：`align_views.py --front-only --front ...` 后单独 `register-views` 写入正面。不要一起提交其他视角。
- `audit`：使用 `prepare-views-audit` 输出的当次 `--metrics`。正面报告必须回传 `signature`、`viewEvidence.front`、`styleScores.front` 及 `frontChecks`：正交纯度 `orthographic` 和 `regions.upper/middle/lower` 的 `source`、`candidate`、`fidelity`、`counts`。逐项填写可见重复特征 `{label,source,candidate}`；不要猜测遮挡区。上部有透明孔洞时说明 `upperOpenings` 是设计镂空 `intentional`、误抠 `damaged` 还是 `uncertain`。结构取视觉原分、正交纯度、区域还原度和适用几何上限中的最低值，至少达到 `max(90, 节点阈值)`。明显投影错误、数量冲突或未解决的孔洞阻止新正面晋级。历史评分不追溯改写，不自动重画已有正面。
- `locked`：通过 `align_views.py --lock-front` 保留正面尺度，`register-views` 只提交需要的其他角度，节点项带已审正面的 `frontSha256`。若投影超出画布，不裁切；重设正面留白并用 `replaceFront:true` 单独重建正面后复核。整组仍要独立评分，不能凭正面通过即定稿。
- `styleScores` 按角度写入，分件母版用 `candidate`。每项为 0–100 数字：`structure` 单独验收；`palette` 25%、`tone`、`linework`、`material`、`detail`、`artDirection` 各 15%。结构、配色、加权画风逐角各至少 90，整组几何定量至少 85，仍须通过原有否决条件和画布阈值。
- 正面比较先排除透明或连通灰背景，分析主色、亮度、饱和度和内部边缘。可比时本地统计占 30%、视觉审阅占 70%，且不会抬高视觉分；整体提亮褪色证据充分时独立否决。复杂背景和疑似裁切只给提示，依赖视觉复核。其他方向比较对应材质，不以整张颜色面积差异直接判错。评分是工程启发式指标，不代表真实还原率。
- 视觉母版不做强制平光或描边。锁定流程在 UV 投影时单独派生技术颜色，对一致的亮度渐变进行最多 ±4% 的保守修正，不改写参考图，不能保证去除所有投影和高光。
- 派发器的长任务连接不使用默认 5 分钟等待上限。断线后先执行 `node scripts/agy-dispatch-cli.mjs status` 检查 `workerRunning` 和 `activeDispatchId`，不要重复派发；外部生图服务自身的超时仍然可能发生。

## 返修与失败恢复

整组审核中的一般备注不会解除已审正面锁定。完整视图组未通过时，按审核优先顺序一次返修一个角度，保留其余视图不变；如同一角度仍失败，下一轮在剩余问题中轮转。若没有足够明确的非正面目标，请先复核，不重画整套。只有用户主动替换或参考输入改变才重新审核正面。单角候选复评后若退步，恢复同参考、同组其他角度均匹配的旧图和对应报告；通过状态优先于均分。未通过的整组不会因回退而自动合格。

agy 每个指定角度只要求一张候选，先落盘再独立审核。连续 12 分钟本次派发目录没有新的非空图片或图片大小变化时，停止当前生图 Worker。日志更新不能延长时限。若本轮目标已经写回新图，即使后续文字提到 503 也使用实际产物；当且仅当是单图任务、工程未变、本轮目录有对应的有效 `*_raw_*.png` 时，可在超时或 503 后尝试对齐与登记。绝不扫描其他会话临时目录或下载目录找替代品。无法证明产物有效就暂停，不自动重复消耗额度。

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

为 `BLENDER` 环境变量指定可执行文件可启用实机装配导出测试。合成样本全部位于临时目录。`dispatches[].timings` 的 `exportMs`、`auditPrepMs`、`auditCacheHits`、`localScoreMs`、`pendingBoardsReused` 按适用阶段记录；缓存命中只省本地计算，不代替 AI 复核。任务上限按调度设置生效；主工程始终只由一个写入者更新。

真实项目做 A/B 比较时，固定输入、模型、图像分辨率与硬件；记录首次通过率、漏件和错误放行数、各视角返工次数、最终原画视角盲评与端到端耗时。分开统计首次和缓存命中，不以合成样本速度估计全流程倍数。
