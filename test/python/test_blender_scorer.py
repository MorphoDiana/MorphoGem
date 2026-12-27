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

REPO_ROOT = str(Path(__file__).resolve().parents[2])
if REPO_ROOT not in sys.path:
    sys.path.insert(0, REPO_ROOT)

from atomic_blender_mcp import (
    OrthoCameraSpec,
    evaluate_model_stage,
    extract_part_color_palette,
    find_blender_executable,
    synthesize_pbr_maps_from_albedo,
)
from atomic_blender_mcp.lookdev_pipeline import (
    ORTHO_VIEW_DIRS,
    project_norm_coords_to_view_uv,
)
from atomic_blender_mcp.part_solver import OrthoZBufferRasterizer, _euler_xyz_matrix
from atomic_blender_mcp.strict_structure_scorer import _compute_surface_shading_map
from atomic_blender_mcp.vector_defect_scorer import _color_view, _coloring_v2, score_view_vector_5d


_BLENDER_TEST_ARGS = (
    '--background', '--factory-startup', '--offline-mode', '--disable-autoexec', '--python-exit-code', '1',
    '--python-expr', 'import sys; sys.dont_write_bytecode = True',
)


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
    def test_signed_relief_on_narrow_features(self):
        flat = np.full((128, 256), 128, np.uint8)
        ridge, pit = flat.copy(), flat.copy()
        ridge[:, 126:131], pit[:, 126:131] = 230, 26
        mask = np.ones_like(flat, bool)
        def score(ref, render):
            return _compute_surface_shading_map(ref, render, mask, mask, mask)[0]
        # Narrow enough that percentile normalization alone discards the feature.
        self.assertLess(score(ridge, pit), score(ridge, ridge))
        self.assertLess(score(flat, pit), score(flat, flat))

    def test_blurred_paint_loses_sharpness_and_fold_alignment(self):
        ids = np.ones((128, 128), np.int32)
        normals = np.zeros((*ids.shape, 3), np.float32)
        normals[..., 2] = 1
        depth = np.full(ids.shape, 10., np.float32)
        depth[:, 64:] += 20
        solid = np.full((*ids.shape, 3), 65, np.uint8)
        stripe = solid.copy()
        stripe[:, 64:] = 190
        def view(ref, render):
            rgba = cv2.cvtColor(render, cv2.COLOR_RGB2RGBA)
            return _color_view(ref, ids > 0, rgba, (ids, normals, depth))
        self.assertEqual(view(solid, solid)['struct_align_pct'], 100.)
        self.assertEqual(view(stripe, stripe)['sharpness_pct'], 100.)
        blurred = view(stripe, cv2.GaussianBlur(stripe, (0, 0), 7.))
        self.assertEqual(blurred['struct_align_pct'], 0.)
        self.assertLess(blurred['sharpness_pct'], 45.)
        def score(row):
            return _coloring_v2([row], {}, 100.)['coloring_v2_score']
        self.assertLess(score(blurred), score(dict(blurred, sharpness_pct=45.)))

    def test_projection_white_studio_holes_and_color_border(self):
        from atomic_blender_mcp.agent_coloring import _prepare_projection_rgba
        for value in (255, 124):
            rgba = np.full((1024, 1024, 4), 255, np.uint8)
            rgba[..., :3] = value
            rgba[272:752, 272:752, :3] = 48
            rgba[400:450, 400:450, :3] = 255
            clean = _prepare_projection_rgba(rgba)
            self.assertEqual(cv2.boundingRect(clean[..., 3]), (272, 272, 480, 480))
            self.assertEqual(clean[420, 420, 3], 0)
        rgba[:, :512, :3] = (200, 50, 25)
        rgba[:, 512:, :3] = (30, 80, 220)
        np.testing.assert_array_equal(_prepare_projection_rgba(rgba), rgba)
        self.assertFalse({'iso', 'iso_back', 'underside'} & ORTHO_VIEW_DIRS.keys())

    def test_blender_weighted_projection(self):
        blender = find_blender_executable()
        if not blender:
            self.skipTest('Requires Blender')
        with tempfile.TemporaryDirectory() as td:
            code = """
import subprocess, sys, bpy, numpy as np
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0, sys.argv[-2])
import agent_coloring
from lookdev_pipeline import _save_rgb_u8, _load_rgba_u8
folder = Path(sys.argv[-1])
cube = bpy.data.objects['Cube']
paths = {}
for name, color, weight in [('a', (180, 40, 60), 1), ('b', (20, 80, 180), 3), ('c', (10, 230, 10), 0)]:
    path = str(folder/(name+'.png'))
    frame = np.full((128, 128, 3), 255, np.uint8)
    frame[30:98, 30:98] = color
    _save_rgb_u8(frame, path)
    paths[name] = path if name == 'a' else dict(path=path, weight=weight)
directions = {v: ((0, -1, 0), None) for v in paths}
def load(path):
    assert not path.endswith('c.png')
    return _load_rgba_u8(path)
# A standalone Blender test has no desktop Vision launcher. Run the actual
# completion worker with the test interpreter, without changing the runtime guard.
def complete(atlas, object_ids, covered, observed, downward, height):
    source, result = folder/'source.npz', folder/'completed.npy'
    np.savez(source, atlas=atlas, object_ids=object_ids, covered=covered, observed=observed,
             downward=downward, height=height)
    worker = Path(agent_coloring.__file__).with_name('agent_coloring_complete.py')
    subprocess.run([sys.argv[-3], '-B', str(worker), str(source), str(result)], check=True, timeout=60)
    return np.load(result, allow_pickle=False), covered & ~observed
out = str(folder/'atlas.png')
with patch.object(agent_coloring, '_complete_atlas', complete):
    stats = agent_coloring.project_atlas([cube], paths, out, 128, directions, lambda x,y,z,v: (x, 1-z), load, _save_rgb_u8)
assert stats['projected_texels'] > 500, stats
pixels = _load_rgba_u8(out)[..., :3]
# A 3:1 confidence ratio and conflicting colors must select the dominant
# observation. Feathering is reserved for similar colors with close scores.
assert (np.abs(pixels.astype(int) - [20, 80, 180]).max(axis=2) < 2).sum() > 500
assert not (np.abs(pixels.astype(int) - [60, 70, 150]).max(axis=2) < 2).any()
"""
            proc = subprocess.run([blender, *_BLENDER_TEST_ARGS, '--python-expr', code, '--', sys.executable,
                                   str(Path(REPO_ROOT)/'atomic_blender_mcp'), td],
                                  capture_output=True, timeout=120)
            self.assertEqual(proc.returncode, 0, (proc.stdout+proc.stderr).decode(errors='replace'))

    def test_blender_per_texel_projection_and_pbr_fbx_roundtrip(self):
        """A single face retains both colors; FBX keeps direct channels, the snapshot keeps AO."""
        blender = find_blender_executable()
        if not blender:
            self.skipTest('Requires Blender')
        with tempfile.TemporaryDirectory() as td:
            code = """
import bpy, json, sys, numpy as np
from pathlib import Path
sys.path.insert(0, sys.argv[-2])
import lookdev_pipeline as lp
folder = Path(sys.argv[-1])
cube = bpy.data.objects['Cube']
frame = np.full((128, 128, 3), 255, np.uint8)
frame[20:108, 20:64] = (96, 118, 146)
frame[20:108, 64:108] = (230, 178, 56)
ref = str(folder/'ref.png')
lp._save_rgb_u8(frame, ref)
stats = {}
atlas = lp.project_multiview_albedo_texture([cube], {'front': {'path': ref}}, str(folder/'paint.png'), 128, stats=stats)
assert 0 < stats['projected_texels'] < stats['covered_texels']
assert stats['atlas_coverage_pct'] == 100. * stats['projected_texels'] / 128**2
pixels = lp._load_rgba_u8(atlas)[..., :3]
for rgb in [(96, 118, 146), (230, 178, 56)]:
    assert (np.abs(pixels.astype(int) - rgb).max(axis=2) < 2).sum() > 200, rgb
src, out = folder/'source.fbx', folder/'result.fbx'
bpy.ops.export_scene.fbx(filepath=str(src), path_mode='COPY', embed_textures=False)
sys.argv = ['test', '--', '--mode', 'apply_material', '--auto_pbr_maps', '--fbx', str(src),
            '--out_fbx', str(out), '--out_dir', str(folder), '--stage', 'material', '--views', '']
lp._cli_main()
manifest = json.loads((folder/'blender_render_manifest.json').read_text(encoding='utf-8'))
maps = manifest['pbr_maps'][0]
assert all(Path(maps[k]).is_file() for k in ('metallic', 'roughness', 'bump', 'emissive'))
def shader():
    tree = bpy.data.objects['Cube'].active_material.node_tree
    return next(n for n in tree.nodes if n.type == 'BSDF_PRINCIPLED')
bsdf = shader()
assert bsdf.inputs['Base Color'].links[0].from_node.get('mg_lookdev_ao')
assert bsdf.inputs['Normal'].links[0].from_node.type == 'BUMP'
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.fbx(filepath=str(out), use_image_search=False)
bsdf = shader()
channels = {name: bsdf.inputs[name].links[0].from_node for name in ('Base Color', 'Metallic', 'Roughness', 'Emission Color')}
assert all(n.type == 'TEX_IMAGE' and Path(bpy.path.abspath(n.image.filepath)).is_file() for n in channels.values())
assert Path(channels['Base Color'].image.filepath).name == 'paint.png'
# The Agent may be asked to decorate that FBX again. Keep the imported links and wrap only once.
cube = bpy.data.objects['Cube']
assert lp.apply_dual_scale_stylized_pbr([cube], agent_snapshot=True, pbr_maps=maps) == 1
assert lp.apply_dual_scale_stylized_pbr([cube], agent_snapshot=True, pbr_maps=maps) == 0
for key, old in channels.items():
    new = bsdf.inputs[key].links[0].from_node
    if key in ('Base Color', 'Roughness'):
        new = new.inputs[6 if key == 'Base Color' else 2].links[0].from_node
    assert new == old, key
"""
            proc = subprocess.run([blender, *_BLENDER_TEST_ARGS, '--python-expr', code, '--',
                                   str(Path(REPO_ROOT)/'atomic_blender_mcp'), td],
                                  capture_output=True, timeout=120)
            self.assertEqual(proc.returncode, 0, (proc.stdout+proc.stderr).decode(errors='replace'))

    def test_mirror_world_axes_and_textures(self):
        blender = find_blender_executable()
        if not blender:
            self.skipTest("Requires Blender")
        cmd = [blender, *_BLENDER_TEST_ARGS]

        def run(*args):
            proc = subprocess.run([*cmd, *map(str, args)], capture_output=True, timeout=120)
            self.assertEqual(proc.returncode, 0, (proc.stdout+proc.stderr).decode(errors='replace'))

        with tempfile.TemporaryDirectory() as td:
            source = Path(td)/'original.fbx'
            Image.new('RGB', (8, 8), 'orange').save(source.with_suffix('.png'))
            run('--python-expr', """
import bpy, sys
from pathlib import Path
src = Path(sys.argv[-1])
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.object.empty_add(location=(3, 1, -2))
root = bpy.context.object
root.rotation_euler = (.25, .4, .2)
bpy.ops.mesh.primitive_cube_add()
obj = bpy.context.object
obj.parent = root
obj.location = (1, -2, 3)
obj.data.uv_layers.active.name = 'UV_LookDev'
mat = bpy.data.materials.new('paint')
mat.use_nodes = True
nodes = mat.node_tree.nodes
tex = nodes.new('ShaderNodeTexImage')
tex.image = bpy.data.images.load(str(src.with_suffix('.png')))
mat.node_tree.links.new(tex.outputs[0], nodes['Principled BSDF'].inputs['Base Color'])
obj.data.materials.append(mat)
other = obj.copy()
bpy.context.collection.objects.link(other)
other.location = (-4, 6, 1)
bpy.ops.export_scene.fbx(filepath=str(src), path_mode='COPY', bake_anim=False)
""", '--', source)
            for axis in 'xyz':
                out = Path(td)/axis
                run('-P', Path(REPO_ROOT)/'atomic_blender_mcp'/'agent_mirror_part.py', '--',
                    source, out, *([] if axis == 'x' else ['axis='+axis]))
                report = json.loads((out/'mirror.json').read_text())
                self.assertEqual((report['faces'], report['axis']), (12, axis))
                self.assertTrue((out/'model.fbm'/'original.png').is_file())
                self.assertTrue((out/'model.blend').is_file())
            run('--python-expr', """
import bpy, sys, numpy as np
from pathlib import Path
src = Path(sys.argv[-1])
def read(path):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.fbx(filepath=str(path), use_image_search=False)
    bpy.context.view_layer.update()
    coords = {}
    for o in bpy.context.scene.objects:
        if o.type != 'MESH':
            continue
        assert o.parent and o.matrix_world.determinant() > 0
        assert 'UV_LookDev' in o.data.uv_layers
        assert all(f.center.dot(f.normal) > 0 for f in o.data.polygons)
        img = next(n.image for n in o.data.materials[0].node_tree.nodes if n.type == 'TEX_IMAGE')
        assert Path(bpy.path.abspath(img.filepath)).resolve().parent == path.with_suffix('.fbm').resolve()
        coords[o.name] = np.array([o.matrix_world @ v.co for v in o.data.vertices])
    assert len(coords) == 2
    return coords
original = read(src)
for i, axis in enumerate('xyz'):
    actual = read(src.parent/axis/'model.fbx')
    for name, xyz in original.items():
        expected = xyz.copy()
        expected[:, i] *= -1
        distances = np.linalg.norm(expected[:, None, :]-actual[name][None, :, :], axis=2)
        assert distances.min(1).max() < 1.e-4, (axis, expected, actual[name])
""", '--', source)

    def test_three_pixel_tolerance(self):
        with tempfile.TemporaryDirectory() as td:
            paths = [str(Path(td)/f'{i}.png') for i in (0, 3, 12)]
            for path, dx in zip(paths, (0, 3, 12)):
                image = np.zeros((512, 512, 4), np.uint8)
                image[60:450, 80+dx:400+dx] = (100, 100, 100, 255)
                Image.fromarray(image).save(path)
            for path in paths[1:]:
                report = evaluate_model_stage('clay', {'front': paths[0]}, {'front': path}, td,
                                              normalize_bbox=False)
                for key in ('sil_match_3px_pct', 'caliper_3px_pct'):
                    self.assertEqual(report['metrics'][key] == 100, path == paths[1])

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
                [blender_exe, *_BLENDER_TEST_ARGS, "--python", build_py, "--", fbx_path],
                check=True,
                capture_output=True,
                text=True,
            )
            self.assertTrue(os.path.isfile(fbx_path))

            # 1. Render all 6 clay orthographic views via lookdev_pipeline.py
            clay_dir = os.path.join(td, "clay_out")
            subprocess.run(
                [blender_exe, *_BLENDER_TEST_ARGS, "--python", lookdev_script, "--",
                 "--mode", "render_stage", "--fbx", fbx_path, "--stage", "clay",
                 "--views", "front,left,right,back,top,bottom,iso,iso_back,underside",
                 "--out_dir", clay_dir, "--resolution", "256", "--samples", "16"],
                check=True,
                capture_output=True,
                text=True,
            )

            geometry_script = str(Path(REPO_ROOT)/'atomic_blender_mcp'/'agent_geometry.py')
            subprocess.run([blender_exe, *_BLENDER_TEST_ARGS, '-P', geometry_script, '--',
                            fbx_path, clay_dir, 'iso_back,underside'], check=True, capture_output=True)
            for view in ('iso_back', 'underside'):
                with np.load(Path(clay_dir)/f'{view}.npz') as data:
                    inside = data['ids'] > 0
                    self.assertTrue(inside.any())
                    self.assertTrue(np.isfinite(data['depth'][inside]).all())
                    self.assertTrue((data['normals'][..., 2][inside] >= 0).all())

            def _load_mask(p: str) -> np.ndarray:
                return np.array(Image.open(p).convert("RGBA"))[:, :, 3] > 32

            for view in ("iso", "iso_back", "underside"):
                self.assertTrue(_load_mask(os.path.join(clay_dir, f"render_{view}.png")).any())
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
                [blender_exe, *_BLENDER_TEST_ARGS, "--python", lookdev_script, "--",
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

            # Quantitative coloring stage scorer must pass cleanly with aligned left/right views!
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
            self.assertTrue(sc_res["passed"])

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

    def test_opaque_midgray_backdrop_and_painted_stripes_do_not_corrupt_clay_score(self):
        """Regression test: opaque #808080 backdrop behind gray armor + flat yellow/cyan paint stripes on clay."""
        with tempfile.TemporaryDirectory(prefix="mgem_gray_bg_") as td:
            size = 256
            # Reference: opaque #808080 studio gray backdrop + steel-gray fortress block (RGB ~ 118..134, within 22 of 128!)
            ref_rgb = np.full((size, size, 3), 128, dtype=np.uint8)
            # Crisp dark metallic outline + interior shaded gray armor overlapping #808080 luminance
            cv2.rectangle(ref_rgb, (44, 48), (212, 212), (58, 66, 82), thickness=-1)
            xs = np.linspace(-1.0, 1.0, 160, dtype=np.float32)[None, :]
            armor_gray = np.clip(124.0 + 18.0 * xs, 96, 152).astype(np.uint8)
            ref_rgb[52:208, 48:208, 0] = armor_gray - 6
            ref_rgb[52:208, 48:208, 1] = armor_gray
            ref_rgb[52:208, 48:208, 2] = np.clip(armor_gray.astype(np.int16) + 12, 0, 255).astype(np.uint8)
            # True geometric bevel groove across center
            cv2.rectangle(ref_rgb, (76, 80), (180, 140), (52, 58, 70), thickness=3)
            # High-chroma painted yellow hazard stripes & cyan glowing strip (not 3D relief)
            cv2.rectangle(ref_rgb, (60, 158), (196, 168), (230, 178, 45), thickness=-1)
            cv2.rectangle(ref_rgb, (60, 180), (196, 188), (56, 215, 255), thickness=-1)
            # Enclosed open archway showing #808080 backdrop at bottom center
            cv2.rectangle(ref_rgb, (104, 152), (152, 212), (48, 52, 62), thickness=3)
            ref_rgb[155:213, 107:149, :] = 128

            # Clay 3D render: RGBA transparent bg, monochrome gray clay with archway frame + recessed rear wall behind archway
            ren_rgba = np.zeros((size, size, 4), dtype=np.uint8)
            ren_rgba[48:213, 44:213, 3] = 255
            clay_shade = np.clip(132.0 + 18.0 * np.linspace(-1.0, 1.0, 169, dtype=np.float32)[None, :], 95, 165).astype(np.uint8)
            for c in range(3):
                ren_rgba[48:213, 44:213, c] = clay_shade
            cv2.rectangle(ren_rgba, (44, 48), (212, 212), (72, 72, 76, 255), thickness=3)
            cv2.rectangle(ren_rgba, (76, 80), (180, 140), (68, 68, 72, 255), thickness=3)
            # Open archway frame + darker recessed inner courtyard rear wall visible inside archway
            cv2.rectangle(ren_rgba, (104, 152), (152, 212), (55, 55, 60, 255), thickness=3)
            ren_rgba[155:213, 107:149, :3] = 88

            ref_p = os.path.join(td, "ref_opaque_gray.png")
            ren_p = os.path.join(td, "ren_clay.png")
            Image.fromarray(ref_rgb, mode="RGB").save(ref_p)
            Image.fromarray(ren_rgba, mode="RGBA").save(ren_p)

            res = evaluate_model_stage(
                stage="clay",
                ref_view_paths={"front": ref_p},
                render_view_paths={"front": ren_p},
                out_dir=os.path.join(td, "audit_gray_bg"),
                part_name="FortressWall",
                target_score=85.0,
                eval_size=256,
            )
            self.assertTrue(res["ok"])
            self.assertGreaterEqual(res["metrics"]["sil_pct"], 94.0, f"Expected clean silhouette without Swiss-cheese holes, got {res['metrics']}")
            self.assertLessEqual(res["metrics"]["hd95_px"], 6.0, f"Expected low outer HD95 without internal hole pollution, got {res['metrics']}")
            self.assertGreaterEqual(res["score"], 85.0, f"Expected high clay score despite painted stripes & doorway rear wall, got {res['metrics']}")

            # Repeated 22x22 genuine grille openings on opaque white backdrop + symmetric micro-hole invariance
            grille_ref = np.full((512, 512, 3), 255, dtype=np.uint8)
            grille_ren = np.zeros((512, 512, 4), dtype=np.uint8)
            grille_ref[64:448, 64:448, :] = (112, 118, 128)
            grille_ren[64:448, 64:448, :3] = (112, 118, 128)
            grille_ren[64:448, 64:448, 3] = 255
            for r in range(8):
                for c in range(8):
                    y0, x0 = 84 + r * 44, 84 + c * 44
                    grille_ref[y0:y0 + 22, x0:x0 + 22, :] = 255
                    grille_ren[y0:y0 + 22, x0:x0 + 22, :] = 0
            # Also add identical 1px micro-pinholes to ensure symmetric micro-hole boundary handling
            for k in range(20):
                py_h, px_h = 74 + k * 16, 74
                grille_ren[py_h, px_h, 3] = 0
            g_ref_p = os.path.join(td, "grille_ref.png")
            g_ren_p = os.path.join(td, "grille_ren.png")
            Image.fromarray(grille_ref, mode="RGB").save(g_ref_p)
            Image.fromarray(grille_ren, mode="RGBA").save(g_ren_p)
            res_grille = evaluate_model_stage(
                stage="clay",
                ref_view_paths={"front": g_ref_p},
                render_view_paths={"front": g_ren_p},
                out_dir=os.path.join(td, "audit_grille"),
                part_name="Grille",
                target_score=90.0,
                eval_size=512,
            )
            self.assertGreaterEqual(res_grille["metrics"]["sil_pct"], 98.0, f"Expected grille openings preserved: {res_grille['metrics']}")
            self.assertLessEqual(res_grille["metrics"]["hd95_px"], 2.5, f"Expected tight grille HD95: {res_grille['metrics']}")
            self.assertGreaterEqual(res_grille["score"], 92.0, f"Expected grille score >= 92: {res_grille['metrics']}")

    def test_unicode_chinese_path_scoring(self):
        """Verify PIL-backed scorer handles Chinese project paths on Windows cleanly."""
        with tempfile.TemporaryDirectory(prefix="mgem_cn_") as td:
            cn_dir = Path(td) / "新角色_中文路径测试" / "输出图"
            cn_dir.mkdir(parents=True, exist_ok=True)
            ref_p = str(cn_dir / "参考_front.png")
            ren_p = str(cn_dir / "渲染_front.png")
            img = _draw_hard_surface_shield(base_rgb=(85, 130, 185))
            Image.fromarray(img).save(ref_p)
            Image.fromarray(img).save(ren_p)

            res = evaluate_model_stage(
                stage="coloring",
                ref_view_paths={"front": ref_p},
                render_view_paths={"front": ren_p},
                out_dir=str(cn_dir / "打分结果"),
                part_name="中文路径装甲",
                target_score=86.0,
                eval_size=256,
            )
            self.assertTrue(res["ok"])
            self.assertTrue(res["passed"])
            self.assertTrue(os.path.isfile(res["board_path"]))

    def test_matte_finish_separates_resampling_fringe_from_actual_relief(self):
        mask = np.zeros((128, 128), bool)
        mask[16:112, 16:112] = True
        ref = np.full((*mask.shape, 3), (241, 243, 255), np.uint8)
        ref[mask] = (18, 146, 132)
        render = np.dstack([ref, mask.astype(np.uint8) * 255])
        # A single antialiased rim at the silhouette survives bbox resampling.
        rim = mask & ~cv2.erode(mask.astype(np.uint8), np.ones((3, 3), np.uint8)).astype(bool)
        render[rim, :3] = (131, 201, 193)

        def scores(candidate):
            return score_view_vector_5d('front', ref, mask, candidate, stage_mode='material')['scores']

        matte = scores(render)
        self.assertGreaterEqual(matte['bump_pct'], 99)
        self.assertGreaterEqual(matte['edge_pct'], 99)
        groove = render.copy()
        groove[30:95, 76:80, :3] = (4, 52, 43)
        groove[30:95, 80:82, :3] = (114, 225, 219)
        defect = scores(groove)
        self.assertLess(defect['bump_pct'], 50)
        self.assertLess(defect['edge_pct'], 50)
        self.assertLess(defect['spec_pct'], matte['spec_pct'] - 10)
        wrong = render.copy()
        wrong[mask, :3] = (155, 60, 23)
        self.assertLess(scores(wrong)['col_pct'], 40)

    def test_matte_finish_does_not_rank_quantization_noise_as_highlights(self):
        mask = np.ones((96, 96), bool)
        ref = np.full((*mask.shape, 3), 120, np.uint8)
        ref[::2] += 1
        ren = np.dstack((ref[::-1], np.full(mask.shape, 255, np.uint8)))
        def spec():
            return score_view_vector_5d('front', ref, mask, ren, stage_mode='material')['scores']['spec_pct']
        self.assertGreater(spec(), 95)
        ren[40:50, 20:75, :3] = 235
        self.assertLess(spec(), 75)

    def test_material_stage_lighting_decoupling_and_chroma_guard(self):
        """Material stage tolerates Cycles/AgX contrast while still catching genuine chromaticity errors."""
        with tempfile.TemporaryDirectory(prefix="mgem_mat_luma_") as td:
            ref_p = os.path.join(td, "ref.png")
            lit_ok_p = os.path.join(td, "lit_ok.png")
            wrong_hue_p = os.path.join(td, "wrong_hue.png")

            ref = _draw_hard_surface_shield(base_rgb=(68, 124, 196), accent_rgb=(218, 172, 68))
            Image.fromarray(ref).save(ref_p)

            # Simulate strong studio contrast shift on matching hue
            lit = ref.copy()
            f_rgb = lit[:, :, :3].astype(np.float32)
            # Darken mid/low tones while keeping chromaticity ratios intact
            ys = np.linspace(-1.0, 1.0, lit.shape[0], dtype=np.float32)[:, None, None]
            lit[:, :, :3] = np.clip(f_rgb * (0.68 - 0.14 * ys), 0, 255).astype(np.uint8)
            Image.fromarray(lit).save(lit_ok_p)

            wrong = _draw_hard_surface_shield(base_rgb=(212, 58, 48), accent_rgb=(50, 210, 90))
            Image.fromarray(wrong).save(wrong_hue_p)

            res_ok = evaluate_model_stage(
                stage="material",
                ref_view_paths={"front": ref_p},
                render_view_paths={"front": lit_ok_p},
                out_dir=os.path.join(td, "mat_luma_ok"),
                part_name="LitMatch",
                target_score=80.0,
                eval_size=256,
            )
            self.assertTrue(res_ok["ok"])
            self.assertGreaterEqual(res_ok["metrics"]["col_pct"], 86.0)
            self.assertTrue(res_ok["passed"])

            # Only material color scoring is light-compensated. Agent evidence stays raw in both stages.
            flat = evaluate_model_stage(
                "coloring", {"front": ref_p}, {"front": lit_ok_p}, os.path.join(td, "flat"), eval_size=256,
            )
            self.assertLess(flat["metrics"]["col_pct"], res_ok["metrics"]["col_pct"] - 20.0)
            for key in ("mean_delta_e", "core_delta_e", "mean_chroma_delta_e", "sil_match_6px_pct"):
                self.assertEqual(flat["metrics"][key], res_ok["metrics"][key])
            self.assertGreater(res_ok["metrics"]["core_delta_e"], 10.5)

            res_bad = evaluate_model_stage(
                stage="material",
                ref_view_paths={"front": ref_p},
                render_view_paths={"front": wrong_hue_p},
                out_dir=os.path.join(td, "mat_luma_bad"),
                part_name="HueMismatch",
                target_score=80.0,
                eval_size=256,
            )
            self.assertFalse(res_bad["passed"])
            self.assertLess(res_bad["metrics"]["col_pct"], 55.0)
            self.assertTrue(any(d.get("dominant_cause") == "COLOR_DELTA_E" for d in res_bad["defects"]))

    def test_pbr_map_synthesizer_emissive_component_filter(self):
        """PBR map synthesizer filters oversized false-positive cyan pockets while preserving thin LEDs."""
        with tempfile.TemporaryDirectory(prefix="mgem_pbr_syn_") as td:
            alb_p = os.path.join(td, "T_Albedo_test.png")
            arr = np.full((256, 256, 3), (96, 118, 146), dtype=np.uint8)  # Cold steel base
            # 1. Oversized 72x72 cyan pocket -> should be dropped by connected-component guard
            arr[20:92, 20:92] = (40, 205, 255)
            # 2. Thin 6x44 electric cyan LED strip -> should be kept as emissive
            arr[140:184, 150:156] = (40, 215, 255)
            # 3. Ochre yellow enamel paint strip -> lower metallic, higher paint roughness
            arr[140:160, 40:90] = (230, 178, 56)
            Image.fromarray(arr, mode="RGB").save(alb_p)

            res = synthesize_pbr_maps_from_albedo(alb_p, os.path.join(td, "pbr_out"), prefix="unit")
            for k in ("metallic", "roughness", "bump", "emissive"):
                self.assertTrue(os.path.isfile(res[k]), f"Missing generated PBR map: {k}")

            ems = np.array(Image.open(res["emissive"]).convert("RGB"))
            met = np.array(Image.open(res["metallic"]).convert("L"))
            # Center of oversized false-positive cyan block must be suppressed
            self.assertLess(int(ems[56, 56, 2]), 15)
            # Thin LED strip must remain bright cyan emissive
            self.assertGreater(int(ems[162, 153, 2]), 150)
            # Cold steel has higher metallic than yellow enamel paint
            self.assertGreater(int(met[200, 200]), int(met[150, 65]) + 35)


if __name__ == "__main__":
    unittest.main()
