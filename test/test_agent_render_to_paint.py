"""Vision Python checks for auxiliary cameras, palette anchors and gating."""
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'atomic_blender_mcp'))
import agent_render_to_paint as r2p


class AuxiliaryViews(unittest.TestCase):
    def test_weights_anchor_and_rejection(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root/'scene_bounds.json').write_text(json.dumps(dict(min=[0]*3, max=[1]*3)))
            ids = np.zeros((512, 512), np.int32)
            ids[70:440, 120:410] = 1
            normals = np.zeros((*ids.shape, 3), np.float32)
            normals[..., 2] = 1
            weights = dict(front=1., left=1., top=1., right=1., back=.95, iso_back=.78, underside=.82, iso=.78)
            for name in weights:
                np.savez(root/f'{name}.npz', ids=ids, normals=normals, depth=ids.astype(np.float32))
            guide = r2p.prepare_r2p_guides(root, root/'out', list(weights))
            self.assertLess(guide['views']['underside']['camera']['facing'][2], 0)
            self.assertGreater(guide['views']['iso_back']['camera']['facing'][1], 0)

            def paint(name, color, mask):
                rgb = np.full(normals.shape, 255, np.uint8)
                rgb[mask] = color
                path = root / name
                Image.fromarray(rgb).save(path)
                return path

            front = paint('front.png', [30, 75, 120], ids > 0)
            secondary = paint('aux.png', [150, 75, 40], ids > 0)
            paints = dict.fromkeys(reversed(weights), secondary)
            paints['front'] = front
            with patch.object(r2p, '_anchor_palette', wraps=r2p._anchor_palette) as anchor:
                result = r2p.pack_r2p_views(root, paints, {}, root/'out')
            self.assertEqual({k: v['weight'] for k, v in result.items()}, weights)
            np.testing.assert_array_equal(anchor.call_args.args[1][200, 200, :3], [30, 75, 120])

            bad = paint('bad.png', [70, 90, 100], np.indices(ids.shape)[0] < 30)
            result = r2p.pack_r2p_views(root, dict(front=front, back=bad, underside='', iso_back=secondary),
                                        dict(front=front), root/'out', concept_path=front)
            self.assertEqual(set(result), {'front', 'iso_back'})
            report = json.loads((root/'out'/'r2p_report.json').read_text())['views']
            for view in ('back', 'underside'):
                self.assertEqual(report[view]['status'], 'skipped')
                self.assertTrue(report[view]['reason'])
            (root/'underside.npz').unlink()
            partial = r2p.prepare_r2p_guides(root, root/'out', ['front', 'underside'])
            self.assertEqual(partial['order'], ['front'])
            self.assertIn('underside', partial['warnings'])


if __name__ == '__main__':
    unittest.main()
