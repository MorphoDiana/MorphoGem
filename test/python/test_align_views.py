"""Regression tests for scripts.align_views (run: python -m unittest discover -s test/python -p 'test_*.py')."""
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from PIL import Image

SCRIPTS_DIR = Path(__file__).resolve().parents[2] / 'scripts'
sys.path.insert(0, str(SCRIPTS_DIR))
from align_views import (_HAS_CV2_NUMPY, InvalidPartSheet, split_sheet_2x2, align_orthographic_views,
                         remove_white_background_and_pockets, _sheet_edge_colors)


class AlignViewsTests(unittest.TestCase):
    def test_wide_gutter_beats_a_nearly_white_notch_without_cutting_tips(self):
        # The deep notch at x=213 is 96% white. The true gutter (186..209)
        # exceeds the 4% width used for detecting divider rules.
        sheet = Image.new('RGB', (400, 400), 'white')
        for box in [(20, 24, 175, 176), (217, 24, 380, 176),
                    (20, 224, 186, 376), (210, 224, 380, 376)]:
            sheet.paste('navy', box)
        sheet.paste('white', (213, 224, 214, 360))
        for image in (sheet, sheet.transpose(Image.Transpose.TRANSPOSE)):
            cells = split_sheet_2x2(image, 'front,left,right,back', check_part_sheet=True)
            self.assertEqual(sum(c.getchannel('R').histogram()[0] for c in cells.values()),
                             image.getchannel('R').histogram()[0])
            with tempfile.TemporaryDirectory() as td:
                aligned = align_orthographic_views(cells, Path(td), 128, check_part_sheet=True)
                self.assertEqual(len(aligned), 4)

        # A real connection across the gutter still invalidates the sheet.
        sheet.paste('navy', (180, 290, 220, 294))
        cells = split_sheet_2x2(sheet, 'front,left,right,back', check_part_sheet=True)
        with tempfile.TemporaryDirectory() as td:
            with self.assertRaisesRegex(InvalidPartSheet, 'clipped'):
                align_orthographic_views(cells, Path(td), 128, check_part_sheet=True)
            self.assertEqual(list(Path(td).iterdir()), [])

    def test_narrow_white_gutters_retain_foreground_and_clear_cell_edges(self):
        # Opposite wide faces define the edges of the vertical gutter.
        # The horizontal gap is also narrower than 4% of the sheet.
        sheet = Image.new('RGB', (400, 400), 'white')
        boxes = [(20, 24, 195, 192), (240, 24, 370, 192),
                 (32, 204, 162, 372), (207, 204, 382, 372)]
        for box in boxes:
            sheet.paste('navy', box)
        cells = split_sheet_2x2(sheet, 'front,left,right,back', check_part_sheet=True)
        for cell, box in zip(cells.values(), boxes):
            x0, y0, x1, y1 = box
            self.assertEqual(cell.getchannel('R').histogram()[0], (x1-x0)*(y1-y0))
        with tempfile.TemporaryDirectory() as td:
            result = align_orthographic_views(cells, Path(td), 128, check_part_sheet=True)
            self.assertEqual(result['front']['bbox'], result['back']['bbox'])
            self.assertEqual(result['left']['bbox'], result['right']['bbox'])

    @unittest.skipUnless(_HAS_CV2_NUMPY, 'requires the OpenCV matting path')
    def test_sheet_matte_is_local_and_preserves_alpha_outlines_and_white_trim(self):
        base = (19, 146, 132)
        raw = Image.new('RGB', (100, 100), 'white')
        raw.paste(base, (10, 10, 90, 90))
        for x, color in enumerate([(242, 255, 255), (167, 218, 213), (35, 135, 127)], 10):
            raw.paste(color, (x, 20, x+1, 35))
        raw.paste((236, 239, 240), (10, 40, 13, 50))
        raw.paste((18, 39, 48), (10, 55, 11, 65))
        raw.paste((214, 240, 235), (10, 70, 11, 80))
        raw.paste((145, 196, 192), (11, 70, 12, 80))
        raw.paste((27, 61, 103), (12, 70, 13, 80))
        raw.paste((19, 146, 132), (4, 20, 6, 70))
        before = remove_white_background_and_pockets(raw)
        after = _sheet_edge_colors(raw, before)
        self.assertEqual(before.getchannel('A').tobytes(), after.getchannel('A').tobytes())
        self.assertGreater(before.getpixel((11, 28))[0], 100)
        for x in range(10, 13):
            self.assertEqual(after.getpixel((x, 28))[:3], base)
        for p in [(10, 45), (11, 45), (10, 60), (12, 75), (4, 30), (5, 30), (45, 45)]:
            self.assertEqual(after.getpixel(p), before.getpixel(p), p)
        self.assertEqual(_sheet_edge_colors(before, before).tobytes(), before.tobytes())

    def test_checked_part_sheet_refuses_bad_cells_before_writing_any_output(self):
        sheet = Image.new('RGB', (400, 400), 'white')
        for x, y, w in [(100, 100, 65), (300, 100, 42), (100, 300, 42), (300, 300, 65)]:
            sheet.paste('navy', (x-w, y-70, x+w, y+70))
        with tempfile.TemporaryDirectory() as td:
            def align(img):
                cells = split_sheet_2x2(img, 'front,left,right,back', check_part_sheet=True)
                return align_orthographic_views(cells, Path(td), 128, check_part_sheet=True)

            for case, box in [('missing', None), ('noise', (299, 299, 302, 302)),
                              ('clipped', (240, 230, 400, 370)), ('height', (240, 275, 360, 325)),
                              ('aspect', (282, 230, 318, 370))]:
                with self.subTest(case=case):
                    bad = sheet.copy()
                    bad.paste('white', (200, 200, 400, 400))
                    if box:
                        bad.paste('navy', box)
                    with self.assertRaises(InvalidPartSheet):
                        align(bad)
                    self.assertEqual(list(Path(td).iterdir()), [])
            result = align(sheet)
            self.assertEqual(list(result), ['front', 'left', 'right', 'back'])
            self.assertEqual(result['front']['bbox'], result['back']['bbox'])
            self.assertNotEqual(result['front']['bbox'], result['left']['bbox'])

    def test_sheet_and_separate_optional_back(self):
        sheet = Image.new('RGB', (400, 400), 'white')
        sheet.paste('black', (210, 0, 213, 400))
        sheet.paste('black', (0, 188, 400, 191))
        for x, y, w, h in [(20, 50, 160, 20), (250, 50, 100, 60),
                           (50, 230, 100, 140), (250, 230, 60, 140)]:
            sheet.paste('navy', (x, y, x+w, y+h))
        parts = split_sheet_2x2(sheet)
        self.assertEqual(parts['iso'].size, (206, 184))
        with self.assertRaises(ValueError):
            split_sheet_2x2(sheet, 'top,top,left,front')
        with tempfile.TemporaryDirectory() as td:
            sheet.save(Path(td)/'sheet.png')
            separate = []
            for name, image in parts.items():
                image.save(Path(td)/f'{name}.png')
                separate.extend(['--'+name, f'{name}.png'])
            baseline = align_orthographic_views({k:v for k,v in parts.items() if k != 'iso'}, td, 200)
            for args in (['--sheet-2x2', 'sheet.png'], separate):
                cmd = [sys.executable, '-B', str(SCRIPTS_DIR / 'align_views.py'),
                       '--out-dir', td, '--size', '200', *args]
                aligned = json.loads(subprocess.check_output(cmd, cwd=td))['aligned']
                self.assertEqual(set(aligned), set(parts))
                for key in baseline:
                    self.assertEqual(aligned[key]['bbox'], baseline[key]['bbox'])
                self.assertEqual(aligned['iso']['bbox'], [12, 89, 188, 111])
                self.assertEqual(aligned['front']['topY'], aligned['left']['topY'])
                self.assertEqual(aligned['top']['leftX'], aligned['front']['leftX'])
                self.assertEqual(aligned['top']['topY'], aligned['left']['leftX'])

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

    def test_single_mode_white_background_cutout_and_centering(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            src = root / 'raw_part.png'
            rgb = Image.new('RGB', (120, 80), (255, 255, 255))
            rgb.paste((40, 120, 190), (20, 15, 100, 65))
            rgb.save(src)

            out_dir = root / 'out'
            script = SCRIPTS_DIR / 'align_views.py'
            proc = subprocess.run(
                [
                    sys.executable,
                    str(script),
                    '--single', str(src),
                    '--out-dir', str(out_dir),
                    '--size', '128',
                    '--prefix', 'part_design_01',
                ],
                capture_output=True,
                text=True,
                check=True,
            )
            payload = json.loads(proc.stdout)
            self.assertTrue(payload['ok'])
            self.assertIn('design', payload['aligned'])
            out_file = Path(payload['aligned']['design']['path'])
            self.assertEqual(out_file.name, 'part_design_01-design.png')
            self.assertTrue(out_file.exists())

            with Image.open(out_file) as img:
                self.assertEqual(img.mode, 'RGBA')
                self.assertEqual(img.size, (128, 128))
                # Pure white corners must be transparent after cutout
                for corner in ((0, 0), (127, 0), (0, 127), (127, 127)):
                    self.assertEqual(img.getpixel(corner)[3], 0)
                # Center must be opaque blue subject
                r, g, b, a = img.getpixel((64, 64))
                self.assertEqual(a, 255)
                self.assertGreater(b, r)
                x0, y0, x1, y1 = payload['aligned']['design']['bbox']
                # Subject centered cleanly inside square canvas
                self.assertAlmostEqual((x0 + x1) / 2, 64, delta=2)
                self.assertAlmostEqual((y0 + y1) / 2, 64, delta=2)
                # Aspect ratio preserved (original 80x50 -> wider than tall)
                self.assertGreater(x1 - x0, y1 - y0)

    def test_six_view_orthographic_xy_scale_alignment(self):
        script = SCRIPTS_DIR / 'align_views.py'
        cases = [
            # (label, X_width, Y_depth, Z_height)
            ('wide_shield', 60, 30, 120),
            ('deep_blade', 16, 56, 120),
        ]
        for label, wx, wy, wz in cases:
            with self.subTest(case=label), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                # Deliberately draw each raw view at different raw zoom levels to verify unified 3D scaling
                def write_rect(name, rw, rh):
                    p = root / name
                    im = Image.new('RGB', (rw + 24, rh + 24), (255, 255, 255))
                    im.paste((30, 140, 210), (12, 12, 12 + rw, 12 + rh))
                    im.save(p)
                    return p

                raw_front = write_rect('front.png', wx, wz)
                raw_back = write_rect('back.png', int(wx * 1.5), int(wz * 1.5))
                raw_left = write_rect('left.png', int(wy * 0.75), int(wz * 0.75))
                raw_right = write_rect('right.png', int(wy * 1.25), int(wz * 1.25))
                # Raw top & bottom zoomed 2x larger than world scale
                raw_top = write_rect('top.png', wx * 2, wy * 2)
                raw_bottom = write_rect('bottom.png', int(wx * 1.5), int(wy * 1.5))

                out_dir = root / 'out'
                proc = subprocess.run(
                    [
                        sys.executable, str(script),
                        '--front', str(raw_front),
                        '--left', str(raw_left),
                        '--right', str(raw_right),
                        '--back', str(raw_back),
                        '--top', str(raw_top),
                        '--bottom', str(raw_bottom),
                        '--out-dir', str(out_dir),
                        '--size', '256',
                        '--prefix', label,
                    ],
                    capture_output=True,
                    text=True,
                    check=True,
                )
                aligned = json.loads(proc.stdout)['aligned']
                self.assertEqual(set(aligned.keys()), {'front', 'left', 'right', 'back', 'top', 'bottom'})

                # 1. All 4 horizontal views must share identical topY and bottomY
                ref_top = aligned['front']['topY']
                ref_bot = aligned['front']['bottomY']
                for k in ('left', 'right', 'back'):
                    self.assertAlmostEqual(aligned[k]['topY'], ref_top, delta=1)
                    self.assertAlmostEqual(aligned[k]['bottomY'], ref_bot, delta=1)

                # 2. Both plans must match X width and Y depth under the same world scale.
                front_w = aligned['front']['rightX'] - aligned['front']['leftX']
                side_y = aligned['left']['rightX'] - aligned['left']['leftX']
                front_h = ref_bot - ref_top
                for k in ('top', 'bottom'):
                    tw = aligned[k]['rightX'] - aligned[k]['leftX']
                    th = aligned[k]['bottomY'] - aligned[k]['topY']
                    self.assertAlmostEqual(tw, front_w, delta=2)
                    self.assertAlmostEqual(th, side_y, delta=2)
                    self.assertLess(th, front_h - 40, f'{k} must not stretch to standing height Z')

    def test_bad_plan_is_never_stretched_into_artificial_closure(self):
        with tempfile.TemporaryDirectory() as tmp:
            views = {v: Image.new('RGBA', size, 'navy') for v, size in
                     [('front', (100, 100)), ('left', (60, 100)), ('top', (100, 80))]}
            aligned = align_orthographic_views(views, tmp, size=200, margin=0)
            x0, y0, x1, y1 = aligned['top']['bbox']
            self.assertAlmostEqual((x1-x0)/(y1-y0), 100/80, delta=.01)
            self.assertGreater(y1-y0, aligned['left']['rightX']-aligned['left']['leftX']+30)

    def test_antialiased_enclosed_truss_white_pockets_are_punched(self):
        # Synthesize a dark metallic truss frame (RGB 60,72,88) on white bg with:
        # 1) large ~300px pocket with 1px RGB(230,230,230) AA fringe
        # 2) small ~24px pocket with 1px RGB(230,230,230) AA fringe
        im = Image.new('RGBA', (96, 96), (255, 255, 255, 255))
        px = im.load()
        # Outer dark truss frame
        for y in range(12, 84):
            for x in range(12, 84):
                px[x, y] = (60, 72, 88, 255)
        # Large pocket (20..40, 20..39 -> 20x19) with 1px AA inner border (230,230,230)
        for y in range(20, 39):
            for x in range(20, 40):
                is_border = x in (20, 39) or y in (20, 38)
                px[x, y] = (230, 230, 230, 255) if is_border else (255, 255, 255, 255)
        # Small pocket (52..60, 52..57 -> 8x5) with 1px AA inner border (230,230,230)
        for y in range(52, 57):
            for x in range(52, 60):
                is_border = x in (52, 59) or y in (52, 56)
                px[x, y] = (230, 230, 230, 255) if is_border else (255, 255, 255, 255)

        out = remove_white_background_and_pockets(im, punch_pockets=True)
        # Both enclosed pocket interiors must be punched transparent
        self.assertEqual(out.getpixel((30, 29))[3], 0)
        self.assertEqual(out.getpixel((56, 54))[3], 0)
        # AA fringe should be attenuated
        self.assertLess(out.getpixel((20, 29))[3], 180)
        # Frame itself must remain opaque
        self.assertEqual(out.getpixel((15, 15))[3], 255)

    def test_white_highlight_without_dark_outline_is_preserved(self):
        # Light blue/snow body (190,210,230) with soft white highlight (255,255,255) surrounded by (210,225,240)
        im = Image.new('RGBA', (96, 96), (255, 255, 255, 255))
        px = im.load()
        for y in range(16, 80):
            for x in range(16, 80):
                px[x, y] = (190, 210, 230, 255)
        for y in range(32, 64):
            for x in range(32, 64):
                px[x, y] = (210, 225, 240, 255)
        for y in range(38, 58):
            for x in range(38, 58):
                px[x, y] = (255, 255, 255, 255)

        out = remove_white_background_and_pockets(im, punch_pockets=True)
        # Exterior must be transparent
        self.assertEqual(out.getpixel((0, 0))[3], 0)
        # Soft specular / snow highlight must stay opaque
        self.assertEqual(out.getpixel((48, 48))[3], 255)


if __name__ == '__main__':
    unittest.main()
