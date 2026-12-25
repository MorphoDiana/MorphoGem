"""MorphoGem 3-Stage Blender Look-Dev, Multi-View Projection & Orthographic Audit Renderer.

Runs inside Blender (4.2+ / 5.2+):
  - Stage 1 (`clay`)     : Neutral AO+Bevel Clay material override + 4/6-view orthographic transparent render
  - Stage 2 (`coloring`) : Compact UV_LookDev (margin=0.002) + 3D Z-Buffer multi-view delighted albedo projection
                           (`T_Albedo_<part>.png`) + flat/delighted orthographic render + FBX export
  - Stage 3 (`material`) : Stylized PBR + Dual-Scale Colored AO (Micro 0.09m x Macro 0.48m) + cavity roughness lift
                           + Blender 5.2 Studio 3-Band Dome & Compositor Bloom (`scene.compositing_node_group`)
                           + studio orthographic render + packed FBX/GLB export

CLI Usage (inside Blender):
  blender --background --factory-startup --disable-autoexec --python-exit-code 1 \
    --python atomic_blender_mcp/lookdev_pipeline.py -- \
    --mode render_stage --fbx part.fbx --stage clay --views front,left,right,back,top,bottom --out_dir ./out
"""

from __future__ import annotations

import argparse
import json
import math
import os
import sys
from pathlib import Path
from typing import Dict, List, Optional, Sequence, Tuple

import numpy as np

try:
    import bpy
    from mathutils import Euler, Vector
    from mathutils.bvhtree import BVHTree
except ImportError:  # Allow pure-Python tests to inspect ORTHO_VIEW_DIRS & UV projection outside Blender
    bpy = None  # type: ignore[assignment]
    Euler = None  # type: ignore[assignment]
    Vector = None  # type: ignore[assignment]
    BVHTree = None  # type: ignore[assignment]


# MorphoGem Orthographic 6-View Camera Directions (Blender Z-up, object front facing -Y):
#   left  = anatomical left  (+X looking -X -> object front -Y faces screen LEFT  <--)
#   right = anatomical right (-X looking +X -> object front -Y faces screen RIGHT -->)
#   side  = character-right profile alias matching `right` (front -Y faces screen RIGHT -->)
ORTHO_VIEW_DIRS: Dict[str, Tuple[Tuple[float, float, float], Tuple[float, float, float]]] = {
    # view_name: (unit_offset_dir_from_center, euler_xyz_deg)
    "front":  ((0.0, -1.0, 0.0), (90.0, 0.0, 0.0)),
    "back":   ((0.0,  1.0, 0.0), (90.0, 0.0, 180.0)),
    "left":   (( 1.0, 0.0, 0.0), (90.0, 0.0, 90.0)),
    "right":  ((-1.0, 0.0, 0.0), (90.0, 0.0, -90.0)),
    "side":   ((-1.0, 0.0, 0.0), (90.0, 0.0, -90.0)),
    "top":    ((0.0, 0.0,  1.0), (0.0, 0.0, 0.0)),
    "bottom": ((0.0, 0.0, -1.0), (180.0, 0.0, 0.0)),
}


def project_norm_coords_to_view_uv(nx: float, ny: float, nz: float, vname: str) -> Tuple[float, float]:
    """Map normalized world bbox coords `(nx, ny, nz)` in `[0, 1]^3` to 2D view `(fu, fv)` (`0=left/top .. 1=right/bottom`).

    Matches MorphoGem's Blender Z-up (`front=-Y`, `back=+Y`, anatomical `left=+X`, anatomical `right=-X`, `up=+Z`)
    orthographic 6-view camera conventions:
      - `front`        : `-X -> +X` left-to-right, `+Z` up
      - `back`         : `+X -> -X` left-to-right, `+Z` up
      - `left`         : front `-Y` (`ny=0`) on screen LEFT (`fu=0`, `<--`), back `+Y` (`ny=1`) on screen RIGHT (`fu=1`)
      - `right`/`side` : back `+Y` (`ny=1`) on screen LEFT (`fu=0`), front `-Y` (`ny=0`) on screen RIGHT (`fu=1`, `-->`)
      - `top`          : `-X -> +X` left-to-right, back `+Y` (`ny=1`) on screen TOP (`fv=0`), front `-Y` (`ny=0`) on BOTTOM (`fv=1`)
      - `bottom`       : `-X -> +X` left-to-right, front `-Y` (`ny=0`) on screen TOP (`fv=0`), back `+Y` (`ny=1`) on BOTTOM (`fv=1`)
    """
    if vname == "front":
        return nx, 1.0 - nz
    if vname == "back":
        return 1.0 - nx, 1.0 - nz
    if vname == "left":
        return ny, 1.0 - nz
    if vname in ("right", "side"):
        return 1.0 - ny, 1.0 - nz
    if vname == "top":
        return nx, 1.0 - ny
    if vname == "bottom":
        return nx, ny
    return nx, 1.0 - nz


def _enable_fast_render_engine(scene: bpy.types.Scene, samples: int = 24, prefer_cycles: bool = False) -> str:
    if prefer_cycles:
        scene.render.engine = "CYCLES"
        scene.cycles.samples = max(12, int(samples))
        scene.cycles.use_adaptive_sampling = True
        scene.cycles.adaptive_threshold = 0.03
        scene.cycles.use_denoising = True
        scene.cycles.max_bounces = 6
        scene.cycles.diffuse_bounces = 3
        scene.cycles.glossy_bounces = 3
        scene.cycles.device = "CPU"
        try:
            prefs = bpy.context.preferences.addons["cycles"].preferences
            for dev_type in ("OPTIX", "CUDA"):
                try:
                    prefs.compute_device_type = dev_type
                    prefs.get_devices()
                    if any(d.type == dev_type for d in prefs.devices):
                        for d in prefs.devices:
                            d.use = (d.type == dev_type)
                        scene.cycles.device = "GPU"
                        return f"CYCLES_{dev_type}"
                except Exception:
                    continue
        except Exception:
            pass
        return "CYCLES_CPU"

    # Prefer EEVEE Next / EEVEE for fast interactive scoring passes when available
    for eng in ("BLENDER_EEVEE_NEXT", "BLENDER_EEVEE", "CYCLES"):
        try:
            scene.render.engine = eng
            if hasattr(scene, "eevee") and hasattr(scene.eevee, "taa_render_samples"):
                scene.eevee.taa_render_samples = max(16, int(samples))
            return eng
        except Exception:
            continue
    return scene.render.engine


