# Blender Agent 与节点工作流

在 AI 主控台 → 主会话 → 主会话模式选择 **Blender Agent**，通过底部输入框发送指令。默认仍为节点工作流，Tripo、手动节点阶段和原有强制审计继续走原路径。使用前在设置中配置 Blender 和本地 CLI。图像诊断使用支持 NumPy、OpenCV 和 Pillow 的 Python。

示例：上传原画后发送「按主图先做整体白模。侧视图与主图冲突时以主图为准，重点核对开孔数量，完成后再上色。」无需先通过拆件确认或视图审计。Agent 可自由选择建模顺序，不调用节点调度器。点击独立的 Agent 预览节点观察模型和已发布的历史版本；查看旧版不会回退工作区。要实际回退可发送「列出检查点，选回上一个白模，保持主体不变，只修把手」。

## CLI 与 API 渠道

在「设置 → Blender Agent → CLI · API Keys」或主会话的 Blender Agent 模式下打开配置。

- **Blender Agent CLI**：选择 Antigravity、Claude Code、Codex、Gemini、Cursor、OpenCode、Qwen、Copilot 或自定义程序，填写路径和模型，点击「保存并设为默认」。不自动安装、注册或登录。原节点模式仍使用单独的 agy 设置。
- **自定义 CLI**：选用可信的可执行文件或 Node 脚本，参数按 JSON 字符串数组填写，如 `["--model","{model}","{prompt}"]`。无 `{prompt}` 时从标准输入接收提示，标准输出应为最终回复。参数不经过 shell，但会明文保存，不要写入密钥。不同 CLI 的工具权限和模型支持取决于本机版本。
- **API 渠道**：管理对话、图像、3D 和多模态服务的协议、地址、模型和 Key。连接测试、获取模型会请求填写的服务地址；Tripo 与 Meshy 的模型列表为预设。此处管理渠道并不等于所有生成任务已切换为对应云端 API。
- **绑定 Key**：默认不绑定。仅可将已启用的官方对话渠道绑定给协议匹配、从 PATH 检测到的 CLI。绑定前核实显示的程序路径；程序或入口文件更新后需重新确认。切勿向不信任的程序授权读取密钥。留空保留原 Key；切换地址或协议后须重新输入。重置内置渠道或删除自定义渠道可清除保存的 Key。
- CLI 配置和密钥分别保存在本机设置目录的 `agent-cli.json`、`ai-keys.json`，不写入 `.mgem`。Windows 使用当前用户的 DPAPI；其他平台使用独立的用户私有密钥文件。不会导入 Pro 的账号密码、登录态或授权。

## 进度与恢复

- 开启 Goal 后，只有本次运行已有经校验的构建或明确选中的版本，并收到完成标记，才报告完成。完成不是评分达标；关掉 Goal 时只运行一轮。
- 连续两轮没有可识别的改进，下一轮提示更换策略；连续四轮停滞则暂停。用户设置的轮数上限仍然生效。无可比视图时采用渲染变化判断，不以缺分阻塞。
- 项目目录的 `work/blender-agent/<输入摘要>/` 存放工作脚本、参考图、`selected.json`、`progress.jsonl` 和各版本目录。相同工程及输入图可续跑；更换输入图或移动工程路径会使用不同工作区。`.mgem` 保留发布的 FBX、脚本、可用贴图及预览，不包含整个工作目录。迁移时请另存工作目录。
- 原画和辅助视图均为参考。`refs.json` 只放可信的相机匹配图片。`iso` 是固定斜视相机，不自动拟合；只在有独立且视角匹配的参考图时使用。诊断中的局部框使用归一化 512 像素坐标，不代表已确认的三维缺陷。

## 局部结构与色差复核

- 续做旧工程可在主会话要求「先 inspect 当前版本，保留整体位置和尺寸，对照原画分部件修结构，再只给问题件补色」。`inspect` 只读取已导出 FBX，不执行旧建模脚本，不切换版本。新构建自动生成 `geometry/`、`part_review.json` 和有匹配参考时的 `part_review_*.png`。新版预览节点的「局部结构与色差对照」可以放大检查；「固有色」排除预览灯光与色调映射。
- 每行依次为参考、去贴图几何、渲染、差异。青色是附近没有明显法线或深度转折的参考边线，也可能只是涂装或阴影；粉色为上色阶段可比内部区域 ΔE76 ≥ 12 的像素。两者都不是独立测试分。仅依据当前视角可见网格归属，玻璃、薄片、遮挡和不一致参考需人工判断。Goal 模式遇到新版本的明显疑点时增加复核轮次，仍受总轮数限制。
- `node scripts/blender-agent.mjs coloring "MeshA,MeshB" "back,left"` 仅给指定网格从指定方向重投影；名称必须对应当前 FBX，方向必须在 `refs.json` 中。两个参数可省略，默认全件及全部正交视角。其他物体仍参与遮挡，未观察区域保留原有底色或贴图；只改变投影范围，不缩减审核视角。`iso` 不参与投影。

## 实现和验证

主控为子进程设置 `MORPHOGEM_AGENT_DIR` 和 `MORPHOGEM_AGENT_RUN`。`node scripts/blender-agent.mjs` 支持 `build [clay|coloring|material]`、`coloring`、`material`、`status`、`select <版本ID>`。使用后台 Blender，不连接正在编辑的 Blender 场景。`material` 将程序化材质保留在 `.blend`，FBX 使用可导出的底色或贴图，并非完整着色器烘焙。仅运行可信脚本；独立目录不是操作系统沙箱。

- `npm --prefix tripo_mcp ci` 后运行 `npm test`。
- `python -B scripts/test_agent_diagnostics.py -v` 验证局部细节诊断。
- 配置 `BLENDER` 为 Blender 可执行文件，设置 `MG_AGENT_REAL=1`、`MG_AGENT_LOOKDEV=1` 后运行 `node --test test/blender-agent.test.mjs`，本地模拟 agy 调用真实 Blender，检查构建、投色、材质、发布与回退。
