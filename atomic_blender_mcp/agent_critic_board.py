"""Blind visual comparison board built exclusively from unannotated source pixels."""
import argparse
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
import re

import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont, ImageOps

# Five columns per glyph, most significant bit on the left.
DIGITS = (
    (14, 17, 17, 17, 17, 17, 14),
    (4, 12, 20, 4, 4, 4, 31),
    (14, 17, 1, 2, 4, 8, 31),
    (30, 1, 1, 14, 1, 1, 30),
    (2, 6, 10, 18, 31, 2, 2),
    (31, 16, 16, 30, 1, 1, 30),
    (14, 16, 16, 30, 17, 17, 14),
    (31, 1, 2, 4, 8, 8, 8),
    (14, 17, 17, 14, 17, 17, 14),
    (14, 17, 17, 15, 1, 1, 14),
)


def _badge(draw, width, code):
    draw.rounded_rectangle((width-370, 12, width-12, 82), 9, fill='#ffde58')
    draw.text((width-355, 47), 'PROOF:', font=ImageFont.load_default(size=25), anchor='lm', fill='black')
    for i, digit in enumerate(code):
        for row, bits in enumerate(DIGITS[int(digit)]):
            for col in range(5):
                if bits & (16 >> col):
                    x, y = width-260 + i*40 + col*6, 26 + row*6
                    draw.rectangle((x, y, x+5, y+5), fill='black')


def _foreground_box(image):
    alpha = image.getchannel('A')
    if alpha.getextrema()[0] < 255:
        return alpha.point(lambda a: 255 if a > 16 else 0).getbbox()
    return None


