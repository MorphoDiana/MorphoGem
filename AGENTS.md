# MorphoGem — Agent Global Workflow Guide (中文 / English)

**MorphoGem** is an open-source (MIT) visual **Node-Graph 2D-to-3D Character & Prop Studio** created by **MorphoDiana × Gemini**. It combines arbitrary node-based multi-reference part decomposition, community `.mgmod` extensions, an embedded silent Tripo Studio MCP daemon, and Three.js / Blender multi-part assembly export.

> **Supported Languages**: Simplified Chinese (`zh-CN`) and English (`en`) ONLY. Always reply to the user in the language requested by the prompt (`zh-CN` or `en`).

---

## 1. Core Architecture & File Formats

- **`.mgem` Project Archive**: Standard ZIP store archive containing `project.json` (`format: "morphogem-project"`, `version: 2`) and content-addressed binary blobs under `documents/node-graph/*` (PNG/JPG/WebP references, aligned RGBA multi-view PNGs, FBX meshes, and textures).
- **`.mgmod` Community Mod Package**: Distributable Mod archive loaded from `builtin-mods/` and `<InstallDir>/Mods/`, providing custom whole-graph templates, `Space`-menu branch presets, and specialized AI craft rules (`prompt-rules.md`).
- **User Data Safety**: User projects (`Projects/`), merged 3D exports (`Exports/`), community mods (`Mods/`), and login sessions (`userdata/`) are isolated from application code and preserved across client upgrades and uninstallations.

---

## 2. In-App Antigravity CLI (`agy`) Master + Dispatched Worker Architecture

MorphoGem runs all AI stages natively inside the application using the user's local `agy` CLI (`--input-format stream-json --output-format stream-json --add-dir <projectDir>`). **No cross-software copy-paste or external MCP servers are required.**

Each project persists its session state in `<projectDir>/work/agy-sessions.json` using a **single primary Master Studio conversation + 5 on-demand dispatched specialist workers**:

- **Primary Master Conversation (`master` — 主控会话)** with **Autonomous Goal Mode**: Handles user conversation, overall pipeline planning, inspecting live node-graph state (`scripts/agy-dispatch-cli.mjs status`), and orchestrating autonomous multi-round Goal loops until `.mgem` targets and `model_scorer` thresholds (`clayThreshold` / `coloringThreshold` / `materialThreshold`) genuinely pass. Emits `<!-- MORPHOGEM_GOAL_COMPLETE -->` once verified against `.mgem` ground truth, or `<!-- MORPHOGEM_WAITING_USER -->` when user input or canvas part confirmation is required.
- **Fresh Isolated Specialist Workers** (`scripts/agy-dispatch-cli.mjs dispatch --stage <stage>`): By default, **every dispatch (especially modeling and scoring iterations) launches a brand-new clean `agy` conversation** (`convId = ''`, never reusing stale `--conversation` history; pass `--reuse-session` only when explicitly continuing a single conversational tweak). Each dispatch archives its own `logs` snapshot in `dispatches[]`:
  1. **`split` (拆分图 / Split & Refine)** — `auto_split` BOM planning + `part_design` isolation/refinement (`register-auto-split`, `register-designs`, `align_views.py --single`).
  2. **`views` (做视图 / Orthographic Views)** — `part_views` / `balance_views` 4/6-view orthographic decomposition (`align_views.py`, `register-views`).
  3. **`clay` (做白模 / Clay Modeling & Assembly)** — `blender_model` (`clay` / `clay_assembly`) + `clay_assembly` via `scripts/blender-ops-cli.mjs run-bmesh` / `clay-assembly-check` + `node-graph-cli.mjs register-blender-stage` / `register-clay-assembly`. Automatically receives existing `work/<id>_clay_build.py` + latest score audit board PNG + `repairActions[]` so fresh iterations surgically patch the previous script.
  4. **`uv_coloring` (上色展UV / UV & Coloring)** — `blender_model` (`coloring` / `material`) via `scripts/blender-ops-cli.mjs apply-uv-coloring` / `apply-pbr-material`.
  5. **`scoring` (打分 / Render & Audit)** — Local Blender rendering + Python V2/5D quantitative scoring (`node-graph-cli.mjs score-blender-node`) followed by a fresh unbiased read-only visual critique logged with `scripts/blender-ops-cli.mjs write-scoring-audit`.

### Required Skill References per Stage
- `split` / `views`: [`skills/morphogem-auto-split-bom/SKILL.md`](skills/morphogem-auto-split-bom/SKILL.md), [`skills/morphogem-part-split-refine/SKILL.md`](skills/morphogem-part-split-refine/SKILL.md), [`skills/morphogem-orthographic-views/SKILL.md`](skills/morphogem-orthographic-views/SKILL.md), [`skills/morphogem-albedo-shading/SKILL.md`](skills/morphogem-albedo-shading/SKILL.md), [`skills/morphogem-alpha-alignment/SKILL.md`](skills/morphogem-alpha-alignment/SKILL.md).
- `clay` / `uv_coloring` / `scoring`: [`skills/morphogem-blender-mcp-modeling/SKILL.md`](skills/morphogem-blender-mcp-modeling/SKILL.md).

---

## 3. 2.5D / Live2D Avatar & Cubism PSD Pipeline (`skills/morphogem-live2d-25d/`)

When the user uses the `live2d_25d_vtuber` or `hybrid_3d_and_25d` Node-Graph templates (containing `live2d_layers` → `live2d_rig` → `live2d_export`):

1. **Read the 2.5D Skill First**: [`skills/morphogem-live2d-25d/SKILL.md`](skills/morphogem-live2d-25d/SKILL.md).
2. **Pixel-Locked Multi-Pass Decomposition & Deterministic Scripts** (`scripts/live2d/`):
   - Verify drift (< 1px) & anchor MAE (< 3.0) with `python scripts/live2d/align_check.py`.
   - Slice straight-RGBA de-haloed layers with `python scripts/live2d/slice_layers.py --update-rig`.
   - Optionally generate multi-view optical-flow head turns (`build_morph.py`) and 2.5D normal/depth lighting (`build_lighting.py`).
   - Pack Live2D Cubism grouped PSD (`pack_cubism_psd.py`) and run 11-point 0..100 audit (`audit_rig.py --strict --json`).
3. **Hot-Register Back into `.mgem` Canvas**:
   ```bash
   node "<MorphoGemRoot>/scripts/node-graph-cli.mjs" register-live2d "<directory>/work/register-live2d.json" "<path>"
   node "<MorphoGemRoot>/scripts/mgem-session.mjs" complete <origin> <requestId>
   ```
4. **Real-Time 2.5D Viewport**: Switch to **`🎭 2.5D Live2D Viewport`** in the header to drive the model via Mouse, Offline MediaPipe Face Landmarker, Microphone Formant Lip-Sync, or capture zero-drift 3D→2.5D multi-view head morphs from the 3D viewport, and export Cubism PSD or transparent Animated WebP / Sprite Sheet / WebM.

---

## 4. Built-in Local 3D & Tripo Support

- All 3D BMesh modeling, `UV_LookDev` unwrapping, 3D Z-buffer albedo projection, Dual-Scale Colored AO PBR upgrade, clay assembly check, and V2/5D quantitative scoring execute locally inside MorphoGem using `scripts/blender-ops-cli.mjs` and the configured Blender executable (`blender.exe`).
- Optional Tripo Studio integration remains available inside the embedded **Tripo** workspace tab for importing legacy `.glb`/`.fbx` assets.
