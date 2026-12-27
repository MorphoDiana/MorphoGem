"""MorphoGem 3-Stage Blender Look-Dev, Multi-View Projection & Orthographic Audit Renderer.

Runs inside Blender (4.2+ / 5.2+):
  - Stage 1 (`clay`)     : Neutral AO+Bevel Clay material override + 4/6-view orthographic transparent render
  - Stage 2 (`coloring`) : Compact UV_LookDev + 3D Z-Buffer multi-view delighted albedo projection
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
import tempfile
from pathlib import Path
from typing import Callable, Dict, List, Optional, Sequence, Tuple

import numpy as np

if __package__:
    from . import agent_coloring, pbr_map_generator
else:
    # Blender -P does not add the script's directory to sys.path.
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    try:
        import agent_coloring
        import pbr_map_generator
    finally:
        sys.path.pop(0)

# Keep the Agent callbacks and the standard projector on the same top-down image convention.
_load_rgba_u8 = pbr_map_generator.load_image_rgba_u8
_save_rgb_u8 = pbr_map_generator.save_rgb_u8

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


def _enable_nodes(datablock) -> None:
    """Safely enable shader/world node trees across Blender 4.x and 5.2+ without DeprecationWarning."""
    if datablock is None or bpy is None:
        return
    if getattr(bpy.app, "version", (5, 0, 0)) < (5, 0, 0) and hasattr(datablock, "use_nodes"):
        datablock.use_nodes = True


def _enable_fast_render_engine(scene: bpy.types.Scene, samples: int = 24, prefer_cycles: bool = False,
                               *, agent_snapshot: bool = False) -> str:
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
            # Each Windows Agent job has a fresh LOCALAPPDATA. OptiX recompiles
            # the AO/bevel ray-tracing kernel there, even for concurrent parts.
            # Prefer Cycles' bundled CUDA kernels without sharing sandbox state.
            backends = ("CUDA", "OPTIX") if agent_snapshot and sys.platform == "win32" else ("OPTIX", "CUDA")
            for dev_type in backends:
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
    _enable_nodes(mat)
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
        elif agent_snapshot and obj.type == "LIGHT" and obj.name in scene.objects:
            # An imported FBX may carry a default 1000 W point light. The
            # review and its editable snapshot must use just the studio rig.
            obj.hide_render = True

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
    _enable_nodes(scene.world)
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
        if agent_snapshot and stage == "material":
            # A neutral dome supplies indirect fill on the underside without
            # adding a second tint to the projected sRGB atlas.
            for stop in w_ramp.color_ramp.elements:
                level = 0.78 + 0.18 * stop.position
                stop.color = (level, level, level, 1.0)
            w_bg.inputs[1].default_value = 0.63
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
            # Keep falloff small across flat panels. A high front-left key
            # separates the top, front and side without a baked-in tint.
            dist = max(2.2, max_dim * 13.)
            e_scale = (dist / 3.) ** 2
            rig = [
                ('MG_StageLight_Key', Vector((-.57, -1, 1.12)), 70 * e_scale, (1, .98, .96), dist * .50),
                ('MG_StageLight_Fill', Vector((1, -.10, -.70)), 18 * e_scale, (.96, .98, 1), dist * .60),
                ('MG_StageLight_Rim', Vector((-.17, 1, .95)), 35 * e_scale, (.95, .96, 1), dist * .40),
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
            if base.is_linked and base.links[0].from_node.get('mg_lookdev_ao'):
                base = base.links[0].from_node.inputs[6]
            if base.is_linked and base.links[0].from_node.type == 'TEX_IMAGE':
                return base.links[0].from_node.image
    return None


def _load_image_safe(path: str, colorspace: str = "sRGB") -> Optional[bpy.types.Image]:
    if not path or not os.path.isfile(path):
        return None
    img = bpy.data.images.load(os.path.abspath(path), check_existing=True)
    try:
        if hasattr(img, "colorspace_settings"):
            img.colorspace_settings.name = colorspace
    except Exception:
        pass
    return img


def _synthesize_material_maps(image, mat_name, maps_out_dir, enable_emissive):
    out_dir = maps_out_dir or tempfile.mkdtemp(prefix="mg_pbr_maps_")
    prefix = "".join(c if c.isalnum() or c in "_-" else "_" for c in mat_name)[:48] or "material"
    src = bpy.path.abspath(image.filepath) if image.filepath else ""
    if image.packed_file or image.is_dirty or not os.path.isfile(src):
        # The editable snapshot can have a packed atlas with no corresponding file on disk.
        w, h = image.size
        if not w or not h:
            return {}
        rgba = np.empty((h, w, 4), dtype=np.float32)
        image.pixels.foreach_get(rgba.ravel())
        rgb = np.clip(np.rint(rgba[::-1, :, :3] * 255.0), 0, 255).astype(np.uint8)
        src = _save_rgb_u8(rgb, os.path.join(out_dir, f"T_Albedo_{prefix}.png"))
    return pbr_map_generator.synthesize_pbr_maps_from_albedo(
        src, out_dir, prefix=prefix, enable_emissive=enable_emissive,
    )


def apply_dual_scale_stylized_pbr(
    mesh_objs: Sequence[bpy.types.Object],
    micro_ao_dist: float = 0.09,
    macro_ao_dist: float = 0.48,
    cavity_rough_lift: float = 0.22,
    metallic_default: float = 0.35,
    roughness_default: float = 0.36,
    pbr_maps: Optional[Dict[str, str]] = None,
    auto_synthesize_maps: bool = False,
    maps_out_dir: Optional[str] = None,
    enable_emissive: bool = True,
    emission_strength: float = 2.8,
    bump_strength: float = 0.035,
    out_generated_maps: Optional[List[Dict[str, object]]] = None,
    *, agent_snapshot: bool = False,
    before_ao: Optional[Callable[[], None]] = None,
    material_settings: Optional[Dict[str, float]] = None,
) -> int:
    """Bind optional semantic PBR maps, then decorate with dual-scale AO, bevel and bump.

    `before_ao` can export FBX while its supported texture channels are still directly linked.
    Agent snapshots retain the authored shader and only opt into synthesis on request.
    """
    sockets = {"roughness": "Roughness", "specular": "Specular IOR Level", "metallic": "Metallic"}
    if material_settings is not None:
        if not (agent_snapshot and isinstance(material_settings, dict) and material_settings and
                all(k in sockets and type(v) in (int, float) and 0 <= v <= 1
                    for k, v in material_settings.items())):
            raise ValueError("Invalid material settings")
    shaders = []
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
            _enable_nodes(mat)
            nt = mat.node_tree

            if agent_snapshot:
                # Never rebuild Agent shaders: FBX may carry authored normals, alpha and emission.
                out = nt.get_output_node('ALL')
                surface = out.inputs['Surface'] if out else None
                bsdf = surface.links[0].from_node if surface and surface.is_linked else None
                if not bsdf or bsdf.type != 'BSDF_PRINCIPLED':
                    continue
                base = bsdf.inputs['Base Color']
                source = base.links[0].from_node if base.is_linked else None
                if source and source.get('mg_lookdev_ao'):
                    continue
                for name, value in (material_settings or {}).items():
                    socket = bsdf.inputs.get(sockets[name])
                    if socket is not None and not socket.is_linked:
                        socket.default_value = float(value)
                existing_img = source.image if source and source.type == 'TEX_IMAGE' else None
            else:
                existing_img = _agent_base_image(mat)
                old = next((n for n in nt.nodes if n.type == 'BSDF_PRINCIPLED'), None)
                if old is None and existing_img is None:
                    existing_img = next((n.image for n in nt.nodes if n.type == 'TEX_IMAGE' and n.image), None)
                existing_col = tuple(old.inputs['Base Color'].default_value) if old else (0.58, 0.58, 0.62, 1.0)
                existing_metal = old.inputs['Metallic'].default_value if old else metallic_default
                existing_rough = old.inputs['Roughness'].default_value if old else roughness_default
                nt.nodes.clear()
                out = nt.nodes.new("ShaderNodeOutputMaterial")
                out.location = (760, 0)
                bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
                bsdf.location = (440, 0)
                bsdf.inputs["Base Color"].default_value = existing_col
                bsdf.inputs["Metallic"].default_value = existing_metal
                bsdf.inputs["Roughness"].default_value = existing_rough
                if "Coat Weight" in bsdf.inputs:
                    bsdf.inputs["Coat Weight"].default_value = 0.16
                    bsdf.inputs["Coat Roughness"].default_value = 0.18
                nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])
                if existing_img is not None:
                    tex = nt.nodes.new("ShaderNodeTexImage")
                    tex.image = existing_img
                    tex.location = (-260, 380)
                    nt.links.new(tex.outputs["Color"], bsdf.inputs["Base Color"])

            resolved_maps = pbr_maps or {}
            if not resolved_maps and auto_synthesize_maps and existing_img is not None:
                resolved_maps = _synthesize_material_maps(existing_img, mat.name, maps_out_dir, enable_emissive)
                if resolved_maps and out_generated_maps is not None:
                    out_generated_maps.append(resolved_maps)

            for key, socket, space, y in (
                ('metallic', 'Metallic', 'Non-Color', -20),
                ('roughness', 'Roughness', 'Non-Color', -320),
                ('emissive', 'Emission Color', 'sRGB', -680),
            ):
                if not resolved_maps.get(key) or socket not in bsdf.inputs or bsdf.inputs[socket].is_linked:
                    continue
                if key == 'emissive':
                    strength = bsdf.inputs.get('Emission Strength')
                    if not enable_emissive or (agent_snapshot and strength and
                                               (strength.is_linked or strength.default_value > 0)):
                        continue
                image = _load_image_safe(str(resolved_maps[key]), colorspace=space)
                if image is None:
                    continue
                tex = nt.nodes.new('ShaderNodeTexImage')
                tex.image = image
                tex.location = (-260, y)
                nt.links.new(tex.outputs['Color'], bsdf.inputs[socket])
                if key == 'emissive' and strength:
                    strength.default_value = float(emission_strength)
            shaders.append((nt, bsdf, resolved_maps))

    if before_ao is not None:
        before_ao()

    for nt, bsdf, resolved_maps in shaders:
        _decorate_pbr_shader(nt, bsdf, resolved_maps, micro_ao_dist, macro_ao_dist, cavity_rough_lift, bump_strength)
    return len(shaders)


def _decorate_pbr_shader(nt, bsdf, resolved_maps, micro_ao_dist, macro_ao_dist, cavity_rough_lift, bump_strength):

    # Tight micro crevices (0.09m) x broad macro occlusion (0.48m).
    ao_mul = nt.nodes.new("ShaderNodeMath")
    ao_mul.operation = "MULTIPLY"
    ao_mul.location = (-460, 160)
    for index, distance in enumerate((micro_ao_dist, macro_ao_dist)):
        ao = nt.nodes.new("ShaderNodeAmbientOcclusion")
        ao.samples = 16
        ao.inputs["Distance"].default_value = float(distance)
        ao.location = (-720, 260 - 220 * index)
        nt.links.new(ao.outputs["AO"], ao_mul.inputs[index])

    ao_ramp = nt.nodes.new("ShaderNodeValToRGB")
    ao_ramp.location = (-260, 160)
    ao_ramp.color_ramp.elements[0].position = 0.18
    ao_ramp.color_ramp.elements[0].color = (0.38, 0.34, 0.46, 1.0)
    ao_ramp.color_ramp.elements[1].position = 0.88
    ao_ramp.color_ramp.elements[1].color = (1.0, 1.0, 1.0, 1.0)
    nt.links.new(ao_mul.outputs["Value"], ao_ramp.inputs["Fac"])

    base = bsdf.inputs["Base Color"]
    mix_albedo = nt.nodes.new("ShaderNodeMix")
    mix_albedo.data_type = "RGBA"
    mix_albedo.blend_type = "MULTIPLY"
    mix_albedo.inputs["Factor"].default_value = 0.72
    mix_albedo.location = (120, 180)
    mix_albedo['mg_lookdev_ao'] = True
    if base.is_linked:
        nt.links.new(base.links[0].from_socket, mix_albedo.inputs[6])
    else:
        mix_albedo.inputs[6].default_value = base.default_value
    nt.links.new(ao_ramp.outputs["Color"], mix_albedo.inputs[7])
    nt.links.new(mix_albedo.outputs[2], base)

    # Lift the authored or synthesized roughness rather than replacing it.
    inv_ao = nt.nodes.new("ShaderNodeMath")
    inv_ao.operation = "SUBTRACT"
    inv_ao.inputs[0].default_value = 1.0
    inv_ao.location = (-260, -160)
    nt.links.new(ao_mul.outputs["Value"], inv_ao.inputs[1])
    rough = bsdf.inputs["Roughness"]
    r_lift = nt.nodes.new("ShaderNodeMath")
    r_lift.operation = "MULTIPLY_ADD"
    r_lift.inputs[1].default_value = float(cavity_rough_lift)
    r_lift.inputs[2].default_value = rough.default_value
    r_lift.use_clamp = True
    r_lift.location = (80, -160)
    nt.links.new(inv_ao.outputs["Value"], r_lift.inputs[0])
    if rough.is_linked:
        nt.links.new(rough.links[0].from_socket, r_lift.inputs[2])
    nt.links.new(r_lift.outputs["Value"], rough)

    # Authored normal -> optional Bevel -> optional semantic Bump -> Principled.
    normal = bsdf.inputs['Normal']
    normal_source = normal.links[0].from_socket if normal.is_linked else None
    try:
        bevel = nt.nodes.new("ShaderNodeBevel")
        bevel.samples = 4
        bevel.inputs["Radius"].default_value = 0.003
        bevel.location = (-60, -460)
        if normal_source is not None:
            nt.links.new(normal_source, bevel.inputs['Normal'])
        normal_source = bevel.outputs["Normal"]
    except RuntimeError:
        pass
    bmp_img = _load_image_safe(str(resolved_maps.get("bump") or ""), colorspace="Non-Color")
    if bmp_img is not None and float(bump_strength) > 0.0:
        tex_bmp = nt.nodes.new("ShaderNodeTexImage")
        tex_bmp.image = bmp_img
        tex_bmp.location = (-260, -560)
        bump_node = nt.nodes.new("ShaderNodeBump")
        bump_node.inputs["Strength"].default_value = float(bump_strength)
        bump_node.inputs["Distance"].default_value = 0.004
        bump_node.location = (180, -520)
        nt.links.new(tex_bmp.outputs["Color"], bump_node.inputs["Height"])
        if normal_source is not None:
            nt.links.new(normal_source, bump_node.inputs["Normal"])
        normal_source = bump_node.outputs["Normal"]
    if normal_source is not None:
        nt.links.new(normal_source, normal)


def ensure_compact_uv_lookdev(mesh_objs: Sequence[bpy.types.Object], island_margin: float = 0.001) -> None:
    """Create compact `UV_LookDev` Smart UV map (`angle_limit=58 deg`, `island_margin=0.001`)."""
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


def _prepare_outline_safe_view_numpy(rgb_01: np.ndarray, alpha: np.ndarray, expand_steps: int = 8) -> Tuple[np.ndarray, np.ndarray]:
    """Strip outer 1px anti-aliased dark ink border (when hi-res) while keeping thin features,
    then expand interior foreground colors outward via pure NumPy 3x3 dilation (zero cv2 dependency).
    """
    h, w = alpha.shape
    if min(h, w) >= 384:
        pad_a = np.pad(alpha, ((1, 1), (1, 1)), mode="constant", constant_values=False)
        eroded = np.ones((h, w), dtype=bool)
        for dy in (0, 1, 2):
            for dx in (0, 1, 2):
                eroded &= pad_a[dy : dy + h, dx : dx + w]
        # Protect thin lines/antennas that erosion would completely eliminate
        pad_e2 = np.pad(eroded, ((2, 2), (2, 2)), mode="constant", constant_values=False)
        near_eroded = np.zeros((h, w), dtype=bool)
        for dy in range(5):
            for dx in range(5):
                near_eroded |= pad_e2[dy : dy + h, dx : dx + w]
        safe_fg = eroded | (alpha & (~near_eroded))
        if int(safe_fg.sum()) < max(16, int(alpha.sum() * 0.25)):
            safe_fg = alpha
    else:
        safe_fg = alpha

    rgb_work = np.where(safe_fg[:, :, None], rgb_01, 0.0).astype(np.float32)
    conf = np.where(safe_fg, 1.0, 0.0).astype(np.float32)
    cur_mask = safe_fg.copy()

    for step in range(1, max(1, expand_steps) + 1):
        pad_c = np.pad(rgb_work, ((1, 1), (1, 1), (0, 0)), mode="constant", constant_values=0.0)
        pad_m = np.pad(cur_mask, ((1, 1), (1, 1)), mode="constant", constant_values=False)
        acc_rgb = np.zeros((h, w, 3), dtype=np.float32)
        acc_cnt = np.zeros((h, w), dtype=np.float32)
        for dy in (0, 1, 2):
            for dx in (0, 1, 2):
                if dy == 1 and dx == 1:
                    continue
                m_s = pad_m[dy : dy + h, dx : dx + w]
                acc_rgb += pad_c[dy : dy + h, dx : dx + w] * m_s[:, :, None]
                acc_cnt += m_s
        fill = (~cur_mask) & (acc_cnt > 0)
        if not np.any(fill):
            break
        rgb_work[fill] = acc_rgb[fill] / acc_cnt[fill, None]
        # Stripped foreground rim stays strong (0.88), outer bleed falls off smoothly
        ring_w = np.float32(0.74 ** step)
        conf[fill] = np.where(alpha[fill], np.float32(0.88), ring_w)
        cur_mask |= fill

    return rgb_work, conf


def _is_pt_visible(bvh: Optional[BVHTree], pt: Vector, fn: Vector, cam_dir: Vector, max_dim: float) -> bool:
    if bvh is None:
        return True
    origin = pt + fn * 0.0025
    hit_loc, _, _, hit_dist = bvh.ray_cast(origin, cam_dir, max_dim * 4.0)
    return not (hit_loc is not None and hit_dist > 0.003)


def _sample_view_bilinear(
    pts_w: np.ndarray,
    vname: str,
    vmin_np: np.ndarray,
    dims_np: np.ndarray,
    vdata: dict,
) -> Tuple[np.ndarray, np.ndarray]:
    nx = (pts_w[:, 0] - vmin_np[0]) / max(1e-4, float(dims_np[0]))
    ny = (pts_w[:, 1] - vmin_np[1]) / max(1e-4, float(dims_np[1]))
    nz = (pts_w[:, 2] - vmin_np[2]) / max(1e-4, float(dims_np[2]))
    fu, fv = project_norm_coords_to_view_uv(nx, ny, nz, vname)

    x0, y0, x1, y1 = vdata["bbox"]
    bw = max(1, x1 - x0)
    bh = max(1, y1 - y0)
    w_img, h_img = int(vdata["w"]), int(vdata["h"])
    fx = np.clip(x0 + np.clip(fu, 0.0, 1.0) * bw, 0.0, float(w_img - 1))
    fy = np.clip(y0 + np.clip(fv, 0.0, 1.0) * bh, 0.0, float(h_img - 1))

    ix0 = np.floor(fx).astype(np.int32)
    iy0 = np.floor(fy).astype(np.int32)
    ix1 = np.minimum(w_img - 1, ix0 + 1)
    iy1 = np.minimum(h_img - 1, iy0 + 1)
    tx = (fx - ix0).astype(np.float32)
    ty = (fy - iy0).astype(np.float32)

    w00 = (1.0 - tx) * (1.0 - ty)
    w10 = tx * (1.0 - ty)
    w01 = (1.0 - tx) * ty
    w11 = tx * ty

    rgb = vdata["rgb_exp"]
    conf = vdata["conf"]
    c_out = (
        rgb[iy0, ix0] * w00[:, None]
        + rgb[iy0, ix1] * w10[:, None]
        + rgb[iy1, ix0] * w01[:, None]
        + rgb[iy1, ix1] * w11[:, None]
    )
    k_out = (
        conf[iy0, ix0] * w00
        + conf[iy0, ix1] * w10
        + conf[iy1, ix0] * w01
        + conf[iy1, ix1] * w11
    )
    return c_out, k_out


def project_multiview_albedo_texture(
    mesh_objs: Sequence[bpy.types.Object],
    ref_view_paths: Dict[str, str],
    out_png_path: str,
    tex_size: int = 1024,
    *, stats: Optional[dict] = None,
) -> Optional[str]:
    """Stage 2 Coloring: Per-texel barycentric multi-view Z-buffer projection onto `UV_LookDev`
    with pure-NumPy + `bpy.data.images` (zero PIL/cv2 dependency inside Blender Python).
    """
    loaded_views = {}
    for vname, entry in ref_view_paths.items():
        if not isinstance(entry, dict):
            entry = {"path": entry}
        vpath = entry.get("path")
        if vname not in ORTHO_VIEW_DIRS or not vpath or not os.path.isfile(vpath):
            continue
        weight = float(entry.get("weight", 1.0))
        if not math.isfinite(weight) or weight <= 0.0:
            continue
        arr = agent_coloring._prepare_projection_rgba(_load_rgba_u8(vpath))
        alpha = arr[:, :, 3] > 28
        ys, xs = np.where(alpha)
        if len(xs) < 16:
            continue
        rgb_01 = arr[:, :, :3].astype(np.float32) / 255.0
        # Keep the original foreground framing, but do not sample the translucent studio fringe.
        opaque = arr[:, :, 3] >= 200
        rgb_exp, conf = _prepare_outline_safe_view_numpy(rgb_01, opaque if opaque.any() else alpha, expand_steps=8)
        loaded_views[vname] = {
            "rgb_exp": rgb_exp,
            "conf": conf,
            "weight": weight,
            "bbox": (int(xs.min()), int(ys.min()), int(xs.max()), int(ys.max())),
            "h": arr.shape[0],
            "w": arr.shape[1],
        }
    if not loaded_views:
        return None

    ensure_compact_uv_lookdev(mesh_objs)
    vmin, vmax, _, max_dim = compute_meshes_world_bounds(mesh_objs)
    dims = vmax - vmin
    vmin_np = np.array([vmin.x, vmin.y, vmin.z], dtype=np.float32)
    dims_np = np.array([max(1e-4, dims.x), max(1e-4, dims.y), max(1e-4, dims.z)], dtype=np.float32)

    # Build combined world-space BVH for self-occlusion checks
    deps = bpy.context.evaluated_depsgraph_get()
    all_verts = []
    all_tris = []
    v_off = 0
    for obj in mesh_objs:
        if obj.type != "MESH":
            continue
        ev = obj.evaluated_get(deps)
        me_ev = ev.to_mesh()
        me_ev.calc_loop_triangles()
        mw = ev.matrix_world
        for v in me_ev.vertices:
            all_verts.append(mw @ v.co)
        for lt in me_ev.loop_triangles:
            all_tris.append((lt.vertices[0] + v_off, lt.vertices[1] + v_off, lt.vertices[2] + v_off))
        v_off += len(me_ev.vertices)
        ev.to_mesh_clear()

    bvh = BVHTree.FromPolygons(all_verts, all_tris) if all_tris else None

    tex_acc = np.zeros((tex_size, tex_size, 3), dtype=np.float32)
    tex_wt = np.zeros((tex_size, tex_size), dtype=np.float32)
    tri_mask = np.zeros_like(tex_wt, dtype=bool)
    view_dirs = {vn: Vector(ORTHO_VIEW_DIRS[vn][0]).normalized() for vn in loaded_views}
    uv_scale = float(tex_size - 1)

    for obj in mesh_objs:
        if obj.type != "MESH":
            continue
        me = obj.data
        uv_layer = me.uv_layers.get("UV_LookDev") or me.uv_layers.active
        if uv_layer is None:
            continue
        me.calc_loop_triangles()
        mw = obj.matrix_world
        n_mat = mw.to_3x3().inverted_safe().transposed()
        w_verts = [mw @ v.co for v in me.vertices]

        for lt in me.loop_triangles:
            i0, i1, i2 = lt.vertices
            l0, l1, l2 = lt.loops
            v0, v1, v2 = w_verts[i0], w_verts[i1], w_verts[i2]
            poly_n = n_mat @ me.polygons[lt.polygon_index].normal
            if poly_n.length > 1e-8:
                fn = poly_n.normalized()
            else:
                fn = (v1 - v0).cross(v2 - v0)
                if fn.length <= 1e-8:
                    continue
                fn.normalize()

            uv0 = uv_layer.data[l0].uv
            uv1 = uv_layer.data[l1].uv
            uv2 = uv_layer.data[l2].uv
            ax = max(0.0, min(1.0, float(uv0.x))) * uv_scale
            ay = (1.0 - max(0.0, min(1.0, float(uv0.y)))) * uv_scale
            bx = max(0.0, min(1.0, float(uv1.x))) * uv_scale
            by = (1.0 - max(0.0, min(1.0, float(uv1.y)))) * uv_scale
            cx = max(0.0, min(1.0, float(uv2.x))) * uv_scale
            cy = (1.0 - max(0.0, min(1.0, float(uv2.y)))) * uv_scale

            bx0 = max(0, int(math.floor(min(ax, bx, cx))))
            bx1 = min(tex_size - 1, int(math.ceil(max(ax, bx, cx))))
            by0 = max(0, int(math.floor(min(ay, by, cy))))
            by1 = min(tex_size - 1, int(math.ceil(max(ay, by, cy))))
            if bx1 < bx0 or by1 < by0:
                continue

            denom = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax)
            vc = (v0 + v1 + v2) * (1.0 / 3.0)
            if abs(denom) <= 1e-5:
                gx_i = max(0, min(tex_size - 1, int(round((ax + bx + cx) / 3.0))))
                gy_i = max(0, min(tex_size - 1, int(round((ay + by + cy) / 3.0))))
                gy_arr = np.array([gy_i], dtype=np.int32)
                gx_arr = np.array([gx_i], dtype=np.int32)
                pts_w = np.array([[vc.x, vc.y, vc.z]], dtype=np.float32)
            else:
                inv_d = 1.0 / denom
                xs_g = np.arange(bx0, bx1 + 1, dtype=np.float32)[None, :]
                ys_g = np.arange(by0, by1 + 1, dtype=np.float32)[:, None]
                w0_p = ((bx - xs_g) * (cy - ys_g) - (by - ys_g) * (cx - xs_g)) * inv_d
                w1_p = ((cx - xs_g) * (ay - ys_g) - (cy - ys_g) * (ax - xs_g)) * inv_d
                w2_p = 1.0 - w0_p - w1_p
                inside = (w0_p >= -0.05) & (w1_p >= -0.05) & (w2_p >= -0.05)
                if not np.any(inside):
                    gx_i = max(0, min(tex_size - 1, int(round((ax + bx + cx) / 3.0))))
                    gy_i = max(0, min(tex_size - 1, int(round((ay + by + cy) / 3.0))))
                    gy_arr = np.array([gy_i], dtype=np.int32)
                    gx_arr = np.array([gx_i], dtype=np.int32)
                    pts_w = np.array([[vc.x, vc.y, vc.z]], dtype=np.float32)
                else:
                    py_l, px_l = np.where(inside)
                    w0 = np.clip(w0_p[py_l, px_l], 0.0, 1.0)
                    w1 = np.clip(w1_p[py_l, px_l], 0.0, 1.0)
                    w2 = np.clip(w2_p[py_l, px_l], 0.0, 1.0)
                    wsum = np.maximum(1e-6, w0 + w1 + w2)
                    w0 /= wsum
                    w1 /= wsum
                    w2 /= wsum
                    pts_w = (
                        w0[:, None] * np.array([v0.x, v0.y, v0.z], dtype=np.float32)
                        + w1[:, None] * np.array([v1.x, v1.y, v1.z], dtype=np.float32)
                        + w2[:, None] * np.array([v2.x, v2.y, v2.z], dtype=np.float32)
                    ).astype(np.float32)
                    gy_arr = by0 + py_l
                    gx_arr = bx0 + px_l

            tri_mask[gy_arr, gx_arr] = True
            anchors = (v0, v1, v2, vc)

            for vname, vdata in loaded_views.items():
                cam_dir = view_dirs[vname]
                ndot = float(fn.dot(cam_dir))
                if ndot <= 0.12:
                    continue
                if bvh is not None:
                    vis_anchors = [_is_pt_visible(bvh, pt, fn, cam_dir, max_dim) for pt in anchors]
                    if not any(vis_anchors):
                        continue
                    if all(vis_anchors):
                        vis_mask = np.ones(len(pts_w), dtype=bool)
                    else:
                        vis_mask = np.array(
                            [_is_pt_visible(bvh, Vector(p), fn, cam_dir, max_dim) for p in pts_w],
                            dtype=bool,
                        )
                        if not np.any(vis_mask):
                            continue
                else:
                    vis_mask = np.ones(len(pts_w), dtype=bool)

                pts_vis = pts_w[vis_mask]
                rgb_s, conf_s = _sample_view_bilinear(pts_vis, vname, vmin_np, dims_np, vdata)
                valid_s = conf_s > 0.05
                if not np.any(valid_s):
                    continue
                wt = (ndot ** 2.2) * vdata["weight"] * conf_s[valid_s]
                ty_v = gy_arr[vis_mask][valid_s]
                tx_v = gx_arr[vis_mask][valid_s]
                tex_acc[ty_v, tx_v] += rgb_s[valid_s] * wt[:, None]
                tex_wt[ty_v, tx_v] += wt

    # Count only directly sampled texels, before filling occluded triangles or dilating UV margins.
    valid = tex_wt > 0
    if stats is not None:
        painted, count = int(valid.sum()), int(tri_mask.sum())
        stats.update(projected_texels=painted, covered_texels=count,
                     valid_coverage_pct=100. * painted / max(1, count),
                     atlas_coverage_pct=100. * painted / valid.size)
    rgb_out = np.zeros((tex_size, tex_size, 3), dtype=np.float32)
    if np.any(valid):
        rgb_out[valid] = tex_acc[valid] / tex_wt[valid, None]
        mean_fg = rgb_out[valid].mean(axis=0)
        rgb_out[~valid] = mean_fg
        u8 = np.clip(np.round(rgb_out * 255.0), 0, 255).astype(np.uint8)
        v_mask = valid.copy()

        # Pass 1: propagate colors smoothly into partially/fully occluded mesh crevices
        for _ in range(12):
            if np.all(v_mask[tri_mask]):
                break
            pad_rgb = np.pad(u8, ((1, 1), (1, 1), (0, 0)), mode="edge")
            pad_v = np.pad(v_mask, ((1, 1), (1, 1)), mode="constant", constant_values=False)
            acc_sum = np.zeros((tex_size, tex_size, 3), dtype=np.int32)
            acc_cnt = np.zeros((tex_size, tex_size), dtype=np.int32)
            for dy_k in (-1, 0, 1):
                for dx_k in (-1, 0, 1):
                    if dy_k == 0 and dx_k == 0:
                        continue
                    nv_s = pad_v[1 + dy_k : 1 + dy_k + tex_size, 1 + dx_k : 1 + dx_k + tex_size]
                    acc_sum += pad_rgb[1 + dy_k : 1 + dy_k + tex_size, 1 + dx_k : 1 + dx_k + tex_size] * nv_s[:, :, None]
                    acc_cnt += nv_s
            fill = (~v_mask) & tri_mask & (acc_cnt > 0)
            if not np.any(fill):
                break
            u8[fill] = (acc_sum[fill] // acc_cnt[fill, None]).astype(np.uint8)
            v_mask[fill] = True

        # Fallback for any completely hidden pocket triangle
        still_unpainted = tri_mask & (~v_mask)
        if np.any(still_unpainted):
            u8[still_unpainted] = np.clip(np.round(mean_fg * 255.0), 0, 255).astype(np.uint8)
            v_mask[still_unpainted] = True

        # Pass 2: 6-pass outer UV seam dilation
        for _ in range(6):
            pad_rgb = np.pad(u8, ((1, 1), (1, 1), (0, 0)), mode="edge")
            pad_v = np.pad(v_mask, ((1, 1), (1, 1)), mode="constant", constant_values=False)
            acc_sum = np.zeros((tex_size, tex_size, 3), dtype=np.int32)
            acc_cnt = np.zeros((tex_size, tex_size), dtype=np.int32)
            for dy_k in (-1, 0, 1):
                for dx_k in (-1, 0, 1):
                    if dy_k == 0 and dx_k == 0:
                        continue
                    nv_s = pad_v[1 + dy_k : 1 + dy_k + tex_size, 1 + dx_k : 1 + dx_k + tex_size]
                    acc_sum += pad_rgb[1 + dy_k : 1 + dy_k + tex_size, 1 + dx_k : 1 + dx_k + tex_size] * nv_s[:, :, None]
                    acc_cnt += nv_s
            fill = (~v_mask) & (acc_cnt > 0)
            if not np.any(fill):
                break
            u8[fill] = (acc_sum[fill] // acc_cnt[fill, None]).astype(np.uint8)
            v_mask[fill] = True
    else:
        u8 = np.full((tex_size, tex_size, 3), 186, dtype=np.uint8)

    abs_tex = _save_rgb_u8(u8, out_png_path)

    # Bind texture cleanly to all target meshes
    img = bpy.data.images.load(abs_tex, check_existing=True)
    mat = bpy.data.materials.get("MG_ProjectedAlbedo") or bpy.data.materials.new("MG_ProjectedAlbedo")
    _enable_nodes(mat)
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
    return abs_tex


def _build_flat_albedo_override_material(src_mat: Optional[bpy.types.Material], idx: int,
                                         *, agent_snapshot: bool = False) -> bpy.types.Material:
    """Temporary unlit Emission(1.0) material preserving Base Color texture or RGB for `coloring` audit renders."""
    tmp = bpy.data.materials.new(f"_MG_FlatAlbedoTmp_{idx}")
    _enable_nodes(tmp)
    nt = tmp.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    emi = nt.nodes.new("ShaderNodeEmission")
    emi.inputs["Strength"].default_value = 1.0
    nt.links.new(emi.outputs["Emission"], out.inputs["Surface"])

    tex_img = None
    base_col = (0.72, 0.72, 0.75, 1.0)
    if src_mat is not None and getattr(src_mat, "node_tree", None) is not None:
        for n in src_mat.node_tree.nodes:
            if n.type == "TEX_IMAGE" and getattr(n, "image", None) is not None and tex_img is None:
                tex_img = n.image
            elif n.type == "BSDF_PRINCIPLED":
                try:
                    base_col = tuple(n.inputs["Base Color"].default_value)
                except Exception:
                    pass
        base_image = _agent_base_image(src_mat)
        if agent_snapshot or base_image is not None:
            tex_img = base_image
    elif src_mat is not None:
        base_col = tuple(src_mat.diffuse_color)

    if tex_img is not None:
        tex = nt.nodes.new("ShaderNodeTexImage")
        tex.image = tex_img
        nt.links.new(tex.outputs["Color"], emi.inputs["Color"])
    else:
        emi.inputs["Color"].default_value = base_col
    return tmp


def _can_offload_oidn(scene) -> bool:
    """Move the existing OpenImageDenoise pass only if an active GPU supports it."""
    try:
        prefs = bpy.context.preferences.addons["cycles"].preferences
        return (scene.cycles.denoiser == 'OPENIMAGEDENOISE' and not scene.cycles.denoising_use_gpu
                and prefs.has_oidn_gpu_devices())
    except (AttributeError, KeyError, RuntimeError):
        return False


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
    backend = _enable_fast_render_engine(scene, samples=eff_samples, prefer_cycles=(stage == "material"),
                                         agent_snapshot=agent_snapshot)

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
    # Only the camera changes between these stills. Reuse the CUDA scene in
    # this job, then restore the setting before saving the editable snapshot.
    agent_cuda = agent_snapshot and sys.platform == "win32" and backend == "CYCLES_CUDA"
    reuse_scene = agent_cuda and len(views) > 1 and not scene.render.use_persistent_data
    offload_oidn = agent_cuda and _can_offload_oidn(scene)
    try:
        if reuse_scene:
            scene.render.use_persistent_data = True
        if offload_oidn:
            scene.cycles.denoising_use_gpu = True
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
            try:
                status = bpy.ops.render.render(write_still=True)
            except RuntimeError as error:
                # Concurrent parts may exhaust VRAM. Retry this view once with
                # CPU OIDN, keeping Cycles on the GPU and every quality setting.
                if not (offload_oidn and scene.cycles.denoising_use_gpu and
                        any(s in str(error).lower() for s in ('out of memory', 'denois', 'oidn'))):
                    raise
                print(f"GPU denoising unavailable, retrying {vname} with CPU OIDN: {error}", flush=True)
                scene.cycles.denoising_use_gpu = False
                if reuse_scene:
                    scene.render.use_persistent_data = False
                status = bpy.ops.render.render(write_still=True)
            if 'FINISHED' not in status:
                raise RuntimeError(f"Render did not finish: {vname}")
            rendered[vname] = out_png
    finally:
        if offload_oidn:
            scene.cycles.denoising_use_gpu = False
        if reuse_scene:
            scene.render.use_persistent_data = False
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
    ap.add_argument('--agent_material', default='')
    ap.add_argument("--resolution", type=int, default=512)
    ap.add_argument("--samples", type=int, default=24)
    ap.add_argument("--tex_size", type=int, default=1024)
    ap.add_argument("--embed_textures", action="store_true")
    ap.add_argument("--auto_pbr_maps", action="store_true")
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

    def export_channels():
        if not args.out_fbx:
            return
        options = {}
        if args.agent_snapshot and args.mode in ("apply_coloring", "apply_material"):
            options['object_types'] = {'MESH', 'ARMATURE', 'EMPTY'}
        bpy.ops.export_scene.fbx(
            filepath=os.path.abspath(args.out_fbx), use_selection=False, path_mode="COPY",
            embed_textures=bool(args.embed_textures), **options,
        )
        result["out_fbx"] = os.path.abspath(args.out_fbx)

    if args.mode == "apply_coloring":
        ref_map = json.loads(Path(args.ref_views_json).read_text(encoding="utf-8")) if args.ref_views_json else {}
        tex_out = os.path.join(args.out_dir, "T_Albedo_projected.png")
        if args.agent_snapshot:
            targets = json.loads(args.agent_parts) if args.agent_parts else None
            shared_out = tex_out
            if targets is not None:
                # Distinct basename from any atlas still bound to untouched components.
                from uuid import uuid4
                tex_out = os.path.join(args.out_dir, 'T_Albedo_patch_' + uuid4().hex[:12] + '.png')
            result["projection"] = agent_coloring.project_atlas(
                meshes, ref_map, tex_out, args.tex_size, ORTHO_VIEW_DIRS, project_norm_coords_to_view_uv,
                _load_rgba_u8, _save_rgb_u8, targets=targets, shared_output=shared_out,
            )
            if result["projection"]["shared_atlas"]:
                tex_out = shared_out
            result["albedo_texture"] = os.path.abspath(tex_out)
        else:
            result["projection"] = {}
            result["albedo_texture"] = project_multiview_albedo_texture(
                meshes, ref_map, tex_out, tex_size=args.tex_size, stats=result["projection"])
        (Path(args.out_dir) / "coloring_coverage.json").write_text(
            json.dumps(result["projection"], indent=2, ensure_ascii=False), encoding="utf-8")
        export_channels()
        result["rendered_views"] = render_orthographic_stage_views(
            meshes, args.out_dir, stage="coloring", views=view_list, resolution=args.resolution, samples=args.samples,
            agent_snapshot=args.agent_snapshot
        )
    elif args.mode == "apply_material":
        gen_maps: List[Dict[str, object]] = []
        result["upgraded_materials"] = apply_dual_scale_stylized_pbr(
            meshes,
            auto_synthesize_maps=bool(args.auto_pbr_maps),
            maps_out_dir=args.out_dir,
            out_generated_maps=gen_maps,
            agent_snapshot=args.agent_snapshot,
            before_ao=export_channels,
            material_settings=json.loads(args.agent_material) if args.agent_material else None,
        )
        if gen_maps:
            result["pbr_maps"] = gen_maps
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