def compute_meshes_world_bounds(mesh_objs: Sequence[bpy.types.Object]) -> Tuple[Vector, Vector, Vector, float]:
    """Return `(vmin, vmax, center, max_dim)` across all given mesh objects."""
    xs, ys, zs = [], [], []
    deps = bpy.context.evaluated_depsgraph_get()
    for obj in mesh_objs:
        if obj.type != "MESH":
            continue
        ev = obj.evaluated_get(deps)
        mw = ev.matrix_world
        for corner in ev.bound_box:
            wc = mw @ Vector(corner)
            xs.append(wc.x)
            ys.append(wc.y)
            zs.append(wc.z)
    if not xs:
        return Vector((-0.5, -0.5, 0.0)), Vector((0.5, 0.5, 1.0)), Vector((0.0, 0.0, 0.5)), 1.0
    vmin = Vector((min(xs), min(ys), min(zs)))
    vmax = Vector((max(xs), max(ys), max(zs)))
    center = (vmin + vmax) * 0.5
    dims = vmax - vmin
    max_dim = max(0.05, dims.x, dims.y, dims.z)
    return vmin, vmax, center, max_dim


def build_clay_override_material(name: str = "MorphoGem_ClayAuditMat") -> bpy.types.Material:
    """Neutral gray Clay material with Ambient Occlusion cavity & Bevel softening (zero color bias!)."""
    mat = bpy.data.materials.get(name) or bpy.data.materials.new(name)
    mat.use_nodes = True
    nt = mat.node_tree
    nt.nodes.clear()

    out = nt.nodes.new("ShaderNodeOutputMaterial")
    out.location = (540, 0)
    bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    bsdf.location = (220, 0)
    bsdf.inputs["Roughness"].default_value = 0.52
    bsdf.inputs["Metallic"].default_value = 0.0
    if "Specular IOR Level" in bsdf.inputs:
        bsdf.inputs["Specular IOR Level"].default_value = 0.45

    ao = nt.nodes.new("ShaderNodeAmbientOcclusion")
    ao.samples = 16
    ao.inputs["Distance"].default_value = 0.22
    ao.location = (-360, 120)

    mix_col = nt.nodes.new("ShaderNodeMix")
    mix_col.data_type = "RGBA"
    mix_col.blend_type = "MIX"
    mix_col.clamp_factor = True
    mix_col.location = (-60, 120)
    mix_col.inputs[6].default_value = (0.12, 0.13, 0.16, 1.0)
    mix_col.inputs[7].default_value = (0.54, 0.55, 0.58, 1.0)

    nt.links.new(ao.outputs["AO"], mix_col.inputs["Factor"])
    nt.links.new(mix_col.outputs[2], bsdf.inputs["Base Color"])

    try:
        bevel = nt.nodes.new("ShaderNodeBevel")
        bevel.samples = 4
        bevel.inputs["Radius"].default_value = 0.004
        bevel.location = (-60, -140)
        nt.links.new(bevel.outputs["Normal"], bsdf.inputs["Normal"])
    except Exception:
        pass

    nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])
    return mat


