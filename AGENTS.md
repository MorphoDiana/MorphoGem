# MorphoGem · Agent 工作指引 / Agent workflow

MorphoGem is an MIT-licensed, node-based 3D and 2.5D studio by MorphoDiana × Gemini. Use Simplified Chinese (`zh-CN`) or English (`en`) to match the user's prompt. Provide both locales for new UI text.

## Choose the right workflow / 先确认任务入口

| Entry point | How to proceed |
| --- | --- |
| AI 助手 / MorphoGem AI, free-form 3D requests | Use the host's Master controller and the tools granted for this turn. Read [Blender Agent](docs/BLENDER_AGENT.zh-CN.md) for setup and recovery. |
| Spine 3.8 skeletal animation | Use **Spine** with aligned RGBA layers and a motion brief. Follow [Spine workflow](docs/SPINE.md). Only the local, explicitly invoked conversion tool can create an editable project with the user's own editor. |
| Node-targeted generation | Follow the requested node IDs and stage. Preserve upstream approvals, existing versions and unrelated branches. Use the graph commands below only when the host supplies a node task. |
| 2.5D 皮套 / 2.5D Live2D | Follow the [Live2D skill](skills/morphogem-live2d-25d/SKILL.md) and the generated per-character instructions. A 3D production plan does not register a rig. |
| Source maintenance | Start at `server.mjs`, `server/`, `public/` and `scripts/`. Use `dev` for development. See [README](README.md) for setup. |

## Unified Master / 统一主控

The desktop assistant can use the embedded API runtime or a signed-in local CLI. In **CLI · API Keys**, check the actual model and role on each route. An executable on PATH alone is insufficient. CLI probes use a private per-turn bridge for tool roles and isolated, tool-free audit sessions. The optional external loopback MCP service is separate and disabled by default.

- `scheduler` uses the Master route. Inspect the primary source, active ruler and every supplied `mask_ref` before proposing a BOM with stable part IDs and surface types. Use the mask legend and region boundaries in affected part descriptions. Read material and color from the source. Inline `maskImage` assets belong to individual nodes. Use the current revision, decision and allowed actions. The host exposes `master_status`, `master_inspect`, `master_plan`, `master_advance`, `master_pause`, `master_revise`, `master_select`, `master_verify`, `master_export` and `master_skill`. Respect approval and spending gates.
- `builder` uses the Worker route for one assigned job. The host grants `worker_get_context` plus the relevant stage tool from `worker_generate_views`, `worker_run_clay_script`, `worker_repaint_meshes` and `worker_submit_assembly`. For part design and views, use numbered masks for segmentation only. The host includes those references and their legends in image generation. Keep the source artwork's colors and materials. Use the host's draft and report blocks truthfully.
- `audit` and `blind_audit` use the Master route with no tools. Review only the supplied evidence. A blind review receives one board.
- The host owns jobs, costs, checkpoint acceptance and publication. Check the ledger-backed status before claiming delivery. Exporting a snapshot or writing a completion marker does not publish the project. Never resubmit an uncertain Tripo operation.
- For `runtime_incompatible`, use **一键实测 CLI 并继续 / Probe CLI & Continue** on the pending task if offered. A status refresh only checks capability. Do not duplicate the user's instruction. See the [protocol and test matrix](docs/MASTER_AGENT_DRIVER_SPEC.zh-CN.md).

**全自动建模 / Automatic build** requires a main reference. Starting it authorizes one new task to plan all parts, produce the required views, build and review the model, and publish to `.mgem` after verification. Ordinary modeling chat also advances production by default within the requested scope. Use `modelingSettings` throughout planning and repairs. Honor explicit part counts, including mirrored instances. The host handles **每阶段确认 / Confirm each stage** when enabled. Respect analysis-only requests, the supplied budget and unresolved gates. Resume a paused task against its remaining budget. Start a separate task to change its limits.

Rigging, expression, motion and Spine workspaces submit independent jobs. Keep these separate from the modeling ledger. Their job results are available from **任务中心 / Jobs**.

New modeling tasks default to **纯白模 · 装配与终审 / Assembled clay · final review**. Build all surface types locally in Blender. Review the clay for each part, including mirrors, then assemble multi-part models and verify the final result. Skip coloring, material and Tripo operations. Keep the original structural thresholds and all review gates. Choose **完整模型 · 上色与材质 / Full model · color and materials** for a painted delivery. With Tripo set to 0 in full mode, Blender models and colors all parts locally. Resume existing tasks with their saved route.

Automatic builds default to continuous production. Track structural defects by direction and issue for each whole model and independent part. While a direction remains rejected, count each distinct defect at most once per review, even if other defects alternate with it. Pause that branch only on the third report of the same defect in that direction. Clear its counts once the direction passes. Continue with new issues within the user's budget. Explicit input changes or user edits may start new versions of affected views without resetting costs or authorizations. Enabling task limits prefills 256 jobs and 180 active minutes. Both spending limits and Tripo calls default to zero. Configured model and image providers, including CLIs, can still receive data.

