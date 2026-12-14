"""High-Craft Hard-Surface Sculpting Operators: SubD Inset Flutes & Boolean Vector-Contour Cutouts.

Solves two classic procedural modeling ceilings:
  1. `build_subd_fluted_smokestack_bmesh`:
     Creates true Catmull-Clark SubD recessed stadium/pill flutes carved directly INTO a flared
     conical metal bell (using quad `inset_individual` + inward normal extrusion + SubSurf level 2
     with selective lip creases) -> buttery-smooth rounded catch-light bevel rims, zero artifacts!
  2. `build_boolean_notched_cockpit_obj`:
     Creates a thickened purple armor shell (`SubSurf` smoothed), cuts exact S-notched swooping
     curved side window openings & panoramic front openings via Blender's native `EXACT` Boolean
     `DIFFERENCE`, embeds a continuous deep sapphire glossy curved inner glass core, and sweeps
     a continuous rounded metallic silver window frame bezel right along the exact S-notched border!
"""

from __future__ import annotations

import math
from typing import Dict, List, Tuple

import bpy
import bmesh
from mathutils import Euler, Matrix, Vector

from . import blender_atomic_ops as ao


# ---------------------------------------------------------------------------
# 1. TRUE SUBD RECESSED STADIUM-FLUTED SMOKESTACK BELL (Matches Image 3!)
# ---------------------------------------------------------------------------
def append_subd_fluted_smokestack(
    target_bm: bmesh.types.BMesh,
    p0: Vector,
    p1: Vector,
    mat_idx: Dict[str, int],
    n_slots: int = 10,
    subd_levels: int = 2,
) -> None:
    """Build ONE flared smokestack with 10 sleek Catmull-Clark SubD recessed stadium/pill slots
    carved directly into the flared conical metal shell (matching Image 3!).
    """
    m_sil = mat_idx["hull_silver"]
    m_drk = mat_idx["iron_dark"]

    axis_v = p1 - p0
    L = axis_v.length
    q = Vector((0, 0, 1)).rotation_difference(axis_v.normalized())
    xf = Matrix.Translation(p0) @ q.to_matrix().to_4x4()

    bell_segs = n_slots
    rad_corr = 1.0 / math.cos(math.pi / bell_segs) * 1.012

    z_rings = [
        (0.00,       0.128, 0.082, True),   # 0: base
        (L * 0.43,   0.136, 0.092, False),  # 1: below clamp
        (L * 0.51,   0.142, 0.098, False),  # 2: above clamp
        (L * 0.545,  0.150, 0.104, False),  # 3: flute zone BOTTOM
        (L * 0.825,  0.206, 0.132, False),  # 4: flute zone TOP (tall sleek stadium slots!)
        (L * 0.865,  0.214, 0.138, True),   # 5: crisp outer crown shoulder
        (L * 0.895,  0.184, 0.140, True),   # 6: step inward to tapered nozzle
        (L * 0.995,  0.162, 0.140, True),   # 7: top muzzle lip
    ]

    bm_bell = bmesh.new()
    o_rings = []
    i_rings = []
    for zv, ro, ri, _ in z_rings:
        ro_c = ro * rad_corr
        ri_c = ri * rad_corr
        oring, iring = [], []
        for i in range(bell_segs):
            ang = 2.0 * math.pi * i / bell_segs
            ca, sa = math.cos(ang), math.sin(ang)
            oring.append(bm_bell.verts.new(Vector((ro_c * ca, ro_c * sa, zv))))
            iring.append(bm_bell.verts.new(Vector((ri_c * ca, ri_c * sa, zv))))
        o_rings.append(oring)
        i_rings.append(iring)

    slot_quads = []
    # Outer wall quads
    for k in range(len(o_rings) - 1):
        r0, r1 = o_rings[k], o_rings[k + 1]
        for i in range(bell_segs):
            j = (i + 1) % bell_segs
            f = bm_bell.faces.new((r0[i], r0[j], r1[j], r1[i]))
            f.material_index = m_sil
            if k == 3:  # Flute zone between ring 3 (0.56L) and ring 4 (0.81L)!
                slot_quads.append(f)

    # Inner wall quads (dark interior bore)
    for k in range(len(i_rings) - 1):
        r0, r1 = i_rings[k], i_rings[k + 1]
        for i in range(bell_segs):
            j = (i + 1) % bell_segs
            f = bm_bell.faces.new((r0[j], r0[i], r1[i], r1[j]))
            f.material_index = m_drk

    # Top and bottom lip closures
    for i in range(bell_segs):
        j = (i + 1) % bell_segs
        bm_bell.faces.new((o_rings[-1][i], o_rings[-1][j], i_rings[-1][j], i_rings[-1][i])).material_index = m_sil
        bm_bell.faces.new((o_rings[0][j], o_rings[0][i], i_rings[0][i], i_rings[0][j])).material_index = m_drk

    # Apply sharp creases ONLY on structural shoulder/lip rings so flute recesses stay silky rounded!
    crease_layer = bm_bell.edges.layers.float.get("crease_edge")
    if crease_layer is None:
        crease_layer = bm_bell.edges.layers.float.new("crease_edge")
    for k, (_, _, _, is_sharp) in enumerate(z_rings):
        if is_sharp:
            for ring in (o_rings[k], i_rings[k]):
                vset = set(ring)
                for e in bm_bell.edges:
                    if e.verts[0] in vset and e.verts[1] in vset:
                        e[crease_layer] = 0.78

    # CARVE THE TRUE SLEEK STADIUM RECESSES!
    res1 = bmesh.ops.inset_individual(
        bm_bell, faces=slot_quads, thickness=0.020, depth=0.0,
        use_even_offset=True, use_interpolate=True,
    )
    res2 = bmesh.ops.inset_individual(
        bm_bell, faces=slot_quads, thickness=0.009, depth=-0.026,
        use_even_offset=True, use_interpolate=True,
    )
    for f in slot_quads:
        f.material_index = m_drk
    for f in res2.get("faces", []):
        f.material_index = m_drk
    bmesh.ops.inset_individual(
        bm_bell, faces=slot_quads, thickness=0.006, depth=-0.003,
        use_even_offset=True, use_interpolate=True,
    )
    for f in slot_quads:
        f.material_index = m_drk

    bmesh.ops.recalc_face_normals(bm_bell, faces=bm_bell.faces)
    for f in bm_bell.faces:
        f.smooth = True

    # Evaluate Catmull-Clark SubSurf(2) inside a temporary Blender object, then merge into target_bm!
    tmp_me = bpy.data.meshes.new("_TmpFlutedBell")
    bm_bell.to_mesh(tmp_me)
    bm_bell.free()
    tmp_obj = bpy.data.objects.new("_TmpFlutedBell", tmp_me)
    bpy.context.collection.objects.link(tmp_obj)
    ss = tmp_obj.modifiers.new("Subsurf", type="SUBSURF")
    ss.subdivision_type = "CATMULL_CLARK"
    ss.levels = subd_levels
    ss.render_levels = subd_levels
    bpy.context.view_layer.update()

    deps = bpy.context.evaluated_depsgraph_get()
    eval_obj = tmp_obj.evaluated_get(deps)
    eval_me = eval_obj.to_mesh()
    eval_me.transform(xf)
    target_bm.from_mesh(eval_me)
    eval_obj.to_mesh_clear()

    bpy.data.objects.remove(tmp_obj, do_unlink=True)
    bpy.data.meshes.remove(tmp_me)

    # --- Part 1B: Dark-Iron Mid Clamp Ring with Twin Bolted Ear Tabs (matching Image 3!) ---
    clamp_p = [
        (L * 0.435, 0.146, m_drk),
        (L * 0.445, 0.168, m_drk),
        (L * 0.515, 0.168, m_drk),
        (L * 0.525, 0.148, m_drk),
    ]
    ao.add_lathe(target_bm, clamp_p, axis="Z", segs=28, transform=xf)
    for side_ang in (0.0, math.pi):
        ca, sa = math.cos(side_ang), math.sin(side_ang)
        ear_m = xf @ Matrix.Translation(Vector((ca * 0.178, sa * 0.178, L * 0.48))) @ Matrix.Rotation(side_ang, 4, "Z")
        ao.add_beveled_box(target_bm, (0, 0, 0), (0.044, 0.048, 0.056), m_drk, chamfer=0.006, transform=ear_m)
        # Raised silver bolt head on clamp ear
        bolt_m = xf @ Matrix.Translation(Vector((ca * 0.184, sa * 0.184 + 0.025, L * 0.48))) @ Matrix.Rotation(math.radians(90), 4, "X")
        ao.add_lathe(target_bm, [(-0.032, 0.014, m_sil), (0.032, 0.014, m_sil)], axis="Z", segs=10, transform=bolt_m)