def setup_blender52_studio_lighting_and_compositor(
    scene: bpy.types.Scene,
    center: Vector,
    max_dim: float,
    stage: str = "material",
    *, agent_snapshot: bool = False,
) -> None:
    """Configure clean studio lighting, 3-band reflection dome, and Blender 5.2 compositor Bloom."""
    for obj in list(bpy.data.objects):
        if obj.type == "LIGHT" and obj.name.startswith("MG_StageLight_"):
            bpy.data.objects.remove(obj, do_unlink=True)

    # Color management
    try:
        scene.view_settings.view_transform = "Standard" if stage == "coloring" else "AgX"
        scene.view_settings.look = "None" if stage == "coloring" else "AgX - Medium High Contrast"
    except Exception:
        scene.view_settings.view_transform = "Standard"
        scene.view_settings.look = "None"
    scene.view_settings.exposure = 0.0 if stage in ("coloring", "clay") else 0.08
    scene.view_settings.gamma = 1.0

    # World 3-band reflection dome (camera ray stays transparent via film_transparent=True)
    if scene.world is None:
        scene.world = bpy.data.worlds.new("MG_StudioWorld")
    scene.world.use_nodes = True
    wnt = scene.world.node_tree
    wnt.nodes.clear()
    w_out = wnt.nodes.new("ShaderNodeOutputWorld")
    w_bg = wnt.nodes.new("ShaderNodeBackground")

    if stage == "coloring":
        w_bg.inputs[0].default_value = (1.0, 1.0, 1.0, 1.0)
        w_bg.inputs[1].default_value = 1.05
        wnt.links.new(w_bg.outputs["Background"], w_out.inputs["Surface"])
    else:
        w_tc = wnt.nodes.new("ShaderNodeTexCoord")
        w_sep = wnt.nodes.new("ShaderNodeSeparateXYZ")
        w_ramp = wnt.nodes.new("ShaderNodeValToRGB")
        w_ramp.color_ramp.elements[0].position = 0.0
        w_ramp.color_ramp.elements[0].color = (0.48, 0.48, 0.54, 1.0)
        e_mid = w_ramp.color_ramp.elements.new(0.46)
        e_mid.color = (0.32, 0.33, 0.40, 1.0)
        w_ramp.color_ramp.elements[1].position = 0.78
        w_ramp.color_ramp.elements[1].color = (0.72, 0.75, 0.88, 1.0)
        e_top = w_ramp.color_ramp.elements.new(0.95)
        e_top.color = (1.45, 1.44, 1.52, 1.0)
        wnt.links.new(w_tc.outputs["Generated"], w_sep.inputs["Vector"])
        wnt.links.new(w_sep.outputs["Z"], w_ramp.inputs["Fac"])
        wnt.links.new(w_ramp.outputs["Color"], w_bg.inputs[0])
        w_bg.inputs[1].default_value = 0.52 if stage == "material" else 0.32
        wnt.links.new(w_bg.outputs["Background"], w_out.inputs["Surface"])

    # Studio 3-point softbox rig scaled proportionally to part bounds
    dist = max(2.2, max_dim * 2.6)
    e_scale = (dist / 3.0) ** 2
    if stage != "coloring":
        key_e, fill_e, rim_e = (195.0, 80.0, 115.0) if stage == "clay" else (260.0, 110.0, 145.0)
        rig = [
            ("MG_StageLight_Key",  Vector((0.70, -1.00, 0.95)), key_e * e_scale, (1.0, 0.98, 0.95), dist * 0.55),
            ("MG_StageLight_Fill", Vector((-0.95, -0.55, 0.45)), fill_e * e_scale, (0.86, 0.91, 1.0), dist * 0.75),
            ("MG_StageLight_Rim",  Vector((-0.35,  1.05, 0.80)), rim_e * e_scale, (0.94, 0.94, 1.0), dist * 0.60),
        ]
        if agent_snapshot and stage == 'material':
            # Projected sRGB paint already carries some shading. Avoid washing
            # out the palette with a second full-strength frontal key + fill.
            rig = [
                ('MG_StageLight_Key', Vector((-.74, -1, 1.3)), 175 * e_scale, (1, .95, .90), dist * .37),
                ('MG_StageLight_Fill', Vector((1, -.25, .32)), 42 * e_scale, (.79, .86, 1), dist * .55),
                ('MG_StageLight_Rim', Vector((.5, 1, 1.2)), 85 * e_scale, (.86, .92, 1), dist * .40),
            ]
        for lname, dvec, energy, col, lsize in rig:
            ld = bpy.data.lights.new(lname, type="AREA")
            ld.energy = float(energy)
            ld.size = float(lsize)
            ld.color = col
            ld.shape = "DISK"
            lo = bpy.data.objects.new(lname, ld)
            scene.collection.objects.link(lo)
            lo.location = center + dvec.normalized() * dist
            lo.rotation_euler = (center - lo.location).to_track_quat("-Z", "Y").to_euler()

    # Blender 5.2+ Compositor Bloom (strictly using `scene.compositing_node_group` + `NodeGroupOutput`)
    if stage == "material" and hasattr(scene, "compositing_node_group"):
        try:
            ng = bpy.data.node_groups.get("MG_LookDev_Comp") or bpy.data.node_groups.new(
                "MG_LookDev_Comp", "CompositorNodeTree"
            )
            ng.nodes.clear()
            has_out = any(
                item.item_type == "SOCKET" and item.in_out == "OUTPUT" for item in ng.interface.items_tree
            )
            if not has_out:
                ng.interface.new_socket("Image", in_out="OUTPUT", socket_type="NodeSocketColor")
            scene.compositing_node_group = ng
            rl = ng.nodes.new("CompositorNodeRLayers")
            gl = ng.nodes.new("CompositorNodeGlare")
            go = ng.nodes.new("NodeGroupOutput")
            for sname, sval in (
                ("Type", "Bloom"),
                ("Quality", "High"),
                ("Threshold", 1.2),
                ("Strength", 0.22),
                ("Size", 0.62),
            ):
                if sname in gl.inputs:
                    try:
                        gl.inputs[sname].default_value = sval
                    except Exception:
                        pass
            ng.links.new(rl.outputs["Image"], gl.inputs["Image"])
            ng.links.new(gl.outputs["Image"], go.inputs[0])
        except Exception:
            pass


def _agent_base_image(mat):
    # A normal/roughness texture can precede the albedo in an imported FBX.
    for node in mat.node_tree.nodes:
        if node.type == 'BSDF_PRINCIPLED':
            base = node.inputs['Base Color']
            if base.is_linked and base.links[0].from_node.type == 'TEX_IMAGE':
                return base.links[0].from_node.image
    return None


