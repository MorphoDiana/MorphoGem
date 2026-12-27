"""Synthetic Stage B frames and external masked repaint round trips."""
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
from atomic_blender_mcp.agent_coloring_repaint import compose_stage_a_repaint, prepare_stage_a_guide


class StageATests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.out = self.root/'repair'
        self.ref = self.root/'aligned_refs'/'front.png'
        self.ref.parent.mkdir()
        ref = np.zeros((80, 80, 4), np.uint8)
        ref[8:72, 8:72] = (210, 60, 40, 255)
        Image.fromarray(ref).save(self.ref)
        self.original = self.ref.read_bytes()
        self.frame = ref.copy()
        self.frame[8:72, 8:72] = (40, 100, 170, 255)
        self.mask = np.zeros((80, 80), bool)
        self.mask[24:56, 32:48] = True
        self.frame[self.mask] = 0
        Image.fromarray(self.frame).save(self.root/'reg_front.png')
        ids = (ref[..., 3] > 0).astype(np.int32)
        normals = np.zeros((*ids.shape, 3), np.float32)
        normals[..., 2] = 1
        normals[:, 40:] = (.6, 0, .8)
        depth = np.full(ids.shape, 300., np.float32)
        np.savez(self.root/'front.npz', ids=ids, depth=depth, normals=normals)
        np.savez(self.root/'reg_front_meta.npz', ids=ids, depth=depth,
                 valid_mask=ids > 0, rejected_mask=self.mask, bleed_guard=ids == 0)
        self.manifest = self.root/'registered_projection.json'
        self.entry = dict(path='reg_front.png', meta_npz='reg_front_meta.npz', registered=True,
                          stats=dict(source_ref='aligned_refs/front.png', rejected_ratio=.125,
                                     stage_a_needed=True))
        self.manifest.write_text(json.dumps({'front': self.entry}))
        self.paint = np.full_like(ref, (20, 240, 10, 255))
        self.paint[30, 38] = 0
        Image.fromarray(self.paint).save(self.root/'paint.png')

    def test_select_and_guide(self):
        other = dict(self.entry, stats=dict(self.entry['stats'], rejected_ratio=.06, stage_a_needed=False))
        skip = dict(other, stats=dict(other['stats'], rejected_ratio=.059))
        self.entry['stats']['rejected_ratio'] = .01
        self.manifest.write_text(json.dumps(dict(front=self.entry, back=other, top=skip)))
        (self.root/'back.npz').write_bytes((self.root/'front.npz').read_bytes())
        plan = prepare_stage_a_guide(self.manifest, self.root, self.out)
        self.assertEqual(set(plan['views']), {'front', 'back'})
        item = plan['views']['front']
        self.assertEqual(Path(item['source_ref']), self.ref.resolve())
        with Image.open(item['mask_path']) as image:
            np.testing.assert_array_equal(np.array(image), self.mask.astype(np.uint8)*255)
        with Image.open(item['guide_path']) as image:
            guide = np.array(image)
        np.testing.assert_array_equal(guide[~self.mask], self.frame[~self.mask])
        self.assertLess(guide[32, 40, 0], guide[32, 36, 0])
        self.assertEqual(self.original, self.ref.read_bytes())

    def test_cli_palette_feather_and_partial_fill(self):
        cli = ROOT/'atomic_blender_mcp'/'agent_coloring_repaint.py'
        args = [sys.executable, '-B', str(cli), '--reg-manifest', str(self.manifest),
                '--out-dir', str(self.out), '--mode']
        subprocess.run(args + ['prepare', '--geometry-dir', str(self.root)], check=True)
        self.assertTrue((self.out/'stage_a_plan.json').is_file())
        mapping = self.root/'paint.json'
        mapping.write_text(json.dumps(dict(front='paint.png')))
        subprocess.run(args + ['compose', '--repainted-map', str(mapping)], check=True)
        result = json.loads((self.out/'registered_projection.json').read_text(encoding='utf8'))
        self.assertEqual(result['stage_a_applied']['filled_px'], int(self.mask.sum())-1)
        self.assertAlmostEqual(result['front']['stats']['rejected_ratio'], 1/4096)
        with Image.open(result['front']['path']) as image:
            frame = np.array(image)
        np.testing.assert_array_equal(frame[~self.mask], self.frame[~self.mask])
        np.testing.assert_allclose(frame[40, 40], (210, 60, 40, 255), atol=2)
        self.assertTrue(40 < frame[40, 32, 0] < frame[40, 33, 0] < frame[40, 34, 0])
        self.assertEqual(frame[30, 38, 3], 0)
        with np.load(result['front']['meta_npz']) as meta:
            self.assertEqual(meta['rejected_mask'].sum(), 1)
            self.assertTrue(meta['rejected_mask'][30, 38])
            self.assertTrue(meta['valid_mask'][self.mask].all())
            np.testing.assert_array_equal(meta['stage_a_filled'], self.mask & (self.paint[..., 3] > 0))
            np.testing.assert_array_equal(meta['bleed_guard'], meta['ids'] == 0)
        self.assertEqual(self.original, self.ref.read_bytes())

    def test_palette_preserves_two_tone_distribution(self):
        ref = np.zeros_like(self.frame)
        ref[8:40, 8:72] = (115, 80, 60, 255)
        ref[40:72, 8:72] = (215, 100, 65, 255)
        Image.fromarray(ref).save(self.ref)
        paint = np.full_like(ref, (20, 200, 20, 255))
        paint[24:40, 32:48] = (90, 70, 65, 255)
        paint[40:56, 32:48] = (165, 90, 70, 255)
        Image.fromarray(paint).save(self.root/'paint.png')
        result = compose_stage_a_repaint(self.manifest, {'front': self.root/'paint.png'}, self.out)
        with Image.open(result['front']['path']) as image:
            np.testing.assert_allclose(np.array(image)[26:54, 34:46], ref[26:54, 34:46], atol=2)
        self.assertEqual(result['front']['stats']['rejected_ratio'], 0)
        self.assertFalse(result['front']['stats']['stage_a_needed'])

    def test_protect_original(self):
        with self.assertRaises(ValueError):
            compose_stage_a_repaint(self.manifest, {'front': self.root/'paint.png'}, self.ref.parent)
        self.assertEqual(self.original, self.ref.read_bytes())


if __name__ == '__main__':
    unittest.main()
