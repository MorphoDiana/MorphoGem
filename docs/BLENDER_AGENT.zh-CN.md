# Blender Agent 与节点工作流

在 AI 主控台 → 主会话 → 主会话模式选择 **Blender Agent**，通过底部输入框发送指令。默认仍为节点工作流，Tripo、手动节点阶段和原有强制审计继续走原路径。使用前在设置中配置 agy 和 Blender。图像诊断使用支持 NumPy、OpenCV 和 Pillow 的 Python。

示例：上传原画后发送「按主图先做整体白模。侧视图与主图冲突时以主图为准，重点核对开孔数量，完成后再上色。」无需先通过拆件确认或视图审计。Agent 可自由选择建模顺序，不调用节点调度器。点击独立的 Agent 预览节点观察模型和已发布的历史版本；查看旧版不会回退工作区。要实际回退可发送「列出检查点，选回上一个白模，保持主体不变，只修把手」。

## 进度与恢复

- 开启 Goal 后，只有本次运行已有经校验的构建或明确选中的版本，并收到完成标记，才报告完成。完成不是评分达标；关掉 Goal 时只运行一轮。
- 连续两轮没有可识别的改进，下一轮提示更换策略；连续四轮停滞则暂停。用户设置的轮数上限仍然生效。无可比视图时采用渲染变化判断，不以缺分阻塞。
- 项目目录的 `work/blender-agent/<输入摘要>/` 存放工作脚本、参考图、`selected.json`、`progress.jsonl` 和各版本目录。相同工程及输入图可续跑；更换输入图或移动工程路径会使用不同工作区。`.mgem` 保留发布的 FBX、脚本、可用贴图及预览，不包含整个工作目录。迁移时请另存工作目录。
- 原画和辅助视图均为参考。`refs.json` 只放可信的相机匹配图片。`iso` 是固定斜视相机，不自动拟合；只在有独立且视角匹配的参考图时使用。诊断中的局部框使用归一化 512 像素坐标，不代表已确认的三维缺陷。

## 实现和验证

主控为子进程设置 `MORPHOGEM_AGENT_DIR` 和 `MORPHOGEM_AGENT_RUN`。`node scripts/blender-agent.mjs` 支持 `build [clay|coloring|material]`、`coloring`、`material`、`status`、`select <版本ID>`。使用后台 Blender，不连接正在编辑的 Blender 场景。`material` 将程序化材质保留在 `.blend`，FBX 使用可导出的底色或贴图，并非完整着色器烘焙。仅运行可信脚本；独立目录不是操作系统沙箱。

- `npm --prefix tripo_mcp ci` 后运行 `npm test`。
- `python -B scripts/test_agent_diagnostics.py -v` 验证局部细节诊断。
- 配置 `BLENDER` 为 Blender 可执行文件，设置 `MG_AGENT_REAL=1`、`MG_AGENT_LOOKDEV=1` 后运行 `node --test test/blender-agent.test.mjs`，本地模拟 agy 调用真实 Blender，检查构建、投色、材质、发布与回退。
