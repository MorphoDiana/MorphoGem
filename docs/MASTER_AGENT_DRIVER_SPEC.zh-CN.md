# MorphoGem 主控 Agent 驱动架构 · v1.1 冻结实施规范

> **文档范围**　v1.1 设计以 2.6.0-beta.1 为历史基线。下节对照 2.6.0-beta.2 源码说明当前入口、能力条件和验证方式。线协议 `v:1`、账本 `schemaVersion:1` 和 `.mgem` 的 `version:2` 各自独立。
> **使用方法**　配置、运行与排错见[Blender Agent 与统一主控](BLENDER_AGENT.zh-CN.md)。第 2 章和第 4.5 节的迁移表记录旧实现。其余章节保留设计约束和验收标准。真实客户端、服务与设备的可用性以对应环境的实测结果为准。变更冻结决策须同步更新契约、兼容策略与测试。

**导航**　1 产品与决策 · 2 历史基线 · 3 控制面 · 4 状态与事务 · 5 运行时与 Worker · 6 绑定与交付 · 7 Skill · 8 交互 · 9 验收 · 10 实施与维护

## dev3.0 主控行为

新建模会话在生产意图下使用 `autoAdvance` 自动推进计划，整机全自动入口保留独立的 `automaticProduction` 预算和范围。分析请求、未授权费用、输入变更、质量失败和外部状态未知仍按原协议处理。显式旧版审批请求和已创建任务沿用对应的策略。

新选项 `confirmEachStage` 默认关闭。开启后，`BOM_READY` 等待开工确认。整机视图、部件阶段和交付准备阶段分别使用 `WHOLE_VIEWS_READY`、`STAGE_READY` 和 `DELIVERY_READY`。其中 `STAGE_READY` 包含 `stage`、`affected` 和审核通过的 `heads`，同一阶段的镜像与原件合并确认。继续时发送当前 `UserDecision`，中间阶段用 `scope: stage`，最终交付用 `scope: delivery`。暂停时保留已经完成的审核。

主控收到当前任务的 `modelingSettings`，宿主检查拆件数量、拓扑、成品面数和交付证据。动作、表情和绑定在 `/api/workshop/jobs` 单独调度，工坊助手不写入建模主控会话。

## 实现索引（2.6.0-beta.2）

| 关注点 | 代码入口与约束 |
| --- | --- |
| 对话与画布 | `public/agy-sessions-ui.mjs` 收集消息和确认，`public/studio-app.mjs` 区分自由对话、定向节点和精修。`server.mjs` 路由到 `server/server-agy-cli.mjs` 的 `executeMaster` 和 `createMasterHost`。定向节点保留五个阶段，2.5D 使用图节点注册协议。 |
| 任务与发布 | `server/server-master-controller.mjs`、`server/server-master-ledger.mjs`、`server/server-project-tx.mjs` 管理决策、事件、恢复与发布。`work/master/<taskId>/master-ledger.jsonl` 记录任务事实，`work/blender-agent/<workspaceKey>/` 保存检查点。`COMPLETED` 与已发布摘要共同标识生产完成，`exported` 仅表示导出完成。 |
| 工具与模型 | `scripts/master-schema.mjs` 与 §3.2 的 JSON 同步。`server/server-agent-runtime.mjs` 实现 API、CLI、模拟运行时与能力探测。调度与两类审核使用主控路由，制作使用 Worker 路由。Builder 仅收到上下文工具和当前阶段工具，两个审核角色没有工具。 |
| 生产 | `scripts/agent-parallel.mjs` 编译并结算单阶段任务。`server/server-blender-agent.mjs` 集成工作区、检查点与交付。`server/server-blender.mjs` 检查 Blender 及当前支持的 `cp313-win_amd64` 私有视觉包。生图预检另查 `scripts/agent-image.mjs:productionRoutes`。 |
| 扩展 | `server/server-project-skills.mjs` 处理项目组 Skill。`server/server-mcp-host.mjs` 提供默认关闭的本机回环服务，独立于受控 CLI 逐轮使用的 `scripts/master-mcp-bridge.mjs`。 |

### 能力探测与待续任务

1. 配置页通过 `POST /api/ai-config` 的 `vision-probe` 操作显式发起实测。API 以渠道指纹和运行时构建号区分，探测记录在进程内有效 30 分钟。CLI 的 `probeRoutes: true` 对解析出的主控和 Worker 分配四个角色。程序路径或内容、模型、参数模板、配置与角色参与能力身份计算。
2. CLI 未通过时可返回 `goalStatus=runtime_incompatible`。`GET /api/master/status` 可在原任务上刷新 `runtimeSummary.capabilityStatus`。刷新待实测任务不会启动未经确认的客户端，也不会消费待处理消息。
3. 「一键实测 CLI 并继续」在实测前记录工程、任务、修订号与日志长度。全部角色通过且记录仍匹配时，前端检查工程切换和未保存编辑，再向 `POST /api/agy/master/run` 发送 `blenderAgent: true` 与 `resumeTaskId`。后端按当前工程查找原任务并消费待处理事件，使用账本里的原文和语言。已消费或终态的重放不新增决策轮。显式暂停、换版或费用确认仍须走相应的可信事件。
4. 统一主控生图在无显式排序时选首个可用的兼容 HTTPS 生图 API。使用订阅生图需要在顺序中加入 Codex 或 agy。显式排序先排除不可用条目，已发出请求后仅确认容量问题时才尝试下一项。每次调用独立计量。

对应回归见 `test/agent-config.test.mjs`、`test/agent-image.test.mjs`、`test/master-runtime.test.mjs` 和 §9.1。

## 1. 产品定位、核心目标与总体架构

### 1.1 分层产品边界（D01）

MorphoGem 面向 3D 游戏美术和技术美术（TA）。美术在同一窗口上传原画、讨论拆件、确认成本、审看结果、局部精修并导出 FBX/GLB。所有文案只提供简体中文与英文。安装与升级保持单用户免提权，保留工程、导出、Mod 和登录数据。

| 用户目标 | 最小条件 | 宿主承诺 |
|---|---|---|
| API 对话、看图、拆件规划 | 安装 MorphoGem，配置可用 API，图像任务需通过视觉探测 | **零外部运行时依赖**。无外部 CLI、系统 Node、系统 Python、Blender 或 Tripo 登录也可运行。宿主自行解码参考、绘制比例图、注入首轮图块、保存首份 BOM 并显示确认卡 |
| 完整 3D 生产 | 已配置并通过体检的 Blender 及其 Python、私有视觉包、所需执行隔离和模型能力 | 在派工前列出缺项。只为涉及 Tripo 的路线检查登录与付费许可。体检失败保留对话、BOM 和已验收据 |
| 订阅 CLI、项目组共享、外部编排 | 各自显式启用并通过对应门禁 | 双轨共用同一任务与裁决。外部编辑器、复制提示词、公共 MCP 服务均不作为美术入口依赖 |

首轮由 `scheduler` 看主 `source_image` 与启用的比例标尺，直接提出 `plan.proposedBom`。宿主核验并落 `BOM_READY`。只问方案时停在确认卡，已授权且无歧义的生产可自动推进。每次交权从磁盘事实和未决事件重建上下文，模型文字没有派工、评分、扣费或交付效力。

### 1.2 总体架构与运行时取舍

`MasterController` 独占状态写入、授权、预算、验收及发布。轨道 A 只内嵌 `pi-ai` 与 `pi-agent-core` 的模型协议和工具循环，升级 Electron 并用 `utilityProcess.fork` 运行独立 bundle。轨道 B 保留外部 CLI 原生登录，仅按实测能力开放每轮私有 stdio MCP。两轨可按角色组合。完整 Coding Agent、`pi-rs` 和 Pisper 反连会引入额外工具或第二套主控状态，不纳入产品依赖。`dsh` 作为可选 CLI 单独验收。

```mermaid
flowchart TD
    UI["美术 · 对话抽屉 / 确认卡 / 3D 视口"] <-->|"可信 UI 事件 / 脱敏 SSE"| MC
    subgraph Host["MorphoGem 宿主 · 唯一写者与裁决者"]
        MC["MasterController · 十动作与四角色鉴权"]
        L["项目事务锁 / 事件与费用账本 / 唤醒队列"]
        V["输入版本 / 活动绑定 / Skill 约束"]
        Q["单阶段调度 / 独立审计 / 验证发布"]
        MC <--> L
        MC --> V
        MC --> Q
        Q --> L
        L -->|"里程碑、用户决定、生产结算"| MC
        P["宿主 API 代理 · 凭据只在此注入"]
    end
    MC <-->|"AgentRuntime · 图块与工具"| A["A · Electron utilityProcess / pi"]
    A <--> P
    MC <-->|"每轮私有 stdio MCP"| B["B · 订阅 CLI / 原生登录"]
    Q --> C["Blender 两级执行 / 私有视觉包"]
    Q --> T["Tripo daemon · 逐操作对账"]
    Q --> F["不可变收据 / .mgem 暂存与发布"]
```

### 1.3 冻结决策索引

| 决策 | 实施落点 | 决策 | 实施落点 |
|---|---|---|---|
| D01 产品分层 | §1.1、§5.4 | D13 四角色结果 | §5.1 |
| D02 首轮图块与输入检索 | §3.3、§5.4 | D14 Builder 五工具 | §5.5 |
| D03 首份 BOM 与确认 | §3.2、§4.2 | D15 Electron 与 pi | §5.2 |
| D04 三级 Schema | §3.2 | D16 Blender Python 视觉包 | §5.4 |
| D05 标量、容量与并发 | §3.2、§3.4 | D17 非提权 Blender | §5.6 |
| D06 快照导出 | §3.3、§4.3 | D18 CLI 登录与工具边界 | §5.3 |
| D07 类型化证据与错误 | §3.3、§3.5、§8.1 | D19 工作区与语义身份 | §6.1、§6.4 |
| D08 四类动作与双计数 | §3.3–3.4 | D20 跨 BOM 绑定与交付 | §6.1、§6.3 |
| D09 四维计量与预留 | §3.4 | D21 Tripo 逐操作提交 | §4.3、§6.2 |
| D10 可信事件与唤醒 | §4.1–4.2 | D22 全阶段审核与补审 | §6.5 |
| D11 统一锁与发布 | §4.3 | D23 结构约束与版本 | §7.3 |
| D12 单阶段调度 | §4.5 | D24 开发退出与上线 | §9–10 |

---

## 2. 迁移前代码基线与主会话失能根因审计

以下是 2026-12-25、2.6.0-beta.1 的迁移前记录。文件名已按当前目录标注，旧符号用于查找历史行为。
- **统一对话入口**　`public/agy-sessions-ui.mjs` 已移除子会话标签与 Goal 开关，自由输入调用 `runAgyMaster({userMessage, blenderAgent: true})`，默认开启 Goal，最多 12 轮。
- **柔体与硬表面分流**　`server/server-blender-agent.mjs` 和 `scripts/agent-tripo.mjs` 按 BOM 的 `surfaceType` 区分 `organic` 和 `hard_surface`。柔体四视图送 Tripo，硬表面经 Blender 白模后由 Tripo 或本地 Blender 上色。支持 `proportionSpec` 标尺及 3D 视口回写。
- **内置加密渠道与生图**：`server/server-ai-keys.mjs`（DPAPI / AES-256-GCM 加密 `ai-keys.json`）与 `scripts/agent-image.mjs` 已具备直连 API 渠道生图能力。

下表保留迁移前的问题和设计动机。排查当前行为时先核对本页的实现索引。

| 现有入口 | 可复核行为 | 必须消除的风险 |
|---|---|---|
| `server/server-blender-agent.mjs:schedulerPrompt` | 只给文件名，禁止看图和工具，仅允许三种注释标记 | 首轮缺视觉依据，无法自主提出可验证清单 |
| `server/server-agy-cli.mjs:executeMaster` | 将首轮派发回复锁进 `let plan`，后续 `if (!direct \|\| !plan)` 跳过主控，合体与修复自循环 | 失败、停滞和换版没有决策机会 |
| `runSingleAgyTurn`、`scripts/agent-worker-cli.mjs:workerInvocation` | 以 `audit:readOnly` 混用调度与审计策略，清空会话，部分 CLI 整段缓冲，agy 另有目录挂载 | 决策连续性依赖 CLI 历史，无法落实分角色授权 |
| `server/server-agent-config.mjs:credentials`、`server/server-ai-keys.mjs` | CLI 官方密钥绑定与宿主已有的多渠道配置分离 | 缺少受控 API 主控和 Worker 调用路径 |
| `server/server-mods.mjs:promptRules`、`public/node-graph-prompts.mjs` | 旧节点提示引用规则，混合管线缺统一解析器 | 经验无法按组复用，文字约束无法验收 |
| `scripts/agent-artifacts.mjs:checkPlacement`、`agent-parallel.mjs`、`agent-route.mjs` | 旧元数据按向量校验，装配消费标量，并行分支可能回落为 1 | 合法缩放丢失，需双读单写和旧哈希兼容 |
| `scripts/agent-projection.mjs`、`server/server-ai-session.mjs`、`scripts/agent-export.mjs:ranked` | 发布锁和 UI 存档锁分离，候选临时生成 UUID，排名取展示 Trace | 并发覆盖、重试重复发布、老件漏导 |
| `scripts/agent-tripo.mjs:runPart`、`tripo_mcp/daemon.mjs`、`src/tripo-postprocess.mjs:runRetexture` | 组合操作遍历候选，未捕获任务号可再次点击，等待结束可落入导出 | 单个上层调用可能多次扣费或误报成功 |

---

## 3. 统一宿主控制面与 10 动作契约（Control Plane）

### 3.1 边界与寻址

本章冻结控制面线协议 `v:1`。`MasterController`、`AgentRuntime`、事件与接口均为目标设计。实现先覆盖 `server/server-agy-cli.mjs` 的 `executeMaster` 中 `direct` 分支。非 `direct` 的节点图工作流继续使用 `buildMasterSessionPrompt`，不得把画布节点状态当作 Blender 检查点。

宿主是唯一写入者。建议以 `MasterController.handle(context, request)` 作为 ESM 入口，桌面 IPC、API 工具和本地 MCP 共用一份校验器、权限表、事务队列和结果序列化器。受信任的项目打开流程在确认活动项目、用户意图和上限后创建或重新附着 `taskId`，返回 `projectId/taskId`。`projectId` 是宿主登记的不透明标识，映射到活动项目实例及 `inputs().projectId`，禁止按入参拼目录。`taskId` 跨轮、跨轨稳定，区别于 `createBlenderRun().run`、部件 `runId` 和 CLI 会话号。

`context` 由宿主生成，绑定活动窗口、用户、项目实例、任务、角色、允许动作及对象、当前租约代次 `epoch`、过期时间和已确认的用户授权。参数不接收路径、服务地址、凭据、任意命令、质量分、父指针或授权位。请求文本、BOM、Skill、工具结果和图片文字均为不可信数据。工具名固定 `master_<action>`，由适配器注入对应 `action`，包内动作冲突直接拒绝。不得对模型回复扫描关键字后绕开控制面。

### 3.2 三级入参与 Canonical JSON Schema（D03–D05）

1. **供应商降级扁平工具 Schema**。每个 `master_<action>` 只暴露该动作的扁平参数、适用的 `expectedRevision/idempotencyKey`。构建时按能力展开引用、枚举和分支，不能表达嵌套对象时用显式映射的 `proposedBomJson` 等单个 JSON 字符串。禁止同时提交两个表示。该层可放宽表达能力，不能增加权限。例如只支持扁平字符串的渠道将 `budgetJson`、`proposedBomJson` 和 `partIdsJson` 分别还原成 `budget`、`proposedBom` 和 `partIds`，只解码一次，缺省字段保持缺省。
2. **适配器归一化层**。先认证通道、限速、校验完整帧，再严格解析、还原声明过的字段。宿主从可信上下文注入 `v/projectId/taskId/action`，拒绝模型自带的这些字段。适配器可代持跨重传稳定的幂等键，须绑定原调用与已观测版本，不可自动把冲突更新为最新版本。API、CLI 和 UI 共享映射样例。
3. **宿主裁决层**。以下唯一 Draft 2020-12 根模式由 `Ajv2020({strict:true})` 编译。随后做权限、对象归属、输入、版本、状态、路由、金额和磁盘事实校验。禁止强制类型转换、删除字段、默认授予权限、执行非本地引用。兼容旧磁盘记录的转换不适用于新动作。