def apply_dual_scale_stylized_pbr(
    mesh_objs: Sequence[bpy.types.Object],
    micro_ao_dist: float = 0.09,
    macro_ao_dist: float = 0.48,
    cavity_rough_lift: float = 0.22,
    metallic_default: float = 0.35,
    roughness_default: float = 0.36,
    *, agent_snapshot: bool = False,
) -> int:
    """Upgrade mesh materials in-place with Dual-Scale Colored AO (Micro 0.09m x Macro 0.48m)
    and cavity roughness lift while preserving existing Base Color image textures!
    """
    upgraded = 0
    seen = set()
    for obj in mesh_objs:
        if obj.type != "MESH":
            continue
        if not obj.data.materials:
            m = bpy.data.materials.new(f"MG_StylizedPBR_{obj.name}")
            obj.data.materials.append(m)
        for slot in obj.material_slots:
            mat = slot.material
            if not mat or mat in seen:
                continue
            seen.add(mat)
            mat.use_nodes = True
            nt = mat.node_tree

            # Extract any existing Base Color texture or color value before rebuilding cleanly
            existing_img = None
            existing_col = (0.58, 0.58, 0.62, 1.0)
            existing_metal = metallic_default
            existing_rough = roughness_default
            for n in nt.nodes:
                if n.type == "TEX_IMAGE" and n.image is not None and existing_img is None:
                    existing_img = n.image
                if n.type == "BSDF_PRINCIPLED":
                    try:
                        existing_col = tuple(n.inputs["Base Color"].default_value)
                        existing_metal = float(n.inputs["Metallic"].default_value)
                        existing_rough = float(n.inputs["Roughness"].default_value)
                    except Exception:
                        pass

            source = None
            if agent_snapshot:
                # Decorate the active FBX shader in place. Rebuilding from only
                # its albedo loses emission, alpha, normals and PBR maps.
                out = nt.get_output_node('ALL')
                surface = out.inputs['Surface'] if out else None
                bsdf = surface.links[0].from_node if surface and surface.is_linked else None
                if not bsdf or bsdf.type != 'BSDF_PRINCIPLED':
                    continue
                base = bsdf.inputs['Base Color']
                source = base.links[0].from_socket if base.is_linked else None
                if source and source.node.get('mg_lookdev_ao'):
                    continue
                existing_img = None
                existing_col = tuple(base.default_value)
                existing_rough = bsdf.inputs['Roughness'].default_value
            else:
                nt.nodes.clear()
                out = nt.nodes.new("ShaderNodeOutputMaterial")
                out.location = (760, 0)
                bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
                bsdf.location = (440, 0)
                bsdf.inputs["Metallic"].default_value = existing_metal
                if "Coat Weight" in bsdf.inputs:
                    bsdf.inputs["Coat Weight"].default_value = 0.16
                    bsdf.inputs["Coat Roughness"].default_value = 0.18
                nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])

            # Dual-Scale AO: tight micro crevices (0.09m) x broad macro occlusion (0.48m)
            ao_mi = nt.nodes.new("ShaderNodeAmbientOcclusion")
            ao_mi.samples = 16
            ao_mi.inputs["Distance"].default_value = float(micro_ao_dist)
            ao_mi.location = (-720, 260)

            ao_ma = nt.nodes.new("ShaderNodeAmbientOcclusion")
            ao_ma.samples = 16
            ao_ma.inputs["Distance"].default_value = float(macro_ao_dist)
            ao_ma.location = (-720, 40)

            ao_mul = nt.nodes.new("ShaderNodeMath")
            ao_mul.operation = "MULTIPLY"
            ao_mul.location = (-460, 160)
            nt.links.new(ao_mi.outputs["AO"], ao_mul.inputs[0])
            nt.links.new(ao_ma.outputs["AO"], ao_mul.inputs[1])

            ao_ramp = nt.nodes.new("ShaderNodeValToRGB")
            ao_ramp.location = (-260, 160)
            ao_ramp.color_ramp.elements[0].position = 0.18
            ao_ramp.color_ramp.elements[0].color = (0.38, 0.34, 0.46, 1.0)  # Stylized cool-violet colored AO shadow
            ao_ramp.color_ramp.elements[1].position = 0.88
            ao_ramp.color_ramp.elements[1].color = (1.0, 1.0, 1.0, 1.0)
            nt.links.new(ao_mul.outputs["Value"], ao_ramp.inputs["Fac"])

            # Multiply Dual-Scale Colored AO onto Albedo (Texture or BaseColor)
            mix_albedo = nt.nodes.new("ShaderNodeMix")
            mix_albedo.data_type = "RGBA"
            mix_albedo.blend_type = "MULTIPLY"
            mix_albedo.inputs["Factor"].default_value = 0.72
            mix_albedo.location = (120, 180)
            if agent_snapshot:
                mix_albedo['mg_lookdev_ao'] = True
            if source is not None:
                nt.links.new(source, mix_albedo.inputs[6])
            elif existing_img is not None:
                tex = nt.nodes.new("ShaderNodeTexImage")
                tex.image = existing_img
                tex.location = (-260, 380)
                nt.links.new(tex.outputs["Color"], mix_albedo.inputs[6])
            else:
                mix_albedo.inputs[6].default_value = existing_col
            nt.links.new(ao_ramp.outputs["Color"], mix_albedo.inputs[7])
            nt.links.new(mix_albedo.outputs[2], bsdf.inputs["Base Color"])

            # Cavity roughness lift (crevices get matte while exposed bevels gleam)
            inv_ao = nt.nodes.new("ShaderNodeMath")
            inv_ao.operation = "SUBTRACT"
            inv_ao.inputs[0].default_value = 1.0
            inv_ao.location = (-260, -120)
            nt.links.new(ao_mul.outputs["Value"], inv_ao.inputs[1])

            r_lift = nt.nodes.new("ShaderNodeMath")
            r_lift.operation = "MULTIPLY_ADD"
            r_lift.inputs[1].default_value = float(cavity_rough_lift)
            r_lift.inputs[2].default_value = float(existing_rough)
            r_lift.use_clamp = True
            r_lift.location = (80, -120)
            nt.links.new(inv_ao.outputs["Value"], r_lift.inputs[0])
            rough = bsdf.inputs['Roughness']
            if rough.is_linked:
                nt.links.new(rough.links[0].from_socket, r_lift.inputs[2])
            nt.links.new(r_lift.outputs["Value"], rough)

            # Subtle Bevel normal softening
            try:
                bevel = nt.nodes.new("ShaderNodeBevel")
                bevel.samples = 4
                bevel.inputs["Radius"].default_value = 0.003
                bevel.location = (120, -280)
                normal = bsdf.inputs['Normal']
                if normal.is_linked:
                    nt.links.new(normal.links[0].from_socket, bevel.inputs['Normal'])
                nt.links.new(bevel.outputs["Normal"], normal)
            except Exception:
                pass
            upgraded += 1
    return upgraded


def ensure_compact_uv_lookdev(mesh_objs: Sequence[bpy.types.Object], island_margin: float = 0.001) -> None:
    """Create compact `UV_LookDev` Smart UV map (`angle_limit=58 deg`, `island_margin=0.002`)."""
    bpy.ops.object.select_all(action="DESELECT")
    for obj in mesh_objs:
        if obj.type != "MESH" or len(obj.data.polygons) == 0:
            continue
        uv_layer = obj.data.uv_layers.get("UV_LookDev") or obj.data.uv_layers.new(name="UV_LookDev")
        obj.data.uv_layers.active = uv_layer
        uv_layer.active_render = True
        obj.select_set(True)
        bpy.context.view_layer.objects.active = obj
        try:
            bpy.ops.object.mode_set(mode="EDIT")
            bpy.ops.mesh.select_all(action="SELECT")
            bpy.ops.uv.smart_project(
                angle_limit=math.radians(58.0),
                island_margin=float(island_margin),
                scale_to_bounds=True,
            )
            bpy.ops.object.mode_set(mode="OBJECT")
        except Exception:
            try:
                bpy.ops.object.mode_set(mode="OBJECT")
            except Exception:
                pass
        obj.select_set(False)


def _load_rgba_u8(vpath: str) -> np.ndarray:
    """Load top-down uint8 RGBA through Blender."""
    img = bpy.data.images.load(os.path.abspath(vpath), check_existing=False)
    try:
        w, h = int(img.size[0]), int(img.size[1])
        ch = int(img.channels) if getattr(img, "channels", 4) else 4
        buf = np.empty(w * h * ch, dtype=np.float32)
        img.pixels.foreach_get(buf)
        arr = buf.reshape((h, w, ch))
        if ch < 4:
            rgba = np.ones((h, w, 4), dtype=np.float32)
            rgba[:, :, :ch] = arr
        else:
            rgba = arr[:, :, :4]
        # Blender stores bottom-to-top; flip vertically to match top-to-bottom image coordinates
        rgba = rgba[::-1]
        return np.clip(np.rint(rgba * 255.0), 0, 255).astype(np.uint8)
    finally:
        try:
            bpy.data.images.remove(img, do_unlink=True)
        except Exception:
            pass


