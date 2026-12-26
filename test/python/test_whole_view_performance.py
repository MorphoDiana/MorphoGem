"""Guard image work per gate invocation without depending on wall-clock timings."""
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from atomic_blender_mcp.agent_view_gate import evaluate_view_gate
from scripts.align_views import _bleed_transparent_rgba, decontaminate_white


class WholeViewPerformanceTests(unittest.TestCase):
    def test_each_gate_reads_each_source_once_and_rechecks_changed_pixels(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            refs = {role: root / f'{role}.png' for role in ('front', 'left', 'top', 'back', 'right')}

            def write_image(path, width):
                canvas = Image.new('RGBA', (160, 160))
                canvas.paste('gray', (16, 16, 16 + width, 116))
                canvas.save(path)

            def check(folder):
                with patch.object(Image, 'open', wraps=Image.open) as opened:
                    result = evaluate_view_gate(refs, root / folder, part_id='whole', whole_views=True)
                sources = [Path(call.args[0]) for call in opened.call_args_list
                           if isinstance(call.args[0], (Path, str)) and Path(call.args[0]) in refs.values()]
                self.assertCountEqual(sources, refs.values())
                return result

            for path in refs.values():
                write_image(path, 100)
            first = check('preflight')
            self.assertTrue(first['closure_verified'])
            self.assertFalse(first['needs_view_repair'])
            write_image(refs['top'], 130)
            second = check('checkpoint')
            self.assertFalse(second['closure_verified'])
            self.assertIn('top', second['repair_views'])
            self.assertNotEqual(first['trusted_hash'], second['trusted_hash'])

    def test_edge_unmixing_and_bleed_are_pixel_exact_across_alpha_thresholds(self):
        # Baseline values include transparent, soft-edge and opaque pixels on both sides.
        alpha = np.array([[0, 1, 2, 3, 16, 32, 128, 234, 235, 249, 255, 190, 32, 1, 0]], dtype=np.uint8)
        rgb = np.arange(alpha.size * 3, dtype=np.uint8).reshape(1, -1, 3) * 5 + 4
        rgba = np.dstack((rgb, alpha))
        got = decontaminate_white(rgba[:, :, :3], alpha.astype(np.float32) / 255)
        np.testing.assert_array_equal(got, [[
            [124, 129, 134], [124, 129, 134], [124, 129, 134], [112, 116, 121], [112, 116, 121],
            [106, 111, 115], [71, 73, 76], [103, 108, 114], [124, 129, 134], [139, 144, 149],
            [154, 159, 164], [145, 151, 157], [132, 136, 141], [154, 159, 164], [154, 159, 164],
        ]])
        expected = rgba.copy()
        expected[:, :3, :3] = rgb[:, 8:9]
        expected[:, -2:, :3] = rgb[:, 10:11]
        np.testing.assert_array_equal(np.asarray(_bleed_transparent_rgba(Image.fromarray(rgba))), expected)


if __name__ == '__main__':
    unittest.main()
