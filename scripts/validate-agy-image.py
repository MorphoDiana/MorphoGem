"""Validate a recovered agy image and write a new, orientation-correct PNG."""
import argparse
from io import BytesIO
from pathlib import Path
import sys

from PIL import Image, ImageOps


MAX_BYTES = 25 * 1024 * 1024
MAX_PIXELS = 40_000_000
FORMATS = ('JPEG', 'PNG', 'WEBP')


def decode(path):
    with path.open('rb') as source:
        data = source.read(MAX_BYTES + 1)
    if len(data) > MAX_BYTES:
        raise ValueError('input exceeds 25 MiB')

    # Verify and decode the same bounded snapshot. verify() alone does not
    # decompress the pixels, and Pillow's PNG verifier stops before IEND's CRC.
    with Image.open(BytesIO(data), formats=FORMATS) as image:
        if min(image.size) < 32 or image.width * image.height > MAX_PIXELS:
            raise ValueError('dimensions outside 32x32 minimum or 40 MP maximum')
        if image.format not in FORMATS or getattr(image, 'n_frames', 1) != 1:
            raise ValueError('expected a static JPEG, PNG or WebP')
        if image.format == 'PNG':
            if image.get_format_mimetype() == 'image/apng':
                raise ValueError('APNG is not supported')
            if not data.endswith(b'\x00\x00\x00\x00IEND\xaeB`\x82'):
                raise ValueError('invalid PNG end chunk')
        if image.format == 'WEBP' and int.from_bytes(data[4:8], 'little') + 8 != len(data):
            raise ValueError('invalid WebP length')
        image.verify()

    with Image.open(BytesIO(data), formats=FORMATS) as image:
        image.load()
        ImageOps.exif_transpose(image, in_place=True)
        alpha = 'A' in image.getbands() or 'transparency' in image.info
        result = image.convert('RGBA' if alpha else 'RGB')
        result.info.clear()
        return result


def convert(source, output):
    with decode(source) as image:
        # Open outside the cleanup handler: never unlink a pre-existing file.
        stream = output.open('xb')
        try:
            with stream:
                image.save(stream, format='PNG')
        except BaseException:
            output.unlink(missing_ok=True)
            raise


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source', type=Path)
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    try:
        convert(args.source, args.output)
    except Exception as error:
        print(f'Image validation failed: {error}', file=sys.stderr)
        sys.exit(1)
