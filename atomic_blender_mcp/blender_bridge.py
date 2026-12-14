"""Dual-mode Blender Execution Bridge (Live Socket Addon + Headless Blender CLI Fallback).

Automatically discovers the configured Blender executable from:
  1. Explicit path argument
  2. Environment variables (`BLENDER`, `BLENDER_EXE`)
  3. MorphoGem system settings JSON (`MORPHOGEM_SETTINGS_FILE`,
     `MORPHOGEM_USERDATA_DIR/desktop-settings.json`, or `<repo>/local/system-settings.json`)
  4. Standard Windows / macOS / Linux Blender Foundation installations (preferring 5.2 / 5.x / 4.2+)
  5. `PATH` lookup (`shutil.which("blender")`)

When Blender GUI is running with `atomic_blender_addon.py` on `127.0.0.1:9879`, commands execute
live on Blender's main UI thread so the user can watch modeling unfold in real time; otherwise it
seamlessly falls back to headless `blender --background`.
"""

from __future__ import annotations

import glob
import json
import os
import shutil
import socket
import subprocess
import tempfile
from pathlib import Path
from typing import Any, Dict, List, Optional


DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 9879


def _repo_root() -> Path:
    return Path(__file__).resolve().parent.parent


def _read_blender_from_settings_file(cfg_path: Path) -> Optional[str]:
    if not cfg_path.is_file():
        return None
    try:
        raw = json.loads(cfg_path.read_text(encoding="utf-8"))
        cand = str(raw.get("blenderPath") or raw.get("blender") or "").strip()
        if cand and os.path.isfile(cand):
            return os.path.abspath(cand)
    except Exception:
        return None
    return None


def _candidate_blender_paths() -> List[str]:
    cands: List[str] = []
    for env_key in ("BLENDER", "BLENDER_EXE"):
        v = os.environ.get(env_key, "").strip()
        if v:
            cands.append(v)

    settings_files: List[Path] = []
    if os.environ.get("MORPHOGEM_SETTINGS_FILE"):
        settings_files.append(Path(os.environ["MORPHOGEM_SETTINGS_FILE"]))
    if os.environ.get("MORPHOGEM_USERDATA_DIR"):
        settings_files.append(Path(os.environ["MORPHOGEM_USERDATA_DIR"]) / "desktop-settings.json")
    settings_files.append(_repo_root() / "local" / "system-settings.json")

    for sf in settings_files:
        found = _read_blender_from_settings_file(sf)
        if found:
            cands.append(found)

    # Scan standard installation folders (newest version first)
    if os.name == "nt":
        for pattern in (
            r"C:\Program Files\Blender Foundation\Blender *\blender.exe",
            r"C:\Program Files (x86)\Blender Foundation\Blender *\blender.exe",
        ):
            matches = sorted(glob.glob(pattern), reverse=True)
            cands.extend(matches)
        # Also check sibling tools directory next to MorphoGem repo if present
        sibling_tools = _repo_root().parent / "Tools"
        if sibling_tools.is_dir():
            cands.extend(sorted(glob.glob(str(sibling_tools / "blender*" / "blender.exe")), reverse=True))
    else:
        cands.extend([
            "/Applications/Blender.app/Contents/MacOS/Blender",
            "/usr/local/bin/blender",
            "/usr/bin/blender",
        ])

    return cands


def find_blender_executable(explicit: Optional[str] = None) -> Optional[str]:
    """Locate a valid `blender` / `blender.exe` path or return None if unavailable."""
    if explicit and os.path.isfile(explicit):
        return os.path.abspath(explicit)
    for cand in _candidate_blender_paths():
        if cand and os.path.isfile(cand):
            return os.path.abspath(cand)
    found = shutil.which("blender")
    if found:
        return os.path.abspath(found)
    return None


def find_blender_exe(explicit: Optional[str] = None) -> str:
    """Locate `blender.exe` or raise `FileNotFoundError`."""
    found = find_blender_executable(explicit)
    if not found:
        raise FileNotFoundError(
            "Could not locate blender.exe; configure Blender in MorphoGem Settings or set BLENDER env var."
        )
    return found


