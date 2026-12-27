"""Complete a top-down RGB atlas in Vision Python, using only current observations."""
import sys

import cv2
import numpy as np


def _bridge(rgb, known, hole, y, x):
    """Find matching endpoints without stepping across background in this scanline."""
    width = hole.shape[1]
    columns = np.arange(width, dtype=np.int32)
    left = np.maximum.accumulate(np.where(hole, -1, columns), axis=1)[y, x]
    right = np.minimum.accumulate(np.where(hole, width, columns)[:, ::-1], axis=1)[y, width-1-x]
    left = left.clip(0, width-1)
    right = right.clip(0, width-1)
    a, b = rgb[y, left], rgb[y, right]
    valid = known[y, left] & known[y, right]
    amount = ((x-left) / np.maximum(right-left, 1)).astype(np.float32)
    # Give a stripe priority over the plain surface above and below it.
    detail = np.zeros(len(x), np.float32)
    radius = np.clip((right-left)//10, 1, 12)
    for offset in (-1, 1, -radius, radius):
        row = np.clip(y+offset, 0, len(hole)-1)
        contrast = ((rgb[row, left]-a) * (rgb[row, right]-b)).mean(1)
        detail = np.maximum(detail, contrast.clip(0, 900) * known[row, left] * known[row, right])
    similarity = np.exp(-np.mean((a-b)**2, axis=1) / 400)
    return a + (b-a)*amount[:, None], valid * similarity * (1 + detail/45)


def _diffuse(rgb, known, island):
    # Carry premultiplied color and sample mass together. Neither surrounding
    # islands nor the unobserved RGB bytes contribute to any pyramid level.
    levels = [(np.dstack((rgb * known[..., None], known.astype(np.float32))),
               island.astype(np.float32))]
    while max(levels[-1][1].shape) > 2:
        field, support = levels[-1]
        levels.append((cv2.pyrDown(field), cv2.pyrDown(support)))
    estimate = rgb[known].mean(0).reshape(1, 1, 3)
    for field, support in reversed(levels):
        coarse = cv2.resize(estimate, support.shape[::-1], interpolation=cv2.INTER_LINEAR)
        field[..., :3] += coarse * (.08 * support[..., None])
        field[..., 3] += .08 * support
        smooth = cv2.GaussianBlur(field, (5, 5), 1.)
        estimate = smooth[..., :3] / np.maximum(smooth[..., 3:], 1.e-12)
    return estimate


def _fill(atlas, island, known):
    hole = island & ~known
    pixels = atlas.astype(np.float32)
    y, x = np.nonzero(hole)
    diffuse = _diffuse(pixels, known, island)[hole]
    horizontal, wx = _bridge(pixels, known, hole, y, x)
    vertical, wy = _bridge(pixels.transpose(1, 0, 2), known.T, hole.T, x, y)
    wd = (1 - np.maximum(wx, wy).clip(0, 1))**2
    mixed = (horizontal*wx[:, None] + vertical*wy[:, None] + diffuse*wd[:, None])
    mixed /= (wx + wy + wd)[:, None]

    # Feather inwards only. Directly painted details stay byte-exact.
    unknown = (~known).astype(np.uint8)
    dist = cv2.distanceTransform(unknown, cv2.DIST_L2, 5)[hole]
    _, nearest = cv2.distanceTransformWithLabels(unknown, cv2.DIST_L2, 5, labelType=cv2.DIST_LABEL_PIXEL)
    edge = pixels[known][nearest[hole]-1]
    blend = np.minimum(dist / 8, 1)[:, None]
    blend = blend**2 * (3 - 2*blend)
    color = edge + (mixed - edge)*blend
    ao = .98 - .14 * np.clip((dist-1)/32, 0, 1)
    atlas[hole] = np.rint(color * ao[:, None]).clip(0, 255).astype(np.uint8)


def _base(samples, fallback=None):
    # Trim bright decals and saturated warning stripes when a body paint
    # sample exists. Keep genuinely vivid assets if there is no alternative.
    clean = samples[(samples.max(1) < 232) & (np.ptp(samples, axis=1) < 150)]
    if not len(clean) and fallback is not None:
        return fallback
    return np.median(clean if len(clean) else samples, axis=0).astype(np.float32)


def _donor_patch(rgb, known, base):
    """Choose a contiguous low-contrast square using summed-area tables."""
    y = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY).astype(np.float32)
    same = known & (np.abs(rgb.astype(np.float32) - base).max(2) < 35)
    if same.sum() < 36:
        return None
    area = cv2.integral(same.astype(np.uint8))
    for n in (32, 16, 10, 6):
        if min(same.shape) < n:
            continue
        count = area[n:, n:] + area[:-n, :-n] - area[n:, :-n] - area[:-n, n:]
        rows, cols = np.nonzero(count == n*n)
        if not len(rows):
            continue
        # Bound sample evaluation on very large flat sheets.
        step = max(1, len(rows)//128)
        candidates = []
        for i, j in zip(rows[::step], cols[::step]):
            tile = y[i:i+n, j:j+n]
            if np.ptp(tile) > 36:
                continue
            band = cv2.GaussianBlur(tile, (0, 0), .55) - cv2.GaussianBlur(tile, (0, 0), 2.2)
            # A lone border on otherwise flat paint has high RMS but little
            # texture. Tiling that outlier adds stripes to every unseen face.
            detail = float(np.median(np.abs(band - np.median(band))))
            candidates.append((detail, band))
        if candidates:
            typical = float(np.median([detail for detail, _ in candidates]))
            if typical < .5:
                return None
            textured = [(abs(detail-typical), band) for detail, band in candidates
                        if detail >= .5 and band.std() < 7]
            if not textured:
                return None
            _, best = min(textured, key=lambda row: row[0])
            best = best - best.mean()
            # Mirrored tiling avoids steps at patch boundaries.
            strip = np.hstack((best, best[:, ::-1]))
            return np.vstack((strip, strip[::-1])).clip(-8, 8)
    return None


def _finish_hidden(rgb, known, hidden, height, downward, global_base, reliable):
    body = _base(rgb[known]) if reliable else global_base()
    for down in (False, True):
        target = hidden & (downward == down)
        if not target.any():
            continue
        base = _base(rgb[known & (height <= .35)], body) if down and reliable else body
        patch = _donor_patch(rgb, known, base) if reliable else None
        color = base
        if patch is not None:
            y, x = np.nonzero(target)
            color = base + patch[y % len(patch), x % len(patch)][:, None]
        rgb[target] = np.rint(color * (.78 if down else 1.)).clip(0, 255).astype(np.uint8)


def _object_boxes(ids):
    # Reduce one strip at a time to avoid a full atlas scan per mesh.
    boxes = np.full((int(ids.max()) + 1, 4), 0, np.int32)
    boxes[:, :2] = ids.shape
    for start in range(0, len(ids), 128):
        block = ids[start:start+128]
        y, x = np.nonzero(block)
        keys = block[y, x]
        np.minimum.at(boxes[:, 0], keys, y+start)
        np.minimum.at(boxes[:, 1], keys, x)
        np.maximum.at(boxes[:, 2], keys, y+start+1)
        np.maximum.at(boxes[:, 3], keys, x+1)
    for key, (top, left, bottom, right) in enumerate(boxes):
        if bottom:
            yield key, np.s_[top:bottom, left:right]


def _gutter(atlas, covered):
    # Preserve the eight-pixel apron on small maps and scale for higher mip
    # counts. Nearest source labels partition tight gaps without mixing RGB.
    width = max(8, (max(covered.shape) + 255) // 256)
    distance, labels = cv2.distanceTransformWithLabels(
        (~covered).astype(np.uint8), cv2.DIST_L2, 5, labelType=cv2.DIST_LABEL_PIXEL)
    gutter = (~covered) & (distance <= width)
    atlas[gutter] = atlas[covered][labels[gutter]-1]


def complete_atlas(atlas, object_ids, covered, observed, downward, height):
    """Return a completed RGB copy. Only observed samples are eligible donors."""
    result = atlas.copy()
    observed = observed & covered
    if not observed.any():
        raise ValueError('No observed atlas texels')
    fallback = None

    def global_base():
        nonlocal fallback
        if fallback is None:
            fallback = _base(atlas[observed])
        return fallback

    for key, box in _object_boxes(object_ids):
        mask = covered[box] & (object_ids[box] == key)
        known = observed[box] & mask
        if not (mask & ~known).any():
            continue
        rgb = result[box]
        count, labels, stats, _ = cv2.connectedComponentsWithStats(mask.astype(np.uint8), connectivity=4)
        visible = np.bincount(labels[known], minlength=count)
        partial = np.flatnonzero((visible > 0) & (visible < stats[:, cv2.CC_STAT_AREA]))
        for label in partial:
            x, y, w, h = stats[label, :4]
            region = np.s_[y:y+h, x:x+w]
            island = labels[region] == label
            _fill(rgb[region], island, island & known[region])
        hidden = mask & (visible[labels] == 0)
        if hidden.any():
            # A grazing highlight alone cannot represent the object's paint.
            reliable = known.sum() >= max(64, int(0.05 * mask.sum()))
            _finish_hidden(rgb, known, hidden, height[box], downward[box], global_base, reliable)
    _gutter(result, covered)
    return result


if __name__ == '__main__':
    with np.load(sys.argv[1], allow_pickle=False) as data:
        np.save(sys.argv[2], complete_atlas(**data), allow_pickle=False)
