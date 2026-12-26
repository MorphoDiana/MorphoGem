#!/usr/bin/env python3
"""Export a MorphoGem 2.5D character into a PSD2Live-ready PSD & optional VTube Studio (.moc3) package (MIT License).

Workflow:
  1. Calls `pack_cubism_psd.py --preset psd2live` to build `<out_dir>/<characterId>-psd2live.psd`
     with flat top-level canonical English layer names recognized by PSD2Live.
  2. Locates a trusted `psd2live` CLI binary via (default strict policy):
       - `--psd2live-bin <path>`
       - `PSD2LIVE_BIN` environment variable
       - MorphoGem managed directory (`%LOCALAPPDATA%\\MorphoGem\\tools\\psd2live`) ONLY when
         `install-meta.json` records `"sha256Verified": true` and `binPath` stays inside it.
     (Pass `--allow-system-discovery` to explicitly opt into scanning `PATH` / standard
     system installation directories.)
  3. If `psd2live` is found and `--psd-only` is NOT set, executes:
       `psd2live export <psd> --target vtube-studio --output <out_dir>/vts --name <id>`
     and, only with --include-cmo3, requests a separate editable project. It parses any generated `*.psd2live.json` report + summarizes `.moc3`, `.cmo3`,
     `.model3.json`, and `.physics3.json` artifacts.
  4. If `psd2live` is not installed (or `--psd-only` is passed), still succeeds with
     `<characterId>-psd2live.psd` + `README_VTS_PSD2LIVE.txt` containing the open-source
     download URL and ready-to-run one-line CLI command.

Examples:
  python scripts/live2d/export_psd2live.py --character-dir ./my-char --out-dir ./out_vts
  python scripts/live2d/export_psd2live.py --character-dir ./my-char --out-dir ./out_vts --psd-only
"""

from __future__ import annotations

import argparse
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import pack_cubism_psd  # noqa: E402

PSD2LIVE_RELEASES_URL = "https://github.com/tsunehimatoi/psd2live/releases"


def _configure_stdio_utf8() -> None:
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8", errors="replace")
            except Exception:
                pass


def _safe_stem(raw: str) -> str:
    # One portable filename component, also used in the copyable README shell command.
    cleaned = re.sub(r"[^\w.-]+", "_", str(raw or ""))[:80].strip("_.-")
    if re.match(r"^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)", cleaned, re.I):
        cleaned = "_" + cleaned[:79]
    return cleaned or "character"


def get_managed_psd2live_dir() -> Path:
    """Return MorphoGem's user-local managed install directory for the on-demand PSD2Live headless tool."""
    override = os.environ.get("MORPHOGEM_PSD2LIVE_DIR", "").strip()
    if override:
        return Path(override).expanduser()
    if os.name == "nt":
        local_app = os.environ.get("LOCALAPPDATA", "").strip()
        if local_app:
            return Path(local_app) / "MorphoGem" / "tools" / "psd2live"
        return Path.home() / "AppData" / "Local" / "MorphoGem" / "tools" / "psd2live"
    xdg_data = os.environ.get("XDG_DATA_HOME", "").strip()
    if xdg_data:
        return Path(xdg_data) / "MorphoGem" / "tools" / "psd2live"
    return Path.home() / ".local" / "share" / "MorphoGem" / "tools" / "psd2live"


def _is_path_inside_dir(base_dir: Path, target_path: Path) -> bool:
    try:
        base_res = base_dir.resolve()
        target_res = target_path.resolve()
        target_res.relative_to(base_res)
        return target_res != base_res
    except Exception:
        return False


def _load_verified_managed_bin(base_dir: Path) -> Path | None:
    """Return the managed PSD2Live binary ONLY when install-meta.json proves sha256Verified=True."""
    if not base_dir.is_dir():
        return None
    meta_file = base_dir / "install-meta.json"
    if not meta_file.is_file():
        return None
    try:
        meta = json.loads(meta_file.read_text(encoding="utf-8"))
    except Exception:
        return None
    if not isinstance(meta, dict) or meta.get("sha256Verified") is not True:
        return None
    recorded = str(meta.get("binPath") or "").strip()
    if not recorded:
        return None
    candidate = Path(recorded)
    if not _is_path_inside_dir(base_dir, candidate):
        return None
    if not candidate.is_file() or candidate.is_symlink():
        return None
    return candidate.resolve()