# ---------------------------------------------------------------------------
# 2. TRUE BOOLEAN S-NOTCHED CURVED SIDE WINDOW COCKPIT (Matches Image 2 Red Arrow!)
# ---------------------------------------------------------------------------
def _make_2d_extruded_cutter_x(yz_pts: List[Tuple[float, float]], x_span: float = 1.40) -> bpy.types.Object:
    """Create a smooth watertight 3D prism extruded along X from a closed 2D `(y, z)` polygon."""
    bm = bmesh.new()
    v_pos = [bm.verts.new(Vector((+x_span * 0.5, y, z))) for y, z in yz_pts]
    v_neg = [bm.verts.new(Vector((-x_span * 0.5, y, z))) for y, z in yz_pts]
    n = len(yz_pts)
    for i in range(n):
        j = (i + 1) % n
        bm.faces.new((v_pos[i], v_pos[j], v_neg[j], v_neg[i]))
    bm.faces.new(v_pos)
    bm.faces.new(list(reversed(v_neg)))
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    me = bpy.data.meshes.new("_TmpCutterX")
    bm.to_mesh(me)
    bm.free()
    obj = bpy.data.objects.new("_TmpCutterX", me)
    bpy.context.collection.objects.link(obj)
    return obj


def _make_2d_extruded_cutter_y(xz_pts: List[Tuple[float, float]], y0: float, y1: float) -> bpy.types.Object:
    """Create a smooth watertight 3D prism extruded along Y from a closed 2D `(x, z)` polygon."""
    bm = bmesh.new()
    v0 = [bm.verts.new(Vector((x, y0, z))) for x, z in xz_pts]
    v1 = [bm.verts.new(Vector((x, y1, z))) for x, z in xz_pts]
    n = len(xz_pts)
    for i in range(n):
        j = (i + 1) % n
        bm.faces.new((v0[i], v0[j], v1[j], v1[i]))
    bm.faces.new(list(reversed(v0)))
    bm.faces.new(v1)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    me = bpy.data.meshes.new("_TmpCutterY")
    bm.to_mesh(me)
    bm.free()
    obj = bpy.data.objects.new("_TmpCutterY", me)
    bpy.context.collection.objects.link(obj)
    return obj


