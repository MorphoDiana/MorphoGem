# MorphoGem · Tripo Studio

桌面版内置 Tripo 工作区和本地守护进程。先在 **Tripo** 页完成登录，再从节点画布或主控会话提交建模任务。生成、重新贴图或绑骨可能消耗账号积分。遇到验证页面时，回到 Tripo 工作区按提示操作。任务结果未确定时先查看进度，避免重复提交。

## 桌面版与外部工具

平时在 MorphoGem 内工作无需手工配置 MCP。要把 Tripo 工具接入外部客户端，在桌面工具栏点 **MCP**，将复制的配置粘贴到支持 MCP 的客户端。保持 MorphoGem 运行。

复制的配置会指向本机的 `tripo_mcp/server.mjs`，并设置 `TRIPO_DAEMON_STATE_FILE`。安装版通过 Electron 运行脚本，开发版使用 Node.js。移动安装目录后请重新复制。仅在本机使用状态文件，避免把它随工程或日志分享。

这里的 `tripo-studio` 工具负责 Tripo 操作。主控设置中的外部 MCP 服务另行开关，详见 [Blender Agent 指南](../docs/BLENDER_AGENT.zh-CN.md)。

## 从源码使用 CLI

在仓库根目录运行。独立 CLI 默认使用 `tripo_mcp/.daemon-state.json`。如果需要与桌面版共用守护进程，请将环境变量 `TRIPO_DAEMON_STATE_FILE` 设为桌面端复制的配置中给出的路径。桌面版之外单独运行时，需按本机环境配置可用的 Tripo 工作区。

```powershell
npm ci --prefix tripo_mcp
node tripo_mcp/cli.mjs --help
node tripo_mcp/cli.mjs status
```

下面的命令会提交 **一个** 建模任务并导出结果。先准备四张方向一致的图片，将路径换成实际文件，确认模型参数和额度后再运行。

```powershell
node tripo_mcp/cli.mjs generate_and_export `
  --front ./views/front.png --left ./views/left.png `
  --right ./views/right.png --back ./views/back.png `
  --smart-mesh false --ai-model H3.5 --polycount 5000000 `
  --texture-quality 4K --pbr true --count 1 `
  --output-dir ./Exports --subdirs part-c1
```

每次 `generate` 只提交一次，`count` 固定为 1。一次 Smart Mesh 任务可能返回多个候选。组合命令按模型 ID 排序，只导出第一个。需要手选时，给 `generate` 加上 `--wait false`，保留返回的 `createdOpId`，再按原任务号等待，选择成功回执中的一个模型。

```powershell
node tripo_mcp/cli.mjs wait --created-op-id "<createdOpId>"
node tripo_mcp/cli.mjs export --previous-op-id "<createdOpId>" --model-id "<modelId>" --output-dir ./Exports
```

MCP 工具 `tripo_wait` 同样需要 `createdOpId`。不能用模型 ID 或工作区新出现的卡片判断某次任务已完成。遇到 `OUTCOME_UNKNOWN` 时，保留任务号并只读查询该任务。没有任务号时，先在 Tripo 工作区核对任务记录和积分，避免重复提交。导出后检查模型、贴图和下载记录。命令与参数详见 [CLI 帮助](cli.mjs)。