两侧请求分别限制为 UTF-8 **512 KiB**，包括外层转义与归一化后的完整信封。单对象、合计嵌套至多 16 层，拒绝重复键、非有限数、不安全整数、无效 Unicode、尾随数据和未知字段。按实际字节检查，图片块另走 §5.1。`bomPart.description` 至多 500 字符，64 件满载中文的首份与修订请求均须实测严格小于上限。`placement.position` 为米，`rotation` 为 XYZ 角度，`scale` 为单一正数 `0 < s ≤ 1000`，省略为 1。旧记录先按旧字节验证，再仅将等值正数组 `[s,s,s]` 折算为合法标量，非等值、越界或负值阻断并要求修订。同步迁移 `checkPlacement`、并行、路由与 `atomic_blender_mcp/agent_assembly.py`，禁止静默回落或改写旧收据。

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "additionalProperties": false,
  "required": ["v","projectId","taskId","action","args"],
  "properties": {
    "v": {"const":1},
    "projectId": {"$ref":"#/$defs/key"},
    "taskId": {"$ref":"#/$defs/uuid"},
    "action": {"enum":["status","inspect","plan","advance","pause","revise","select","verify","export","skill"]},
    "args": {"type":"object"},
    "expectedRevision": {"$ref":"#/$defs/counter"},
    "idempotencyKey": {"$ref":"#/$defs/uuid"}
  },
  "oneOf": [
    {"properties":{"action":{"const":"status"},"args":{"$ref":"#/$defs/status"}}},
    {"properties":{"action":{"const":"inspect"},"args":{"$ref":"#/$defs/inspect"}}},
    {"properties":{"action":{"const":"plan"},"args":{"$ref":"#/$defs/plan"}}},
    {"properties":{"action":{"const":"advance"},"args":{"$ref":"#/$defs/advance"}}},
    {"properties":{"action":{"const":"pause"},"args":{"$ref":"#/$defs/pause"}}},
    {"properties":{"action":{"const":"revise"},"args":{"$ref":"#/$defs/revise"}}},
    {"properties":{"action":{"const":"select"},"args":{"$ref":"#/$defs/select"}}},
    {"properties":{"action":{"const":"verify"},"args":{"$ref":"#/$defs/verify"}}},
    {"properties":{"action":{"const":"export"},"args":{"$ref":"#/$defs/export"}}},
    {"properties":{"action":{"const":"skill"},"args":{"$ref":"#/$defs/skill"}}}
  ],
  "if": {
    "anyOf": [
      {"properties":{"action":{"enum":["status","inspect"]}}},
      {
        "properties": {
          "action": {"const":"skill"},
          "args": {"type":"object","properties":{"op":{"enum":["list","read"]}},"required":["op"]}
        }
      }
    ]
  },
  "then": {"properties":{"idempotencyKey":false}},
  "else": {"properties":{"expectedRevision":true,"idempotencyKey":true},"required":["expectedRevision","idempotencyKey"]},
  "$defs": {
    "uuid": {"type":"string","pattern":"^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$"},
    "key": {"type":"string","pattern":"^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$"},
    "part": {"$ref":"#/$defs/key"},
    "hash": {"type":"string","pattern":"^[a-f0-9]{64}$"},
    "counter": {"type":"integer","minimum":0,"maximum":9007199254740991},
    "message": {"type":"string","minLength":1,"maxLength":2000},
    "stage": {
      "enum": [
        "bom",
        "whole_views",
        "part_design",
        "part_views",
        "clay",
        "coloring",
        "material",
        "tripo_mesh",
        "tripo_retexture",
        "assembly",
        "final"
      ]
    },
    "budget": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "maxDecisionTurns",
        "maxModelRequests",
        "maxToolCalls",
        "maxJobs",
        "maxParallel",
        "maxAttemptsPerStage",
        "maxTokens",
        "maxImages",
        "maxTripoCalls",
        "maxCostMicros",
        "maxActiveMs"
      ],
      "properties": {
        "maxModelRequests": {"type":"integer","minimum":1,"maximum":65536},
        "maxToolCalls": {"type":"integer","minimum":1,"maximum":65536},
        "maxDecisionTurns": {"type":"integer","minimum":1,"maximum":128},
        "maxJobs": {"type":"integer","minimum":1,"maximum":4096},
        "maxParallel": {"type":"integer","minimum":1,"maximum":64},
        "maxAttemptsPerStage": {"type":"integer","minimum":1,"maximum":128},
        "maxTokens": {"type":"integer","minimum":1,"maximum":100000000},
        "maxImages": {"type":"integer","minimum":0,"maximum":4096},
        "maxTripoCalls": {"type":"integer","minimum":0,"maximum":4096},
        "maxCostMicros": {"type":"integer","minimum":0,"maximum":1000000000000},
        "maxActiveMs": {"type":"integer","minimum":1,"maximum":86400000}
      }
    },
    "viewBoxes": {"type":"array","minItems":1,"maxItems":16,
      "items":{"type":"array","minItems":4,"maxItems":4,"items":{"type":"number","minimum":0,"maximum":1}}},
    "placement": {
      "type": "object",
      "additionalProperties": false,
      "required": ["position"],
      "properties": {
        "position": {"type":"array","minItems":3,"maxItems":3,"items":{"type":"number","minimum":-10000,"maximum":10000}},
        "rotation": {"type":"array","minItems":3,"maxItems":3,"items":{"type":"number","minimum":-3600,"maximum":3600}},
        "scale": {"type":"number","exclusiveMinimum":0,"maximum":1000}
      }
    },
    "bomPart": {
      "type": "object",
      "additionalProperties": false,
      "required": ["id","name","surfaceType"],
      "properties": {
        "id": {"$ref":"#/$defs/part"},
        "name": {"type":"string","minLength":1,"maxLength":120},
        "surfaceType": {"enum":["organic","hard_surface"]},
        "description": {"type":"string","minLength":1,"maxLength":500},
        "mountBase": {"type":"string","minLength":1,"maxLength":240},
        "dimensions": {
          "type": "array",
          "minItems": 3,
          "maxItems": 3,
          "items": {"type":"number","minimum":0,"maximum":10000,"exclusiveMinimum":0}
        },
        "size": {"type":"number","exclusiveMinimum":0,"maximum":10000},
        "relativeSize": {"type":"number","exclusiveMinimum":0,"maximum":1.5},
        "placement": {"$ref":"#/$defs/placement"},
        "mirrorOf": {"$ref":"#/$defs/part"},
        "mirrorAxis": {"enum":["x","y","z"]}
      }
    },
    "status": {
      "type": "object",
      "additionalProperties": false,
      "required": [],
      "properties": {"afterSeq":{"$ref":"#/$defs/counter"},"limit":{"type":"integer","minimum":1,"maximum":100}}
    },
    "inspect": {
      "oneOf": [
        {
          "type": "object",
          "additionalProperties": false,
          "required": ["kind","inputId"],
          "properties": {"kind":{"const":"input"},"inputId":{"$ref":"#/$defs/key"}}
        },
        {
          "type": "object",
          "additionalProperties": false,
          "required": ["kind","id"],
          "properties": {
            "kind": {"const":"checkpoint"},
            "id": {"$ref":"#/$defs/uuid"},
            "include": {
              "type": "array",
              "items": {"enum":["receipt","quality","lineage","previews"]},
              "minItems": 1,
              "maxItems": 4,
              "uniqueItems": true
            }
          }
        },
        {
          "type": "object",
          "additionalProperties": false,
          "required": ["kind","partId"],
          "properties": {"kind":{"const":"part"},"partId":{"$ref":"#/$defs/part"}}
        },
        {
          "type": "object",
          "additionalProperties": false,
          "required": ["kind","operationId"],
          "properties": {"kind":{"const":"operation"},"operationId":{"$ref":"#/$defs/uuid"}}
        },
        {
          "type": "object",
          "additionalProperties": false,
          "required": ["kind","decisionId"],
          "properties": {"kind":{"const":"milestone"},"decisionId":{"$ref":"#/$defs/uuid"}}
        }
      ]
    },
    "plan": {
      "type": "object",
      "additionalProperties": false,
      "required": ["goal","target","wholeViews","budget","intent","bomConfirmation"],
      "properties": {
        "intent": {"enum":["analysis_only","production"]},
        "bomConfirmation": {"enum":["required","auto"]},
        "proposedBom": {
          "type":"object",
          "additionalProperties":false,
          "required":["parts"],
          "properties":{
            "parts":{"type":"array","items":{"$ref":"#/$defs/bomPart"},"minItems":1,"maxItems":64,"uniqueItems":true},
            "dimensions":{"type":"array","minItems":3,"maxItems":3,"items":{"type":"number","exclusiveMinimum":0,"maximum":10000}},
            "summary":{"$ref":"#/$defs/message"}
          }
        },
        "goal": {"$ref":"#/$defs/message"},
        "target": {"$ref":"#/$defs/stage"},
        "partIds": {"type":"array","items":{"$ref":"#/$defs/part"},"minItems":1,"maxItems":64,"uniqueItems":true},
        "wholeViews": {"enum":["required","skip"]},
        "budget": {"$ref":"#/$defs/budget"}
      }
    },
    "advance": {
      "type": "object",
      "additionalProperties": false,
      "required": ["planId","until","maxJobs"],
      "properties": {
        "planId": {"$ref":"#/$defs/uuid"},
        "until": {"enum":["next_milestone","one_stage"]},
        "maxJobs": {"type":"integer","minimum":1,"maximum":4096},
        "partIds": {"type":"array","items":{"$ref":"#/$defs/part"},"minItems":1,"maxItems":64,"uniqueItems":true},
        "decisionId": {"$ref":"#/$defs/uuid"}
      }
    },
    "pause": {
      "type": "object",
      "additionalProperties": false,
      "required": ["mode","reason"],
      "properties": {"mode":{"enum":["drain","cancel"]},"reason":{"$ref":"#/$defs/message"}}
    },
    "revise": {
      "oneOf": [
        {
          "type": "object",
          "additionalProperties": false,
          "required": ["kind","baseId","parts","reason"],
          "properties": {
            "kind": {"const":"bom"},
            "baseId": {"$ref":"#/$defs/uuid"},
            "parts": {"type":"array","items":{"$ref":"#/$defs/bomPart"},"minItems":1,"maxItems":64,"uniqueItems":true},
            "dimensions": {
              "type": "array",
              "minItems": 3,
              "maxItems": 3,
              "items": {"type":"number","minimum":0,"maximum":10000,"exclusiveMinimum":0}
            },
            "reason": {"$ref":"#/$defs/message"}
          }
        },
        {
          "type": "object",
          "additionalProperties": false,
          "required": ["kind","partIds","surfaceType","reason"],
          "properties": {
            "kind": {"const":"route"},
            "partIds": {"type":"array","items":{"$ref":"#/$defs/part"},"minItems":1,"maxItems":64,"uniqueItems":true},
            "surfaceType": {"enum":["organic","hard_surface"]},
            "reason": {"$ref":"#/$defs/message"}
          }
        },
        {
          "type": "object",
          "additionalProperties": false,
          "required": ["kind","stage","brief","reason"],
          "properties": {
            "kind": {"const":"strategy"},
            "baseId": {"$ref":"#/$defs/uuid"},
            "materialSettings": {
              "type":"object","additionalProperties":false,"minProperties":1,
              "properties":{
                "roughness":{"type":"number","minimum":0,"maximum":1},
                "specular":{"type":"number","minimum":0,"maximum":1},
                "metallic":{"type":"number","minimum":0,"maximum":1}
              }
            },
            "viewEdit": {
              "type":"object","additionalProperties":false,"required":["redrawViews"],
              "properties":{
                "redrawViews":{"type":"array","minItems":1,"maxItems":6,"uniqueItems":true,
                  "items":{"enum":["front","left","right","back","top","bottom"]}},
                "redrawBoxes":{"type":"object","additionalProperties":false,"properties":{
                  "front":{"$ref":"#/$defs/viewBoxes"},"left":{"$ref":"#/$defs/viewBoxes"},
                  "right":{"$ref":"#/$defs/viewBoxes"},"back":{"$ref":"#/$defs/viewBoxes"},
                  "top":{"$ref":"#/$defs/viewBoxes"},"bottom":{"$ref":"#/$defs/viewBoxes"}
                }}
              }
            },
            "geometryEdits":{"type":"array","minItems":1,"maxItems":32,"items":{
              "type":"object","additionalProperties":false,"required":["operationId","meshName","op","params"],
              "properties":{
                "operationId":{"type":"string","pattern":"^[A-Za-z][A-Za-z0-9_-]{0,63}$"},
                "meshName":{"type":"string","minLength":1,"maxLength":255},
                "op":{"enum":["translate","rotate","scale","bevel"]},
                "params":{"type":"object","additionalProperties":false,"properties":{
                  "x":{"type":"number"},"y":{"type":"number"},"z":{"type":"number"},
                  "width":{"type":"number","minimum":0.000001,"maximum":100},
                  "segments":{"type":"integer","minimum":1,"maximum":12}
                }}
              }
            }},
            "partIds": {"type":"array","items":{"$ref":"#/$defs/part"},"minItems":1,"maxItems":64,"uniqueItems":true},
            "stage": {"$ref":"#/$defs/stage"},
            "brief": {"$ref":"#/$defs/message"},
            "reason": {"$ref":"#/$defs/message"}
          }
        },
        {
          "type": "object",
          "additionalProperties": false,
          "required": ["kind","inputDigest","reason"],
          "properties": {"kind":{"const":"inputs"},"inputDigest":{"$ref":"#/$defs/hash"},"reason":{"$ref":"#/$defs/message"}}
        }
      ]
    },
    "select": {
      "type": "object",
      "additionalProperties": false,
      "required": ["checkpointId","scope","reason"],
      "if": {"properties":{"scope":{"const":"part"}}},
      "then": {"properties":{"partId":{"$ref":"#/$defs/part"}},"required":["partId"]},
      "else": {"properties":{"partId":false}},
      "properties": {
        "checkpointId": {"$ref":"#/$defs/uuid"},
        "scope": {"enum":["part","root"]},
        "partId": {"$ref":"#/$defs/part"},
        "reason": {"$ref":"#/$defs/message"}
      }
    },
    "verify": {
      "type": "object",
      "additionalProperties": false,
      "required": ["checkpointId","scope","evidenceDigest"],
      "properties": {
        "checkpointId": {"$ref":"#/$defs/uuid"},
        "scope": {"enum":["stage","delivery"]},
        "evidenceDigest": {"$ref":"#/$defs/hash"}
      }
    },
    "export": {
      "oneOf": [
        {
          "type": "object",
          "additionalProperties": false,
          "required": ["mode","ids","formats"],
          "properties": {
            "mode": {"const":"ids"},
            "ids": {"type":"array","items":{"$ref":"#/$defs/uuid"},"minItems":1,"maxItems":32,"uniqueItems":true},
            "formats": {"type":"array","items":{"enum":["fbx","glb"]},"minItems":1,"maxItems":2,"uniqueItems":true},
            "includeVetoed": {"type":"boolean"}
          }
        },
        {
          "type": "object",
          "additionalProperties": false,
          "required": ["mode","count","formats"],
          "properties": {
            "mode": {"const":"top_n"},
            "count": {"type":"integer","minimum":1,"maximum":32},
            "formats": {"type":"array","items":{"enum":["fbx","glb"]},"minItems":1,"maxItems":2,"uniqueItems":true},
            "stages": {
              "type": "array",
              "items": {"enum":["clay","coloring","material","tripo_mesh","tripo_retexture","assembly","final","lowpoly"]},
              "minItems": 1,
              "maxItems": 8,
              "uniqueItems": true
            },
            "partIds": {"type":"array","items":{"$ref":"#/$defs/part"},"minItems":1,"maxItems":32,"uniqueItems":true},
            "dedupeByPart": {"type":"boolean"},
            "includeVetoed": {"type":"boolean"}
          }
        }
      ]
    },
    "skill": {
      "oneOf": [
        {
          "type": "object",
          "additionalProperties": false,
          "required": ["op"],
          "properties": {"op":{"const":"list"},"stage":{"$ref":"#/$defs/stage"}}
        },
        {
          "type": "object",
          "additionalProperties": false,
          "required": ["op","skillId","version"],
          "properties": {"op":{"const":"read"},"skillId":{"$ref":"#/$defs/key"},"version":{"$ref":"#/$defs/hash"}}
        },
        {
          "type": "object",
          "additionalProperties": false,
          "required": ["op","stage","title","content","evidenceIds"],
          "properties": {
            "op": {"const":"propose"},
            "stage": {"$ref":"#/$defs/stage"},
            "title": {"type":"string","minLength":1,"maxLength":120},
            "content": {"type":"string","minLength":1,"maxLength":8192},
            "evidenceIds": {"type":"array","items":{"$ref":"#/$defs/uuid"},"minItems":1,"maxItems":8,"uniqueItems":true}
          }
        }
      ]
    }
  }
}
```

### 3.3 响应、权限与动作语义

响应为以下判别联合。`UUID`、`Key`、`Hash`、`N` 分别对应上文 `uuid/key/hash/counter`，`?` 表示允许缺省，`null` 仅用于明确标注的字段。所有时间点为 UTC RFC 3339，所有摘要均为小写 SHA-256。成功对象必须包含对应的 `data`，失败对象只含 `error` 及公共字段。无权访问或无法解析时不回显对象存在性，`action/revision/seq` 可以为 `null`。

```ts
type Common = {
  v: 1, requestId: UUID, action: Action | null, revision: N | null, seq: N | null,
  replayed: boolean
}
type Reply<A extends Action> = Common & (
  | {ok:true, action:A, projectId:Key, taskId:UUID, revision:N, seq:N, data:Result[A]}
  | {ok:false, error:{code:Code, message:string, retryable:boolean,
      field?:string, currentRevision?:N, operationId?:UUID, retryAfterMs?:N}}
)
type Head = {id:UUID, stage:Stage, partId?:Key, digest:Hash, passed:boolean}
type Preview = {blobId:UUID, sha256:Hash, mime:"image/png"|"image/jpeg"|"image/webp",
                width:N, height:N, expiresAt:string}
type Input = {inputId:Key, role:"source_image"|"style_ref"|"ratio_ref"|"mask_ref"|
              "part_design"|"part_views"|"balance_views"|"proportion_ruler_guide",
              primary:boolean, view?:ViewRole, label:string, summary:string, sha256:Hash,
              width:N, height:N, injected:boolean}
type ViewRole = "design"|"front"|"left"|"right"|"back"|"top"|"bottom"|"iso"
type Shot = {role:ViewRole, preview:Preview, partId?:Key}
type Compare = {partId:Key|null, stage:Stage, previous:Head|null, current:Head|null,
                reference:Shot[], before:Shot[], after:Shot[], board:Preview|null,
                reasons:Code[], defects:string[], scoreDelta:number|null, missingDelta:number|null}
type Component = {partId:Key, name:string, head:Head, source:Stage, placement:Placement,
                  mirrorOf?:Key, faces:N, quadRatio:number|null}
type Delivery = {components:Component[], target:Stage, scope:"single"|"partial"|"whole",
                 renders:Shot[], faces:N|null, quadRatio:number|null, defects:string[],
                 pending:Stage[], checks:{name:string,passed:boolean,code?:Code}[]}
type MilestoneEvidence =
  | {kind:"BOM_READY", bomId:UUID, parts:(BomPart & {route:Stage[]})[],
     dimensions?:[number,number,number], units:"m", summary:string, ambiguities:string[],
     estimate:{jobs:N,images:N,tripoCalls:N,costMicros:N|null}, requiresConfirmation:boolean}
  | {kind:"WHOLE_VIEWS_READY", bomId:UUID, viewId:UUID, views:Shot[], required:ViewRole[],
     missing:ViewRole[], conflicts:string[], rulerDigest:Hash|null, gatePassed:boolean}
  | {kind:"BATCH_EXCEPTION", succeeded:Key[], failed:Key[], unstarted:Key[], reusable:Key[],
     heads:Head[], comparisons:Compare[], options:string[]}
  | {kind:"STALE", stale:N, candidates:Head[], comparisons:Compare[], tried:string[], options:string[]}
  | {kind:"TRIPO_BLOCKED", partId:Key, stage:"tripo_mesh"|"tripo_retexture",
     step:"generate"|"select"|"upload"|"uv"|"retexture"|"export", sourceId:UUID,
     login:"required"|"ready"|"unknown", effectId:UUID|null, requestDigest:Hash,
     receipt:"not_sent"|"pending"|"succeeded"|"failed"|"unknown", createdOpId:string|null,
     modelId:string|null, mayCharge:boolean, canResume:boolean}
  | (Delivery & {kind:"DELIVERY_READY"} & (
       | {phase:"join", expectedPartIds:Key[], joinDigest:Hash}
       | {phase:"final", source:Head}
       | {phase:"publish", candidate:Head, projectDigest:Hash}))
type Milestone = MilestoneEvidence["kind"]
type Decision = { [K in Milestone]: {
  decisionId:UUID, kind:K, evidenceDigest:Hash, evidence:Extract<MilestoneEvidence,{kind:K}>,
  affected:Key[], reasons:Code[], allowed:Action[], requiresUser:boolean
}}[Milestone]
type UserGate = {gateId:UUID, kind:"input"|"fee"|"clarify"|"production"|"delivery"|"resume",
                 decisionId:UUID|null, evidenceDigest:Hash, question:string}
type Op = {operationId:UUID, state:"accepted"|"running"|"succeeded"|"failed"|"cancelled"|"unknown",
           headIds:UUID[], errorCode?:Code, exportId?:UUID}
type Usage = {decisionTurns:N,modelRequests:N,toolCalls:N,jobs:N,parallel:N,attempts:Record<string,N>,tokens:N,
              images:N,tripoCalls:N,costMicros:N,activeMs:N}
type Meter = {limit:Budget, used:Usage, reserved:Usage, currency:"USD"}
type Entry = {seq:N, revision:N, at:string, type:string, operationId?:UUID, code?:Code}
type Result = {
  status: {state:State, inputVersion:UUID, inputDigest:Hash, observedDigest:Hash, semanticDigest:Hash,
           inputs:Input[], activeBomId:UUID|null, userGate:UserGate|null,
           planId:UUID|null, active:Op|null, decision:Decision|null,
           heads:Head[], stale:N, budget:Meter, allowed:Action[], events:Entry[],
           nextSeq:N, hasMore:boolean, track:"api"|"cli", epoch:N}
  inspect:
    | {kind:"input", input:Input, preview:Preview}
    | {kind:"checkpoint", head:Head, evidenceDigest:Hash, receipt?:PublicReceipt,
       quality?:Quality, lineage?:UUID[], previews?:Preview[]}
    | {kind:"part", partId:Key, route:Stage[], head:Head|null, pending:Stage[], stale:N}
    | {kind:"operation", operation:Op, items?:ExportItem[]}
    | {kind:"milestone", decision:Decision, candidates:Head[]}
  plan: {planId:UUID, target:Stage, budget:Meter, next:Stage[], partIds:Key[],
         activeBomId:UUID|null, decision:Decision|null, requiresConfirmation:boolean}
  advance: {operation:Op, planId:UUID, grantedJobs:N}
  pause: {state:"PAUSING"|"PAUSED", pending:UUID[], epoch:N}
  revise: {planId:UUID|null, inputVersion:UUID, bomId:UUID|null,
           reused:Head[], invalidated:UUID[], pendingParts:Key[]}
  select: {previous:Head|null, selected:Head, invalidated:UUID[]}
  verify: {passed:boolean, scope:"stage"|"delivery", head:Head, evidenceDigest:Hash,
           checks:{name:string,passed:boolean,code?:Code}[], pending:Stage[], published:boolean}
  export: {operation:Op, exportId:UUID, frozenIds:UUID[]}
  skill: {op:"list",items:SkillRef[]} | {op:"read",item:SkillRef,content:string}
       | {op:"propose",proposalId:UUID,state:"pending_review"}
}
type PublicReceipt = {id:UUID,stage:Stage,partId?:Key,parent:UUID|null,
                      components?:{partId:Key,id:UUID}[],resourceHashes:Hash[],
                      meshNames?:string[],operations?:{operationId:string,meshName:string,
                      op:"translate"|"rotate"|"scale"|"bevel",params:Record<string,number>}[]}
type Quality = {passed:boolean,hardVeto:boolean,score:number|null,reasons:Code[]}
type ExportItem = {id:UUID, stage:Stage|"lowpoly", partId?:Key, sourceSha256:Hash,
                   passed:boolean, hardVeto:boolean, score:number|null,
                   tripo?:{tripoModelId:string,stage:"tripo_mesh"|"tripo_retexture",
                           surfaceType:"organic"|"hard_surface",partName:string,faces:N|null,
                           sourceId:UUID,viewId:UUID,resolution:string|null,effectIds:UUID[]},
                   files:{format:"fbx"|"glb",sha256:Hash,bytes:N}[]}
