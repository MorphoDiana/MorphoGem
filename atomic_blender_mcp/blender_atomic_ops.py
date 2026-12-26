"""Blender 5.2+ Atomic Hard-Surface Modeling, Inspection & Material Calibration Toolkit.

Runs inside Blender (live via MCP/socket or headless CLI).
Every modeled component is stored as an independent, versioned, lockable, rollbackable
mesh object `Part_<part_id>` inside collection `AtomicAssembly`, with exact semantic
material slots so host-side numerical auto-fitting (`part_solver.py`) and visual
verification (`vision_aligner.py`) operate at sub-pixel accuracy.
"""

from __future__ import annotations

import json
import math
import os
from typing import Dict, List, Optional, Sequence, Tuple

import bpy
import bmesh
from mathutils import Euler, Matrix, Vector
from mathutils.bvhtree import BVHTree


# Semantic class IDs matching vision_aligner.py
SEM_BG = 0
SEM_METAL = 1
SEM_PURPLE = 2
SEM_WARM = 3
SEM_CYAN = 4
SEM_AMBER = 5
SEM_DARK_IRON = 6

MATERIAL_SEM_MAP = {
    "hull_silver": SEM_METAL,
    "trim_purple": SEM_PURPLE,
    "deck_wood": SEM_WARM,
    "engine_bronze": SEM_WARM,
    "iron_dark": SEM_DARK_IRON,
    "glass_cyan": SEM_CYAN,
    "glow_teal": SEM_CYAN,
    "glow_amber": SEM_AMBER,
}

# Canonical flat-albedo sRGB colors that map unambiguously back to semantic IDs
FLAT_SEM_LINEAR_RGB = {
    "hull_silver": (0.42, 0.44, 0.49),
    "trim_purple": (0.28, 0.11, 0.56),
    "deck_wood": (0.42, 0.18, 0.05),
    "engine_bronze": (0.30, 0.15, 0.07),
    "iron_dark": (0.04, 0.04, 0.05),
    "glass_cyan": (0.08, 0.50, 0.72),
    "glow_teal": (0.12, 0.80, 0.78),
    "glow_amber": (0.95, 0.58, 0.06),
}

DEFAULT_MAT_SPEC = {
    "hull_silver":   {"base_color": [0.52, 0.50, 0.55], "roughness": 0.30, "metallic": 0.68, "coat": 0.16},
    "trim_purple":   {"base_color": [0.24, 0.09, 0.48], "roughness": 0.30, "metallic": 0.22, "coat": 0.38},
    "deck_wood":     {"base_color": [0.44, 0.21, 0.08], "roughness": 0.62, "metallic": 0.00, "coat": 0.05},
    "engine_bronze": {"base_color": [0.28, 0.19, 0.15], "roughness": 0.38, "metallic": 0.74, "coat": 0.10},
    "iron_dark":     {"base_color": [0.09, 0.09, 0.12], "roughness": 0.36, "metallic": 0.86, "coat": 0.08},
    "glass_cyan":    {"base_color": [0.08, 0.26, 0.54], "roughness": 0.06, "metallic": 0.15, "coat": 1.00,
                      "emission_color": [0.10, 0.34, 0.68], "emission_strength": 0.35},
    "glow_teal":     {"base_color": [0.28, 0.96, 0.92], "roughness": 0.14, "metallic": 0.00,
                      "emission_color": [0.24, 0.98, 0.94], "emission_strength": 4.6},
    "glow_amber":    {"base_color": [1.00, 0.56, 0.10], "roughness": 0.16, "metallic": 0.00,
                      "emission_color": [1.00, 0.50, 0.08], "emission_strength": 5.2},
}


# ---------------------------------------------------------------------------
# Collection & Scene Helpers
# ---------------------------------------------------------------------------
def ensure_collection(name: str = "AtomicAssembly") -> bpy.types.Collection:
    col = bpy.data.collections.get(name)
    if col is None:
        col = bpy.data.collections.new(name)
        bpy.context.scene.collection.children.link(col)
    return col


def clear_atomic_scene(collection_name: str = "AtomicAssembly") -> None:
    col = bpy.data.collections.get(collection_name)
    if col is not None:
        for obj in list(col.objects):
            bpy.data.objects.remove(obj, do_unlink=True)
    for obj in list(bpy.data.objects):
        if obj.name.startswith("Part_") or obj.name.startswith("_Temp") or obj.name in ("Cube", "Assembly_Root"):
            bpy.data.objects.remove(obj, do_unlink=True)
    for m in list(bpy.data.meshes):
        if m.users == 0:
            bpy.data.meshes.remove(m)
    for mat in list(bpy.data.materials):
        if mat.users == 0 and mat.name.startswith("AtomicMat_"):
            bpy.data.materials.remove(mat)


def part_obj_name(part_id: str) -> str:
    return part_id if part_id.startswith("Part_") else f"Part_{part_id}"


def get_part_object(part_id: str) -> Optional[bpy.types.Object]:
    return bpy.data.objects.get(part_obj_name(part_id))


def list_atomic_parts() -> List[bpy.types.Object]:
    return sorted(
        [o for o in bpy.data.objects if o.type == "MESH" and o.name.startswith("Part_")],
        key=lambda o: int(o.get("atomic_order", 99)),
    )


