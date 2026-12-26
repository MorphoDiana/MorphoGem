# Windows Agent 材质首图计时

## 为什么首图特别慢

`scripts/agent-parallel.mjs` 允许两个部件同时进入材质阶段。`scripts/blender-agent.mjs` 的构建队列只串行执行生成脚本的 `build`。每次材质调用由 `server/server-sandbox.mjs` 启动独立 Blender，使用一次性 `LOCALAPPDATA`。FBX 导出时就会复制投影贴图，随后才添加双尺度 AO、倒角和粗糙度节点。贴图出现至首张 PNG 保存的间隔包含了整个渲染器初始化。

在本机，两个 Cycles OptiX 进程各自打开空的 `NVIDIA/OptixCache/optix7cache.db`，相同的两项 PTX 均未命中。从大模块 `ptx-9663308` 未命中，到输出 `kernel_optix_integrator_shade_surface_raytrace` 的编译统计再写入缓存，分别经过 150.25 和 143.81 秒。下一视角命中缓存。另起进程只复用各自测试生成的驱动缓存，首图也恢复到约 9 秒。历史记录的 248 秒是带其他负载时从启动到首图的总时长，没有该次的内核日志，无法逐秒归因。

Windows Agent 的材质快照和硬件体检现在优先选择 Cycles CUDA。本机直接使用 Blender 随附的 `kernel_sm_86.cubin.zst`。未枚举到 CUDA 时仍按 OptiX、CPU 的顺序选择，其他平台和普通节点工作流保持原顺序。同一组相机复用本进程的 CUDA 场景数据。设备支持时由 GPU 执行原 OpenImageDenoise，保留 High、Accurate 及颜色、反照率和法线输入。离开渲染循环即恢复临时设置，不把它们写进可编辑快照。各进程仍使用独立沙箱，资源限制和审核规则不变。

GPU 降噪开启后，若 Blender 抛出的 `RuntimeError` 含 `out of memory`、`denois` 或 `oidn`，关闭本轮启用的场景复用，当前视角以 CPU 执行同一降噪器重试一次，后续沿用。路径追踪仍用 CUDA。此分支以模拟异常验证，未人为耗尽显存，无法恢复驱动进程崩溃。实际硬件验证限于下列配置。

## 同机对照

Windows、Blender 5.2.4 LTS、RTX 3060 12 GiB、驱动 610.88、i7-10700F、32 GiB 内存。在已有桌面程序保持运行、未并跑回归套件的条件下，使用同一合成立方体、2048² 投影贴图、1024² RGBA、12 样本、原 PBR、三灯、合成和全部八个视角。冷启动指每个进程使用全新临时用户目录，保留系统文件缓存。下表为一次分阶段实测，单位秒，计时从启动监管进程到 PNG 落盘。两列中的斜线按同一部件顺序排列。

| 配置 | 部件数 | 首图 | 第八张 |
| --- | ---: | ---: | ---: |
| 原 OptiX 冷启动 | 1 | 136.28 | 166.87 |
| 原 OptiX 冷启动 | 2 | 158.13 / 150.42 | 207.89 / 203.18 |
| 原 OptiX 暖启动 | 1 | 6.75 | 38.14 |
| 原 OptiX 暖启动 | 2 | 9.34 / 9.20 | 68.92 / 68.93 |
| 只改用 CUDA，冷启动 | 1 | 6.12 | 38.58 |
| 只改用 CUDA，冷启动 | 2 | 10.34 / 10.45 | 69.12 / 69.16 |
| CUDA 加场景复用，冷启动 | 2 | 9.91 / 9.91 | 64.92 / 64.86 |
| CUDA 加场景复用和 GPU OIDN，冷启动 | 2 | 4.56 / 4.51 | 16.83 / 16.84 |

原双并行首图的日志可进一步分解。各段存在并发和取整，不能把相互重叠的统计相加。

| 环节 | 两个部件的耗时或时间点 |
| --- | --- |
| 监管进程启动至 Blender Python 入口 | 0.64 / 0.63 秒 |
| Python 模块导入、参数处理及 FBX 导入 | 约 0.17 秒 |
| PBR 准备、贴图复制和 FBX 导出 | 约 0.01 秒 |
| 设备枚举、灯光和合成节点搭建 | 约 0.02 秒 |
| 进入渲染至请求内核加载 | 约 0.9 秒，含 Cycles 设备初始化 |
| 大型 OptiX 模块未命中至插入 | 150.25 / 143.81 秒 |
| 材质着色器管理器更新 | 约 0.003 秒 |
| 12 样本路径追踪 | 0.55 / 0.54 秒 |
| CPU 降噪 | 4.03 / 2.99 秒 |
| 开始合成至保存完毕 | 0.58 / 0.44 秒，含保存 0.45 / 0.32 秒 |

