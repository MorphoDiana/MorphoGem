"""Cheap geometry check before scheduling dependent orthographic views."""
import json
import sys
from PIL import Image, ImageOps
from prepare_guides import _extract_fg_mask, _tight_bbox


def inspect(paths):
    ratios = {}
    invalid = []
    for key, file in paths.items():
        try:
            with Image.open(file) as src:
                src.load()
                im = ImageOps.exif_transpose(src)
                im.thumbnail((512, 512))
                _, mask = _extract_fg_mask(im)
            left, top, right, bottom = _tight_bbox(mask)
            if min(right-left, bottom-top) < 5 or mask.mean() < .002 or mask.mean() > .995:
                invalid.append(key)
            else:
                ratios[key] = (right-left)/(bottom-top)
        except (OSError, ValueError):
            invalid.append(key)
    # front=X/Z, side=Y/Z, top=X/Y. Compare ratios, not raw canvas sizes.
    closure = None
    if all(k in ratios for k in ('front', 'left', 'top')):
        expected = ratios['front']/ratios['left']
        closure = min(expected, ratios['top'])/max(expected, ratios['top'])
        if closure < .72:
            invalid.extend(['left', 'top'])
    return dict(ok=not invalid, invalid=invalid, ratios=ratios, closure=closure)


if __name__ == '__main__':
    print(json.dumps(inspect(json.loads(sys.argv[1]))))
