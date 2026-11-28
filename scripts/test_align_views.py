"""Regression tests for scripts.align_views (run: python -m unittest discover -s scripts -p 'test_*.py')."""
import tempfile
import unittest
from pathlib import Path

from PIL import Image

from align_views import align_orthographic_views


class AlignViewsTests(unittest.TestCase):
    def make_rgba_view(self, path: Path, size=(20, 20), box=(5, 3, 15, 17), alpha=255):
        image = Image.new('RGBA', size, (0, 0, 0, 0))
        image.paste((200, 100, 50, alpha), box)
        image.save(path)
        return path

    def test_small_canvas_and_large_margin_do_not_overflow(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            src = self.make_rgba_view(root / 'view.png', size=(20, 20), box=(2, 2, 18, 18))
            result = align_orthographic_views(
                {'front': src}, root / 'out', size=16, margin=0.45, punch_pockets=False
            )['front']
            self.assertLessEqual(result['bbox'][2], 16)
            self.assertLessEqual(result['bbox'][3], 16)
            self.assertGreaterEqual(result['bbox'][0], 0)
            self.assertGreaterEqual(result['bbox'][1], 0)
            with Image.open(result['path']) as image:
                self.assertEqual(image.size, (16, 16))
                self.assertLessEqual(result['bbox'][2] - result['bbox'][0], 3)
                self.assertLessEqual(result['bbox'][3] - result['bbox'][1], 3)

    def test_resized_rgba_alpha_is_not_multiplied_twice(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            src = self.make_rgba_view(root / 'view.png', alpha=128)
            result = align_orthographic_views(
                {'front': src}, root / 'out', size=64, margin=0.1, punch_pockets=False
            )['front']
            with Image.open(result['path']) as image:
                opaque_region_alpha = [
                    image.getpixel((x, y))[3]
                    for y in range(result['bbox'][1], result['bbox'][3])
                    for x in range(result['bbox'][0], result['bbox'][2])
                    if image.getpixel((x, y))[3] >= 100
                ]
            self.assertTrue(opaque_region_alpha)
            self.assertGreaterEqual(max(opaque_region_alpha), 120)
            self.assertLessEqual(max(opaque_region_alpha), 128)

    def test_invalid_size_or_margin_is_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            src = self.make_rgba_view(root / 'view.png')
            for size, margin in ((0, 0.1), (16, 0.5), (16, -0.1)):
                with self.subTest(size=size, margin=margin):
                    with self.assertRaises(ValueError):
                        align_orthographic_views(
                            {'front': src}, root / 'out', size=size, margin=margin
                        )


if __name__ == '__main__':
    unittest.main()
