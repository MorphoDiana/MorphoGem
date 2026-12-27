"""Register trusted orthographic references to agent_geometry buffers (Vision Python)."""
import argparse
import itertools
import json
import math
from pathlib import Path

import cv2
import numpy as np
from PIL import Image

if __package__:
    from .agent_coloring import _prepare_projection_rgba
else:
    from agent_coloring import _prepare_projection_rgba


SIZE = 1024
FACING = dict(front=(0, -1, 0), back=(0, 1, 0), left=(1, 0, 0),
              right=(-1, 0, 0), side=(-1, 0, 0), top=(0, 0, 1), bottom=(0, 0, -1))


def camera_for(view, bounds, size=SIZE):
    oblique = {'iso': (1, -1.6, .9), 'iso_back': (-1, 1.6, .85),
               'underside': (1, -1.45, -.85)}
    if view in oblique:
        facing = np.array(oblique[view])
        facing /= np.linalg.norm(facing)
        right = np.cross((0, 0, 1), facing)
        right /= np.linalg.norm(right)
        up = np.cross(facing, right)
    else:
        facing = FACING[view]
        up = (0, facing[2], 0) if facing[2] else (0, 0, 1)
        right = np.cross(up, facing)
    corners = list(itertools.product(*zip(bounds['min'], bounds['max'])))
    p = np.asarray(corners) @ np.array([right, up, facing]).T
    cx, cy, _ = (p.min(0) + p.max(0)) / 2
    span = max(*np.ptp(p, axis=0)[:2], 1.e-7)
    camera = dict(size=size, right=right.tolist(), up=list(up), facing=list(facing),
                cx=float(cx), cy=float(cy), z_hi=float(p[:, 2].max()),
                span=float(span), step=float(span / round(size * .84)))
    if view in oblique:
        # World bounds alone cannot recover the tight projected vertex bounds.
        camera['fit_to_vertices'] = True
    return camera


def _core(mask):
    mask = mask.astype(np.uint8)
    distance = cv2.distanceTransform(np.pad(mask, 1), cv2.DIST_L2, 5)[1:-1, 1:-1]
    radius = max(1, round(float(distance.max()) * .12))
    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2*radius+1,)*2)
    interior = cv2.erode(mask, kernel, borderValue=0)
    body = cv2.dilate(interior, kernel) & mask
    if not body.any():
        body = mask
    m = cv2.moments(body)
    if not m['m00']:
        raise ValueError('Empty registration foreground')
    return body, np.array([m['m10'], m['m01']]) / m['m00'], m['m00']


def _edge(mask):
    return mask - cv2.erode(mask, np.ones((3, 3), np.uint8), borderValue=0)


def _iou(a, b):
    return float(np.count_nonzero(a & b) / max(1, np.count_nonzero(a | b)))


def coarse_transform(source, target):
    """Search an isotropic scale and destination center around opened silhouettes."""
    src, center, area = _core(source)
    dst, anchor, mass = _core(target)
    initial = math.sqrt(mass / area)
    best = np.array([initial, *anchor])

    def affine(params, factor):
        scale, x, y = params
        tx, ty = (np.array([x, y]) - scale*center + .5)*factor - .5
        return np.array([[scale*factor, 0, tx], [0, scale*factor, ty]])

    resolution = target.shape[0]
    scale = resolution / 512.
    for level, ds, delta in [(128, .08, 16), (256, .04, 8), (256, .02, 4),
                             (512, .01, 2), (512, .005, 1), (512, .0025, .5)]:
        size = round(level * scale)
        factor = size / resolution
        delta *= scale
        goal = cv2.resize(dst, (size, size), interpolation=cv2.INTER_NEAREST_EXACT)
        edge = _edge(goal).astype(bool)
        dist = cv2.distanceTransform((~edge).astype(np.uint8), cv2.DIST_L2, 3)
        score = -math.inf
        origin = best
        offsets = (0, -1, 1, -2, 2) if level == 128 else (0, -1, 1)
        for shift in itertools.product(offsets, repeat=3):
            params = origin + np.array(shift) * [ds*initial, delta, delta]
            warped = cv2.warpAffine(src, affine(params, factor), (size, size), flags=cv2.INTER_NEAREST)
            rim = _edge(warped).astype(bool)
            if not rim.any() or not edge.any():
                continue
            reverse = cv2.distanceTransform((~rim).astype(np.uint8), cv2.DIST_L2, 3)
            units = factor * scale
            chamfer = (dist[rim].clip(max=12*units).mean() +
                       reverse[edge].clip(max=12*units).mean()) / (2*units)
            value = _iou(warped, goal) - .008*chamfer
            if value > score:
                best, score = params, value
    return affine(best, 1.)