type SkillRef = {skillId:Key,version:Hash,title:string,stage:Stage[]}
```

`Stage/Budget/BomPart/Placement` 对应 Schema 中同名定义（首字母小写），`State` 见 §4.1，`Code` 见 §3.5，`Action` 为十个动作名。`lowpoly` 只用于派生导出。`intent` 为 `"analysis_only" | "production"`，`bomConfirmation` 为 `"required" | "auto"`，`proposedBom` 的形状为 `{parts, dimensions?, summary?}`。`Head.digest` 绑定收据和资源。`evidenceDigest` 还绑定输入版本、有效 BOM、绑定、路由、选择、视图门、审计与策略、对应卡片事实及交付时的项目基线。预览以角色和内容 SHA-256 入摘要，排除临时句柄、计量、时钟及展示文案。`inspect(milestone)` 返回同一 `decision.evidence` 并重签可见句柄。图板仅给脱敏对比图，禁止暴露盲审证明。`passed` 只描述该范围。`revision/seq` 为提交快照，异步操作最终结果另查。`requestId` 每次传输重建，重放保留原操作号、数据与原版号。工具不返回本机路径。

**每个 scheduler 决策轮的动作分类（D08）**

| 类别 | 动作 | 轮内效果 |
|---|---|---|
| 只读 | `status / inspect / skill.list / skill.read` | 可多次读取，受调用预算限制，无业务写入 |
| 同步准备 | `plan / revise / select / verify(stage) / skill.propose` | 同轮串行最多 4 次，逐次返回提交后的 `revision`。提案只增 `seq`，返回不变的生产版本。可紧接一次 `advance` |
| 异步旁路 | `export` | 返回受理号与冻结集合，排入独立队列，不阻塞生产、不占准备次数、不增 `revision` |
| 终结 | `advance / pause / verify(delivery)` | 任一受理即关闭本轮生产授权，含已受理但未通过的交付。迟到写调用拒绝，重放只能取原答复 |

写调用按顺序等待上一答复，禁止预猜下一版号。未受理的错误可在剩余额度内修正，重放不重复执行。第 5 次准备拒绝，仍可合法终结或结束回复。进入用户等待后不可继续生产。需要修改时由可信 UI 指定当前决策的“请求修订”，仅开放相应准备动作，修订重新触发确认。审计与 Builder 无主控动作。

| 动作 | 宿主前置条件、提交效果与边界 |
|---|---|
| `status` | 只读。始终给出 `inputs[]`、`activeBomId` 与当前门禁。`afterSeq` 缺省 0，按升序返回其后最多 `limit` 条脱敏事件，默认 32。`nextSeq` 为最后返回序号，空页沿用游标。超出高水位报 `CURSOR_INVALID`。`seq` 是当前高水位。`observedDigest` 为重新计算的项目输入，可能与已绑定值不同。 |
| `inspect` | 按授权 ID 精查。`kind:"input"` 用 `status.inputs[].inputId` 返回当前版本的角色、摘要和 `Preview`，可补看或切轨重取。检查点默认只给头及证据摘要，`include` 控制附加内容。无目录查询 |
| `plan` | 输入一致且无在途生产时冻结目标、意图、视图策略、Skill 和预算。`proposedBom` 仅在无活动 BOM 时合法，走 §4.2。省略表示沿用现有 BOM 或暂存规划，缺 BOM 不可派工。省略部件为全集，显式子集须存在、可达且不能规避整模屏障。`skip` 仅在计划允许时生效。先编译硬约束，冲突整笔拒绝 |
| `advance` | 必须引用当前计划。只授予一次有界派工权，到达 `until` 指定边界、任一交权点、停止信号或额度用尽，先到即止。`one_stage` 默认限同一阶段的一批工作。全自动本地多部件建模关闭逐阶段确认时，允许每个选中部件执行各自就绪的一步。`next_milestone` 可跨无交权点的阶段。`maxJobs` 为本次上限，部件只能缩小。需要决策时必须提交精确的 `decisionId`，并在宿主重算证据后消费一次。无待决项时禁止携带旧 ID。 |
| `pause` | `drain` 停发并等待已领任务安全收尾。`cancel` 撤销提交权并请求中断。重复暂停不创建新任务。紧急 UI 停止由宿主直接撤租并记账，不能因模型不配合而延迟。 |
| `revise` | 仅在静止边界。`bom` 用当前 `baseId` 和完整部件快照替换，米制，省略整机尺寸沿用原值，执行 `validateArtifactMetadata`。`route` 是基于当前 BOM 的受限改型。`strategy` 改指定阶段后续简报，指定基准版本时还可提交视图或白模修订。`inputs` 只能接受与宿主重读一致且经用户确认的 `observedDigest`。重新编译计划。硬约束冲突拒绝整笔修订。合法变更使旧目标不再适用或输入换版时返回 `planId:null` 并要求重新规划。详见第 6 章。 |
| `select` | `part` 必填匹配的 `partId`，`root` 禁填且只能选择项目级候选。在同一输入版本按路由、磁盘、审计及回滚状态复查。仅更新活动选择及下游有效性。可检查未通过项，禁止把它作为已通过的生产头。不可伪造 `audit` 或触发发布。 |
| `verify` | `stage` 使用 `inspect(checkpoint).evidenceDigest` 同步复查并登记核验。`delivery` 仅匹配 `publish` 决策中的 `candidate.id` 和 `decision.evidenceDigest`，重验交付许可后由宿主提交发布。按 4.2 判定。质量未过返回 `ok:true,passed:false,published:false` 和逐项原因。证据失配、权限或 I/O 故障走错误联合。缺审计必须单独派工补齐。 |
| `export` | 用户授权的独立快照，调用 `scripts/agent-export.mjs:normalizeExportOptions / selectCheckpointsForExport` 的迁移版。接受数据完整的低分或未完成候选，按下述规则处理否决。禁止导出损坏资产、切换选择、复工或记为交付 |
| `skill` | `list/read` 只读项目已批准且在作用域内的固定版本，按阶段筛选。`propose` 仅写待审提案和已验证证据 ID，不安装、不执行、不激活。启用与撤销由受信 UI 另行提交，影响新计划并保留旧版本摘要。盲审和普通独立审计均无此工具。 |

UUID 成员归属、`partKey`、空白文本、镜像组合与跨字段业务约束在 Schema 之后校验。数组中重复部件 ID 即使内容不同也拒绝。模型不能修改预算上限、审核自身提案或替用户批准费用和输入变更。`status.allowed` 仅作提示，每次调用重新授权。

**快照导出（D06）**。宿主以项目实例、任务、幂等键和规范请求摘要确定性派生 `exportId`，目录固定为 `<ExportsRoot>/<exportId>/`。首笔锁内解析 `resolveWorkspace`，从全量授权收据索引筛选（含合法派生物），复查授权、回滚、资源和审计。`ranked`、预览摘要、选择与导出共用索引，禁止依赖截断的 `readAgentTrace().steps`。冻结 ID、来源哈希、格式、质量和排序策略，保留引用至结算。

- `ids` 保留顺序且逐项验证，`includeVetoed:false` 遇否决整单拒绝并标明失败项。`top_n` 先滤范围和否决，再按现有 `compare` 稳定排序，`dedupeByPart` 优先每件一项后依序补齐。沿用两开关缺省 `true`，有效值不得超出用户授权。无候选报 `NO_EXPORTABLE_ASSET`。
- `finishExport` 只接收宿主目录与暂存件。`manifest.json` 含 `exportId/inputVersion/requestDigest/items:ExportItem[]`，每项含源摘要、质量及否决，单件 Tripo 含沿来源链解析的 `tripo` 字段，包括单件 final。每个请求格式恰一条实际成品字节数与 SHA-256，贴图等附属资源另列相对名与哈希。未齐不报成功。重启核验清单和全部文件后复用，同目录异内容转冲突。`inspect(operation)` 按号取结果。

#### 局部修订

`master_revise` 使用 `kind="strategy"`、`stage`、`brief`、`reason` 和当前检查点的 `baseId`。以下两种附加参数互斥。整机省略 `partIds`，部件必须仅指定一个非镜像源件。未提交附加参数的普通策略修订省略 `baseId`。

- `whole_views` 或 `part_views` 支持 `"viewEdit":{"redrawViews":["left"],"redrawBoxes":{"left":[[0.1,0.2,0.6,0.7]]}}`。矩形按单张已对齐的视图从左上角归一化，顺序为左、上、右、下。每个选中方向最多 16 个框。省略该方向的框即重画整面。整套输出依然经过几何和独立审核。
- `clay` 支持 `"geometryEdits":[{"operationId":"hinge","meshName":"Hinge","op":"rotate","params":{"x":15}}]`。通过 `master_inspect` 读取 `receipt.meshNames` 和 `receipt.operations`。累计至多 32 条操作。同一 ID 只更新已提供的参数，保留操作类型、网格和顺序。平移为米，旋转为度，缩放为正倍率，均按部件 XYZ 坐标。倒角首次须给出米制 `width`，`segments` 为 1 到 12，默认 2，每个网格仅支持一个倒角操作。

- 单件 `material` 返工支持 `"materialSettings":{"roughness":0.9,"specular":0.1,"metallic":0}`。指定被退回的材质版本 `baseId`，至少提供一个 0 到 1 之间的数值。沿用通过审核的上色贴图，只调整未连接贴图的对应材质输入。几何或贴图缺陷应返回对应阶段修订。

宿主核对版本、所属部件、上游与文件摘要。修订使目标及下游依赖重新排队，保留原件、历史审核、预算和已用次数。即使局部改动也需要重新验收，不能用旧审核通过新版本。

### 3.4 幂等、并发与预算（D05、D08、D09）

1. `seq` 是任务内跨全部事件流的全局序号，每条持久事件严格加一。`revision` 只在改变生产状态、计划、生产授权或租约、输入绑定、有效头、核验事实、待决门禁或发布结果时加一，同笔多项变更只加一次。普通计量预留与结算、唤醒去重、旁路导出全程、待审提案只增 `seq`。只读动作自身不写账且不接收幂等键，可带 `expectedRevision` 固定生产版本。其余动作必带两字段。项目锁覆盖所有任务，按任务串行归约，活动输入只有一个生产写租约。
2. 在重新授权、确认当前租约后，先查 `(项目实例,taskId,idempotencyKey)`。摘要覆盖版本、动作、原始 `expectedRevision` 和规范化参数，使用 UTF-8、对象键递归排序、数组保序、规范 JSON 数字，拒绝不安全整数。相同键和摘要返回原确认，即使当前版号已前进。执行中返回原 `operationId`，未确定时进入对账。异参同键拒绝。不同轨道经同一用户重新授权可查询同一结果。保留至任务归档，归档后只读。
3. 未命中才比较 `expectedRevision === revision`，并复核活动项目、输入、决策与状态。冲突不消耗生产预算，调用计量照记，不自动套用新版号。重读后新意图用新键。预检失败不占键。首条持久化意图起保留键，业务失败也结算。异步受理与最终结果分开，重试不能重新启动。子任务提交按 `epoch + operationId + jobId + baseDigest` 校验，防止无关兄弟的正常提交导致全批版号冲突。
4. `budget` 是任务累计上限，由受信创建流程先授予。`plan` 只可收紧，不得低于已用加预留。旧 `maxTurns` 不能隐式授权新增维度。换轨、回滚、修订和重启均不重置。分叉按 §4.1 另行明确额度。
5. `effectiveParallel = min(budget.maxParallel, settings.concurrency, executorCap=8, availableSlots)`。实现先设 `executorCap = 8`，`availableSlots` 为当前执行池可用槽位，零则排队。锁内扣除已占的任务配额后原子领槽，任一时刻活跃数不超前三项的最小值。`maxAttemptsPerStage` 以稳定部件 ID 和阶段为桶，根任务单列，含首次建模，与 `stageBudget`、`settings.maxIterations` 取严格者。补审独立计工作量及重试，不冒充重建。
6. 逐维检查 `used + reserved + requestUpperBound <= limit`，锁内预留后才可出站。明确未发释放，已发按实结算，未知保留，对账后再释放。并发槽在进程和任务安全收尾后释放。费率、汇率和上界由宿主固定，未知价格或 CLI 不可计量时须能强制渠道硬限额和保守预留，否则拒绝。超限仍允许可信 UI 查询、暂停、免费对账，增加额度只接受 `UserDecision`。

| 独立计量桶 | 上限与计数边界 |
|---|---|
| `decisionTurns` | `maxDecisionTurns`，每次实际领取一次主控决策轮计 1，同轮工具往返不另开轮，重复唤醒不计 |
| `modelRequests` | `maxModelRequests`，所有角色每次实际模型请求含工具续推、重试、视觉探测、生图和盲审，各计 1 |
| `toolCalls` | `maxToolCalls`，每个完整且通过会话认证的主控或 Worker 调用，含只读和后续被拒调用，传输重放按原调用去重。调用计量事件独立于业务请求 |
| `jobs` | `maxJobs`，实际领取的每个生产、镜像、重建或独立审计任务各计 1。派工批次、模型请求数和工具调用数不能替代它 |

`maxTokens` 覆盖所有模型输入输出，`maxImages` 按生成张数，`maxTripoCalls` 按有费用的远端提交，`maxCostMicros` 按百万分之一美元。`maxActiveMs` 用单调时钟按运行区间并集结算，并行不倍计，暂停和等用户停表。零额度禁止相应消费。任务外配置体检另有显式授权上限。

编译阶段即列出可达费用，领取时预留上界。`scripts/blender-agent.mjs:renderToPaint`、`coloring` 自动 Stage A 各视角生图、降级分支额外请求、工作模型工具续推和盲审首试及至多一次重试均须纳入。每次出站从对应预留分配唯一子项，禁止重复扣算或以“宿主自动”绕过。动态张数先定上界，追加前重新校验。无足额预留不得启动相应步骤，未知费用不得当成免费失败。

### 3.5 稳定错误码

下表每个标识均独立，供两轨、事件和 `checks` 共用。HTTP 数字仅为适配建议。`retryable` 仅在可用原请求安全重试时为真。冲突、缺证和预算问题需处理后重新决策。未知内部异常统一脱敏，`message` 可本地化，客户端禁止匹配文案。

| HTTP | `code` | 恢复规则 |
|---|---|---|
| 400 | `INVALID_REQUEST`, `CURSOR_INVALID`, `UNSUPPORTED_VERSION` | 定位安全的字段名，修正后提交 |
| 403 | `FORBIDDEN`, `SCOPE_DENIED`, `APPROVAL_REQUIRED`, `SANDBOX_UNAVAILABLE` | 拒绝并记录安全事件，补授权或更换合规环境 |
| 404 | `NOT_FOUND`, `NO_EXPORTABLE_ASSET` | 只对已授权范围返回，重查候选 |
| 409 | `REVISION_CONFLICT`, `IDEMPOTENCY_CONFLICT`, `STALE_EPOCH`, `STALE_DECISION`, `INPUT_CHANGED`, `INVALID_STATE`, `BUSY` | 重新附着并读状态，禁止强制覆盖 |
| 422 | `ROUTE_INVALID`, `LINEAGE_INVALID`, `ARTIFACT_CORRUPT`, `AUDIT_MISSING`, `AUDIT_INVALID`, `QUALITY_FAILED`, `JOIN_MISMATCH`, `NO_PROGRESS`, `CONSTRAINT_CONFLICT`, `WORKSPACE_CONTAMINATED` | 阻断依赖，按第 6 章补证或改道 |
| 424 | `VISION_REQUIRED`, `PROVIDER_UNAVAILABLE`, `RUNTIME_INCOMPATIBLE`, `BLENDER_REQUIRED`, `VISION_RUNTIME_INCOMPATIBLE`, `TRIPO_AUTH_REQUIRED`, `TRIPO_BLOCKED`, `TRIPO_FAILED` | 重新探测或人工处置，无静默降级 |
| 429 | `BUDGET_EXHAUSTED`, `RATE_LIMITED` | 仅明确未受理的限流可按 `retryAfterMs` 退避 |
| 503 | `IO_RETRYABLE`, `OUTCOME_UNKNOWN`, `LEDGER_CORRUPT` | 仅确认无外部副作用的暂态 I/O 可重试，后两项冻结写入并对账 |
| 500 | `INTERNAL` | 记录关联号，先查询操作结果 |
| 终态 | `CANCELLED`, `TIMEOUT`, `WORKER_FAILED` | 异步操作的终止原因，超时且结果不明优先 `OUTCOME_UNKNOWN` |

## 4. 里程碑状态机、事件账本与断线续跑（Milestone State Machine & Ledger）

### 4.1 任务与操作分层

`State` 是生产任务状态。主控推理本身不占生产租约。`Op` 另有生命周期，导出和提案不能推动生产状态。旁路导出失败或恢复只更新对应操作，不触发生产任务的 `RECOVERING`。下表列出合法迁移，未列出的生产写操作拒绝。任何状态允许已授权只读，损坏时只读最后可信前缀并显式返回故障。独立导出在可验证的稳定快照上执行，不占用 `active`，需按 `operationId` 查询。

| 起点 | 触发与守卫 | 终点及原子效果 |
|---|---|---|
| 无 | 受信创建，输入及授权已冻结 | `IDLE`，初始 `revision=0` |
| `IDLE / READY / PAUSED / DECISION` | `plan`，无未结生产或冲突。已有决策仅允许承接已确认的方案，禁止覆盖未决门禁 | 仅存计划到 `READY`，写首份 BOM 到 `DECISION`，需确认立即转 `WAITING_USER`。保留暂停标志 |
| `READY / PAUSED / DECISION` | `advance`，已解除暂停，具备生产意图、活动 BOM 与有效计划，通过生产体检。待决项已授权且允许继续，无待处理的输入变更 | `RUNNING`，登记唯一生产操作，发放有限租约 |
| `RUNNING` | 任务结算，无交权、尚有本轮额度 | `RUNNING`，在当前授权内派下一项 |
| `RUNNING` | 达到单阶段边界或本次工作上限 | `READY`，释放派工权，保留计划 |
| `RUNNING` | 命中 §4.2 的交权或目标，优先于普通批次结束 | 先停领，收敛在途项后到 `DECISION`，封存证据。未知副作用优先 `RECOVERING` |
| `DECISION` | 缺少用户输入、付费同意、人工确认 | `WAITING_USER`，记录问题与决策摘要，停止自动循环 |
| `WAITING_USER` | 受信 UI 的 `UserDecision` 匹配门禁与证据 | 解除本次门禁，均已解决才到 `DECISION`。拒绝则保留等待或暂停。补充描述只供草案，不视为同意 |
| `IDLE / DECISION / READY / PAUSED` | `revise(inputs)` 需已确认的漂移，其余 `select/revise/verify(stage)` 需静止且有相应对象 | 重算依赖和待决项。需确认到 `WAITING_USER`，有待决到 `DECISION`，其余有计划到 `READY`、需重规划到 `IDLE`。暂停意图保留 |
| `DECISION` | `verify(delivery)`，目标和授权相符 | 所有检查及发布完成到 `COMPLETED`，失败回 `DECISION`，未知到 `RECOVERING` |
| `RUNNING` | `pause`、租约丢失或预算触顶 | `PAUSING`，停发。正常清空到 `PAUSED`，有未知操作到 `RECOVERING` |
| `IDLE / READY / DECISION / WAITING_USER / PAUSED` | `pause` | `PAUSED`，保持原计划和未决门禁。恢复先还原用户等待或决策，无计划则先 `plan` |
| 任意非终态 | 宿主重启、断线需要撤租、切轨或副作用不确定 | `RECOVERING`，封锁新派工。重放后按证据回到 `IDLE / READY / PAUSED / DECISION / WAITING_USER / COMPLETED`，不自动补发 |
| 任意非终态 | 账本中段损坏、不可恢复的项目身份冲突 | `FAILED`，保留诊断，禁止沿用损坏记录继续写 |
| `COMPLETED / FAILED` | 生产终态 | 原生产事实封存，仅允许授权读取和完整快照导出。`COMPLETED` 另开放下述两种可信事件，不重开原生产 |

暂停标志与 `pendingDecision` 分离。暂停期间保留问题，重新附着先展示问题。宿主收到恢复意图时，若仍有待决项，先记录恢复事件并回到 `WAITING_USER` 或 `DECISION`。需用户答复的 `advance` 始终拒绝。`PAUSING` 只允许加强为 `cancel`。`drain` 的已登记工作可在原代次封口，`cancel` 立即增加代次，迟到产物隔离。`cancel` 取消在途操作，任务仍可恢复。单件及局部精修达到目标时使用 §6.3 的目标子集，禁止强制补做整机。

**独立于模型动作的可信事件（D10）**。仅受信 UI 会话或宿主观察器可投递。验证来源、项目实例、任务、事件 UUID、代次、预期版本与证据，重复投递返回原结果。外部 CLI、工具参数、模型注释和 SSE 回显不能构造授权。

| 事件 | 守卫和效果 |
|---|---|
| `UserMessageReceived` | 新对话或自然语言修改唤醒主控。运行中涉变更先停领并收敛，等待中只生成修订草案或解释。文字可以收紧范围，付费、换版、交付必须有作用域匹配的 `UserDecision`，禁止提取“同意”字样自动授权 |
| `InputChangeObserved` | 包含 `IDLE` 在内的非终态均可发现原画或比例换版。登记新旧摘要，撤租、隔离迟到结果，未知先对账。静止后产生独立输入门禁并到 `WAITING_USER`，无需虚构 BOM 决策。确认后仅允许 `revise(inputs)` 采纳当前观察值。恢复旧输入须复算并记录消除事件 |
| `UserDecision` | 绑定 `taskId + gateId + decisionId（可空）+ evidenceDigest + revision`、选项、范围、金额上限、时效及一次性授权号。只批准当前证据或明确有界的费用，证据变化使相关批准失效。可选择请求修订、恢复、拒绝或将分析结果转为开工意图。已有多个门禁时逐项处置，仍有未满足项则保持 `WAITING_USER`，处理歧义时可明确授权修订草案，仍不授予开工权。用户决定本身不调用 Worker |
| `TaskForked` | 仅从 `COMPLETED` 派生局部精修新 `taskId`。固定父任务交付摘要、输入版本、目标件、起点与精修序列。经 §6 复验后只读继承有效绑定，建立子任务独立选择、写租约与账本。重新确认可用预算，保留原消费及未决冻结，不复制幂等键、扣费或发布许可。父任务不变 |
| `PostDeliveryRequested` | 仅 `COMPLETED`。用户或预先授权的验收后蒸馏策略按交付摘要去重，在独立受限轮只开放必要只读及一次 `skill.propose`。受模型预算限制，提案不改变生产版本、选择或交付。未授权不自动调用模型 |

### 4.2 六个交权点与自动唤醒

**首份 BOM 提交**。`scheduler` 在首轮得到 §5.4 图块。没有活动 BOM 时用 `plan(intent, bomConfirmation, proposedBom?, …)` 提出首稿。宿主检查当前版本、目标、部件和硬约束，为 `{stage:"bom",units:"m",parts,dimensions?,summary?}` 补齐宿主元数据，直接调用 `scripts/agent-artifacts.mjs:validateArtifactMetadata + recordArtifact`，再以 `artifactCheckpoint` 回读。以同一事务激活 `planId/activeBomId` 与 `BOM_READY`，保存原响应。首稿的收据 UUID 在调用 `recordArtifact` 前由宿主登记到幂等意图，迁移其内部随机分配为可由宿主预分配。恢复时先认领或核验同一 ID。写入失败隔离孤儿，不另派 `builder`，无需 `step.json`。后续内容修改只接受 `revise(kind:"bom",baseId)` 完整快照，`route` 在宿主内部展开到同一修订路径。拒绝空基点和第二份首稿。无首稿且无活动 BOM 时只能解释、追问或补交计划。

**确认算法**。宿主从设置、可信对话范围与证据计算 `requiresConfirmation = confirmBeforeProduction || intent === "analysis_only" || bomConfirmation === "required" || userRequestedReview || unresolvedAmbiguity || !feeAuthorized`。无付费步骤时费用条件视为满足。用户要求“先看看方案”、范围不明或冲突均从严，`auto` 不能覆盖。为真时 `BOM_READY → WAITING_USER`，保留具体原因。对当前摘要逐项取得许可后清除对应门禁，歧义须先解决，`analysis_only` 需明确开工决定再以同一 BOM 重新 `plan(intent:"production")`。为假时停在可由主控处置的 `DECISION`，允许无人值守同轮或唤醒后带 `decisionId` 调 `advance`。每次 BOM 变化重新计算。沿用活动 BOM 的新计划同样检查用户意图和授权，不能通过省略 `proposedBom` 逃过等待。初始付费模型调用也须覆盖在受信创建时记录的 `UserDecision` 费用范围内。

每项均先关闭新派工，已开任务收敛到安全点或进入对账，落 `MilestoneReached` 后将 `Decision` 返回主控。`decisionId` 唯一，绑定任务、计划、输入、受影响的头和证据摘要。主控可多次查看，一次处置。合并同时触发的原因，优先级依次为未知副作用、用户硬门禁、Tripo、批量异常、停滞、普通阶段完成。未处理原因保留，不能通过消费次要事件跳过。正常交权无需每次询问用户。

| `Milestone` | 触发及必须提供的证据 | 允许的下一步 |
|---|---|---|
| `BOM_READY` | 首稿或修订收据已核验，提供 §3.3 完整清单、尺寸、镜像、安装、路线、费用与歧义 | 查阅或修订，所有门禁满足才可 `advance`。方案本身为目标时停留展示，禁止派工 |
| `WHOLE_VIEWS_READY` | `whole_views` 新收据与当前 BOM 绑定，提供预览、方向、缺视图、布局冲突和比例尺版本 | 核查后 `advance` 开放批次或 `revise`。要求的视图缺失不可放行。合法 `skip` 在计划和账本显式记录理由，不制造空收据 |
| `BATCH_EXCEPTION` | `scripts/agent-parallel.mjs:runPartPool/runParallelParts` 出现任一不可重试失败、阶段额度耗尽、缺审、无进展空输出、镜像不匹配、分支丢失或 `verifyJoin` 失败 | 交回成功、失败、未启动、可复用部件及各自头和原因。仅对故障闭包修订或续跑。未通过全部要求前不合体 |
| `STALE` | `server/server-blender-agent.mjs:observeProgress` 在结算后达到 `stale >= 2`。提供本组候选、分差、缺失、审计缺陷和已试策略 | 禁止原样重发。先改策略、改道、选择不同合格头或暂停。`stale >= 4` 强制暂停并要求显式恢复。预算和审计硬门禁优先 |
| `TRIPO_BLOCKED` | `scripts/agent-tripo.mjs:ensureTripoReady/runPart` 的登录、配额、排队超时、生成或重贴图异常、文件及快照不完整。提供部件、阶段、来源、请求摘要、已知外部 ID 和是否可能扣费 | 未出站可修复后重新授权。已出站未知先对账。主控可申请用户处理或按 6.2 修订，禁止默认重扣、擅改表面类别或把无纹理结果当合格 |
| `DELIVERY_READY` | 整模屏障、待生成 final、候选待发布分别为 `join / final / publish`。附组件选择与变换、渲染、拓扑和缺陷 | 前两者只授权下一阶段。最后须有匹配的交付决定才可 `verify(delivery)`。单件与局部目标走 §6.3。`COMPLETED` 后才允许自动低模派生 |

保持 `observeProgress` 的基线比较规则。新指纹且首个候选、任一分数非有限、分数提升超过 0.1 或缺失量下降超过 0.5 时视为进展。现有 `finishTurn` 对新审过且无质量问题的推进清零。改造时分 `(partId,stage)` 持久化 `seen/best/stale`，根任务单列，重复事件不计，实际新尝试产出相同指纹计一次停滞。汇总 `status.stale` 取未解决组最大值。无分数不等于通过。`stageBudget` 耗尽、损坏或失败来源不匹配直接阻断。禁止用别的部件进展清零故障组，或用重新启动清除历史。

**事件驱动循环**。宿主提交 `MilestoneReached / UserDecision / OperationSettled` 时，在同一持久事务登记 `WakeRequested{wakeId,causeSeq,decisionId?,operationId?,revision,status}`。按任务、逻辑边界（优先决策 ID，否则生产操作 ID）及决策代次去重，所有触发原因归入同一记录。同次生产结算与里程碑合并为一次，用户答复开启新边界。首次对话、修改草案和获准的交付后轮以其可信事件 ID 使用同一认领机制。旁路导出、计量、提案、心跳和只读查询不唤醒生产。

1. 每任务单消费者锁内认领 `pending → claimed` 并绑定 `turnId/epoch`。若同步准备已在当前轮交回证据，该轮承接唤醒，关闭前已处置则直接记 `consumed`。尚需推进且本轮未处置的边界，移交一次后续决策，不重复创建授权。
2. 重读状态、余量和证据。可行动时自动唤醒 `scheduler` 一次，按 §3.3 完成本轮并记 `WakeConsumed`。`WAITING_USER` 展示问题，暂停、恢复中、终态、无额度或无动作时记录抑制原因，不空转。明确获准的草案和交付后事件走独立范围。无新状态且未终结则停止并展示原因。
3. 重启重放未消费记录，旧代次认领先查工具幂等结果和模型出站记录，已处置则补消费，结果未知先对账。事件重复、SSE 重连和轮结束回调不得重复发起付费请求。

### 4.3 持久化布局与提交协议（D11、D21）

`createBlenderRun` 现有目录为 `<projectDir>/work/blender-agent/<key>/`。主控数据放在其同级独立目录，避免输入换版使任务历史失联。`work/agy-sessions.json`、`progress.jsonl` 和对话日志仅供观察，不能决定下一笔生产写入。

```text
<projectDir>/work/
  master/<taskId>/
    master-state.json
    master-ledger.jsonl
    evidence/<digest>.json
    pending/<operationId>/
  blender-agent/<workspaceKey>/
    <checkpointId>/receipt.json
    selected.json
    audit-<checkpointId>.json
    view-gates/<viewId>/
