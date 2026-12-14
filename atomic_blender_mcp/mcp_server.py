"""MorphoGem Atomic Blender MCP Server (FastMCP over stdio).

Provides typed, closed-loop 3-stage modeling & quantitative scoring tools for any character,
hard-surface prop, weapon, armor, or vehicle part inside MorphoGem:
  1. Stage `clay`     — Pure BMesh / SubD / Exact Boolean geometry + neutral Clay V2 Dual-Box Audit
  2. Stage `coloring` — Compact UV_LookDev + 3D Z-Buffer multi-view albedo projection + CIELAB ΔE Audit
  3. Stage `material` — Stylized PBR + Dual-Scale Colored AO (0.09m x 0.48m) + Blender 5.2 Studio 5D Audit

Launch:
  python -m atomic_blender_mcp.mcp_server
"""

from __future__ import annotations

import json
import os
import sys
import tempfile
from pathlib import Path
from typing import Dict, List, Optional

import numpy as np
from mcp.server.fastmcp import FastMCP

REPO_ROOT = str(Path(__file__).resolve().parent.parent)
if REPO_ROOT not in sys.path:
    sys.path.insert(0, REPO_ROOT)

from atomic_blender_mcp.blender_bridge import BlenderBridge, find_blender_executable, ping_live_blender
from atomic_blender_mcp.part_solver import PartMeshData, auto_fit_part_3d
from atomic_blender_mcp.vector_defect_scorer import evaluate_model_stage
from atomic_blender_mcp.vision_aligner import OrthoCameraSpec, extract_part_color_palette


mcp = FastMCP("morphogem-atomic-blender")

_DEFAULT_WORK = os.path.join(tempfile.gettempdir(), "morphogem_blender_mcp_work")
_SESSION: Dict[str, object] = {
    "work_dir": _DEFAULT_WORK,
    "blend_path": os.path.join(_DEFAULT_WORK, "part_workspace.blend"),
    "ref_views": {},
    "cam": OrthoCameraSpec(),
}


def _bridge() -> BlenderBridge:
    return BlenderBridge(blend_path=str(_SESSION["blend_path"]))


@mcp.tool()
def session_status() -> dict:
    """Return Blender executable status, live GUI bridge status (127.0.0.1:9879), and active workspace."""
    live = ping_live_blender()
    return {
        "ok": True,
        "blender_exe": find_blender_executable(),
        "live_bridge": live,
        "work_dir": str(_SESSION["work_dir"]),
        "blend_path": str(_SESSION["blend_path"]),
        "ref_views": dict(_SESSION["ref_views"]),
    }


@mcp.tool()
def session_init_part_workspace(
    work_dir: str,
    ref_view_paths: Dict[str, str],
    blend_name: str = "part_workspace.blend",
) -> dict:
    """Initialize a modeling workspace for a MorphoGem part given its 4/6 orthographic reference PNG paths."""
    abs_work = os.path.abspath(work_dir)
    os.makedirs(abs_work, exist_ok=True)
    clean_refs = {k: os.path.abspath(v) for k, v in (ref_view_paths or {}).items() if v and os.path.isfile(v)}
    _SESSION["work_dir"] = abs_work
    _SESSION["blend_path"] = os.path.join(abs_work, blend_name)
    _SESSION["ref_views"] = clean_refs
    palette = extract_part_color_palette(list(clean_refs.values()), k=6)
    return {
        "ok": True,
        "work_dir": abs_work,
        "blend_path": _SESSION["blend_path"],
        "live_bridge": ping_live_blender(),
        "views_loaded": list(clean_refs.keys()),
        "extracted_palette": palette.get("swatches", []),
    }


@mcp.tool()
def scene_list_parts() -> dict:
    """List all Part_* mesh objects in the active Blender scene with bounding boxes and triangle counts."""
    return _bridge().run_python(
        """
from atomic_blender_mcp import blender_atomic_ops as ao
RESULT = {"ok": True, "parts": ao.scene_summary()}
""",
        save_after=False,
    )