# ---------------------------------------------------------------------------
# Stylized Reference-Calibrated PBR Materials (Blender 5.2+ Node Lookup by Type)
# ---------------------------------------------------------------------------
def build_stylized_materials(
    mat_spec: Optional[dict] = None,
    sampled_palette: Optional[dict] = None,
) -> Tuple[Dict[str, bpy.types.Material], Dict[str, int], List[bpy.types.Material]]:
    """Build rich stylized PBR materials with ambient-occlusion cavity darkening,
    subtle curvature edge highlights, bevel shader softening, and curved specular glass.
    """
    spec = {k: dict(v) for k, v in (mat_spec or DEFAULT_MAT_SPEC).items()}

    # Optional automatic palette blending from reference image statistics (keep rich saturation on purple)
    if sampled_palette:
        blend_map = {
            "hull_silver": ("neutral_metal", 0.50),
            "trim_purple": ("purple", 0.25),
            "engine_bronze": ("warm_wood_bronze", 0.35),
            "iron_dark": ("dark_iron", 0.40),
        }
        for mname, (pkey, alpha) in blend_map.items():
            if mname in spec and pkey in sampled_palette:
                ref_lin = sampled_palette[pkey].get("linear_median")
                if ref_lin and len(ref_lin) == 3:
                    # Slight lift so diffuse albedo stays lively under studio lighting
                    lifted = [min(0.92, c * 1.45) for c in ref_lin]
                    orig = spec[mname]["base_color"]
                    spec[mname]["base_color"] = [
                        round(orig[i] * (1.0 - alpha) + lifted[i] * alpha, 4) for i in range(3)
                    ]

    mats: Dict[str, bpy.types.Material] = {}
    mat_list: List[bpy.types.Material] = []
    mat_idx: Dict[str, int] = {}

    for idx, (key, cfg) in enumerate(spec.items()):
        mname = f"AtomicMat_{key}"
        mat = bpy.data.materials.get(mname)
        if mat is None:
            mat = bpy.data.materials.new(name=mname)
        if getattr(bpy.app, "version", (5, 0, 0)) < (5, 0, 0) and hasattr(mat, "use_nodes"):
            mat.use_nodes = True
        nt = mat.node_tree
        nt.nodes.clear()

        out = nt.nodes.new("ShaderNodeOutputMaterial")
        out.location = (520, 0)
        bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
        bsdf.location = (200, 0)
        nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])

        base_col = tuple(cfg["base_color"])
        mat.diffuse_color = (*base_col, 1.0)
        mat["atomic_mat_key"] = key
        mat["atomic_sem_id"] = MATERIAL_SEM_MAP.get(key, SEM_METAL)

        # Stylized AO Cavity + Edge Highlight Color Mixing (gives painted 3D turnaround depth)
        ao = nt.nodes.new("ShaderNodeAmbientOcclusion")
        ao.samples = 8
        ao.inputs["Distance"].default_value = 0.28
        ao.location = (-460, 180)

        ao_ramp = nt.nodes.new("ShaderNodeValToRGB")
        ao_ramp.location = (-240, 180)
        ao_ramp.color_ramp.elements[0].position = 0.18
        ao_ramp.color_ramp.elements[0].color = (0.58, 0.56, 0.64, 1.0)
        ao_ramp.color_ramp.elements[1].position = 0.88
        ao_ramp.color_ramp.elements[1].color = (1.0, 1.0, 1.0, 1.0)
        nt.links.new(ao.outputs["AO"], ao_ramp.inputs["Fac"])

        # Base color * AO cavity
        mix_ao = nt.nodes.new("ShaderNodeMix")
        mix_ao.data_type = "RGBA"
        mix_ao.blend_type = "MULTIPLY"
        mix_ao.inputs["Factor"].default_value = 0.65 if key not in ("glow_teal", "glow_amber") else 0.0
        mix_ao.inputs[6].default_value = (*base_col, 1.0)
        mix_ao.location = (-20, 160)
        nt.links.new(ao_ramp.outputs["Color"], mix_ao.inputs[7])

        # Subtle stylized Fresnel rim / glass reflection boost for curved glass & purple paint
        if key == "glass_cyan":
            lw = nt.nodes.new("ShaderNodeLayerWeight")
            lw.inputs["Blend"].default_value = 0.28
            lw.location = (-260, -80)
            mix_g = nt.nodes.new("ShaderNodeMix")
            mix_g.data_type = "RGBA"
            mix_g.blend_type = "MIX"
            mix_g.inputs[6].default_value = (0.06, 0.18, 0.44, 1.0)  # deep rich sapphire glass interior
            mix_g.inputs[7].default_value = (0.42, 0.76, 0.96, 1.0)  # crisp sky-cyan specular edge glow
            mix_g.location = (-20, -40)
            nt.links.new(lw.outputs["Facing"], mix_g.inputs["Factor"])
            nt.links.new(mix_g.outputs[2], bsdf.inputs["Base Color"])
        elif key == "deck_wood":
            # Procedural wood plank grain streaks along Y axis
            tc = nt.nodes.new("ShaderNodeTexCoord")
            tc.location = (-680, -140)
            mp = nt.nodes.new("ShaderNodeMapping")
            mp.inputs["Scale"].default_value = (14.0, 2.2, 6.0)
            mp.location = (-480, -140)
            noise = nt.nodes.new("ShaderNodeTexNoise")
            noise.inputs["Scale"].default_value = 6.5
            noise.inputs["Detail"].default_value = 4.0
            noise.location = (-280, -140)
            nt.links.new(tc.outputs["Object"], mp.inputs["Vector"])
            nt.links.new(mp.outputs["Vector"], noise.inputs["Vector"])

            mix_w = nt.nodes.new("ShaderNodeMix")
            mix_w.data_type = "RGBA"
            mix_w.blend_type = "MIX"
            mix_w.inputs[6].default_value = (base_col[0] * 0.82, base_col[1] * 0.78, base_col[2] * 0.72, 1.0)
            mix_w.inputs[7].default_value = (min(1.0, base_col[0] * 1.18), min(1.0, base_col[1] * 1.14), min(1.0, base_col[2] * 1.08), 1.0)
            mix_w.location = (-60, -100)
            nt.links.new(noise.outputs["Fac"], mix_w.inputs["Factor"])

            mix_ao.inputs[6].default_value = (*base_col, 1.0)
            nt.links.new(mix_w.outputs[2], mix_ao.inputs[6])
            nt.links.new(mix_ao.outputs[2], bsdf.inputs["Base Color"])
        else:
            nt.links.new(mix_ao.outputs[2], bsdf.inputs["Base Color"])

        if "Roughness" in bsdf.inputs:
            bsdf.inputs["Roughness"].default_value = float(cfg.get("roughness", 0.4))
        if "Metallic" in bsdf.inputs:
            bsdf.inputs["Metallic"].default_value = float(cfg.get("metallic", 0.0))
        if "Coat Weight" in bsdf.inputs and cfg.get("coat", 0.0) > 0:
            bsdf.inputs["Coat Weight"].default_value = float(cfg["coat"])
            if "Coat Roughness" in bsdf.inputs:
                bsdf.inputs["Coat Roughness"].default_value = 0.15

        if "emission_color" in cfg:
            ecol = tuple(cfg["emission_color"])
            estr = float(cfg.get("emission_strength", 2.0))
            if "Emission Color" in bsdf.inputs:
                bsdf.inputs["Emission Color"].default_value = (*ecol, 1.0)
            elif "Emission" in bsdf.inputs:
                bsdf.inputs["Emission"].default_value = (*ecol, 1.0)
            if "Emission Strength" in bsdf.inputs:
                bsdf.inputs["Emission Strength"].default_value = estr

        # Subtle Bevel normal smoothing for rich Cycles edge catches
        bev_n = nt.nodes.new("ShaderNodeBevel")
        bev_n.samples = 4
        bev_n.inputs["Radius"].default_value = 0.012
        bev_n.location = (-40, -240)
        if "Normal" in bsdf.inputs:
            nt.links.new(bev_n.outputs["Normal"], bsdf.inputs["Normal"])

        mats[key] = mat
        mat_idx[key] = idx
        mat_list.append(mat)

    return mats, mat_idx, mat_list


# ---------------------------------------------------------------------------
# Per-Part Snapshot, Rollback & Lock Management
# ---------------------------------------------------------------------------
def register_part_object(
    part_id: str,
    bm: bmesh.types.BMesh,
    mats_list: List[bpy.types.Material],
    pivot: Tuple[float, float, float] = (0.0, 0.0, 0.0),
    symmetry_x: bool = False,
    hide_in_views: Sequence[str] = (),
    order: int = 10,
    bevel_width: float = 0.004,
    bevel_segs: int = 2,
    bevel_angle_deg: float = 34.0,
    subsurf_levels: int = 0,
    collection_name: str = "AtomicAssembly",
) -> bpy.types.Object:
    """Create or atomically replace a standalone `Part_<part_id>` mesh object (respecting lock)."""
    existing = get_part_object(part_id)
    if existing is not None and bool(existing.get("atomic_locked", False)):
        raise RuntimeError(f"Part '{part_id}' is LOCKED. Unlock it first before modifying.")

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    for f in bm.faces:
        f.smooth = True

    oname = part_obj_name(part_id)
    mesh = bpy.data.meshes.new(f"{oname}_Mesh")
    bm.to_mesh(mesh)
    bm.free()

    for m in mats_list:
        mesh.materials.append(m)

    col = ensure_collection(collection_name)
    if existing is not None:
        # Auto-snapshot previous geometry before replacing
        snapshot_part(part_id, label="auto_pre_replace")
        old_mesh = existing.data
        existing.data = mesh
        existing.modifiers.clear()
        obj = existing
        obj["atomic_version"] = int(obj.get("atomic_version", 1)) + 1
        if old_mesh.users == 0:
            bpy.data.meshes.remove(old_mesh)
    else:
        obj = bpy.data.objects.new(oname, mesh)
        col.objects.link(obj)
        obj["atomic_version"] = 1

    obj["atomic_part_id"] = part_id
    obj["atomic_locked"] = False
    obj["atomic_symmetry_x"] = bool(symmetry_x)
    obj["atomic_hide_views"] = ",".join(hide_in_views)
    obj["atomic_pivot"] = [float(pivot[0]), float(pivot[1]), float(pivot[2])]
    obj["atomic_order"] = int(order)

    if subsurf_levels > 0:
        ss = obj.modifiers.new(name="Subsurf", type="SUBSURF")
        ss.subdivision_type = "CATMULL_CLARK"
        ss.levels = subsurf_levels
        ss.render_levels = subsurf_levels

    if bevel_width > 0.0:
        bev = obj.modifiers.new(name="Bevel", type="BEVEL")
        bev.limit_method = "ANGLE"
        bev.angle_limit = math.radians(bevel_angle_deg)
        bev.width = bevel_width
        bev.segments = bevel_segs
        bev.use_clamp_overlap = True

    wn = obj.modifiers.new(name="WeightedNormal", type="WEIGHTED_NORMAL")
    wn.keep_sharp = True
    return obj