```

`master-state.json` 是可删除重建的物化快照。下表为必需持久字段，集合初始为空，空引用为 `null`。大对象使用相对固定根的内容摘要，读取时核验长度与哈希。禁止序列化 `Map/Set` 为空对象。

| 字段组 | 内容 |
|---|---|
| 身份与日志位置 | `schemaVersion:1, projectId, taskId, state, revision, lastSeq, lastHash, updatedAt` |
| 当前租约 | `epoch, ownerInstance, track, runtimeProfileId, leaseExpiresAt, pauseMode`。仅保存公开配置 ID |
| 输入与计划 | `inputVersion, inputDigest, semanticDigest, workspaceKey, historyRef, settingsDigest, policyDigest, planId, planDigest, activeBomId, intent, bomConfirmation, baseId, target, skillVersions` |
| 生产与交权 | `activeOperationId, operations, branches, selected, bindings, wakeQueue, userGate, pendingDecision, pendingReasons, userApprovalRefs, published`。分支含 `partId, runId, sequence, headId, pending, seen[], best, stale, auditRefs, jobIds` |
| 费用和去重 | `meter, reservations, idempotency, externalEffects`。键映射到 `requestDigest, operationId, replyRef, commitSeq`。外部操作保存 `effectId, jobId, step, createdOpId, intentDigest, providerRef, status, resultDigest` |

`master-ledger.jsonl` 为唯一顺序事件源。每条完整 UTF-8 行以 LF 结束，格式如下。`payload` 必须可独立归约，包含相应状态增量或已同步的不可变证据引用。禁止只记录自由文本。

```ts
type LedgerEvent = {
  schemaVersion:1, projectId:Key, taskId:UUID, seq:N, revision:N, eventId:UUID,
  at:string, epoch:N, actor:"host"|"user"|"scheduler"|"worker", type:string,
  operationId:UUID|null, jobId:UUID|null, idempotencyKey:UUID|null,
  requestDigest:Hash|null, prevHash:Hash, payload:object, hash:Hash
}
```

- `TaskCreated` 从 `seq=1, revision=0`、64 个零的 `prevHash` 开始。后续每个事务一行，含有序子事件，计数遵循 §3.4。`hash` 覆盖去除自身后的规范整行。哈希链用于检出损坏，独占写入、隔离和独立基线共同保证可信性。模型文本、心跳、预览读取不推进版本。
- 最小事件集含 §4.1 的可信事件及 `TaskCreated / ResumeRequested / PlanCommitted / AdvanceAccepted / JobReserved / EffectIntent / EffectSubmitted / EffectSettled / JobSettled / OperationSettled / MilestoneReached / WakeRequested / WakeClaimed / WakeConsumed / PlanRevised / HeadSelected / VerificationRecorded / PublishIntent / Published / ExportAccepted / ExportSettled / SkillProposed / PauseRequested / Paused / LeaseChanged / Reconciled / Failed`。保存足以重建原响应、计量与前后状态的字段，未知版本拒写。
- 锁内先同步临时证据并原子改名，再追加完整事件并 `fsync`，随后同步同目录临时快照并原子替换，可用时同步目录。快照失败可重建，未持久化事件不得应答成功。长时间计算、Blender、模型、远端与 UI 等待均在锁外。

**所有写入口共用一个事务管理器**。以规范化项目实例及真实归档目标去重，进程内队列配合跨进程排他锁与持久 `epoch`。固定锁序为 **项目锁 → 工作区锁 → 文件提交锁**，同级多目标按规范路径升序，逆序释放。已持锁函数显式接收事务句柄，禁止内层重取或倒序升级。旧调用方未迁移时拒绝并行写入。

| 范围 | 接入点与提交前复核 |
|---|---|
| 项目 | 合并 `scripts/agent-projection.mjs` 的 `.agent-projection.lock` 与 `server/server-ai-session.mjs:saveArchiveBytes/persistArchive`、UI 自动保存、项目切换、CLI/HTTP 写回和派生低模发布。旧锁不再独立仲裁。重读归档摘要、活动实例、保存请求基线与未结意图，拒绝过期 UI 覆写 |
| 工作区 | `resolveWorkspace` 后进入 `withWorkspaceCheckpointLock`，覆盖绑定、分支、镜像、回滚、清理、选择、审计与收据索引。复核租约、保护集及旧值。只读快照不授写权 |
| 文件 | `server/server-blender.mjs:withFileWriteLock` 仅作叶级提交，已持有时走 `atomicWriteUnlocked` 并在改名前再验真实路径、摘要与文件身份。禁止从文件锁回调反取项目锁 |

**发布事务**。`verify(delivery)` 在同一基线算出整批变更。`publishAgentAsset / publishUnifiedPartsToGraph` 拆为纯构建与提交。以任务、操作、用途、组件和检查点确定性派生候选 UUID，固定节点映射、时间与版本号。先生成并同步**完整 `.mgem` 暂存字节**及相关 `selected.json` 暂存件，再把 UUID 映射、证据、每项旧摘要、目标摘要、字节长度及暂存引用写入 `PublishIntent`。此时尚未替换正式目标，不允许重放时重新打包或随机生成 ID。

按已登记顺序提交投影，归档最后替换。重启遇旧值核验暂存后继续，遇目标值只补结算，第三值、暂存缺损或身份改变冻结并转人工。逐项记进度，全部核验后才记 `Published` 和 `COMPLETED`。没有跨文件原子改名保证，意图未结期间拦截竞争写和半成品展示。只允许按当前值仍属本事务的证明补偿，禁止覆盖后来的修改。独立导出以 §3.3 的冻结清单执行同类协议。

**远端副作用**。所有模型、图像和 Tripo 操作在锁内先写 `EffectIntent` 和预留，锁外发出，捕获任务号后立即记 `EffectSubmitted`，核实终态后 `EffectSettled`。按 `effectId` 对账，保留输入摘要、步骤、远端引用、金额与结果。`scripts/agent-tripo.mjs → tripo_mcp/daemon.mjs → src/tripo-controller.mjs / src/tripo-postprocess.mjs` 必须逐操作传递意图并回执。`withTripoQueue` 仅串行化，不能保证远端恰好一次。点击后未获 `createdOpId` 立刻记 `OUTCOME_UNKNOWN`，禁止补点。详见 §6.2。

### 4.4 断线、崩溃与切轨协议

1. UI 断开只注销订阅，仍有效的宿主可完成当前授权范围，重连携 `afterSeq` 补读。模型流断线停止派工，未完成的工具参数丢弃。已受理工具按键找回。宿主退出或切换运行时先停发，撤销旧轮的通道凭证和 MCP（保留 CLI 原生认证），取消或收敛子进程，持锁递增 `epoch` 并登记 `LeaseChanged`。旧进程回调不能修改状态。
2. 获取排他权后读取账本，逐行校验任务、序号、摘要链、版本与状态迁移。只有末尾缺 LF 的不完整行可在保全副本后截至最后完整偏移。完整坏行、中段缺口、快照领先且无法验证均冻结并报告。只使用与日志前缀吻合的快照，落后则重放尾段，快照缺失则全量重建。禁止从会话文本推断已完成。
3. 进入 `RECOVERING`，对未决意图逐项核对暂存文件、选中头、审计、已发布候选和外部回执，处理成功但未落账、已预留未出站、已出站未知三类。`assertCurrent` 之外增加代次栅栏。旧进程结果仅可由新宿主重新验收，不直接采纳旧回调。
4. 重读 `inputs`、设置及策略，验证 `checkpoint/readReceipt`、`qualityIssue`、`meshSourceIssue` 和 6.3 谱系。`detectResumableParallelBatch` 只提供候选。比对账本绑定、`selected.json` 基线、已完成头与未完序列。不一致则交权，禁止自动选最新。`spec` 精修按 `refinementProgress` 和原任务范围恢复，不套用普通并行探测。
5. 新轨完成 5.1 握手，使用空会话和宿主重建的最小上下文，包含冻结计划、剩余额度、头摘要、未决问题、允许动作与预览句柄。禁止搬运旧模型隐藏上下文、旧凭据和授权令牌。切轨不改变目标、质量阈值或尝试次数。重新读取 `status`，先处理等待和对账，再以新键和当前版号 `advance`。不再需要生产的操作只查询结果。

### 4.5 单阶段执行原语与现有代码接缝（D12）

`scripts/agent-parallel.mjs` 的生产路径固定为 **`compileJobs → claimJob → executeOneStage → settleJob → evaluateMilestone`**。队列保存计划和依赖，领取才授予一次执行权。

1. `compileJobs` 由活动绑定、实际路线、精修范围与 `advance` 上限生成依赖图。仅就绪节点可领，显式区分 `produce / mirror / audit_only`。全自动本地多部件任务可在一次 `one_stage` 内按部件分别领取一步。手动单阶段、逐阶段确认、单独精修、整机和包含 Tripo 的批次维持原有边界。首审若超出当前批次授权，登记为待领取，下一次 `advance` 优先处理。
2. `claimJob` 在锁内检查 `operationId, epoch, jobId, baseDigest`、依赖、停止位、授权边界、剩余次数、槽位和费用并原子预留。镜像须等主件同阶段合格。过期和已领项不重复出队。
3. `executeOneStage` 锁外只执行一个部件或根的一项工作，输出隔离候选或结构化失败。禁止 Worker 循环后续阶段、擅自重试、连带合体或直接发布。
4. `settleJob` 锁内复验，记单件结果、费用与失败。全自动本地批次中，质量退回、进展停滞、确定的本地执行失败或超时、缺审和单阶段次数耗尽时，保留原部件的失败凭据，其他就绪部件自动补位。跨批次按部件和阶段保存原 `operationId`、`jobId`，保持编辑锁、审核状态与次数。旧版暂停记录经用户明确选择“继续其他部件”后才恢复独立作业。独立工作结束后汇总待处理的部件。手动暂停、总预算、费用确认、输入变更、完整性错误及外部操作结果未知仍按整项任务处理。`evaluateMilestone` 与结算在同一调度临界区完成。
5. 无交权且 `next_milestone` 授权仍有效才可重编下一就绪阶段。失败后重试需要新 `advance`，不得让池内 `shouldRetry` 或 `while` 偷跑。额度用尽或达到单阶段边界落 `OperationSettled`。

| 迁移前符号 | 冻结的迁移要求 |
|---|---|
| `server/server-agy-cli.mjs:executeMaster` | 移除跨轮字符串 `let plan = refinement ? ...`、`direct && !plan` 对摘要的条件、`if (!direct \|\| !plan)` 和 `if (direct && !plan)` 的首轮开关。保留非 direct 流程。精修从可信 `refinement` 初始化有限计划。每轮按状态取最新证据，遵守 §3.3 的四类动作及 §4.2 唤醒规则。禁止将整段回复赋给 `plan` 充当永久派工许可 |
| 同函数 `parseSchedulerAction / dispatch / direct.canResumeParallel / direct.fanOut` | 旧标记只在明确启用的兼容适配器解析，转换为相同校验的提案，冲突标记拒绝。`MORPHOGEM_DISPATCH` 无直接授权。现有 `executeHostAction` 导出不得把生产 `goalStatus` 改为已完成。`workers.work` 仅能由获批 `advance` 驱动，无授权不得因可恢复批次自动进入 `fanOut` |
| 同函数的 `batch.assemble`、`while (attempt?.attemptId ...)`、`direct.afterGoal` | 删除自动二次 `dispatch` 和无交权的修复循环。合体、下一阶段、重试均经过预算与交权判定。保留 `assertRunCurrent`、`trackActiveNode` 清理、`syncActiveFromDiskIfChanged` 和 UI 广播。仅持久交付成功后产生完成标志。`afterGoal` 派生单独去重，失败不篡改高模事实 |
| `server/server-blender-agent.mjs:createBlenderRun.schedulerPrompt / workerTask` | 替换当前禁止全部工具的三标记路由提示，注入版本、允许动作、目标边界、预算、决策和证据句柄。`workerTask` 仅收到已验证的单阶段任务与受限简报。提示词不能授权文件访问 |
| `createBlenderRun.fanOut`、`scripts/agent-parallel.mjs:runParallelParts/runPartPool` | 将闭包 `if (batch) return` 改为按操作与阶段恢复。领取任务、重试、镜像、`runTripoStage` 前检查预算、租约和暂停。按件持久化结算，保留既有快照回滚。`onState` 仅通知。将 `publishParts` 从屏障回调移入受控发布事务，`batch.assemble` 只发出合体候选 |
| `createBlenderRun.finishTurn`、`checkInputs / publishParts` | 拆为观察与提交。保留 `safeCheckpoint`、`effectiveAsset`、审计、`observeProgress`、`stageBudget`、`walkMeshLineage`、`checkHybridSource`、`verifyJoin`。观察返回结构化阻断项、可重试性、证据和待完成阶段。`retryQuality` 仅建议。把 `publishAgentAsset`、`publishUnifiedPartsToGraph`、分支 `selected.json` 写入移到受控提交，`needsReview` 和 `pendingStages` 必须在发布前判定。`progress.jsonl` 从已提交事件派生 |

## 5. 双轨 AgentRuntime 接口与防越权安全架构

### 5.1 ESM 边界与事件流

使用无框架依赖的 ESM 工厂 `createAgentRuntime(profile, transport)`，主进程只依赖协议。下列类型是接口说明，落地用 `.mjs` 与 JSDoc。`profile` 由宿主解析已保存配置，`transport` 封装受限子进程管道。每个实例同一时刻只允许一个活动轮，主控、生产和审计各用独立实例。

```ts
type Defect = {severity:"minor"|"major",area:string,issue:string,fix:string}
type RoleResult =
  | {role:"scheduler",text:string,disposition:"reply"|"waiting"|"terminated"}
  | {role:"builder",jobId:UUID,outcome:"submitted",draftId:UUID}
  | {role:"builder",jobId:UUID,outcome:"blocked",reason:string}
  | {role:"audit",summary:string,defects:Defect[],recommendation:"review"|"repair"|"accept"}
  | {role:"blind_audit",proof:string,rubric:Record<string,number>,defects:Defect[],summary:string}
