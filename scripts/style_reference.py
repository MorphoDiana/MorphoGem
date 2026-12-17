"""Compare foreground appearance and screen the front for projection conflicts. --views-json accepts a JSON object or file.

Luma (sRGB Rec.709 coefficients), HSV saturation, palette weights and edge
fractions are in [0,1]. Scores are heuristics, not probabilities of fidelity.
"""
import argparse
import hashlib
import json
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageOps


LUMA = np.array([0.2126, 0.7152, 0.0722], dtype=np.float32)


def foreground(rgba):
    border = np.concatenate((rgba[0], rgba[-1], rgba[:, 0], rgba[:, -1]))
    if np.mean(border[:, 3] < 32) > 0.8:
        return rgba[:, :, 3] >= 160, 'alpha'
    gray = int(np.median(border[:, :3]))
    if np.mean(np.max(np.abs(border[:, :3].astype(int) - gray), axis=1) <= 7) < 0.98:
        return None, 'complex'
    # Remove only border-connected gray, retaining enclosed gray costume panels.
    near = np.max(np.abs(rgba[:, :, :3].astype(np.int16) - gray), axis=2) <= 7
    # fromarray can share a read-only buffer; floodfill needs writable pixels.
    background = Image.fromarray(np.pad(near.astype('uint8'), 1, constant_values=1)).copy()
    ImageDraw.floodfill(background, (0, 0), 2)
    return (np.asarray(background)[1:-1, 1:-1] != 2) & (rgba[:, :, 3] >= 160), 'gray'