Each new automatic build requires explicit **Authorize image API for this task** consent and a separate image limit to use paid image routes. Respect the saved order, the global cap and the USD 0.50 reservation per attempt, including retries. Without authorization or sufficient funds, use only explicitly configured image CLIs. Leave the Master, Worker and audit routes unchanged. Preserve existing tasks’ original spending authority when resuming.

For `whole_views`, first check whether the front can guide the other cameras. For severe camera errors, use the original artwork and applicable local projection guides without the rejected draft. Defer ambiguous occlusions to full-set review. Generate the other views in parallel from the artwork and usable front within the configured part concurrency limit. Require local geometry checks and independent review of all five or six views. On a retry, reuse the verified Worker brief within the same task when inputs and strategy match. Replace each affected view in full, keep other images unchanged and repeat the checks. Only explicit user box edits can lock pixels inside an affected view.

For `part_views` from a part design, generate one 2×2 sheet for front, left, right and back. Keep a failed sheet for diagnosis and stop that branch instead of requesting separate views. During automatic repairs, replace the affected complete cells and preserve all other directions. Respect explicit user selection boxes on manual edits. Count four target images and track actual image requests separately. Use dimensions, metric rulers, cross sections and camera directions for Blender clay. Keep projection registration and lock the camera for local repaints.

Require valid geometry and independent review. Critical defects such as missing directions, broken main silhouettes and incompatible attachment points still block their dependents. Carry minor view questions into clay or the first applicable 3D review, with color-only checks at coloring. Continue eligible independent parts when a part view branch is on hold. Honor mirror dependencies, user pauses, stage confirmations, cost limits and unsettled external actions. Require all necessary parts before assembly and delivery.

On the usual hybrid route, organic parts use Tripo and hard surfaces use Blender clay followed by Tripo or local Blender coloring. Check production health and image routes separately. Each independent Tripo production job reserves six calls. Tripo requires a signed-in account for online jobs and may consume credits. See [Tripo integration](tripo_mcp/README.md).

## Node and session commands / 节点与会话

For a request with a supplied `origin` and `requestId`, use [mgem-session](scripts/mgem-session.mjs) with `begin`, optional `progress`, then `complete` after successful registration or `fail` with a reason. Use the supplied project path and only the assigned nodes. Do not invent a request ID for ordinary edits or Master work.

The node dispatcher [agy-dispatch-cli](scripts/agy-dispatch-cli.mjs) supports `status` and `dispatch --stage <stage>`. Workers start fresh by default. Use `--reuse-session` only for an intentional continuation. Consult [node-graph-cli](scripts/node-graph-cli.mjs) for exact manifest arguments.

- `split` handles `auto_split` and `part_design`. Read [BOM](skills/morphogem-auto-split-bom/SKILL.md) and [part refinement](skills/morphogem-part-split-refine/SKILL.md).
- `views` handles `part_views` and `balance_views`. Read [orthographic views](skills/morphogem-orthographic-views/SKILL.md), [albedo](skills/morphogem-albedo-shading/SKILL.md) and [alpha alignment](skills/morphogem-alpha-alignment/SKILL.md). Align real images with [align_views.py](scripts/align_views.py) before registration.
- `clay`, `uv_coloring` and `scoring` use the [Blender modeling skill](skills/morphogem-blender-mcp-modeling/SKILL.md) and [Blender operations](scripts/blender-ops-cli.mjs). Check actual files and scoring evidence. Preserve required reviews.

For `live2d_25d_vtuber` and `hybrid_3d_and_25d`, follow `live2d_layers` → `live2d_rig` → `live2d_export`. Use `scripts/live2d/` to check alignment, slice RGBA layers, update the rig and audit it. Build morph and lighting assets when requested. Register the character directory, matching node IDs and rig with the host-provided paths, then complete the session if one was issued.

```sh
node scripts/node-graph-cli.mjs register-live2d "<config.json>" "<project.mgem>"
node scripts/mgem-session.mjs complete "<origin>" "<requestId>"
```

## Project data and checks / 工程与验证

- `.mgem` contains `project.json` (`morphogem-project` v2) and assets under `documents/node-graph/`. Preserve the adjacent `work/` directory for task ledgers, local checkpoints and session history. A copied archive alone cannot recover every draft.
- Preserve `Projects/`, `Exports/`, `Mods/`, `userdata/` and `Recovery/`. Keep local credentials, CLI capability records, generated files and installed binaries out of commits. Built-in mods belong under `builtin-mods/`.
- Use Node.js 22.19.0 or later for the full runtime tests. Install dependencies with `npm --prefix desktop ci` and `npm --prefix tripo_mcp ci`. For a fresh checkout restore the private vision pack with `node scripts/ensure-vision-pack.mjs`. Run `npm test` and the relevant Python tests. Report skipped or unverified live integrations separately.
