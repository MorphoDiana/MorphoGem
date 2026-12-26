# MorphoGem 文档 / Documentation

[返回开发首页](../README.md) · [中文教程](TUTORIAL.zh-CN.md) · [English tutorial](TUTORIAL.en.md)

## 先做一个工程

第一次使用可以从[新建工程](TUTORIAL.zh-CN.md)开始，选择模板前先保存当前画布。如果只想体验表情和转头，请在 2.5D 视口加载内置演示。

| 遇到的问题 | 去哪里看 |
| --- | --- |
| 怎么选择 API 或 CLI，体检后如何继续任务？ | [Blender Agent 使用与排错](BLENDER_AGENT.zh-CN.md) |
| 怎样准备分层素材、绑定文件和审计结果？ | [2.5D 制作流程](../skills/morphogem-live2d-25d/SKILL.md) · [图层协议](../skills/morphogem-live2d-25d/references/layer-protocol.md) · [绑定协议](../skills/morphogem-live2d-25d/references/rig-contract.md) |
| 怎样从选中的横边生成发片、裙片骨链？ | [Blender 横边建链](BLENDER_CROSS_EDGE_CHAIN.md) |
| 怎样让 Agent 给分层 PNG 绑骨、蒙皮并制作动画？ | [Spine 3.8.75 工坊与本地转换 / Spine workshop](SPINE.md) |
| 怎么换工程目录、安装或升级？ | [Windows 桌面端](../desktop/README.md) |
| 怎样复测配置窗口响应和多目录切换？ | [桌面配置性能与工程隔离](DESKTOP_SETTINGS.zh-CN.md) |
| 内嵌 Tripo 怎样与外部工具配合？ | [Tripo 集成](../tripo_mcp/README.md) |

## 维护源码

- [环境、启动、打包与测试](../README.md)列出各模块的入口和运行条件。开发请使用 `dev`，`main` 只展示项目介绍。
- [Agent 工作指引](../AGENTS.md)梳理不同任务的命令入口。[主控协议 v1.1](MASTER_AGENT_DRIVER_SPEC.zh-CN.md)保存设计约定，开头列出实现进度与代码位置。
- [复杂硬表面建模复盘](WORKFLOW_RETROSPECTIVE_BLENDERMCP.md)记录一次 12 部件、18 实例的生产案例及当时的修复过程。
