"""Lightweight Thread-Safe Live Socket Bridge for Blender 4.2+ / 5.2+ GUI.

Launch directly via MorphoGem ("Launch Blender Live Bridge") or CLI:
  blender --python atomic_blender_mcp/atomic_blender_addon.py

Listens on 127.0.0.1:9879 and dispatches atomic modeling & look-dev commands onto Blender's main
UI thread via `bpy.app.timers` so the user watches the AI agent sculpt, texture, and score live.
"""

bl_info = {
    "name": "MorphoGem Atomic Blender MCP Live Bridge",
    "author": "MorphoGem / Auto_AI_Model",
    "version": (2, 0, 0),
    "blender": (4, 2, 0),
    "location": "View3D > Sidebar > AtomicMCP",
    "description": "Thread-safe local socket bridge for MorphoGem BlenderMCP 3-stage modeling & scoring",
    "category": "Interface",
}

import importlib.util
import json
import os
import queue
import socket
import sys
import threading
import traceback
from pathlib import Path
import bpy

HOST = "127.0.0.1"
PORT = int(os.environ.get("ATOMIC_BLENDER_MCP_PORT", "9879"))
REPO_ROOT = str(Path(__file__).resolve().parent.parent) if "__file__" in globals() else os.getcwd()

_STATE = {
    "running": False,
    "sock": None,
    "thread": None,
    "jobs": queue.Queue(),
}


def _pump_jobs():
    if not _STATE["running"]:
        return None
    while not _STATE["jobs"].empty():
        req, resp_q = _STATE["jobs"].get_nowait()
        if req.get("cmd") == "ping":
            resp_q.put({"ok": True, "blender": bpy.app.version_string, "filepath": bpy.data.filepath})
            continue
        if req.get("cmd") == "exec":
            if REPO_ROOT and REPO_ROOT not in sys.path:
                sys.path.insert(0, REPO_ROOT)
            result = {"ok": True}
            try:
                ns = {"__name__": "__atomic_live__", "RESULT": result}
                exec(req.get("code", ""), ns)
                if isinstance(ns.get("RESULT"), dict):
                    result = ns["RESULT"]
                save_p = req.get("save_path", "")
                if save_p:
                    os.makedirs(os.path.dirname(os.path.abspath(save_p)), exist_ok=True)
                    bpy.ops.wm.save_as_mainfile(filepath=os.path.abspath(save_p))
            except Exception as exc:
                result = {"ok": False, "error": str(exc), "traceback": traceback.format_exc()}
            resp_q.put(result)
            continue
        resp_q.put({"ok": False, "error": f"Unknown cmd: {req.get('cmd')}"})
    return 0.05


def _server_loop():
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind((HOST, PORT))
    srv.listen(8)
    srv.settimeout(0.5)
    _STATE["sock"] = srv
    while _STATE["running"]:
        try:
            conn, _ = srv.accept()
        except socket.timeout:
            continue
        except OSError:
            break
        with conn:
            conn.settimeout(240.0)
            data = b""
            while True:
                chunk = conn.recv(65536)
                if not chunk:
                    break
                data += chunk
                if b"\n" in chunk:
                    break
            if not data:
                continue
            try:
                req = json.loads(data.decode("utf-8", errors="replace").strip())
            except Exception as exc:
                conn.sendall((json.dumps({"ok": False, "error": str(exc)}) + "\n").encode("utf-8"))
                continue
            resp_q = queue.Queue(maxsize=1)
            _STATE["jobs"].put((req, resp_q))
            resp = resp_q.get(timeout=240.0)
            conn.sendall((json.dumps(resp, ensure_ascii=False) + "\n").encode("utf-8"))
    srv.close()


def start_bridge():
    if _STATE["running"]:
        return {"ok": True, "status": "already_running", "port": PORT}
    _STATE["running"] = True
    t = threading.Thread(target=_server_loop, daemon=True)
    t.start()
    _STATE["thread"] = t
    bpy.app.timers.register(_pump_jobs, persistent=True)
    print(f"[MorphoGem AtomicMCP] Live bridge listening on {HOST}:{PORT} (root={REPO_ROOT})")
    return {"ok": True, "status": "started", "port": PORT}


def stop_bridge():
    _STATE["running"] = False
    if _STATE["sock"] is not None:
        try:
            _STATE["sock"].close()
        except Exception:
            pass
    return {"ok": True, "status": "stopped"}


class ATOMICMCP_OT_start(bpy.types.Operator):
    bl_idname = "atomic_mcp.start"
    bl_label = "Start MorphoGem MCP Bridge"

    def execute(self, context):
        start_bridge()
        return {"FINISHED"}


class ATOMICMCP_OT_stop(bpy.types.Operator):
    bl_idname = "atomic_mcp.stop"
    bl_label = "Stop MorphoGem MCP Bridge"

    def execute(self, context):
        stop_bridge()
        return {"FINISHED"}


class ATOMICMCP_PT_panel(bpy.types.Panel):
    bl_label = "MorphoGem AtomicMCP"
    bl_idname = "ATOMICMCP_PT_panel"
    bl_space_type = "VIEW_3D"
    bl_region_type = "UI"
    bl_category = "AtomicMCP"

    def draw(self, context):
        layout = self.layout
        layout.label(text=f"Status: {'LIVE' if _STATE['running'] else 'STOPPED'} (:{PORT})")
        layout.operator("atomic_mcp.start")
        layout.operator("atomic_mcp.stop")


def _load_cross_edge_chain():
    if __package__:
        from . import cross_edge_chain
        return cross_edge_chain
    # Blender --python has no package context. Load only the adjacent file,
    # without modifying sys.path or requiring the optional scoring dependencies.
    if "__file__" not in globals():
        return None
    path = Path(__file__).resolve().with_name("cross_edge_chain.py")
    if not path.is_file():  # Keep legacy, single-file bridge installs working.
        return None
    spec = importlib.util.spec_from_file_location("_atomic_cross_edge_chain", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


_cross_edge_chain = _load_cross_edge_chain()


def _register_cross_edge_chain():
    if _cross_edge_chain is not None:
        _cross_edge_chain.register(owner="atomic_blender_addon")


def register():
    if ATOMICMCP_PT_panel.is_registered:
        return
    bpy.utils.register_class(ATOMICMCP_OT_start)
    bpy.utils.register_class(ATOMICMCP_OT_stop)
    bpy.utils.register_class(ATOMICMCP_PT_panel)
    _register_cross_edge_chain()
    start_bridge()


def unregister():
    stop_bridge()
    if _cross_edge_chain is not None:
        _cross_edge_chain.unregister(owner="atomic_blender_addon")
    if not ATOMICMCP_PT_panel.is_registered:
        return
    bpy.utils.unregister_class(ATOMICMCP_PT_panel)
    bpy.utils.unregister_class(ATOMICMCP_OT_stop)
    bpy.utils.unregister_class(ATOMICMCP_OT_start)


if __name__ == "__main__":
    _register_cross_edge_chain()
    start_bridge()