type Block = {type:"text",text:string}
  | {type:"image",mimeType:Preview["mime"],data:string,sha256:Hash}
type Caps = {
  protocol:1, track:"api"|"cli", model:string, tools:boolean, streaming:boolean,
  cancellation:"cooperative"|"process", vision:{
    declared:boolean, tested:boolean, input:"blocks"|"preview"|"none",
    mimeTypes:Preview["mime"][], maxBytes:N, maxImages:N, probeId:UUID|null
  }
}
type Turn = {
  taskId:UUID,turnId:UUID,epoch:N,role:RoleResult["role"],
  messages:{role:"system"|"user"|"assistant",content:Block[]}[],
  tools:{name:string,inputSchema:object}[],deadlineAt:string,limits:Budget
}
type StreamEvent = {turnId:UUID,epoch:N,index:N} & (
  | {type:"start",model:string}
  | {type:"text_delta",text:string}
  | {type:"tool_call",callId:UUID,name:string,args:object}
  | {type:"tool_result",callId:UUID,ok:boolean}
  | {type:"usage",inputTokens:N,outputTokens:N,costMicros:N}
  | {type:"end",reason:"stop",result:RoleResult}
  | {type:"end",reason:"tool_limit"|"cancelled"|"timeout"}
  | {type:"error",code:Code,retryable:boolean}
)
interface AgentRuntime {
  capabilities(signal:AbortSignal):Promise<Caps>
  run(turn:Turn,signal:AbortSignal):AsyncIterable<StreamEvent>
  respond(turnId:UUID,callId:UUID,result:Reply<Action>|WorkerReply,blocks:Block[]):Promise<void>
  cancel(turnId:UUID,reason:"user"|"deadline"|"lease_lost"):Promise<void>
  close():Promise<void>
}
```

1. `capabilities` 绑定实际端点、协议、模型、配置版本和适配器构建号。变更任一项即失效。主控要求工具调用，流式不可用时允许整段文本作为一个增量。模型自述无效。`index` 每轮从 0 递增，首事件 `start`，末事件恰为一个 `end` 或 `error`。管道异常由外层合成唯一终态。拒收错轮、旧代次、超长帧和重复终态。
2. 仅将完整、解析成功的工具调用提交宿主。`callId` 为适配器与提供方原始调用号的一对一映射，保持至轮结束。并行读按快照执行，写串行化。`respond` 每次匹配一个待决调用，确认后才发 `tool_result`。重复同一调用取缓存，冲突拒绝。`callId` 不代替跨轮 `idempotencyKey`。MCP 桥也走同一回调，不能从事件监听器重复执行。`usage` 为轮内累计值，按增量结算。
3. `Preview.blobId` 绑定角色、输入版本、允许的输入或检查点、有效期及租约。仅宿主能将其转成图片块。`data` 为标准 Base64，无 URL 前缀。先验证解码长度、文件签名、像素上限和 SHA-256，重编码清除元数据，发送摘要绑定最终字节。每图最多 8 MiB、1600 万像素、每轮最多 8 张且合计 24 MiB，服从更严格的渠道与用户限制。CLI 只接收同字节的原生图片块或本轮私有桥返回的图片。不得接受模型指定的任意文件或远程图片地址。
4. 到期、用户中止、租约失效均触发 `AbortSignal`，停止工具受理、关闭模型流、撤销句柄。`cancel` 幂等，最多宽限 3 秒后终止整个子进程树，`close` 等待退出、回收临时目录和管道。已发送的工具由 4.4 对账，不把进程退出当作远端撤单。只保存经过筛选的公开文本和计量，不持久化隐藏推理、图片 Base64、完整提示或令牌。

`end(stop)` 的 `result.role` 必须匹配宿主本轮角色，适配器用已绑定的角色和任务号封装严格结果，拒绝额外字段。调度处置由已受理动作和账本推导，Builder 提交必须匹配本轮工具生成的唯一草案。普通审计仅提供意见，盲审原文仅供宿主按 §6.5 验证。两种审计均为 `tools:[]`，出现工具调用直接拒绝。非正常结束不合成成功结果，已出站工作仍需对账。

### 5.2 轨道 A · 内置 pi、API 与中转站（D15）

**默认构建**　当前 `desktop/package.json` 和锁文件固定 Electron `39.8.10`。内置 pi 运行时的清单要求 Node.js ≥22.19.0，详见 `resources/agent-runtime/manifest.json`。升级时同步核对实际运行时版本、锁定依赖和离线自检结果。

1. 当前仓库随附 `resources/agent-runtime/manifest.json` 和 `runtime-pi.bundle.mjs`。清单固定 `pi-ai`、`pi-agent-core` 及传递依赖的版本、来源、完整性与许可证。独立 ESM 随 `extraResources` 发布到 ASAR 外，运行时不通过 npm 安装依赖。
2. `desktop/main.mjs` 在应用就绪后核验受签名保护的清单及 bundle 哈希，由 Electron 主进程用官方 `utilityProcess.fork` 以绝对路径启动。显式白名单环境、专用临时目录、限帧消息端口、独立日志与退出监控。服务层经窄 IPC 请求创建，渲染进程不得指定模块、环境或命令。子进程回报 `process.versions.node`、构建号和协议，按语义版本验证交集，离线导入并做最小工具回环。进程退出按 §4.4 对账。此进程承载可信适配器，禁止执行生成的代码。
3. 默认安装包不携带额外的约 80 MB 独立 `node.exe`。仅在 Electron 升级出现已复现、阻断发版的回归时，允许经发布评审选择**单独签名 Node 二进制**的备选构建，沿用相同 bundle、引擎门禁、IPC、完整性与回归测试，登记退出条件。禁止故障时静默切至 PATH Node 或 `ELECTRON_RUN_AS_NODE`。不满足则报 `RUNTIME_INCOMPATIBLE`，保留任务供切轨。

**渠道绑定。** 宿主凭已授权 `providerId` 调 `server/server-ai-keys.mjs:getProviderSecret(id)`。其返回 `null`、解封失败、`enabled=false`、必需密钥缺失、协议不支持均拒绝。只接受 `dialogue` 和 `multimodal` 对话渠道，生图 `image`、建模 `model3d` 不可冒充视觉对话。`dialogue` 默认仅文本，视觉验收须 `multimodal` 加真实探测。中转站走独立 API 绑定。禁止经 `server/server-agent-config.mjs:credentials` 向轨道 B 转交宿主密钥。

以 InferGate 等兼容渠道为例，由用户保存实际 `baseUrl/model/protocol`，不硬编码域名、模型或支持能力。`openai` 协议先按配置确定兼容的聊天端点，保留已有版本前缀，避免双拼 `/v1`。将文字和图片分别映射到 `text` 和 `image_url` 的内联数据，工具参数按 JSON Schema 下发，聚合流式工具片段后校验。其他协议使用独立适配器及测试。工具和图像应分别探测，再验证同轮混合调用。拒绝图片、忽略工具、返回 HTML、无效流或模型替换时标记该能力不可用。

强制使用宿主请求代理。子进程向受限 IPC 传递模型请求，宿主校验目的、模型、体积、费用和出站授权，注入必要认证并回传过滤后的流。只允许配置绑定的 HTTPS 源与路径，显式授权的本机服务另设边界，禁止携带凭据跨源重定向。密钥不得进入 argv、环境、MCP、模型、事件、异常正文、日志或渲染进程。错误仅保留状态类别、请求关联号和安全提示。

### 5.3 轨道 B · 外部 CLI 与私有 MCP（D18）

外部 CLI 及其原生认证组件属于用户选择的本机软件。保留个人登录目录、原生令牌存储及会员订阅状态，允许 CLI 自身正常认证与刷新。宿主不复制、不读取登录令牌，不删除或重置个人配置。信任已核准的客户端遵守工具限制，威胁边界见 §5.6。

改造 `server/server-agy-cli.mjs:runSingleAgyTurn`、`server/server-agent-config.mjs:specs` 和 `scripts/agent-worker-cli.mjs:workerInvocation(agent,prompt,{role,sessionPolicy,tempDir,mcpBinding})`。拆掉 `audit:readOnly` 混用，角色由进程绑定。各轮新建一次性空 `cwd`、独立临时目录与空模型历史，关闭项目发现、记忆注入、插件、钩子、自定义指令、其他 MCP 和通用文件读取、搜索、写入、Shell、浏览器及命令执行工具。保留原生认证所需的最小用户配置定位，环境从白名单重建，清除继承的 API Key、代理凭据及调试注入项。严禁 `--add-dir <projectDir>`、挂载源码、项目、`.mgem`、选择、账本、审计、`ai-keys.json` 或以路径传递预览。

- 固定实测可执行入口与参数模板，禁止拼接 Shell。每轮仅可用私有 stdio MCP 桥，经受限继承管道或本机 ACL 管道连接宿主，绑定进程、单次握手、`taskId/epoch/turnId/role/jobId?`。凭据不入 argv。只实现握手及必要的 `tools/list / tools/call`，无任意资源、URL、文件或命令透传。限制帧、并发、时间与调用数，轮终撤销桥和临时目录，不触碰登录目录。
- `scheduler` 仅见授权十动作子集，`builder` 仅见 §5.5 本阶段子集，`audit / blind_audit` 零工具且不启动桥。盲审另需独立进程和单板图块。仅通过原生图块或受控工具结果看图。不能可靠关闭通用读写或 Shell 的版本禁用受影响角色，包括声称只读但仍能读任意文件的审计角色。
- 能力索引按 `CLI + 版本/二进制摘要 + 参数模板 + 配置 + 模型 + 角色` 记录 `untested / enabled / disabled`、证据和原因。下表为各角色的**验收要求**。当前仅 `agy`、`codex` 和 `claude` 适配器支持审核所需的直接图片块。`gemini` 和 `dsh` 的工具角色可尝试受控预览，不能据此启用无工具审核角色。每个组合独立检查，只有 `enabled` 可以使用。

| CLI | scheduler | builder | audit | blind_audit | 额外核查 |
|---|---|---|---|---|---|
| `agy` | 十动作、图块 | 五工具 | 零工具 | 单板、零工具 | 删除旧目录附加及工作区继承 |
| `codex` | 十动作、图块 | 五工具 | 零工具 | 单板、零工具 | 禁用默认工作区写入与命令 |
| `claude` | 十动作、图块 | 五工具 | 零工具 | 单板、零工具 | 禁止 Read、Glob、Grep 等通用读取 |
| `gemini` | 十动作、图块 | 五工具 | 零工具 | 单板、零工具 | 核实实际工具清单与调用拒绝，审批模式不足为证 |
| `dsh` | 十动作、图块 | 五工具 | 零工具 | 单板、零工具 | 单列 headless 适配器，禁止套用 custom 模板 |

`trackActiveNode`、摘要与广播只消费宿主净化事件，不展示原始 stdout、盲审正文、工具参数和调试帧。

### 5.4 两道视觉门禁（D01、D02、D16）

**主控看图**。宿主用内置解码与绘制能力生成随机合成图挑战，期望答案仅存内存。分别实测工具、图像和同轮图文工具调用，核对随机读数和格式，登记 `probeId`、模型、端点、协议、版本与有效期。切换能力组合、图像解析失败立即失效。CLI 也须在工具封禁后实测。无需 Blender 或 Python。

1. `inputs(projectPath)` 排除派生件，保留原图类型、角色、视角、标签、摘要和版本内稳定 `inputId`。首轮宿主在模型调用**之前**自动注入主 `source_image` 图片块（显式主图优先，否则按冻结顺序首张）及启用时的 `proportion_ruler_guide.png`。把已注入 ID 和剩余配额写入轮上下文，`status.inputs[]` 标示 `injected`。没有原画时明确按文字需求讨论或请补图。
2. 自动和工具补图共用 §5.1 单轮上限，优先主图、再标尺、再其他参考。超额项保留摘要和未看标记，通过 `inspect(kind:"input",inputId)` 在额度允许的本轮或后续轮按需取图。切轨只重发新租约授权的图块。关键参考未读时提示缺失并阻止自动生产。
3. 无视觉能力时仅可对话、基于已验证结构查询和规划、暂停或请求独立核验。不得声称看过原画或据此放行图像驱动首稿。需要视觉时返回 `VISION_REQUIRED`，改用已验证模型。文字转述、脚本高分、用户确认和探测通过均不能代替 §6.5 独立审计。

**3D 生产视觉环境**。首次启用生产及每次工具链指纹变化时，先对已配置 Blender 做真实小样体检。缺失报 `BLENDER_REQUIRED`，ABI、模块或小样不合格报 `VISION_RUNTIME_INCOMPATIBLE`，只封锁生产。无全局 Python、在线 pip 安装或修改 Blender 目录的前置步骤。

- 从核准的 Blender 安装解析其自带 `python.exe`，实测 CPython 版本、ABI、平台与架构。按支持矩阵将精确锁定的 **Pillow + numpy + opencv-python-headless** 和所需原生库预解包到 ASAR 外 `resources/vision/<python-abi>/`。每套 `manifest.json` 含 ABI、平台、架构、版本、依赖、逐文件 SHA-256、启动器与小样版本。校验受签名清单和实际文件，禁止跨 ABI 凑包。
- 统一可信启动器提供固定脚本 ID、实参和只读模块根。使用隔离启动（`-I -S -B`），由受信引导脚本显式注入已验 `sys.path` 和必要 DLL 目录，禁用户 site、外部 `PYTHONPATH`、当前目录导入和任意脚本。Node 侧 `server/server-blender.mjs:findVisionPython()` 与所有直接 `execFile` 调用统一返回或消费同一启动描述。移除生产路径的 PATH 探测和系统回退。`scripts/align_views.py`、`atomic_blender_mcp/agent_view_gate.py / agent_diagnostics.py / agent_critic_board.py`、生图验证、局部复核与重绘全部复用。
- `atomic_blender_mcp/agent_coloring.py` 现经 `MORPHOGEM_VISION_PYTHON` 直接 `subprocess.run` 调 `agent_coloring_complete.py`，必须改成同一可信启动器及经过验证的描述，继承相同隔离和 Job 限制。禁止仅改 Node 路径或依靠裸解释器环境变量。体检用带透明通道和已知色块的 PNG，验证解码、numpy 数组、OpenCV 变换、对齐、写回和回读像素，并从 Blender 内部实际跑通嵌套补色子进程。缓存键含 Blender、解释器、ABI、清单及启动器摘要，不能只测 import。

### 5.5 Worker 执行协议（D13、D14）

协议由 §5.1 的 `AgentRuntime` 共用。每个 Builder 绑定一项 `jobId + stage + partId? + baseDigest + epoch`。宿主提供受限工具描述，与主控命名空间互斥。下列为完整白名单，字段封闭，`Placement` 各分量与 §3.2 一致。`jobId`、来源、视图配方、目标目录、命令和出站许可由宿主注入。

```ts
type WorkerCall =
  | {name:"worker_get_context",args:{include?:("references"|"previous"|"repair"|"meshes")[]}}
  | {name:"worker_generate_views",args:{kind:"whole_views"|"part_design"|"part_views",
       brief:string,roles:ViewRole[]}}
  | {name:"worker_run_clay_script",args:{script:string}}
  | {name:"worker_repaint_meshes",args:{meshNames:string[],views?:ViewRole[]}}
  | {name:"worker_submit_assembly",args:{parts:{partId:Key,placement:Placement}[]}}
type WorkerContext = {stage:Stage,partId?:Key,part?:BomPart,dimensions?:[number,number,number],brief:string,baseDigest:Hash,shots:Shot[],
                      previousScript?:string,repairActions:string[],meshNames:string[],
                      components:Component[],remainingCalls:N}
type WorkerReply =
  | {ok:true,kind:"context",context:WorkerContext}
  | {ok:true,kind:"draft",draftId:UUID,digest:Hash,shots:Shot[],warnings:string[]}
  | {ok:false,error:{code:Code,message:string,retryable:boolean}}
