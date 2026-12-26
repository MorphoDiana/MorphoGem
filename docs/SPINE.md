# Spine 3.8.75 · 让 Agent 制作 2D 骨骼动画

## 从灯笼鱼开始

1. 在 **CLI · API Keys** 配置主控。使用本机 CLI 时，先通过应用的无工具实测。打开已保存的工程，点顶部 **Spine → 载入灯笼鱼示例**。此时可查看四层合成图和绘制顺序，尚未调用模型。
2. 修改动作要求。例如「鱼头朝右，以尾根为轴摆动，尾端延迟四分之一拍弯曲。前鳍轻扇，身体上下浮动，做 2 秒循环，首尾同姿」。点 **提交给 Spine 主控**，或在 **Spine 主控** 面板发送一次。
3. 在 **任务中心** 查看进度。完成后点 **预览动画**，切换片段、暂停、拖动时间轴、勾选骨骼。检查关节、遮挡、弯曲幅度、穿插和循环接缝。预览只支持本工坊生成的动画，网格边缘的抗锯齿与编辑器可能有差异。
4. 点 **下载 ZIP**，解压到新文件夹。在自己的 Spine Professional 3.8.75 里选择 **导入数据 / Import Data**，选 `skeleton.json`，缩放设为 1，保存为新工程。保留同级 `images/`。若贴图缺失，请把图片目录重新指向该文件夹。也可使用下方命令同时生成工程与运行时图集。

### 自己的素材

- 一次选择 1–32 张从同一画布导出的 8 位 RGBA PNG，最长边 4096 像素。每个部位单独一张，须保留透明边距。按部位命名，例如「左上臂」「左前臂」「左手」，每个名字 1–80 字符且唯一。用上下箭头调整从后到前的顺序。应用在本机裁去透明边并保留原位置。
- 每张输入最多 64 MiB，裁切后合计最多 16,777,216 像素，编码后的整个任务请求最多 64 MiB。完全透明或尺寸不同的图层需重新导出。单张原画只会产生一个图层。若关节弯曲会露出空洞，请先在原图层补足遮挡下的部分。
- 模型只收到描述、画布尺寸、图层名、图层位置与尺寸。模型看不到 PNG，请在 1–1600 字的描述中指出朝向、关节、刚性部件和需要弯曲的部件。主控设计父子骨、每层的绑定和运动。本机生成刚性图片附件或双骨加权网格、默认皮肤以及旋转、位移、缩放关键帧。支持根骨之外最多 64 根骨骼，1–4 个动画，每轨 2–60 个关键帧，最长 30 秒。没有自动拆图、IK、物理或已有 `.spine` 反向编辑。
- 每次提交只请求主控一次。**每阶段确认** 开启时会先询问。API 单次估算限额为 1 美元和配置限额中的较低值。CLI 仍可能使用订阅额度。无自动重试，取消不能撤销已发生的调用。若骨骼或动画无效，任务会失败，可补充说明再提交。此流程不使用生图、Tripo 或 3D 建模预算。
- 未提交的图层只在当前工程的编辑会话中保留。切换工程或工程目录、重载或退出前请保留原图和未发文字。已完成的 ZIP 保存在工程旁的 `work/workshop/`，可以再次下载。单独复制 `.mgem` 不含这些结果。活动任务会阻止更换工程目录。

## Spine 3.8.75 workshop

Configure the Master in **CLI · API Keys**. A local CLI needs a successful tool-free probe. Open a saved project and choose **Spine → Load lanternfish example** or select 1–32 uniquely named 8-bit RGBA PNG files exported at the same canvas size, up to 4096 pixels per side. Keep transparent margins. Use one layer per moving part and paint through occlusions. The workshop crops locally and preserves offsets. The combined cropped area must fit 16,777,216 pixels. Each PNG and the encoded request must fit 64 MiB each.

Arrange the layers from back to front. Describe orientation, joints, rigid pieces, flexible pieces, duration and loop timing in 1–1,600 characters. Try “Face right. Bob the body gently, flap the fin, and bend the tail with a delayed tip. Match the first and last poses of a two-second swim.” Select **Generate with Spine Master** or send once from the assistant panel.

