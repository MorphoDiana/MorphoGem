"""Unit tests for MorphoGem Atomic Blender MCP 3-Stage Scorer & Generic Palette Extractor."""

from __future__ import annotations

import json
import math
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import cv2
import numpy as np
from PIL import Image

REPO_ROOT = str(Path(__file__).resolve().parent.parent)
if REPO_ROOT not in sys.path:
    sys.path.insert(0, REPO_ROOT)

from atomic_blender_mcp import (
    OrthoCameraSpec,
    evaluate_model_stage,
    extract_part_color_palette,
    find_blender_executable,
)
from atomic_blender_mcp.lookdev_pipeline import (
    ORTHO_VIEW_DIRS,
    project_norm_coords_to_view_uv,
    technical_albedo_rgb,
)
from atomic_blender_mcp.part_solver import OrthoZBufferRasterizer, _euler_xyz_matrix


def _draw_hard_surface_shield(
    size: int = 256,
    base_rgb=(90, 140, 210),
    accent_rgb=(218, 172, 68),
    missing_bottom: bool = False,
    add_fake_crease: bool = False,
) -> np.ndarray:
    """Synthesize a crisp shaded hard-surface shield RGBA image with bevel seams & specular gradient."""
    rgba = np.zeros((size, size, 4), dtype=np.uint8)
    y_end = int(size * (0.64 if missing_bottom else 0.84))
    x0, x1 = int(size * 0.22), int(size * 0.78)
    y0 = int(size * 0.14)

    pts = np.array(
        [
            [x0, y0 + 18],
            [size // 2, y0],
            [x1, y0 + 18],
            [x1, int(y0 + (y_end - y0) * 0.68)],
            [size // 2, y_end],
            [x0, int(y0 + (y_end - y0) * 0.68)],
        ],
        dtype=np.int32,
    )
    mask = np.zeros((size, size), dtype=np.uint8)
    cv2.fillPoly(mask, [pts], 255)

    # Smooth horizontal curvature gradient simulating studio lighting on curved armor
    xs = np.linspace(-1.0, 1.0, size, dtype=np.float32)[None, :]
    ys = np.linspace(-1.0, 1.0, size, dtype=np.float32)[:, None]
    shade = np.clip(0.86 + 0.24 * np.cos(xs * 1.4) - 0.10 * ys, 0.45, 1.15)
    for c in range(3):
        rgba[:, :, c] = np.clip(base_rgb[c] * shade, 0, 255).astype(np.uint8)
    rgba[:, :, 3] = mask

    # Center vertical bevel ridge & inner gold trim panel
    inner_pts = np.array(
        [
            [x0 + 18, y0 + 32],
            [size // 2, y0 + 18],
            [x1 - 18, y0 + 32],
            [x1 - 18, int(y0 + (y_end - y0) * 0.58)],
            [size // 2, y_end - 18],
            [x0 + 18, int(y0 + (y_end - y0) * 0.58)],
        ],
        dtype=np.int32,
    )
    cv2.polylines(rgba, [inner_pts], True, (*accent_rgb, 255), thickness=4)
    cv2.line(rgba, (size // 2, y0 + 18), (size // 2, y_end - 18), (240, 244, 250, 255), thickness=2)

    if add_fake_crease:
        # Inject harsh jagged low-poly origami stripes absent from reference
        for k in range(4):
            yk = y0 + 44 + k * 24
            cv2.line(rgba, (x0 + 12, yk), (x1 - 12, yk + 14), (20, 20, 24, 255), thickness=3)

    # Re-apply clean alpha mask
    rgba[:, :, 3] = mask
    return rgba


class TestBlenderScorerPipeline(unittest.TestCase):
    def test_uv_derivation_preserves_original_and_palette_boundaries(self):
        rgba = np.full((96, 96, 4), 255, dtype=np.uint8)
        rgba[:, :48, :3] = [29, 65, 139]
        rgba[:, 48:, :3] = [160, 80, 25]
        np.testing.assert_allclose(technical_albedo_rgb(rgba), rgba[:, :, :3] / 255, atol=1e-6)
        rgba[:, :, :3] = np.arange(96, dtype=np.uint8)[None, :, None] + 70
        rgba[:4, :, 3] = 0
        before = rgba.copy()
        derived = technical_albedo_rgb(rgba)
        np.testing.assert_array_equal(before, rgba)
        np.testing.assert_allclose(derived[:4], rgba[:4, :, :3] / 255, atol=1e-6)
        self.assertGreater(derived[40, 0, 0], 70 / 255)
        self.assertLess(derived[40, -1, 0], 165 / 255)
        self.assertLessEqual(np.abs(derived - rgba[:, :, :3] / 255).max(), .04)

    def test_required_views_missing_corrupt_or_empty_fail_closed(self):
        with tempfile.TemporaryDirectory(prefix="mgem_required_views_") as td:
            good = os.path.join(td, "good.png")
            Image.fromarray(_draw_hard_surface_shield()).save(good)
            front = {"front": good}
            for invalid in (None, os.path.join(td, "missing.png"), os.path.join(td, "bad.png"),
                            os.path.join(td, "empty.png")):
                if invalid and invalid.endswith("bad.png"):
                    Path(invalid).write_bytes(b"not an image")
                if invalid and invalid.endswith("empty.png"):
                    Image.new("RGBA", (256, 256)).save(invalid)
                for stage in ("clay", "coloring", "material"):
                    with self.subTest(stage=stage, invalid=invalid):
                        result = evaluate_model_stage(stage, {**front, "back": good},
                                                      {**front, "back": invalid}, td, eval_size=128)
                        self.assertFalse(result["ok"])
                        self.assertFalse(result["passed"])
                        self.assertIn("back", result["error"])
            missing_ref = evaluate_model_stage("clay", front, {**front, "back": good}, td)
            self.assertIn("back: missing reference", missing_ref["error"])

            # Explicit upstream keys also catch omissions shared by both maps.
            mapping = Path(td) / "front.json"
            mapping.write_text(json.dumps(front), encoding="utf-8")
            cli = subprocess.run([
                sys.executable, os.path.join(REPO_ROOT, "atomic_blender_mcp", "score_stage_cli.py"),
                "--stage", "clay", "--expected-views", "front,back", "--out-dir", td,
                "--ref-json", str(mapping), "--render-json", str(mapping),
            ], capture_output=True, text=True)
            self.assertEqual(cli.returncode, 1, cli.stderr)
            self.assertIn("back: missing reference and render", json.loads(cli.stdout)["error"])

    def test_strict_clay_failure_despite_individual_score_above_target(self):
        with tempfile.TemporaryDirectory(prefix="mgem_strict_clay_") as td:
            ref = os.path.join(td, "ref.png")
            bad = os.path.join(td, "crease.png")
            Image.fromarray(_draw_hard_surface_shield()).save(ref)
            Image.fromarray(_draw_hard_surface_shield(add_fake_crease=True)).save(bad)
            result = evaluate_model_stage("clay", {"front": ref}, {"front": bad}, td,
                                          target_score=70, eval_size=256)
            self.assertGreaterEqual(result["score"], 70)
            self.assertFalse(result["passed"])
            self.assertIn("front: surface_shading_pct", str(result["failure_reasons"]))
            report = json.loads(Path(result["json_path"]).read_text(encoding="utf-8"))
            self.assertFalse(report["views"]["front"]["passed_strict"])
            self.assertEqual(report["failure_reasons"], result["failure_reasons"])
            self.assertFalse(report["passed"])

    def test_bad_view_not_hidden_by_six_view_mean(self):
        with tempfile.TemporaryDirectory(prefix="mgem_view_floor_") as td:
            ref = os.path.join(td, "ref.png")
            bad = os.path.join(td, "bad.png")
            Image.fromarray(_draw_hard_surface_shield()).save(ref)
            refs = dict.fromkeys(("front", "left", "right", "back", "top", "bottom"), ref)
            for stage in ("clay", "coloring", "material"):
                with self.subTest(stage=stage):
                    image = (_draw_hard_surface_shield(add_fake_crease=True) if stage == "clay"
                             else _draw_hard_surface_shield(base_rgb=(210, 20, 10)))
                    Image.fromarray(image).save(bad)
                    result = evaluate_model_stage(stage, refs, {**refs, "bottom": bad}, td, eval_size=256)
                    self.assertGreaterEqual(result["score"], 88)
                    self.assertLess(result["min_view_score"], 88)
                    self.assertFalse(result["passed"])
                    self.assertEqual(result["failed_views"], ["bottom"])
                    self.assertIn("bottom: ", result["failure_reasons"][0])

    def test_bbox_normalization_cannot_hide_framing_or_proportion_errors(self):
        with tempfile.TemporaryDirectory(prefix="mgem_framing_") as td:
            ref = os.path.join(td, "ref.png")
            ren = os.path.join(td, "render.png")
            image = _draw_hard_surface_shield()
            Image.fromarray(image).save(ref)
            padded = np.pad(image, ((64, 64), (64, 64), (0, 0)))
            for stage, altered, key in (
                ("clay", padded, "extent_error_pct"),
                ("coloring", np.roll(image, 30, axis=1), "center_error_pct"),
                ("material", cv2.resize(image, (192, 256)), "aspect_error_pct"),
            ):
                with self.subTest(stage=stage):
                    Image.fromarray(altered).save(ren)
                    result = evaluate_model_stage(stage, {"front": ref}, {"front": ren}, td, eval_size=256)
                    if key != "aspect_error_pct":
                        self.assertGreaterEqual(result["score"], 88)
                    self.assertFalse(result["passed"])
                    self.assertIn(key, str(result["failure_reasons"]))
                    self.assertGreater(result["view_geometry"]["front"][key], result["geometry_limits"][key])

    def test_clay_v2_structure_scoring_pass_vs_defect_boxes(self):
        with tempfile.TemporaryDirectory(prefix="mgem_clay_score_") as td:
            ref_p = os.path.join(td, "ref_front.png")
            good_p = os.path.join(td, "ren_good.png")
            bad_p = os.path.join(td, "ren_bad.png")

            ref_img = _draw_hard_surface_shield()
            # Slightly softened near-identical clay render
            good_img = ref_img.copy()
            good_img[:, :, :3] = cv2.GaussianBlur(good_img[:, :, :3], (3, 3), 0.4)
            bad_img = _draw_hard_surface_shield(missing_bottom=True, add_fake_crease=True)

            Image.fromarray(ref_img).save(ref_p)
            Image.fromarray(good_img).save(good_p)
            Image.fromarray(bad_img).save(bad_p)

            res_good = evaluate_model_stage(
                stage="clay",
                ref_view_paths={"front": ref_p},
                render_view_paths={"front": good_p},
                out_dir=os.path.join(td, "audit_good"),
                part_name="Shield",
                target_score=88.0,
                eval_size=256,
            )
            self.assertTrue(res_good["ok"])
            self.assertGreaterEqual(res_good["score"], 90.0)
            self.assertTrue(res_good["passed"])
            self.assertTrue(os.path.isfile(res_good["board_path"]))

            res_bad = evaluate_model_stage(
                stage="clay",
                ref_view_paths={"front": ref_p},
                render_view_paths={"front": bad_p},
                out_dir=os.path.join(td, "audit_bad"),
                part_name="Shield",
                target_score=88.0,
                eval_size=256,
            )
            self.assertTrue(res_bad["ok"])
            self.assertLess(res_bad["score"], 85.0)
            self.assertFalse(res_bad["passed"])
            self.assertTrue(len(res_bad["defects"]) >= 1, "Must flag RED silhouette defect boxes")
            self.assertTrue(len(res_bad["surface_defects"]) >= 1, "Must flag ORANGE extra-crease surface defects")
            self.assertTrue(os.path.isfile(res_bad["board_path"]))

    def test_coloring_and_material_5d_delta_e_scoring(self):
        with tempfile.TemporaryDirectory(prefix="mgem_5d_score_") as td:
            ref_p = os.path.join(td, "ref_front.png")
            match_p = os.path.join(td, "ren_match.png")
            wrong_col_p = os.path.join(td, "ren_wrong_col.png")

            Image.fromarray(_draw_hard_surface_shield(base_rgb=(60, 120, 210))).save(ref_p)
            Image.fromarray(_draw_hard_surface_shield(base_rgb=(64, 124, 206))).save(match_p)
            Image.fromarray(_draw_hard_surface_shield(base_rgb=(215, 55, 45), accent_rgb=(40, 210, 80))).save(wrong_col_p)

            res_col_ok = evaluate_model_stage(
                stage="coloring",
                ref_view_paths={"front": ref_p},
                render_view_paths={"front": match_p},
                out_dir=os.path.join(td, "col_ok"),
                part_name="Shield",
                target_score=86.0,
                eval_size=256,
            )
            self.assertTrue(res_col_ok["passed"])
            self.assertGreaterEqual(res_col_ok["score"], 92.0)

            res_col_bad = evaluate_model_stage(
                stage="coloring",
                ref_view_paths={"front": ref_p},
                render_view_paths={"front": wrong_col_p},
                out_dir=os.path.join(td, "col_bad"),
                part_name="Shield",
                target_score=86.0,
                eval_size=256,
            )
            self.assertFalse(res_col_bad["passed"])
            self.assertLess(res_col_bad["score"], 80.0)
            self.assertTrue(
                any(d.get("dominant_cause") == "COLOR_DELTA_E" for d in res_col_bad["defects"]),
                f"Expected COLOR_DELTA_E defect, got: {res_col_bad['defects']}",
            )

            res_mat_ok = evaluate_model_stage(
                stage="material",
                ref_view_paths={"front": ref_p},
                render_view_paths={"front": match_p},
                out_dir=os.path.join(td, "mat_ok"),
                part_name="Shield",
                target_score=88.0,
                eval_size=256,
            )
            self.assertTrue(res_mat_ok["passed"])
            self.assertTrue(os.path.isfile(res_mat_ok["board_path"]))

    def test_generic_palette_extraction_and_blender_discovery(self):
        with tempfile.TemporaryDirectory(prefix="mgem_pal_") as td:
            p1 = os.path.join(td, "v1.png")
            Image.fromarray(_draw_hard_surface_shield(base_rgb=(75, 130, 220), accent_rgb=(235, 185, 55))).save(p1)
            pal = extract_part_color_palette([p1], k=4)
            self.assertTrue(pal["ok"])
            self.assertGreaterEqual(len(pal["swatches"]), 2)
            # Dominant swatch should be bluish shield body
            dom = pal["swatches"][0]["srgb"]
            self.assertGreater(dom[2], dom[0])
            # Discovery function should never crash even if env is unset
            _ = find_blender_executable()

    def test_ortho_camera_dirs_and_uv_projection_match_six_view_spec(self):
        """Verify all 7 ORTHO_VIEW_DIRS, UV projection, OrthoCameraSpec, and rasterizer match Stage-2 6-view spec."""
        # Test asymmetric point in [-0.5, +0.5]^3: anatomical left (+X=0.35), front/nose (-Y=-0.42), upper (+Z=0.28)
        pt = np.array([0.35, -0.42, 0.28], dtype=np.float64)
        nx, ny, nz = pt[0] + 0.5, pt[1] + 0.5, pt[2] + 0.5

        for vname, (off_dir, rot_deg) in ORTHO_VIEW_DIRS.items():
            off = np.array(off_dir, dtype=np.float64)
            R = _euler_xyz_matrix(rot_deg[0], rot_deg[1], rot_deg[2]).astype(np.float64)
            cam_right = R @ np.array([1.0, 0.0, 0.0])
            cam_up = R @ np.array([0.0, 1.0, 0.0])
            cam_look = R @ np.array([0.0, 0.0, -1.0])

            # Camera must look directly from +off_dir toward origin (-off_dir)
            np.testing.assert_allclose(cam_look, -off, atol=1e-5, err_msg=f"cam_look mismatch for {vname}")

            # Normalized UV projection must match camera screen basis (0=left/top .. 1=right/bottom)
            expected_fu = 0.5 + float(np.dot(pt, cam_right))
            expected_fv = 0.5 - float(np.dot(pt, cam_up))
            fu, fv = project_norm_coords_to_view_uv(nx, ny, nz, vname)
            self.assertAlmostEqual(fu, expected_fu, places=5, msg=f"fu mismatch for {vname}")
            self.assertAlmostEqual(fv, expected_fv, places=5, msg=f"fv mismatch for {vname}")

        # Explicit Stage-2 anatomical checks:
        # - `left` (+X looking -X): front nose (-Y, ny=0.08) MUST be on screen LEFT (fu < 0.25)
        self.assertEqual(ORTHO_VIEW_DIRS["left"][0], (1.0, 0.0, 0.0))
        self.assertLess(project_norm_coords_to_view_uv(nx, ny, nz, "left")[0], 0.25)
        # - `right` & `side` (-X looking +X): front nose (-Y, ny=0.08) MUST be on screen RIGHT (fu > 0.75)
        self.assertEqual(ORTHO_VIEW_DIRS["right"][0], (-1.0, 0.0, 0.0))
        self.assertEqual(ORTHO_VIEW_DIRS["side"][0], (-1.0, 0.0, 0.0))
        self.assertGreater(project_norm_coords_to_view_uv(nx, ny, nz, "right")[0], 0.75)
        self.assertGreater(project_norm_coords_to_view_uv(nx, ny, nz, "side")[0], 0.75)
        # - `top`: front nose (-Y) faces DOWN (fv > 0.75), X matches front (fu > 0.75)
        top_u, top_v = project_norm_coords_to_view_uv(nx, ny, nz, "top")
        self.assertGreater(top_u, 0.75)
        self.assertGreater(top_v, 0.75)
        # - `bottom`: front nose (-Y) faces UP (fv < 0.25), X matches front (fu > 0.75)
        bot_u, bot_v = project_norm_coords_to_view_uv(nx, ny, nz, "bottom")
        self.assertGreater(bot_u, 0.75)
        self.assertLess(bot_v, 0.25)

        # Verify OrthoCameraSpec & OrthoZBufferRasterizer._project agree for all 7 views
        cam = OrthoCameraSpec(canvas_w=600, canvas_h=600, px_per_m=100.0, cx=300.0, cy=300.0, gy=300.0)
        rast = OrthoZBufferRasterizer(cam, downsample=1)
        verts = np.array([[0.35, -0.42, 0.28], [-0.35, 0.42, -0.28]], dtype=np.float32)

        u_l, v_l, d_l = rast._project(verts, "left")
        self.assertLess(float(u_l[0]), cam.cx)      # front (-Y) on left <--
        self.assertGreater(float(d_l[0]), float(d_l[1]))  # +X closer to left camera
        wy_l, wz_l = cam.px_to_world_left(float(u_l[0]), float(v_l[0]))
        self.assertAlmostEqual(wy_l, -0.42, places=4)
        self.assertAlmostEqual(wz_l, 0.28, places=4)

        for vkey in ("right", "side"):
            u_r, v_r, d_r = rast._project(verts, vkey)
            self.assertGreater(float(u_r[0]), cam.cx)      # front (-Y) on right -->
            self.assertLess(float(d_r[0]), float(d_r[1]))  # -X closer to right camera
            wy_r, wz_r = cam.px_to_world_right(float(u_r[0]), float(v_r[0]))
            self.assertAlmostEqual(wy_r, -0.42, places=4)
            self.assertAlmostEqual(wz_r, 0.28, places=4)

        u_t, v_t, d_t = rast._project(verts, "top")
        self.assertGreater(float(u_t[0]), cam.cx)   # +X on right (matches front)
        self.assertGreater(float(v_t[0]), cam.cy)   # front (-Y) down
        self.assertGreater(float(d_t[0]), float(d_t[1]))
        wx_t, wy_t = cam.px_to_world_top(float(u_t[0]), float(v_t[0]))
        self.assertAlmostEqual(wx_t, 0.35, places=4)
        self.assertAlmostEqual(wy_t, -0.42, places=4)

        u_b, v_b, d_b = rast._project(verts, "bottom")
        self.assertGreater(float(u_b[0]), cam.cx)   # +X on right (matches front)
        self.assertLess(float(v_b[0]), cam.cy)      # front (-Y) up
        self.assertLess(float(d_b[0]), float(d_b[1]))
        wx_b, wy_b = cam.px_to_world_bottom(float(u_b[0]), float(v_b[0]))
        self.assertAlmostEqual(wx_b, 0.35, places=4)
        self.assertAlmostEqual(wy_b, -0.42, places=4)

    def test_headless_blender_asymmetric_left_right_render_and_coloring(self):
        """End-to-end Blender test: asymmetric mesh renders left (<--) & right (-->) and projects per-side colors accurately."""
        blender_exe = find_blender_executable()
        if not blender_exe:
            self.skipTest("Blender executable not installed in this environment")

        lookdev_script = os.path.join(REPO_ROOT, "atomic_blender_mcp", "lookdev_pipeline.py")
        with tempfile.TemporaryDirectory(prefix="mgem_asym_lr_") as td:
            fbx_path = os.path.join(td, "asym_part.fbx")
            build_py = os.path.join(td, "build_asym.py")
            # Build a front-back & left-right asymmetric mesh in Blender Z-up (front = -Y):
            #   1. Core body slab: x in [-0.28, +0.28], y in [-0.25, +0.25], z in [-0.40, +0.40]
            #   2. Upper-front nose protrusion (-Y): x in [-0.18, +0.18], y in [-0.72, -0.25], z in [+0.06, +0.36]
            #   3. Lower-left fin (+X anatomical left): x in [+0.28, +0.54], y in [-0.05, +0.22], z in [-0.36, -0.04]
            Path(build_py).write_text(
                "\n".join([
                    "import bpy, bmesh, sys",
                    "from mathutils import Matrix",
                    "out_fbx = sys.argv[sys.argv.index('--') + 1]",
                    "bpy.ops.object.select_all(action='SELECT')",
                    "bpy.ops.object.delete(use_global=False)",
                    "bm = bmesh.new()",
                    "def add_box(x0, x1, y0, y1, z0, z1):",
                    "    cx, cy, cz = (x0+x1)*0.5, (y0+y1)*0.5, (z0+z1)*0.5",
                    "    sx, sy, sz = (x1-x0), (y1-y0), (z1-z0)",
                    "    m = Matrix.Translation((cx, cy, cz)) @ Matrix.Diagonal((sx, sy, sz, 1.0))",
                    "    bmesh.ops.create_cube(bm, size=1.0, matrix=m)",
                    "add_box(-0.28, 0.28, -0.25, 0.25, -0.40, 0.40)",
                    "add_box(-0.18, 0.18, -0.72, -0.25, 0.06, 0.36)",
                    "add_box( 0.28, 0.54, -0.05, 0.22, -0.36, -0.04)",
                    "bmesh.ops.subdivide_edges(bm, edges=list(bm.edges), cuts=5, use_grid_fill=True)",
                    "bmesh.ops.recalc_face_normals(bm, faces=bm.faces)",
                    "me = bpy.data.meshes.new('AsymPart')",
                    "bm.to_mesh(me); bm.free()",
                    "obj = bpy.data.objects.new('AsymPart', me)",
                    "bpy.context.collection.objects.link(obj)",
                    "bpy.ops.export_scene.fbx(filepath=out_fbx, use_selection=False, path_mode='COPY', embed_textures=False)",
                ]),
                encoding="utf-8",
            )
            subprocess.run(
                [blender_exe, "--background", "--factory-startup", "--disable-autoexec", "--python-exit-code", "1",
                 "--python", build_py, "--", fbx_path],
                check=True,
                capture_output=True,
                text=True,
            )
            self.assertTrue(os.path.isfile(fbx_path))

            # 1. Render all 6 clay orthographic views via lookdev_pipeline.py
            clay_dir = os.path.join(td, "clay_out")
            subprocess.run(
                [blender_exe, "--background", "--factory-startup", "--disable-autoexec", "--python-exit-code", "1",
                 "--python", lookdev_script, "--",
                 "--mode", "render_stage", "--fbx", fbx_path, "--stage", "clay",
                 "--views", "front,left,right,back,top,bottom",
                 "--out_dir", clay_dir, "--resolution", "256", "--samples", "16"],
                check=True,
                capture_output=True,
                text=True,
            )

            def _load_mask(p: str) -> np.ndarray:
                return np.array(Image.open(p).convert("RGBA"))[:, :, 3] > 32

            m_left = _load_mask(os.path.join(clay_dir, "render_left.png"))
            m_right = _load_mask(os.path.join(clay_dir, "render_right.png"))
            m_front = _load_mask(os.path.join(clay_dir, "render_front.png"))
            m_back = _load_mask(os.path.join(clay_dir, "render_back.png"))
            m_top = _load_mask(os.path.join(clay_dir, "render_top.png"))
            m_bot = _load_mask(os.path.join(clay_dir, "render_bottom.png"))

            # In `left` view, the upper -Y nose MUST protrude to screen LEFT (<--)
            ys_l, xs_l = np.where(m_left)
            ymid_l = (ys_l.min() + ys_l.max()) // 2
            left_upper_min_x = int(xs_l[ys_l < ymid_l].min())
            left_lower_min_x = int(xs_l[ys_l > ymid_l].min())
            self.assertLess(
                left_upper_min_x, left_lower_min_x - 20,
                f"`left` view nose must face LEFT (<--), got upper_min_x={left_upper_min_x} vs lower_min_x={left_lower_min_x}",
            )

            # In `right` view, the upper -Y nose MUST protrude to screen RIGHT (-->)
            ys_r, xs_r = np.where(m_right)
            ymid_r = (ys_r.min() + ys_r.max()) // 2
            right_upper_max_x = int(xs_r[ys_r < ymid_r].max())
            right_lower_max_x = int(xs_r[ys_r > ymid_r].max())
            self.assertGreater(
                right_upper_max_x, right_lower_max_x + 20,
                f"`right` view nose must face RIGHT (-->), got upper_max_x={right_upper_max_x} vs lower_max_x={right_lower_max_x}",
            )

            # In `front` view, the lower +X left fin protrudes RIGHT; in `back` view, it mirrors LEFT
            ys_f, xs_f = np.where(m_front)
            ymid_f = (ys_f.min() + ys_f.max()) // 2
            self.assertGreater(int(xs_f[ys_f > ymid_f].max()), int(xs_f[ys_f < ymid_f].max()) + 12)
            ys_bk, xs_bk = np.where(m_back)
            ymid_bk = (ys_bk.min() + ys_bk.max()) // 2
            self.assertLess(int(xs_bk[ys_bk > ymid_bk].min()), int(xs_bk[ys_bk < ymid_bk].min()) - 12)

            # In `top` view, -Y nose protrudes DOWN (larger y); in `bottom` view, -Y nose protrudes UP (smaller y)
            ys_t, xs_t = np.where(m_top)
            xmid_t = (xs_t.min() + xs_t.max()) // 2
            self.assertGreater(int(ys_t[np.abs(xs_t - xmid_t) < 16].max()), int(ys_t.min() + (ys_t.max() - ys_t.min()) * 0.90))
            ys_bt, xs_bt = np.where(m_bot)
            xmid_bt = (xs_bt.min() + xs_bt.max()) // 2
            self.assertLess(int(ys_bt[np.abs(xs_bt - xmid_bt) < 16].min()), int(ys_bt.min() + (ys_bt.max() - ys_bt.min()) * 0.10))

            # 2. Synthesize distinct asymmetric color blueprints for `left` and `right` and run `apply_coloring`
            #    - `ref_left.png`  (nose LEFT <--): screen left (front -Y) = GREEN, screen right (back +Y) = YELLOW
            #    - `ref_right.png` (nose RIGHT -->): screen right (front -Y) = RED,  screen left (back +Y) = BLUE
            ref_dir = os.path.join(td, "refs_col")
            os.makedirs(ref_dir, exist_ok=True)

            def _make_split_ref(mask: np.ndarray, left_rgb, right_rgb, out_p: str) -> str:
                h, w = mask.shape
                ys, xs = np.where(mask)
                cx = (int(xs.min()) + int(xs.max())) // 2
                rgba = np.zeros((h, w, 4), dtype=np.uint8)
                rgba[:, :cx, :3] = left_rgb
                rgba[:, cx:, :3] = right_rgb
                rgba[:, :, 3] = np.where(mask, 255, 0).astype(np.uint8)
                Image.fromarray(rgba, mode="RGBA").save(out_p)
                return out_p

            ref_left_p = _make_split_ref(m_left, (40, 210, 60), (230, 215, 40), os.path.join(ref_dir, "ref_left.png"))
            ref_right_p = _make_split_ref(m_right, (45, 110, 230), (225, 45, 45), os.path.join(ref_dir, "ref_right.png"))
            refs_json = os.path.join(td, "refs.json")
            Path(refs_json).write_text(json.dumps({"left": ref_left_p, "right": ref_right_p}), encoding="utf-8")

            col_dir = os.path.join(td, "col_out")
            subprocess.run(
                [blender_exe, "--background", "--factory-startup", "--disable-autoexec", "--python-exit-code", "1",
                 "--python", lookdev_script, "--",
                 "--mode", "apply_coloring", "--fbx", fbx_path, "--ref_views_json", refs_json,
                 "--views", "left,right", "--out_dir", col_dir, "--resolution", "256", "--samples", "16", "--tex_size", "512"],
                check=True,
                capture_output=True,
                text=True,
            )

            ren_left_p = os.path.join(col_dir, "render_left.png")
            ren_right_p = os.path.join(col_dir, "render_right.png")
            arr_l = np.array(Image.open(ren_left_p).convert("RGBA"))
            arr_r = np.array(Image.open(ren_right_p).convert("RGBA"))

            # Verify `render_left.png`: front (screen LEFT) is GREEN, back (screen RIGHT) is YELLOW
            ml_fg = arr_l[:, :, 3] > 200
            ys_cl, xs_cl = np.where(ml_fg)
            cx_l = (int(xs_cl.min()) + int(xs_cl.max())) // 2
            l_front_rgb = arr_l[:, :, :3][ml_fg & (np.arange(256)[None, :] < cx_l - 8)].mean(axis=0)
            l_back_rgb = arr_l[:, :, :3][ml_fg & (np.arange(256)[None, :] > cx_l + 8)].mean(axis=0)
            self.assertGreater(l_front_rgb[1], l_front_rgb[0] + 40, f"Expected GREEN on left-front, got {l_front_rgb}")
            self.assertGreater(l_front_rgb[1], l_front_rgb[2] + 40, f"Expected GREEN on left-front, got {l_front_rgb}")
            self.assertGreater(l_back_rgb[0], l_back_rgb[2] + 50, f"Expected YELLOW on left-back, got {l_back_rgb}")
            self.assertGreater(l_back_rgb[1], l_back_rgb[2] + 50, f"Expected YELLOW on left-back, got {l_back_rgb}")

            # Verify `render_right.png`: front (screen RIGHT) is RED, back (screen LEFT) is BLUE
            mr_fg = arr_r[:, :, 3] > 200
            ys_cr, xs_cr = np.where(mr_fg)
            cx_r = (int(xs_cr.min()) + int(xs_cr.max())) // 2
            r_back_rgb = arr_r[:, :, :3][mr_fg & (np.arange(256)[None, :] < cx_r - 8)].mean(axis=0)
            r_front_rgb = arr_r[:, :, :3][mr_fg & (np.arange(256)[None, :] > cx_r + 8)].mean(axis=0)
            self.assertGreater(r_front_rgb[0], r_front_rgb[1] + 40, f"Expected RED on right-front, got {r_front_rgb}")
            self.assertGreater(r_front_rgb[0], r_front_rgb[2] + 40, f"Expected RED on right-front, got {r_front_rgb}")
            self.assertGreater(r_back_rgb[2], r_back_rgb[0] + 40, f"Expected BLUE on right-back, got {r_back_rgb}")
            self.assertGreater(r_back_rgb[2], r_back_rgb[1] + 25, f"Expected BLUE on right-back, got {r_back_rgb}")

            # Alignment should retain a high mean, but Blender versions may differ
            # in per-side color fidelity; a weak side must still block acceptance.
            sc_res = evaluate_model_stage(
                stage="coloring",
                ref_view_paths={"left": ref_left_p, "right": ref_right_p},
                render_view_paths={"left": ren_left_p, "right": ren_right_p},
                out_dir=os.path.join(td, "audit_col"),
                part_name="AsymPart",
                target_score=80.0,
                eval_size=256,
            )
            self.assertTrue(sc_res["ok"])
            self.assertGreaterEqual(sc_res["score"], 80.0, f"Expected aligned coloring score >= 80, got {sc_res}")
            weak_sides = [side for side in ("left", "right") if sc_res["view_scores"][side] < 80.0]
            self.assertEqual(sc_res["failed_views"], weak_sides, sc_res["failure_reasons"])
            self.assertEqual(sc_res["passed"], not weak_sides)

            # Control check: horizontally flipped renders (simulating the old reversed left/right camera bug) must fail by >25 pts
            flip_l_p = os.path.join(td, "flip_left.png")
            flip_r_p = os.path.join(td, "flip_right.png")
            Image.fromarray(arr_l[:, ::-1, :], mode="RGBA").save(flip_l_p)
            Image.fromarray(arr_r[:, ::-1, :], mode="RGBA").save(flip_r_p)
            flipped_res = evaluate_model_stage(
                stage="coloring",
                ref_view_paths={"left": ref_left_p, "right": ref_right_p},
                render_view_paths={"left": flip_l_p, "right": flip_r_p},
                out_dir=os.path.join(td, "audit_col_flipped"),
                part_name="AsymPartFlipped",
                target_score=80.0,
                eval_size=256,
            )
            self.assertFalse(flipped_res["passed"])
            self.assertGreater(sc_res["score"], flipped_res["score"] + 25.0)

    def test_clay_v3_rejects_flat_blank_orientation_swap_and_flags_white_pockets(self):
        with tempfile.TemporaryDirectory(prefix="mgem_clay_v3_") as td:
            ref_p = os.path.join(td, "ref_shield.png")
            good_p = os.path.join(td, "ren_good.png")
            flat_p = os.path.join(td, "ren_flat.png")

            ref_img = _draw_hard_surface_shield()
            good_img = ref_img.copy()
            good_img[:, :, :3] = cv2.GaussianBlur(good_img[:, :, :3], (3, 3), 0.4)
            flat_img = ref_img.copy()
            flat_img[ref_img[:, :, 3] > 0, :3] = (180, 180, 180)

            Image.fromarray(ref_img).save(ref_p)
            Image.fromarray(good_img).save(good_p)
            Image.fromarray(flat_img).save(flat_p)

            res_good = evaluate_model_stage(
                stage="clay",
                ref_view_paths={"front": ref_p},
                render_view_paths={"front": good_p},
                out_dir=os.path.join(td, "v3_good"),
                part_name="ShieldV3",
                target_score=88.0,
                eval_size=256,
            )
            res_flat = evaluate_model_stage(
                stage="clay",
                ref_view_paths={"front": ref_p},
                render_view_paths={"front": flat_p},
                out_dir=os.path.join(td, "v3_flat"),
                part_name="ShieldFlat",
                target_score=88.0,
                eval_size=256,
            )
            self.assertLess(res_flat["score"], 72.0)
            self.assertFalse(res_flat["passed"])
            self.assertLess(
                res_flat["metrics"]["surface_shading_pct"],
                res_good["metrics"]["surface_shading_pct"] - 15.0,
            )
            self.assertLess(res_flat["metrics"]["region_struct_min_pct"], 50.0)

            # Orientation swap test: identical 100% outer silhouette & upper half,
            # but vertical lower ribs swapped for horizontal lower ribs
            def _make_ribbed_plate(horizontal_lower: bool) -> np.ndarray:
                arr = np.zeros((256, 256, 4), dtype=np.uint8)
                arr[40:216, 40:216, :3] = (140, 146, 158)
                arr[40:216, 40:216, 3] = 255
                # Shared upper block details
                cv2.rectangle(arr, (68, 56), (188, 114), (70, 76, 88, 255), thickness=3)
                cv2.line(arr, (128, 56), (128, 114), (215, 222, 232, 255), thickness=3)
                if horizontal_lower:
                    for ry in range(138, 206, 16):
                        cv2.line(arr, (60, ry), (196, ry), (45, 50, 60, 255), thickness=4)
                        cv2.line(arr, (60, ry + 3), (196, ry + 3), (225, 230, 240, 255), thickness=2)
                else:
                    for rx in range(66, 198, 22):
                        cv2.line(arr, (rx, 134), (rx, 206), (45, 50, 60, 255), thickness=4)
                        cv2.line(arr, (rx + 3, 134), (rx + 3, 206), (225, 230, 240, 255), thickness=2)
                return arr

            vert_p = os.path.join(td, "plate_vert.png")
            horiz_p = os.path.join(td, "plate_horiz.png")
            Image.fromarray(_make_ribbed_plate(False)).save(vert_p)
            Image.fromarray(_make_ribbed_plate(True)).save(horiz_p)

            res_match = evaluate_model_stage(
                stage="clay",
                ref_view_paths={"back": vert_p},
                render_view_paths={"back": vert_p},
                out_dir=os.path.join(td, "v3_match"),
                part_name="PlateMatch",
                target_score=88.0,
                eval_size=256,
            )
            res_swap = evaluate_model_stage(
                stage="clay",
                ref_view_paths={"back": vert_p},
                render_view_paths={"back": horiz_p},
                out_dir=os.path.join(td, "v3_swap"),
                part_name="PlateSwap",
                target_score=88.0,
                eval_size=256,
            )
            self.assertGreaterEqual(res_match["score"] - res_swap["score"], 8.0)
            self.assertLess(res_swap["metrics"]["region_struct_min_pct"], 65.0)

            # Unpunched white pocket warning metric test
            pocket_ref = np.zeros((256, 256, 4), dtype=np.uint8)
            pocket_ref[40:216, 40:216, :3] = (55, 62, 74)
            pocket_ref[40:216, 40:216, 3] = 255
            pocket_ref[96:146, 96:146, :3] = (255, 255, 255)  # enclosed 50x50 unpunched white hole
            pocket_p = os.path.join(td, "pocket_ref.png")
            Image.fromarray(pocket_ref).save(pocket_p)
            res_pocket = evaluate_model_stage(
                stage="clay",
                ref_view_paths={"front": pocket_p},
                render_view_paths={"front": pocket_p},
                out_dir=os.path.join(td, "v3_pocket"),
                part_name="PocketWarn",
                target_score=88.0,
                eval_size=256,
            )
            self.assertGreaterEqual(res_pocket["metrics"]["unpunched_white_px"], 100)


if __name__ == "__main__":
    unittest.main()
