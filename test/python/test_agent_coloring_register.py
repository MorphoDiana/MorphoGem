"""Vision-only registration regressions. No Blender or SciPy required."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import cv2
import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'atomic_blender_mcp'))
import agent_coloring_register as reg
import agent_coloring as coloring
import agent_geometry as geometry


class GeometryEvidenceTests(unittest.TestCase):
    def test_visibility_across_views_and_reversible_normals(self):
        parts = [dict(id=i, name=name, triangles=count) for i, (name, count) in
                 enumerate([('shell', 25), ('buried', 12), ('tiny', 11), ('visible', 12)], 1)]

        def scene(src, out):
            (out/'scene_bounds.json').write_text(json.dumps(dict(total_triangles=60)))
            return None, None, None, parts

        def project(tree, points, owners, view, size):
            ids = np.zeros((size, size), np.int32)
            ids[0, :8] = 4
            ids[1, :7 if view == 'front' else 8] = 2
            ids[2, :5 if view == 'front' else 12] = 1
            normals = np.zeros((*ids.shape, 3), np.float32)
            normals[ids > 0, 2] = 1.
            if view == 'front':
                normals[ids == 1] = [.6, 0, -.8]
            return ids, normals, (ids > 0).astype(np.float32)

        with tempfile.TemporaryDirectory() as tmp, patch.object(geometry, 'scene_meshes', scene), \
                patch.object(geometry, 'project', project):
            root = Path(tmp)
            geometry.main(['mesh.fbx', tmp, 'front,back'])
            result = json.loads((root/'parts.json').read_text())
            self.assertEqual([p['visible_px'] for p in result], [17, 15, 0, 16])
            self.assertEqual([p['buried'] for p in result], [False, True, False, False])
            self.assertEqual(result[1]['visible_views'], ['front', 'back'])
            self.assertEqual(result[2]['visible_views'], [])
            bounds = json.loads((root/'scene_bounds.json').read_text())
            self.assertEqual(bounds['buried_parts'], ['buried'])
            self.assertEqual(bounds['buried_face_pct'], 20.)
            self.assertEqual(bounds['backface_hit_px'], 5)
            self.assertAlmostEqual(bounds['flipped_normal_pct'], 500 / 48, places=5)
            with np.load(root/'front.npz') as data:
                self.assertEqual(data['ids'].shape, (1024, 1024))
                np.testing.assert_array_equal(data['backface_mask'], data['ids'] == 1)
                np.testing.assert_allclose(data['normals'][2, 0], [-.6, 0, .8])


class SilhouetteColorTests(unittest.TestCase):
    @staticmethod
    def fringe():
        # An upscaled white-background sheet can retain a pale outline
        # several pixels inside the fully opaque part of the alpha ramp.
        rgba = np.zeros((24, 64, 4), np.uint8)
        rgba[:, 8:] = [30, 148, 135, 255]
        rgba[:, 6:11] = [[165, 224, 220, 111], [161, 220, 214, 163],
                         [147, 209, 204, 230], [132, 206, 200, 255], [93, 179, 172, 255]]
        return rgba

    def test_matte_inside_opaque_band_is_removed_only_on_the_projection_copy(self):
        for turn in range(4):
            src = np.rot90(self.fringe(), turn)
            saved = src.copy()
            cleaned = reg._remove_white_fringe(src)
            np.testing.assert_array_equal(src, saved)
            np.testing.assert_array_equal(cleaned[..., 3], saved[..., 3])
            want = self.fringe()
            want[:, 8:10, :3] = [30, 148, 135]
            np.testing.assert_array_equal(cleaned, np.rot90(want, turn))

    def test_white_trim_thin_features_and_real_paint_are_preserved(self):
        for kind in ('white', 'colored', 'thin', 'stripe', 'opaque', 'varying'):
            src = self.fringe()
            if kind == 'white':
                src[:, 8:10, :3] = [245, 248, 246]
            if kind == 'colored':
                src[:, 8:10, :3] = [216, 132, 35]
            if kind == 'thin':
                src[:, 11:13] = 0
            if kind == 'stripe':
                src[:, 9:11, :3] = [30, 148, 135]
            if kind == 'opaque':
                src[..., 3] = 255
            if kind == 'varying':
                src[:, 13, :3] = [40, 167, 175]
            np.testing.assert_array_equal(reg._remove_white_fringe(src), src, err_msg=kind)


class RegistrationTests(unittest.TestCase):
    def setUp(self):
        self.ids = np.zeros((512, 512), np.int32)
        self.ids[90:420, 110:390] = 1
        self.normals = np.zeros((512, 512, 3), np.float32)
        self.normals[..., 2] = 1
        self.depth = self.ids.astype(np.float32) * 430
        self.rgba = np.zeros((512, 512, 4), np.uint8)
        self.rgba[self.ids > 0] = [150, 20, 90, 255]

    def test_camera_roundtrip_all_views(self):
        bounds = dict(min=[-1, 2, 6], max=[3, 10, 8])
        center = np.array([1., 6., 7.])
        for name, right in dict(front=[1, 0, 0], back=[-1, 0, 0], left=[0, 1, 0],
                                right=[0, -1, 0], side=[0, -1, 0], top=[1, 0, 0],
                                bottom=[1, 0, 0]).items():
            camera = reg.camera_for(name, bounds, size=512)
            self.assertEqual(camera['right'], right)
            self.assertEqual(camera['span'], 4 if name in ('front', 'back') else 8)
            facing = np.array(camera['facing'])
            near = center + facing * abs(facing @ [2, 4, 1])
            p = near + camera['step'] * (2.5*np.array(right) - 4.5*np.array(camera['up']))
            np.testing.assert_allclose(coloring._camera_pixels(p[None], camera), [[258], [260], [430]])

    def test_native_resolution_registration(self):
        ids = self.ids.repeat(2, 0).repeat(2, 1)
        normals = self.normals.repeat(2, 0).repeat(2, 1)
        depth = ids.astype(np.float32) * 860
        depth[:, 360:420] -= 48
        depth[:, 300:320] -= 14
        rgba = self.rgba.repeat(2, 0).repeat(2, 1)
        pixels, meta, stats = reg.register_view(rgba, ids, normals, depth)
        self.assertEqual(pixels.shape, (1024, 1024, 4))
        self.assertEqual(stats['coarse_iou'], 1.)
        self.assertFalse(meta['rejected_mask'].any())
        np.testing.assert_array_equal(np.flatnonzero(meta['bleed_guard'][480]), np.r_[355:360, 420:425])
        cam = reg.camera_for('front', dict(min=[-1]*3, max=[1]*3))
        self.assertEqual(cam['size'], 1024)
        self.assertAlmostEqual(cam['span'] / cam['step'], 860.)
        with self.assertRaises(ValueError):
            reg.register_view(rgba, ids[:-1], normals[:-1], depth[:-1])
        with self.assertRaises(ValueError):
            reg.register_view(rgba, ids, normals[..., :2], depth)

    def test_flow_and_depth_barriers(self):
        self.ids[:, 250:300] = 2
        self.depth[90:420, 180:210] -= 24
        self.depth[90:420, 150:160] -= 7
        self.normals[200:220, 130:140] = [0, 1, 0]
        barrier, crease, guard = reg.geometry_edges(self.ids, self.depth, self.normals)
        self.assertTrue(crease[200, 135])
        self.assertTrue(barrier[240, [179, 180, 209, 210, 249, 250]].all())
        np.testing.assert_array_equal(np.flatnonzero(guard[240]), np.r_[177:180, 210:213])
        self.assertFalse(barrier[240, 145:165].any())
        raw = np.zeros((512, 512, 2), np.float32)
        raw[..., 0] = 18
        raw[275, 340] = 50
        flow, bad = reg.bounded_flow(raw, barrier)
        self.assertFalse(flow.any())
        # Exercise the barrier and fold checks independently of the default cap.
        flow, bad = reg.bounded_flow(raw, barrier, limit=22.)
        self.assertTrue(bad[275, 340])
        self.assertFalse(flow[275, 340].any())
        self.assertFalse(flow[barrier].any())
        self.assertLessEqual(np.linalg.norm(flow, axis=2).max(), 22.)
        self.assertTrue((np.arange(210, 250) + flow[240, 210:250, 0] < 250).all())
        det = reg._jacobian(flow)
        self.assertGreaterEqual(det.min(), .55)
        self.assertLessEqual(det.max(), 1.85)
        raw[:, 256:, 0] = -18
        flow, bad = reg.bounded_flow(raw, np.zeros_like(barrier), limit=22.)
        self.assertTrue(bad[240, 256])
        self.assertFalse(flow[240, 256].any())
        self.assertGreater(flow[240, 100, 0], 15.)
        self.assertGreaterEqual(reg._jacobian(flow).min(), .55)

        # Shear can have unit determinant even at a large gradient below the cap.
        raw.fill(0)
        raw[..., 0] = 7 * np.sin(np.arange(512)[:, None] * np.pi / 40)
        flow, bad = reg.bounded_flow(raw, np.zeros_like(barrier))
        self.assertTrue(bad[240].all())
        self.assertFalse(flow[240].any())

    def test_grid_stays_straight_under_perspective_mismatch(self):
        ink = (240, 220, 50, 255)
        columns = range(150, 390, 50)
        for x in columns:
            self.normals[110:401, x-2:x+3] = [.8, 0, .6]
            top = 250 + int(.6 * (x - 250))
            bottom = 250 + int(1.2 * (x - 250))
            cv2.line(self.rgba, (top, 110), (bottom, 400), ink, 4)
        for y in range(130, 401, 50):
            self.normals[y-2:y+3, 125:376] = [.8, 0, .6]
            cv2.line(self.rgba, (125, y), (375, y), ink, 4)
        out, _, _ = reg.register_view(self.rgba, self.ids, self.normals, self.depth)
        rows = np.arange(118, 395)
        rows = rows[np.abs((rows - 130 + 25) % 50 - 25) >= 10]  # skip intersections
        for x in columns:
            line = 250 + (.6 + .6 * (rows - 110) / 290) * (x - 250)
            cols = np.rint(line).astype(int)[:, None] + np.arange(-13, 14)
            stripe = out[rows[:, None], cols, 1] > 120
            self.assertTrue(stripe.any(axis=1).all())
            centers = (stripe * cols).sum(axis=1) / stripe.sum(axis=1)
            self.assertLess(np.abs(centers - line).max(), 3.)

    def test_coarse_foreground_survives_unsafe_motion(self):
        raw = np.full((512, 512, 2), 50., np.float32)
        raw[:, :220] = np.nan
        self.depth[200, 200] = np.nan
        with patch.object(cv2, 'calcOpticalFlowFarneback', return_value=raw):
            out, meta, stats = reg.register_view(self.rgba, self.ids, self.normals, self.depth)
        np.testing.assert_array_equal(meta['rejected_mask'], ~np.isfinite(self.depth))
        self.assertFalse(stats['stage_a_needed'])
        self.assertEqual(stats['mean_disp_px'], 0.)
        np.testing.assert_array_equal(out[240, 250], self.rgba[240, 250])

    def test_groove_attracts_offset_stripe(self):
        self.normals[180:240, 215:245] = [.8, 0, .6]
        for offset in (3, 9, 15):
            with self.subTest(offset=offset):
                ref = self.rgba.copy()
                ref[180:240, 215+offset:245+offset] = [245, 220, 50, 255]
                out, meta, stats = reg.register_view(ref, self.ids, self.normals, self.depth)
                self.assertGreater((out[180:240, 215:245, 1] > 120).mean(), .93)
                self.assertFalse(meta['bleed_guard'].any())
                self.assertEqual(stats['rejected_ratio'], 0.)

    def test_local_warp_and_missing_area(self):
        cv2.circle(self.ids, (390, 240), 45, 1, -1)
        cv2.circle(self.rgba, (385, 240), 45, (150, 20, 90, 255), -1)
        out, meta, stats = reg.register_view(self.rgba, self.ids, self.normals, self.ids * 430.)
        self.assertGreater(stats['registered_iou'], stats['coarse_iou'])
        self.assertGreater(stats['mean_disp_px'], 0.)
        self.assertFalse(stats['stage_a_needed'])
        self.rgba[130:350, 170:320] = 0
        out, meta, stats = reg.register_view(self.rgba, self.ids, self.normals, self.ids * 430.)
        self.assertTrue(stats['stage_a_needed'])
        self.assertGreaterEqual(stats['rejected_ratio'], .08)
        self.assertTrue(meta['rejected_mask'][240, 250])
        np.testing.assert_array_equal(out[..., 3] == 0, ~meta['valid_mask'] | meta['rejected_mask'])

    def test_cli_white_background_antenna_and_original_preserved(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            aligned, geo, out = root/'aligned_refs', root/'geometry', root/'registered'
            aligned.mkdir()
            geo.mkdir()
            (geo/'scene_bounds.json').write_text(json.dumps(dict(min=[-1]*3, max=[1]*3)))
            self.ids[5:90, 250:255] = 2
            np.savez(geo/'front.npz', ids=self.ids, depth=self.ids*430., normals=self.normals)
            src = aligned/'front.png'
            image = np.full((300, 320, 3), 255, np.uint8)
            image[50:215, 110:250] = [23, 61, 135]
            Image.fromarray(image).save(src)
            before = src.read_bytes()
            refs = root/'projection.json'
            refs.write_text(json.dumps({'front': dict(path='aligned_refs/front.png', weight=.67)}))
            clay = root/'renders.json'
            Image.fromarray(self.rgba).save(root/'clay.png')
            clay.write_text(json.dumps(dict(rendered_views=dict(front='clay.png'))))
            result = subprocess.run([sys.executable, '-B', reg.__file__, '--refs', str(refs),
                                     '--geometry-dir', str(geo), '--out-dir', str(out),
                                     '--clay-renders', str(clay)], capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr[-800:])
            entry = json.loads((out/'registered_projection.json').read_text(encoding='utf8'))['front']
            self.assertEqual(entry['weight'], .67)
            self.assertEqual(entry['camera']['size'], 512)
            self.assertTrue(entry['registered'])
            self.assertGreater(entry['stats']['coarse_iou'], .98)
            self.assertEqual(Path(entry['stats']['source_ref']), src.resolve())
            self.assertEqual(src.read_bytes(), before)
            with Image.open(entry['path']) as image:
                self.assertEqual(image.getpixel((250, 250)), (23, 61, 135, 255))
                self.assertEqual(image.getpixel((250, 20))[3], 0)
            with np.load(entry['meta_npz']) as data:
                self.assertTrue(data['rejected_mask'][20, 250])
                np.testing.assert_array_equal(data['ids'], self.ids)
            with self.assertRaises(ValueError):
                reg.register_projection(refs, geo, aligned)


if __name__ == '__main__':
    unittest.main()
