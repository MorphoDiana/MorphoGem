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


def save_new(image, output):
    # Open outside the cleanup handler: never unlink a pre-existing file.
    stream = output.open('xb')
    try:
        with stream:
            image.save(stream, format='PNG')
    except BaseException:
        output.unlink(missing_ok=True)
        raise


def convert(source, output):
    with decode(source) as image:
        save_new(image, output)


def reference_strip(sources, output):
    """Pack only the middle references. Keep aspect ratios and segmentation IDs."""
    if len(sources) not in (2, 3):
        raise ValueError('expected two or three middle references')
    side, gap = 1024, 12
    width = len(sources) * (side + gap) - gap
    with Image.new('RGB', (width, side), (111, 119, 132)) as board:
        for i, path in enumerate(sources):
            # Decode only one full-size image at a time. Nearest neighbor avoids
            # inventing new mask colors at borders. Do not crop or stretch.
            with decode(path) as image:
                tile = ImageOps.contain(image, (side, side), method=Image.Resampling.NEAREST)
                x = i * (side + gap)
                board.paste((229, 232, 236), (x, 0, x + side, side))
                point = (x + (side - tile.width) // 2, (side - tile.height) // 2)
                board.paste(tile, point, tile if tile.mode == 'RGBA' else None)
        save_new(board, output)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('--strip-with', type=Path, nargs='+')
    args = parser.parse_args()
    try:
        if args.strip_with:
            reference_strip([args.source, *args.strip_with], args.output)
        else:
            convert(args.source, args.output)
    except Exception as error:
        print(f'Image validation failed: {error}', file=sys.stderr)
        sys.exit(1)