def snapshot_part(part_id: str, label: str = "snap") -> dict:
    """Save an in-memory mesh datablock snapshot of a single part for instant atomic rollback."""
    obj = get_part_object(part_id)
    if obj is None:
        return {"ok": False, "error": f"Part '{part_id}' not found"}
    snap_idx = int(obj.get("atomic_snap_count", 0)) + 1
    snap_name = f"_Snap_{part_id}_v{snap_idx}_{label}"
    snap_mesh = obj.data.copy()
    snap_mesh.name = snap_name
    snap_mesh.use_fake_user = True
    obj["atomic_snap_count"] = snap_idx
    obj["atomic_last_snap"] = snap_name
    return {"ok": True, "part_id": part_id, "snapshot": snap_name}


def rollback_part(part_id: str, snapshot_name: Optional[str] = None) -> dict:
    """Restore a single part to its latest (or named) snapshot without touching any other part."""
    obj = get_part_object(part_id)
    if obj is None:
        return {"ok": False, "error": f"Part '{part_id}' not found"}
    if bool(obj.get("atomic_locked", False)):
        return {"ok": False, "error": f"Part '{part_id}' is LOCKED"}

    sname = snapshot_name or obj.get("atomic_last_snap", "")
    snap_mesh = bpy.data.meshes.get(sname) if sname else None
    if snap_mesh is None:
        return {"ok": False, "error": f"No snapshot found for '{part_id}' (requested '{sname}')"}

    restored = snap_mesh.copy()
    restored.name = f"{obj.name}_Restored"
    old = obj.data
    obj.data = restored
    if old.users == 0:
        bpy.data.meshes.remove(old)
    return {"ok": True, "part_id": part_id, "restored_from": sname}


def set_part_lock(part_id: str, locked: bool) -> dict:
    obj = get_part_object(part_id)
    if obj is None:
        return {"ok": False, "error": f"Part '{part_id}' not found"}
    obj["atomic_locked"] = bool(locked)
    return {"ok": True, "part_id": part_id, "locked": bool(locked)}


def apply_part_delta_transform(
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
    snapshot_before: bool = True,
) -> dict:
    """Apply an exact 3D delta transform directly to a part's mesh vertices about its pivot.

    For `atomic_symmetry_x=True` parts, applies mirrored (+tx/+ry/+rz) to X>=0 half
    and (-tx/-ry/-rz) to X<0 half so symmetric pairs stay 100% bilaterally exact!
    """
    obj = get_part_object(part_id)
    if obj is None:
        return {"ok": False, "error": f"Part '{part_id}' not found"}
    if bool(obj.get("atomic_locked", False)):
        return {"ok": False, "error": f"Part '{part_id}' is LOCKED"}
    if snapshot_before:
        snapshot_part(part_id, label="pre_fit")

    pivot = list(obj.get("atomic_pivot", [0.0, 0.0, 0.0]))
    sym_x = bool(obj.get("atomic_symmetry_x", False))

    bm = bmesh.new()
    bm.from_mesh(obj.data)

    if not sym_x:
        piv = Vector(pivot)
        R = Euler((math.radians(rx_deg), math.radians(ry_deg), math.radians(rz_deg)), "XYZ").to_matrix()
        shift = Vector((tx, ty, tz))
        for v in bm.verts:
            loc = v.co - piv
            loc = Vector((loc.x * sx, loc.y * sy, loc.z * sz))
            v.co = (R @ loc) + piv + shift
        obj["atomic_pivot"] = [pivot[0] + tx, pivot[1] + ty, pivot[2] + tz]
    else:
        piv_p = Vector((abs(pivot[0]), pivot[1], pivot[2]))
        piv_n = Vector((-abs(pivot[0]), pivot[1], pivot[2]))
        Rp = Euler((math.radians(rx_deg), math.radians(ry_deg), math.radians(rz_deg)), "XYZ").to_matrix()
        Rn = Euler((math.radians(rx_deg), math.radians(-ry_deg), math.radians(-rz_deg)), "XYZ").to_matrix()
        shift_p = Vector((tx, ty, tz))
        shift_n = Vector((-tx, ty, tz))
        for v in bm.verts:
            if v.co.x >= 0.0:
                loc = v.co - piv_p
                loc = Vector((loc.x * sx, loc.y * sy, loc.z * sz))
                v.co = (Rp @ loc) + piv_p + shift_p
            else:
                loc = v.co - piv_n
                loc = Vector((loc.x * sx, loc.y * sy, loc.z * sz))
                v.co = (Rn @ loc) + piv_n + shift_n
        obj["atomic_pivot"] = [abs(pivot[0]) + tx, pivot[1] + ty, pivot[2] + tz]

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bm.to_mesh(obj.data)
    bm.free()
    obj.data.update()
    bpy.context.view_layer.update()
    return {
        "ok": True,
        "part_id": part_id,
        "new_pivot": list(obj["atomic_pivot"]),
        "delta": {"tx": tx, "ty": ty, "tz": tz, "sx": sx, "sy": sy, "sz": sz, "rx": rx_deg, "ry": ry_deg, "rz": rz_deg},
    }


def apply_part_detail_modifiers(
    part_id: str,
    bevel_width: Optional[float] = None,
    bevel_segs: Optional[int] = None,
    bevel_angle_deg: Optional[float] = None,
    subsurf_levels: Optional[int] = None,
) -> dict:
    obj = get_part_object(part_id)
    if obj is None:
        return {"ok": False, "error": f"Part '{part_id}' not found"}
    if bool(obj.get("atomic_locked", False)):
        return {"ok": False, "error": f"Part '{part_id}' is LOCKED"}

    if subsurf_levels is not None:
        ss = obj.modifiers.get("Subsurf")
        if subsurf_levels <= 0 and ss is not None:
            obj.modifiers.remove(ss)
        elif subsurf_levels > 0:
            if ss is None:
                ss = obj.modifiers.new(name="Subsurf", type="SUBSURF")
            ss.levels = subsurf_levels
            ss.render_levels = subsurf_levels

    if bevel_width is not None:
        bev = obj.modifiers.get("Bevel")
        if bevel_width <= 0.0 and bev is not None:
            obj.modifiers.remove(bev)
        elif bevel_width > 0.0:
            if bev is None:
                bev = obj.modifiers.new(name="Bevel", type="BEVEL")
                bev.limit_method = "ANGLE"
                bev.use_clamp_overlap = True
            bev.width = float(bevel_width)
            if bevel_segs is not None:
                bev.segments = int(bevel_segs)
            if bevel_angle_deg is not None:
                bev.angle_limit = math.radians(float(bevel_angle_deg))

    bpy.context.view_layer.update()
    return {"ok": True, "part_id": part_id, "modifiers": [m.name for m in obj.modifiers]}


