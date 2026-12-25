"""Vision Python tests for locked guidance, silhouette gating and packing."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import cv2
import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'atomic_blender_mcp'))
import agent_coloring as coloring
import agent_render_to_paint as r2p

# On Windows the stdlib test package can shadow the repository's test/ namespace
# when both suites are named in a single python -m unittest invocation.
if __name__ == 'scripts.test_agent_render_to_paint':
    import test
    local_tests = str(Path(__file__).resolve().parents[1] / 'test')
    if local_tests not in test.__path__:
        test.__path__.append(local_tests)


class RenderToPaintTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.out = self.root / 'out'
        self.bounds = dict(min=[-2, -1, 3], max=[4, 2, 7])
        (self.root/'scene_bounds.json').write_text(json.dumps(self.bounds))
        ids = np.zeros((512, 512), np.int32)
        ids[80:432, 108:404] = 1
        ids[165:310, 310:404] = 2
        ids[165:310, 404:455] = 2
        self.mask = ids > 0
        self.ids = ids
        normals = np.zeros((*ids.shape, 3), np.float32)
        normals[self.mask, 2] = 1.
        normals[80:120, 108:404] = [0, .8, .6]
        depth = np.choose(ids, [0., 470., 430.]).astype(np.float32)
        for name in ('front', 'left', 'iso', 'back'):
            np.savez(self.root/f'{name}.npz', ids=ids, normals=normals, depth=depth)

    def paint(self, name, mask, bg=(255, 255, 255), color=(180, 50, 30)):
        rgb = np.full((*mask.shape, 3), bg, np.uint8)
        rgb[mask] = color
        path = self.root / name
        Image.fromarray(rgb).save(path)
        return path

    def run_cli(self, *args):
        subprocess.run([sys.executable, r2p.__file__, '--geometry-dir', self.root,
                        '--out-dir', self.out, *args], check=True, capture_output=True)

    def read(self, key):
        return json.loads((self.out/f'r2p_{key}.json').read_text(encoding='utf8'))

    def test_guides_and_camera(self):
        self.run_cli('--mode', 'prepare', '--views', 'iso,back', 'left', 'front')
        plan = self.read('plan')
        self.assertEqual(plan['order'], ['front', 'left', 'back', 'iso'])
        item = plan['views']['iso']
        self.assertEqual(item['camera']['size'], 512)
        self.assertIn('100%', item['prompt_hint'])
        with Image.open(item['guide_path']) as im:
            self.assertEqual((im.mode, im.size), ('RGB', (512, 512)))
            guide = np.array(im)
        self.assertTrue((guide[~self.mask] == 255).all())
        self.assertLess(guide[200, 310, 0], guide[200, 330, 0])
        self.assertLess(guide[90, 200, 0], guide[200, 200, 0])
        for key in ('mask_path', 'edges_path'):
            with Image.open(item[key]) as im:
                self.assertEqual(im.mode, 'L')
                self.assertEqual(set(np.unique(im)), {0, 255})
                if key == 'mask_path':
                    np.testing.assert_array_equal(np.array(im) > 0, self.mask)
                else:
                    self.assertGreaterEqual(guide[np.array(im) > 0].min(), 100)
        for name, direction in [('iso', [1, -1.6, .9]), ('iso_back', [-1, 1.6, .85]),
                                ('underside', [1, -1.45, -.85])]:
            cam = r2p.camera_for_view(name, self.bounds, size=512)
            basis = np.array([cam[k] for k in ('right', 'up', 'facing')])
            np.testing.assert_allclose(basis @ basis.T, np.eye(3), atol=1.e-7)
            np.testing.assert_allclose(basis[2], direction / np.linalg.norm(direction))
            self.assertAlmostEqual(cam['span'] / cam['step'], 430)
            self.assertTrue(cam['fit_to_vertices'])

    def test_native_guides_and_high_resolution_paint(self):
        ids = self.ids.repeat(2, 0).repeat(2, 1)
        normals = np.zeros((*ids.shape, 3), np.float32)
        normals[:, :512] = [-.8, 0, .6]
        normals[:, 512:] = [.8, 0, .6]
        depth = np.choose(ids, [0., 940., 860.]).astype(np.float32)
        np.savez(self.root/'front.npz', ids=ids, normals=normals, depth=depth)
        plan = r2p.prepare_r2p_guides(self.root, self.out, ['front'])
        item = plan['views']['front']
        self.assertEqual(item['camera'], r2p.camera_for_view('front', self.bounds))
        self.assertEqual(item['camera']['size'], 1024)
        with Image.open(item['guide_path']) as image:
            guide = np.array(image)[..., 0]
        self.assertEqual(guide.shape, ids.shape)
        self.assertTrue(((guide[ids > 0] >= 92) & (guide[ids > 0] <= 236)).all())
        self.assertGreater(int(guide[450, 400]) - int(guide[450, 560]), 50)
        self.assertLess(guide[450, 618], guide[450, 560])
        moved = np.roll(ids > 0, (12, -16), (0, 1))
        path = self.paint('large.png', moved.repeat(2, 0).repeat(2, 1))
        result = r2p.validate_r2p_view(self.root, 'front', path)
        self.assertTrue(result['ok'], result)
        self.assertEqual(result['shift_px'], [16, -12])
        self.assertEqual(result['effective_max_p95'], 13.)
        entry = r2p.pack_r2p_views(self.root, {'front': path}, None, self.out)['front']
        self.assertEqual(entry['camera'], item['camera'])
        with Image.open(entry['path']) as image:
            self.assertEqual(image.size, (1024, 1024))
            meta = coloring._load_meta(entry['meta_npz'], image.size)
        np.testing.assert_array_equal(meta['ids'], ids)
        self.assertEqual(self.read('report')['views']['front']['iou'], result['iou'])

    def test_filled_hole_is_not_direct_paint(self):
        mask = self.mask.copy()
        mask[190:197, 307:315] = False  # Straddles the ID and depth boundary.
        path = self.paint('hole.png', mask)
        entry = r2p.pack_r2p_views(self.root, {'front': path}, None, self.out)['front']
        missing = self.mask & ~mask
        meta = coloring._load_meta(entry['meta_npz'], mask.shape)
        np.testing.assert_array_equal(meta['rejected_mask'], missing)
        with Image.open(entry['path']) as image:
            self.assertTrue((np.array(image)[missing] == [180, 50, 30, 255]).all())
        info = self.read('report')['views']['front']
        self.assertAlmostEqual(info['filled_missing_pct'], 100 * missing.sum() / self.mask.sum())

    def test_validate_cli_rejects_before_packing(self):
        mask = self.mask.copy()
        mask[:, 300:] = False
        path = self.paint('bad.png', mask)
        result = subprocess.run([sys.executable, r2p.__file__, '--geometry-dir', self.root,
                                 '--mode', 'validate', '--view', 'front', '--painted-path', path],
                                check=True, capture_output=True)
        info = json.loads(result.stdout)
        self.assertFalse(info['ok'])
        self.assertIn('silhouette_iou', info['reason'])
        self.assertLess(info['iou'], .92)
        self.assertGreater(info['edge_p95'], 5.)
        self.assertFalse(self.out.exists())

    def test_cli_pack_translation_resize_and_metadata(self):
        moved = np.roll(self.mask, (6, -8), (0, 1))
        path = self.paint('paint.png', np.repeat(np.repeat(moved, 2, 0), 2, 1), (50, 190, 245))
        manifest = self.root / 'painted.json'
        manifest.write_text(json.dumps({'iso': path.name}))
        self.run_cli('--mode', 'pack', '--painted-map', manifest, '--no-palette-lock')
        info = self.read('report')['views']['iso']
        self.assertEqual(info['shift_px'], [8, -6])
        self.assertEqual((info['status'], info['edge_p95']), ('passed', 0.))
        self.assertGreater(info['iou'], .9999)  # Lanczos rounding at concave corners
        entry = self.read('projection')['iso']
        with Image.open(entry['path']) as im:
            rgba = np.array(im)
        np.testing.assert_array_equal(rgba[..., 3], self.mask * 255)
        self.assertFalse(rgba[~self.mask].any())
        meta = coloring._load_meta(entry['meta_npz'], self.mask.shape)
        np.testing.assert_array_equal(meta['ids'], self.ids)
        np.testing.assert_array_equal(meta['valid_mask'], self.mask)
        self.assertFalse(meta['rejected_mask'].any())
        self.assertTrue(meta['bleed_guard'][200, 309])
        self.assertFalse(meta['bleed_guard'][200, 310])

    def test_high_iou_local_spikes(self):
        paints = {}
        for view, n in [('front', 4), ('left', 6), ('back', 7)]:
            mask = self.mask.copy()
            for x in range(125, 380, 25):
                mask[80-n:80, x:x+14] = True
            paints[view] = self.paint(view + '.png', mask)
        result = r2p.pack_r2p_views(self.root, paints, None, self.out)
        report = self.read('report')
        self.assertEqual(report['max_edge_p95'], 5.)
        for view, n in [('front', 4), ('left', 6), ('back', 7)]:
            info = report['views'][view]
            self.assertGreaterEqual(info['iou'], .96)
            self.assertEqual(info['edge_p95'], n)
            if n > 6.5:
                self.assertNotIn(view, result)
                self.assertIn('edge_p95', info['reason'])
            else:
                self.assertEqual(info['status'], 'passed')
                with Image.open(result[view]['path']) as im:
                    np.testing.assert_array_equal(np.array(im)[..., 3], self.mask * 255)

    def test_pack_concept_priority_and_protection(self):
        concept = self.paint('concept.png', self.mask, color=(205, 45, 20))
        before = concept.read_bytes()
        painted = self.paint('wash.png', self.mask, color=(190, 130, 120))
        source = self.paint('part.png', self.mask, color=(145, 145, 145))
        paints, refs = self.root/'paints.json', self.root/'refs.json'
        paints.write_text(json.dumps({'front': painted.name}))
        refs.write_text(json.dumps({'front': source.name}))
        args = ('--mode', 'pack', '--painted-map', paints, '--source-refs', refs,
                '--concept-path', concept)
        self.run_cli(*args)
        self.assertEqual(self.read('report')['max_edge_p95'], 5.)
        with Image.open(self.out/'r2p_front.png') as im:
            rgb = im.getpixel((200, 200))[:3]
        self.assertGreater(np.ptp(rgb), 70)
        self.assertLess(np.ptp(rgb), 110)
        (self.out/'r2p_front.png').unlink()
        (self.out/'r2p_front.png').hardlink_to(concept)
        with self.assertRaises(subprocess.CalledProcessError) as error:
            self.run_cli(*args)
        self.assertIn(b'Refusing to overwrite', error.exception.stderr)
        self.assertEqual(concept.read_bytes(), before)

    def test_gate_before_mask_and_fallback(self):
        displaced = self.paint('shift.png', np.roll(self.mask, 15, axis=1))
        missing = self.paint('missing.png', self.ids == 1)
        fallback = self.root/'fallback.json'
        fallback.write_text(json.dumps({'front': dict(path='old.png', weight=.7, meta_npz='old.npz')}))
        result = r2p.pack_r2p_views(self.root, {'front': displaced, 'left': missing}, None,
                                    self.out, fallback_manifest=fallback)
        self.assertEqual(list(result), ['front'])
        self.assertEqual(result['front']['source'], 'fallback_stage_b')
        self.assertEqual(result['front']['weight'], .7)
        self.assertEqual(result['front']['meta_npz'], str(self.root/'old.npz'))
        info = self.read('report')['views']
        self.assertEqual(info['front']['status'], 'fallback')
        self.assertGreater(info['front']['iou'], .92)
        self.assertGreater(info['front']['edge_p95'], 3.)
        self.assertEqual(info['front']['shift_px'][0], -8)
        self.assertEqual(info['left']['status'], 'skipped')
        self.assertIn('reason', info['left'])
        self.assertFalse((self.out/'r2p_front.png').exists())

    def test_scale_and_gentle_palette(self):
        matrix = cv2.getRotationMatrix2D((255.5, 255.5), 0, 1.02)
        scaled = cv2.warpAffine(self.mask.astype(np.uint8), matrix, (512, 512),
                                flags=cv2.INTER_NEAREST) > 0
        source = self.paint('source.png', self.mask, color=(240, 125, 70))
        path = self.paint('scaled.png', scaled, bg=(228, 228, 228))
        before = source.read_bytes()
        views = r2p.pack_r2p_views(self.root, {'front': path}, {'front': source}, self.out)
        info = self.read('report')['views']['front']
        self.assertAlmostEqual(info['scale'], .98)
        with Image.open(views['front']['path']) as im:
            rgb = np.array(im)[200, 200, :3].astype(int)
        self.assertTrue(180 < rgb[0] < 220)
        self.assertGreater(np.ptp(rgb), 120)
        self.assertEqual(source.read_bytes(), before)
        colors = np.array([[180, 50, 30]], np.uint8)
        np.testing.assert_array_equal(r2p._anchor_palette(colors, r2p._foreground(path)), colors)

    def test_reference_protection(self):
        with self.assertRaises(ValueError):
            r2p.prepare_r2p_guides(self.root, self.root/'Aligned_Refs'/'tmp', ['front'])
        original = self.paint('original.png', self.mask)
        self.out.mkdir()
        (self.out/'guide_front.png').hardlink_to(original)
        before = original.read_bytes()
        with self.assertRaises(ValueError):
            r2p.prepare_r2p_guides(self.root, self.out, ['front'], concept_path=original)
        (self.out/'r2p_front.png').hardlink_to(original)
        with self.assertRaises(ValueError):
            r2p.pack_r2p_views(self.root, {'front': original}, {}, self.out)
        self.assertEqual(original.read_bytes(), before)


if __name__ == '__main__':
    unittest.main()
