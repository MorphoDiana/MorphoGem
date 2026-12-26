# MorphoGem · Claude Code and cross-agent entry point

Read [AGENTS.md](AGENTS.md) first. Match the user's language, Simplified Chinese (`zh-CN`) or English (`en`). Preserve project archives, adjacent `work/` data and unrelated edits.

| Task | Start here |
| --- | --- |
| Configure the assistant, test CLI roles or resume a pending request | [Blender Agent 与统一主控](docs/BLENDER_AGENT.zh-CN.md) |
| Change Master tools, approval, runtime or recovery | [Frozen protocol and current implementation notes](docs/MASTER_AGENT_DRIVER_SPEC.zh-CN.md) and `test/master-*.test.mjs` |
| Work on selected graph nodes | Follow the node-specific skills in [AGENTS.md](AGENTS.md). Use [session sync](scripts/mgem-session.mjs) only when given a session request and [graph registration](scripts/node-graph-cli.mjs) for the assigned project. |
| Model and review Blender parts | [Blender modeling](skills/morphogem-blender-mcp-modeling/SKILL.md) and [Tripo integration](tripo_mcp/README.md) |
| Build a 2.5D avatar | [Live2D layers, rig and export](skills/morphogem-live2d-25d/SKILL.md) |
| Run or test from source | [Development README](README.md), [中文教程](docs/TUTORIAL.zh-CN.md) and [English tutorial](docs/TUTORIAL.en.md) |

Claude Code is one of the local CLI adapters. The selected executable, model and role must pass the host's capability check. A general coding session has no authority to approve production, spend credits or publish a Master task.
