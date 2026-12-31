'''Synthetic Z-up solids for the drawing gate.'''
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import numpy as np
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from atomic_blender_mcp.agent_view_gate import _compare, _features, evaluate_view_gate, apply_audit_demotions


class GateTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        # Solid base and narrow elevated overhang extending toward -Y.
        vox = np.zeros((100, 160, 120), bool)
        vox[58:, 68:, :] = True
        vox[12:58, 75:140, 30:90] = True
        vox[:22, :110, 47:73] = True
        self.images = {}
        for v, mask in [('front', vox.any(1)), ('left', vox.any(2)), ('top', vox.any(0)[::-1])]:
            arr = np.full((*mask.shape, 3), 255, np.uint8)
            arr[mask] = (92, 95, 104)
            self.images[v] = Image.fromarray(arr)
        ImageDraw.Draw(self.images['top']).rectangle((47, 32, 72, 119), fill='cyan', outline='black', width=4)
        ImageDraw.Draw(self.images['front']).rectangle((48, 4, 71, 18), fill='cyan')
        self.images['iso'] = self.images['front'].copy()

    def refs(self):
        refs = {}
        for name, image in self.images.items():
            canvas = Image.new('RGB', (240, 240), 'white')
            canvas.paste(image, (20, 20))
            path = self.root / f'{name}.png'
            canvas.save(path)
            refs[name] = str(path)
        return refs

    def gate(self):
        return evaluate_view_gate(self.refs(), self.root)

    def whole_gate(self):
        return evaluate_view_gate(self.refs(), self.root, part_id='whole', whole_views=True)

    def test_whole_requires_three_independent_primary_axes_even_with_perfect_hull(self):
        self.images = {v: Image.new('RGB', (100, 100), 'gray') for v in ('front', 'left', 'back', 'right')}
        part = self.gate()
        self.assertIsNone(part['closure_error_pct'])
        self.assertFalse(part['closure_verified'])
        self.assertFalse(part['needs_view_repair'])
        self.assertEqual(part['geometry_ceiling'], 100)
        self.images['bottom'] = self.images['front']
        refs = self.root / 'refs.json'
        refs.write_text(json.dumps(self.refs()))
        cmd = [sys.executable, '-B', str(ROOT/'atomic_blender_mcp'/'agent_view_gate.py'),
               '--refs', str(refs), '--out-dir', str(self.root), '--part-id', 'whole', '--whole-views']
        gate = json.loads(subprocess.check_output(cmd, cwd=self.root))
        self.assertTrue(gate['whole_views'])
        self.assertFalse(gate['closure_verified'])
        self.assertIsNone(gate['closure_error_pct'])
        self.assertTrue(gate['needs_view_repair'])
        self.assertEqual(gate['repair_views'], ['top'])
        self.assertIn('missing', gate['repair_notes']['top'])

    def test_whole_matches_width_depth_and_height_across_different_zooms(self):
        sizes = dict(front=(120, 100), left=(160, 100), top=(60, 80), back=(180, 150), right=(80, 50))
        self.images = {v: Image.new('RGB', size, 'gray') for v, size in sizes.items()}
        gate = self.whole_gate()
        self.assertTrue(gate['closure_verified'])
        self.assertFalse(gate['needs_view_repair'])
        for pair, target in [('front_back', 1.2), ('front_top', 1.2), ('left_right', 1.6), ('left_top', 1.6)]:
            self.assertEqual(gate['axis_checks'][pair], dict(expected=target, actual=target, deviation_pct=0))
        demoted = apply_audit_demotions(self.root/'view_gate.json', [{'view': 'left', 'reason': 'wrong mount'}])
        self.assertFalse(demoted['closure_verified'])
        self.assertTrue(demoted['needs_view_repair'])
        self.assertEqual(demoted['repair_views'], ['left'])

    def test_whole_repairs_only_the_conflicting_view_even_when_an_alternate_fits(self):
        for v, ratio in [('front', 'width/height'), ('left', 'depth/height'), ('top', 'width/depth'),
                         ('back', 'width/height'), ('right', 'depth/height')]:
            with self.subTest(view=v):
                self.images = {k: Image.new('RGB', (115 if k == v else 100, 100), 'gray')
                               for k in ('front', 'left', 'top', 'back', 'right')}
                gate = self.whole_gate()
                self.assertEqual(gate['repair_views'], [v])
                self.assertIn(ratio+' from 1.150 to 1.000', gate['repair_notes'][v])
                self.assertEqual(gate['closure_verified'], v in ('back', 'right'))

    def test_whole_uses_independent_axes_only_for_supported_opposite_views(self):
        for first, second, third in [('front', 'back', 'left'), ('left', 'right', 'front'),
                                     ('top', 'bottom', 'front')]:
            with self.subTest(pair=first):
                sizes = dict.fromkeys(('front', 'left', 'top', 'back', 'right', 'bottom'), 100)
                sizes[first], sizes[second] = 94, 106
                self.images = {v: Image.new('RGB', (w, 100), 'gray') for v, w in sizes.items()}
                gate = self.whole_gate()
                self.assertTrue(gate['closure_verified'])
                self.assertFalse(gate['needs_view_repair'])
                check = gate['axis_checks'][first + '_' + second]
                self.assertGreater(check['deviation_pct'], 12)
                self.assertEqual(check['cross_axis_aspect'], 1)
                # The same spread is a real outlier if a third camera backs one side.
                self.images[third] = Image.new('RGB', (94, 100), 'gray')
                gate = self.whole_gate()
                self.assertIn(second, gate['repair_views'])
                self.assertNotIn('cross_axis_aspect', gate['axis_checks'][first + '_' + second])

    def test_whole_detects_wrong_side_and_interior_levels(self):
        self.images['right'] = self.images['left'].copy()
        gate = self.whole_gate()
        self.assertEqual(gate['repair_views'], ['right'])
        self.assertIn('front at right', gate['repair_notes']['right'])
        self.assertTrue(any(78 < z < 85 for z in gate['levels_z_pct']['front']))

    def test_square_plan_uses_landmark_review_for_a_ratio_only_rotation(self):
        # Rotating this plan fixes the bounding-box ratio while moving the
        # entrance to a side. Opposite elevations agree and the hull fits.
        self.images = {k: Image.new('RGB', (106 if k in ('front', 'back') else 100, 100), 'gray')
                       for k in ('front', 'back', 'left', 'right')}
        for width in (92, 94):
            with self.subTest(width=width):
                plan = self.images['top'] = Image.new('RGB', (width, 100), 'gray')
                ImageDraw.Draw(plan).rectangle((35, 87, 56, 98), fill='navy')
                if width == 94:  # A sixth camera can be the best-fitting plan.
                    self.images['bottom'] = Image.new('RGB', (97, 100), 'gray')
                gate = self.whole_gate()
                self.assertTrue(gate['plan_orientation_review'])
                self.assertTrue(gate['closure_verified'])
                self.assertEqual(gate['closure_error_pct'], round(100*(1-width/106), 2))
                self.assertEqual(gate['repair_views'], [])
                self.assertEqual(gate['views']['top']['geometry'], 'trusted')
                demoted = apply_audit_demotions(self.root/'view_gate.json',
                                               [{'view': 'top', 'reason': 'camera'}])
                self.assertFalse(demoted['closure_verified'])
                self.assertEqual(demoted['repair_views'], ['top'])

    def test_near_square_ratio_swap_still_fails_with_measured_repair(self):
        # The entrance is already at the bottom. A quarter-turn would swap
        # the spans and improve closure, but neither silhouette supports it.
        for underside in (False, True):
            with self.subTest(underside=underside):
                self.images = {k: Image.new('RGB', (111 if k in ('front', 'back') else 100, 80), 'gray')
                               for k in ('front', 'back', 'left', 'right')}
                plan = self.images['top'] = Image.new('RGB', (89, 100), 'gray')
                ImageDraw.Draw(plan).rectangle((33, 90, 55, 99), fill='navy')
                if underside:
                    self.images['bottom'] = Image.new('RGB', (111, 100), 'gray')
                gate = self.whole_gate()
                self.assertEqual(gate['views']['top']['reason'], 'orthographic_closure_conflict')
                self.assertIn('width/depth from 0.890 to 1.110', gate['repair_notes']['top'])
                self.assertEqual(gate['repair_views'], ['top'])
                self.assertFalse(gate.get('plan_orientation_review'))
                self.assertFalse(gate['closure_verified'])
                self.assertEqual(gate['views']['top']['geometry'], 'rejected')
                self.assertEqual(gate['views']['top']['projection'], 'rejected')
                # Keep the non-whole gate's independent orientation policy.
                self.assertEqual(self.gate()['views']['top']['reason'], 'top_orientation_wrong')

    def test_near_square_rotation_with_hull_evidence_keeps_orientation_veto(self):
        # A high beam extends past one end of a broad, nearly square base.
        # Only one quarter-turn puts the extension under the beam.
        vox = np.zeros((100, 100, 111), bool)
        vox[58:, 10:, :] = True
        vox[12:58, 24:95, 30:90] = True
        vox[:22, :75, 33:77] = True
        for turns in (1, -1):
            with self.subTest(turns=turns):
                masks = dict(front=vox.any(1), left=vox.any(2), top=np.rot90(vox.any(0)[::-1], turns))
                self.images = {v: Image.fromarray(np.where(m, 90, 255).astype('uint8')).convert('RGB')
                               for v, m in masks.items()}
                gate = self.whole_gate()
                self.assertEqual(gate['views']['top']['reason'], 'top_orientation_wrong')
                self.assertEqual(gate['repair_views'], ['top'])
                self.assertFalse(gate['closure_verified'])

    def test_landmark_review_needs_consistent_opposites_and_a_symmetric_footprint(self):
        for problem in ('missing', 'conflict', 'bottom', 'asymmetric', 'large_error', 'rotated', 'tilted'):
            with self.subTest(problem=problem):
                self.images = {k: Image.new('RGB', (106 if k in ('front', 'back') else 100, 100), 'gray')
                               for k in ('front', 'back', 'left', 'right')}
                plan = self.images['top'] = Image.new('RGB', (94, 100), 'gray')
                if problem == 'missing':
                    del self.images['back']
                elif problem == 'conflict':
                    self.images['right'] = Image.new('RGB', (115, 100), 'gray')
                elif problem == 'bottom':
                    self.images['bottom'] = Image.new('RGB', (90, 100), 'gray')
                elif problem == 'asymmetric':
                    ImageDraw.Draw(plan).rectangle((0, 0, 38, 45), fill='white')
                elif problem == 'large_error':
                    self.images['top'] = Image.new('RGB', (91, 100), 'gray')
                elif problem == 'rotated':
                    self.images['front'] = self.images['back'] = Image.new('RGB', (150, 100), 'gray')
                    self.images['top'] = Image.new('RGB', (100, 150), 'gray')
                else:
                    front = self.images['front']
                    ImageDraw.Draw(front).rectangle((24, 15, 83, 79), fill='navy', outline='black', width=4)
                    plan.paste(front.resize((94, 50)), (0, 50))
                gate = self.whole_gate()
                self.assertIn('left' if problem == 'conflict' else 'top', gate['repair_views'])
                self.assertFalse(gate['closure_verified'])
                if problem == 'tilted':
                    self.assertEqual(gate['views']['top']['reason'], 'top_oblique_perspective')
                else:
                    self.assertFalse(gate.get('plan_orientation_review'))
                if problem == 'rotated':
                    self.assertEqual(gate['views']['top']['reason'], 'top_orientation_wrong')

    def test_whole_flags_tilted_elevation_instead_of_correct_plan(self):
        plan = Image.new('RGB', (160, 160), 'gray')
        draw = ImageDraw.Draw(plan)
        draw.rectangle((58, 35, 104, 139), fill='navy')
        for x in (14, 116):
            draw.rectangle((x, 18, x+28, 52), fill='cyan', outline='black', width=4)
        for v, angle in [('front', 0), ('left', -90), ('right', 90), ('back', 180)]:
            for pole, sign, y, tilt in [('top', 1, 0, 'down'), ('bottom', -1, 80, 'up')]:
                with self.subTest(view=v, plan=pole):
                    self.images = {k: Image.new('RGB', plan.size, 'gray') for k in ('front', 'left', 'top', v)}
                    self.images[pole] = plan
                    self.images[v].paste(plan.rotate(angle*sign).resize((160, 80)), (0, y))
                    gate = self.whole_gate()
                    self.assertEqual(gate['closure_error_pct'], 0)
                    self.assertEqual(gate['repair_views'], [v])
                    self.assertEqual(gate['views'][v]['reason'], 'elevation_looks_'+tilt)
                    self.assertIn('tilt', gate['repair_notes'][v])

    def test_orthographic_and_holdout(self):
        gate = self.gate()
        self.assertEqual(gate['trusted_geometry_views'], ['front', 'left', 'top'])
        self.assertEqual(gate['trusted_projection_views'], gate['trusted_geometry_views'])
        self.assertEqual(gate['views']['iso']['geometry'], 'held_out')
        self.assertFalse(gate['needs_view_repair'])
        self.assertTrue(Path(gate['board_path']).is_file())
        self.assertGreater(gate['geometry_ceiling'], 98)
        for info in gate['views'].values():
            with Image.open(info['aligned_path']) as im:
                self.assertEqual(im.getpixel((0, 0))[3], 0)

    def test_canonical_opposites_solid_bottom_and_white_hole(self):
        for v, other in [('left', 'right'), ('front', 'back')]:
            self.images[other] = self.images[v].transpose(Image.Transpose.FLIP_LEFT_RIGHT)
        # Different rear surface and a plain underside preserve the same silhouettes.
        ImageDraw.Draw(self.images['back']).rectangle((47, 0, 72, 20), fill=(92, 95, 104))
        bottom = self.images['top'].transpose(Image.Transpose.FLIP_TOP_BOTTOM)
        ImageDraw.Draw(bottom).rectangle((47, 0, 72, 159), fill=(92, 95, 104))
        self.images['bottom'] = bottom
        ImageDraw.Draw(self.images['iso']).rectangle((40, 70, 80, 90), fill='white', outline='black')
        gate = self.gate()
        self.assertEqual(len(gate['trusted_geometry_views']), 6, gate['warnings'])
        iso = gate['views']['iso']
        self.assertGreater(iso['unpunched_white_px'], 0)
        with Image.open(iso['aligned_path']) as im:
            self.assertEqual(im.getpixel((80, 100))[3], 0)

    def test_inverted_bottom_with_perfect_hull(self):
        self.images['bottom'] = self.images['top'].transpose(Image.Transpose.FLIP_TOP_BOTTOM)
        gate = self.gate()
        bottom = gate['views']['bottom']
        self.assertGreaterEqual(bottom['explained_pct'], 98)
        self.assertEqual(bottom['reason'], 'bottom_occlusion_inversion')
        self.assertEqual((bottom['geometry'], bottom['projection']), ('rejected', 'rejected'))
        self.assertFalse(gate['needs_view_repair'])

    def test_bottom_without_top_and_janus(self):
        self.images['bottom'] = self.images.pop('top').transpose(Image.Transpose.FLIP_TOP_BOTTOM)
        self.images['back'] = self.images['front'].transpose(Image.Transpose.FLIP_LEFT_RIGHT)
        gate = self.gate()
        self.assertEqual(gate['views']['bottom']['projection'], 'rejected')
        self.assertEqual(gate['views']['back']['reason'], 'back_janus_clone')
        self.assertFalse(gate['needs_view_repair'])

    def test_wraparound_band_and_subtle_side_shading_are_not_a_front_only_decal(self):
        # Two nearly identical shades straddle the chroma mask's brightness
        # cutoff. A horizontal stripe is visible from every azimuth.
        self.images = {}
        for role in ('front', 'left', 'right', 'back'):
            view = Image.new('RGB', (110, 150), (31, 137, 153))
            if role in ('left', 'right'):
                ImageDraw.Draw(view).rectangle((0, 0, 54, 149), fill=(33, 140, 156))
            ImageDraw.Draw(view).rectangle((0, 35, 109, 49), fill=(244, 161, 51))
            self.images[role] = view
        gate = self.gate()
        self.assertGreater(gate['fb_interior_corr'], .95)
        self.assertLess(gate['elev_fb_asym'], .14)
        self.assertEqual(gate['views']['back']['geometry'], 'trusted', gate['warnings'])
        self.assertEqual(gate['views']['back']['projection'], 'trusted')

    def test_a_distinct_side_color_still_exposes_a_mirrored_front_decal(self):
        self.images = {k: Image.new('RGB', (110, 150), (31, 137, 153))
                       for k in ('front', 'left', 'right')}
        ImageDraw.Draw(self.images['front']).rectangle((15, 35, 46, 60), fill=(244, 161, 51))
        self.images['back'] = self.images['front'].transpose(Image.Transpose.FLIP_LEFT_RIGHT)
        ImageDraw.Draw(self.images['left']).rectangle((0, 0, 40, 149), fill=(42, 144, 195))
        self.images['right'] = self.images['left'].transpose(Image.Transpose.FLIP_LEFT_RIGHT)
        gate = self.gate()
        self.assertEqual(gate['views']['back']['reason'], 'back_janus_clone')
        self.assertEqual(gate['views']['back']['projection'], 'rejected')

    def test_closure_thresholds(self):
        # Rectangular views isolate closure from orientation and hull evidence.
        self.images = {v: Image.new('RGB', (100, 100), 'gray') for v in ('front', 'left')}
        for error in (8, 9, 12, 13, 16, 17):
            with self.subTest(error=error):
                self.images['top'] = Image.new('RGB', (100+error, 100), 'gray')
                gate = self.gate()
                self.assertEqual(gate['closure_error_pct'], error)
                self.assertEqual(gate['needs_view_repair'], error > 12)
                self.assertEqual(any('closure_deviation' in w for w in gate['warnings']), 8 < error <= 12)
                top = gate['views']['top']
                if error > 12:
                    self.assertEqual(top['reason'], 'orthographic_closure_conflict')
                    self.assertEqual(top['geometry'], 'rejected' if error > 16 else 'advisory')
                    self.assertEqual(top['projection'], 'rejected')
                    self.assertNotIn('top', gate['trusted_geometry_views'])
                    self.assertLess(gate['geometry_ceiling'], 100 - .3*error)
        self.images['bottom'] = self.images.pop('top')
        gate = self.gate()
        self.assertEqual(gate['views']['bottom']['reason'], 'orthographic_closure_conflict')
        self.assertFalse(gate['needs_view_repair'])

    def test_single_shared_color_boundary_on_orthogonal_faces_is_not_a_facade(self):
        # The upper solid spans the full depth. In profile its single seam
        # exactly matches half of the plan rotated 90 degrees, with no tilt.
        blue, orange = '#1e5cb9', '#e88d20'
        front = Image.new('RGB', (160, 128), 'white')
        front.paste(orange, (30, 0, 130, 80))
        front.paste(blue, (0, 80, 160, 128))
        side = Image.new('RGB', (80, 128), orange)
        side.paste(blue, (0, 80, 80, 128))
        top = Image.new('RGB', (160, 80), blue)
        top.paste(orange, (30, 0, 130, 80))
        self.images = dict(front=front, left=side, right=side, back=front, top=top)
        gate = self.whole_gate()
        self.assertTrue(gate['closure_verified'])
        self.assertFalse(gate['needs_view_repair'], gate['repair_notes'])
        self.assertSetEqual(set(gate['trusted_geometry_views']), set(self.images))

    def test_facade_leak_despite_perfect_closure(self):
        front = Image.new('RGB', (160, 100), 'gray')
        draw = ImageDraw.Draw(front)
        draw.rectangle((58, 35, 104, 99), fill='navy')
        for x in (14, 116):
            draw.rectangle((x, 18, x+28, 52), fill='cyan', outline='black', width=4)
        top = Image.new('RGB', (160, 160), 'gray')
        self.images = dict(front=front, left=Image.new('RGB', (160, 100), 'gray'), top=top)
        self.assertFalse(self.gate()['needs_view_repair'])
        top.paste(front.resize((160, 80)), (0, 80))
        gate = self.gate()
        self.assertEqual(gate['closure_error_pct'], 0)
        self.assertEqual(gate['views']['top']['reason'], 'top_oblique_perspective')
        self.assertEqual(gate['repair_views'], ['top'])
        self.assertEqual(gate['trusted_geometry_views'], ['front', 'left'])

    def test_compressed_facade_at_near_edge_with_perfect_closure(self):
        front = Image.new('RGB', (192, 120), 'gray')
        draw = ImageDraw.Draw(front)
        for x, height, color in [(17, 48, 'cyan'), (66, 63, 'orange'), (148, 57, 'cyan')]:
            draw.rectangle((x, 34, x+17, 34+height), fill=color, outline='black', width=3)
        draw.rectangle((102, 51, 129, 119), fill='#292d38')
        self.images = dict(front=front, left=Image.new('RGB', front.size, 'gray'))
        for height in (12, 16, 23, 32, 39, 48):
            with self.subTest(height=height):
                top = Image.new('RGB', (192, 192), '#595c64')
                top.paste(front.resize((192, height)), (0, 192-height))
                self.images['top'] = top
                gate = self.gate()
                self.assertEqual(gate['closure_error_pct'], 0)
                info = gate['views']['top']
                self.assertEqual(info['reason'], 'top_oblique_perspective')
                self.assertEqual((info['geometry'], info['projection']), ('rejected', 'rejected'))
                self.assertEqual(gate['repair_views'], ['top'])

    def test_dense_orthographic_grid_with_high_canny_overlap(self):
        y, x = np.indices((192, 192))

        def grid(px, py):
            lines = (x % px < 2) | (y % py < 2)
            return Image.fromarray(np.where(lines, 50, 165).astype(np.uint8)).convert('RGB')

        front, top = grid(8, 9), grid(9, 8)
        features = [_features(np.array(im.convert('RGBA'))) for im in (front, top)]
        self.assertGreater(_compare(*features, None)[1], .70)
        self.images = dict(front=front, left=Image.new('RGB', front.size, 'gray'), top=top)
        gate = self.gate()
        self.assertEqual(gate['closure_error_pct'], 0)
        self.assertIn('top', gate['trusted_projection_views'])
        self.assertFalse(gate['needs_view_repair'])

    def test_stretch_rotation_and_mirror(self):
        top = self.images['top']
        self.images['top'] = top.resize((162, 160))
        gate = self.gate()
        self.assertGreater(gate['closure_error_pct'], 30)
        self.assertTrue(gate['needs_view_repair'])
        self.assertIn('top', gate['repair_views'])
        self.images['top'] = top.transpose(Image.Transpose.ROTATE_90)
        self.assertEqual(self.gate()['views']['top']['reason'], 'top_orientation_wrong')
        self.images['top'] = top
        self.images['left'] = self.images['left'].transpose(Image.Transpose.FLIP_LEFT_RIGHT)
        gate = self.gate()
        self.assertIn('left', gate['repair_views'])
        self.assertEqual(gate['views']['left']['reason'], 'side_orientation_suspect')

    def test_redundant_views_and_audit_cli(self):
        self.images['right'] = self.images['left'].copy()
        self.images['back'] = self.images['front'].resize((180, 100))
        refs = self.root / 'refs.json'
        refs.write_text(json.dumps(self.refs(), allow_nan=False))
        cmd = [sys.executable, '-B', str(ROOT/'atomic_blender_mcp'/'agent_view_gate.py'),
               '--refs', str(refs), '--out-dir', str(self.root)]
        gate = json.loads(subprocess.check_output(cmd, cwd=self.root))
        self.assertFalse(gate['needs_view_repair'])
        self.assertEqual(gate['trusted_geometry_views'], ['front', 'left', 'top'])
        self.assertEqual(gate['views']['right']['reason'], 'side_orientation_suspect')
        items = [{'view': 'top', 'reason': 'occluded'}]
        path = self.root / 'view_gate.json'
        first = apply_audit_demotions(path, items)
        self.assertEqual((gate['gate_revision'], first['gate_revision']), (1, 2))
        self.assertRegex(gate['trusted_hash'], r'^[0-9a-f]{64}$')
        self.assertNotEqual(gate['trusted_hash'], first['trusted_hash'])
        self.assertEqual(first, apply_audit_demotions(path, items))
        self.assertEqual(first['trusted_geometry_views'], ['front', 'left'])
        self.assertEqual(first['trusted_projection_views'], ['front', 'left'])
        self.assertEqual(json.loads(path.read_text())['views']['top']['reason'], 'occluded')
        Image.new('RGBA', (240, 240), 'red').save(first['views']['front']['aligned_path'])
        changed = apply_audit_demotions(path, items)
        self.assertEqual(changed['gate_revision'], 3)
        self.assertNotEqual(changed['trusted_hash'], first['trusted_hash'])

    def test_thin_diagonal_strut_preserved_in_high_res_visual_hull(self):
        # 1px diagonal antenna/strut on 1024x1024 must not vanish to 0% hull explained under downsampling
        front = Image.new('RGBA', (1024, 1024), (0, 0, 0, 0))
        left = Image.new('RGBA', (1024, 1024), (0, 0, 0, 0))
        ImageDraw.Draw(front).line((200, 900, 820, 120), fill=(180, 180, 180, 255), width=1)
        ImageDraw.Draw(left).line((200, 900, 820, 120), fill=(180, 180, 180, 255), width=1)
        p_front = self.root / 'thin_front.png'
        p_left = self.root / 'thin_left.png'
        front.save(p_front)
        left.save(p_left)
        from atomic_blender_mcp.agent_view_gate import evaluate_view_gate
        gate = evaluate_view_gate({'front': str(p_front), 'left': str(p_left)}, self.root / 'thin_gate')
        self.assertGreaterEqual(gate['views']['front']['explained_pct'], 95.0)
        self.assertEqual(gate['views']['front']['geometry'], 'trusted')
        self.assertEqual(gate['algo_version'], 2)
        # P2-10: Passing BOTH --refs and --demote-json on an existing old gate file must recompute fresh geometry AND apply demotions!
        old_dir = self.root / 'legacy_gate'
        old_dir.mkdir(parents=True, exist_ok=True)
        (old_dir / 'view_gate.json').write_text(json.dumps({'schema_version': 1, 'views': {'front': {'geometry': 'rejected', 'reason': 'visual_hull_conflict'}}}), encoding='utf8')
        refs_p = old_dir / 'refs.json'
        refs_p.write_text(json.dumps({'front': str(p_front), 'left': str(p_left)}), encoding='utf8')
        demote_p = old_dir / 'demote.json'
        demote_p.write_text(json.dumps({'rejected_views': [{'view': 'left', 'reason': 'audit_rejected'}]}), encoding='utf8')
        cmd = [sys.executable, '-B', str(ROOT/'atomic_blender_mcp'/'agent_view_gate.py'),
               '--refs', str(refs_p), '--out-dir', str(old_dir), '--demote-json', str(demote_p)]
        migrated = json.loads(subprocess.check_output(cmd, cwd=self.root))
        self.assertEqual(migrated['algo_version'], 2)
        self.assertEqual(migrated['views']['front']['geometry'], 'trusted')
        self.assertEqual(migrated['views']['left']['geometry'], 'rejected')
        self.assertEqual(migrated['views']['left']['reason'], 'audit_rejected')


if __name__ == '__main__':
    unittest.main()