def _rasterize_poly_mask(local_pts: Sequence[Tuple[int, int]], bw: int, bh: int) -> np.ndarray:
    """Rasterize a convex polygon into a boolean mask."""
    mask = np.zeros((bh, bw), dtype=bool)
    if len(local_pts) < 3:
        return mask
    gy, gx = np.mgrid[0:bh, 0:bw]
    gx_f = gx.astype(np.float32)
    gy_f = gy.astype(np.float32)
    x0, y0 = float(local_pts[0][0]), float(local_pts[0][1])
    for i in range(1, len(local_pts) - 1):
        x1, y1 = float(local_pts[i][0]), float(local_pts[i][1])
        x2, y2 = float(local_pts[i + 1][0]), float(local_pts[i + 1][1])
        e0 = (x1 - x0) * (gy_f - y0) - (y1 - y0) * (gx_f - x0)
        e1 = (x2 - x1) * (gy_f - y1) - (y2 - y1) * (gx_f - x1)
        e2 = (x0 - x2) * (gy_f - y2) - (y0 - y2) * (gx_f - x2)
        inside = ((e0 >= -0.5) & (e1 >= -0.5) & (e2 >= -0.5)) | ((e0 <= 0.5) & (e1 <= 0.5) & (e2 <= 0.5))
        mask |= inside
    if not np.any(mask):
        for px, py in local_pts:
            if 0 <= px < bw and 0 <= py < bh:
                mask[py, px] = True
    return mask


def _save_rgb_u8(u8_rgb: np.ndarray, out_png_path: str) -> None:
    """Save top-down uint8 RGB through Blender."""
    abs_out = os.path.abspath(out_png_path)
    os.makedirs(os.path.dirname(abs_out), exist_ok=True)
    h, w = int(u8_rgb.shape[0]), int(u8_rgb.shape[1])
    rgba_f = np.ones((h, w, 4), dtype=np.float32)
    rgba_f[:, :, :3] = u8_rgb[::-1].astype(np.float32) / 255.0
    img = bpy.data.images.new("_MG_TmpAlbedoSave", width=w, height=h, alpha=False)
    try:
        img.pixels.foreach_set(rgba_f.ravel())
        img.filepath_raw = abs_out
        img.file_format = "PNG"
        img.save()
    finally:
        try:
            bpy.data.images.remove(img, do_unlink=True)
        except Exception:
            pass