每约 2 秒采集系统 CPU、Blender 工作集和 `nvidia-smi`。两进程同时编译区间整机 CPU 平均约 39%，GPU 平均约 17%，Blender 合计工作集峰值约 6 GiB。原版双并行采样和降噪阶段 CPU 平均约 92%，GPU 约 25%。优化后整组视角 CPU 平均约 42%，GPU 约 81%，显存占用峰值从 6325 增至 6713 MiB，含桌面程序。显存压力及驱动版本会影响实际收益。

## 画质与复现

逐视角解码旧版及新方案的八张 RGBA，排除双方都完全透明的背景。两部件的 RGB 通道平均绝对差分别为 0.05734 和 0.05738（0–255）。每组共 8,388,608 个像素，16 个抗锯齿边缘像素的 alpha 有差异，最大差 22，按 128 二值化有 1 个像素改变。透明边缘的未预乘 RGB 最大差 148，完全不透明区最大差 4。单独对照 CUDA 上的 CPU 与 GPU 降噪，alpha 相同，RGB 每通道最大差 1。跨后端有浮点与相交判定差异，不能要求 PNG 字节完全一致。

单独用下方基准跑最终代码，单部件首图冷、暖分别 2.61、2.57 秒。双并行冷启动 3.50 / 3.66 秒，暖启动 3.45 / 3.55 秒。此基准直接对立方体投影，前表的输入在投影前还经历一次 FBX 往返。用同一份直接投影的 FBX 再做 OptiX 与 CUDA 对照，八张图有 17 个 alpha 值变化，按 128 二值化完全一致，RGB 平均绝对差约 0.0575。

重新打开新旧 `.blend`，核对了分辨率、采样、反弹数、降噪参数、双尺度 AO、倒角、三灯、合成节点、色彩管理、网格和 UV 计数、打包的 2048² 贴图与临时设置恢复。两组快照上述参数一致。

在已准备好私有视觉包、Python 测试依赖并设置 `BLENDER` 的 Windows 源码目录运行。独立基准使用同一张合成色块生成投影立方体，直接拉起 Blender，另计进程启动和 PNG 时间，不含主控、监管器和审核。每次使用新的临时目录，打印目录位置并保留各部件的 `cycles.log`，其中 `MG_TIME` 为纳秒时间戳。仅 `--warm` 的第二轮复用本次对应的临时目录。对比时两次的 `--parts` 和 `--warm` 要一致。单部件将两条命令的 `--parts` 都改为 1。

```powershell
python -B test/python/bench_agent_material.py --parts 2 --warm --optix-first
python -B test/python/bench_agent_material.py --parts 2 --warm --compare "<上一条输出目录>"
python -B test/python/test_agent_render_engine.py
& $env:BLENDER -b --factory-startup --disable-autoexec --python-exit-code 1 -P test/python/test_agent_material.py
```

真实离线用例使用正式监管器与临时工程，包含模拟独立审核、盲审凭证、逐面和三轴验证、合并与发布到测试工程。项目阈值 75 只用于这条合成用例，同一证据再按默认阈值 90 复判。

该用例实测 302.47 秒。按 Windows 进程创建时间和各 PNG 最后写入时间计算，两个 `apply_material` 进程相隔 90 毫秒启动，首图分别 3.88 / 3.75 秒，第八张分别 15.84 / 15.80 秒。补充取消状态校验后，与全仓回归并跑再测为 322.28 秒。两次的白模综合分均为 92.9，上色 97，材质 79.2（脚本 74.5、独立模拟盲审 90）。两件均通过 75、未通过 90，合并一次并发布一份资产。历史端到端记录 679.25 秒的背景负载不同，不能将总时长之差全归于材质优化。

```powershell
$previous = $env:MG_AGENT_REAL
try {
    $env:MG_AGENT_REAL='1'
    node --test --test-name-pattern="two concurrent part pipelines join once" test/agent-parallel.test.mjs
} finally {
    $env:MG_AGENT_REAL=$previous
}
```