def _scan_dir_for_psd2live(base_dir: Path) -> Path | None:
    """Search an extracted PSD2Live headless/portable directory for its CLI executable."""
    if not base_dir.is_dir():
        return None
    verified_hit = _load_verified_managed_bin(base_dir)
    if verified_hit is not None:
        return verified_hit

    if os.name == "nt":
        preferred_names = [
            "psd2live.exe",
            "PSD2Live.exe",
            "psd2live-headless.exe",
            "PSD2Live-headless.exe",
            "psd2live.bat",
            "psd2live.cmd",
            "psd2live-headless.bat",
            "psd2live-headless.cmd",
        ]
    else:
        preferred_names = ["psd2live", "PSD2Live", "psd2live-headless", "PSD2Live-headless"]

    lower_priority = {name.lower(): idx for idx, name in enumerate(preferred_names)}
    found: list[tuple[int, int, Path]] = []
    for root, dirs, files in os.walk(base_dir):
        rel_depth = len(Path(root).relative_to(base_dir).parts)
        if rel_depth > 4:
            dirs[:] = []
            continue
        for fname in files:
            low = fname.lower()
            if low in lower_priority:
                p = Path(root) / fname
                if not p.is_symlink() and (os.name == "nt" or os.access(p, os.X_OK)):
                    found.append((lower_priority[low], rel_depth, p))
    if found:
        found.sort(key=lambda item: (item[0], item[1], str(item[2])))
        return found[0][2]

    # Fallback: bundled headless JAR inside the managed directory
    for jar in sorted(base_dir.rglob("*psd2live*headless*.jar")):
        if jar.is_file() and not jar.is_symlink():
            return jar
    return None


def find_psd2live_binary(
    explicit_bin: str | Path | None = None,
    *,
    allow_system_discovery: bool = False,
) -> Path | None:
    """Locate a trusted `psd2live` executable.

    By default only allows:
      1. Explicit `--psd2live-bin` path
      2. Explicit `PSD2LIVE_BIN` environment variable
      3. Managed directory binary recorded in `install-meta.json` with `sha256Verified: true`

    Pass `allow_system_discovery=True` to opt into scanning PATH / standard install directories.
    """
    candidates: list[Path] = []

    if explicit_bin:
        candidates.append(Path(explicit_bin).expanduser())

    env_bin = os.environ.get("PSD2LIVE_BIN", "").strip()
    if env_bin:
        candidates.append(Path(env_bin).expanduser())

    managed_dir = get_managed_psd2live_dir()
    verified_managed = _load_verified_managed_bin(managed_dir)
    if verified_managed is not None:
        candidates.append(verified_managed)

    if allow_system_discovery:
        scanned_managed = _scan_dir_for_psd2live(managed_dir)
        if scanned_managed is not None:
            candidates.append(scanned_managed)

        for name in ("psd2live", "psd2live.exe", "psd2live.bat", "psd2live.cmd"):
            found = shutil.which(name)
            if found:
                candidates.append(Path(found))

        if os.name == "nt":
            local_app = os.environ.get("LOCALAPPDATA", "")
            prog_files = os.environ.get("PROGRAMFILES", "")
            prog_x86 = os.environ.get("PROGRAMFILES(X86)", "")
            win_rel = [
                (local_app, "Programs", "psd2live", "psd2live.exe"),
                (local_app, "Programs", "PSD2Live", "PSD2Live.exe"),
                (local_app, "psd2live", "psd2live.exe"),
                (prog_files, "psd2live", "psd2live.exe"),
                (prog_files, "PSD2Live", "PSD2Live.exe"),
                (prog_x86, "psd2live", "psd2live.exe"),
            ]
            for parts in win_rel:
                if parts[0]:
                    candidates.append(Path(*parts))
        else:
            home = Path.home()
            candidates.extend(
                [
                    Path("/usr/local/bin/psd2live"),
                    Path("/opt/homebrew/bin/psd2live"),
                    home / ".local" / "bin" / "psd2live",
                ]
            )

    seen: set[str] = set()
    for cand in candidates:
        try:
            key = str(cand.resolve())
        except Exception:
            key = str(cand)
        if key in seen:
            continue
        seen.add(key)
        if cand.is_file():
            return cand.resolve()
    return None