def geometry_edges(ids, depth, normals):
    """Separate motion barriers from shading creases and mark only the far bank."""
    valid = (ids > 0) & np.isfinite(depth)
    depth_span = float(np.ptp(depth[valid])) if valid.any() else 0.
    scale = ids.shape[0] / 512.
    depth_jump = max(10. * scale, .04 * depth_span)
    barrier = np.zeros_like(valid)
    crease = np.zeros_like(valid)
    far = np.zeros_like(valid)
    links = []
    for axis in (0, 1):
        a, b = [slice(None)]*2, [slice(None)]*2
        a[axis], b[axis] = slice(None, -1), slice(1, None)
        a, b = tuple(a), tuple(b)
        inside = valid[a] & valid[b]
        diff = depth[b] - depth[a]
        jump = inside & (np.abs(diff) > depth_jump)
        hard = jump | (inside & (ids[a] != ids[b]))
        links.append((a, b, inside & ~hard))
        fold = inside & (np.linalg.norm(normals[b] - normals[a], axis=2) > .3)
        barrier[a] |= hard
        barrier[b] |= hard
        crease[a] |= fold
        crease[b] |= fold
        far[a] |= jump & (diff < 0)
        far[b] |= jump & (diff > 0)
    # Grow along the background surface, never onto the nearer occluder.
    guard = far.copy()
    for _ in range(max(1, round(2 * scale))):
        grown = guard.copy()
        for a, b, continuous in links:
            grown[a] |= guard[b] & continuous
            grown[b] |= guard[a] & continuous
        guard = grown
    return barrier, crease, guard


def _image_edges(rgb):
    gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)
    scale = rgb.shape[0] / 512.
    kernel = (2 * max(1, round(2 * scale)) + 1,) * 2
    return cv2.Canny(cv2.GaussianBlur(gray, kernel, scale), 28, 75)


def _structure_field(mask, edges, gray):
    scale = mask.shape[0] / 512.
    edges = edges | (_edge(mask.astype(np.uint8)) > 0)
    distance = cv2.distanceTransform((~edges).astype(np.uint8), cv2.DIST_L2, 5)
    heat = np.maximum(0., 1. - distance / (18. * scale))
    heat = .65 * cv2.GaussianBlur(heat, (0, 0), 1.5*scale) + .35 * cv2.GaussianBlur(heat, (0, 0), 5.*scale)
    # Keep local luminance structure without matching absolute paint to clay.
    light = cv2.GaussianBlur(gray.astype(np.float32), (0, 0), 2.*scale)
    detail = light - cv2.GaussianBlur(light, (0, 0), 10.*scale)
    return np.clip(40. * mask + 205. * heat + .25 * detail, 0, 255).astype(np.uint8)


def _jacobian(flow):
    dy, dx = np.gradient(flow, axis=(0, 1))
    return (1 + dx[..., 0])*(1 + dy[..., 1]) - dx[..., 1]*dy[..., 0]