@mcp.tool()
def part_execute_bmesh_script(
    part_id: str,
    python_body: str,
    clear_existing: bool = True,
    symmetry_x: bool = False,
) -> dict:
    """Execute a Blender Python BMesh / SubD / Boolean builder script to create or refine `Part_<part_id>`."""
    code = f"""
import math, bpy, bmesh
from mathutils import Vector, Matrix, Euler
from atomic_blender_mcp import blender_atomic_ops as ao
from atomic_blender_mcp import sculpt_cutout_ops as sco

if {clear_existing!r}:
    old = ao.get_part_object({part_id!r})
    if old is not None:
        bpy.data.objects.remove(old, do_unlink=True)

_ns = {{
    "bpy": bpy, "bmesh": bmesh, "math": math,
    "Vector": Vector, "Matrix": Matrix, "Euler": Euler,
    "ao": ao, "sco": sco, "PART_ID": {part_id!r}, "SYMMETRY_X": {symmetry_x!r},
}}
exec({python_body!r}, _ns)
RESULT = {{"ok": True, "part_id": {part_id!r}, "parts": ao.scene_summary()}}
"""
    return _bridge().run_python(code, save_after=True)


@mcp.tool()
def part_create_lathe(
    part_id: str,
    profile_rz: List[List[float]],
    center_xyz: List[float],
    segments: int = 32,
    axis: str = "Z",
    material_key: str = "hull_silver",
    symmetry_x: bool = False,
) -> dict:
    """Create a smooth revolved hard-surface lathe solid (barrels, collars, rings, rims, hilts)."""
    code = f"""
from atomic_blender_mcp import blender_atomic_ops as ao
RESULT = ao.create_lathe_part(
    part_id={part_id!r},
    profile_rz={profile_rz!r},
    center_xyz={center_xyz!r},
    segments={int(segments)},
    axis={axis!r},
    material_key={material_key!r},
    symmetry_x={bool(symmetry_x)},
)
"""
    return _bridge().run_python(code, save_after=True)


@mcp.tool()
def part_create_pipe(
    part_id: str,
    path_xyz: List[List[float]],
    radius: float,
    segments: int = 16,
    material_key: str = "iron_dark",
    symmetry_x: bool = False,
) -> dict:
    """Create a swept cylindrical pipe or trim rail along a 3D polyline."""
    code = f"""
from atomic_blender_mcp import blender_atomic_ops as ao
RESULT = ao.create_pipe_part(
    part_id={part_id!r},
    path_xyz={path_xyz!r},
    radius={float(radius)},
    segments={int(segments)},
    material_key={material_key!r},
    symmetry_x={bool(symmetry_x)},
)
"""
    return _bridge().run_python(code, save_after=True)


@mcp.tool()
def part_create_box_assembly(
    part_id: str,
    boxes: List[dict],
    bevel_width: float = 0.006,
    symmetry_x: bool = False,
) -> dict:
    """Create a beveled multi-box hard-surface mechanical sub-assembly."""
    code = f"""
from atomic_blender_mcp import blender_atomic_ops as ao
RESULT = ao.create_box_assembly_part(
    part_id={part_id!r},
    boxes={boxes!r},
    bevel_width={float(bevel_width)},
    symmetry_x={bool(symmetry_x)},
)
"""
    return _bridge().run_python(code, save_after=True)


@mcp.tool()
def part_modify_transform(
    part_id: str,
    tx: float = 0.0,
    ty: float = 0.0,
    tz: float = 0.0,
    sx: float = 1.0,
    sy: float = 1.0,
    sz: float = 1.0,
    rx_deg: float = 0.0,
    ry_deg: float = 0.0,
    rz_deg: float = 0.0,
) -> dict:
    """Apply incremental translation, scale, and Euler rotation to `Part_<part_id>`."""
    code = f"""
from atomic_blender_mcp import blender_atomic_ops as ao
RESULT = ao.transform_part_mesh(
    part_id={part_id!r},
    tx={float(tx)}, ty={float(ty)}, tz={float(tz)},
    sx={float(sx)}, sy={float(sy)}, sz={float(sz)},
    rx_deg={float(rx_deg)}, ry_deg={float(ry_deg)}, rz_deg={float(rz_deg)},
)
"""
    return _bridge().run_python(code, save_after=True)


@mcp.tool()
def scene_check_bvh() -> dict:
    """Check floating clearances and inter-part overlaps across all scene parts using Blender BVHTree."""
    return _bridge().run_python(
        """
from atomic_blender_mcp import blender_atomic_ops as ao
RESULT = ao.check_scene_contacts_bvh()
""",
        save_after=False,
    )