# Strict allowlist for Windows batch (`cmd.exe /d /s /c call`) arguments:
# allows Unicode word chars, single spaces, drive colon, path separators, dots, dashes, +, @, #, brackets;
# rejects cmd.exe metacharacters including (), &, |, <, >, ^, %, !, ", ', ;, ,, =, `, ~, and control chars.
_CMD_BATCH_SAFE_RE = re.compile(r"^[\w :\\/.\-+@#\[\]]+$")


def _assert_safe_cmd_batch_arg(value: str, label: str) -> str:
    if not value or any(ch in value for ch in ("\x00", "\r", "\n", "\t")) or not _CMD_BATCH_SAFE_RE.fullmatch(value):
        raise ValueError(f"Unsafe character for Windows batch execution in {label}: {value!r}")
    return value


def build_psd2live_command(
    bin_path: Path,
    psd_path: Path,
    vts_dir: Path,
    *,
    target: str = "vtube-studio",
    model_name: str | None = None,
) -> list[str]:
    """Build a platform-safe subprocess argv list for `.exe`, `.bat`/`.cmd`, `.jar`, or Unix binaries.

    Defaults to PSD2Live's `export <psd> --target vtube-studio` workflow so the resulting folder
    includes `.vtube.json` (parameter bindings, safe range clamps & hotkeys) and `.icon.png`.
    Pass `target="legacy"` to invoke the older `--input <psd> --output <dir>` CLI flags.
    """
    low = bin_path.name.lower()
    target = target.strip().lower()
    if target not in {"vtube-studio", "cmo3", "legacy"}:
        raise ValueError("Unsupported PSD2Live target")

    if target != "legacy" and model_name is not None:
        if not re.fullmatch(r"\w[\w.-]{0,79}", model_name) or model_name.endswith("."):
            raise ValueError("Unsafe model_name for PSD2Live export")

    def _cli_args(psd_arg: str, vts_arg: str, name_arg: str | None) -> list[str]:
        if target != "legacy":
            args = ["export", psd_arg, "--target", target, "--output", vts_arg]
            if name_arg:
                args.extend(["--name", name_arg])
            return args
        return ["--input", psd_arg, "--output", vts_arg]

    if low.endswith(".jar"):
        # Prefer bundled JRE next to the jar if present, else system java
        bundled_java = None
        for cand in [
            bin_path.parent / "runtime" / "bin" / ("java.exe" if os.name == "nt" else "java"),
            bin_path.parent.parent / "runtime" / "bin" / ("java.exe" if os.name == "nt" else "java"),
            bin_path.parent / "jre" / "bin" / ("java.exe" if os.name == "nt" else "java"),
        ]:
            if cand.is_file():
                bundled_java = str(cand)
                break
        java_exe = bundled_java or shutil.which("java") or "java"
        return [java_exe, "-jar", str(bin_path), *_cli_args(str(psd_path), str(vts_dir), model_name)]
    if os.name == "nt" and (low.endswith(".bat") or low.endswith(".cmd")):
        safe_bin = _assert_safe_cmd_batch_arg(str(bin_path), "bin_path")
        safe_psd = _assert_safe_cmd_batch_arg(str(psd_path), "psd_path")
        safe_vts = _assert_safe_cmd_batch_arg(str(vts_dir), "vts_dir")
        safe_name = _assert_safe_cmd_batch_arg(str(model_name), "model_name") if model_name else None
        # `/d` disables AutoRun registry hooks; `/s` + `call` preserves separate quoted paths containing spaces.
        return ["cmd.exe", "/d", "/s", "/c", "call", safe_bin, *_cli_args(safe_psd, safe_vts, safe_name)]
    return [str(bin_path), *_cli_args(str(psd_path), str(vts_dir), model_name)]