def project_multiview_albedo_texture(
    mesh_objs: Sequence[bpy.types.Object],
    ref_view_paths: Dict[str, str],
    out_png_path: str,
    tex_size: int = 1024,
    *, stats: Optional[dict] = None,
) -> Optional[str]:
    """Stage 2 Coloring: Project upstream multi-view RGBA blueprints onto `UV_LookDev` via 3D Z-buffer
    visibility raycasting (`BVHTree`) + directional normal weighting to synthesize `T_Albedo_<part>.png`.
    """
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    try:
        from agent_coloring import _prepare_projection_rgba
    finally:
        sys.path.pop(0)
    loaded_views = {}
    for vname, vpath in ref_view_paths.items():
        if isinstance(vpath, dict):
            vpath = vpath.get("path")
        if vname not in ORTHO_VIEW_DIRS or not vpath or not os.path.isfile(vpath):
            continue
        arr = _prepare_projection_rgba(_load_rgba_u8(vpath))
        alpha = arr[:, :, 3] > 28
        ys, xs = np.where(alpha)
        if len(xs) < 16:
            continue
        loaded_views[vname] = {
            "rgb": arr[:, :, :3].astype(np.float32) / 255.0,
            "alpha": arr[:, :, 3] >= 200,
            "bbox": (int(xs.min()), int(ys.min()), int(xs.max()), int(ys.max())),
            "h": arr.shape[0],
            "w": arr.shape[1],
        }
    if not loaded_views:
        return None

    ensure_compact_uv_lookdev(mesh_objs)
    vmin, vmax, center, max_dim = compute_meshes_world_bounds(mesh_objs)
    dims = vmax - vmin

    # Build combined world-space BVH for self-occlusion checks
    deps = bpy.context.evaluated_depsgraph_get()
    all_verts = []
    all_tris = []
    v_off = 0
    for obj in mesh_objs:
        if obj.type != "MESH":
            continue
        ev = obj.evaluated_get(deps)
        me = ev.to_mesh()
        me.calc_loop_triangles()
        mw = ev.matrix_world
        for v in me.vertices:
            all_verts.append(mw @ v.co)
        for lt in me.loop_triangles:
            all_tris.append((lt.vertices[0] + v_off, lt.vertices[1] + v_off, lt.vertices[2] + v_off))
        v_off += len(me.vertices)
        ev.to_mesh_clear()

    bvh = BVHTree.FromPolygons(all_verts, all_tris) if all_tris else None

    # Sample per-polygon world center & normal and paint onto UV canvas
    tex_acc = np.zeros((tex_size, tex_size, 3), dtype=np.float32)
    tex_wt = np.zeros((tex_size, tex_size), dtype=np.float32)
    covered = np.zeros_like(tex_wt, dtype=bool)

    def _project_point_to_view_uv(pt: Vector, vname: str) -> Tuple[float, float]:
        # Map object bounding box proportionally to reference foreground bbox
        dx = max(1e-4, dims.x)
        dy = max(1e-4, dims.y)
        dz = max(1e-4, dims.z)
        nx = (pt.x - vmin.x) / dx
        ny = (pt.y - vmin.y) / dy
        nz = (pt.z - vmin.z) / dz
        return project_norm_coords_to_view_uv(nx, ny, nz, vname)

    for obj in mesh_objs:
        if obj.type != "MESH":
            continue
        me = obj.data
        uv_layer = me.uv_layers.get("UV_LookDev") or me.uv_layers.active
        if uv_layer is None:
            continue
        mw = obj.matrix_world
        n_mat = mw.to_3x3().inverted_safe().transposed()

        for poly in me.polygons:
            wc = mw @ poly.center
            wn = (n_mat @ poly.normal).normalized()
            col_sum = np.zeros(3, dtype=np.float32)
            w_sum = 0.0

            for vname, vdata in loaded_views.items():
                cam_dir = Vector(ORTHO_VIEW_DIRS[vname][0]).normalized()
                ndot = float(wn.dot(cam_dir))
                if ndot <= 0.12:
                    continue
                if bvh is not None:
                    origin = wc + wn * 0.0025
                    hit_loc, _, _, hit_dist = bvh.ray_cast(origin, cam_dir, max_dim * 4.0)
                    if hit_loc is not None and hit_dist > 0.003:
                        continue
                fu, fv = _project_point_to_view_uv(wc, vname)
                x0, y0, x1, y1 = vdata["bbox"]
                px = int(round(x0 + max(0.0, min(1.0, fu)) * max(1, x1 - x0)))
                py = int(round(y0 + max(0.0, min(1.0, fv)) * max(1, y1 - y0)))
                px = max(0, min(vdata["w"] - 1, px))
                py = max(0, min(vdata["h"] - 1, py))
                if not vdata["alpha"][py, px]:
                    continue
                wt = ndot ** 2.2
                col_sum += vdata["rgb"][py, px] * wt
                w_sum += wt

            uv_pts = []
            for li in poly.loop_indices:
                uv = uv_layer.data[li].uv
                ux = int(round(max(0.0, min(1.0, uv.x)) * (tex_size - 1)))
                uy = int(round((1.0 - max(0.0, min(1.0, uv.y))) * (tex_size - 1)))
                uv_pts.append((ux, uy))
            if len(uv_pts) >= 3:
                xs_p = [pt[0] for pt in uv_pts]
                ys_p = [pt[1] for pt in uv_pts]
                bx0, bx1 = max(0, min(xs_p)), min(tex_size - 1, max(xs_p))
                by0, by1 = max(0, min(ys_p)), min(tex_size - 1, max(ys_p))
                bw, bh = bx1 - bx0 + 1, by1 - by0 + 1
                if bw <= 0 or bh <= 0:
                    continue
                if bw == 1 and bh == 1:
                    covered[by0, bx0] = True
                    if w_sum > 1e-5:
                        tex_acc[by0, bx0] += col_sum / w_sum
                        tex_wt[by0, bx0] += 1.0
                else:
                    local_pts = [(pt[0] - bx0, pt[1] - by0) for pt in uv_pts]
                    sel = _rasterize_poly_mask(local_pts, bw, bh)
                    region = np.s_[by0:by1 + 1, bx0:bx1 + 1]
                    covered[region][sel] = True
                    if w_sum > 1e-5:
                        tex_acc[region][sel] += col_sum / w_sum
                        tex_wt[region][sel] += 1.0

    # Dilate painted islands slightly to prevent UV seam bleeding (pure NumPy, zero cv2 dependency in Blender Python)
    valid = tex_wt > 0
    if stats is not None:
        painted, count = int(valid.sum()), int(covered.sum())
        stats.update(projected_texels=painted, covered_texels=count,
                     valid_coverage_pct=100. * painted / max(1, count),
                     atlas_coverage_pct=100. * painted / valid.size)
    rgb_out = np.zeros((tex_size, tex_size, 3), dtype=np.float32)
    if np.any(valid):
        rgb_out[valid] = tex_acc[valid] / tex_wt[valid, None]
        mean_fg = rgb_out[valid].mean(axis=0)
        rgb_out[~valid] = mean_fg
        # 6-pass neighbor-averaged seam padding
        u8 = np.clip(rgb_out * 255.0, 0, 255).astype(np.uint8)
        v_mask = valid.copy()
        for _ in range(6):
            pad_rgb = np.pad(u8, ((1, 1), (1, 1), (0, 0)), mode="edge")
            pad_v = np.pad(v_mask, ((1, 1), (1, 1)), mode="constant", constant_values=False)
            acc_sum = np.zeros((tex_size, tex_size, 3), dtype=np.int32)
            acc_cnt = np.zeros((tex_size, tex_size), dtype=np.int32)
            for dy_k in (-1, 0, 1):
                for dx_k in (-1, 0, 1):
                    if dy_k == 0 and dx_k == 0:
                        continue
                    nv_s = pad_v[1 + dy_k:1 + dy_k + tex_size, 1 + dx_k:1 + dx_k + tex_size]
                    acc_sum += pad_rgb[1 + dy_k:1 + dy_k + tex_size, 1 + dx_k:1 + dx_k + tex_size] * nv_s[:, :, None]
                    acc_cnt += nv_s
            fill = (~v_mask) & (acc_cnt > 0)
            if not np.any(fill):
                break
            u8[fill] = (acc_sum[fill] // acc_cnt[fill, None]).astype(np.uint8)
            v_mask[fill] = True
    else:
        u8 = np.full((tex_size, tex_size, 3), 186, dtype=np.uint8)

    os.makedirs(os.path.dirname(os.path.abspath(out_png_path)), exist_ok=True)
    _save_rgb_u8(u8, out_png_path)

    # Bind texture cleanly to all target meshes
    img = bpy.data.images.load(os.path.abspath(out_png_path), check_existing=True)
    mat = bpy.data.materials.get("MG_ProjectedAlbedo") or bpy.data.materials.new("MG_ProjectedAlbedo")
    mat.use_nodes = True
    nt = mat.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    bsdf.inputs["Roughness"].default_value = 0.55
    bsdf.inputs["Metallic"].default_value = 0.05
    tex = nt.nodes.new("ShaderNodeTexImage")
    tex.image = img
    nt.links.new(tex.outputs["Color"], bsdf.inputs["Base Color"])
    nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])

    for obj in mesh_objs:
        if obj.type != "MESH":
            continue
        obj.data.materials.clear()
        obj.data.materials.append(mat)
    return os.path.abspath(out_png_path)


