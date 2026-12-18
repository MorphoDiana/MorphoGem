"""Run: python -B -m unittest discover -s scripts -p test_agy_image.py"""
from pathlib import Path
import runpy
import struct
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
from zlib import crc32

from PIL import Image


CLI = Path(__file__).with_name('validate-agy-image.py')


class AgyImageTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.source = Path(temp.name) / '图片.dat'
        self.output = Path(temp.name) / 'output.tmp'
        self.image = Image.new('RGBA', (32, 48), (60, 120, 180, 77))

    def invoke(self, success=False):
        result = subprocess.run([sys.executable, '-B', str(CLI), str(self.source),
                                 str(self.output)], capture_output=True)
        self.assertEqual(result.returncode == 0, success, result.stderr)
        if not success:
            self.assertFalse(self.output.exists())

    def test_alpha_and_output_format(self):
        for fmt in ('PNG', 'WEBP'):
            with self.subTest(fmt=fmt):
                self.image.save(self.source, fmt, lossless=True)
                self.invoke(True)
                with Image.open(self.output) as result:
                    self.assertEqual(result.format, 'PNG')
                    self.assertEqual(result.getpixel((0, 0)), (60, 120, 180, 77))
                self.output.unlink()

    def test_palette_transparency(self):
        Image.new('P', (32, 32)).save(self.source, 'PNG', transparency=0)
        self.invoke(True)
        with Image.open(self.output) as result:
            self.assertEqual(result.convert('RGBA').getpixel((0, 0))[3], 0)

    def test_jpeg_orientation(self):
        exif = Image.Exif()
        exif[274] = 6
        image = self.image.convert('RGB')
        image.paste('white', (0, 0, 32, 24))
        image.save(self.source, 'JPEG', exif=exif)
        self.invoke(True)
        with Image.open(self.output) as result:
            self.assertEqual(result.size, (48, 32))
            self.assertGreater(result.getpixel((44, 4))[0], 240)
            self.assertNotIn(274, result.getexif())

    def test_truncated(self):
        for fmt in ('PNG', 'JPEG', 'WEBP'):
            with self.subTest(fmt=fmt):
                self.image.convert('RGB').save(self.source, fmt)
                self.source.write_bytes(self.source.read_bytes()[:-1])
                self.invoke()

    def test_corrupt_png_crc(self):
        self.image.save(self.source, 'PNG')
        data = bytearray(self.source.read_bytes())
        data[-13] ^= 1
        self.source.write_bytes(data)
        self.invoke()

    def test_animated(self):
        for fmt in ('PNG', 'WEBP'):
            with self.subTest(fmt=fmt):
                self.image.save(self.source, fmt, save_all=True, duration=100,
                                append_images=[Image.new('RGBA', self.image.size, 'red')])
                self.invoke()

    def test_invalid_or_unsupported(self):
        self.invoke()  # missing
        self.source.write_bytes(b'not an image')
        self.invoke()
        self.image.save(self.source, 'GIF')
        self.invoke()

    def test_size_limits(self):
        for size in ((31, 48), (48, 31)):
            Image.new('RGB', size).save(self.source, 'PNG')
            self.invoke()
        # Supply an oversized IHDR without allocating a 40 MP test fixture.
        self.image.save(self.source, 'PNG')
        data = bytearray(self.source.read_bytes())
        struct.pack_into('>II', data, 16, 8000, 5001)
        struct.pack_into('>I', data, 29, crc32(data[12:29]))
        self.source.write_bytes(data)
        self.invoke()
        self.image.convert('RGB').save(self.source, 'JPEG')
        with self.source.open('ab') as stream:
            stream.truncate(25 * 1024 * 1024 + 1)
        self.invoke()

    def test_no_overwrite(self):
        self.image.save(self.source, 'PNG')
        self.output.write_bytes(b'original')
        result = subprocess.run([sys.executable, '-B', str(CLI), str(self.source),
                                 str(self.output)], capture_output=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.output.read_bytes(), b'original')

    def test_failed_save_removes_partial_file(self):
        self.image.save(self.source, 'PNG')
        convert = runpy.run_path(str(CLI))['convert']

        def fail(stream, **kwargs):
            stream.write(b'partial')
            raise OSError('write failed')

        with patch.object(Image.Image, 'save', side_effect=fail):
            with self.assertRaisesRegex(OSError, 'write failed'):
                convert(self.source, self.output)
        self.assertFalse(self.output.exists())


if __name__ == '__main__':
    unittest.main()
