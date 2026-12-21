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
        self.assertIn('conflicting', ' '.join(report['warnings']))


if __name__ == '__main__':
    unittest.main()
