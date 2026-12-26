# Getting started with MorphoGem

[简体中文](TUTORIAL.zh-CN.md) · [Project overview](../README.md)

This guide follows the desktop app on the `dev` branch. Windows installers are available on [Releases](https://github.com/MorphoDiana/MorphoGem/releases). Menus and features can differ between published builds and the development branch. For the current source build, follow the desktop instructions in the [README](../README.md).

| Goal | Where to start |
| --- | --- |
| Try a moving avatar without preparing artwork | Open the empty **2.5D Live2D** viewport and choose **Load Built-in Demo Avatar**. Move the mouse to see Lumi turn and blink. |
| Ask the AI to plan a model before building | Upload concept art, configure a vision model in **Master AI** and keep production confirmation enabled. |
| Build a 3D character or prop | Start with **Unified Hybrid**, check Blender and image generation, then decide which parts should use Tripo. |
| Review views, geometry and materials one part at a time | Pick an **Advanced Nodes** template in the upper left of **Node Graph**. |
| Produce a layered PSD or VTube Studio assets | Choose **2.5D Live2D Avatar & Cubism PSD** and follow section 5. |

## 1. Create and save a project

1. Choose **File → New Project** and enter a project name in the top bar. If the progress view is open, click **Back to canvas**.
2. Choose a template first. Switching templates or pressing **↻** rebuilds the nodes and connections. Press `Ctrl+Shift+S` to export an existing project before changing its layout.
3. Click the **Source Concept** node or drop a PNG, JPG or WebP image up to 25 MB onto it. For a first run, try a desk lamp with its full silhouette visible against a plain background. For a character, use the optional proportions editor to adjust head-to-body ratio, shoulder width and leg length.
4. Press `Ctrl+S` to save. Use **File → Export Package (.mgem)** to share the project and **File → Import / Open .mgem** to load it. Keep a separate backup of the project's `work/` directory if you need to resume from local checkpoints. The project package alone may lack the working files for earlier versions.

## 2. Configure the AI, image generation and Blender

Open **Node Graph → Master AI → CLI · API Keys**. The Master reads references and coordinates the work. Creating new views also requires an image provider. The app checks the local environment separately before 3D production. You can leave external loopback MCP off for ordinary use.

### Choose a Master connection

**API or relay**

1. Under **API / Relay Channels**, choose **Vision & multimodal**. Enter the protocol, base URL, key and model, check **Enabled**, then click **Save channel**.
2. Return to **Dual-Track & Routing** and select the channel. Run **Connection & Vision Probe** and check all three results for chat, tools and vision. A text model can pass a connection test and still be unable to inspect artwork.
3. Click **Use Built-in API Track**. You can chat, inspect artwork and plan the parts list before configuring Blender.

**Local CLI**

1. Install your chosen CLI and sign in locally. Under **Local CLI Profiles**, verify the executable path and model. Click **Save CLI profile**. Choose agy, Codex or Claude Code for the Master because reviews require direct image input. Gemini CLI and dsh can handle tool roles if they pass the probe.
2. Under **Dual-Track & Routing**, select **Master (CLI)** and **Worker (CLI)**. For a first run, let the Worker follow the Master. Save the session settings, then click **Use Local CLI Track**.
3. Run **Probe Master/Worker CLI & Vision**. The Master profile handles scheduling, review and blind review. The Worker profile handles building. Check all four results and repeat the probe after changing the executable, model or role assignments.
4. If a request paused because the CLI was unverified, stay in the same project and click **Probe CLI & Continue** in the conversation. A successful probe resumes the pending request if the project, task and log still match. If you see only the regular probe button, check the task status after testing before resending anything.

### Choose a provider for new images

- Under **API / Relay Channels → Images & four views**, enable an HTTPS OpenAI Images or Gemini Image provider. You can also use a configured Codex or agy CLI with image generation.
- For an API-only setup, start with one enabled image provider. Without an explicit order, the unified Master uses the first eligible, fully configured and enabled image API. If you see `PROVIDER_UNAVAILABLE`, check the protocol, HTTPS URL, key, model and enabled state.
- With a local CLI configured, open **Dual-Track & Routing → Image generation order**, add providers in priority order and click **Save sessions & images**. This step also validates the Master CLI path. To use a CLI for images, add it explicitly.
- The next provider can take over on a rate limit, exhausted quota or two consecutive HTTP 503 responses. Fix authorization or request errors at the source. Probes, image generation and cloud tasks can consume credits. Choose services you trust with your references and prompts.

### Check the local 3D environment

1. Click **Blender** in the desktop top bar and select `blender.exe`. Return to **Dual-Track & Routing** and click **Recheck 3D Health**.
2. Review Blender's bundled Python, the private vision pack, the RGBA sample and the isolation result. The current vision pack targets CPython 3.13 on Windows x64 (`cp313-win_amd64`). For a source build, run `node scripts/ensure-vision-pack.mjs` from the repository root to restore and verify the pack, then recheck.
3. For a first run, enable **Confirm BOM & cost before production**. Enter a per-run fee cap if needed and click **Save Gate Policy**. Also check Tripo credits and actual charges with each provider.

## 3. Build a desk lamp in 3D

1. In the default **Unified Hybrid** graph, find **Unified Model Settings**. Set **Hard-surface coloring** to **Local Blender R2P + PBR**. Try three parts for this lamp, a shade, a support arm and a base. Leave face count, topology and score targets at their defaults.
2. Open **Master AI** and send the request below. The toolbar's **Start Hybrid Build** sends a preset request that routes soft parts to Tripo and hard surfaces through Blender clay modeling and Tripo retexturing.

   > Model the desk lamp in the source image. First list the shade, arm and base as separate parts. Keep the pivot on the arm and the opening in the base. Use local Blender coloring for hard surfaces. Wait for my approval before building.

3. On the part breakdown (BOM) card, check the parts, processing routes and estimated cost. If the arm was classified as soft, change its route, click **Submit Route Draft** and review the new card. Stop here if you only want a plan. When ready, choose **Approve BOM & Start** or **Convert to Production & Start** for an analysis task.
4. When a whole-model views card appears, compare the pivot height and base opening across front and side views. Ask for revisions if they disagree. In **Progress flow**, inspect each part and stage. Selecting an older version changes the preview only. To revise a part, wait for execution to stop, select an available checkpoint, enter a targeted request, choose **Rerun through** and click **Submit & rerun**. For example, “Keep the base and arm fixed. Shorten the shade and rerun through materials.”
5. Follow the cards that appear for transforms, assembly and final generation. Once the checks pass, click **Verify & Publish to Project**. A **Snapshot Export** lets you inspect FBX and GLB files before acceptance. Complete the publication step separately.

### When you need Tripo

Sign in on the desktop **Tripo** tab and complete any verification shown there. Soft parts generally use four views for Tripo modeling. For hard surfaces, choose Tripo retexturing or use the pause card to switch to local Blender coloring. That switch applies to hard-surface coloring only. Soft parts can still use Tripo.

Manual Tripo nodes offer HD and Smart topology. To reuse an existing mesh, choose **Import Ready Model from Tripo**. Connect it to multiple Tripo UV and retexture nodes with different color references to create variants.

### Align and export the assembled model

- Check that generated parts connect to the assembly export node. Open **Merge Models**. Inspect seams from the front, side and top. **Clay** shows the silhouette clearly, and **Part ID** highlights intersections.
- Select a part and press `W` to move, `E` to rotate or `R` to scale. Use the inspector for exact values. Set the lamp's target height to `0.45` meters and click **Fit Height & Ground**.
- Choose PBR or Anime Cel-Toon, then click **Merge & Export Final Assets**. Blender packages FBX, GLB and Blend files in `*-assets.zip`. The desktop **File** menu lets you open or change the default export folder.

## 4. Review the graph stage by stage

Advanced nodes and 2.5D layering dispatch stages through a CLI. Configure working Master and Worker CLI profiles or check the local agy installation if no routes are set. These stages may still request a CLI when the unified Master uses an API.

1. Choose **Advanced Nodes: Whole 6-Views → Auto-Split Audit**. Right-click a target node and select **Dispatch Node via Master AI**. Confirm the whole-model views, then review the parts list and adjust names or instructions as needed.
2. Review versions on the part design node or upload your own paintover. Click **Confirm Part Design** to unlock downstream views. Use **Edit → All-Views Matrix** to compare front, left, right, back, top and bottom. Tripo takes the first four views. Use **File → Export Part Views** to save the images.
3. Start with the individual clay meshes. When the clay fit stage is enabled, align the parts and confirm their fit before coloring and materials. With a mesh in place, try **Local UV & Color** and **Local Dual-Scale PBR**. Click **Score Locally** on the scoring node and inspect the diagnostic images to decide whether geometry or textures need another pass.

For precise boundaries, start a separate **Mask-Guided Part Extraction** graph. Load a black-and-white mask or a multicolor ID map. Use the eyedropper to assign a color to each part and check the highlighted area before dispatching.

## 5. Create a 2.5D avatar and layered PSD

**Try the viewport first.** Open **2.5D Live2D** with WebGL2 support and load the built-in demo or drop in a compatible Kinetic2D ZIP. Try mouse tracking, offline MediaPipe face tracking or microphone lip sync. Allow camera or microphone access when needed. The viewport offers PNG, animated WebP, sprite sheets and WebM. Video encoding depends on runtime support.

**Prepare the production tools.** Layer slicing, auditing and PSD packaging use Python 3.10 or later. For a source build, run these commands at the repository root.

```powershell
python -m pip install pillow numpy opencv-python-headless psd-tools
python scripts/live2d/doctor.py --human
```

SciPy is optional for landmark fitting during head turns. The [2.5D pipeline guide](../skills/morphogem-live2d-25d/SKILL.md) describes the input formats.

1. Create a project, select **2.5D Live2D Avatar & Cubism PSD** and upload the concept. Click **Dispatch Live2D** or choose **Dispatch Live2D Layers & Rig to Master AI** on the layers node. The **Dual Pipeline** template dispatches views and 2.5D together. Build the 3D meshes separately.
2. Wait for the layers and rig to appear in the project. Click **Run Rig Audit** on the rig node, then try blinking, opening the mouth and turning the head in the viewport. Use Solo to isolate layers and inspect gaps around the eyelids or halos along the hair.
3. Pick an export below. The demo is useful for exploring the viewport. PSD and VTS project exports require a rigged avatar in the active project.

| Goal | What to use |
| --- | --- |
| Continue editing in Cubism | **Export Cubism PSD** produces a grouped PSD and avatar assets. |
| Use the avatar in VTube Studio | **Export VTS (.moc3 / PSD2Live)** prompts you to install or repair the separate PSD2Live compiler. You can import an official local archive with its original filename. Verification still needs an internet connection to fetch `SHA256SUMS.txt`. |
| Deliver layers only | Choose **Export PSD2Live PSD Only**. Failed compilation can also fall back to this format. Inspect `vts_export_report.json` and the actual files. A ZIP without `.moc3` cannot go directly into VTube Studio. |

## 6. Canvas controls and troubleshooting

| Action | Shortcut or gesture |
| --- | --- |
| Add a node or branch | `Space` or `Shift+A`. Drag a port into empty space to list compatible nodes. |
| Box select, add, subtract | Left-drag empty space. Hold `Shift` to add or `Ctrl` to subtract. |
| Pan and zoom | Middle- or right-drag to pan. Scroll to zoom. |
| Cut and delete | Hold `Alt` and left-drag across wires. Select unlocked nodes and press `Delete`, `Backspace` or `X`. |
| Duplicate and move | `Shift+D` duplicates the selection. `G` moves it. `Esc` cancels. |
| Focus and arrange | `F` focuses the selection, `Home` fits the graph, `L` arranges nodes and `H` toggles compact mode. |
| Undo and redo | `Ctrl+Z` and `Ctrl+Y` |

- **The task is waiting.** Return to Master AI and read the latest confirmation card. After four stalled attempts, select a suitable checkpoint or change strategy before resuming. Replacing the source image or proportions can trigger a request to replan.
- **Nodes stayed locked after an interruption.** Check whether a task is still running. To end it, click **Stop**, then use **Stop & Unlock** on the canvas banner or right-click to unlock individual nodes.
- **You want to reuse a layout.** In **Edit**, save the canvas or selection as a template, or save selected nodes as a branch preset. Use **Edit → Community Mods** to import or share `.mgmod` packages.