def bounded_flow(raw, barrier, limit=8.):
    """Inverse warp in pixels. Keep the entire bilinear footprint on one bank."""
    scale = raw.shape[0] / 512.
    limit *= scale
    magnitude = np.linalg.norm(raw, axis=2)
    bad = ~np.isfinite(magnitude) | (magnitude > limit)
    # A pure shear can bend straight lines while its Jacobian determinant stays 1.
    # Pin steep gradients to the coarse map and taper nearby motion via clearance.
    clean = np.where(bad[..., None], 0., raw)
    dy, dx = np.gradient(clean, axis=(0, 1))
    bad |= np.sum(dx*dx + dy*dy, axis=2) > .25**2
    smoothed = cv2.GaussianBlur(np.where(bad[..., None], 0., clean), (0, 0), sigmaX=9.*scale)
    # Locally taper to the coarse transform. Bad motion is not missing paint.
    # Leave slack for diagonal bilinear footprints at part boundaries.
    for attempt in range(17):
        if attempt == 1:
            # Retry steep motion at a broader scale before rejecting a coherent stripe.
            smoothed = cv2.GaussianBlur(smoothed, (0, 0), sigmaX=10.*scale)
        if attempt <= 1:
            speed = np.maximum(np.linalg.norm(smoothed, axis=2), 1.e-6)
        clearance = cv2.distanceTransform((~(barrier | bad)).astype(np.uint8),
                                          cv2.DIST_L2, cv2.DIST_MASK_PRECISE)
        cap = np.clip((clearance - max(1., 1.5*scale))*.18, 0., limit)
        flow = smoothed * np.minimum(1., cap / speed)[..., None]
        det = _jacobian(flow)
        unsafe = ~np.isfinite(det) | (det < .55) | (det > 1.85)
        if not unsafe.any():
            break
        if attempt > 0:
            bad |= unsafe
    else:
        flow.fill(0)
    return flow, bad


def _rigid_detail_shift(crease, paint_edges, surface):
    """Match a displaced detail only when one translation explains both edge maps."""
    if not crease.any() or not paint_edges.any():
        return None
    x, y, w, h = cv2.boundingRect(crease.astype(np.uint8))
    u, v, pw, ph = cv2.boundingRect(paint_edges.astype(np.uint8))
    shift = np.array([u - x, v - y], np.float32)
    scale = surface.shape[0] / 512.
    distance_px = np.linalg.norm(shift)
    if not 8*scale < distance_px <= 16*scale or max(abs(w - pw), abs(h - ph)) > 2*scale:
        return None
    moved = cv2.warpAffine(paint_edges.astype(np.uint8), np.float32([[1, 0, x-u], [0, 1, y-v]]),
                           surface.shape[::-1])
    kernel = np.ones((2 * max(1, round(2 * scale)) + 1,) * 2, np.uint8)
    if not (cv2.dilate(moved, kernel)[crease].all() and
            cv2.dilate(crease.astype(np.uint8), kernel)[moved > 0].all()):
        return None
    # Keep the feature rigid, fading to zero in the unmarked surrounding surface.
    clearance = cv2.distanceTransform(surface.astype(np.uint8), cv2.DIST_L2, 5)
    if clearance[crease].min() < distance_px / .35 + 2*scale:
        return None
    distance = cv2.distanceTransform((~crease).astype(np.uint8), cv2.DIST_L2, 5)
    return shift * np.clip(1. - .35 * distance / distance_px, 0., 1.)[..., None]


def buffer_size(ids, normals, depth):
    if (ids.ndim != 2 or ids.shape[0] != ids.shape[1] or ids.shape[0] < 64 or
            depth.shape != ids.shape or normals.shape != (*ids.shape, 3)):
        raise ValueError('Expected matching square agent_geometry buffers of size >= 64')
    return ids.shape[0]