def _rounded_poly_2d(pts: List[Tuple[float, float]], corner_r: float = 0.032, segs_per_corner: int = 4) -> List[Tuple[float, float]]:
    """Round every vertex of a closed 2D polygon into smooth circular fillets!"""
    n = len(pts)
    out = []
    for i in range(n):
        p_prev = Vector((pts[(i - 1) % n][0], pts[(i - 1) % n][1]))
        p_curr = Vector((pts[i][0], pts[i][1]))
        p_next = Vector((pts[(i + 1) % n][0], pts[(i + 1) % n][1]))
        v1 = p_prev - p_curr
        v2 = p_next - p_curr
        l1, l2 = v1.length, v2.length
        if l1 < 1e-5 or l2 < 1e-5:
            out.append((p_curr.x, p_curr.y))
            continue
        r_use = min(corner_r, l1 * 0.42, l2 * 0.42)
        a = p_curr + v1.normalized() * r_use
        b = p_curr + v2.normalized() * r_use
        # Quadratic Bezier fillet from a -> p_curr -> b
        for s in range(segs_per_corner + 1):
            t = s / float(segs_per_corner)
            mt = 1.0 - t
            pt = a * (mt * mt) + p_curr * (2.0 * mt * t) + b * (t * t)
            out.append((float(pt.x), float(pt.y)))
    return out