def _build_readme_text(psd_filename: str, char_id: str, hidden_warning: str = "") -> str:
    safe_id = _safe_stem(char_id)
    cli_cmd = f'psd2live export "{psd_filename}" --target vtube-studio --output "./vts" --name "{safe_id}"'
    cmo_cmd = f'psd2live export "{psd_filename}" --target cmo3 --output "./vts" --name "{safe_id}"'
    lines = [
        f"MorphoGem -> VTube Studio (PSD2Live) 导出说明 / Export Guide ({char_id})",
        "=" * 72,
        "",
        "本压缩包已生成适配开源编译器 PSD2Live 的扁平顶层规范命名 PSD：",
        f"  PSD 文件: {psd_filename}",
        "",
        "【一键编译为 VTube Studio 可直接导入的 .moc3 / .model3.json】",
        f"1. 下载并安装开源工具 PSD2Live：{PSD2LIVE_RELEASES_URL}",
        "   （或设置环境变量 PSD2LIVE_BIN 指向 psd2live.exe，",
        "    下次在 MorphoGem 点击导出时将自动原地编译出 .moc3 并直接打包进 ZIP！）",
        "",
        "2. 在当前解压目录打开终端，运行这一行命令：",
        f"   {cli_cmd}",
        "",
        "3. 编译完成后，将生成的 `vts/` 文件夹整体复制到 VTube Studio 的模型目录：",
        "   Steam\\steamapps\\common\\VTube Studio\\VTube Studio_Data\\StreamingAssets\\Live2DModels\\",
        "   重启或刷新 VTube Studio 即可开播使用！",
        "",
        "------------------------------------------------------------------------",
        "默认只导出运行时模型。需要可编辑 .cmo3 工程时，给 export_psd2live.py 加 --include-cmo3，或另行执行",
        f"   {cmo_cmd}",
        "English Quick Start:",
        f"1. Download open-source PSD2Live: {PSD2LIVE_RELEASES_URL}",
        f"2. Run one command in this folder: {cli_cmd}",
        "   The runtime omits editable .cmo3 files by default. Use --include-cmo3 with export_psd2live.py",
        f"   or request an editable project separately with {cmo_cmd}",
        "3. Copy the generated `vts/` folder into VTube Studio's `Live2DModels/` directory.",
        "",
    ]
    if hidden_warning:
        lines.extend(
            [
                "Note on hidden differential layers:",
                f"  {hidden_warning}",
                "",
            ]
        )
    return "\n".join(lines)


_VTS_OUTPUT_SAFETY_LIMITS: dict[str, tuple[float, float]] = {
    "ParamEyeLOpen": (0.0, 1.0),
    "ParamEyeROpen": (0.0, 1.0),
    "ParamMouthOpenY": (0.0, 1.0),
    "ParamAngleX": (-30.0, 30.0),
    "ParamAngleY": (-20.0, 20.0),
    "ParamAngleZ": (-25.0, 25.0),
    "ParamBodyAngleX": (-10.0, 10.0),
    "ParamBodyAngleY": (-10.0, 10.0),
    "ParamBodyAngleZ": (-10.0, 10.0),
    "ParamEyeBallX": (-0.85, 0.85),
    "ParamEyeBallY": (-0.85, 0.85),
    "ParamEyeBallLX": (-0.85, 0.85),
    "ParamEyeBallLY": (-0.85, 0.85),
    "ParamEyeBallRX": (-0.85, 0.85),
    "ParamEyeBallRY": (-0.85, 0.85),
}