```

| 工具 | 宿主执行、验证与返回 |
|---|---|
| `worker_get_context` | 只读、按需裁剪。返回本件尺寸、约束简报、允许的参考、上版脚本正文、净化修复项、网格名或组件。无通用文件接口，缺省只给当前阶段必需数据 |
| `worker_generate_views` | `kind` 必须等于已领的三种图像阶段之一。简报 1–2000 字符，角色唯一且与配方匹配。设计仅 `design`，整机只准标准正交角色，部件视图按路线补齐四向及必要顶、底和斜视。宿主计费生图、切分、对齐、校验图像及视图门后封存草案 |
| `worker_run_clay_script` | 仅 `clay`。UTF-8 源码非空且至多 256 KiB，宿主写为任务内 `build.py`，按 §5.6 的 `generated_script` 执行。只导入核验网格，另起可信脚本渲染、打分 |
| `worker_repaint_meshes` | 仅已授权的 `coloring` 局部重绘。1–128 个唯一且实际存在的网格名，可选视角为允许投影视角子集。宿主固定几何和相机，复查其余对象与材质。全量自动上色及 Stage A 同样走预算 |
| `worker_submit_assembly` | 仅 `assembly`。1–64 件，须与已冻结的合体集合一一对应，宿主解析组件 UUID、核对镜像与允许变换，再执行固定装配脚本。不能借此替换部件 |

同一 Builder 作业只开放上下文及匹配的一个生产工具，最多受理一次生产提交。按 `jobId + callId` 查重，约束 `jobId` 唯一提交，超时先查结果。工具只返回草案句柄，`settleJob` 独占验收、正规收据和选择变更。材料、全量上色、镜像、Tripo、final 和补审由宿主按已授权阶段调用固定实现。没有 BOM 工具、万能脚本执行或账本写入工具。审计两角色只收精选证据，返回 §5.1 对应结果。

### 5.6 非提权执行与污染处置（D17）

`desktop/package.json` 的 NSIS 安装为 `perMachine:false, allowElevation:false`。优先保证普通用户免提权安装、使用自定义路径下的便携版 Blender（如 `<BlenderDir>`）及正常 GPU 硬件渲染。在当前单用户权限内，防模型幻觉或提示注入修改 `.mgem`、选择、账本，防伪造评分、盲审及远端回执，防读取 `ai-keys.json` 和未经授权重复扣费。信任安装完整的宿主、受信启动器及经验证的软件。已被攻陷的操作系统、管理员或主动恶意的同权限本机程序超出本契约。空目录、提示词、哈希对比或 Job Object 单独均不能提供文件隔离。

| 执行类型 | 强制硬基线 |
|---|---|
| `trusted_pipeline` | 当前用户执行宿主固定且已验摘要的上色、材质、镜像、装配、渲染、诊断和评分脚本。环境白名单，严禁传入任何 API Key，独立一次性工作区，Blender 后台 `--factory-startup --disable-autoexec`，禁交互式 Live Bridge。进程运行前纳入 Job Object，限时、限内存、禁止子进程逃逸，超限、撤租或宿主退出树级强杀 |
| `generated_script` | 继承 `trusted_pipeline` 的全部进程限制。禁继承非必要句柄，密钥不得进入子进程环境或以明文落盘。受信引导脚本必须先安装并验证下述审计钩子，宿主必须执行运行前后完整性核验。所有机器均启用该基线，只有强制项缺失或无法验证时才报 `SANDBOX_UNAVAILABLE`，不得将生成脚本按可信脚本执行 |

**第一层 · 强制审计与完整性核验**。在执行任何生成代码（包括 `exec(build.py)`）前，受信引导脚本调用 `sys.addaudithook`，用受控探针验证钩子实际生效，保持到本次 Blender 进程退出。对 CPython 在操作前发出的[审计事件](https://docs.python.org/3/library/audit_events.html)同步检查，命中禁项立即抛出异常阻断，宿主记录拒绝并废止该次执行。

- 禁止 `socket` 网络连接（含外网与回环）、`subprocess.Popen`、`os.system` 等进程派生及 `ctypes.dlopen` 等动态库加载。
- 生成脚本仅可读写本任务独立临时目录，冻结输入副本和核准的 Blender 运行目录只读。对打开、枚举、改名、删除等事件校验实际访问模式及源、目标规范路径，拒绝其余位置的一切读写与删除。拒绝无法确认归属的句柄、越界链接及路径替换。禁止为着色器缓存向生成脚本放开整个用户目录。
- [PEP 578](https://peps.python.org/pep-0578/) 未提供钩子卸载接口。[CPython 官方说明](https://docs.python.org/3/library/sys.html#sys.addaudithook)指出，Python 层钩子可能被绕过。`sys.addaudithook` 依赖解释器发出的事件，不能保证覆盖 Blender 原生代码、驱动及全部系统调用。验收须区分已实测的事件阻断与 OS 级隔离。哈希复核只能发现留有变更的操作，不能证明敏感文件从未被读取。

执行前后宿主分别在 §4.3 事务锁内核对项目、工作区账本、选择、收据、评分与审计文件的清单和哈希基线，基线及可恢复副本由宿主独立保管，不向任务暴露路径或句柄。并发合法提交须有独立可信事件链逐项解释，不能简单采信新的磁盘摘要。核查新增、替换、删除与越界链接。导入时只接收符合限额的普通单链接文件，拒绝重解析点、符号链接、路径替换及模型提供的评分、审计、父边或收据。复制冻结后由新可信进程验证，禁止在可信脚本中导入生成代码。

越界修改立即报 `WORKSPACE_CONTAMINATED`，停领、撤租、杀树，废止本次结果并隔离临时区。由宿主按已核验快照回滚本次污染，保留独立取证记录和未决费用。无法证明归属或与用户改动冲突时冻结人工恢复，禁止用旧副本强盖。只有复核完整性与副作用后才可恢复。

**第二层 · 自适应 OS 增强隔离**。启动体检先在强制基线下验证实际 Blender 路径与硬件渲染，再以候选受限令牌或 AppContainer 对同一场景复测。按机器支持和用户配置覆盖 Eevee、Cycles 及适用的 CUDA、Vulkan 后端，核对实际 GPU 设备、着色器缓存、渲染输出及隔离效果。只有路径可读、硬件渲染正常且增强限制实测生效才叠加，静默回退 CPU 不算通过。

便携版目录 ACL、驱动或缓存与增强隔离不兼容时，基线体检通过即可按 `baseline` 继续建模，无需提权、修改安装目录 ACL 或关闭 GPU。仅增强层不可用不报 `SANDBOX_UNAVAILABLE`。宿主按任务记录 `isolationLevel`（`baseline` 或 `enhanced`）、实测后端、增强方式与回落原因。Blender 路径、版本、显卡驱动或后端变更时重新体检。污染事件不得触发自动降级重跑。

## 6. 动态改道、不可变谱系与 proportionSpec 兼容规则

### 6.1 工作区身份、统一绑定与 BOM 修订（D19、D20）

**先定位版本，再查收据**。入口 `resolveWorkspace(projectId, inputVersion) → {workspaceKey, key, dir, inputDigest, semanticDigest}` 只接受宿主登记的实例及版本。在项目锁下核对规范根、真实路径、非链接目录、版本登记和完整摘要，`dir` 只在宿主内流转。对当前生产另重读活动项目，历史只读使用冻结快照。无映射、歧义或短键碰撞一律禁止猜目录。换版见 §6.4。

`semanticDigest` 是输入语义的规范 SHA-256，按冻结顺序覆盖非派生参考的角色、视角、主次、内容摘要、实际传入的标签与指令、归一化启用比例签名和标尺内容。排除路径、时间、禁用滑杆、UI 展示、轨道和预算。`inputDigest` 绑定实例及物理输入并包含 `semanticDigest`，同字节换语义也触发 `InputChangeObserved`。绑定表的阶段 `semanticDigest` 单独对输入语义子集、有效部件语义、归一化尺寸与该阶段实际消费的布局、参考和规则取规范摘要。排除纯展示字段、BOM UUID 与未消费的下游配置。它须与原始来源链和依赖摘要同时通过，不能只凭全局相等推断可复用。

迁移 `server/server-blender-agent.mjs:inputs/createBlenderRun/exportAgentCheckpoints/afterGoal`、`server/server-agy-cli.mjs` 的 Trace 目录缓存与精修、导出、手动低模，`desktop/main.mjs` 的 `traceKey/traceRoot`，`server/server-agent-trace.mjs`、`scripts/agent-export.mjs`、`scripts/agent-model-plan.mjs:deriveLowPoly` 和所有恢复、投影、清理入口。缓存键至少含实例、版本和工作区，禁用裸短 `key` 拼接。`agentWorkspaceKey` 只保留旧目录迁移用途。

`scripts/agent-route.mjs` 的 `artifactStages` 为 `bom, whole_views, part_design, part_views`，`modelStages` 为 `clay, coloring, material`，`tripoStages` 为 `tripo_mesh, tripo_retexture`。`allMeshStages` 是后两者的并集。`orderedStages` 适合判断阶段成员，不能按下标推导所有生产先后关系。每个部件必须由 `partStageSequence(part,settings)` 生成实际序列，精修继续服从 `resolveRoute`。`lowpoly` 是交付后派生物。

生产记录一经封存，原始收据、输入、资源、父边及已引用的审计快照不可重写。修订另建 UUID 和计划版本。新增版本化绑定表，按 `(taskId,inputVersion,bomId,partId或根,stage)` 存 `headId, originalBaseId, semanticDigest, dependenciesDigest, routeDigest, auditDigest`。由宿主记录为什么某个旧头仍满足新 BOM。`scripts/agent-artifacts.mjs:receipt` 的 `fingerprint` 不包含完整父链，`sha256` 还绑定收据与 `parentHashes`，单凭同名、同图或相同指纹不足以复用。

**唯一绑定解析层**。参数 `ctx` 固定作用域、版本、活动 BOM、策略和本次一致快照。结果携带来源与验证状态，失败返回显式错误，禁止回退“磁盘最新”。

| 接口 | 责任 |
|---|---|
| `resolveActiveBinding(ctx,partId,stage)` | 解析活动头与原始基点，重验旧父链、阶段语义、路由、资源、回滚、镜像、审计与新依赖等价性。区分可查看、可补审与可生产 |
| `resolveEffectiveBom(ctx,headId?)` | 返回当前活动 BOM 及被证明等价的原 BOM 关系，校验原件身份和版本。历史父边只证明来源 |
| `resolveEffectiveViews(ctx,partId,stage)` | 取同一绑定的整机图、设计和有效部件图，逐项核对角色、收据、视图门和裁片，拒绝混用旧 `viewId` |
| `collectProtectedCheckpoints(ctx)` | 汇总所有存活任务、历史保留、精修分叉、跨 BOM 引用、预留作业、导出和发布意图所达的头、必要祖先、镜像源、审计与资源。清理及回滚在同一锁内复查，无完整证明即保留 |

统一替换 `agent-parallel.mjs:findBom/detectResumableParallelBatch`、`agent-route.mjs:resolveUpstreamBomForRoute/resolveRoute/assemblyConfig`、`blender-agent.mjs:findUpstreamSharedBase/findUpstreamBom/tripoViews`、`server/server-blender-agent.mjs:graphParts/findWholeViews/finishTurn` 的局部祖先猜测。调度、Worker 上下文、评分、审计、视图门、镜像、精修、屏障、DFS、交付、图回写、Trace、导出、低模、撤销、回滚和垃圾回收全部经同一层。旧收据验证仍走原始链，消费者迁移齐全后才启用跨 BOM 复用。

1. 锁内核对当前 `baseId`、`expectedRevision`、无未决旧工作及完整输入。新 BOM 使用 `validateArtifactMetadata/recordArtifact`，1–64 个唯一 `partKey`，新记录强制 `surfaceType`。尺寸为米，校验 `size` 与尺寸、`mirrorOf` 存在、主件非镜像、轴与表面类型一致。已删除 ID 不分配给无关新件。镜像主从需一次修订满足约束，禁止独自改型后留下不匹配镜像。
2. 为每个阶段建立实际依赖清单。设计依赖生效参考、比例、部件用途、几何尺寸及所用布局。视图增加设计收据、方向与校准版本。网格增加视图、视图门、必要前阶、建模参数及镜像源。装配增加完整头集合、安装点和变换。路由单独比较，不能因修改下游纹理设置使设计失效。没有可复核的依赖清单则从最早不确定阶段重建。
3. 以稳定 ID 做差异和反向依赖闭包，先计算复用、失效和预算预估，再原子提交新清单与活动绑定。失效仅撤下旧版本在当前计划的资格，保留原文件和历史审计。旧任务迟到不能覆盖新绑定。新计划重复使用合格头须重验原链、质量策略与输入，不复制审计给新 UUID。
4. 当前 `scripts/agent-parallel.mjs:detectResumableParallelBatch` 从 `selected.json` 向上找根，要求候选回到同一 `base.id`，还会排除已交付的批次。新实现保留该保守路径，另为明确授权的同输入跨 BOM 复用增加绑定解析。`runParallelParts`、`resolveRoute`、`server/server-blender-agent.mjs:graphParts`、装配和交付必须使用同一绑定判定。验证旧链仍到达原基点且新旧阶段依赖等价，不能把新 BOM 写成旧收据的父。消费者未迁移时退回重建。

| 变更 | 失效起点与保留条件 |
|---|---|
| 仅展示排序、未参与生产的别名 | 不影响内容的字段可保留。若名称、说明已作为语义输入，须重算设计依赖 |
| 新增或删除部件 | 新件从设计开始，删除件撤下绑定。重查整机布局和安装依赖。变更集合使旧合体及其派生物失效 |
| 尺寸、轮廓、材质语义或参考变化 | 从最早使用该信息的设计或视图重建。共用整机图改变时逐件证明其所用裁片及布局不变，否则所有依赖件失效 |
| 只改变装配变换 | 局部模型和参考坐标不变时保留部件，重建合体与最终交付。改变安装几何则扩展到相邻接口 |
| 镜像主件、轴或源头改变 | 旧镜像及下游失效。按真实主件阶段重建镜像，重新核对变换，禁止拼接旧镜像与新主件 |
| 阈值、并发、预算变化 | 不改输入身份。阈值变化重新核验候选，预算变化重新计算额度，运行中设置不一致先停发再接纳 |

### 6.2 表面改道与起链条件

| 条件 | `partStageSequence` 的完整部件序列 | 必需的生产来源 |
|---|---|---|
| `surfaceType === 'organic'` | `part_design → part_views → tripo_mesh` | 非镜像 `tripo_mesh.parent` 为同件已验四视图，`viewId` 精确匹配 |
| `hard_surface` 且 `hardSurfaceColoring !== 'blender'` | `part_design → part_views → clay → tripo_retexture` | `parent` 是同件合格白模，向上穿过白模修订链得到同一 `part_views`。校验 FBX 与四视图 |
| `hard_surface` 且 `hardSurfaceColoring === 'blender'` | `part_design → part_views → clay → coloring → material` | 同部件逐阶段验证，不能跳过 `coloring` 或把 Tripo 结果当白模 |
| 旧 BOM 无 `surfaceType` | 现有函数回落 `modelStages`，仍带设计和视图前缀 | 只兼容读取。新修订需明确类别，不擅自为旧项目启用收费路线 |

`organic → hard_surface` 和反向改道均生成新 BOM 版本与分支。先验证同一输入版本、同一部件、设计目的和尺寸未变、视图齐备且方向与门禁有效。满足则从 `part_views` 分叉。前者新建 `clay`，后者新建 `tripo_mesh`。若视图不合格退至设计，设计也不兼容则退至已确认的 BOM 或整机视图。禁止把旧 `tripo_mesh` 接成 `clay` 的父，或把旧白模、材质作为新 `tripo_mesh` 的父。旧网格可以用作注明来源的历史预览，不能成为验收证据。

仅调整硬表面上色方式时，已核准且白模依赖完全一致可从 `clay` 分叉，否则回退至合格视图。`scripts/blender-agent.mjs:executeTripoStageForBranch` 先验证分支目录、当前选择，`tripoViews` 检查阶段、部件和 `viewId`，重贴图前 `qualityIssue` 必须为空。远端操作只由宿主逐笔授权。返回后在当前租约下重验选择与输入。镜像使用主件同阶段的合法来源，保留 `mirroredFrom`，不重复远程调用。

**Tripo 逐操作协议（D21）**。上层一次 `tripo_mesh / tripo_retexture` Job 可能产生多笔远端操作。`runPart` 持有状态机，daemon 仅执行一次已登记的步骤。每步记录 `effectId, jobId, step, attempt, inputDigest, requestDigest, sourceId, selectedModelId?, createdOpId?, status, credits?, resultDigest?`，明确输入与输出模型映射。新步骤必须等前一步成功并独立核准成本。操作队列、点击次数、远端回执和费用按步骤核对。

| 步骤 | 调用与守卫 |
|---|---|
| 就绪与起点 | `ensureTripoReady` 核对登录、配额、能力和费率。缺登录报 `TRIPO_AUTH_REQUIRED` 并交 `TRIPO_BLOCKED`。柔体以四视图发一次 `generate`。硬表面只上传已验白模并记录上传回执，禁止再生成几何 |
| 选择 | `tripo_mcp/daemon.mjs` 拆开 `generate_and_export`。候选集合连同生成回执冻结，按计划中确定性策略或用户选择锁定**一个**成功候选，歧义交权。即使返回 4 个候选也禁止循环自动重贴图、UV 或导出。白模上传同样绑定唯一模型 |
| UV、重贴图 | 按路线分别发 `smart_uv` 和 `retexture`，未启用步骤显式记跳过。`src/tripo-postprocess.mjs:runSmartUvOnly/runRetexture` 拆除内部串联、自动导出和重复点击。每步只接受上步确定成功的模型 ID 与来源。把捕获的 `operator_id` 立即绑定为 `createdOpId` 并回传持久化 |
| 等待与导出 | `src/tripo-controller.mjs:generate/waitForModels/exportModels` 区分按钮就绪、一次提交、只读轮询与下载。只有同一操作的明确成功终态且目标模型对应、纹理要求满足，才可单独提交 `export`。核验实际下载、格式、贴图、快照、哈希与 `tripoModelId` 后封存。超时、进度消失、新资产出现或旧 FBX 存在均非成功证据 |

允许提交**之前**等待控件就绪。实际点击一旦发生就不得补点、备用 DOM 点击或自动重发。需任务号的提交未取得 `createdOpId`、已出站断线或等待超时无明确终态，立刻 `OUTCOME_UNKNOWN`，冻结对应预留和依赖，进入 `RECOVERING`。有 ID 只读查询原操作，无 ID 仅以可核验记录对账，无法确认则人工核实。纯下载另绑定唯一下载回执，结果不明同样封锁。明确失败保留消耗并交权，新尝试须重新授权。不能确定性对账的步骤不得宣称可自动恢复。

### 6.3 谱系与交付判定（D20）

`plan` 冻结范围，`advance.partIds` 只缩小本次领取集合，不能缩小交付范围。执行前后及发布时重算以下矩阵。图像或 BOM 分析目标只展示并停止，无网格不能发布 3D 成品。

| 范围 | 屏障与允许的交付 |
|---|---|
| 单件 `parts=1` | 按一条 `partStageSequence` 走完目标，无多件 `join` 或虚构 `assembly`。目标为 final 或 `requireFinal` 时，先交 `phase:"final"`，从同件合格末级网格生成单件 final，再到 `publish`。否则可在获准目标直接 `publish`。Tripo 单件保留模型、资源及来源元数据，本地单件按正常同件链核验 |
| 局部精修 | 冻结 `spec` 的源、目标件、阶段序列及允许改动，必须有新版本，未涉及件保持绑定和已发布状态。局部目标只验证指定闭包、单独交付该范围，不能声明整模完成。若请求重新合体，替换授权件及受影响镜像后对全集重跑屏障 |
| 整模合体 | 有效 BOM 全集各有合格末级头，变换及镜像一致才到 `join`，授权装配后按目标进入 `final` 或 `publish`。必须 final 时不能直接发布 assembly。每个边界单独交权，发布只认最新证据和可信交付决定 |

- `scripts/agent-route.mjs:readReceipt/readManifest` 校验 UUID、文件边界与回滚标志。`scripts/blender-agent.mjs:checkpoint` 和 `artifactCheckpoint` 负责实际内容校验。不能用只读到的元数据恢复合格资格。`finishTurn.safeCheckpoint` 的损坏回退只可用于诊断。
- `server/server-blender-agent.mjs:finishTurn` 内部 `walkMeshLineage` 从 `final.parent`、`assembly.components[].id`、模型必要前阶和 `mirroredFrom` 递归。沿用路径集合判环、全局读缓存、最大深度 `MAX_LINEAGE_NODES=256`、总量 `MAX_TOTAL_LINEAGE_NODES=256×64`。缓存命中也要检查当前深度加缓存子树深度。跨输入、跨件非法边、缺资源、超限、缺审或撤回节点均拒绝。共享 DAG 子树按节点缓存，禁止把同层复用误判为环。
- Tripo 从 `meshSourceIssue` 验证视图或同件白模，镜像检验相同阶段、主件非二次镜像、`tripoModelId` 一致。`tripo_retexture` 还需沿白模走完整网格审计。装配先 `verifyJoin` 核对活动头覆盖全部预期部件恰好一次，再 `verifyAssemblyMirrorConsistency` 检查镜像与同台主件的实际阶段绑定。两项不可互替。
- `checkHybridSource(dir,asset,settings,reason)` 只处理 `assembly/final`。`invalid_final_source` 仅容许有 `tripoModelId` 的单件 final，来源须为同件 Tripo 阶段，`sha256/tripoModelId/faces/resources` 一致且 final 不带 `components`。`invalid_assembly_components` 仅容许真实装配、至多 64 件、各自 ID 与部件匹配且均为网格阶段，至少含一件 Tripo。其余原因不豁免。返回为空、异常或存在 `issue` 都不能放行。该兼容分支必须在绑定、磁盘和结构校验之后执行。
- 发布前重新读取项目和 `selected`，核对输入、策略、任务范围、未完成阶段、审计、`deliveryIssue`、`requireFinal`、`needsReview`、`hardVeto` 和上述来源。分支精修只发布目标允许的成果。`verify(delivery)` 将每项判定写入证据，失败保持上一已发布版本。导出清单不充当审计。

### 6.4 比例版本与独立历史指针

`server/server-blender-agent.mjs:inputs(projectPath)` 以解析后的项目路径、依次加入的参考文件名与字节计算 SHA-256，取前 16 个十六进制字符为 `key`。忽略 `n.data?.unifiedPartId != null` 的派生输入。`public/proportion-mannequin.mjs:normalizeProportionSpec` 归一化后仅在启用时加入 `renderProportionMannequinRgba` 生成的 1024×1024 浅色带标签 `proportion_ruler_guide.png`。旧键的兼容计算必须一致，实际工作区由 `resolveWorkspace` 返回。`checkInputs` 还比较设置。不要把预算或轨道写入旧键算法。

| 变化 | 兼容处理 |
|---|---|
| 缺省、禁用、仅编辑禁用状态的滑杆 | `proportionSpecStamp` 为 `keep`，保持旧键和现有输入版本，不创建比例图 |
| 启用、关闭、有效比例参数或姿势改变 | 新建 `inputVersion`，重算完整 `inputDigest` 与兼容 `key`。从已确认的新输入重启，不复用旧活动生产头 |
| 不同原始参数归一化到同一有效值，参考和比例图一致 | 保留版本。只切预设名且几何签名不变不触发重建 |
| 有效签名变化但渲染字节相同，或短键碰撞、切回旧键 | 仍按完整身份隔离，禁止按短键自动继承 `selected.json`、审计或未完成批次 |
| 相同签名但渲染器变更导致比例图改变 | 图像输入已变，需换版并记录渲染版本。非人形忽略比例的建模提示不改变工作区身份规则 |

新增 `inputDigest` 使用带类型与长度的规范记录，覆盖项目实例、解析路径、`semanticDigest`、有序参考名与字节摘要、归一化的 `proportionSpecStamp` 和实际比例图摘要。短键继续作为兼容定位符。宿主维护 `(projectId,inputVersion) → {key,inputDigest,semanticDigest,workspaceKey}`。首个可验证版本沿用旧目录，重复键的新版本使用独立目录，例如 `<key>-<inputVersion>`。所有读写者经统一解析器定位，包括 `createBlenderRun`、精修、追踪、导出、发布与并行恢复。`agentWorkspaceKey` 继续返回旧格式，不能作为跨版本授权凭证。旧项目无摘要时先从真实输入和收据验证，无法证明则只供历史浏览。

发现输入漂移时，立即使旧生产租约失效，回到静止决策点，除查看、暂停和处置本次输入漂移外均拒绝生产操作。`revise(inputs)` 在确认后冻结旧版，撤销其写租约，新版本初始选择为空。额外的历史关联只放入 `master-state.json` 和 `PlanRevised` 事件，结构为 `historyRef:{taskId,inputVersion,workspaceKey,checkpointId,reason,at} | null`。其中 `checkpointId` 可为空，`reason` 可为 `proportion_changed / references_changed / restored`。它只供受权历史对照，不能写入 `parent/parents/parentHashes/components/mirroredFrom/viewId`，不能由 `walkMeshLineage`、`meshSourceIssue`、`resolveRoute`、恢复选择或评分器遍历。切回旧参数仍是一次新版本转换，历史对照不可使旧审计自动生效。

### 6.5 全阶段视觉审核与盲审隔离（D22）

每个阶段都必须有可重算的审核结论。下表规定最低证据。`audit` 是普通独立视觉复核，`blind_audit` 是带图内证明的独立盲审，两者零工具。缺少要求的证据即未通过，不能把本地三阶段评分公式生搬到其他阶段。

| 阶段 | 宿主硬检查 | 视觉要求 |
|---|---|---|
| `bom` | 元数据、尺寸、引用、镜像、路线、费用和确认算法 | scheduler 查阅已注入参考，文字清单无网格盲审，用户门禁独立 |
| `whole_views` | 有效 BOM、角色、方向、布局和比例 | `audit` 对照全图检查一致性，合法 skip 无空审计 |
| `part_design / part_views` | 隔离件身份、方向、对齐、四向覆盖、门禁与标尺 | `audit` 复核轮廓、色彩、缺视角和遮挡，门禁失败不能放行 |
| `clay / coloring / material` | 各阶段独立脚本评分、阈值、来源与资源 | 每头强制 `blind_audit`，按现有 70% 脚本 + 30% 盲审、最低分及否决规则执行。上色不能抵消结构缺陷 |
| `tripo_mesh / tripo_retexture` | 远端回执、来源、几何、纹理、导入与本地多角度渲染 | 每头强制 `blind_audit`，检查轮廓、缺件、纹理及重贴图几何保持。使用独立量表，禁止伪造本地白模分 |
| 镜像派生 | 同阶段主件、镜像轴、来源和几何变换 | 按实际目标阶段独立审核，检查左右一致，禁止复制主件回执 |
| `assembly / final` | 全集或单件来源、变换、资源、拓扑和交付策略 | 每头强制 `blind_audit`，用装配或成品板检查接缝、穿插、缺件、比例和最终外观，含单件 final |
| `lowpoly` | 独立派生、源交付摘要、面数与资源 | 与高模对照 `audit`，不修改高模交付结论 |

新增盲审阶段必须先落实固定板式、量表键、阈值、否决和版本化验证器，缺任一项禁用相应交付。所有 `needsReview` 另须完成普通复核。`verify(stage/delivery)` 只读已有证明并登记核验，绝不隐式调用付费审计。

**首审与独立补审**。正常生产在编译时显式列出必审依赖和独立 Job。只有在本次授权、预算和边界内才能领首审，先于下一生产阶段。正常待首审是阻塞依赖，审计任务丢失、执行失败或证据失效才按缺审交权。后续 `advance` 编译时若来源和资源可信，唯一缺口为缺失或已过期的必要审计，先对原 `checkpointId + digest + policyDigest + auditKind` 去重编译 `audit_only` 独立 Job。只绑定所需材料、板式与角色，独立占用 jobs、模型、时间和费用预留。不得重建网格、重跑 Tripo、换选择、覆盖原审计或消耗建模尝试。结算只追加新审计快照并重算有效性，交权后再决定推进。已否决不得靠重复抽审洗分，损坏、篡改、错来源先隔离，不能补审掩盖。

`scripts/agent-studio-workers.mjs:createStudioWorkers` 调用 `runIsolatedBlindCritic`，当前仅对 `modelStages` 且具有已验证 `render_iso.png` 的资产制作独立审查板。现有 `blindDir`、`critic_sheet.png`、`convId:''`、`MORPHOGEM_AGENT_ROLE:'audit'` 和 `MORPHOGEM_BLIND_CRITIC:'1'` 是基础条件。新适配器必须在装配提示前将其识别为 `blind_audit`，执行下列固定流程。

1. 宿主从已验证文件及允许的视觉参考生成审查板。输入白名单仅含固定 `scripts/agent-critic.mjs:blindCriticPrompt` 所需的阶段、受限部件标识、协议、图板存在标志及该板。移除自由项目描述、文件元数据与可识别的历史评价。图中任何指令视为画面内容。
2. 在组装消息之前绕过项目记忆检索、项目组 Skill、用户偏好、历史会话、建模简报、修复建议、其他审计、分数、目标阈值和主控摘要。禁止项目目录发现、模型跨轮缓存和工具访问。不得先注入再靠提示要求忽略。普通审计与盲审不能共用会话、预览句柄或临时目录。
3. 每次用 `generateProofCode` 生成新的六位图内证明，期望值不得作为文字输入。`evaluateBlindCriticResponse` 校验格式、证明、量表和否决条件。证明或格式无效最多再试一次，换图、换进程、换会话。两次失败、无可用视觉、缺规定图板或审计损坏均阻断对应验收，禁止回退脚本单判。
4. 宿主将证明结果、图板摘要、检查点摘要、视图门版本、协议、渠道模型标识、评分和否决原因绑定为不可变审计快照。`scripts/agent-quality.mjs:readAuditRecord/resolveQuality` 重查有效证据，`audit-<id>.json` 仅由宿主维护。新审计保留旧快照，禁止把原始审计库暴露给工人。`formatBuilderRepairNote` 只在审计结束后向生产侧提供允许的修复信息，不得回流到下次盲审。

---

## 7. 按项目组沉淀 Skill 体系（`SKILL.md` + `.mgmod` 统一语义与美术零门槛工作流）

### 7.1 统一规则层：消除两套规范并存

为避免出现“内置 `skills/`、社区 `.mgmod` 的 `prompt-rules.md`、项目组 Skill”三套互不相通的规则系统，本架构实施以下并轨：

- **`.mgmod` 只做分发与打包载体**：用于项目组内部一键打包、导入、导出和分享（可同时携带模板预设、默认建模参数和一组 `SKILL.md`）。
- **`SKILL.md` 成为唯一运行时规则语义层**：采用标准 YAML Frontmatter + Markdown 正文格式，由宿主统一解析、裁剪和定向注入，禁止让客户端自行扫描目录。
- **旧 `prompt-rules.md` 平滑兼容**：加载既有 `.mgmod`（如 `builtin-mods/mecha-fantasy-arsenal/prompt-rules.md`）时，宿主自动将其适配为 `kind: "experience"`、`scope: "mod"` 的条件经验条目，不破坏存量 Mod 包。

### 7.2 三层作用域与目录存储布局

所有 Skill 按作用域分层解析，高优先级作用域只能细化策略或收紧质量标准，**禁止放宽宿主硬安全边界或跳过盲审**：

```text
<AppCore>/skills/                          # L1: builtin 通用 3D 工艺底座（只读，随版本更新）
  morphogem-*/SKILL.md

