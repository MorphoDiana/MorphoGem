"""Black-box tests: python -B scripts/test_agent_diagnostics.py."""
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from PIL import Image, ImageDraw

CLI = Path(__file__).resolve().parents[1] / 'atomic_blender_mcp' / 'agent_diagnostics.py'


class AgentDiagnosticsTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        image = Image.new('RGBA', (256, 256))
        self.blank = self.save(image, 'blank')
        draw = ImageDraw.Draw(image)
        draw.rectangle((28, 28, 227, 227), fill='gray')
        self.flat = self.save(image, 'flat')
        draw.ellipse((150, 60, 190, 100), fill='black')
        self.detail = self.save(image, 'detail')
        self.thin = self.save(image.resize((128, 256)), 'thin')

    def save(self, image, name):
        path = self.root / f'{name}.png'
        image.save(path)
        return str(path)

    def run_cli(self, refs, renders, stage='clay', held=None):
        out = self.root / stage
        cmd = [sys.executable, '-B', str(CLI), '--stage', stage, '--out-dir', str(out)]
        for key, data in [('refs', refs), ('renders', renders)]:
            path = self.root / f'{key}.json'
            path.write_text(data if isinstance(data, str) else json.dumps(data), encoding='utf-8')
            cmd.extend(['--' + key, str(path)])
        if held:
            cmd.extend(['--held-out', held])
        subprocess.run(cmd, cwd=self.root, check=True, timeout=60)
        return json.loads((out / 'diagnostics.json').read_text(encoding='utf-8'))

    def test_missing_detail_localized_independently_of_shape(self):
        refs = {'front': self.detail, 'back': self.detail, 'left': self.flat}
        report = self.run_cli(refs, {'front': self.flat, 'back': self.detail, 'left': self.thin})
        self.assertFalse(report['warnings'])
        by_view = {d['view']: d for d in report['details']}
        front = by_view['front']
        self.assertEqual(front['silhouette_iou_pct'], 100)
        self.assertIsNone(front['silhouette_bbox'])
        self.assertGreater(front['missing_edge_pct'], 95)
        x, y, right, bottom = front['worst_bbox']
        self.assertTrue(256 < x < 345 < right < 460 and 60 < y < 155 < bottom < 256)
        self.assertEqual(by_view['back']['missing_edge_pct'], 0)
        self.assertIsNone(by_view['back']['worst_bbox'])
        self.assertLess(by_view['left']['silhouette_iou_pct'], 60)
        self.assertIsNotNone(by_view['left']['silhouette_bbox'])
        self.assertIsNone(by_view['left']['worst_bbox'])

    def test_ranked_patches_and_board_match_normalized_defects(self):
        report = self.run_cli({'front': self.detail, 'back': self.flat, 'left': self.flat},
                              {'front': self.flat, 'back': self.detail, 'left': self.thin})
        hits = report['hotspots']
        self.assertEqual([h['rank'] for h in hits], list(range(1, len(hits)+1)))
        scores = [h['severity'] for h in hits]
        self.assertEqual(scores, sorted(scores, reverse=True))
        self.assertTrue(all(0 < s <= 100 for s in scores))
        by_kind = {(h['view'], h['kind']): h for h in hits}
        self.assertIn(('left', 'missing_geometry'), by_kind)
        for pair in [('front', 'missing_edge'), ('back', 'extra_edge')]:
            hit = by_kind[pair]
            x, y, r, b = hit['bbox']
            self.assertTrue(256 < x < 345 < r < 460 and 60 < y < 155 < b < 256)
            self.assertGreater(hit['metrics']['affected_px'], 100)
        self.assertNotEqual(report['board_path'], report['local_board_path'])
        with Image.open(report['local_board_path']) as board:
            self.assertEqual(board.format, 'PNG')
            w, height = board.size
            row = height // len(hits)
            i = by_kind['front', 'missing_edge']['rank'] - 1
            # A missing black circle is visible only in the reference close-up.
            ref = board.crop((w//4, i*row+48, w//2, (i+1)*row-16))
            render = board.crop((w//2, i*row+48, 3*w//4, (i+1)*row-16))
            self.assertLess(ref.getpixel((ref.width//2, ref.height//2))[0], 10)
            self.assertGreater(render.getpixel((ref.width//2, ref.height//2))[0], 100)

    def test_low_contrast_relief_without_canny_edges(self):
        with Image.open(self.flat) as image:
            ImageDraw.Draw(image).rectangle((75, 85, 115, 115), fill=(144, 144, 144))
            relief = self.save(image, 'relief')
        report = self.run_cli({'front': relief}, {'front': self.flat})
        detail = report['details'][0]
        self.assertEqual(detail['missing_edge_px'], 0)
        self.assertGreater(detail['local_metrics']['structure_mismatch_px'], 30)
        self.assertEqual(report['hotspots'][0]['kind'], 'structure_mismatch')
        self.assertGreaterEqual(report['hotspots'][0]['metrics']['mean_contrast_error'], 5)

    def test_isoluminant_patch_only_scored_as_color_outside_clay(self):
        with Image.open(self.flat) as image:
            ImageDraw.Draw(image).rectangle((155, 65, 170, 80), fill=(255, 88, 0))
            color = self.save(image, 'color')
            padded = Image.new('RGBA', (410, 400))
            padded.paste(image, (130, 25))
            shifted = self.save(padded, 'shifted')
        for stage in ('clay', 'coloring', 'material'):
            with self.subTest(stage=stage):
                report = self.run_cli({'front': color, 'back': color},
                                      {'front': self.flat, 'back': shifted}, stage)
                details = {d['view']: d['local_metrics'] for d in report['details']}
                self.assertEqual(details['back']['structure_mismatch_px'], 0)
                if stage == 'clay':
                    self.assertIsNone(details['front']['mean_delta_e'])
                    self.assertFalse(report['hotspots'])
                    continue
                self.assertEqual(details['back']['mean_delta_e'], 0)
                self.assertLess(details['front']['mean_delta_e'], 1)
                self.assertGreater(details['front']['color_mismatch_px'], 500)
                self.assertEqual(len(report['hotspots']), 1)
                hit = report['hotspots'][0]
                self.assertEqual((hit['view'], hit['kind']), ('front', 'color_mismatch'))
                self.assertGreater(hit['metrics']['mean_delta_e'], 50)
                x, y, r, b = hit['bbox']
                self.assertTrue(295 < x < 330 < r < 370 and 100 < y < 135 < b < 175)

    def test_stage_scores_and_independent_holdout(self):
        for stage, metric in [('clay', 'strict_overall_pct'), ('coloring', 'overall_pct'), ('material', 'overall_pct')]:
            with self.subTest(stage=stage):
                report = self.run_cli({'front': self.detail, 'iso': self.detail},
                                      {'front': self.detail, 'iso': self.thin}, stage, 'iso')
                self.assertFalse(report['warnings'])
                self.assertEqual([d['view'] for d in report['details']], ['front'])
                self.assertAlmostEqual(report['score'], report['details'][0]['metrics'][metric], delta=0.06)
                held = report['held_out']
                self.assertEqual(held['details'][0]['view'], 'iso')
                self.assertGreater(report['score'], held['score'])
                self.assertNotEqual(report['board_path'], held['board_path'])
                self.assertEqual(report['hotspots'], [])
                self.assertIsNone(report['local_board_path'])
                self.assertEqual({h['view'] for h in held['hotspots']}, {'iso'})
                self.assertEqual(Path(held['local_board_path']).parent, self.root / stage / 'held_out')
                self.assertTrue(Path(held['local_board_path']).is_file())

    def test_bad_inputs_do_not_block_other_views(self):
        bad = self.root / 'broken.png'
        bad.write_bytes(b'not a PNG')
        refs = {'front': self.flat, 'back': self.thin, 'top': str(bad), 'bottom': self.blank, 'right': self.flat}
        report = self.run_cli(refs, {k: v for k, v in refs.items() if k != 'right'}, held='iso')
        self.assertIsInstance(report['score'], (float, int))
        self.assertIsNone(report['held_out']['score'])
        self.assertEqual(len(report['details']), 2)
        for term in ('conflicting', 'top', 'bottom', 'right', 'iso'):
            self.assertIn(term, ' '.join(report['warnings']))

    def test_no_usable_pairs_and_conflicting_manifest(self):
        refs = '{"front":%s,"front":%s}' % (json.dumps(self.flat), json.dumps(self.detail))
        report = self.run_cli(refs, {'front': self.flat})
        self.assertIsNone(report['score'])
        self.assertEqual(report['details'], [])
        self.assertEqual(report['hotspots'], [])
        self.assertIsNone(report['local_board_path'])
        self.assertIn('conflicting', ' '.join(report['warnings']))


if __name__ == '__main__':
    unittest.main()
