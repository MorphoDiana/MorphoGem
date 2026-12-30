![MorphoGem](docs/images/morphogem-banner.jpg)

# MorphoGem · 蝶双星

**节点式 3D 角色、道具与 2.5D 皮套工作台**　·　**Node-based studio for 3D assets and 2.5D avatars**

[Windows 安装包](https://github.com/MorphoDiana/MorphoGem/releases) · [中文教程](docs/TUTORIAL.zh-CN.md) · [English guide](docs/TUTORIAL.en.md) · [文档索引](docs/README.md) · [MIT](LICENSE)

这是 `dev` 开发分支。已发布的安装包可能与当前源码不同。只想体验工作台时，在 **2.5D 皮套** 视口加载内置演示，移动鼠标就能预览角色转头。要用自己的原画，先新建工程，再选择模板。

| 制作方式 | 入口和结果 |
| --- | --- |
| 交给 AI 主控建模 | 在 **建模主控** 中描述需求，或点 **全自动建模** 单独设置预算。默认自动推进，在 **CLI · API Keys** 可开启 **每阶段确认**。 |
| 在画布上逐步制作 3D | **高级节点** 串起部件设计、多视图、白模、UV 上色与 PBR 材质。可用 Blender 或 Tripo 生成网格，在 3D 视口对位后导出 FBX、GLB、Blend。 |
| 只做绑定、表情或动作 | 在[角色工坊](docs/CHARACTER_WORKSHOPS.zh-CN.md)打开对应主控。各工坊独立记录任务，可与建模并行。 |
| 制作 Spine 骨骼动画 | 打开 [Spine 工坊](docs/SPINE.md)，载入分层 PNG 或灯笼鱼示例。描述动作，由主控规划骨骼和蒙皮。可预览并导出 Spine 3.8 数据。 |
| 分层、绑定和预览 | **2.5D Live2D 皮套与 Cubism PSD** 支持分层、转头、物理、表情与口型预览。制作分层 PSD 和导出可运行模型的要求不同，见[教程](docs/TUTORIAL.zh-CN.md)。 |
| 一份原画，两套资产 | **一图双出** 共用参考图，分开处理 3D 和 2.5D 节点。可以单独派发分层与绑定，3D 建模仍需另行执行。 |

## 全自动建模 / Automatic build

先配置模型和生图渠道，检查 Blender 环境。在 3D 画布工具栏或 AI 助手点 **全自动建模**。主图必填，可另加与主图对齐的黑白、透明或多色分区遮罩。点击 **开始全自动建模** 授权一个新任务，主控按预算拆件、制作、独立审核和组装，验收通过后写入当前 `.mgem`。遇到额度不足、审核问题或需要人工决定时，查看助手中的任务状态。

新建模任务默认选择 **纯白模 · 装配与终审**。本地 Blender 制作所有部件，逐件审核后组装并终审，跳过上色、材质和 Tripo。需要上色时，在 **综合建模配置** 选择 **完整模型 · 上色与材质**，或只为本次全自动任务切换模式。恢复已有任务时沿用原路线。

全自动建模默认勾选 **不限制作次数和运行时间**，可随时暂停。取消勾选后可设置作业数和运行时间。两项费用上限默认均为 0 美元。完整模型模式下，Tripo 默认 0 次，所有部件用本地 Blender 建模和上色。

整机正视图可作参考后，其他方向按 **并行部件数** 上限并行生成，五面或六面仍需通过本地几何检查和整组独立审核。部件四视图优先用一次请求生成 2×2 联图，拆分失败时可按方向补画。目标图数与生图请求数分别统计。

即使生图顺序中 API 排在首位，新任务也要勾选 **仅本次授权 API 生图** 并单独设置生图上限。每次请求预留 0.50 美元，含重试。未授权或余额不足时只用显式配置的 CLI 生图。主控、制作和审核渠道保持原设置，已有任务沿用原授权。详见[建模与预算说明](docs/BLENDER_AGENT.zh-CN.md)。

New modeling tasks default to **Assembled clay · final review**. Blender builds every part locally. The host reviews each part and the assembled model, skipping paint, materials and Tripo. Choose **Full model · color and materials** in the project settings or for one automatic build to add color. Existing tasks keep their saved route.

Modeling chat advances production by default. To review each stage, enable **Confirm each stage** in **CLI · API Keys**. Choose **Automatic build** to set limits for a new run. Supply the main reference and an optional part mask. To use an image API, select **Authorize image API for this task** and set a separate image limit. Existing tasks keep their original authorization. The host saves the model to `.mgem` after verification. Rigging, expressions, motion and [Spine animation](docs/SPINE.md) have separate assistants that can run alongside modeling. See the [English guide](docs/TUTORIAL.en.md).

## 从源码启动 / Run from source

使用 Git 和 **Node.js 22.19+**。建议在 Windows x64 上运行完整桌面端。根目录没有独立的 npm 安装步骤。在新的工作目录执行以下命令，已有仓库从项目根目录执行两条 `npm ci` 和启动命令即可。

Use Node.js 22.19 or newer. Clone the development branch for the source tree. The desktop app includes the local server and Tripo workspace.

```powershell
git clone --branch dev https://github.com/MorphoDiana/MorphoGem.git
cd MorphoGem
npm ci --prefix tripo_mcp
npm ci --prefix desktop
npm run desktop
```

仅启动 Web 工作台可在安装 `tripo_mcp` 依赖后运行 `npm start`，打开 [127.0.0.1:8766](http://127.0.0.1:8766)。桌面版另提供本地文件管理、内嵌 Tripo 和更新功能。

### 按任务准备环境 / Optional components

- **AI 主控**　在「CLI · API Keys」选择本机 CLI 或内置 API 轨，再实测工具和视觉能力。生图顺序单独设置。需要用 Codex 或 agy 生图时请显式添加。留空时，仅在允许 API 生图的任务中使用首个配置完整、已启用的 HTTPS 生图 API。外部服务可能接收参考图并产生费用。
- **Blender 生产**　在设置中指定 Blender 可执行文件。源码模式先运行 `node scripts/ensure-vision-pack.mjs` 恢复并校验视觉依赖，再做生产体检。当前私有视觉包匹配 Windows x64 的 CPython 3.13，体检使用 Blender 自带的 Python。详见 [Blender Agent](docs/BLENDER_AGENT.zh-CN.md)。
- **2.5D 制作**　预览需要 WebGL2。拆层、审计、导出分层 PSD 使用 Python 3.10+。可用下方测试环境准备依赖，运行 `python scripts/live2d/doctor.py --human` 检查。VTube Studio 模型转换另需 PSD2Live。
- **Tripo**　只在使用相关云端任务时登录，提交前核对额度和参数。用法见 [Tripo 说明](tripo_mcp/README.md)。

### 测试与构建 / Tests and builds

在仓库根目录执行。完整的 Node.js 测试需要 Windows x64 版 Blender 5.2 和已校验的视觉包。请在应用设置中配置 Blender，或把当前终端的 `BLENDER` 环境变量设为 `blender.exe` 的绝对路径。发布流程使用 [Blender 5.2.5 便携版](https://download.blender.org/release/Blender5.2/)。

`npm test` 最多同时运行 4 个测试文件，以控制 Blender 和浏览器的资源占用。设置 `MG_AGENT_REAL=1` 可运行实际 Blender 流程。将 `MORPHOGEM_TEST_CHROME` 设为 Chromium 可执行文件路径可启用浏览器测试。打包后将 `MG_TEST_UNPACKED` 设为 `desktop/dist/win-unpacked` 的绝对路径可核对安装包内容。

Python 测试依赖使用 Python 3.11，在独立的虚拟环境中安装。常规 Python 用例会跳过必须在 Blender 中运行的测试，[横边建链](docs/BLENDER_CROSS_EDGE_CHAIN.md) 有独立的后台测试步骤。

```powershell
node scripts/ensure-vision-pack.mjs
npm test
npm run desktop:smoke

python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r test/python/requirements.txt
.\.venv\Scripts\python.exe -B -m unittest discover -s test/python -p "test_*.py"
.\.venv\Scripts\python.exe -B test/python/live2d_pipeline.py
```

`npm run desktop:pack` 生成免安装测试目录，`npm run desktop:installer` 生成 Windows 安装包。输出在 `desktop/dist/`，详见[桌面端说明](desktop/README.md)。安装包和更新文件由 [Releases](https://github.com/MorphoDiana/MorphoGem/releases) 分发。

## 代码与数据 / Repository map

| 路径 | 职责 |
| --- | --- |
| [server.mjs](server.mjs) / [server/](server/) | HTTP 入口，以及工程存储、主控调度、运行时、工具和导出服务 |
| [public/](public/) | 节点画布、Agent 流程、3D 视口和 2.5D 渲染器 |
| [desktop/](desktop/) / [tripo_mcp/](tripo_mcp/) | Electron 桌面应用、安装器和 Tripo 集成 |
| [scripts/](scripts/) / [atomic_blender_mcp/](atomic_blender_mcp/) | CLI、制作脚本、Blender 操作和评分。2.5D 脚本在 [scripts/live2d/](scripts/live2d/) |
| [runtime-pi/](runtime-pi/) / [resources/](resources/) | 内置 API 运行时构建源码、随包资源和校验清单 |
| [skills/](skills/) / [builtin-mods/](builtin-mods/) | 分阶段操作规范、内置模板和扩展 |
| [test/](test/) / [test/python/](test/python/) | Node.js 回归测试、Python 与 Blender 测试 |
| [docs/](docs/README.md) | 用户教程、工具说明、设计规范和历史复盘 |

`.mgem` 用于保存和交换工程，`.mgmod` 用于分享模板与规则。要保留可续跑的任务，请备份整个工程目录，包括 `work/`。本地工程、导出、会话、用户 Mod 和构建产物均不纳入 Git。

[项目主页 `main`](https://github.com/MorphoDiana/MorphoGem/tree/main) 只放介绍，开发与合并面向 `dev`，[`release`](https://github.com/MorphoDiana/MorphoGem/tree/release) 预留给发布版本。当前检出的开发版本见 [package.json](package.json)。

## 致谢与许可 / Credits

MorphoDiana × Gemini · [MIT License](LICENSE) · [第三方声明](THIRD_PARTY_NOTICES.md)

感谢 **ZipZipPipe** 创作的 Gemini 同人插画，横幅与图标在此基础上融入蓝色闪蝶元素。感谢 **Charakuru** 对早期工作流的启发。

Banner and icon adapted from Gemini fan art by **ZipZipPipe**. Thanks to **Charakuru** for the early workflow inspiration.