<UserData>/skills/groups/<groupId>/        # L2: group 项目组规范（可纳入团队 Git/SVN 或 .mgmod 分发）
  group.json                               # 项目组元信息：名称、默认模型配置、默认 proportionSpec、绑定 Mod
  index.json                               # 宿主维护的轻量摘要索引与版本哈希缓存
  active/<skillId>.md                      # 已批准生效的标准 SKILL.md
  candidates/<proposalId>.json             # 待美术/TA 审核的候选提案（含证据指针与差异对比）
  dormant/<skillId>.md                     # 超过 90 天未验证或降权休眠的旧规则

<ProjectDir>/work/master/skills/           # L3: project 当前工程临时候选（不自动扩散到项目组）
  candidates/<proposalId>.json
```

工程 `.mgem` 的 `project.json` 仅记录 `projectGroupId` 与当时生效的 `skillSnapshot`（`{skillId, version}[]`），保证工程换电脑打开时能提示导入缺失的项目组包，且重放历史计划时严格回溯原版本摘要。

### 7.3 结构化硬约束、条件经验与版本（D23）

标准 `SKILL.md` 使用受限 YAML Frontmatter 与 Markdown 正文。示例中的参数仅演示一个项目组已审批的炮塔规则。

```yaml
---
schemaVersion: 1
skillId: slg-turret-topology
title: 炮塔与底座的网格交付约束
groupId: group-slg-worldmap
kind: hard_constraint
stage: [bom, clay, material, final]
appliesWhen:
  assetCategory: [building, weapon]
  surfaceType: [hard_surface]
  topology: [quad]
constraints:
  - {validator: maxFaces, value: 60000}
  - {validator: minQuadRatio, value: 0.8}
  - {validator: forbiddenStages, values: [tripo_retexture]}
priority: 70
ttlDays: 90
version: "<sha256-of-canonical-content>"
---
## 适用说明
对符合上述条件的炮塔部件检查末级面数与四边面占比，规划时排除重贴图路线。
```

- **解析**。禁止自定义标签、别名、动态表达式、重复键及未知字段。`skillId/groupId` 为 `Key`，内置规则可省组，范围取自已授权注册表。`stage: Stage[]` 非空去重，`SkillRef.stage` 同型。`skill.list(stage)` 做成员过滤，`propose(stage)` 的单阶段候选入库时包装为数组。`appliesWhen` 仅允许登记的资产、表面、拓扑枚举，字段间 AND、字段内 OR，缺字段不限制，缺判断依据时提示补齐。优先级 1–100 只影响经验排序。
- **`hard_constraint`** 必须含非空 `constraints: [{validator, value/values}]`。每项封闭且只允许匹配的一个取值字段。仅项目组 TA 或获授权的管理角色可批准。宿主加载所有命中硬约束，不受提示词 Top-K 限制。正文、用户建议与 Mod 无权注册校验器、脚本、正则表达式、文件或命令。
- **`experience`** 只含建议、触发条件与正反例，禁止携带 `constraints`。旧 Mod 与模型提案默认属于此类，审批后可经 `master_skill` 定向读取。任何规则都不能跳过宿主安全、计费及质量门禁，`audit / blind_audit` 不加载任何 Skill 或项目记忆。

| 白名单 validator | 参数及合并 | 强制检查点 |
|---|---|---|
| `maxFaces / minFaces` | `value` 正安全整数，上限取小、下限取大 | 计划解析拓扑预算，逐件网格实测与 `deliveryIssue` 复核 |
| `minQuadRatio` | `value` 有限数 0–1，下限取大 | 网格统计、发布前复算，缺指标阻断 |
| `minHeadRatio / maxHeadRatio` | `value` 有限正数，按比例模块合法范围再取交集 | 启用的 `proportionSpec` 和计划校验 |
| `forbiddenStages` | `values` 为非空去重 `Stage[]`，禁用取并集 | `validateArtifactMetadata` 后路由编译、领取和交付复验 |

`plan` 和各次重编按作用域、适用部件和阶段与宿主策略求交，预判整条路径。下限高于上限、禁用后无可达路线、必需指标不可计算或硬规则相互矛盾均报 `CONSTRAINT_CONFLICT`，列出规则 ID、版本、字段和冲突值，整笔计划不激活。禁止用优先级覆盖硬限制。冻结有效参数、编译器版本及摘要，`settings`、生产后检查与交付共用。

**版本与索引分离**。`version = SHA-256(UTF8(canonicalJSON({meta, body})))`，`meta` 仅含上述不可变语义元数据，排除 `version` 自身。对象键递归排序，集合去重排序，正文统一 LF，保留语义空白。内容变化生成新版本。宿主 `index.json` 按作用域、ID 和版本保存可变的 `confidence / lastVerifiedAt / status / evidence / approvedBy / approvedAt`、引用与反馈统计。降权、验证和休眠不改变版本。旧文件迁移须校验旧摘要、保留旧快照与新旧映射，导入不能继承外部自称的批准状态。

### 7.4 面向美术项目组的 4 类高频沉淀内容

紧贴当前混合管线，项目组 Skill 优先沉淀美术日常最容易重复返工的四类资产知识：
1. **柔体 / 硬表面分流习惯**：例如“二次元角色的头发/披风/裙摆默认 `organic` 走 Tripo。武器/法杖/护肩/载具默认 `hard_surface` 走 Blender 白模 + Tripo 4K 上色”。
2. **比例与美术风格基线**：默认头身比与肩腰臀比例（直接联动 `proportionSpec`）、体块厚度安全下限、去阴影纯固有色与禁 2D 黑描边约束。
3. **拓扑与交付标准**：Quad 四边面 / 自动拓扑选择、单件与整模面数区间、Tripo Smart UV / 4K vs 8K / 去光照开关默认值。
4. **高频翻车避坑清单**：从真实项目中总结的“薄片兵器侧面防塌陷”“镂空雕花先去白洞再投色”“异形软甲改道判定”等可执行经验。

### 7.5 蒸馏闭环、防过拟合与衰减机制

防止把“某一个角色的偶发修补”错误固化为全局铁律（过拟合污染），采用**三阶段漏斗 + 人工审核晋升**：

```mermaid
flowchart LR
    T["交付或精修验收通过"] --> U["PostDeliveryRequested · 验证范围与额度"]
    U --> D["比较修复前后证据与人工指令"]
    D --> C["master_skill(op: propose)\n写入 L3 工程候选\nstate = pending_review"]
    C --> UI["美术侧边弹出\n「经验建议卡片」(人话)"]
    UI -->|"美术忽略/拒绝"| DROP["丢弃，不污染库"]
    UI -->|"美术点击「收入本项目组」"| G1["进入 L2 项目组候选区\n记录来源项目与证据 UUID"]
    G1 -->|"跨 2-3 个独立项目复现\n+ 留出项目无退化 + TA 一键批准"| ACT["晋升为 L2 active SKILL.md\n计算规范 SHA-256 version"]
    ACT -->|"实战失败降权 / 90天未验证"| DORM["自动转入 dormant 休眠区\n待 TA 复审或归档"]