def _harden_vtube_json_clamps(vts_dir: Path) -> list[str]:
    """Enforce ClampInput/ClampOutput and safe head/eye output limits in exported *.vtube.json files.

    Prevents live webcam/iPhone face tracking from extrapolating past safe deformation bounds
    (e.g. ParamAngleX > 30 or noisy gaze > 0.85) when `ClampOutput` defaults to false.
    """
    updated: list[str] = []
    if not vts_dir.exists():
        return updated
    for vj_path in sorted(vts_dir.rglob("*")):
        if not vj_path.name.lower().endswith(".vtube.json"):
            continue
        if not vj_path.is_file() or vj_path.is_symlink():
            continue
        try:
            data = json.loads(vj_path.read_text(encoding="utf-8-sig"))
        except Exception:
            continue
        if not isinstance(data, dict):
            continue
        params = data.get("ParameterSettings")
        if not isinstance(params, list):
            continue
        changed = False
        for ps in params:
            if not isinstance(ps, dict):
                continue
            out_id = str(ps.get("OutputLive2D") or "").strip()
            limits = _VTS_OUTPUT_SAFETY_LIMITS.get(out_id)
            if limits is None and out_id.startswith("ParamEyeBall"):
                limits = (-0.85, 0.85)
            if limits is not None:
                lo_lim, hi_lim = limits
                for key in ("ClampInput", "ClampOutput"):
                    if ps.get(key) is not True:
                        ps[key] = True
                        changed = True
                # Saturating each endpoint independently preserves inverted mappings.
                for key, fallback in (("OutputRangeLower", lo_lim), ("OutputRangeUpper", hi_lim)):
                    raw = ps.get(key)
                    try:
                        num = float(raw) if not isinstance(raw, bool) else fallback
                    except (TypeError, ValueError, OverflowError):
                        num = fallback
                    bounded = min(hi_lim, max(lo_lim, num)) if math.isfinite(num) else fallback
                    if type(raw) not in (int, float) or raw != bounded:
                        ps[key] = bounded
                        changed = True
        if changed:
            vj_path.write_text(json.dumps(data, indent=4, ensure_ascii=False) + "\n", encoding="utf-8")
            updated.append(vj_path.relative_to(vts_dir).as_posix())
    return updated


def _collect_vts_artifacts(vts_dir: Path) -> tuple[dict, dict | None, list[str]]:
    artifacts: dict[str, list[str]] = {
        "moc3": [],
        "cmo3": [],
        "model3": [],
        "physics3": [],
        "vtube": [],
        "reports": [],
        "all": [],
    }
    parsed_report: dict | None = None
    extra_warnings: list[str] = []

    if not vts_dir.exists():
        return artifacts, parsed_report, extra_warnings

    for p in sorted(vts_dir.rglob("*")):
        if p.is_symlink() or not p.is_file():
            continue
        rel = p.relative_to(vts_dir).as_posix()
        low = p.name.lower()
        artifacts["all"].append(rel)
        if low.endswith(".moc3") and p.stat().st_size > 0:
            artifacts["moc3"].append(rel)
        elif low.endswith(".cmo3") and p.stat().st_size > 0:
            artifacts["cmo3"].append(rel)
        elif low.endswith(".model3.json") and p.stat().st_size > 0:
            artifacts["model3"].append(rel)
        elif low.endswith(".physics3.json"):
            artifacts["physics3"].append(rel)
        elif low.endswith(".vtube.json"):
            artifacts["vtube"].append(rel)
        elif low.endswith(".psd2live.json") or low.endswith(".vtube-studio.report.json"):
            artifacts["reports"].append(rel)
            if parsed_report is None:
                try:
                    parsed_report = json.loads(p.read_text(encoding="utf-8"))
                    rep_warns = parsed_report.get("warnings")
                    if isinstance(rep_warns, list):
                        for w in rep_warns:
                            extra_warnings.append(str(w))
                except Exception as exc:
                    extra_warnings.append(f"Failed to parse {rel}: {exc}")

    return artifacts, parsed_report, extra_warnings


_ERROR_LINE_RE = re.compile(
    r"(exception|error:|illegalargument|missing\s+bundled|missing\s+file|failed|fatal|caused by:)",
    re.IGNORECASE,
)


