"""Run: python scripts/test_view_fidelity.py. Synthetic images only."""
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from PIL import Image, ImageDraw
import prepare_guides as guides


class ViewsAuditTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.red = self.image('red', circle=True, color='red')
        self.green = self.image('green')

    def image(self, name, bbox=(16, 16, 80, 80), circle=False, color='green', opaque=False, detail=None):
        im = Image.new('RGBA', (96, 96), 'white' if opaque else (255, 255, 255, 0))
        draw = ImageDraw.Draw(im)
        (draw.ellipse if circle else draw.rectangle)(bbox, fill=color)
        if detail:
            draw.rectangle(*detail)
        path = self.root / f'{name}.png'
        im.save(path)
        return path

    def audit(self, front, side=None, back=None, ref=None, projection='unknown'):
        views = self.root / 'views.json'
        views.write_text(json.dumps(dict(front=front, side=side or front, back=back or front), default=str))
        return guides.build_views_audit_board(views, self.root / 'board.png', self.root / 'metrics.json', ref,
                                             reference_projection=projection)

    def test_same_geometry_only_joint_color_and_shape_conflict_blocks(self):
        good = self.audit(self.green, ref=self.green)
        bad = self.audit(self.green, ref=self.red)
        self.assertEqual(good['reference_comparison']['status'], 'compared')
        self.assertEqual(good['quant_score_pct'], 100)
        self.assertEqual(bad['mirror_pair_score_pct'], good['mirror_pair_score_pct'])
        self.assertLess(bad['quant_score_pct'], 60)
        detail = bad['reference_comparison']
        self.assertEqual(detail['status'], 'mismatch')
        self.assertEqual(detail['projection'], 'unknown')
        self.assertLess(detail['per_view']['front']['silhouette_iou_pct'], 84)
        self.assertGreater(detail['per_view']['front']['color_distance_rgb'], 150)
        self.assertTrue(any(d['code'] == 'REFERENCE_APPEARANCE_MISMATCH' and d['blocking'] for d in bad['auto_defects']))
        self.assertEqual(bad['suspect_views'], ['back', 'front', 'side'])
        for ref in (self.image('shape_only', circle=True), self.image('color_only', color='red')):
            self.assertEqual(self.audit(self.green, ref=ref)['quant_score_pct'], good['quant_score_pct'])
        self.assertEqual(self.audit(self.green, side=self.red, ref=self.red)['reference_comparison']['status'], 'compared')

    def test_uncertain_sources(self):
        opaque = self.image('opaque', circle=True, color='red', opaque=True)
        cropped = self.image('cropped', (-12, 16, 52, 80), circle=True, color='red')
        for ref, projection, reason in [(opaque, 'unknown', 'no_reliable_alpha'), (cropped, 'unknown', 'possible_crop'),
                                        (self.red, 'perspective', 'perspective_not_comparable')]:
            with self.subTest(reason=reason):
                res = self.audit(self.green, ref=ref, projection=projection)
                self.assertEqual(res['reference_comparison']['status'], 'inconclusive')
                self.assertEqual(res['reference_comparison']['reason'], reason)
                self.assertEqual(res['auto_defects'], [])

    def test_side_depth_is_free_but_height_and_occupancy_must_agree(self):
        side = self.image('side', (32, 16, 64, 80))
        good = self.audit(self.green, side)
        self.assertEqual(good['reference_comparison']['status'], 'unavailable')
        self.assertEqual(good['quant_score_pct'], 100)
        self.assertEqual(good['auto_defects'], [])
        gap = self.image('gap', (32, 16, 64, 80), detail=((32, 38, 64, 58), (0, 0, 0, 0)))
        thin = self.image('thin', (48, 16, 48, 80))
        shift = self.image('shift', (16, 28, 80, 92))
        for profile, back, view, code in [(gap, self.green, 'side', 'SIDE_Z_GAP'), (thin, self.green, 'side', 'SIDE_DEGENERATE'),
                                          (shift, self.green, 'side', 'Z_LEVEL_MISALIGNED'),
                                          (side, side, 'back', 'FRONT_BACK_GEOMETRY_MISMATCH')]:
            with self.subTest(code=code):
                bad = self.audit(self.green, profile, back)
                self.assertLess(bad['quant_score_pct'], 60)
                self.assertTrue(any(d['code'] == code and d['view'] == view and len(d['bbox']) == 4 and d['fixAction']
                                    for d in bad['auto_defects']))
                if profile == gap:
                    self.assertIn(16, bad['three_view_geometry']['inconsistent_z_bins_32_top_down'])
        pattern = self.image('pattern', detail=((16, 16, 32, 80), 'blue'))
        copied = self.audit(pattern)
        self.assertTrue(any(d['code'] == 'SIDE_FRONT_CLONE' and not d['blocking'] for d in copied['auto_defects']))

    def test_missing_ability_or_input_never_synthesizes_metrics(self):
        with patch.object(guides, 'np', None), self.assertRaisesRegex(RuntimeError, 'NumPy'):
            self.audit(self.green)
        script = '''
          import {generateViewsAuditBoardAndMetrics as audit} from './scripts/mask-and-ratio-guides.mjs';
          import assert from 'node:assert/strict';
          const [front, outBoardPath] = process.argv.slice(1);
          await assert.rejects(audit({viewsMap: {front}, outBoardPath}), /no fallback score.*Incomplete views/s);
          await assert.rejects(audit({viewsMap: {front, back: front, side: outBoardPath}, outBoardPath}), /no fallback score/);
        '''
        subprocess.run(['node', '--input-type=module', '-e', script, self.green, self.root / 'board.png'],
                       cwd=Path(__file__).resolve().parents[1], check=True, timeout=45)
        self.assertFalse(list(self.root.glob('*metrics*.json')))
        self.assertFalse((self.root / 'board.png').exists())


if __name__ == '__main__':
    unittest.main()
