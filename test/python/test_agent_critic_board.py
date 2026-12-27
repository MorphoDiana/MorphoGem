"""Exercise the blind board through its Python and CLI interfaces."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from PIL import Image, PngImagePlugin

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from atomic_blender_mcp.agent_critic_board import build_critic_board


class BoardTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.source = Path(temp.name)/'source.png'
        self.out = Path(temp.name)/'proof.png'
        metadata = PngImagePlugin.PngInfo()
        metadata.add_text('score', '004289')
        Image.new('RGBA', (320, 240), 'orange').save(self.source, pnginfo=metadata)

    def test_blind_cli_four_panels(self):
        cmd = [sys.executable, '-B', str(ROOT/'atomic_blender_mcp'/'agent_critic_board.py'),
               '--out', str(self.out), '--proof', '004289', '--stage', 'material']
        for arg in ('concept', 'render-iso', 'render-iso-back', 'render-underside'):
            cmd.extend(['--'+arg, str(self.source)])
        raw = subprocess.check_output(cmd)
        for word in (b'004289', b'proof_code', b'score', b'threshold', b'defect'):
            self.assertNotIn(word, raw)
        data = json.loads(raw)
        self.assertTrue(data['ok'])
        self.assertEqual(len(data['panels']), 4)
        with Image.open(self.out) as image:
            self.assertFalse(image.text)
            self.assertEqual(list(image.size), data['size'])
            self.assertGreaterEqual(min(image.size), 920)
            for x in (image.width//4, image.width*3//4):
                for y in (image.height//4, image.height*3//4):
                    self.assertEqual(image.getpixel((x, y)), (255, 165, 0))

    def test_all_digits_are_distinct_and_only_change_badge(self):
        glyphs = {}
        baseline = None
        for code in ('012345', '067089'):
            result = build_critic_board(render_iso=self.source, render_iso_back=self.out.parent/'missing',
                                        proof_code=code, out_path=self.out)
            self.assertNotIn('proof_code', result)
            self.assertEqual(len(result['panels']), 1)
            with Image.open(self.out) as image:
                pixels = image.crop((0, 96, image.width, image.height)).tobytes()
                if baseline is None:
                    baseline = pixels
                else:
                    self.assertEqual(pixels, baseline)
                for i, char in enumerate(code):
                    x = image.width-260+40*i
                    glyph = image.crop((x, 26, x+30, 68)).convert('L').point(lambda v: 255 if v < 20 else 0)
                    self.assertEqual(glyph.getbbox(), (0, 0, 30, 42))
                    self.assertEqual(glyphs.setdefault(char, glyph.tobytes()), glyph.tobytes())
        self.assertEqual(len(set(glyphs.values())), 10)

    def test_transparent_render_crop_and_opaque_fallback(self):
        small = Image.new('RGBA', (640, 640))
        small.paste('red', (90, 50, 130, 90))
        small.save(self.source)
        build_critic_board(render_iso=self.source, render_iso_back=self.source,
                           render_underside=self.source, proof_code='123456', out_path=self.out)
        with Image.open(self.out) as board:
            for col in range(3):
                self.assertEqual(board.getpixel((col*576+80, 390)), (255, 0, 0))
                self.assertEqual(board.getpixel((col*576+16, 390)), (54, 65, 80))

    def test_blind_orthographic_cli(self):
        pairs = self.out.parent/'pairs.json'
        model = Image.new('RGB', (320, 240), (100, 100, 100))
        model.paste((130, 130, 130), (60, 0, 320, 240))
        model.save(self.out.parent/'render.png')
        pairs.write_text(json.dumps({'defect': dict(ref=self.source.name, render='render.png',
                                                    score=96, threshold=90)}))
        raw = subprocess.check_output([
            sys.executable, '-B', str(ROOT/'atomic_blender_mcp'/'agent_critic_board.py'),
            '--render-iso', str(self.source), '--out', str(self.out), '--proof', '004289',
            '--stage', 'coloring', '--ortho-pairs-json', str(pairs)])
        for word in (b'score', b'threshold', b'defect', b'004289'):
            self.assertNotIn(word, raw.lower())
        self.assertEqual(len(json.loads(raw)['panels']), 4)
        with Image.open(self.out) as board:
            self.assertFalse(board.text)
            self.assertEqual(board.getpixel((288, 960)), (255, 165, 0))
            self.assertEqual(board.getpixel((864, 960)), (130, 130, 130))
            closeup = board.crop((1164, 720, 1716, 1272))
            self.assertEqual(closeup.getextrema()[0], (0, 255))
        result = build_critic_board(render_iso=self.source, proof_code='004289',
                                    out_path=self.out, stage='material', ortho_pairs=pairs)
        self.assertEqual(len(result['panels']), 1)

    def test_blind_row_labels_and_projection_filter(self):
        pair = dict(ref=self.source.name, render=self.source.name)
        pairs = self.out.parent/'labels.json'

        def board(entries):
            pairs.write_text(json.dumps(entries))
            build_critic_board(render_iso=self.source, proof_code='004289', out_path=self.out,
                               stage='coloring', ortho_pairs=pairs)
            with Image.open(self.out) as im:
                return im.copy()

        legacy = [self.source.name, self.source.name]
        plain = board([legacy, legacy])
        unsafe = board([dict(pair, view='TOP 95', score=95), dict(pair, label='LEFT FAIL'),
                        dict(pair, projection='rejected'), dict(pair, projection='advisory')])
        self.assertEqual(plain.size, unsafe.size)
        self.assertEqual(plain.tobytes(), unsafe.tobytes())
        labeled = board([dict(pair, view='front', score=82), dict(pair, label='TOP')])
        self.assertEqual(labeled.size, plain.size)
        for y in (720, 1320):
            header = (12, y-24, 564, y)
            self.assertNotEqual(labeled.crop(header).tobytes(), plain.crop(header).tobytes())
            labeled.paste(plain.crop(header), header)
        self.assertEqual(labeled.tobytes(), plain.tobytes())

    def test_invalid_proof(self):
        for code in (None, 123456, '１２３４５６', '12345', '1234567', '12345a', '123456'+'\n'):
            with self.subTest(code=code), self.assertRaises(ValueError):
                build_critic_board(render_iso=self.source, proof_code=code, out_path=self.out)
        self.assertFalse(self.out.exists())


if __name__ == '__main__':
    unittest.main()