def palette(pixels):
    # Aggregate similar shades; keep area weights so tiny accents have little leverage.
    ids = (pixels.astype(np.int32) // 32) @ [64, 8, 1]
    counts = np.bincount(ids)
    top = np.argsort(-counts)[:12]
    top = top[counts[top] > 0]
    sums = np.stack([np.bincount(ids, channel) for channel in pixels.T], axis=1)
    shades = []
    for i in top:
        rgb = np.rint(sums[i] / counts[i]).astype(int).tolist()
        shades.append({'rgb': rgb, 'hex': '#%02X%02X%02X' % tuple(rgb),
                       'weight': round(float(counts[i] / len(ids)), 5)})
    return shades


def distribution(values):
    return dict(zip(('mean', 'p20', 'p50', 'p80'),
                    np.round([values.mean(), *np.quantile(values, [.2, .5, .8])], 5).tolist()))


def detail(rgb, mask, box):
    # Compare adjacent interior pixels at a common subject scale, never against the matte.
    image = Image.fromarray(rgb).convert('RGBA')
    image.putalpha(Image.fromarray(mask.astype('uint8') * 255))
    image = image.crop(box)
    scale = 384 / max(image.size)
    a = np.asarray(image.resize(tuple(max(1, round(n * scale)) for n in image.size),
                                Image.Resampling.BILINEAR))
    inside = a[:, :, 3] >= 250
    y = a[:, :, :3] @ LUMA / 255
    gradients = np.concatenate([np.abs(np.diff(y, axis=axis))[valid] for axis, valid in (
        (0, inside[1:] & inside[:-1]), (1, inside[:, 1:] & inside[:, :-1]))])
    if gradients.size < 100:
        return None
    return {'edgeFraction': round(float(np.mean(gradients >= .08)), 5),
            'strongEdgeFraction': round(float(np.mean(gradients >= .22)), 5),
            'meanGradient': round(float(gradients.mean()), 5)}


def profile(path, evidence=None):
    with Image.open(path) as original:
        image = ImageOps.exif_transpose(original).convert('RGBA')
    if evidence is not None:
        evidence['identity'] = (image.size, hashlib.sha256(image.tobytes()).digest())
    if evidence is not None and evidence.get('front'):
        # Preserve narrow rods and genuine alpha openings before style downsampling.
        alpha = image.getchannel('A')
        alpha.thumbnail((2048, 2048), Image.Resampling.BOX)
        evidence['alpha'] = np.asarray(alpha)
    image.thumbnail((768, 768), Image.Resampling.LANCZOS)
    rgba = np.asarray(image)
    mask, background = foreground(rgba)
    result = {'background': background, 'reasons': []}
    if mask is None:
        result['reasons'].append('complex_background')
        return result
    box = Image.fromarray(mask).getbbox()
    result['foregroundFraction'] = round(float(mask.mean()), 5)
    if box is None or mask.sum() < 512 or mask.mean() < .01:
        result['reasons'].append('insufficient_foreground')
        return result
    x0, y0, x1, y1 = box
    if min(x0, y0, image.width - x1, image.height - y1) == 0 or mask.mean() > .9:
        result['reasons'].append('possible_crop')
        return result
    rgb = rgba[:, :, :3]
    edges = detail(rgb, mask, box)
    if not edges or min(x1 - x0, y1 - y0) < 12:
        result['reasons'].append('insufficient_detail_samples')
        return result
    if evidence is not None and evidence.get('front'):
        evidence['gray'] = np.where(mask, rgb @ LUMA, 128).astype('uint8')[y0:y1, x0:x1]
    pixels = rgb[mask]
    result.update(palette=palette(pixels), brightness=distribution(pixels @ LUMA / 255),
                  saturation=distribution(np.ptp(pixels, axis=1) / pixels.max(axis=1).clip(1)),
                  detail=edges)
    return result


def upper_alpha_hints(cv2, alpha, result):
    # Real openings, floating accessories and cutouts are valid designs too.
    # Report locations in source pixels for human inspection, never score them.
    mask = (alpha >= 32).astype('uint8')
    x, y, w, h = cv2.boundingRect(mask)
    ih, iw = mask.shape
    if min(w, h) < 96 or mask.mean() > .9:
        return
    if y == 0 or mask[:y + h // 2, [0, -1]].any():
        result['reasons'].append('possible_upper_crop')
    sx, sy = result['imageSize'][0] / iw, result['imageSize'][1] / ih
    for pixels, key, reason in ((1 - mask, 'upperHoles', 'inspect_upper_alpha_holes'),
                                (mask, 'upperFragments', 'inspect_detached_upper_parts')):
        stats = cv2.connectedComponentsWithStats(pixels)[2][1:]
        if not len(stats):
            continue
        # Skip the main subject or exterior background, plus antialiasing flecks.
        keep = (stats[:, 4] >= max(12, w * h * .00004)) & (stats[:, 1] < y + h / 2)
        keep[stats[:, 4].argmax()] = False
        if key == 'upperHoles':
            keep &= ((stats[:, 0] > 0) & (stats[:, 1] > 0) &
                     (stats[:, 0] + stats[:, 2] < iw) & (stats[:, 1] + stats[:, 3] < ih))
        regions = stats[keep]
        if len(regions):
            result['reasons'].append(reason)
            result[key] = {'count': len(regions), 'boxesXYWH': [
                [round(a * sx), round(b * sy), round(c * sx), round(d * sy)]
                for a, b, c, d, _ in regions[regions[:, 4].argsort()[::-1][:5]]]}


def front_geometry(reference, front):
    # Source perspective is not ground truth. Identity is a review hint, never a veto.
    reasons = []
    result = dict(status='inconclusive', blocking=False, structureCap=None, reasons=reasons)
    if reference['identity'] == front['identity']:
        reasons.append('identical_source_check_viewpoint')
    gray = front.get('gray')
    try:
        import cv2
    except ImportError:
        reasons.append('line_detector_unavailable')
        return result
    result['imageSize'] = list(front['identity'][0])
    upper_alpha_hints(cv2, front['alpha'], result)
    if gray is None or min(gray.shape) < 96:
        reasons.append('unreliable_front_foreground')
        return result
    # Padding retains the silhouette of flat rectangular facades. Measure lengths
    # in subject units, not canvas pixels. Short strokes do not establish axes.
    h, w = gray.shape
    size = max(h, w)
    lines = cv2.createLineSegmentDetector().detect(np.pad(gray, 4, constant_values=128))[0]
    if lines is None:
        reasons.append('insufficient_structural_lines')
        return result
    x, y, u, v = (lines.reshape(-1, 4) - 4).T
    length = np.hypot(u - x, v - y) / size
    angle = (np.degrees(np.arctan2(v - y, u - x)) + 90) % 180 - 90
    long = length >= .05
    horizontal = long & (abs(angle) <= 35)
    vertical = long & (abs(angle) >= 55)
    level = horizontal & (abs(angle) <= 3)
    upright = vertical & (abs(angle) >= 87)
    sloped = horizontal & (abs(angle) >= 5)
    result.update(horizontalLines=int(horizontal.sum()), verticalLines=int(vertical.sum()),
                  slopedLines=int(sloped.sum()))
    if any(group.sum() < 3 or length[group].sum() < .9 for group in (horizontal, vertical)):
        reasons.append('insufficient_structural_lines')
        return result

    def dominant(group, deviations, positions):
        # The same angle must recur across the object, not just on one fin.
        peak = max(range(-35, 36), key=lambda a: length[group & (abs(deviations - a) <= 2)].sum())
        matches = group & (abs(deviations - peak) <= 2)
        share = float(length[matches].sum() / length[group].sum())
        tilt = float(np.average(deviations[matches], weights=length[matches]))
        return round(tilt, 2), round(share, 3), np.ptp(positions[matches]) >= .45

    ht, hs, wide_h = dominant(horizontal, angle, (y + v) / (2 * h))
    vt, vs, wide_v = dominant(vertical, angle % 180 - 90, (x + u) / (2 * w))
    result.update(status='compared', horizontalTiltDeg=ht, verticalTiltDeg=vt,
                  horizontalSupport=hs, verticalSupport=vs)
    conflict = False
    if wide_h and wide_v and min(hs, vs) >= .68 and abs(ht) >= 7:
        if abs(ht - vt) <= 3:
            reasons.append('rotated_structural_axes')
            conflict = True
        elif abs(vt) <= 3 and length[level].sum() < .35:
            reasons.append('oblique_facade')
            conflict = True

    # A diagonal alone could be trim. Look for two separated depth edges
    # joining the SAME two broad level rails, at multiple distinct heights.
    rails = np.flatnonzero(level & (abs(x - u) >= .22 * w))
    depth = np.flatnonzero(sloped & (abs(y - v) >= .055 * h))
    levels = []
    for i in rails:
        mid = (y[i] + v[i]) / 2
        within = (np.minimum(x[i], u[i]) - .025*w, np.maximum(x[i], u[i]) + .025*w)
        near = depth[(abs(np.minimum(y, v)[depth] - mid) <= .025*h)]
        start = np.where(y < v, x, u)[near]
        near = near[(start >= within[0]) & (start <= within[1])]
        if len(near) < 2:
            continue
        end = np.where(y < v, u, x)[near]
        for j in rails:
            bottom = (y[j] + v[j]) / 2
            if bottom - mid < .055*h:
                continue
            joined = ((abs(np.maximum(y, v)[near] - bottom) <= .025*h) &
                      (end >= min(x[j], u[j]) - .025*w) & (end <= max(x[j], u[j]) + .025*w))
            if joined.sum() >= 2 and np.ptp(end[joined]) >= .18*w:
                if all(abs(mid - previous) >= .12*h for previous in levels):
                    levels.append(mid)
                break
    result['possibleTopPlaneLevels'] = len(levels)
    if len(levels) >= 2 and length[upright].sum() >= 1 and wide_v:
        reasons.append('repeated_exposed_depth_planes')
        conflict = True
    elif levels or (sloped.sum() >= 6 and length[sloped].sum() >= .65 and
                    length[upright].sum() >= 1 and length[level].sum() >= 1):
        reasons.append('possible_visible_top_planes')
    if conflict:
        result.update(blocking=True, structureCap=84)
    return result


def palette_distance(a, b):
    # Symmetric nearest-shade distances tolerate changed proportions and occlusion.
    colors, weights = zip(*[(np.array([c['rgb'] for c in p], float) / 255,
                             [c['weight'] for c in p]) for p in (a, b)])
    distances = np.sqrt(np.mean((colors[0][:, None] - colors[1]) ** 2, axis=2))
    return float((np.average(distances.min(1), weights=weights[0]) +
                  np.average(distances.min(0), weights=weights[1])) / 2)


def compare(reference, view, key):
    reasons = ['reference_' + reason for reason in reference['reasons']] + view['reasons']
    result = dict(status='inconclusive', colorScore=None, styleScore=None,
                  blocking=False, reasons=reasons, profile=view)
    if reasons:
        return result
    delta = {feature: {k: round(view[feature][k] - v, 5) for k, v in reference[feature].items()}
             for feature in ('brightness', 'saturation', 'detail')}
    distance = palette_distance(reference['palette'], view['palette'])
    light, sat = delta['brightness'], delta['saturation']
    # Allow small lighting shifts. Different line densities alone cannot veto a view.
    color_loss = (140 * max(0, abs(light['mean']) - .025) +
                  105 * max(0, abs(sat['mean']) - .03) + 120 * distance)
    edge_loss = np.mean([abs(d) / (.01 + max(reference['detail'][k], view['detail'][k]))
                         for k, d in delta['detail'].items()])
    color = max(0, 100 - color_loss)
    style = .65 * color + 35 * (1 - edge_loss)
    if abs(light['mean']) > .055:
        reasons.append('brighter' if light['mean'] > 0 else 'darker')
    if abs(sat['mean']) > .07:
        reasons.append('desaturated' if sat['mean'] < 0 else 'more_saturated')
    if distance > .09:
        reasons.append('palette_shift')
    if edge_loss > .35:
        reasons.append('edge_detail_shift')
    # A change in visible area can move the mean without changing any paint.
    # Only veto pervasive washout in front, with independent palette evidence.
    washout = (light['mean'] > .08 and min(light.values()) > .045 and
               sat['mean'] < -.10 and sat['p50'] < -.08 and sat['p80'] < -.10
               and distance > .035)
    if washout:
        reasons.append('global_washout')
    result.update(status='compared', colorScore=round(color, 1), styleScore=round(float(style), 1),
                  blocking=key == 'front' and washout, deltas=delta, paletteDistance=round(distance, 5))
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--reference', required=True, type=Path)
    parser.add_argument('--views-json', required=True)
    parser.add_argument('--out', required=True, type=Path)
    args = parser.parse_args()
    try:
        raw = args.views_json.strip()
        views = json.loads(raw if raw.startswith('{') else Path(raw).read_text(encoding='utf-8-sig'))
        if not isinstance(views, dict) or not all(
                k.strip() and isinstance(v, str) and Path(v).is_absolute() for k, v in views.items()):
            parser.error('--views-json must map view names to absolute image paths')
        inputs = [args.reference, *map(Path, views.values())]
        if not raw.startswith('{'):
            inputs.append(Path(raw))
        if args.out.exists() and any(args.out.samefile(path) for path in inputs):
            parser.error('--out must not overwrite an input')
        source, front = {}, {'front': True}
        ref = profile(args.reference, source if 'front' in views else None)
        report = {'ok': True, 'profile': ref, 'views': {}}
        for key, path in views.items():
            view = profile(path, front if key == 'front' else None)
            report['views'][key] = compare(ref, view, key)
            if key == 'front':
                report['views'][key]['geometry'] = front_geometry(source, front)
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(json.dumps(report, allow_nan=False), encoding='utf-8')
    except (OSError, ValueError) as exc:
        parser.error(str(exc))


if __name__ == '__main__':
    main()