def _build_flat_albedo_override_material(src_mat: Optional[bpy.types.Material], idx: int,
                                         *, agent_snapshot: bool = False) -> bpy.types.Material:
    """Temporary unlit Emission(1.0) material preserving Base Color texture or RGB for `coloring` audit renders."""
    tmp = bpy.data.materials.new(f"_MG_FlatAlbedoTmp_{idx}")
    tmp.use_nodes = True
    nt = tmp.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    emi = nt.nodes.new("ShaderNodeEmission")
    emi.inputs["Strength"].default_value = 1.0
    nt.links.new(emi.outputs["Emission"], out.inputs["Surface"])

    tex_img = None
    base_col = (0.72, 0.72, 0.75, 1.0)
    if src_mat is not None and src_mat.use_nodes and src_mat.node_tree is not None:
        for n in src_mat.node_tree.nodes:
            if n.type == "TEX_IMAGE" and getattr(n, "image", None) is not None and tex_img is None:
                tex_img = n.image
            elif n.type == "BSDF_PRINCIPLED":
                try:
                    base_col = tuple(n.inputs["Base Color"].default_value)
                except Exception:
                    pass
        if agent_snapshot:
            tex_img = _agent_base_image(src_mat)
    elif src_mat is not None:
        base_col = tuple(src_mat.diffuse_color)

    if tex_img is not None:
        tex = nt.nodes.new("ShaderNodeTexImage")
        tex.image = tex_img
        nt.links.new(tex.outputs["Color"], emi.inputs["Color"])
    else:
        emi.inputs["Color"].default_value = base_col
    return tmp


def render_orthographic_stage_views(
    mesh_objs: Sequence[bpy.types.Object],
    out_dir: str,
    stage: str = "clay",
    views: Sequence[str] = ("front", "left", "right", "back"),
    resolution: int = 512,
    samples: int = 24,
    *, agent_snapshot: bool = False,
) -> Dict[str, str]:
    """Render stage-accurate orthographic transparent PNGs (`render_<view>.png`) for scoring."""
    os.makedirs(out_dir, exist_ok=True)
    scene = bpy.context.scene
    eff_samples = max(32, int(samples)) if stage == "clay" else samples
    _enable_fast_render_engine(scene, samples=eff_samples, prefer_cycles=(stage == "material"))

    vmin, vmax, center, max_dim = compute_meshes_world_bounds(mesh_objs)
    setup_blender52_studio_lighting_and_compositor(scene, center, max_dim, stage=stage, agent_snapshot=agent_snapshot)

    # Save & apply stage-specific temporary material overrides in-place per slot (preserves polygon material_index!)
    saved_slot_mats = []
    temp_created_mats = []
    if stage == "clay":
        clay_mat = build_clay_override_material()
        for obj in mesh_objs:
            if obj.type != "MESH":
                continue
            had_slots = len(obj.material_slots) > 0
            orig_mats = [s.material for s in obj.material_slots]
            saved_slot_mats.append((obj, had_slots, orig_mats))
            if had_slots:
                for slot in obj.material_slots:
                    slot.material = clay_mat
            else:
                obj.data.materials.append(clay_mat)
    elif stage == "coloring":
        flat_cache: Dict[Optional[bpy.types.Material], bpy.types.Material] = {}
        for obj in mesh_objs:
            if obj.type != "MESH":
                continue
            had_slots = len(obj.material_slots) > 0
            orig_mats = [s.material for s in obj.material_slots]
            saved_slot_mats.append((obj, had_slots, orig_mats))
            if had_slots:
                for slot in obj.material_slots:
                    sm = slot.material
                    if sm not in flat_cache:
                        fm = _build_flat_albedo_override_material(sm, len(temp_created_mats), agent_snapshot=agent_snapshot)
                        flat_cache[sm] = fm
                        temp_created_mats.append(fm)
                    slot.material = flat_cache[sm]
            else:
                if None not in flat_cache:
                    fm = _build_flat_albedo_override_material(None, len(temp_created_mats))
                    flat_cache[None] = fm
                    temp_created_mats.append(fm)
                obj.data.materials.append(flat_cache[None])

    cam_data = bpy.data.cameras.new("_MG_AuditOrthoCam")
    cam_data.type = "ORTHO"
    cam_data.ortho_scale = max(0.1, max_dim * 1.18)
    cam_data.clip_start = 0.01
    cam_data.clip_end = max(100.0, max_dim * 40.0)
    cam_obj = bpy.data.objects.new("_MG_AuditOrthoCam", cam_data)
    scene.collection.objects.link(cam_obj)

    prev_cam = scene.camera
    scene.camera = cam_obj
    scene.render.resolution_x = int(resolution)
    scene.render.resolution_y = int(resolution)
    scene.render.resolution_percentage = 100
    scene.render.film_transparent = True
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGBA"

    cam_dist = max(2.0, max_dim * 3.5)
    rendered: Dict[str, str] = {}
    try:
        for vname in views:
            if vname in ("iso", "iso_back", "underside"):
                # Observation only: never use this camera as a UV projection basis.
                direction = Vector({"iso": (1.0, -1.6, 0.9),
                                    "iso_back": (-1.0, 1.6, 0.85),
                                    "underside": (1.0, -1.45, -0.85)}[vname]).normalized()
                cam_obj.location = center + direction * cam_dist
                cam_obj.rotation_euler = (-direction).to_track_quat('-Z', 'Y').to_euler()
                cam_data.ortho_scale = max(0.1, max_dim * 1.8)
            elif vname in ORTHO_VIEW_DIRS:
                off_dir, rot_deg = ORTHO_VIEW_DIRS[vname]
                cam_obj.location = center + Vector(off_dir) * cam_dist
                cam_obj.rotation_euler = Euler([math.radians(a) for a in rot_deg], "XYZ")
                cam_data.ortho_scale = max(0.1, max_dim * 1.18)
            else:
                continue
            out_png = os.path.abspath(os.path.join(out_dir, f"render_{vname}.png"))
            scene.render.filepath = out_png
            bpy.ops.render.render(write_still=True)
            rendered[vname] = out_png
    finally:
        scene.camera = prev_cam
        bpy.data.objects.remove(cam_obj, do_unlink=True)
        bpy.data.cameras.remove(cam_data, do_unlink=True)
        for obj, had_slots, orig_mats in saved_slot_mats:
            if had_slots:
                for s_idx, orig_m in enumerate(orig_mats):
                    if s_idx < len(obj.material_slots):
                        obj.material_slots[s_idx].material = orig_m
            else:
                obj.data.materials.clear()
        for tm in temp_created_mats:
            try:
                bpy.data.materials.remove(tm, do_unlink=True)
            except Exception:
                pass
    return rendered


