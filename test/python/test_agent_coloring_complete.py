"""Vision-only regression tests for UV completion."""
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'atomic_blender_mcp'))
import agent_coloring
from agent_coloring_complete import complete_atlas
from vision_fixture import vision_launch


class CompletionTests(unittest.TestCase):
    def test_large_atlas_gutter_uses_nearest_island_without_blending(self):
        ids = np.zeros((6, 4096), np.int32)
        ids[:, 20:22], ids[:, 25:27] = 1, 2
        rgb = np.zeros((*ids.shape, 3), np.uint8)
        rgb[ids == 1], rgb[ids == 2] = [245, 1, 9], [8, 13, 219]
        seen = ids > 0
        result = complete_atlas(rgb, ids, seen, seen, ~seen, ids.astype(np.float32))
        np.testing.assert_array_equal(result[seen], rgb[seen])
        np.testing.assert_array_equal(result[:, 22], rgb[:, 21])
        np.testing.assert_array_equal(result[:, 24], rgb[:, 25])
        np.testing.assert_array_equal(result[:, 4], rgb[:, 20])
        self.assertFalse(result[:, 3].any())

    def setUp(self):
        self.ids = np.zeros((96, 144), np.int32)
        self.seen = np.zeros_like(self.ids, bool)
        self.down = self.seen.copy()
        self.z = np.ones_like(self.ids, np.float32)
        self.rgb = np.zeros((*self.ids.shape, 3), np.uint8)

    def args(self):
        return self.rgb, self.ids, self.ids > 0, self.seen, self.down, self.z

    def test_islands_touching_objects_and_gutter(self):
        self.ids[10:42, 10:46] = 1
        self.ids[10:42, 47:87] = 1
        self.ids[10:42, 87:130] = 2
        for col, color in [(10, [180, 15, 20]), (47, [10, 140, 15]), (87, [15, 10, 160])]:
            self.seen[10:42, col:col+3] = True
            self.rgb[10:42, col:col+3] = color
        self.rgb[(self.ids > 0) & ~self.seen] = [255, 255, 0]
        out = complete_atlas(*self.args())
        np.testing.assert_array_equal(out[self.seen], self.rgb[self.seen])
        self.assertLess(out[10:42, 10:46, 1:].max(), 22)
        self.assertLess(out[10:42, 47:87, 0].max(), 12)
        self.assertLess(out[10:42, 87:130, 1].max(), 12)
        self.assertIn(out[20, 46].tolist(), [out[20, 45].tolist(), out[20, 47].tolist()])
        np.testing.assert_array_equal(out[20, 2], out[20, 10])
        self.assertFalse(out[20, 1].any())

    def test_bridge_feather_depth_and_both_axes(self):
        self.ids[8:88, 8:136] = 1
        self.seen[:] = self.ids > 0
        self.seen[16:80, 28:116] = False
        self.rgb[self.seen] = [80, 100, 140]
        self.rgb[43:53, self.seen[45]] = [180, 50, 45]
        out = complete_atlas(*self.args())
        self.assertGreater(out[48, 68, 0], 145)
        self.assertLess(out[48, 68, 2], 45)
        self.assertLess(abs(int(out[30, 28, 2])-140), 6)
        self.assertTrue(116 <= out[48, 68, 0] < out[48, 30, 0])
        self.assertLess(np.abs(np.diff(out[30, 24:65, 2].astype(int))).max(), 6)
        rotated = complete_atlas(*(a.swapaxes(0, 1) for a in self.args()))
        np.testing.assert_allclose(rotated[68, 48], out[48, 68], atol=1)

    def test_isolated_line_in_plain_paint_does_not_tile_over_hidden_faces(self):
        self.ids[2:58, 3:138] = 1
        self.seen[:] = self.ids == 1
        self.rgb[self.seen] = [9, 147, 132]
        self.rgb[4, 3:138] += 22
        self.ids[65:95, 3:65] = 1
        self.ids[65:95, 73:138] = 1
        self.down[65:95, 73:138] = True
        out = complete_atlas(*self.args())
        np.testing.assert_array_equal(out[self.seen], self.rgb[self.seen])
        self.assertTrue(np.all(out[65:95, 3:65] == [9, 147, 132]))
        self.assertTrue(np.all(out[65:95, 73:138] == [7, 115, 103]))

    def test_hidden_island_lower_trim_texture_and_subprocess(self):
        self.ids[2:50, 5:65] = 1
        self.seen[:] = self.ids == 1
        self.rgb[self.seen] = [175, 95, 80]
        self.z[27:50] = .2
        noise = np.random.default_rng(1).integers(-8, 9, (23, 60, 1))
        self.rgb[27:50, 5:65] = noise + [60, 85, 125]
        self.rgb[27:50, 5:17] = [255, 220, 0]
        self.down[56:90, 9:60] = True
        self.ids[self.down] = 1
        self.ids[50:80, 80:120] = 2
        out = complete_atlas(*self.args())
        np.testing.assert_allclose(out[self.down].mean(0), np.array([60, 85, 125])*.78, atol=2)
        self.assertGreater(out[self.down, 0].std(), .5)
        self.assertGreater(out[65, 88, 0], 100)
        with vision_launch(agent_coloring), \
             patch.object(agent_coloring, '_transfer_colors', side_effect=AssertionError):
            actual, transferred = agent_coloring._complete_atlas(*self.args())
        np.testing.assert_array_equal(actual, out)
        np.testing.assert_array_equal(transferred, (self.ids > 0) & ~self.seen)

    def test_sparse_bright_rim_uses_global_base_for_hidden_backplate(self):
        self.ids[4:24, 4:64] = 1
        self.seen[:] = self.ids == 1
        body = [90, 55, 35]
        self.rgb[self.seen] = body
        # One rim falls below 64 samples, the other covers less than 5%.
        for key, x, width, size in ((2, 4, 8, 10), (3, 32, 80, 60)):
            rim = np.s_[30, x:x+width]
            self.ids[rim] = key
            self.ids[34:34+size, x:x+size] = key
            self.seen[rim] = True
            self.rgb[rim] = [250, 250, 250]
        out = complete_atlas(*self.args())
        self.assertTrue(np.all(out[(self.ids > 1) & ~self.seen] == body))
        np.testing.assert_array_equal(out[self.seen], self.rgb[self.seen])

    def test_lower_band_only_contains_warning_stripe(self):
        self.ids[4:44, 5:60] = 1
        self.seen[:] = self.ids == 1
        self.rgb[self.seen] = [50, 80, 100]
        self.z[38:44] = .1
        self.rgb[38:44, 5:60] = [255, 215, 0]
        self.down[50:76, 5:60] = True
        self.ids[self.down] = 1
        out = complete_atlas(*self.args())
        np.testing.assert_array_equal(out[60, 10], [39, 62, 78])
        with patch.object(agent_coloring, 'bpy', None):
            fallback, _ = agent_coloring._complete_atlas(*self.args())
        np.testing.assert_array_equal(fallback[60, 10], [39, 62, 78])


if __name__ == '__main__':
    unittest.main()
