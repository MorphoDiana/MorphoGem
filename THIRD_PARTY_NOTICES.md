# Third-Party Notices

MorphoGem bundles or depends on the following open-source libraries under permissive licenses:

## 1. three.js (`public/vendor/three.module.js` and loaders/controls)
- **License**: MIT License (`public/vendor/THREE-LICENSE.txt`)
- **Copyright**: Copyright © 2010-2024 three.js authors
- **Homepage**: https://threejs.org/

## 2. fflate (`public/vendor/fflate.module.js`)
- **License**: MIT License (`public/vendor/FFLATE-LICENSE.txt`)
- **Copyright**: Copyright (c) 2023 Arjun Barrett
- **Homepage**: https://github.com/101arrowz/fflate

## 3. Electron & electron-updater (Desktop runtime dependencies via npm)
- **License**: MIT License
- **Homepage**: https://www.electronjs.org/

## 4. @modelcontextprotocol/sdk & playwright-core (`tripo_mcp` dependencies via npm)
- **License**: MIT License / Apache License 2.0
- **Homepage**: https://modelcontextprotocol.io/ | https://playwright.dev/

## 5. MediaPipe Tasks Vision & Face Landmarker (`public/vendor/mediapipe/`)
- **License**: Apache License 2.0 (`public/vendor/mediapipe/LICENSE-APACHE-2.0.txt`)
- **Copyright**: Copyright © Google LLC
- **Homepage**: https://ai.google.dev/edge/mediapipe/solutions/vision/face_landmarker
- **Offline Bundle Reference**: Packaged offline assets matching `rotejin/Keshin2D` (`vendor/mediapipe/`, verified via `SHASUMS256.txt`).

## 6. 2.5D Live2D Rig Contract & Workflow Inspirations
- **Kinetic2D (`leozanee/kinetic2d-skill`, `leozanee/kinetic2d-studio`)** — MIT License: Rig Contract v1.0 schema, pixel-locked multi-pass layer slicing, multi-view optical-flow morphing, dynamic 2.5D lighting, and Cubism-grouped PSD workflow inspiration.
- **Keshin2D (`rotejin/Keshin2D`)** — MIT License: Zero-build native WebGL2 2D avatar rendering patterns, offline MediaPipe face tracking, formant lipsync, dynamic cast shadows, and OBS transparent streaming UX inspiration.
- **Whitebox Live2D (`whiteboxlab/whitebox-live2d`)** — MIT License: Dual-mode native-RGBA / pure-white layer protocol, fake checkerboard background interception, sclera purification, 17-to-36 symmetric left/right connected-component splitting, `eyelid_skin` curtain layering, exterior-locked ECC expression diff extraction, PSD2Live canonical flat naming & VTS workflow, zero-dependency headless CDP 9-grid QA methodology, and Live2D 16-term troubleshooting lexicon.
- **img2live2d-skill (`youngstudent2/img2live2d-skill`)** — MIT License: Clean-room conceptual inspiration for pixel-contribution layer reverse lookup, 4-value exclusive ownership masks (`0` ignore / `1` owner-only / `2` clean / `3` no-double-cover) and bad-frame regression replay methodology. No source code or character assets were copied.
- **live2d-from-image (`shino369/live2d-from-image`)** — MIT License: Clean-room conceptual inspiration for multi-layer overlap heatmaps (`overlap.png` stack-depth coloring) and dynamic mesh triangle inversion diagnostics. No source code or character assets were copied.
- **lobe-live2d-editor (`lobehub/lobe-live2d-editor`)** — MIT License: Clean-room conceptual inspiration for brow/eyelash see-through-bangs secondary rendering, layer Solo / opacity preview, and slider double-click reset interaction. No source code or character assets were copied.
- **image2live2d (`Wzhang3912/image2live2d`)** — Apache License 2.0: Clean-room conceptual inspiration for the character capability self-check report (`capabilityReport`: real capabilities vs. graceful fallbacks). No source code or character assets were copied.

## 7. Optional External CLI Integrations (Not Bundled)
- **PSD2Live (`tsunehimatoi/psd2live`)**
  - **License**: **GPL-3.0** (external third-party tool; separate from MorphoGem's MIT License)
  - **Official Download URL**: https://github.com/tsunehimatoi/psd2live/releases
  - **Zero GPL Code/Binaries in Repository & Installers**: MorphoGem's Git repository and distributed installers (`MorphoGem-Setup-*.exe`, etc.) contain **zero GPL-3.0 source code or binaries** and do **not** bundle or redistribute `psd2live`.
  - **User-Initiated Local On-Demand Installation & Process Isolation**: Only when a user explicitly clicks install in Studio, MorphoGem downloads the official release archive directly on the user's machine from `https://github.com/tsunehimatoi/psd2live/releases/download/...`, enforces mandatory `SHA256SUMS.txt` verification, and extracts it solely into the user-local directory (`%LOCALAPPDATA%\MorphoGem\tools\psd2live\` on Windows; `~/.local/share/MorphoGem/tools/psd2live/` on Linux/macOS). At export time, `scripts/live2d/export_psd2live.py` and `POST /api/node-graph/live2d/export-vts` invoke only an explicitly configured path (`--psd2live-bin` / `PSD2LIVE_BIN`) or a SHA-256-verified managed binary as an isolated external subprocess to compile a PSD2Live-formatted PSD into VTube Studio runtime files (`.moc3` / `.cmo3` / `.model3.json` / `.physics3.json`). Otherwise MorphoGem gracefully outputs the formatted PSD and plain-text usage instructions.

---

## Brand Illustration Attribution
- The Gemini-inspired anime character fan-art featured in `docs/images/morphogem-banner.jpg` and adapted into the MorphoGem chibi application icon is originally illustrated by **ZipZipPipe**, used with credit.