def _summarize_psd2live_failure(returncode: int, stderr: str, stdout: str) -> str:
    """Extract the most actionable top error/exception line instead of tail stack-frame noise."""
    raw = (stderr or "").strip() or (stdout or "").strip()
    if not raw:
        return f"psd2live exited with code {returncode} without producing a .moc3 file"
    lines = [ln.strip() for ln in raw.splitlines() if ln.strip()]
    picked = ""
    for ln in lines:
        if ln.startswith("at ") or ln.startswith("... "):
            continue
        if _ERROR_LINE_RE.search(ln):
            picked = ln
            break
    if not picked:
        for ln in lines:
            if not ln.startswith("at ") and not ln.startswith("... "):
                picked = ln
                break
    if not picked:
        picked = lines[-1]
    if len(picked) > 320:
        picked = picked[:317] + "..."
    return f"psd2live exited with code {returncode}: {picked}"


def _legacy_cli_required(proc: subprocess.CompletedProcess) -> bool:
    message = f"{proc.stderr or ''}\n{proc.stdout or ''}"
    return proc.returncode == 2 or bool(re.search(
        r"\bunknown\s+command\b|\bunrecognized\b|\busage\s*:"
        r"|(?:unknown|unexpected|unsupported|invalid|no such|unmatched)"
        r"[^\r\n]{0,80}(?:\bexport\b|--target\b|vtube-studio|--name\b)"
        r"|(?:required|missing)[^\r\n]{0,60}--input\b", message, re.I,
    ))