def _eval_cockpit_surface_x(y: float, z: float, expand: float = 0.0) -> float:
    """Analytic half-width X(y, z) of the outward-slanted curved cockpit shell for exact frame projection."""
    t_z = max(0.0, min(1.0, (z - 1.24) / (1.86 - 1.24)))
    hw = 0.388 + 0.048 * t_z + expand
    y_front = -0.99 - 0.145 * t_z - expand
    r_f = hw * 0.92
    yc = y_front + r_f
    if y < yc:
        dy = yc - y
        if dy >= r_f:
            return 0.02
        return hw * math.sqrt(max(0.0, 1.0 - (dy / r_f) ** 2))
    # Gentle taper toward rear bulkhead (-0.22)
    t_b = max(0.0, min(1.0, (y - yc) / max(1e-4, (-0.22 - yc))))
    return hw * (1.0 - 0.10 * t_b)


def build_boolean_notched_cockpit_reactor(
    mat_idx: Dict[str, int],
    mats_list: list,
    offset: Tuple[float, float, float] = (0.0, 0.0, 0.0),
) -> bpy.types.Object:
    """Build `Part_cockpit_reactor` with TRUE Exact Boolean S-Notched Curved Side Windows +
    Projected 3D Metallic Silver S-Curve Bezel Trim (matching Image 2 Red Arrow!) + Smooth Glass Core.
    """
    m_pur = mat_idx["trim_purple"]
    m_sil = mat_idx["hull_silver"]
    m_gls = mat_idx["glass_cyan"]
    m_amb = mat_idx["glow_amber"]
    m_drk = mat_idx["iron_dark"]
    ox, oy, oz = offset

    def _shell_ring(hw: float, yf: float, yb: float, z: float, n_arc: int = 24) -> List[Vector]:
        r_f = hw * 0.92
        yc = yf + r_f
        pts = []
        for i in range(n_arc + 1):
            ang = math.pi * (i / float(n_arc))
            pts.append(Vector((ox + hw * math.cos(ang), oy + yc - r_f * math.sin(ang), oz + z)))
        hw_b = hw * 0.88
        pts.append(Vector((ox - hw_b, oy + yb + 0.07, oz + z)))
        pts.append(Vector((ox - hw_b * 0.72, oy + yb, oz + z)))
        pts.append(Vector((ox, oy + yb - 0.02, oz + z)))
        pts.append(Vector((ox + hw_b * 0.72, oy + yb, oz + z)))
        pts.append(Vector((ox + hw_b, oy + yb + 0.07, oz + z)))
        return pts

    # --- STEP 1: Thickened Plump Rounded Purple Armor Outer Casing (matches Image 2!) ---
    bm_outer = bmesh.new()
    outer_levels = [
        (1.22, 0.390, -0.99, -0.18),
        (1.38, 0.404, -1.03, -0.18),
        (1.54, 0.418, -1.07, -0.18),
        (1.70, 0.432, -1.11, -0.18),
        (1.85, 0.444, -1.14, -0.18),
        (1.89, 0.472, -1.20, -0.17),  # bold curved visor brow lip!
        (1.94, 0.468, -1.19, -0.17),
        (2.01, 0.448, -1.14, -0.19),  # plump rounded rear & front dome crown!
        (2.08, 0.402, -1.06, -0.22),
        (2.14, 0.320, -0.95, -0.27),
        (2.18, 0.205, -0.82, -0.34),
        (2.21, 0.080, -0.68, -0.42),
    ]
    ao.add_lofted_rings(bm_outer, [_shell_ring(hw, yf, yb, zz) for zz, hw, yf, yb in outer_levels], m_pur)
    bmesh.ops.recalc_face_normals(bm_outer, faces=bm_outer.faces)

    outer_me = bpy.data.meshes.new("_TmpCockpitOuter")
    bm_outer.to_mesh(outer_me)
    bm_outer.free()
    outer_obj = bpy.data.objects.new("_TmpCockpitOuter", outer_me)
    bpy.context.collection.objects.link(outer_obj)
    for m in mats_list:
        outer_me.materials.append(m)

    # --- STEP 2: Exact 2D Vector Cutouts for S-Notched Side Windows (Image 2 Red Arrow!) + Front Windows ---
    # Upper Side S-Notched Window Polygon (Y, Z):
    # High top front edge (-0.78.. -0.58 at Z=1.80) -> SWOOPING DIAGONAL S-STEP DOWN to (-0.49, 1.69) ->
    # rounded rear lobe (-0.34, 1.69 -> -0.34, 1.56) -> flat horizontal sill (-0.78, 1.56)!
    upper_side_raw = [
        (oy - 0.80, oz + 1.57),
        (oy - 0.84, oz + 1.805),
        (oy - 0.59, oz + 1.805),
        (oy - 0.50, oz + 1.695),  # <-- THE EXACT S-NOTCH STEP POINTED TO BY THE RED ARROW IN IMAGE 2!!
        (oy - 0.34, oz + 1.695),
        (oy - 0.34, oz + 1.57),
    ]
    upper_side_poly = _rounded_poly_2d(upper_side_raw, corner_r=0.036, segs_per_corner=4)

    # Lower Side Stepped Window Polygon (Y, Z):
    # Steps cleanly around the lower rear purple armor corner in front of the reactor drum!
    lower_side_raw = [
        (oy - 0.78, oz + 1.275),
        (oy - 0.80, oz + 1.485),
        (oy - 0.52, oz + 1.485),
        (oy - 0.45, oz + 1.415),  # matching lower corner step!
        (oy - 0.37, oz + 1.415),
        (oy - 0.37, oz + 1.275),
    ]
    lower_side_poly = _rounded_poly_2d(lower_side_raw, corner_r=0.028, segs_per_corner=4)

    # Front Panoramic Upper & Lower Window Cutouts (Left & Right halves separated by center silver mullion!)
    front_cutters = []
    for sx in (+1.0, -1.0):
        # Upper front pane
        u_f = _rounded_poly_2d([
            (ox + sx * 0.036, oz + 1.57),
            (ox + sx * 0.345, oz + 1.57),
            (ox + sx * 0.365, oz + 1.805),
            (ox + sx * 0.036, oz + 1.805),
        ], corner_r=0.024, segs_per_corner=3)
        if sx < 0:
            u_f = list(reversed(u_f))
        front_cutters.append(_make_2d_extruded_cutter_y(u_f, oy - 1.35, oy - 0.72))

        # Lower front pane
        l_f = _rounded_poly_2d([
            (ox + sx * 0.036, oz + 1.275),
            (ox + sx * 0.325, oz + 1.275),
            (ox + sx * 0.340, oz + 1.485),
            (ox + sx * 0.036, oz + 1.485),
        ], corner_r=0.022, segs_per_corner=3)
        if sx < 0:
            l_f = list(reversed(l_f))
        front_cutters.append(_make_2d_extruded_cutter_y(l_f, oy - 1.35, oy - 0.72))

    cut_upper_side = _make_2d_extruded_cutter_x(upper_side_poly, x_span=1.30)
    cut_lower_side = _make_2d_extruded_cutter_x(lower_side_poly, x_span=1.30)
    all_cutters = [cut_upper_side, cut_lower_side] + front_cutters

    # Apply native EXACT Boolean DIFFERENCE for every window opening cleanly into outer purple shell!
    for idx_c, cobj in enumerate(all_cutters):
        bm_mod = outer_obj.modifiers.new(name=f"CutWin_{idx_c}", type="BOOLEAN")
        bm_mod.operation = "DIFFERENCE"
        bm_mod.solver = "EXACT"
        bm_mod.object = cobj

    bpy.context.view_layer.update()
    deps = bpy.context.evaluated_depsgraph_get()
    eval_outer = outer_obj.evaluated_get(deps)
    eval_me = eval_outer.to_mesh()

    # Collect everything into final watertight BMesh!
    bm = bmesh.new()
    bm.from_mesh(eval_me)
    eval_outer.to_mesh_clear()

    # Cleanup temp boolean objects
    bpy.data.objects.remove(outer_obj, do_unlink=True)
    bpy.data.meshes.remove(outer_me)
    for cobj in all_cutters:
        cme = cobj.data
        bpy.data.objects.remove(cobj, do_unlink=True)
        bpy.data.meshes.remove(cme)

    # --- STEP 3: Recessed Continuous Glossy Curved Sapphire-Blue Inner Glass Core! ---
    glass_levels = [
        (1.23, 0.352, -0.955, -0.25),
        (1.42, 0.368, -0.995, -0.25),
        (1.62, 0.384, -1.038, -0.25),
        (1.84, 0.400, -1.080, -0.25),
    ]
    ao.add_lofted_rings(bm, [_shell_ring(hw, yf, yb, zz) for zz, hw, yf, yb in glass_levels], m_gls)

    # --- STEP 4: Projected 3D Rounded Metallic Silver Window Bezel Hugging the EXACT S-Notch! ---
    # Project every point of `upper_side_poly` and `lower_side_poly` directly onto both +X and -X outer cockpit surfaces!
    for sx in (+1.0, -1.0):
        for poly_2d, tube_r in ((upper_side_poly, 0.017), (lower_side_poly, 0.016)):
            pts_3d = []
            for y_v, z_v in poly_2d:
                x_surf = _eval_cockpit_surface_x(y_v - oy, z_v - oz, expand=0.004)
                pts_3d.append(Vector((ox + sx * x_surf, y_v, z_v)))
            pts_3d.append(pts_3d[0])  # close loop cleanly!
            ao.add_swept_pipe(bm, pts_3d, tube_r, segs=10, mat_idx=m_sil, cap_ends=False)

    # Front silver window trim belts (mid horizontal sill, upper brow rim, lower sill + center vertical silver pillar!)
    for z_ring, hw_r, yf_r, r_pipe in (
        (1.265, 0.394, -1.005, 0.017),
        (1.525, 0.417, -1.078, 0.019),
        (1.825, 0.442, -1.148, 0.018),
    ):
        arc_pts = []
        for i in range(21):
            ang = math.pi * (i / 20.0)
            rf = hw_r * 0.92
            yc = yf_r + rf
            arc_pts.append(Vector((ox + hw_r * math.cos(ang), oy + yc - rf * math.sin(ang), oz + z_ring)))
        ao.add_swept_pipe(bm, arc_pts, r_pipe, segs=10, mat_idx=m_sil)

    # Center vertical silver front pillar + flanking corner pillars
    for deg in (18.0, 90.0, 162.0):
        ang = math.radians(deg)
        ca, sa = math.cos(ang), math.sin(ang)
        p_col = []
        for t in (0.0, 0.33, 0.67, 1.0):
            zz = 1.26 + 0.58 * t
            ww = 0.392 + 0.050 * t
            yf = -1.00 - 0.145 * t
            yc = yf + ww * 0.92
            p_col.append(Vector((ox + ww * ca, oy + yc - ww * 0.92 * sa, oz + zz)))
        ao.add_swept_pipe(bm, p_col, 0.020, segs=10, mat_idx=m_sil)

    # --- STEP 5: Flared Silver-Ribbed Base Skirt, Dorsal Spine, Brow Lamp, 2 Roof Hatches, Mast & Notched Reactor Drum ---
    skirt_rings = [
        _shell_ring(0.415, -1.03, -0.22, 1.09),
        _shell_ring(0.425, -1.04, -0.21, 1.12),
        _shell_ring(0.386, -0.99, -0.21, 1.24),
        _shell_ring(0.396, -1.01, -0.21, 1.26),
    ]
    ao.add_lofted_rings(bm, skirt_rings, [m_sil, m_pur, m_sil])
    for deg in (15, 42, 72, 108, 138, 165):
        ang = math.radians(deg)
        ca, sa = math.cos(ang), math.sin(ang)
        pts_r = []
        for t in (0.0, 0.5, 1.0):
            zz = 1.10 + 0.15 * t
            ww = 0.422 - 0.032 * t
            yf = -1.04 + 0.035 * t
            yc = yf + ww * 0.92
            pts_r.append(Vector((ox + ww * ca, oy + yc - ww * 0.92 * sa, oz + zz)))
        ao.add_swept_pipe(bm, pts_r, 0.017, segs=8, mat_idx=m_sil)

    # Raised silver dorsal spine + amber brow headlamp + 2 symmetric riveted roof hatches + mast
    ao.add_swept_pipe(bm, [
        Vector((ox, oy - 1.19, oz + 1.91)),
        Vector((ox, oy - 1.06, oz + 2.05)),
        Vector((ox, oy - 0.84, oz + 2.17)),
        Vector((ox, oy - 0.56, oz + 2.19)),
        Vector((ox, oy - 0.28, oz + 2.09)),
    ], 0.023, segs=8, mat_idx=m_sil)
    ao.add_lathe(bm, [(-1.23, 0.052, m_amb), (-1.20, 0.076, m_sil), (-1.14, 0.080, m_sil)],
                 axis="Y", center=(ox, oy, oz + 1.91), segs=18)
    for sx in (+1.0, -1.0):
        hp = [(2.06, 0.115, m_pur), (2.12, 0.122, m_sil), (2.155, 0.115, m_sil), (2.185, 0.088, m_pur), (2.20, 0.035, m_pur)]
        ao.add_lathe(bm, hp, axis="Z", center=(ox + sx * 0.21, oy - 0.62, oz), segs=18)
    ao.add_lathe(bm, [
        (2.13, 0.085, m_sil), (2.18, 0.080, m_sil), (2.22, 0.045, m_sil),
        (2.25, 0.022, m_sil), (2.50, 0.015, m_sil), (2.53, 0.024, m_sil), (2.57, 0.022, m_sil), (2.58, 0.008, m_sil),
    ], axis="Z", center=(ox, oy - 0.72, oz), segs=14)

    # Transverse Rear Reactor Drum with 16-Tooth Slotted Silver Collars, Concentric Recessed Dark Rings & COMPACT Fiery Amber Core!
    # Note: add_lathe assigns profile[k][2] to the ring connecting k-1 -> k, so we insert explicit holding rings before `m_amb`!
    m_brz = mat_idx["engine_bronze"]
    ry_c, rz_c = oy + 0.04, oz + 1.38
    half_r = [
        (0.00,  0.275, m_pur),
        (0.03,  0.295, m_sil),   # center silver band
        (0.06,  0.275, m_pur),
        (0.36,  0.275, m_pur),
        (0.39,  0.300, m_sil),   # heavy slotted silver flange collar
        (0.47,  0.300, m_sil),
        (0.49,  0.245, m_drk),   # dark recessed step
        (0.55,  0.238, m_sil),   # outer silver bezel rim
        (0.58,  0.215, m_sil),
        (0.585, 0.180, m_drk),   # deep dark concentric channel
        (0.570, 0.155, m_sil),   # inner metallic bezel ring
        (0.590, 0.130, m_sil),
        (0.585, 0.105, m_brz),   # warm bronze inner reflector ring
        (0.578, 0.088, m_brz),   # holding ring BEFORE amber so ONLY r <= 0.088 glows!
        (0.602, 0.066, m_amb),   # compact fiery recessed amber orb lens!
        (0.614, 0.032, m_amb),
        (0.618, 0.008, m_amb),
    ]
    full_r = [(-x, r, m) for x, r, m in reversed(half_r[1:])] + half_r
    ao.add_lathe(bm, full_r, axis="X", center=(ox, ry_c, rz_c), segs=32)
    for sx in (+1.0, -1.0):
        for k in range(16):
            ang = 2.0 * math.pi * k / 16.0
            nm = Matrix.Translation(Vector((ox + sx * 0.43, ry_c + math.cos(ang) * 0.302, rz_c + math.sin(ang) * 0.302))) @ Matrix.Rotation(ang, 4, "X")
            ao.add_beveled_box(bm, (0, 0, 0), (0.052, 0.022, 0.028), m_drk, chamfer=0.003, transform=nm)
    ao.add_beveled_box(bm, (ox, oy - 0.10, oz + 1.39), (0.58, 0.28, 0.36), m_pur, chamfer=0.045)

    return ao.register_part_object(
        "cockpit_reactor", bm, mats_list, pivot=(ox, oy - 0.50, oz + 1.66),
        symmetry_x=False, hide_in_views=(), order=2, bevel_width=0.003, bevel_segs=2,
    )