@mcp.tool()
def part_apply_coloring_projection(
    part_id: str,
    ref_view_paths: Optional[Dict[str, str]] = None,
    tex_size: int = 1024,
) -> dict:
    """Stage 2 (Coloring): Unwrap compact UV_LookDev (margin=0.002) and project multi-view RGBA albedo."""
    refs = ref_view_paths or dict(_SESSION["ref_views"])
    out_png = os.path.join(str(_SESSION["work_dir"]), f"T_Albedo_{part_id}.png")
    code = f"""
import bpy
from atomic_blender_mcp import lookdev_pipeline as lp
meshes = [o for o in bpy.data.objects if o.type == "MESH"]
tex_p = lp.project_multiview_albedo_texture(meshes, {refs!r}, {out_png!r}, tex_size={int(tex_size)})
RESULT = {{"ok": bool(tex_p), "albedo_texture": tex_p}}
"""
    return _bridge().run_python(code, save_after=True)


@mcp.tool()
def part_apply_stylized_pbr_material(
    micro_ao_dist: float = 0.09,
    macro_ao_dist: float = 0.48,
    cavity_rough_lift: float = 0.22,
) -> dict:
    """Stage 3 (Material): Upgrade materials with Dual-Scale Colored AO (0.09m x 0.48m) and stylized PBR."""
    code = f"""
import bpy
from atomic_blender_mcp import lookdev_pipeline as lp
meshes = [o for o in bpy.data.objects if o.type == "MESH"]
count = lp.apply_dual_scale_stylized_pbr(
    meshes,
    micro_ao_dist={float(micro_ao_dist)},
    macro_ao_dist={float(macro_ao_dist)},
    cavity_rough_lift={float(cavity_rough_lift)},
)
RESULT = {{"ok": True, "upgraded_materials": count}}
"""
    return _bridge().run_python(code, save_after=True)


@mcp.tool()
def part_render_and_score_stage(
    part_id: str,
    stage: str = "clay",
    target_score: float = 88.0,
    ref_view_paths: Optional[Dict[str, str]] = None,
    resolution: int = 512,
    samples: int = 24,
) -> dict:
    """Render orthographic views for `stage` (`clay` | `coloring` | `material`) and score against references.

    Returns exact numeric score, `passed` boolean vs `target_score`, ranked Red/Orange defect boxes,
    and path to the generated visual diagnostic audit board PNG.
    """
    refs = ref_view_paths or dict(_SESSION["ref_views"])
    if not refs:
        return {"ok": False, "error": "No reference view paths configured. Call session_init_part_workspace first."}
    stage_dir = os.path.join(str(_SESSION["work_dir"]), f"audit_{part_id}_{stage}")
    views = list(refs.keys())
    ren_res = _bridge().run_python(
        f"""
import bpy
from atomic_blender_mcp import lookdev_pipeline as lp
meshes = [o for o in bpy.data.objects if o.type == "MESH"]
rendered = lp.render_orthographic_stage_views(
    meshes, {stage_dir!r}, stage={stage!r}, views={views!r}, resolution={int(resolution)}, samples={int(samples)}
)
RESULT = {{"ok": True, "rendered_views": rendered}}
""",
        save_after=False,
    )
    if not ren_res.get("ok"):
        return ren_res
    return evaluate_model_stage(
        stage=stage,
        ref_view_paths=refs,
        render_view_paths=ren_res.get("rendered_views") or {},
        out_dir=stage_dir,
        part_name=part_id,
        target_score=target_score,
        eval_size=resolution,
        normalize_bbox=True,
    )


@mcp.tool()
def part_export_fbx(out_fbx_path: str) -> dict:
    """Export the active Blender scene meshes as a binary FBX ready for MorphoGem registration."""
    abs_out = os.path.abspath(out_fbx_path)
    code = f"""
import os, bpy
os.makedirs(os.path.dirname({abs_out!r}), exist_ok=True)
bpy.ops.export_scene.fbx(
    filepath={abs_out!r},
    use_selection=False,
    path_mode="COPY",
    embed_textures=False,
)
RESULT = {{"ok": os.path.isfile({abs_out!r}), "fbx_path": {abs_out!r}}}
"""
    return _bridge().run_python(code, save_after=False)


if __name__ == "__main__":
    mcp.run()
