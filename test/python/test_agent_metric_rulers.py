"""Synthetic orthographic silhouettes with known world coordinates."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from atomic_blender_mcp.agent_metric_rulers import _blockout_zones, generate_metric_rulers


class RulerTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.gate = self.root/'gate.json'
        self.out = self.root/'guides'
        self.views = {}

    def add(self, name, mask, status='trusted'):
        path = self.root/(name+'.png')
        rgba = np.zeros((*mask.shape, 4), np.uint8)
        rgba[mask] = (120, 140, 160, 255)
        Image.fromarray(rgba).save(path)
        self.views[name] = dict(geometry=status, aligned_path=path.name)

    def save(self):
        self.gate.write_text(json.dumps(dict(views=self.views), allow_nan=False))

    def build(self, **kwargs):
        self.save()
        return generate_metric_rulers(self.gate, self.out, **kwargs)

    def test_blockout_connected_volumes_and_tier_limit(self):
        bounds = dict(x=[-2, 4], y=[1, 5], z=[-1, 11])
        hull = np.zeros((12, 4, 6), bool)
        hull[0, 1, [0, 2]] = True
        hull[1, 1, :3] = True  # bridge two islands on the preceding plane
        hull[2, 2, 3] = True  # corner contact only
        hull[9:, 3, 5] = True
        zones = _blockout_zones(hull, bounds)
        self.assertEqual([z['tier'] for z in zones], ['base', 'base', 'crown'])
        self.assertEqual(zones[0], dict(id='base_1', tier='base', x_range=[-2, 1], y_range=[2, 3],
                                      z_range=[-1, 1], center=[-.5, 2.5, 0], size=[3, 1, 2], volume_pct=55.556))
        hull[:] = False
        hull[:, ::2, ::2] = True
        zones = _blockout_zones(hull, bounds)
        self.assertEqual(len(zones), 12)
        self.assertEqual(len({z['id'] for z in zones}), 12)
        self.assertEqual({z['tier'] for z in zones}, {'base', 'mid', 'upper', 'crown'})

    def test_legacy_cache_adds_zones_without_changing_hashes(self):
        self.add('front', np.ones((40, 80), bool))
        data = self.build()
        zones = data.pop('blockout_zones')
        self.assertEqual(len(zones), 4)
        (self.out/'rulers.json').write_text(json.dumps(data), encoding='utf-8')
        updated = self.build()
        self.assertEqual(updated['blockout_zones'], zones)
        for key in ('rulers_png_sha256', 'frame_hash'):
            self.assertEqual(updated[key], data[key])
        self.assertTrue(self.build()['cached'])

    def test_trust_filter_single_axis_and_cache(self):
        mask = np.ones((40, 80), bool)
        for view, status in [('iso', 'trusted'), ('top', 'rejected'), ('left', 'advisory')]:
            self.add(view, mask, status)
        self.views['side'] = dict(geometry='trusted', aligned_path='absent.png')
        self.assertEqual(self.build(), dict(ok=False, reason='no_trusted_orthographic_views'))
        self.add('front', mask)
        data = self.build(size_m=3, origin_mode='center')
        self.assertEqual(data['trusted_views'], ['front'])
        self.assertAlmostEqual(data['dimensions'][0], 3.)
        self.assertAlmostEqual(data['dimensions'][2], 1.5)
        self.assertAlmostEqual(data['bounds']['z'][0], -.75)
        self.assertFalse(data['hull_stats']['multi_axis_carved'])
        self.assertFalse((self.out/'visual_hull.obj').exists())
        self.assertTrue(self.build(size_m=3., origin_mode='center')['cached'])
        self.assertNotEqual(self.build()['frame_hash'], data['frame_hash'])
        self.assertTrue(self.build()['cached'])
        for name in ('hull_slices.json', 'rulers.png'):
            (self.out/name).unlink()
            self.assertFalse(self.build().get('cached'))
        self.assertFalse(self.build(force=True).get('cached'))
        old = self.build()['frame_hash']
        mask[5:20, 15:25] = False
        self.add('front', mask)
        self.assertNotEqual(self.build()['frame_hash'], old)
        self.assertNotEqual(self.build(part_id='other')['frame_hash'], self.build()['frame_hash'])

    def test_all_camera_signs(self):
        # Large low corner at (-X,-Y) with thin extensions over the entire footprint.
        front = np.zeros((80, 80), bool)
        front[:, :30] = True
        front[-16:, :] = True
        plan = np.zeros((80, 80), bool)
        plan[:30, :30] = True
        plan[:12, :] = True
        plan[:, :12] = True
        for name, mask in [('front', front), ('back', front[:, ::-1]), ('left', front),
                           ('right', front[:, ::-1]), ('side', front[:, ::-1]),
                           ('top', plan[::-1]), ('bottom', plan)]:
            self.add(name, mask)
        result = self.build(dimensions=[1, 1, 1], write_hull_obj=False)
        self.assertEqual(result['warnings'], [])
        self.assertEqual(result['axes']['object_left'], '+X')
        self.assertEqual(result['axes']['object_right'], '-X')
        self.assertEqual(result['axes']['right'], result['views']['front']['u'])
        self.assertEqual(result['axes']['front_screen_right'], result['views']['front']['u'])
        self.assertEqual(result['axes']['up'], result['views']['front']['v'])
        self.assertEqual(result['axes']['back'], result['views']['top']['v'])
        self.assertTrue(result['hull_stats']['multi_axis_carved'])
        for axis in 'xyz':
            rows = result['sections']['by_'+axis]
            self.assertEqual(len(rows), 21)
            self.assertEqual(rows[0][axis], result['bounds'][axis][0])
            self.assertEqual(rows[-1][axis], result['bounds'][axis][1])
        for key in ('x_span', 'y_span'):
            self.assertLess(result['sections']['by_z'][18][key][1], -.1)
            self.assertEqual(result['sections']['by_z'][0][key], [-.5, .5])
        self.assertLess(result['sections']['by_x'][18]['y_span'][1], -.3)
        self.assertFalse((self.out/'visual_hull.obj').exists())

    def test_separated_sections_holes_obj_orientation_and_cache(self):
        plan = np.ones((48, 120), bool)
        plan[:, 34:86] = False
        plan[10:35, 7:25] = False
        self.add('bottom', plan)
        self.add('front', np.ones((40, 120), bool))
        result = self.build(size_m=1.2)
        np.testing.assert_allclose(result['dimensions'], [1.2, .48, .4])
        row = result['sections']['by_z'][10]
        self.assertTrue(row['occupied'])
        self.assertEqual(len(row['x_intervals']), 2)
        self.assertLess(row['x_intervals'][0][1], -.2)
        self.assertGreater(row['x_intervals'][1][0], .2)
        self.assertEqual(row['x_span'], [-.6, .6])
        slices = json.loads((self.out/'hull_slices.json').read_text())['z_slices']
        self.assertEqual(len(slices), 21)
        self.assertEqual(sorted(loop['hole'] for loop in slices[10]['loops']), [False, False, True])
        path = self.out/'visual_hull.obj'
        lines = path.read_text().splitlines()
        self.assertEqual(lines[0], '# MORPHOGEM_REFERENCE_ONLY: DO NOT EXPORT OR KEEP IN FINAL MODEL')
        self.assertEqual(lines[1], 'o MG_REFERENCE_HULL')
        stats = result['hull_stats']
        points = np.array([line.split()[1:] for line in lines if line.startswith('v ')], float)
        faces = np.array([line.split()[1:] for line in lines if line.startswith('f ')], int)-1
        self.assertEqual(len(faces), stats['hull_obj_triangles'])
        np.testing.assert_allclose(np.ptp(points, axis=0), stats['hull_obj_bounds']['size'])
        a, b, c = points[faces].transpose(1, 0, 2)
        volume = np.einsum('ij,ij->', a, np.cross(b, c))/6
        self.assertAlmostEqual(volume, stats['volume_m3'], places=6)
        self.assertTrue(self.build(size_m=1.2)['cached'])
        path.unlink()
        self.assertFalse(self.build(size_m=1.2).get('cached'))
        self.assertTrue(path.is_file())
        self.build(size_m=1.2, write_hull_obj=False)
        self.assertFalse(path.exists())

    def test_registration_and_custom_cli(self):
        front = np.ones((100, 100), bool)
        front[:, 80:] = False
        front[45:47, :] = True
        self.add('front', front)
        self.add('left', np.ones((100, 60), bool))
        self.add('top', np.ones((60, 80), bool))
        result = self.build(write_hull_obj=False)
        self.assertEqual(result['registration_mode'], 'bulk')
        np.testing.assert_allclose(result['dimensions'], [.8, .6, 1])
        self.assertLess(result['bulk_bounds']['x'][1], result['bounds']['x'][1])
        limits = dict(x=[2, 4], y=[-2, 1], z=[-3, 1])
        raw = json.dumps(limits, allow_nan=False)
        path = self.root/'bounds.json'
        path.write_text(raw)
        for arg in (raw, str(path)):
            cmd = [sys.executable, '-B', str(ROOT/'atomic_blender_mcp'/'agent_metric_rulers.py'),
                   '--view-gate', str(self.gate), '--out-dir', str(self.out), '--bounds-json', arg,
                   '--no-hull-obj', '--dimensions', '1,2,3', '--origin-mode', 'custom']
            result = json.loads(subprocess.check_output(cmd))
            self.assertEqual(result['dimensions'], [2, 3, 4])
            self.assertEqual(result['bounds'], limits)
            self.assertEqual(result['sections']['by_z'][10]['z'], -1)
        with self.assertRaises(ValueError):
            self.build(dimensions=[1, float('nan'), 1])

    def test_conflicting_masks_recover(self):
        mask = np.eye(80, dtype=bool)
        self.add('front', mask)
        self.add('back', np.roll(mask[:, ::-1], 40, axis=1))
        result = self.build()
        self.assertTrue(result['warnings'])
        self.assertGreater(result['hull_stats']['occupied_voxels'], 0)
        self.assertFalse(result['hull_stats']['multi_axis_carved'])

    def test_thin_dimension_and_exact_scale(self):
        self.add('left', np.ones((300, 30), bool))
        result = self.build(dimensions=[.8, .1, 1], size_m=5)
        self.assertEqual(result['dimensions'], [.8, .1, 1])
        self.assertEqual(result['bounds']['z'], [0., 1.])
        self.assertEqual(result['hull_stats']['grid_zyx'], [160, 24, 128])
        self.assertAlmostEqual(result['hull_stats']['volume_m3'], .08)
        self.assertEqual(result['sections']['by_x'][5]['y_intervals'], [[-.05, .05]])

    def test_submillimeter_precision_and_single_voxel_interval_preservation(self):
        # 1 mm total height -> 21 Z layers spaced 0.05 mm apart must all have strictly increasing Z coordinates
        mask = np.zeros((160, 160), bool)
        mask[:, 80] = True  # single-pixel thin vertical fin
        self.add('front', mask)
        result = self.build(dimensions=[0.1, 0.1, 0.001])
        zs = [row['z'] for row in result['sections']['by_z']]
        self.assertEqual(len(set(zs)), 21)
        self.assertEqual(zs, sorted(zs))
        mid_row = result['sections']['by_z'][10]
        self.assertTrue(len(mid_row['x_intervals']) >= 1)

    def test_purges_stale_outputs_when_trusted_views_disappear(self):
        self.add('front', np.ones((60, 60), bool))
        self.add('left', np.ones((60, 60), bool))
        ok_res = self.build(size_m=1.0)
        self.assertTrue(ok_res['ok'])
        for name in ('rulers.json', 'rulers.png', 'hull_slices.json', 'visual_hull.obj'):
            self.assertTrue((self.out/name).is_file())
        # Demote all views -> stale rulers/slices/generated hull MUST be purged
        self.views['front']['geometry'] = 'rejected'
        self.views['left']['geometry'] = 'rejected'
        fail_res = self.build(size_m=1.0)
        self.assertEqual(fail_res, dict(ok=False, reason='no_trusted_orthographic_views'))
        for name in ('rulers.json', 'rulers.png', 'hull_slices.json', 'visual_hull.obj'):
            self.assertFalse((self.out/name).exists())


if __name__ == '__main__':
    unittest.main()