def import_external_part_mesh(
    part_id: str,
    mesh_path: str,
    target_bbox: Dict[str, List[float]],
    symmetry_x: bool = False,
    hide_in_views: Sequence[str] = (),
    order: int = 20,
    collection_name: str = "AtomicAssembly",
) -> dict:
    """Import an external per-part `.glb`/`.gltf`/`.fbx`/`.obj` (e.g. from Tripo Studio / MorphoGem),
    normalize its pivot and bounding box to `target_bbox`, optionally mirror across X=0 for
    symmetric pairs (`lift_fan`, `bow_torpedo`), and register it as an atomic `Part_<part_id>`.
    """
    existing = get_part_object(part_id)
    if existing is not None and bool(existing.get("atomic_locked", False)):
        return {"ok": False, "error": f"Part '{part_id}' is LOCKED"}

    ext = os.path.splitext(mesh_path)[1].lower()
    before_objs = set(bpy.data.objects)
    if ext in (".glb", ".gltf"):
        bpy.ops.import_scene.gltf(filepath=mesh_path)
    elif ext == ".fbx":
        bpy.ops.import_scene.fbx(filepath=mesh_path)
    elif ext == ".obj":
        bpy.ops.wm.obj_import(filepath=mesh_path)
    else:
        return {"ok": False, "error": f"Unsupported mesh extension: {ext}"}

    new_meshes = [o for o in bpy.data.objects if o not in before_objs and o.type == "MESH"]
    non_meshes = [o for o in bpy.data.objects if o not in before_objs and o.type != "MESH"]
    if not new_meshes:
        return {"ok": False, "error": f"No mesh objects imported from {mesh_path}"}

    # Join multiple sub-meshes from the imported file into one clean part mesh
    bpy.ops.object.select_all(action="DESELECT")
    for o in new_meshes:
        o.select_set(True)
    bpy.context.view_layer.objects.active = new_meshes[0]
    if len(new_meshes) > 1:
        bpy.ops.object.join()
    obj = bpy.context.view_layer.objects.active
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)

    for nm in non_meshes:
        bpy.data.objects.remove(nm, do_unlink=True)

    # Fit imported mesh cleanly into target_bbox
    bm = bmesh.new()
    bm.from_mesh(obj.data)
    xs = [v.co.x for v in bm.verts]
    ys = [v.co.y for v in bm.verts]
    zs = [v.co.z for v in bm.verts]
    src_min = Vector((min(xs), min(ys), min(zs)))
    src_max = Vector((max(xs), max(ys), max(zs)))
    src_ctr = (src_min + src_max) * 0.5
    src_ext = src_max - src_min

    tx0, tx1 = target_bbox["x"]
    ty0, ty1 = target_bbox["y"]
    tz0, tz1 = target_bbox["z"]
    dst_ctr = Vector(((tx0 + tx1) * 0.5, (ty0 + ty1) * 0.5, (tz0 + tz1) * 0.5))
    dst_ext = Vector((max(1e-4, tx1 - tx0), max(1e-4, ty1 - ty0), max(1e-4, tz1 - tz0)))

    # Uniform scale to preserve exact sculpted proportions before `part_auto_fit` refines axes
    uni_s = min(
        dst_ext.x / max(1e-4, src_ext.x),
        dst_ext.y / max(1e-4, src_ext.y),
        dst_ext.z / max(1e-4, src_ext.z),
    )
    for v in bm.verts:
        v.co = (v.co - src_ctr) * uni_s + dst_ctr

    # Optional bilateral mirror copy across X=0 for symmetric pairs (`lift_fan`, `bow_torpedo`)
    if symmetry_x and abs(dst_ctr.x) > 0.05:
        geom = list(bm.verts) + list(bm.edges) + list(bm.faces)
        dup = bmesh.ops.duplicate(bm, geom=geom)
        dup_verts = [g for g in dup["geom"] if isinstance(g, bmesh.types.BMVert)]
        for v in dup_verts:
            v.co.x = -v.co.x
        bmesh.ops.recalc_face_normals(bm, faces=bm.faces)

    bm.to_mesh(obj.data)
    bm.free()
    obj.data.update()

    # Move into AtomicAssembly collection and tag metadata
    col = ensure_collection(collection_name)
    for c in list(obj.users_collection):
        c.objects.unlink(obj)
    col.objects.link(obj)

    oname = part_obj_name(part_id)
    if existing is not None:
        snapshot_part(part_id, label="pre_import_replace")
        bpy.data.objects.remove(existing, do_unlink=True)
    obj.name = oname
    obj["atomic_part_id"] = part_id
    obj["atomic_locked"] = False
    obj["atomic_symmetry_x"] = bool(symmetry_x)
    obj["atomic_hide_views"] = ",".join(hide_in_views)
    obj["atomic_pivot"] = [abs(dst_ctr.x) if symmetry_x else dst_ctr.x, dst_ctr.y, dst_ctr.z]
    obj["atomic_order"] = int(order)
    obj["atomic_source_mesh"] = os.path.abspath(mesh_path)

    bpy.context.view_layer.update()
    return {
        "ok": True,
        "part_id": part_id,
        "object_name": obj.name,
        "verts": len(obj.data.vertices),
        "faces": len(obj.data.polygons),
        "symmetry_x": bool(symmetry_x),
        "pivot": list(obj["atomic_pivot"]),
    }


# ---------------------------------------------------------------------------
# Fast Mesh Cache Export (for 3ms CPU Z-Buffer Auto-Fit Solver) & BVH Check
# ---------------------------------------------------------------------------
def export_scene_mesh_cache(out_json_path: str) -> dict:
    """Export triangulated evaluated vertices, tris, and per-face semantic class IDs for all Part_* objects."""
    import numpy as np

    depsgraph = bpy.context.evaluated_depsgraph_get()
    out_dir = os.path.dirname(os.path.abspath(out_json_path))
    os.makedirs(out_dir, exist_ok=True)
    npz_path = os.path.splitext(out_json_path)[0] + ".npz"

    meta_parts = []
    arrays = {}

    for obj in list_atomic_parts():
        pid = str(obj.get("atomic_part_id", obj.name.replace("Part_", "")))
        # Use base cage mesh (without bevel subdivision bloat) for 6-10x faster 3D auto-fitting!
        me = obj.data.copy()
        me.calc_loop_triangles()

        mw = obj.matrix_world
        n_v = len(me.vertices)
        verts = np.empty((n_v, 3), dtype=np.float32)
        for i, v in enumerate(me.vertices):
            wv = mw @ v.co
            verts[i, 0] = wv.x
            verts[i, 1] = wv.y
            verts[i, 2] = wv.z

        # Map material slot index -> semantic ID
        slot_sem = []
        for mat in me.materials:
            if mat is not None:
                slot_sem.append(int(mat.get("atomic_sem_id", SEM_METAL)))
            else:
                slot_sem.append(SEM_METAL)
        if not slot_sem:
            slot_sem = [SEM_METAL]

        n_t = len(me.loop_triangles)
        tris = np.empty((n_t, 3), dtype=np.int32)
        fsem = np.empty((n_t,), dtype=np.uint8)
        for i, lt in enumerate(me.loop_triangles):
            tris[i, 0] = lt.vertices[0]
            tris[i, 1] = lt.vertices[1]
            tris[i, 2] = lt.vertices[2]
            midx = lt.material_index
            fsem[i] = slot_sem[midx] if 0 <= midx < len(slot_sem) else SEM_METAL

        bpy.data.meshes.remove(me)

        arrays[f"{pid}__verts"] = verts
        arrays[f"{pid}__tris"] = tris
        arrays[f"{pid}__fsem"] = fsem

        hide_str = str(obj.get("atomic_hide_views", ""))
        hide_views = [s.strip() for s in hide_str.split(",") if s.strip()]
        meta_parts.append({
            "part_id": pid,
            "object_name": obj.name,
            "order": int(obj.get("atomic_order", 99)),
            "locked": bool(obj.get("atomic_locked", False)),
            "symmetry_x": bool(obj.get("atomic_symmetry_x", False)),
            "hide_in_views": hide_views,
            "pivot": [float(x) for x in obj.get("atomic_pivot", [0.0, 0.0, 0.0])],
            "vert_count": n_v,
            "tri_count": n_t,
            "bbox_min": [round(float(x), 4) for x in verts.min(axis=0)] if n_v else [0, 0, 0],
            "bbox_max": [round(float(x), 4) for x in verts.max(axis=0)] if n_v else [0, 0, 0],
        })

    np.savez(npz_path, **arrays)
    payload = {"ok": True, "npz_path": npz_path, "parts": meta_parts}
    with open(out_json_path, "w", encoding="utf-8") as f:
        json.dump(payload, f, indent=2)
    return payload