def _remove_white_fringe(rgba):
    """Suppress a white matte baked into a narrow, antialiased silhouette."""
    alpha = rgba[..., 3]
    if not np.any((alpha > 0) & (alpha < 200)):
        return rgba.copy()
    span = min(6, max(2, max(alpha.shape) // 224))
    out = rgba.copy()
    # Only follow an increasing alpha ramp into a thick, locally stable
    # surface. Never sample across a gap or propagate a correction as a donor.
    for rotation in range(4):
        src = np.rot90(rgba, rotation)
        dst = np.rot90(out, rotation)
        a = src[..., 3]
        y, x = np.nonzero((a[:, 1:] >= 200) & (a[:, :-1] >= 20) & (a[:, :-1] < 200))
        x += 1
        valid = (x >= 2) & (x + span + 3 < a.shape[1])
        y, x = y[valid], x[valid]
        valid = (a[y, x-2] < a[y, x-1]) & (a[y, x-2] > 0)
        for k in range(1, span + 4):
            valid &= a[y, x+k] >= 245
        y, x = y[valid], x[valid]
        if not x.size:
            continue

        def sample(offset):
            return src[y, x+offset, :3].astype(np.float32)

        base = sample(span+2)
        white = 255. - base
        norm = np.maximum((white*white).sum(axis=1), 1.)

        def matte(rgb):
            delta = rgb - base
            t = (delta * white).sum(axis=1) / norm
            error = np.abs(delta - white*t[:, None]).max(axis=1)
            return t, error

        t, err = matte(sample(0))
        outer, _ = matte(sample(-1))
        second, second_error = matte(sample(1))
        inner, _ = matte(sample(2))
        valid = (white.max(axis=1) >= 80) & (t > .14) & (t < .8) & (err <= 18)
        valid &= (outer >= t - .04) & (inner < t - .07)
        valid &= (second >= .06) & (second < t + .02) & (second_error <= 18)
        valid &= (np.abs(base - sample(span+3)).max(axis=1) <= 16)
        for k in range(span):
            fraction, err = matte(sample(k))
            valid &= (fraction >= .05) & (fraction <= t + .04) & (err <= 18)
            dst[y[valid], x[valid]+k, :3] = base[valid]
    return out


def register_view(rgba, ids, normals, depth, clay=None):
    size = buffer_size(ids, normals, depth)
    scale = size / 512.
    valid = ids > 0
    rgba = _remove_white_fringe(_prepare_projection_rgba(rgba))
    rgba[rgba[..., 3] < 200] = 0
    # Premultiplication keeps the white matte out of subpixel edge colors.
    premul = rgba.astype(np.float32)
    premul[..., :3] *= premul[..., 3:] / 255.
    transform = coarse_transform(rgba[..., 3] > 0, valid)
    coarse = cv2.warpAffine(premul, transform, (size, size))
    mask = coarse[..., 3] >= 128
    barrier, crease, guard = geometry_edges(ids, depth, normals)
    structure = crease | barrier
    light = np.abs(normals[..., 2]) * 255.
    if clay is not None:
        clay = cv2.resize(clay, (size, size))
        structure |= valid & (_image_edges(clay) > 0)
        light = cv2.cvtColor(clay, cv2.COLOR_RGB2GRAY)
    rgb = coarse[..., :3].astype(np.uint8)
    kernel = np.ones((2 * max(1, round(2 * scale)) + 1,) * 2, np.uint8)
    interior = cv2.erode(mask.astype(np.uint8), kernel)
    paint_edges = (interior > 0) & (_image_edges(rgb) > 0)
    flow = None
    if np.array_equal(mask, valid):
        flow = _rigid_detail_shift(crease, paint_edges, valid & ~barrier)
    if flow is None:
        guide = _structure_field(valid, structure, light)
        ref = _structure_field(mask, paint_edges, cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY))
        # Geometry -> reference, so remap samples the reference in geometry coordinates.
        window = round(55 * scale) | 1
        raw = cv2.calcOpticalFlowFarneback(guide, ref, None, .5, 4, window, 5, 7, 1.5, 0)
        flow, _ = bounded_flow(raw, barrier)
    y, x = np.indices(ids.shape, dtype=np.float32)
    warped = cv2.remap(coarse, x + flow[..., 0], y + flow[..., 1], cv2.INTER_LINEAR)
    present = warped[..., 3] >= 128
    # A warp into background cannot improve an already covered foreground pixel.
    fallback = valid & mask & ~present
    warped[fallback] = coarse[fallback]
    present |= fallback
    flow[fallback] = 0.
    rejected = valid & (~present | ~np.isfinite(depth))
    ratio = float(np.count_nonzero(rejected) / np.count_nonzero(valid))
    warped[..., :3] *= 255 / np.maximum(warped[..., 3:], 1.)
    warped[~valid | rejected] = 0
    stats = dict(coarse_iou=_iou(mask, valid), registered_iou=_iou(present, valid),
                 mean_disp_px=float(np.linalg.norm(flow[valid], axis=1).mean()),
                 rejected_ratio=ratio, stage_a_needed=ratio >= .08)
    meta = dict(depth=depth, ids=ids, valid_mask=valid, rejected_mask=rejected, bleed_guard=guard)
    return np.rint(warped.clip(0, 255)).astype(np.uint8), meta, stats


def _path(entry, base):
    path = Path(entry['path'] if isinstance(entry, dict) else entry)
    return (base / path).resolve() if not path.is_absolute() and (base / path).exists() else path.resolve()


def register_projection(refs, geometry_dir, out_dir, clay_renders=None):
    refs, geo, out = Path(refs), Path(geometry_dir), Path(out_dir).resolve()
    sources = json.loads(refs.read_text(encoding='utf-8-sig'))
    bounds = json.loads((geo / 'scene_bounds.json').read_text(encoding='utf8'))
    renders = {}
    if clay_renders:
        renders = json.loads(Path(clay_renders).read_text(encoding='utf-8-sig'))
        renders = renders.get('rendered_views', renders)
    inputs = {_path(entry, refs.parent) for entry in sources.values()}
    if 'aligned_refs' in (part.casefold() for part in out.parts):
        raise ValueError('Choose a separate registration output directory')
    outputs = [out / 'registered_projection.json']
    for view in FACING.keys() & sources.keys():
        outputs.extend([out / f'reg_{view}.png', out / f'reg_{view}_meta.npz'])
    for path in outputs:
        if path.is_symlink() or (path.exists() and any(src.exists() and path.samefile(src) for src in inputs)):
            raise ValueError(f'Refusing to overwrite a reference or link: {path}')
    out.mkdir(parents=True, exist_ok=True)
    result = {}
    for view, entry in sources.items():
        weight = float(entry.get('weight', 1.)) if isinstance(entry, dict) else 1.
        if view not in FACING or not math.isfinite(weight) or weight <= 0:
            continue
        src = _path(entry, refs.parent)
        clay = None
        with Image.open(src) as image:
            rgba = np.array(image.convert('RGBA'))
        if view in renders:
            with Image.open(_path(renders[view], Path(clay_renders).parent)) as image:
                clay = np.array(image.convert('RGB'))
        buffer = geo / f'{view}.npz'
        if not buffer.exists() and view in ('side', 'right'):
            buffer = geo / ('right.npz' if view == 'side' else 'side.npz')
        with np.load(buffer, allow_pickle=False) as data:
            pixels, meta, stats = register_view(rgba, data['ids'], data['normals'], data['depth'], clay)
        png, archive = out / f'reg_{view}.png', out / f'reg_{view}_meta.npz'
        Image.fromarray(pixels).save(png)
        np.savez_compressed(archive, **meta)
        stats['source_ref'] = str(src)
        result[view] = dict(path=str(png), meta_npz=str(archive), registered=True,
                            weight=weight, camera=camera_for(view, bounds, pixels.shape[0]), stats=stats)
    if not result:
        raise ValueError('No trusted orthographic views')
    (out / 'registered_projection.json').write_text(
        json.dumps(result, ensure_ascii=False, indent=2, allow_nan=False), encoding='utf8')
    return result


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--refs', required=True)
    parser.add_argument('--geometry-dir', required=True)
    parser.add_argument('--out-dir', required=True)
    parser.add_argument('--clay-renders')
    register_projection(**vars(parser.parse_args()))