def _cli_main() -> None:
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    ap = argparse.ArgumentParser()
    ap.add_argument("--mode", choices=["render_stage", "apply_coloring", "apply_material"], required=True)
    ap.add_argument("--fbx", default="")
    ap.add_argument("--blend", default="")
    ap.add_argument("--stage", default="clay", choices=["clay", "coloring", "material"])
    ap.add_argument("--views", default="front,left,right,back")
    ap.add_argument("--ref_views_json", default="")
    ap.add_argument("--out_dir", required=True)
    ap.add_argument("--out_fbx", default="")
    ap.add_argument("--agent_snapshot", action="store_true")
    ap.add_argument('--agent_parts', default='')
    ap.add_argument("--resolution", type=int, default=512)
    ap.add_argument("--samples", type=int, default=24)
    ap.add_argument("--tex_size", type=int, default=1024)
    args = ap.parse_args(argv)

    os.makedirs(args.out_dir, exist_ok=True)
    if args.blend and os.path.isfile(args.blend):
        bpy.ops.wm.open_mainfile(filepath=os.path.abspath(args.blend))
    else:
        bpy.ops.object.select_all(action="SELECT")
        bpy.ops.object.delete(use_global=False)
        if args.fbx and os.path.isfile(args.fbx):
            bpy.ops.import_scene.fbx(filepath=os.path.abspath(args.fbx), use_image_search=True, use_anim=False)

    meshes = [o for o in bpy.data.objects if o.type == "MESH"]
    if not meshes:
        raise RuntimeError("No MESH objects loaded for lookdev_pipeline.")

    view_list = [v.strip() for v in args.views.split(",") if v.strip()]
    result: dict = {"ok": True, "mode": args.mode, "stage": args.stage}

    if args.mode == "apply_coloring":
        ref_map = json.loads(Path(args.ref_views_json).read_text(encoding="utf-8")) if args.ref_views_json else {}
        tex_out = os.path.join(args.out_dir, "T_Albedo_projected.png")
        if args.agent_snapshot:
            # Blender -P does not add this script's directory to sys.path.
            sys.path.insert(0, str(Path(__file__).resolve().parent))
            try:
                from agent_coloring import project_atlas
            finally:
                sys.path.pop(0)
            targets = json.loads(args.agent_parts) if args.agent_parts else None
            shared_out = tex_out
            if targets is not None:
                # Distinct basename from any atlas still bound to untouched components.
                from uuid import uuid4
                tex_out = os.path.join(args.out_dir, 'T_Albedo_patch_' + uuid4().hex[:12] + '.png')
            result["projection"] = project_atlas(meshes, ref_map, tex_out, args.tex_size,
                                                 ORTHO_VIEW_DIRS, project_norm_coords_to_view_uv,
                                                 _load_rgba_u8, _save_rgb_u8, targets=targets,
                                                 shared_output=shared_out)
            if result["projection"]["shared_atlas"]:
                tex_out = shared_out
            result["albedo_texture"] = os.path.abspath(tex_out)
        else:
            result["projection"] = {}
            result["albedo_texture"] = project_multiview_albedo_texture(
                meshes, ref_map, tex_out, tex_size=args.tex_size, stats=result["projection"])
        (Path(args.out_dir) / "coloring_coverage.json").write_text(
            json.dumps(result["projection"], indent=2, ensure_ascii=False), encoding="utf-8")
        if args.out_fbx:
            bpy.ops.export_scene.fbx(filepath=os.path.abspath(args.out_fbx), use_selection=False, path_mode="COPY", embed_textures=False)
            result["out_fbx"] = os.path.abspath(args.out_fbx)
        result["rendered_views"] = render_orthographic_stage_views(
            meshes, args.out_dir, stage="coloring", views=view_list, resolution=args.resolution, samples=args.samples,
            agent_snapshot=args.agent_snapshot
        )
    elif args.mode == "apply_material":
        # FBX cannot encode AO/Bevel nodes. Export the authored channels before
        # wrapping them, rather than trying to undo a shader graph afterwards.
        if args.agent_snapshot and args.out_fbx:
            bpy.ops.export_scene.fbx(filepath=os.path.abspath(args.out_fbx), use_selection=False,
                                     object_types={'MESH', 'ARMATURE', 'EMPTY'}, path_mode='COPY', embed_textures=False)
            result['out_fbx'] = os.path.abspath(args.out_fbx)
        result["upgraded_materials"] = apply_dual_scale_stylized_pbr(meshes, agent_snapshot=args.agent_snapshot)
        if args.out_fbx and not args.agent_snapshot:
            bpy.ops.export_scene.fbx(filepath=os.path.abspath(args.out_fbx), use_selection=False, path_mode="COPY", embed_textures=False)
            result["out_fbx"] = os.path.abspath(args.out_fbx)
        result["rendered_views"] = render_orthographic_stage_views(
            meshes, args.out_dir, stage="material", views=view_list, resolution=args.resolution, samples=args.samples,
            agent_snapshot=args.agent_snapshot
        )
    else:
        result["rendered_views"] = render_orthographic_stage_views(
            meshes, args.out_dir, stage=args.stage, views=view_list, resolution=args.resolution, samples=args.samples,
            agent_snapshot=args.agent_snapshot
        )

    if args.agent_snapshot and args.mode in ("apply_coloring", "apply_material"):
        # Preserve the full procedural shader in the editable snapshot. FBX only
        # understands a directly connected texture, not Blender's AO mix graph.
        bpy.ops.file.pack_all()
        bpy.ops.wm.save_as_mainfile(filepath=os.path.abspath(os.path.join(args.out_dir, 'model.blend')))

    out_manifest = os.path.join(args.out_dir, "blender_render_manifest.json")
    Path(out_manifest).write_text(json.dumps(result, indent=2, ensure_ascii=False), encoding="utf-8")
    print("LOOKDEV_PIPELINE_OK " + out_manifest)


if __name__ == "__main__":
    _cli_main()