def _closeup(image):
    """Find a high-contrast interior junction without using any annotations."""
    box = _foreground_box(image)
    if box:
        image = image.crop(box)
    pixels = np.asarray(image)
    inside = cv2.erode((pixels[..., 3] > 220).astype(np.uint8), np.ones((5, 5), np.uint8))
    rgb = pixels[..., :3]
    energy = cv2.morphologyEx(rgb, cv2.MORPH_GRADIENT, np.ones((3, 3), np.uint8)).max(2)
    radius = max(1, round(max(image.size) * .15))
    mass = cv2.boxFilter(energy.astype(np.float32) * inside, -1, (radius, radius),
                         borderType=cv2.BORDER_CONSTANT)
    y, x = np.unravel_index(mass.argmax(), mass.shape) if mass.max() else (
        image.height // 2, image.width // 2)
    patch = image.crop((x-radius, y-radius, x+radius, y+radius))
    boosted = ImageOps.autocontrast(patch.convert('RGB'), cutoff=1, mask=patch.getchannel('A'))
    boosted.putalpha(patch.getchannel('A'))
    return boosted


ORTHO_LABELS = {'FRONT', 'LEFT', 'BACK', 'TOP', 'RIGHT', 'BOTTOM', 'SIDE'}


def _pairs(data):
    base = Path.cwd()
    if isinstance(data, (str, Path)):
        base = Path(data).resolve().parent
        data = json.loads(Path(data).read_text(encoding='utf-8-sig'))
    if isinstance(data, dict):
        data = data.get('views', data)
    if isinstance(data, dict):
        data = data.values()
    for pair in data:
        label = ''
        if isinstance(pair, dict):
            if pair.get('projection', 'trusted') != 'trusted':
                continue
            ref, render = pair.get('ref', pair.get('reference')), pair['render']
            name = pair.get('view') or pair.get('label')
            if isinstance(name, str) and name.isascii() and name.upper() in ORTHO_LABELS:
                label = name.upper()
        else:
            ref, render = pair
        yield base / ref, base / render, label


def _mirror_target(manifest):
    """Reflect only verified source art, never the candidate's own renders."""
    spec = json.loads(Path(manifest).read_text(encoding='utf-8'))
    axis = spec['axis']
    # The Blender elevations all have +Z up. Swapping the camera on the
    # reflected axis also reverses its screen-right vector.
    swap = {'x': {'left': 'right', 'right': 'left'},
            'y': {'front': 'back', 'back': 'front'}, 'z': {}}[axis]
    transpose = Image.Transpose.FLIP_TOP_BOTTOM if axis == 'z' else Image.Transpose.FLIP_LEFT_RIGHT

    def reflect(file):
        data = Path(file['path']).read_bytes()
        if sha256(data).hexdigest() != file['sha256']:
            raise ValueError('Mirror reference changed')
        with Image.open(BytesIO(data)) as source:
            return source.convert('RGBA').transpose(transpose)

    views = {role: reflect(spec['views'][swap.get(role, role)]) for role in ('front', 'left', 'right', 'back')}
    # An illustrative concept has no fixed camera. Its reflected camera is
    # distinct from the labelled, axis-matched orthographic elevations.
    design = reflect(spec['design']) if 'design' in spec else views['front']
    return design, views


def build_critic_board(*, render_iso, out_path, proof_code, concept_path=None, render_iso_back=None,
                       render_underside=None, stage='clay', title='', ortho_pairs=None, mirror_target=None):
    if not isinstance(proof_code, str) or not re.fullmatch(r'[0-9]{6}', proof_code):
        raise ValueError('proof must contain exactly six ASCII digits')
    if stage not in ('clay', 'coloring', 'material'):
        raise ValueError('unknown stage')
    if not render_iso or not Path(render_iso).is_file():
        raise FileNotFoundError('front render required')
    targets = {}
    if mirror_target is not None:
        if concept_path or ortho_pairs:
            raise ValueError('Conflicting mirror references')
        concept_path, targets = _mirror_target(mirror_target)
    sources = [('CONCEPT / TARGET DESIGN', concept_path), ('3D MODEL: FRONT 3/4', render_iso),
               ('3D MODEL: REAR 3/4', render_iso_back), ('3D MODEL: UNDERSIDE 3/4', render_underside)]
    panels = [(label, path) for label, path in sources if isinstance(path, Image.Image) or path and Path(path).is_file()]
    cols, rows = (2, 2) if len(panels) == 4 else (len(panels), 1)
    pairs = list(_pairs(ortho_pairs)) if stage == 'coloring' and ortho_pairs else []
    width = max(cols, 3 if pairs else 0) * 576
    board = Image.new('RGB', (width, 96 + (rows + len(pairs))*600 + (320 if targets else 0)), '#101923')
    draw = ImageDraw.Draw(board)
    font = ImageFont.load_default(size=22)
    heading = stage.upper()
    # Only accept plain descriptive text in this unscored header.
    if re.fullmatch(r'[A-Za-z _-]{1,48}', title) and not re.search(
            r'score|target|threshold|defect|proof|pass|fail|grade', title, re.I):
        if draw.textlength(heading+'   /   '+title, font=font) < board.width-410:
            heading += '   /   '+title
    draw.text((20, 47), heading, anchor='lm', font=font, fill='#c2e7ff')
    _badge(draw, board.width, proof_code)
    def paste(image, x, y, tight=True):
        draw.rectangle((x, y, x+551, y+551), fill='#364150')
        box = _foreground_box(image) if tight else None
        # Reserve the border in board pixels to avoid resampling a matte.
        extent = round(552 * .88) if box else 552
        tile = ImageOps.contain(image.crop(box) if box else image, (extent, extent), Image.Resampling.LANCZOS)
        board.paste(tile, (x+(552-tile.width)//2, y+(552-tile.height)//2), tile)

    for index, (label, path) in enumerate(panels):
        x, y = (width-cols*576)//2 + index%cols*576+12, index//cols*600+96
        draw.text((x+276, y+19), label, anchor='mm', font=font, fill='white')
        if isinstance(path, Image.Image):
            image = path
        else:
            with Image.open(path) as source:
                image = source.convert('RGBA')
        paste(image, x, y+40, tight=label.startswith('3D'))
    labels = [label for label, _ in panels]
    for index, (role, image) in enumerate(targets.items()):
        label = 'TARGET ' + role.upper()
        x, y = (2*index+1)*width//8, board.height-320
        draw.text((x, y+20), label, anchor='mm', font=font, fill='white')
        tile = ImageOps.contain(image, (270, 270), Image.Resampling.LANCZOS)
        draw.rectangle((x-135, y+40, x+134, y+309), fill='#364150')
        board.paste(tile, (x-tile.width//2, y+175-tile.height//2), tile)
        labels.append(label)
    for index, (ref, render, label) in enumerate(pairs):
        y = (rows + index)*600 + 120
        if label:
            draw.text((288, y-14), label, anchor='mm', font=font, fill='white')
        with Image.open(ref) as source:
            paste(source.convert('RGBA'), 12, y)
        with Image.open(render) as source:
            model = source.convert('RGBA')
        paste(model, 588, y)
        paste(_closeup(model), 1164, y, tight=False)
        labels.extend(['ORTHO REFERENCE', 'ORTHO RENDER', 'CLOSE-UP'])
    path = Path(out_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    board.save(path, format='PNG')
    return dict(ok=True, out_path=str(path), panels=labels, size=list(board.size))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--render-iso', required=True)
    parser.add_argument('--out', dest='out_path', required=True)
    parser.add_argument('--proof', dest='proof_code', required=True)
    parser.add_argument('--concept', dest='concept_path')
    parser.add_argument('--render-iso-back')
    parser.add_argument('--render-underside')
    parser.add_argument('--stage', choices=('clay', 'coloring', 'material'), default='clay')
    parser.add_argument('--title', default='')
    parser.add_argument('--ortho-pairs-json', dest='ortho_pairs')
    parser.add_argument('--mirror-target-json', dest='mirror_target')
    print(json.dumps(build_critic_board(**vars(parser.parse_args())), allow_nan=False))


if __name__ == '__main__':
    main()