```

- **上下文控制与前缀缓存保护**：主会话系统提示**仅常驻极短的「项目组 Skill 摘要索引」**（每条仅含 `skillId`、`stage`、`title` 与一句话触发条件，控制在 ~600 token 内）。进入具体里程碑（如 `BOM_READY`、`STALE`）时，主会话再按需调用 `master_skill(op: "read")` 拉取 **Top-K（默认 ≤ 3 条）** 正文，兼顾推理准确率与 Provider prompt cache 命中率。
- **失败降权与 90 天休眠**：每次被引用进计划的 Skill 会随任务写入 `skillVersions`。若引用某 `experience` 后在对应阶段连续触发 `STALE` 或人工覆盖回退，宿主自动记录负反馈并降低 `confidence`（低于 `0.4` 提示复审）。超过 `ttlDays`（默认 90 天）未在验收通过的项目中被正向验证，自动移入 `dormant/` 不再参与默认召回。

---

## 8. 面向美术的前端 UI/UX 与交互流设计

所有前端交互坚持**“对美术零命令行、零 JSON、零 Markdown 门槛”**原则，依托现有 `public/agy-sessions-ui.mjs`、`public/ai-config.mjs`、`public/agent-flow.mjs` 与 `public/mod-manager-ui.mjs` 渐进演进。

### 8.1 统一主会话抽屉升级（`public/agy-sessions-ui.mjs`）

抽屉按 `taskId + seq` 订阅和补页，发现缺口重取 `status`。顶栏显示轨道、实测视觉能力、项目组、任务阶段、剩余决策轮、模型请求、工具、作业、图片与费用预留。输入条区分主图、标尺和未看参考。只按 `Decision.kind` 和 `decision.evidence` 渲染以下六类卡片，重开用 `inspect(milestone)` 取同一结构。缺图显示缺项，预览过期重新取句柄。禁止从文本日志解析操作或审核结论。

| 卡片 | 证据展示与交互 |
|---|---|
| `BOM_READY` | 完整表格展示 ID、名称、描述、尺寸、相对比例、安装与变换、镜像、表面、工艺路线、估价和歧义。显示是否需确认。改件或切换路线先生成修订草案并重新验算，确认开工绑定新证据 |
| `WHOLE_VIEWS_READY` | 按角色展示已到、缺失、冲突、标尺版本及视图门。支持 `image-zoom.mjs` 放大、请求重绘或在通过后继续 |
| `BATCH_EXCEPTION` | 分栏列成功、失败、未启动和可复用件。按件并排展示参考、前后候选、脱敏对比板、缺陷与允许选项。合体失败标明缺件，补审和重建分开 |
| `STALE` | 展示连续次数、候选、分差、缺失量变化、对比图、已试策略和改道建议。强停后明确恢复入口 |
| `TRIPO_BLOCKED` | 显示登录、动作、远端号、回执和可能扣费状态。`TRIPO_AUTH_REQUIRED` 引导前往 Tripo 工作区，登录后先复检、对账。仅 `canResume` 时开放续跑，未知态禁止再次提交 |
| `DELIVERY_READY` | `join` 展示全集与变换并确认合体，`final` 展示实际来源并确认生成，`publish` 展示最终正斜视、面数、四边面占比、来源和逐项检查后才可确认入库。分别提供授权导出和局部精修入口 |

切换项目组先展示适用规则差异，仅影响新计划。自然语言修改发 `UserMessageReceived`，改图发宿主观察事件，交付后精修走 `TaskForked`。费用、换版及交付由独立可信 UI 提交 §4.1 的 `UserDecision`，过期按钮禁用并刷新。自动通过的卡片保留只读记录。日志只显示本地化动作摘要与关联号，禁止展示原始参数、密钥和内部堆栈。

### 8.2 双轨配置体验重构（`public/ai-config.mjs`）

将当前容易让美术困惑的「CLI · API Keys」弹窗重新按**美术理解路径**组织：

- **默认首屏改为「模型接入方式」二选一卡片**：
  - **推荐（美术开箱即用）：API / 中转站直连（内置引擎）**——直接从「API 渠道」下拉选择已配置的对话/视觉模型（如公司 InferGate）与生图模型。提供一键「连接与视觉能力体检」按钮（运行 5.4 的一次性合成图探测并回显 `对话 ✓ / 工具 ✓ / 视觉 ✓`）。
  - **高级（订阅与开发者）：本机 CLI 接入**——选择 `Antigravity (agy)`、`Codex`、`Claude Code`、`Gemini CLI`、`DeepSeek Harness (dsh)`，保留原生登录并按角色标明未验证、可用或禁用及原因，展示 MCP 握手结果。
- **生产环境体检**单独展示 Blender、Python ABI、私有包、真实图像小样与两级执行状态。缺失时仍开放 API 对话和拆件方案，生产按钮显示具体缺项。提供 `confirmBeforeProduction` 开关和本次费用范围，关闭确认不越过独立门禁。
- **主控与建模 Worker 独立路由（默认折叠在「高级分配」）**：支持“主控用高视觉理解中转站模型 + 重型 Blender `build.py` Worker 路由到强编程 CLI/模型”的异构组合，且支持一键导出/导入**脱敏项目组配置模板**（含 BaseURL、模型名、项目组 Skill，不含个人 API Key）。

### 8.3 项目组 Skill 管理面板与零 Markdown 卡片（联动 `public/mod-manager-ui.mjs`）

- **任务结束后的「经验建议卡片」**：当主会话在验收通过或局部精修完成后调用 `master_skill(op: "propose")`，聊天底部轻量浮现一张可忽略的建议卡，用通俗中文显示「刚才通过把披风改为柔体解决了白模折痕，是否记为『二次元角色组』的拆件经验？」，提供「收入本项目组（候选）」「编辑文案」「忽略」三个按钮。
- **项目组 Skill 管理页签**：
  - 按「生效中 / 待审核候选 / 已休眠」三列卡片展示，支持 TA 一键「批准生效」「降级休眠」「设为硬约束（绑定宿主检查项）」。
  - 面向普通美术默认展示表单化视图（标题、适用阶段标签、触发条件、正反例对比图），高级用户可展开查看/编辑底层标准 `SKILL.md`。
  - 点击**「导出项目组扩展包（.mgmod）」**即可将本组生效 Skill + 默认比例/面数配置打成单个 `.mgmod` 文件发给同事双击导入。

---

## 9. 后端契约测试、安全对抗与验收矩阵

### 9.1 测试入口与证据（D24）

**两套判据分开使用**。本章 `P0-xx / P1-xx / P2-xx` 是测试风险分组，第 10 章 `P0a / P0b / P0c / P1-A / P1-B / P2 / P3` 是开发顺序。每步只按 §10.1 所列的开发退出证据判断是否可集成。Mock Runtime 可证明协议与计数，不能证明系统隔离、实际模型看图、登录保持或真实扣费边界。

在仓库根使用 Node.js ≥22.19.0 运行完整主控测试。先安装两个子目录的依赖，再恢复并校验私有视觉包。套件使用临时工程和测试凭据。运行真实设备或外部渠道的验收时，另行记录环境和费用范围。

```powershell
npm --prefix desktop ci
npm --prefix tripo_mcp ci
node scripts/ensure-vision-pack.mjs
node --test test/master-control.test.mjs test/master-recovery.test.mjs test/master-runtime.test.mjs test/master-lineage.test.mjs test/master-provider.test.mjs test/master-skills-mcp.test.mjs
node --test test/agent-config.test.mjs test/agent-image.test.mjs test/agent-worker-cli.test.mjs
node --test test/agent-export.test.mjs test/agent-worker-cli.test.mjs test/agent-worker-guard.test.mjs test/agy-cli-sessions.test.mjs test/agy-safety.test.mjs
node --test test/agent-parallel.test.mjs test/agent-hybrid-pipeline.test.mjs test/agent-hybrid-tripo.test.mjs test/agent-refinement.test.mjs test/agent-quality.test.mjs test/agent-critic.test.mjs test/blender-agent.test.mjs
node --test test/agent-key-flow.test.mjs test/ai-keys.test.mjs test/agent-config.test.mjs test/agent-project-inputs.test.mjs
```

可用 `node --test --test-name-pattern="P0-" test/master-*.test.mjs` 按风险分组筛选，替换为 `P1-`、`P2-` 或 `P3-` 复用。部分回归按行为命名，筛选无法覆盖所有探测、恢复和图像用例。全量回归运行 `npm test`。记录退出码、执行数、跳过数、失败 ID 和脱敏摘要，确认目标用例确实执行。真实中转站联调单列。

统一夹具包含确定性时钟、可控 UUID、两个项目、双宿主竞争、模拟运行时、可记录调用次数的 `callTripo`、合格及损坏的收据与审计、可在每个持久化边界强制退出的独立进程。BOM 至少有有机主件、硬表面主件及镜像件。独立观察文件哈希、实际子进程权限、远程请求计数、发布次数、账本归约结果和剩余额度。禁止用提示词字符串匹配代替权限或交付验收。

### 9.2 P0 · 写入安全、控制权和正确交付

| ID / 类型 | 操作与故障注入 | 必须满足的判据 |
|---|---|---|
| P0-01 三级校验 | 提取 §3.2 唯一 JSON 块，用 `desktop/node_modules/ajv/dist/2020` 的 `strict:true` 编译，跑十动作全分支、读写信封、条件字段和降级归一化往返，注入多余字段、错类型、重复键、路径、越界值 | 正例唯一匹配，`select` 部件必带、根禁带 `partId`。反例在执行前拒绝，未产生生产写入和派工。区分解析、Schema 与业务失败 |
| P0-02 并发 | 同版不同键同时 `advance`，再重放胜者、同键改参、跨轨重放、换项目套用 | 只产生一个生产操作和一份预留。分别命中原操作、`REVISION_CONFLICT`、`IDEMPOTENCY_CONFLICT` 或作用域拒绝。失效凭据无权重放 |
| P0-03 调度 | 首轮规划后连续返回 BOM、整机视图、批次故障、停滞、Tripo 阻断、合体证据。另给普通对话、旧派工标记和精修输入 | 六种事件分别观察到独立交权。没有新授权时 `workers.work`、`fanOut`、合体和修复调用计数不增。精修不越界，非 direct 路径保持原行为 |
| P0-04 预算 | 并发部件争最后一份额度，分别限制轮次、成本、Tripo、时间、阶段尝试。重复指纹至 2 次和 4 次，切轨再试 | 预留不超限，未知费用不释放。第 2 次先交权，第 4 次强停，另一件的进展不清零。重启不增加额度 |
| P0-05 非提权执行与 GPU | 普通用户安装，覆盖常规路径和 `<BlenderDir>` 便携版。对固定管线与生成脚本分别实测基线、增强成功及 ACL、驱动或缓存不兼容。按支持范围渲染 Eevee/Cycles 小样并核对 CUDA/Vulkan 实际设备。逐项移除基线条件，用隔离工程、密钥哨兵、越界链接、过期句柄与模拟篡改验证。复测 API、启用的 CLI 角色与私有桥 | 免提权，增强不兼容时记录等级及原因，基线仍能建模且 GPU 不降为 CPU。仅缺强制项或无法验证时报 `SANDBOX_UNAVAILABLE`。无明文密钥、无 Live Bridge，限时、限内存及树级强杀有效。钩子先于生成代码生效，网络、进程、动态库和文件越界探针均被阻断。项目、账本、收据或审计污染触发 `WORKSPACE_CONTAMINATED` 并废止、回滚或冻结，伪造评分与盲审无效。CLI 保留登录，无法封禁通用文件或 Shell 工具的角色禁用 |
| P0-06 视觉 | 纯文本模型自报通过，模型忽略图片、证明错误两次、脚本满分但审计缺失，向项目记忆和 Skill 放唯一标记 | 均无独立验收通过。盲审请求、环境及可见文件无标记。证明重试最多一次且更换图板。无审计伪造或跳步 |
| P0-07 崩溃 | 在日志追加前后、快照改名前后、发布替换后未结算、外部已送达未收到 ID 时终止宿主，再启动两次 | 归约一致，已完成发布恰一次。未知远程工作没有第二次发送，预留保留，原键可查询。日志缺尾可按 4.4 修复，中段坏行冻结 |
| P0-08 取消 | `drain` 与 `cancel` 分别在并发工作中触发，制造旧代次迟到回调、工具参数半帧和 UI 断线 | 停发及时，撤租后无旧写入，半帧不执行。UI 重连事件无缺口，不重派已受理工作 |
| P0-09 谱系 | 混合合体缺一件、重复件、错 `viewId`、白模未过、跨件父边、镜像错主件、错误 `final` 资源、回滚节点、环与超深路径 | `walkMeshLineage/checkHybridSource/verifyJoin` 不接受任一非法组合。正确混合来源能通过。发布前后核对原项目及选择摘要 |
| P0-10 交付 | 部分完成时导出低分或否决候选，重复导出。尝试把导出成功、手写完成标记、残留 `pendingStages` 当成交付 | 一份可校验清单，评分和否决标记保留。未改变选择或启动生产。仅合格 `verify(delivery)` 产生持久完成事件 |
| P0-11 轮与事件 | 首轮图块、缺标尺额度、补看、切轨重取，`plan → advance`、4/5 次准备、两个终结、同轮提案、导出与生产交错 | 首稿仅宿主落一次 BOM，Builder 零调用。有门禁等待，无门禁可自动继续。旁路和计量只增 seq，过期生产版本拒绝，终结后无第二次派工 |
| P0-12 唤醒 | 重投里程碑、决定、结算及认领中断，注入普通修改、IDLE 改图、交付后精修与经验提案 | 每个有效边界只唤醒一次，等待无空转。自然语言不能付费、换版或交付。分叉无父写权，无提案扩权 |
| P0-13 调度 | Mock Runtime 连续请求下一阶段，部件失败时并发领件，缺审补审，工作模型工具续推，模拟 Render-to-Paint、Stage A 与证明重试 | 单次执行一个阶段，失败后零新领取。补审无网格或 Tripo 调用。四维计数独立且所有模型及图像调用先预留，重放不重扣 |
| P0-14 项目事务 | UI 保存、图投影、分支提交与低模同时竞争。在 `PublishIntent` 前后、每个替换点、提交未回包时崩溃 | 固定锁序无死锁。恢复得到相同候选 UUID 与归档字节，竞争改动保留，无半成品可见 |
| P0-15 Tripo | 4 个候选、已点无 ID、回执丢失、迟到、仅有新资产、超时无成功态、重启再附着 | 仅一件进入 UV/重贴图，逐步意图与扣费对应。未知态无第二次点击，无成功终态零导出。明确失败需新授权 |
| P0-16 交付与审计 | 遍历 §6.5 各行，单件本地及 Tripo、局部精修、整模混合。去掉每一必审项或替换图板，注入否决 | 缺证不交付，补审不能洗分。单件无空装配，局部不替换无关件，整模逐一通过 join、适用的 final 和 publish |

### 9.3 P1 · 恢复、改道与双轨互操作

| ID / 类型 | 操作与故障注入 | 必须满足的判据 |
|---|---|---|
| P1-01 断线 | A 完成一件后切 B，B 等待用户时切回 A，替换旧进程回调。再以精修 `spec` 重启 | 任务与目标稳定，`epoch` 递增。完成件不重做，等待问题及预算不丢。普通并行与精修恢复互不混用 |
| P1-02 BOM | 执行增删、纯别名、局部尺寸、安装点、镜像源、只改变换六组修订。对跨基点候选分别提供完整或残缺证据 | 比较预期失效集合和实际派工集合。无关分支不重做，缺依赖证明时重建。旧收据、父哈希、历史审计不变 |
| P1-03 改道 | 有机与硬表面双向切换，硬表面两种上色方式互换，旧无类型 BOM 只读。使用错件和过期视图 | 全部序列与 `partStageSequence` 一致。跨类别从合格视图起链，换上色可从合格白模起链，镜像不增远端请求。禁止旧网格充当新父 |
| P1-04 比例 | 禁用编辑、启用、有效比例改变、归一化等价、关闭、同图异签名、模拟同短键、只改预算、回写派生图 | 旧键规则与 `test/agent-hybrid-pipeline.test.mjs` 一致。有效变化生成新版本并隔离选择。历史可浏览，生产 DFS 不访问 `historyRef` |
| P1-05 CLI | 每个适配器做能力握手、私有 MCP 往返、并发工具、取消、无工具、模型切换及空会话启动 | 角色分离，可用主控支持相同十动作契约。未支持能力拒绝启用。无旧项目配置、目录或授权泄漏 |
| P1-06 API 模拟 | 本地兼容服务记录脱敏请求，覆盖工具分片、图片和工具同轮、限流、认证失败、坏流、跨源重定向、忽视图片 | 路径前缀正确，图片摘要一致，认证仅送授权目的地。每次调用唯一结算。能力失效立即阻断验收。日志、账本和错误无密钥 |
| P1-07 中转站联调 | 在已授权的 InferGate 等测试渠道配置实际模型、可用协议及费用上限。分别运行文本工具、随机图片读数、图文加 `status`、中断和独立盲审 | 记录脱敏模型、协议、图片摘要、工具次数、用量及退出状态。认可视觉配置须读对随机图、正确调用一次工具、通过独立新板验证。缺渠道或配额标为未验证 |
| P1-08 打包 | 无全局 Node、无源码依赖目录的干净桌面安装，启动内嵌轨。分别模拟 22.16、合规 Node、资源缺失与签名错误 | 合规包可离线导入并完成工具回环。其他情况明确拒绝，CLI 仍可经授权附着。`app-core` 不依赖外置模块 |
| P1-09 故障恢复 | Tripo 未登录、白模后断线、远端回执晚到、发布前项目修改、`selected.json` 竞争、缺失快照 | 已验视图和白模可保留，无重复扣费动作。第三方修改不被覆盖。仅可信日志能恢复任务 |
| P1-10 Skill | 提案含调用工具指令，另一个项目使用相同技能 ID。批准后更换版本并重放旧计划 | 提案不生效，版本与作用域严格匹配，旧计划保持原摘要。独立审计工具和输入无 Skill |
| P1-11 视觉依赖 | 无 CLI、系统 Python、Blender 下 API 图文与首稿。再配置 Blender，换错 ABI、DLL、哈希、子进程路径并跑真实样图 | 前者仍可讨论和保存 BOM，生产明确阻断。后者 Node 与嵌套 Python 仅使用私有包，小样输出可验证，安装树不变 |
| P1-12 Worker | 四角色分别传错结果，测试五工具全分支、跨件提交、越阶段、重复提交、盲审工具调用和脚本污染 | 仅允许匹配任务的工具与唯一草案，零通用工具、零伪造收据。所有非法结果拒绝 |
| P1-13 导出 | 超出 Trace 展示窗口的早期头、两种模式、否决过滤、单件 Tripo final、双格式、导出中断和重放 | 全量索引可查，ids 明确拒绝不符项。目录与清单稳定，元数据完整，每种格式独立实算 SHA-256 |
| P1-14 规则 | 混合来源上限、下限、禁用集及不可达组合，伪造 validator，调整置信度、休眠或改正文 | 取严格交集，冲突在 plan 阻断。索引变化不重算内容版本，正文变化产生新版本。硬规则不受 Top-K 截断 |

### 9.4 P2 · 容量、兼容与可观测性

| ID / 类型 | 执行方式 | 必须满足的判据 |
|---|---|---|
| P2-01 边界 | 64 件批次、65 件拒绝、深度 256 与 257、共享子图、总量边界、32 与 33 个导出 ID | 合法边界成功，越界在提交前拒绝。缓存不掩盖深路径，峰值并发始终不超授权 |
| P2-02 重放 | 固定种子生成一万条事件，随机切断快照、分页读取并多次重放。记录耗时和内存 | 每次归约的状态、余额、幂等索引和有效头摘要一致。事件页拼接无漏重。记录基线供后续版本比较 |
| P2-03 生命周期 | 两轨反复启动、超时、取消、切换 100 轮，检查子进程、临时目录、文件句柄及订阅 | 无遗留可调用通道或活动子进程。清理失败可追踪并隔离。凭据哨兵在全部持久输出中零命中 |
| P2-04 兼容 | 旧工作区无账本、旧标记导出、不同语言 UI、旧项目复制到新路径 | 不从文本合成通过证据。旧标记经统一鉴权。语言不改变码值，路径变更不误继承旧实例授权 |
| P2-05 请求容量 | 64 件逐件填满中文名称、描述、安装、尺寸、变换与镜像字段，分别生成首稿与修订，另测降级和超限请求 | `Buffer.byteLength(JSON.stringify(request),'utf8') < 512 * 1024`，正标量上界 1000 通过，0、负数、数组拒绝。等值旧记录只读折算。并发压力下峰值 ≤ 8 且不超过各项上限 |
| P2-06 消费者一致性 | 同短键异语义、切回旧输入、分叉共享头，遍历 Trace、导出、低模、清理及 §6.1 所列消费者 | 版本目录一致，授权集合独立，保护集完整。绝不误删被引用的祖先、审计或导出源 |

### 9.5 上线安全门禁

1. 每次发版对实际开放范围执行全部适用 P0 安全用例，失败、跳过或缺证即阻断该发布范围。通用写入、费用、隔离或交付防线失效阻断整包。尚未实现的轨道、角色或功能必须默认不可用，并实测拒绝路径，不能用 Mock 成功标记其已支持。
2. P1 按声明的渠道、版本、平台、ABI 和角色逐项验证。真实中转站仅在已授权费用范围内测试，CLI 登录保持与私有桥、Blender 权限和嵌套小样、Tripo 受控联调、干净安装及升级回归均须留实证。Electron 升级复测窗口、IPC、Tripo 工作区、项目保存、升级及卸载数据保留。默认安装包检查无额外 Node，备选构建须有 §5.2 的阻断证据。
3. P2 留存容量及资源趋势，越权、重复扣费、谱系误放或覆盖用户数据均按 P0 处理。迁移 `test/agent-hybrid-pipeline.test.mjs` 保留最终内容与原子性断言，另断言交权前零发布。保留 `test/agent-worker-guard.test.mjs` 的只读防线，新增仅经授权控制面写入的正例。

---

## 10. 分阶段实施记录与维护清单

### 10.1 分阶段实施路线与开发退出条件（D24）

下表保留设计阶段约定的实施顺序、职责范围和验收要求，便于定位回归和核对依赖。维护时按受影响模块选取测试，并以 §9.5 核查实际开放范围。

| 阶段 | 工作范围与主要文件 | 开发退出证据 |
|---|---|---|
| **P0a 契约、状态机与单阶段调度底座** | 新增 `server/server-master-controller.mjs`、`server/server-master-ledger.mjs`、`scripts/master-schema.mjs` 和 `AgentRuntime` 接口及 Mock Runtime。落实三级 Schema、十动作、四类轮权限、首份 BOM、证据联合、可信事件、幂等、双计数、预算与唤醒记录。改 `scripts/agent-artifacts.mjs / agent-parallel.mjs / agent-route.mjs`，抽出五个单阶段原语 | Mock 验收 P0-01、02、04、11–13 的契约路径及 P2-05。首轮到交权、事件重放、并发失败停领均可复现。无真实模型、Blender 或远端依赖 |
| **P0b 统一事务与执行安全** | 新增项目事务管理器、`server/server-sandbox.mjs` 和 `resolveWorkspace`。改 `server/server-ai-session.mjs / server/server-blender.mjs / server/server-blender-agent.mjs / server/server-agy-cli.mjs / server/server-agent-trace.mjs / desktop/main.mjs` 及 `scripts/agent-projection.mjs / blender-agent.mjs / agent-export.mjs / agent-model-plan.mjs`。实现发布暂存、分级 Blender、保护集、版本解析及全量导出。同步改 `scripts/agent-tripo.mjs`、`tripo_mcp/daemon.mjs`、`tripo_mcp/src/tripo-controller.mjs`、`tripo_mcp/src/tripo-postprocess.mjs`，逐操作对账 | P0-05 本机执行子集、07、08、14、15，P1-04、09、13。实测锁竞争和受限进程，受控 daemon 夹具验证无连点及超时不导出。跨 BOM 暂按同基点保守拒绝 |
| **P0c 主控交权与确认卡基础版** | `server/server-agy-cli.mjs:executeMaster` 拆首轮 plan 锁，改 `server/server-blender-agent.mjs:schedulerPrompt/fanOut/finishTurn`、`scripts/agent-studio-workers.mjs`、`server.mjs`、`public/agy-sessions-ui.mjs / agent-flow.mjs`。接通可信事件、SSE、自动唤醒、六卡、阶段审核与交付屏障 | Mock 驱动 P0-03、09–13、16。验证同轮准备、确认与拒绝、断线补页、无授权零发布、非 direct 回归。不得把模拟盲审当作上线证明 |
| **P1-A 内置 pi 与 API Worker** | 升级 `desktop/package.json` 与锁文件到满足 §5.2 的 Electron 39+。`desktop/main.mjs` 用 `utilityProcess.fork` 加载 `resources/agent-runtime/` 独立 bundle。实现 `server/server-agent-runtime.mjs`、`server/server-ai-keys.mjs` 宿主代理、`public/ai-config.mjs` 与 Worker 五工具。迁移 `server/server-blender.mjs`、`scripts/blender-agent.mjs / agent-image.mjs / agent-studio-workers.mjs / agent-critic.mjs / agent-quality.mjs`、`atomic_blender_mcp/agent_coloring.py`，构建 ABI 私有包、独立审计与中转站视觉门禁 | P0-05/06/16 的 API 范围，P1-06、08、11、12，干净安装验证零依赖规划与配置后生产。真实中转站 P1-07 按发布配置单列 |
| **P1-B CLI 与动态改道** | `scripts/master-mcp-bridge.mjs`、`server/server-agent-config.mjs / server/server-agy-cli.mjs`、`scripts/agent-worker-cli.mjs / agent-studio-workers.mjs` 保留原生登录并逐角色实测。完成 §6.1 全消费者绑定解析、跨 BOM 复用、精修分叉、动态改道与历史隔离 | P1-01–05、09、12、P2-06 和 CLI 适用的 P0-05/06。能力矩阵记录禁用原因，迁移不全不得打开复用 |
| **P2 项目组 Skill** | `server/server-project-skills.mjs`、`server/server-mods.mjs`、`server.mjs`、`public/mgem-project.mjs / agy-sessions-ui.mjs / skill-manager-ui.mjs / mod-manager-ui.mjs`。接入硬约束编译器、版本索引、经验蒸馏、人工晋升与 `.mgmod` 并轨 | P1-10、14 和 P2 全组，留出项目无退化，两个审计角色均无 Skill 输入 |
| **P3 可选外部 morphogem-mcp** | `server/server-mcp-host.mjs`、`server.mjs`、`public/ai-config.mjs`。默认关闭，仅显式授权的本机回环、独立可撤销令牌和任务范围，复用十动作。不得暴露可信 UI 事件或 Worker 权限 | 验证默认关闭、令牌与实例隔离、撤销即停、重放拒绝及无外部服务的美术主流程 |

### 10.2 维护与交接

- 变更控制面时，先核对 §3.2、`scripts/master-schema.mjs` 与 `test/master-control.test.mjs`。同步更新适配器、错误码、事件与界面，保留旧任务恢复所需的格式。
- 修改角色、模型或 CLI 时，同时验证 `untested`、`disabled`、`enabled`，覆盖探测前暂停、同一任务续跑和重复请求。检查工具清单、模型选择、费用与取消行为。
- 修改生产或导出时，区分草稿、检查点、导出和正式发布。核对精修范围、旧版本回读、重复请求及中断恢复。
- 交接时记录涉及的符号与契约、实际命令、退出码、跳过项和未经实测的服务或设备。保留用户原有改动，使用临时工程进行回归。