The Master receives your brief, layer names, offsets and dimensions. PNGs stay local. Each submission makes one request, subject to **Confirm each stage** and the lower of the configured API estimate limit or USD 1. CLI subscription limits may apply. Cancellation cannot undo a prior call. Failed or interrupted calls are never retried automatically. The workshop does not split artwork or edit existing Spine projects.

The host builds rigid regions, two-bone weighted meshes, a default skin and linear rotation, translation and scale keys. The limits are 64 bones plus root, four clips up to 30 seconds each, and 60 keys per track. Use **Jobs → Preview** to scrub the animation and inspect joints. The preview is specific to these exports. Check mesh edges and loops in Spine before delivery.

Choose **Download ZIP**. Extract it and use **Import Data** in your own Spine Professional 3.8.75 editor with `skeleton.json` at scale 1. Keep `images/` alongside it. Save as a new project. Source layers and drafts are session-only. Finished results live in `work/workshop/` beside the project and are separate from the `.mgem` archive. Keep that folder when moving the project. Active jobs block library changes.

## 本地转换 / Optional local conversion

需 Node.js 22.19+ 和自己已配置好、可正常使用的 Spine 3.8.75。在仓库根目录或安装包的 `resources/app-core` 目录运行。只传入自己信任的工坊 ZIP、编辑器绝对路径和全新的输出目录，父目录需存在。命令不会通过工作台 HTTP 接口执行，MorphoGem 不附带 Spine。

Run from the repository root or the installed `resources/app-core` folder with Node.js 22.19+ and a working local Spine 3.8.75 editor. Supply its absolute path, a trusted workshop ZIP and a new directory under an existing parent. The editor is supplied by the user. The model and HTTP server cannot launch it.

```powershell
node scripts/spine-project.mjs "C:\Apps\Spine\Spine.exe" ".\swim-spine.zip" ".\Swim-v1"
```

| 结果 / Output | 用途 / Use |
| --- | --- |
| `character.spine` + `images/` | 在 Spine 中打开和编辑，移动时一起复制。Open in Spine and keep the images together. |
| `skeleton.json` | 原始工坊数据，可再次导入。Original workshop data for reimport. |
| `runtime/character.json`、`character.atlas`、PNG | 匹配 3.8 的运行时资源。Keep the JSON, atlas and all pages together for a compatible 3.8 runtime. |
| `export.json` | 此次导出设置。Editor export settings for this conversion. |

转换工具只创建新目录。先导入，再通过编辑器导出，核对版本、骨骼、插槽、网格结构、权重、关键帧和图集。失败时保留已生成的文件，修正后换一个新目录重试。实机验证使用原创灯笼鱼、回环模拟主控和 Windows 版 Spine Professional 3.8.75。往返保留 4 层、含根骨共 6 根骨骼、1 个加权网格、2 段动画、34 个轨道关键帧，并导出一张图集。未测试其他版本或游戏引擎。参见 [Spine 命令行](https://esotericsoftware.com/spine-command-line-interface) 和 [JSON 格式](https://esotericsoftware.com/spine-json-format)。

The converter refuses existing output directories. It imports, exports, then checks the version, hierarchy, slots, mesh topology, weights, keys and atlas. Partial files remain on failure. Use a different new folder for a retry. The Windows 3.8.75 Professional round trip used the original lanternfish and a local mock Master. It preserved four layers, six bones including root, one weighted mesh, two animations and 34 timeline keys, with one atlas page. Other Spine versions and game engine playback were not tested.

### 逐帧导出注意事项 / PNG sequences

本机额外测试 Spine 3.8.75 的命令行 PNG 序列导出时，30 fps 的前约一秒出现透明度异常。在一个独立制作、仅有单根骨骼和不透明矩形的对照工程中也能复现。原因尚未确定。本工具导出的 PNG 是图集。实测灯笼鱼图集与 4 张输入贴图的所有 alpha 值一致，66,996 个完全不透明像素的 RGB 全部一致。如需逐帧序列，请单独核对前几帧。

In a separate test, the local 3.8.75 command-line PNG sequence export showed unexpected transparency during roughly the first second at 30 fps. A separate opaque rectangle with a single bone reproduced it. The cause is unknown. The converter exports an atlas. The lanternfish atlas preserved every alpha value and all 66,996 opaque pixels' RGB values. Check the opening frames if exporting a sequence separately.