def check_bvh_intersections() -> dict:
    """Use Blender BVHTree to check contact, overlap, and floating-part isolation across all Part_* objects."""
    depsgraph = bpy.context.evaluated_depsgraph_get()
    parts = list_atomic_parts()
    trees = {}
    bms = {}
    for obj in parts:
        pid = str(obj.get("atomic_part_id", obj.name))
        bm = bmesh.new()
        bm.from_object(obj, depsgraph)
        bm.transform(obj.matrix_world)
        bm.faces.ensure_lookup_table()
        trees[pid] = BVHTree.FromBMesh(bm)
        bms[pid] = bm

    overlaps = []
    contacts = {str(o.get("atomic_part_id", o.name)): 0 for o in parts}
    pids = list(trees.keys())

    for i in range(len(pids)):
        for j in range(i + 1, len(pids)):
            pa, pb = pids[i], pids[j]
            pairs = trees[pa].overlap(trees[pb])
            if pairs:
                contacts[pa] += 1
                contacts[pb] += 1
                overlaps.append({"part_a": pa, "part_b": pb, "overlap_tri_pairs": len(pairs)})

    for bm in bms.values():
        bm.free()

    isolated = [pid for pid, cnt in contacts.items() if cnt == 0]
    return {
        "ok": True,
        "part_count": len(pids),
        "overlap_pairs": overlaps,
        "isolated_floating_parts": isolated,
    }


# ---------------------------------------------------------------------------
# High-Craft Watertight BMesh Hard-Surface Atomic Primitives
# ---------------------------------------------------------------------------
def cap_ring_tris(bm: bmesh.types.BMesh, ring: list, center_pt: Vector, mat_idx: int, flip: bool = False) -> None:
    c_v = bm.verts.new(center_pt)
    n = len(ring)
    for i in range(n):
        j = (i + 1) % n
        tri = (c_v, ring[j], ring[i]) if flip else (c_v, ring[i], ring[j])
        bm.faces.new(tri).material_index = mat_idx


