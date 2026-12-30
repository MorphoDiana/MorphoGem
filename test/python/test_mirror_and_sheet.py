"""Synthetic regressions for staggered elevation sheets and reflected references."""
from hashlib import sha256
import json
from pathlib import Path
import sys
import tempfile
import unittest

from PIL import Image

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from atomic_blender_mcp.agent_critic_board import build_critic_board
from scripts.align_views import InvalidPartSheet, align_orthographic_views, split_sheet_2x2


class StaggeredProfiles(unittest.TestCase):
    @staticmethod
    def sheet():
        sheet = Image.new('RGB', (400, 400), 'white')
        for box in [(40, 20, 130, 180), (155, 20, 385, 180),
                    (15, 220, 245, 380), (270, 220, 360, 380)]:
            sheet.paste('navy', box)
        return sheet

    def split(self, sheet):
        return split_sheet_2x2(sheet, 'front,left,right,back', check_part_sheet=True)

    def test_row_local_gutters_retain_every_pixel(self):
        sheet = self.sheet()
        cells = self.split(sheet)
        self.assertEqual([c.getchannel('R').histogram()[0] for c in cells.values()],
                         [w*160 for w in [90, 230, 230, 90]])
        self.assertEqual(sum(c.width*c.height for c in cells.values()), 400**2)
        with tempfile.TemporaryDirectory() as td:
            aligned = align_orthographic_views(cells, Path(td), 128, check_part_sheet=True)
            self.assertEqual(len(aligned), 4)
        # The ordinary, unchecked splitter retains its historical layout.
        self.assertEqual(len({c.width for c in split_sheet_2x2(sheet).values()}), 1)

    def test_no_salvage_of_crossing_or_inconsistent_shapes(self):
        for box, color, reason in [((120, 98, 165, 101), 'navy', 'clipped'),
                                   ((110, 160, 114, 230), 'navy', 'clipped'),
                                   ((92, 20, 135, 180), 'white', 'opposite silhouettes')]:
            sheet = self.sheet()
            sheet.paste(color, box)
            with self.subTest(box=box), tempfile.TemporaryDirectory() as td:
                with self.assertRaisesRegex(InvalidPartSheet, reason):
                    align_orthographic_views(self.split(sheet), Path(td), 128, check_part_sheet=True)
                self.assertEqual(list(Path(td).iterdir()), [])


class MirrorTarget(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.dir = Path(temp.name)
        self.target = self.dir / 'target.json'
        self.out = self.dir / 'out.png'
        self.files = {}
        for i, key in enumerate(('front', 'left', 'right', 'back', 'design', 'render')):
            # Separate colour identifies source direction, black corner identifies orientation.
            im = Image.new('RGB', (128, 128), (40+i*30, 100, 200))
            im.paste('black', (0, 0, 48, 48))
            file = self.dir / (key + '.png')
            im.save(file)
            self.files[key] = dict(path=str(file), sha256=sha256(file.read_bytes()).hexdigest())
        self.views = {k: self.files[k] for k in ('front', 'left', 'right', 'back')}

    def board(self, axis, **kwargs):
        self.target.write_text(json.dumps(dict(axis=axis, views=self.views, design=self.files['design'])))
        render = self.files['render']['path']
        return build_critic_board(render_iso=render, render_iso_back=render, render_underside=render,
                                  out_path=self.out, proof_code='123456', mirror_target=self.target, **kwargs)

    def test_target_cameras_for_each_axis_and_unmodified_model(self):
        for axis, order in [('x', (0, 2, 1, 3)), ('y', (3, 1, 2, 0)), ('z', (0, 1, 2, 3))]:
            with self.subTest(axis=axis):
                self.board(axis)
                with Image.open(self.out) as b:
                    self.assertEqual(b.getpixel((625, 173)), (0, 0, 0))
                    self.assertEqual(b.getpixel((458, 230) if axis != 'z' else (95, 550)), (0, 0, 0))
                    for col, source in enumerate(order):
                        x, y = 144 + col*288, b.height-145
                        self.assertEqual(b.getpixel((x, y)), (40+30*source, 100, 200))
                        self.assertEqual(b.getpixel((x+90, y-90) if axis != 'z' else (x-90, y+90)),
                                         (0, 0, 0))

    def test_reference_tampering_and_mixed_inputs_fail_closed(self):
        with self.assertRaises(ValueError):
            self.board('x', concept_path=self.files['render']['path'])
        self.views['back']['sha256'] = '0' * 64
        with self.assertRaisesRegex(ValueError, 'reference changed'):
            self.board('x')
        self.assertFalse(self.out.exists())
