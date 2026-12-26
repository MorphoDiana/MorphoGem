# MorphoGem Desktop · Windows

The Electron app hosts the node editor, 3D and 2.5D viewports, the local API, the embedded model runtime and the Tripo workspace. For setup in the app, see the [English guide](../docs/TUTORIAL.en.md) or [中文教程](../docs/TUTORIAL.zh-CN.md).

## Install and update

Download `MorphoGem-Setup-*.exe` from [GitHub Releases](https://github.com/MorphoDiana/MorphoGem/releases). Choose a writable installation directory. Before installing over an existing copy, save your work and choose **完全退出 / Quit**. Minimizing keeps the process running. The installer waits for the running application to exit.

The following paths are relative to the installation directory. The source checkout has its own layout.

| Path | Contents |
| --- | --- |
| `MorphoGem.exe` | Desktop launcher |
| `resources/app-core/` | Web assets, `server.mjs`, `server/`, scripts, skills, documentation, Blender helpers and Tripo integration |
| `resources/agent-runtime/` and `resources/vision/` | Bundled model runtime and private vision dependencies |
| `Projects/` | Default project library, including each project's `work/` directory |
| `Exports/` | Default location for standalone downloads |
| `Mods/` | Installed community extensions |
| `userdata/` | Local settings, login state and application data |

## Project storage

Choose **File → Manage Project Folders…** in the desktop workbench, or use **Settings**, **Recent Projects** or the gear beside **Projects** in the Tripo toolbar. **Add Folders…** accepts one or more writable folders. Select the parent of the individual project folders. For example, if the archive lives in `D:\Art\Robot_abcd1234\project.mgem`, add `D:\Art`.

Choose **Switch** to save the current project and reload the workbench in the selected library. Each library remembers its active project and has its own recent list. Finish running tasks before switching and copy unsent chat text. External loopback MCP sessions disconnect when switching. **Remove** only forgets an inactive library. It leaves the archives, checkpoints and `work/` folders on disk. The default library stays available.

If a saved library is offline at startup, the app temporarily opens the default and keeps your preference. Reconnect the drive and choose **Retry**. `MORPHOGEM_PROJECTS_ROOT` selects a single folder and locks the picker until the override is removed. The export download directory remains independent.

Updates and uninstallations are designed to preserve the data directories listed above. Keep a separate backup of important projects. Leave the application files under `resources/` together.

## Develop and package

Run from the **repository root** on `dev` with Node.js 22.19 or newer. See [source setup](../README.md) for the optional Python and Blender components.

```powershell
npm ci --prefix tripo_mcp
npm ci --prefix desktop
node scripts/ensure-vision-pack.mjs
npm run desktop
```

Close the development window when you finish. Use these commands independently.

| Command | Result |
| --- | --- |
| `npm run desktop:smoke` | Start a hidden Electron window with a temporary project and run integration checks |
| `npm run desktop:pack` | Build `desktop/dist/win-unpacked/` |
| `npm run desktop:installer` | Build `desktop/dist/MorphoGem-Setup-<version>.exe` and update metadata |

The [release workflow](../.github/workflows/release.yml) builds Windows installers for `v*` tags. Keep installers, blockmaps and local build outputs out of Git. Creating the `release` branch alone does not publish an installer.