def ping_live_blender(host: str = DEFAULT_HOST, port: int = DEFAULT_PORT, timeout: float = 0.4) -> Dict[str, Any]:
    """Check whether Blender GUI live socket bridge (`atomic_blender_addon.py`) is active."""
    try:
        with socket.create_connection((host, port), timeout=timeout) as sock:
            sock.settimeout(timeout)
            sock.sendall((json.dumps({"cmd": "ping"}) + "\n").encode("utf-8"))
            raw = sock.recv(4096).decode("utf-8", errors="replace").strip()
            parsed = json.loads(raw)
            if parsed.get("ok"):
                return {
                    "connected": True,
                    "host": host,
                    "port": port,
                    "blender": parsed.get("blender", ""),
                    "filepath": parsed.get("filepath", ""),
                }
    except Exception:
        pass
    return {"connected": False, "host": host, "port": port, "blender": "", "filepath": ""}


class BlenderBridge:
    def __init__(
        self,
        blend_path: str,
        blender_exe: Optional[str] = None,
        host: str = DEFAULT_HOST,
        port: int = DEFAULT_PORT,
        prefer_live: bool = True,
    ):
        self.blend_path = os.path.abspath(blend_path)
        self.blender_exe = find_blender_executable(blender_exe)
        self.host = host
        self.port = port
        self.prefer_live = prefer_live
        self.repo_root = str(_repo_root())

    def is_live_available(self, timeout: float = 0.35) -> bool:
        if not self.prefer_live:
            return False
        return bool(ping_live_blender(self.host, self.port, timeout=timeout).get("connected"))

    def _exec_live(self, python_code: str, save_after: bool = True, timeout: float = 240.0) -> Dict[str, Any]:
        payload = {
            "cmd": "exec",
            "code": python_code,
            "save_path": self.blend_path if save_after else "",
        }
        with socket.create_connection((self.host, self.port), timeout=10.0) as sock:
            sock.settimeout(timeout)
            sock.sendall((json.dumps(payload) + "\n").encode("utf-8"))
            chunks = []
            while True:
                buf = sock.recv(65536)
                if not buf:
                    break
                chunks.append(buf)
                if b"\n" in buf:
                    break
        raw = b"".join(chunks).decode("utf-8", errors="replace").strip()
        return json.loads(raw)

    def _exec_headless(self, python_code: str, save_after: bool = True, timeout: float = 360.0) -> Dict[str, Any]:
        blender_bin = self.blender_exe or find_blender_exe()
        os.makedirs(os.path.dirname(self.blend_path), exist_ok=True)
        with tempfile.TemporaryDirectory(prefix="atomic_bl_") as td:
            res_json = os.path.join(td, "result.json")
            script_path = os.path.join(td, "runner.py")

            wrapper = f"""import json, os, sys, traceback, bpy
sys.path.insert(0, {self.repo_root!r})
_RESULT = {{"ok": True}}
try:
    _ns = {{"__name__": "__atomic_exec__", "RESULT": _RESULT}}
    exec({python_code!r}, _ns)
    if "RESULT" in _ns and isinstance(_ns["RESULT"], dict):
        _RESULT = _ns["RESULT"]
    if {save_after!r}:
        os.makedirs(os.path.dirname({self.blend_path!r}), exist_ok=True)
        bpy.ops.wm.save_as_mainfile(filepath={self.blend_path!r})
except Exception as exc:
    _RESULT = {{"ok": False, "error": str(exc), "traceback": traceback.format_exc()}}
with open({res_json!r}, "w", encoding="utf-8") as _f:
    json.dump(_RESULT, _f, ensure_ascii=False)
"""
            Path(script_path).write_text(wrapper, encoding="utf-8")

            cmd = [blender_bin, "--background"]
            if os.path.isfile(self.blend_path):
                cmd.append(self.blend_path)
            else:
                cmd.extend(["--factory-startup", "--disable-autoexec"])
            cmd.extend(["--python-exit-code", "1", "--python", script_path])

            proc = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, check=False)
            if os.path.isfile(res_json):
                return json.loads(Path(res_json).read_text(encoding="utf-8"))
            return {
                "ok": False,
                "error": f"Blender exited {proc.returncode}",
                "stdout": proc.stdout[-2000:],
                "stderr": proc.stderr[-2000:],
            }

    def run_python(self, python_code: str, save_after: bool = True, timeout: float = 240.0) -> Dict[str, Any]:
        """Execute `python_code` inside Blender; assign dict output to `RESULT`."""
        if self.is_live_available():
            return self._exec_live(python_code, save_after=save_after, timeout=timeout)
        return self._exec_headless(python_code, save_after=save_after, timeout=timeout)