def cap_ring_quads(bm, ring, center_pt, mat_idx, flip=False):
    """Zip opposite sides of an ordered ring, leaving one triangle for odd n."""
    n = len(ring)
    if n < 3:
        raise ValueError("A cap requires at least three vertices")
    if n <= 4:
        bm.faces.new(ring[::-1] if flip else ring).material_index = mat_idx
        return
    # Try different starting chords for rings with straight runs. Test the
    # winding of each corner before creating any faces.
    center = Vector(center_pt)
    offsets = [v.co - center for v in ring]
    normal = sum((offsets[i-1].cross(p) for i, p in enumerate(offsets)), Vector())
    for start in range(n):
        row = list(ring[start:]) + list(ring[:start])
        spans = []
        lo, hi = 0, n - 1
        while hi - lo > 3:
            spans.append((row[lo], row[lo+1], row[hi-1], row[hi]))
            lo += 1
            hi -= 1
        spans.append(row[lo:hi+1])
        if all((v.co - face[i-1].co).cross(face[(i+1) % len(face)].co - v.co).dot(normal) > 0
               for face in spans for i, v in enumerate(face)):
            break
    else:
        # Straight runs (e.g. a subdivided rectangle) can make every end
        # chord degenerate. Inside a star-shaped even ring, fit a circular
        # inner rim strictly inside every edge and bridge radial neighbours.
        if n < 6 or n % 2:
            raise ValueError("Cannot span ring with non-degenerate convex faces")
        axis = normal.normalized()
        radial = [p - axis * p.dot(axis) for p in offsets]
        distances = [radial[i-1].cross(p).dot(axis) / max((p - radial[i-1]).length, 1e-30)
                     for i, p in enumerate(radial)]
        radius = min(distances) * .5
        if radius <= 0:
            raise ValueError("Cap center must be inside the ring kernel")
        inner = [bm.verts.new(center + p.normalized() * radius) for p in radial]
        spans = [(ring[i-1], ring[i], inner[i], inner[i-1]) for i in range(n)]
        spans.extend((inner[i], inner[i+1], inner[n-2-i], inner[n-1-i]) for i in range(n//2 - 1))
    for face in spans:
        bm.faces.new(face[::-1] if flip else face).material_index = mat_idx


def add_quad_sphere(bm, center=(0, 0, 0), radius=0.5, cuts=2, mat_idx=0, transform=None):
    """Project only the new subdivided cube onto a sphere."""
    steps = cuts + 1
    if steps < 1 or radius <= 0:
        raise ValueError("Expected nonnegative cuts and positive radius")
    verts = {}
    origin = Vector(center)
    # Integer lattice keys weld adjacent cube panels exactly, including corners.
    for axis in range(3):
        for side in (-steps, steps):
            grid = {}
            for i in range(steps + 1):
                for j in range(steps + 1):
                    key = (side, 2*i - steps, 2*j - steps)
                    key = key[axis:] + key[:axis]
                    if key not in verts:
                        p = origin + Vector(key).normalized() * radius
                        verts[key] = bm.verts.new(transform @ p if transform is not None else p)
                    grid[i, j] = verts[key]
                    if i and j:
                        face = (grid[i-1, j-1], grid[i, j-1], grid[i, j], grid[i-1, j])
                        bm.faces.new(face if side > 0 else face[::-1]).material_index = mat_idx


def quadrangulate_bmesh(bm, max_face_angle_deg=40.0, max_shape_angle_deg=40.0,
                       respect_seams=True, respect_sharp=True, respect_uvs=True, respect_materials=True):
    bm.normal_update()
    return bmesh.ops.join_triangles(
        bm, faces=[f for f in bm.faces if len(f.verts) == 3],
        cmp_seam=respect_seams, cmp_sharp=respect_sharp, cmp_uvs=respect_uvs,
        cmp_vcols=False, cmp_materials=respect_materials,
        angle_face_threshold=math.radians(max_face_angle_deg),
        angle_shape_threshold=math.radians(max_shape_angle_deg))["faces"]


def add_lofted_rings(
    bm: bmesh.types.BMesh,
    rings_pts: List[List[Vector]],
    mat_indices,
    cap_start: bool = True,
    cap_end: bool = True,
    cap_start_mat: Optional[int] = None,
    cap_end_mat: Optional[int] = None,
    transform: Optional[Matrix] = None,
    quad_caps: bool = False,
) -> None:
    rings = []
    for pts in rings_pts:
        r = []
        for p in pts:
            v = Vector(p)
            if transform is not None:
                v = transform @ v
            r.append(bm.verts.new(v))
        rings.append(r)

    n = len(rings[0])
    for ri in range(len(rings) - 1):
        m_i = mat_indices[ri] if isinstance(mat_indices, (list, tuple)) else int(mat_indices)
        r0, r1 = rings[ri], rings[ri + 1]
        for i in range(n):
            j = (i + 1) % n
            bm.faces.new((r0[i], r0[j], r1[j], r1[i])).material_index = m_i

    cap = cap_ring_quads if quad_caps else cap_ring_tris
    if cap_start:
        c0 = sum((v.co for v in rings[0]), Vector((0, 0, 0))) / n
        ms = cap_start_mat if cap_start_mat is not None else (mat_indices[0] if isinstance(mat_indices, (list, tuple)) else int(mat_indices))
        cap(bm, rings[0], c0, ms, flip=True)
    if cap_end:
        c1 = sum((v.co for v in rings[-1]), Vector((0, 0, 0))) / n
        me = cap_end_mat if cap_end_mat is not None else (mat_indices[-1] if isinstance(mat_indices, (list, tuple)) else int(mat_indices))
        cap(bm, rings[-1], c1, me, flip=False)


def add_lathe(
    bm: bmesh.types.BMesh,
    profile: List[Tuple[float, float, int]],
    axis: str = "Z",
    center: Tuple[float, float, float] = (0.0, 0.0, 0.0),
    segs: int = 36,
    cap_start: bool = True,
    cap_end: bool = True,
    transform: Optional[Matrix] = None,
    quad_caps: bool = False,
) -> None:
    """Watertight revolution solid around X, Y, or Z axis.
    `profile`: list of `(axis_coord, radius, mat_idx)` ordered along increasing axis.
    """
    cx, cy, cz = center
    rings = []
    mats = []
    for k, (a_val, rad, m_idx) in enumerate(profile):
        r_safe = max(0.002, float(rad))
        ring = []
        for i in range(segs):
            ang = 2.0 * math.pi * i / segs
            ca, sa = math.cos(ang), math.sin(ang)
            if axis == "Z":
                pt = Vector((cx + r_safe * ca, cy + r_safe * sa, cz + a_val))
            elif axis == "Y":
                pt = Vector((cx + r_safe * ca, cy + a_val, cz + r_safe * sa))
            else:
                pt = Vector((cx + a_val, cy + r_safe * ca, cz + r_safe * sa))
            ring.append(pt)
        rings.append(ring)
        if k > 0:
            mats.append(m_idx)

    add_lofted_rings(bm, rings, mats, cap_start=cap_start, cap_end=cap_end,
                     cap_start_mat=profile[0][2], cap_end_mat=profile[-1][2], transform=transform,
                     quad_caps=quad_caps)


def add_hollow_lathe_z(
    bm: bmesh.types.BMesh,
    outer_profile: List[Tuple[float, float, int]],
    inner_profile: List[Tuple[float, float, int]],
    center_xy: Tuple[float, float] = (0.0, 0.0),
    segs: int = 44,
    lip_top_mat: Optional[int] = None,
    lip_bot_mat: Optional[int] = None,
    transform: Optional[Matrix] = None,
) -> None:
    """Watertight annular hollow shroud (ducted fan, flared smokestack bell, nozzle).
    Both profiles are ordered bottom-to-top: `(z, radius, mat_idx)`.
    """
    cx, cy = center_xy

    def _make_rings(prof):
        out_r = []
        for z_v, rad, _ in prof:
            r = []
            for i in range(segs):
                ang = 2.0 * math.pi * i / segs
                p = Vector((cx + rad * math.cos(ang), cy + rad * math.sin(ang), z_v))
                if transform is not None:
                    p = transform @ p
                r.append(bm.verts.new(p))
            out_r.append(r)
        return out_r

    o_rings = _make_rings(outer_profile)
    i_rings = _make_rings(inner_profile)

    # Outer wall (normals outward)
    for k in range(len(o_rings) - 1):
        m = outer_profile[k + 1][2]
        r0, r1 = o_rings[k], o_rings[k + 1]
        for i in range(segs):
            j = (i + 1) % segs
            bm.faces.new((r0[i], r0[j], r1[j], r1[i])).material_index = m

    # Inner wall (normals inward)
    for k in range(len(i_rings) - 1):
        m = inner_profile[k + 1][2]
        r0, r1 = i_rings[k], i_rings[k + 1]
        for i in range(segs):
            j = (i + 1) % segs
            bm.faces.new((r0[j], r0[i], r1[i], r1[j])).material_index = m

    # Top lip closure
    m_top = lip_top_mat if lip_top_mat is not None else outer_profile[-1][2]
    ot, it = o_rings[-1], i_rings[-1]
    for i in range(segs):
        j = (i + 1) % segs
        bm.faces.new((ot[i], ot[j], it[j], it[i])).material_index = m_top

    # Bottom lip closure
    m_bot = lip_bot_mat if lip_bot_mat is not None else outer_profile[0][2]
    ob, ib = o_rings[0], i_rings[0]
    for i in range(segs):
        j = (i + 1) % segs
        bm.faces.new((ob[j], ob[i], ib[i], ib[j])).material_index = m_bot


def add_swept_pipe(
    bm: bmesh.types.BMesh,
    points: List[Vector],
    radii,
    segs: int = 16,
    mat_idx: int = 0,
    cap_ends: bool = True,
    collar_mat: Optional[int] = None,
    transform: Optional[Matrix] = None,
    quad_caps: bool = False,
) -> None:
    """Smooth parallel-transport swept circular pipe with optional end mounting collars."""
    pts = [Vector(p) for p in points]
    n_pts = len(pts)
    rad_list = [float(radii)] * n_pts if isinstance(radii, (int, float)) else [float(r) for r in radii]

    rings = []
    prev_n = None
    for idx in range(n_pts):
        if idx == 0:
            tang = (pts[1] - pts[0]).normalized()
        elif idx == n_pts - 1:
            tang = (pts[-1] - pts[-2]).normalized()
        else:
            t1 = (pts[idx] - pts[idx - 1]).normalized()
            t2 = (pts[idx + 1] - pts[idx]).normalized()
            tang = (t1 + t2)
            tang = tang.normalized() if tang.length > 1e-6 else t1

        if prev_n is None:
            ref = Vector((0, 0, 1)) if abs(tang.z) < 0.85 else Vector((1, 0, 0))
            nrm = tang.cross(ref).normalized()
        else:
            nrm = prev_n - tang * prev_n.dot(tang)
            if nrm.length < 1e-5:
                ref = Vector((0, 0, 1)) if abs(tang.z) < 0.85 else Vector((1, 0, 0))
                nrm = tang.cross(ref).normalized()
            else:
                nrm.normalize()
        prev_n = nrm
        binrm = tang.cross(nrm).normalized()
        r_val = rad_list[idx]
        ring = []
        for s in range(segs):
            ang = 2.0 * math.pi * s / segs
            p = pts[idx] + (nrm * math.cos(ang) + binrm * math.sin(ang)) * r_val
            ring.append(p)
        rings.append(ring)

    add_lofted_rings(bm, rings, mat_idx, cap_start=cap_ends, cap_end=cap_ends, transform=transform,
                     quad_caps=quad_caps)

    if collar_mat is not None and n_pts >= 2:
        # Add small flange collars near both ends
        for end_i, dir_vec in ((0, (pts[1] - pts[0]).normalized()), (n_pts - 1, (pts[-1] - pts[-2]).normalized())):
            c_r = rad_list[end_i] * 1.28
            c_h = rad_list[end_i] * 0.70
            c_pts = [pts[end_i] - dir_vec * (c_h * 0.4), pts[end_i] + dir_vec * (c_h * 0.4)]
            add_swept_pipe(bm, c_pts, c_r, segs=segs, mat_idx=collar_mat, cap_ends=True,
                           collar_mat=None, transform=transform, quad_caps=quad_caps)


def add_beveled_box(
    bm: bmesh.types.BMesh,
    center: Tuple[float, float, float],
    size: Tuple[float, float, float],
    mat_idx: int,
    chamfer: float = 0.0,
    transform: Optional[Matrix] = None,
) -> None:
    sx, sy, sz = size
    cx, cy, cz = center
    mat = Matrix.Translation(Vector((cx, cy, cz))) @ Matrix.Diagonal((sx, sy, sz, 1.0))
    if transform is not None:
        mat = transform @ mat
    res = bmesh.ops.create_cube(bm, size=1.0, matrix=mat)
    verts = res["verts"]
    vset = set(verts)
    faces = [f for f in bm.faces if all(v in vset for v in f.verts)]
    for f in faces:
        f.material_index = mat_idx
    if chamfer > 0.0:
        edges = list({e for f in faces for e in f.edges})
        bev = bmesh.ops.bevel(bm, geom=edges, offset=chamfer, segments=2, affect="EDGES", clamp_overlap=True)
        for f in bev.get("faces", []):
            f.material_index = mat_idx


def add_mechanical_strut_bar(
    bm: bmesh.types.BMesh,
    p0: Vector,
    p1: Vector,
    r0: float,
    r1: float,
    bar_width: float,
    thickness_x: float,
    mat_body: int,
    mat_accent: int,
    mat_bolt: int,
    segs: int = 24,
) -> None:
    """Sculpted dual-boss linkage arm oriented along YZ plane at p0.x (for side lift-fan mounts)."""
    x_mid = 0.5 * (p0.x + p1.x)
    # Two sculpted cylindrical bosses with outer lip + center pivot bolt
    for pt, rad in ((p0, r0), (p1, r1)):
        prof = [
            (-thickness_x * 0.55, rad * 0.88, mat_body),
            (-thickness_x * 0.50, rad, mat_body),
            (thickness_x * 0.48, rad, mat_body),
            (thickness_x * 0.55, rad * 0.90, mat_body),
            (thickness_x * 0.62, rad * 0.72, mat_accent),
            (thickness_x * 0.66, rad * 0.55, mat_bolt),
            (thickness_x * 0.76, rad * 0.42, mat_bolt),
        ]
        # Mirror outward direction depending on sign of X
        sgn = 1.0 if pt.x >= 0.0 else -1.0
        prof_dir = [(a * sgn, r, m) for a, r, m in prof]
        if sgn < 0:
            prof_dir = list(reversed(prof_dir))
        add_lathe(bm, prof_dir, axis="X", center=(pt.x, pt.y, pt.z), segs=segs)

    # Connecting contoured arm slab between p0 and p1
    d = p1 - p0
    length = d.length
    if length > 1e-4:
        ang_x = math.atan2(d.z, d.y)
        mid = (p0 + p1) * 0.5
        rot = Matrix.Translation(mid) @ Matrix.Rotation(ang_x, 4, "X")
        add_beveled_box(bm, (0, 0, 0), (thickness_x * 0.78, length * 0.92, bar_width), mat_body, chamfer=0.014, transform=rot)
        # Raised rib along outer face
        sgn = 1.0 if x_mid >= 0.0 else -1.0
        add_beveled_box(
            bm,
            (sgn * thickness_x * 0.40, 0, 0),
            (thickness_x * 0.16, length * 0.68, bar_width * 0.46),
            mat_accent,
            chamfer=0.008,
            transform=rot,
        )


def add_twisted_blade_ring(
    bm: bmesh.types.BMesh,
    center: Vector,
    r_inner: float,
    r_outer: float,
    blade_count: int,
    chord_root: float,
    chord_tip: float,
    thickness: float,
    pitch_root_deg: float,
    pitch_tip_deg: float,
    mat_idx: int,
    axis: str = "Z",
    span_segs: int = 5,
    phase_deg: float = 0.0,
) -> None:
    """Create N smooth twisted aerodynamic fan/propeller blades radially around axis ('Z' or 'Y')."""
    for b_i in range(blade_count):
        az = math.radians(phase_deg + 360.0 * b_i / blade_count)
        ca, sa = math.cos(az), math.sin(az)
        if axis == "Z":
            rad_dir = Vector((ca, sa, 0.0))
            tan_dir = Vector((-sa, ca, 0.0))
            ax_dir = Vector((0.0, 0.0, 1.0))
        else:  # Y axis (stern propeller)
            rad_dir = Vector((ca, 0.0, sa))
            tan_dir = Vector((-sa, 0.0, ca))
            ax_dir = Vector((0.0, 1.0, 0.0))

        rings = []
        for s in range(span_segs + 1):
            t = s / float(span_segs)
            r = r_inner + (r_outer - r_inner) * t
            # Broad stylized paddle taper (wide mid-blade, softly rounded tip)
            width_env = math.sin(math.pi * (0.14 + 0.78 * t)) ** 0.45
            chord = (chord_root * (1.0 - t) + chord_tip * t) * max(0.45, width_env)
            thick = thickness * (1.0 - 0.55 * t)
            pitch = math.radians(pitch_root_deg * (1.0 - t) + pitch_tip_deg * t)
            cp, sp = math.cos(pitch), math.sin(pitch)

            # Local airfoil-like 6-point cross-section
            c_dir = tan_dir * cp + ax_dir * sp
            n_dir = -tan_dir * sp + ax_dir * cp
            base = center + rad_dir * r
            sec = [
                base - c_dir * (chord * 0.50),
                base - c_dir * (chord * 0.18) + n_dir * (thick * 0.55),
                base + c_dir * (chord * 0.25) + n_dir * (thick * 0.42),
                base + c_dir * (chord * 0.50),
                base + c_dir * (chord * 0.25) - n_dir * (thick * 0.42),
                base - c_dir * (chord * 0.18) - n_dir * (thick * 0.55),
            ]
            rings.append(sec)

        add_lofted_rings(bm, rings, mat_idx, cap_start=True, cap_end=True)


# ---------------------------------------------------------------------------
# Locked Multi-View & Stylized Studio Render Engine
# ---------------------------------------------------------------------------
def enable_cycles_gpu(scene: bpy.types.Scene, samples: int = 32) -> str:
    """Auto-enable NVIDIA OPTIX / CUDA GPU rendering for ultra-fast, crisp Cycles renders."""
    scene.render.engine = "CYCLES"
    scene.cycles.samples = int(samples)
    scene.cycles.use_adaptive_sampling = True
    scene.cycles.adaptive_threshold = 0.025
    scene.cycles.use_denoising = True
    scene.cycles.max_bounces = 6
    scene.cycles.diffuse_bounces = 3
    scene.cycles.glossy_bounces = 3
    backend = "CPU"
    try:
        prefs = bpy.context.preferences.addons["cycles"].preferences
        for dev_type in ("OPTIX", "CUDA"):
            try:
                prefs.compute_device_type = dev_type
                prefs.get_devices()
                gpus = [d for d in prefs.devices if d.type == dev_type]
                if gpus:
                    for d in prefs.devices:
                        d.use = (d.type == dev_type)
                    scene.cycles.device = "GPU"
                    backend = dev_type
                    break
            except Exception:
                continue
    except Exception:
        pass
    if backend == "CPU":
        scene.cycles.device = "CPU"
    return backend


def ensure_studio_lights(
    key_energy: float = 340.0,
    fill_energy: float = 105.0,
    rim_energy: float = 155.0,
    world_strength: float = 0.36,
) -> None:
    """Create rich concept-art studio lighting matching the 3/4 turnaround (top-left key, crisp shadows, dark crevices)."""
    for obj in list(bpy.data.objects):
        if obj.type == "LIGHT" and obj.name.startswith("AtomicLight_"):
            bpy.data.objects.remove(obj, do_unlink=True)

    lights = [
        ("AtomicLight_Key",  "AREA", (4.2, -5.8, 6.8),  (math.radians(44), math.radians(14), math.radians(32)),  key_energy,  (1.0, 0.99, 0.96), 3.6),
        ("AtomicLight_Fill", "AREA", (-5.8, -2.2, 3.4), (math.radians(66), 0.0, math.radians(-64)),              fill_energy, (0.80, 0.86, 1.0), 5.0),
        ("AtomicLight_Rim",  "AREA", (-1.4, 5.6, 4.8),  (math.radians(56), 0.0, math.radians(-168)),             rim_energy,  (0.92, 0.90, 1.0), 3.8),
    ]
    for name, ltype, loc, rot, energy, col, size in lights:
        ld = bpy.data.lights.new(name, type=ltype)
        ld.energy = float(energy)
        ld.color = col
        if hasattr(ld, "size"):
            ld.size = size
        lo = bpy.data.objects.new(name, ld)
        lo.location = Vector(loc)
        lo.rotation_euler = Euler(rot, "XYZ")
        bpy.context.scene.collection.objects.link(lo)

    world = bpy.context.scene.world
    if world is None:
        world = bpy.data.worlds.new("AtomicWorld")
        bpy.context.scene.world = world
    if getattr(bpy.app, "version", (5, 0, 0)) < (5, 0, 0) and hasattr(world, "use_nodes"):
        world.use_nodes = True
    bg = next((n for n in world.node_tree.nodes if n.type == "BACKGROUND"), None)
    if bg is not None:
        bg.inputs["Color"].default_value = (0.58, 0.60, 0.72, 1.0)
        bg.inputs["Strength"].default_value = float(world_strength)


def _swap_to_flat_semantic_materials():
    """Temporarily replace every AtomicMat_* output with exact canonical flat semantic colors."""
    saved = []
    temp_nodes = []
    for mat in bpy.data.materials:
        if not mat.name.startswith("AtomicMat_") or getattr(mat, "node_tree", None) is None:
            continue
        key = str(mat.get("atomic_mat_key", mat.name.replace("AtomicMat_", "")))
        col = FLAT_SEM_LINEAR_RGB.get(key, (0.45, 0.45, 0.48))
        nt = mat.node_tree
        out = next((n for n in nt.nodes if n.type == "OUTPUT_MATERIAL"), None)
        if out is None:
            continue
        surf_in = out.inputs[0]
        for lnk in list(surf_in.links):
            saved.append((nt, lnk.from_socket, surf_in))
            nt.links.remove(lnk)
        emit = nt.nodes.new("ShaderNodeEmission")
        emit.inputs["Color"].default_value = (*col, 1.0)
        emit.inputs["Strength"].default_value = 1.0
        nt.links.new(emit.outputs["Emission"], surf_in)
        temp_nodes.append((nt, emit))
    return saved, temp_nodes


def _restore_flat_materials(saved, temp_nodes):
    for nt, emit in temp_nodes:
        nt.nodes.remove(emit)
    for nt, fs, ts in saved:
        nt.links.new(fs, ts)


def render_locked_ortho_views(
    out_dir: str,
    views: Sequence[str] = ("front", "side", "top", "iso"),
    include_albedo: bool = True,
    use_freestyle: bool = False,
    resolution: int = 600,
    iso_res: int = 600,
    use_cycles_for_iso: bool = False,
    use_cycles_all: bool = False,
    cycles_samples: int = 32,
    iso_cam_override: Optional[dict] = None,
    light_cfg: Optional[dict] = None,
) -> dict:
    """Render locked orthographic views + lighting-invariant flat semantic albedo passes."""
    os.makedirs(out_dir, exist_ok=True)
    ensure_studio_lights(**(light_cfg or {}))
    scene = bpy.context.scene

    # Save previous scene settings
    prev = {
        "cam": scene.camera,
        "rx": scene.render.resolution_x,
        "ry": scene.render.resolution_y,
        "pct": scene.render.resolution_percentage,
        "trans": scene.render.film_transparent,
        "fp": scene.render.filepath,
        "fs": scene.render.use_freestyle,
        "lt": scene.render.line_thickness,
        "vt": scene.view_settings.view_transform,
        "look": scene.view_settings.look,
        "eng": scene.render.engine,
    }

    cam_data = bpy.data.cameras.new("_TempAtomicOrthoCam")
    cam_data.type = "ORTHO"
    cam_data.ortho_scale = 5.0
    cam_data.clip_start = 0.1
    cam_data.clip_end = 100.0
    cam_obj = bpy.data.objects.new("_TempAtomicOrthoCam", cam_data)
    scene.collection.objects.link(cam_obj)

    scene.camera = cam_obj
    scene.render.resolution_x = resolution
    scene.render.resolution_y = resolution
    scene.render.resolution_percentage = 100
    scene.render.film_transparent = True
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGBA"
    scene.render.use_freestyle = use_freestyle
    scene.render.line_thickness = 0.65
    if hasattr(scene, "eevee") and hasattr(scene.eevee, "taa_render_samples"):
        scene.eevee.taa_render_samples = 24

    z_center = 154.0 / 120.0
    iso_default = {"loc": (4.75, -5.85, 5.25), "look_at": (0.0, 0.02, 1.10), "ortho_scale": 5.05}
    if iso_cam_override:
        iso_default.update(iso_cam_override)

    view_specs = {
        "front": {"loc": (0.0, -8.0, z_center), "rot": (math.radians(90.0), 0.0, 0.0), "ortho_scale": 5.0},
        "side":  {"loc": (8.0, 0.0, z_center), "rot": (math.radians(90.0), 0.0, math.radians(90.0)), "ortho_scale": 5.0},
        "top":   {"loc": (0.0, 0.0, 8.0), "rot": (0.0, 0.0, math.radians(90.0)), "ortho_scale": 5.0},
        "iso":   iso_default,
    }

    parts = list_atomic_parts()
    saved_hide = {p.name: p.hide_render for p in parts}
    rendered = {}

    def _apply_view_visibility(vname: str):
        for p in parts:
            hlist = [s.strip() for s in str(p.get("atomic_hide_views", "")).split(",") if s.strip()]
            p.hide_render = (vname in hlist)

    try:
        # 1. Shaded views
        for vname in views:
            if vname not in view_specs:
                continue
            spec = view_specs[vname]
            _apply_view_visibility(vname)
            cam_data.ortho_scale = spec["ortho_scale"]
            cam_obj.location = Vector(spec["loc"])
            if "look_at" in spec:
                direction = Vector(spec["look_at"]) - cam_obj.location
                cam_obj.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()
            else:
                cam_obj.rotation_euler = Euler(spec["rot"], "XYZ")

            if use_cycles_all or (vname == "iso" and use_cycles_for_iso):
                enable_cycles_gpu(scene, samples=cycles_samples)
                res_use = iso_res if vname == "iso" else resolution
                scene.render.resolution_x = res_use
                scene.render.resolution_y = res_use
            else:
                scene.render.engine = "BLENDER_EEVEE"
                scene.render.resolution_x = resolution
                scene.render.resolution_y = resolution

            bpy.context.view_layer.update()
            out_p = os.path.join(out_dir, f"render_{vname}.png")
            scene.render.filepath = out_p
            bpy.ops.render.render(write_still=True)
            rendered[f"render_{vname}"] = out_p

        # 2. Unlit canonical flat semantic-albedo passes
        if include_albedo:
            scene.render.engine = "BLENDER_EEVEE"
            scene.render.resolution_x = resolution
            scene.render.resolution_y = resolution
            scene.render.use_freestyle = False
            scene.view_settings.view_transform = "Standard"
            scene.view_settings.look = "None"
            if hasattr(scene, "eevee") and hasattr(scene.eevee, "taa_render_samples"):
                scene.eevee.taa_render_samples = 8

            saved_links, temp_emit = _swap_to_flat_semantic_materials()
            try:
                for vname in ("front", "side", "top"):
                    if vname not in views:
                        continue
                    spec = view_specs[vname]
                    _apply_view_visibility(vname)
                    cam_data.ortho_scale = spec["ortho_scale"]
                    cam_obj.location = Vector(spec["loc"])
                    cam_obj.rotation_euler = Euler(spec["rot"], "XYZ")
                    bpy.context.view_layer.update()
                    out_p = os.path.join(out_dir, f"albedo_{vname}.png")
                    scene.render.filepath = out_p
                    bpy.ops.render.render(write_still=True)
                    rendered[f"albedo_{vname}"] = out_p
            finally:
                _restore_flat_materials(saved_links, temp_emit)
    finally:
        for p in parts:
            p.hide_render = saved_hide.get(p.name, False)
        scene.camera = prev["cam"]
        scene.render.resolution_x = prev["rx"]
        scene.render.resolution_y = prev["ry"]
        scene.render.resolution_percentage = prev["pct"]
        scene.render.film_transparent = prev["trans"]
        scene.render.filepath = prev["fp"]
        scene.render.use_freestyle = prev["fs"]
        scene.render.line_thickness = prev["lt"]
        scene.view_settings.view_transform = prev["vt"]
        scene.view_settings.look = prev["look"]
        scene.render.engine = prev["eng"]
        bpy.data.objects.remove(cam_obj, do_unlink=True)
        bpy.data.cameras.remove(cam_data, do_unlink=True)

    return {"ok": True, "rendered": rendered}