def export_psd2live(
    character_dir: Path,
    out_dir: Path,
    *,
    psd2live_bin: str | Path | None = None,
    psd_only: bool = False,
    include_cmo3: bool = False,
    all_visible: bool = False,
    allow_system_discovery: bool = False,
) -> dict:
    rig_path = character_dir / "rig.json"
    if not rig_path.exists():
        raise FileNotFoundError(f"rig.json not found at {rig_path}")

    rig = json.loads(rig_path.read_text(encoding="utf-8"))
    char_id = str(rig.get("characterId") or character_dir.name or "character")
    safe_id = _safe_stem(char_id)

    out_dir.mkdir(parents=True, exist_ok=True)
    psd_filename = f"{safe_id}-psd2live.psd"
    psd_path = out_dir / psd_filename
    vts_dir = out_dir / "vts"

    pack_info = pack_cubism_psd.pack(
        character_dir,
        out_path=psd_path,
        composite=False,
        preset="psd2live",
        all_visible=all_visible,
    )

    warnings: list[str] = []
    if pack_info.get("hiddenLayerWarning"):
        warnings.append(str(pack_info["hiddenLayerWarning"]))
    if pack_info.get("resizedLayers"):
        warnings.append(f"Resized mismatched layer PNGs: {', '.join(pack_info['resizedLayers'])}")

    detected_bin = (
        None
        if psd_only
        else find_psd2live_binary(psd2live_bin, allow_system_discovery=allow_system_discovery)
    )
    compiled_moc3 = False
    compile_error: str | None = None
    artifacts: dict[str, list[str]] = {
        "moc3": [],
        "cmo3": [],
        "model3": [],
        "physics3": [],
        "vtube": [],
        "reports": [],
        "all": [],
    }
    psd2live_report: dict | None = None
    readme_path: Path | None = None
    cli_cmd = f'psd2live export "{psd_filename}" --target vtube-studio --output "./vts" --name "{safe_id}"'

    if detected_bin is not None:
        try:
            if vts_dir.is_symlink() or (vts_dir.exists() and (not vts_dir.is_dir() or any(vts_dir.iterdir()))):
                # Repeated CLI exports must not reuse or overwrite an older model.
                vts_dir = Path(tempfile.mkdtemp(prefix="vts-", dir=out_dir))
                warnings.append(f"Previous VTS files preserved. New output: {vts_dir.name}/")
            vts_dir.mkdir(parents=True, exist_ok=True)

            def run_target(target: str) -> subprocess.CompletedProcess:
                argv = build_psd2live_command(
                    detected_bin, psd_path, vts_dir, target=target,
                    model_name=None if target == "legacy" else safe_id,
                )
                return subprocess.run(argv, capture_output=True, text=True, encoding="utf-8",
                                      errors="replace", timeout=300)

            proc = run_target("vtube-studio")
            artifacts, psd2live_report, rep_warns = _collect_vts_artifacts(vts_dir)
            warnings.extend(rep_warns)
            legacy = not artifacts["moc3"] and _legacy_cli_required(proc)
            if legacy:
                # A partial model3 from the failed modern invocation cannot validate a legacy moc3.
                warnings.append("Legacy PSD2Live CLI fallback. VTube Studio bindings may need manual setup.")
                for rel in artifacts["model3"]:
                    (vts_dir / rel).unlink()
                proc = run_target("legacy")
                artifacts, psd2live_report, rep_warns = _collect_vts_artifacts(vts_dir)
                warnings.extend(rep_warns)

            runtime_ok = proc.returncode == 0 and bool(artifacts["moc3"] and artifacts["model3"])
            keep_editable = include_cmo3 and runtime_ok
            if include_cmo3 and runtime_ok and not legacy:
                try:
                    editable = run_target("cmo3")
                    if editable.returncode != 0:
                        keep_editable = False
                        warnings.append("Optional .cmo3 export failed: " + _summarize_psd2live_failure(
                            editable.returncode, editable.stderr or "", editable.stdout or ""))
                except (OSError, subprocess.SubprocessError, ValueError) as exc:
                    keep_editable = False
                    warnings.append(f"Optional .cmo3 export failed: {exc}")
                artifacts, _, _ = _collect_vts_artifacts(vts_dir)
            # Only this run's fresh output is eligible. Some older binaries always emit .cmo3.
            if not keep_editable:
                for rel in list(artifacts["all"]):
                    if rel.lower().endswith(".cmo3"):
                        try:
                            (vts_dir / rel).unlink()
                        except OSError as exc:
                            warnings.append(f"Could not remove stray .cmo3 file {rel}: {exc}")
                        artifacts["all"].remove(rel)
                artifacts["cmo3"].clear()
            elif runtime_ok and not artifacts["cmo3"]:
                warnings.append("No editable .cmo3 generated. Use a PSD2Live version supporting export --target cmo3.")

            # Also check if psd2live emitted *.psd2live.json next to psd_path in out_dir
            if psd2live_report is None:
                for p in sorted(out_dir.glob("*.psd2live.json")):
                    try:
                        psd2live_report = json.loads(p.read_text(encoding="utf-8"))
                        artifacts["reports"].append(p.name)
                        if isinstance(psd2live_report.get("warnings"), list):
                            warnings.extend(str(w) for w in psd2live_report["warnings"])
                        break
                    except Exception:
                        pass

            if proc.returncode == 0 and artifacts["moc3"] and artifacts["model3"]:
                _harden_vtube_json_clamps(vts_dir)
                compiled_moc3 = True
            elif proc.returncode == 0:
                compile_error = "Incomplete PSD2Live output: expected non-empty .moc3 and .model3.json"
                warnings.append(compile_error)
            else:
                compile_error = _summarize_psd2live_failure(proc.returncode, proc.stderr or "", proc.stdout or "")
                warnings.append(compile_error)
        except Exception as exc:
            compile_error = f"psd2live execution failed: {exc}"
            warnings.append(compile_error)

    if not compiled_moc3:
        if not psd_only and detected_bin is None:
            compile_error = compile_error or (
                "psd2live CLI not found on this machine; exported PSD2Live-ready PSD only."
            )
            warnings.append(
                f"psd2live CLI not found on this machine; exported PSD2Live-ready PSD only. "
                f"Install from {PSD2LIVE_RELEASES_URL} or set PSD2LIVE_BIN for one-click .moc3 compilation."
            )
        readme_path = out_dir / "README_VTS_PSD2LIVE.txt"
        readme_path.write_text(
            _build_readme_text(psd_filename, char_id, pack_info.get("hiddenLayerWarning", "")),
            encoding="utf-8",
        )

    instructions = (
        f"Compiled Live2D Cubism runtime (.moc3) in {vts_dir}; copy into VTube Studio Live2DModels/."
        if compiled_moc3
        else f"Install PSD2Live from {PSD2LIVE_RELEASES_URL} and run: {cli_cmd}"
    )

    result = {
        "ok": True,
        "characterId": char_id,
        "compiledMoc3": compiled_moc3,
        "hasEditableCmo3": bool(compiled_moc3 and artifacts["cmo3"]),
        "compileError": compile_error,
        "psdOnly": not compiled_moc3,
        "psd2liveBin": str(detected_bin) if detected_bin else None,
        "psdPath": str(psd_path),
        "psdFilename": psd_filename,
        "psdBytes": psd_path.stat().st_size,
        "layerCount": pack_info["layerCount"],
        "layerNameMap": pack_info.get("layerNameMap", {}),
        "vtsDir": str(vts_dir),
        "readmePath": str(readme_path) if readme_path else None,
        "generatedFiles": artifacts,
        "psd2liveReport": psd2live_report,
        "instructions": instructions,
        "warnings": warnings,
    }
    (out_dir / "vts_export_report.json").write_text(
        json.dumps(result, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
    )
    return result


def main() -> int:
    _configure_stdio_utf8()
    ap = argparse.ArgumentParser(
        description="Export a MorphoGem 2.5D character into a PSD2Live PSD and optional VTube Studio (.moc3) folder.",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=__doc__,
    )
    ap.add_argument("--character-dir", type=Path, default=None, help="Character folder containing rig.json")
    ap.add_argument("--out-dir", type=Path, default=None, help="Output directory for PSD, report, and vts/")
    ap.add_argument("--check-status", action="store_true", help="Only report local PSD2Live detection status as JSON")
    ap.add_argument("--include-cmo3", action="store_true",
                    help="Also request an editable Cubism project after successful VTube Studio export")
    ap.add_argument("--psd2live-bin", type=Path, default=None, help="Explicit path to psd2live executable")
    ap.add_argument(
        "--psd-only",
        action="store_true",
        help="Skip running psd2live CLI and only emit the PSD2Live-formatted PSD + README",
    )
    ap.add_argument(
        "--all-visible",
        action="store_true",
        help="Force all PSD layers visible so PSD2Live does not skip hidden differential layers",
    )
    ap.add_argument(
        "--allow-system-discovery",
        action="store_true",
        help="Opt into discovering psd2live from PATH / standard system directories (disabled by default)",
    )
    args = ap.parse_args()

    if args.check_status:
        managed_dir = get_managed_psd2live_dir()
        detected = find_psd2live_binary(
            args.psd2live_bin, allow_system_discovery=args.allow_system_discovery
        )
        meta = None
        meta_path = managed_dir / "install-meta.json"
        if meta_path.is_file():
            try:
                meta = json.loads(meta_path.read_text(encoding="utf-8"))
            except Exception:
                meta = None
        print(
            json.dumps(
                {
                    "ok": True,
                    "installed": detected is not None,
                    "binPath": str(detected) if detected else None,
                    "managedDir": str(managed_dir),
                    "installMeta": meta,
                },
                indent=2,
                ensure_ascii=False,
            )
        )
        return 0

    if not args.character_dir or not args.out_dir:
        ap.error("--character-dir and --out-dir are required unless --check-status is set")

    try:
        report = export_psd2live(
            args.character_dir,
            args.out_dir,
            psd2live_bin=args.psd2live_bin,
            psd_only=args.psd_only,
            include_cmo3=args.include_cmo3,
            all_visible=args.all_visible,
            allow_system_discovery=args.allow_system_discovery,
        )
    except pack_cubism_psd.MissingDependencyError as exc:
        print(
            json.dumps(
                {
                    "ok": False,
                    "compiledMoc3": False,
                    "missingDependency": "psd-tools",
                    "error": str(exc),
                    "fix": "python -m pip install psd-tools",
                },
                indent=2,
                ensure_ascii=False,
            )
        )
        return 1
    except (FileNotFoundError, KeyError, ValueError) as exc:
        print(json.dumps({"ok": False, "compiledMoc3": False, "error": str(exc)}, indent=2, ensure_ascii=False))
        return 1

    print(json.dumps(report, indent=2, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
