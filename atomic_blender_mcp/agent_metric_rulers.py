"""Metric orthographic guides and a reference-only visual hull for MorphoGem."""
import argparse
import hashlib
import io
import itertools
import json
import math
import os
import uuid
from pathlib import Path

import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont

VERSION = 1
ALGO_VERSION = 2
AXES = 'xyz'
# Keep the historical front-screen "right" key distinct from anatomical right.
MODEL_AXES = dict(right='+X', front_screen_right='+X', object_left='+X',
                  object_right='-X', front='-Y', back='+Y', up='+Z')
# Screen right, screen up. Array rows initially run down the screen.
CAMERAS = {
    'front': ('+x', '+z'), 'back': ('-x', '+z'),
    'left': ('+y', '+z'), 'right': ('-y', '+z'), 'side': ('-y', '+z'),
    'top': ('+x', '+y'), 'bottom': ('+x', '-y'),
}
MARKER = '# MORPHOGEM_REFERENCE_ONLY: DO NOT EXPORT OR KEEP IN FINAL MODEL'


def _write(path, data):
    dest = Path(path)
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_name(f'.tmp-{os.getpid()}-{uuid.uuid4().hex[:8]}-{dest.name}')
    payload = json.dumps(data, indent=2, allow_nan=False)
    try:
        with tmp.open('w', encoding='utf8') as handle:
            handle.write(payload)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp, dest)
    finally:
        if tmp.exists():
            try:
                tmp.unlink()
            except OSError:
                pass


def _bbox(mask):
    x, y, w, h = cv2.boundingRect(mask.astype(np.uint8))
    if not w or not h:
        raise ValueError('empty alpha mask')
    bulk = []
    for axis, start, span in ((0, x, w), (1, y, h)):
        counts = mask.sum(axis)
        indices = np.flatnonzero(counts >= .25 * np.median(counts[counts > 0]))
        lo, hi = int(indices[0]), int(indices[-1])+1
        bulk.append((lo, hi) if hi-lo >= max(2, .3*span) else (start, start+span))
    return [x, y, x+w, y+h], [bulk[0][0], bulk[1][0], bulk[0][1], bulk[1][1]]


def _fit(views, mode):
    # Each image can have an independent pixel scale. Fit log(u/v) = log(u)-log(v)
    # so opposite views and the X/Z, Y/Z, X/Y cycle contribute symmetrically.
    rows, values = [], []
    for view, info in views.items():
        u, v = CAMERAS[view]
        x, y, r, b = info[mode + '_bbox']
        rows.append([int(a == u[1])-int(a == v[1]) for a in AXES])
        values.append(math.log((r-x)/(b-y)))
    logs = np.linalg.lstsq(rows, values, rcond=None)[0]
    error = float(np.sqrt(np.mean((rows @ logs - values)**2)))
    return np.exp(logs), error


def _numbers(values, count):
    numbers = [float(v) for v in values]
    if len(numbers) != count or not all(map(math.isfinite, numbers)):
        raise ValueError(f'expected {count} finite values')
    return numbers


def _bounds(dimensions, size_m, ratios, origin_mode, custom):
    if custom:
        return [custom[a][1]-custom[a][0] for a in AXES], custom
    if origin_mode == 'custom':
        raise ValueError('custom origin requires bounds')
    w, d, h = dimensions or (ratios / ratios.max() * size_m).tolist()
    z = [-h/2, h/2] if origin_mode == 'center' else [0., h]
    return [w, d, h], dict(x=[-w/2, w/2], y=[-d/2, d/2], z=z)


def _register(views, bounds, mode):
    # Measure extensions in units of core width, in increasing world order.
    # A common margin on each end fits even asymmetric tips inside the envelope.
    margins = {a: np.zeros(2) for a in AXES}
    for view, info in views.items():
        full, bulk = info['full_bbox'], info['bulk_bbox']
        for i, direction in enumerate(CAMERAS[view]):
            ext = np.array([bulk[i]-full[i], full[i+2]-bulk[i+2]]) / (bulk[i+2]-bulk[i])
            if (direction[0] == '-') != bool(i):
                ext = ext[::-1]
            a = direction[1]
            margins[a] = np.maximum(margins[a], ext)
    core = {}
    for a, (lo, hi) in bounds.items():
        left, right = margins[a] * (hi-lo) / (1 + margins[a].sum())
        core[a] = [float(lo+left), float(hi-right)]
    for view, info in views.items():
        box = info[mode+'_bbox']
        frame = []
        for i, direction in enumerate(CAMERAS[view]):
            left, right = margins[direction[1]] if mode == 'bulk' else (0, 0)
            if (direction[0] == '-') != bool(i):
                left, right = right, left
            span = box[i+2]-box[i]
            frame.append((round(box[i]-span*left), round(box[i+2]+span*right)))
        info['frame_bbox'] = [frame[0][0], frame[1][0], frame[0][1], frame[1][1]]
    return core


def _carve(images, dims, warnings):
    shape = np.maximum(24, np.rint(160*np.array(dims[::-1])/max(dims))).astype(int)
    planes = {}
    for name, image in images.items():
        u, v = CAMERAS[name]
        axis = next(i for i, a in enumerate('zyx') if a not in (u[1], v[1]))
        mask = np.asarray(image.getchannel('A')) > 28
        if u[0] == '-':
            mask = mask[:, ::-1]
        if v[0] == '+':
            mask = mask[::-1]
        size = tuple(np.delete(shape, axis)[::-1])
        plane = cv2.resize(mask.astype(np.float32), size, interpolation=cv2.INTER_AREA)
        planes[name] = axis, (plane > 0).astype(np.uint8)

    def intersect(names, kernel):
        hull = np.ones(shape, bool)
        for name in names:
            axis, plane = planes[name]
            slack = cv2.dilate(plane, np.ones((kernel, kernel), np.uint8))
            hull &= np.expand_dims(slack > 0, axis)
        return hull

    names = list(planes)
    hull = intersect(names, 3)
    if not hull.any():
        warnings.append('Empty silhouette intersection, relaxing to a 7x7 tolerance.')
        hull = intersect(names, 7)
    if not hull.any():
        # Prefer a consistent subset spanning the most camera groups.
        for count in range(3, 0, -1):
            for subset in itertools.combinations(names, count):
                if len({planes[n][0] for n in subset}) != count:
                    continue
                hull = intersect(subset, 7)
                if hull.any():
                    names = list(subset)
                    warnings.append('Conflicting views, carved using only ' + ', '.join(names))
                    break
            if hull.any():
                break
    return hull, names, len({planes[n][0] for n in names}) >= 2


def _tier_components(slab):
    """Join 4-connected XY islands across shared pixels for 6-connectivity."""
    parents = [0]
    boxes = []
    previous = None

    def root(i):
        while parents[i] != i:
            parents[i] = parents[parents[i]]
            i = parents[i]
        return i

    for z, plane in enumerate(slab):
        count, labels, stats, _ = cv2.connectedComponentsWithStats(plane.astype(np.uint8), connectivity=4)
        offset = len(parents) - 1
        parents.extend(range(offset + 1, offset + count))
        for x, y, w, h, area in stats[1:].tolist():
            boxes.append(([x, y, z], [x+w, y+h, z+1], area))
        labels[plane] += offset
        if previous is not None:
            shared = plane & (previous > 0)
            # Encode adjacent label pairs so each pair needs only one union.
            stride = len(parents)
            pairs = previous[shared].astype(np.int64)*stride + labels[shared]
            for pair in np.unique(pairs).tolist():
                a, b = divmod(pair, stride)
                parents[root(b)] = root(a)
        previous = labels

    components = {}
    for i, (lo, hi, volume) in enumerate(boxes, 1):
        key = root(i)
        if key in components:
            low, high, n = components[key]
            lo, hi, volume = np.minimum(low, lo), np.maximum(high, hi), n + volume
        components[key] = lo, hi, volume
    return sorted(components.values(), key=lambda c: -c[2])


def _blockout_zones(hull, bounds):
    total = int(hull.sum())
    if not total:
        return []
    origin = np.array([bounds[a][0] for a in AXES])
    step = (np.array([bounds[a][1] for a in AXES]) - origin) / hull.shape[::-1]
    tiers = ('base', 'mid', 'upper', 'crown')
    cuts = np.linspace(0, len(hull), len(tiers)+1, dtype=int)
    candidates = []
    for tier, start, end in zip(tiers, cuts, cuts[1:]):
        for rank, (lo, hi, n) in enumerate(_tier_components(hull[start:end])[:12], 1):
            candidates.append((tier, rank, n, start, lo, hi))
    # Keep one envelope per occupied tier, then the largest remaining islands.
    candidates.sort(key=lambda c: (c[1] > 1, -c[2]))
    zones = []
    for tier, rank, n, start, lo, hi in sorted(candidates[:12], key=lambda c: (c[3], c[1])):
        low, high = origin + (np.array([lo, hi]) + [0, 0, start])*step
        ranges = np.stack([low, high], axis=1).round(3).tolist()
        zones.append(dict(id=f'{tier}_{rank}', tier=tier, x_range=ranges[0], y_range=ranges[1],
                          z_range=ranges[2], center=((low+high)/2).round(3).tolist(),
                          size=(high-low).round(3).tolist(), volume_pct=round(100*n/total, 3)))
    return zones


def _precision(span, count=21):
    pitch = abs(float(span)) / max(1, count)
    if pitch <= 0 or not math.isfinite(pitch):
        return 4
    return max(4, min(10, 3 - math.floor(math.log10(pitch))))


def _intervals(line, limits):
    edges = np.flatnonzero(np.diff(np.r_[False, line, False])).reshape(-1, 2)
    lo, hi = limits
    step = (hi-lo)/line.size
    digits = _precision(hi - lo, line.size)
    runs, thin = [], []
    for i, j in edges:
        seg = [round(float(lo+i*step), digits), round(float(lo+j*step), digits)]
        runs.append(seg)
        if j - i < 2:
            thin.append(seg)
    return runs, thin


def _loops(plane, bounds, step):
    contours, hierarchy = cv2.findContours(plane.astype(np.uint8), cv2.RETR_CCOMP, cv2.CHAIN_APPROX_SIMPLE)
    loops = []
    for i, contour in enumerate(contours):
        polygon = cv2.approxPolyDP(contour, .65, True).reshape(-1, 2)
        if len(polygon) < 3:
            continue
        xy = (polygon+.5)*step[:2] + [bounds['x'][0], bounds['y'][0]]
        loops.append(dict(points=xy.round(6).tolist(), hole=bool(hierarchy[0, i, 3] >= 0),
                          area_m2=round(cv2.contourArea(contour)*float(step[0]*step[1]), 8)))
    return loops


def _sections(hull, bounds, step):
    tables, slices = {}, []
    for axis, a in enumerate('zyx'):
        lo, hi = bounds[a]
        digits = _precision(hi - lo, 20)
        rows = tables['by_'+a] = []
        planes = np.moveaxis(hull, axis, 0)
        u, v = AXES.replace(a, '')
        cell = float(step[AXES.index(u)]*step[AXES.index(v)])
        area_digits = max(5, min(12, 2 * digits - 2))
        for k in range(21):
            plane = planes[round((len(planes)-1)*k/20)]
            value = round(lo+(hi-lo)*k/20, digits)
            row = {a: value, 'occupied': bool(plane.any()), 'area_m2': round(int(plane.sum())*cell, area_digits)}
            for key, line in ((u, plane.any(0)), (v, plane.any(1))):
                runs, thin = _intervals(line, bounds[key])
                row[key+'_intervals'] = runs
                if thin:
                    row[key+'_thin_intervals'] = thin
                row[key+'_span'] = [runs[0][0], runs[-1][1]] if runs else None
            rows.append(row)
            if a == 'z':
                slices.append(dict(z=value, loops=_loops(plane, bounds, step)))
    return tables, slices


def _surface(hull):
    # Cyclic tangents (Y,Z), (Z,X), (X,Y) wind toward the positive normal.
    grid = np.array(hull.shape[::-1])+1
    basis = np.eye(3, dtype=np.int32)
    faces = []
    for axis in range(3):
        changes = np.diff(hull.astype(np.int8), axis=2-axis, prepend=np.int8(0), append=np.int8(0))
        u, v = basis[(axis+1)%3], basis[(axis+2)%3]
        for sign in (-1, 1):
            base = np.argwhere(changes == -sign)[:, ::-1]
            offsets = np.array([0*u, u, u+v, v])[::sign]
            corners = base[:, None, :] + offsets
            faces.append(np.ravel_multi_index(corners.transpose(2, 0, 1), grid))
    ids, inverse = np.unique(np.concatenate(faces), return_inverse=True)
    return np.stack(np.unravel_index(ids, grid), axis=1), inverse.reshape(-1, 4)


def _write_obj(path, hull, step, bounds):
    vertices, quads = _surface(hull)
    points = vertices*step
    source, dest = quads.ravel(), np.roll(quads, -1, axis=1).ravel()
    degree = np.bincount(source)
    for _ in range(2):
        for weight in (.5, -.53):
            avg = np.column_stack([np.bincount(source, weights=column[dest])/degree for column in points.T])
            points += weight*(avg-points)
    triangles = quads[:, [0, 1, 2, 0, 2, 3]].reshape(-1, 3)
    # Correct the small residual volume drift after the two Taubin passes.
    a, b, c = points[triangles].transpose(1, 0, 2)
    volume = np.einsum('ij,ij->', a, np.cross(b, c))/6
    if volume > 0:
        center = points.mean(0)
        points = center + (points-center)*np.cbrt(hull.sum()*step.prod()/volume)
    points += [bounds[a][0] for a in AXES]
    dest = Path(path)
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp_obj = dest.with_name(f'.tmp-{os.getpid()}-{uuid.uuid4().hex[:8]}-{dest.name}')
    try:
        with tmp_obj.open('w', encoding='ascii') as f:
            f.write(MARKER + '\no MG_REFERENCE_HULL\n')
            np.savetxt(f, points, fmt='v %.10g %.10g %.10g')
            np.savetxt(f, triangles+1, fmt='f %d %d %d')
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_obj, dest)
    finally:
        if tmp_obj.exists():
            try:
                tmp_obj.unlink()
            except OSError:
                pass
    return dict(hull_obj_triangles=len(triangles),
                hull_obj_bounds=dict(min=points.min(0).tolist(), max=points.max(0).tolist(),
                                     size=np.ptp(points, axis=0).tolist()))


def _ticks(lo, hi):
    span = hi-lo
    choices = (.05, .1, .2, .25, .5, 1.)
    factor = 1.
    if span < .25 or span > 10:
        factor = 10.**math.floor(math.log10(span))
    step = min((c*factor for c in choices), key=lambda s: abs(span/s-7))
    digits = max(2, 2-round(math.log10(factor)))
    for i in range(math.ceil(lo/step-1e-9), math.floor(hi/step+1e-9)+1):
        yield (i*step-lo)/span, f'{i*step:.{digits}f}m' if i else '0.00m', i == 0


def _board(path, images, bounds):
    cols = min(len(images), 3 if len(images) > 4 else 2)
    board = Image.new('RGB', (cols*660, math.ceil(len(images)/cols)*600), '#091829')
    title = ImageFont.load_default(size=20)
    tick = ImageFont.load_default(size=14)
    for index, (name, image) in enumerate(images.items()):
        tile = Image.new('RGB', (656, 596), '#10263b')
        u, v = CAMERAS[name]
        arrow = {'+y': ' <--', '-y': ' -->'} if u[1] == 'y' else {'+y': ' v', '-y': ' ^'}
        label = f'{name.upper()}: {u.upper()} right, {v.upper()} up'
        if 'y' in u+v:
            label += ' (FRONT -Y' + arrow[u if 'y' in u else v] + ')'
        spans = [bounds[d[1]][1]-bounds[d[1]][0] for d in (u, v)]
        scale = min(494/spans[0], 464/spans[1])
        w, h = [max(1, round(s*scale)) for s in spans]
        x, y = 356-w//2, 298-h//2
        picture = image.resize((w, h), Image.Resampling.LANCZOS)
        tile.paste(picture, (x, y), picture)
        draw = ImageDraw.Draw(tile, 'RGBA')
        draw.text((22, 16), label, fill='#beecff', font=title)
        draw.rectangle((x, y, x+w, y+h), outline='#5193b0')
        for horizontal, direction in ((True, u), (False, v)):
            ticks = []
            for fraction, text, zero in _ticks(*bounds[direction[1]]):
                if direction[0] == '-':
                    fraction = 1-fraction
                p = x+round(w*fraction) if horizontal else y+h-round(h*fraction)
                line = (p, y-5, p, y+h+5) if horizontal else (x-5, p, x+w+5, p)
                draw.line(line, fill=(255, 196, 86, 225) if zero else (66, 180, 230, 120), width=3 if zero else 1)
                ticks.append((p, text, zero))
            # Spread labels only, keeping the image and tick marks to scale.
            ticks.sort()
            spacing = max(draw.textlength(t, font=tick) for _, t, _ in ticks)+6 if horizontal else 19
            center = (ticks[0][0]+ticks[-1][0])/2
            for i, (p, text, zero) in enumerate(ticks):
                offset = (i-(len(ticks)-1)/2)*spacing
                label = round(center+offset) if abs(offset) > abs(p-center) else p
                if horizontal:
                    pos, anchor = (label, y+h+31), 'mt'
                    leader = (p, y+h+5, label, y+h+27)
                else:
                    pos, anchor = (x-34, label), 'rm'
                    leader = (x-5, p, x-30, label)
                if label != p:
                    draw.line(leader, fill='#739fbd')
                draw.text(pos, text, anchor=anchor, fill='#ffcd70' if zero else '#c4e7ff', font=tick)
        board.paste(tile, (index%cols*660, index//cols*600))
    dest = Path(path)
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp_png = dest.with_name(f'.tmp-{os.getpid()}-{uuid.uuid4().hex[:8]}-{dest.name}')
    try:
        board.save(tmp_png, format='PNG')
        os.replace(tmp_png, dest)
    finally:
        if tmp_png.exists():
            try:
                tmp_png.unlink()
            except OSError:
                pass


def _purge_stale_outputs(out_dir):
    out = Path(out_dir)
    if not out.is_dir():
        return
    residual = False
    for name in ('rulers.json', 'rulers.png', 'hull_slices.json'):
        target = out/name
        if target.is_file():
            try:
                target.unlink()
            except OSError:
                residual = True
    obj = out/'visual_hull.obj'
    if obj.is_file():
        try:
            with obj.open('rb') as stream:
                generated = stream.readline(128).strip() == MARKER.encode()
            if generated:
                obj.unlink()
        except OSError:
            residual = True
    if residual:
        try:
            (out/'.rulers-invalid').write_text('1', encoding='utf8')
        except OSError:
            pass


def generate_metric_rulers(view_gate_path, out_dir, *, dimensions=None, size_m=None,
                           scale_source='estimated', origin_mode='bottom_center', custom_bounds=None,
                           part_id='part', write_hull_obj=True, force=False):
    gate_path = Path(view_gate_path)
    gate = json.loads(gate_path.read_text(encoding='utf-8-sig'))
    views_map = gate.get('views')
    if not isinstance(views_map, dict):
        _purge_stale_outputs(out_dir)
        return dict(ok=False, reason='invalid_view_gate_views')
    declared_trusted_hash = str(gate.get('trusted_hash') or '').strip().lower()
    need_live_hash_check = bool(declared_trusted_hash or int(gate.get('algo_version') or 0) >= 2)
    aligned_cache = {}
    hash_rows = []
    for v_name, v_info in sorted(views_map.items()):
        if not isinstance(v_info, dict) or not v_info.get('aligned_path'):
            if need_live_hash_check:
                _purge_stale_outputs(out_dir)
                return dict(ok=False, reason='corrupt_or_stale_view_gate')
            continue
        ap = Path(v_info['aligned_path'])
        if not ap.is_absolute():
            ap = gate_path.parent / ap
        if not ap.is_file():
            if need_live_hash_check:
                _purge_stale_outputs(out_dir)
                return dict(ok=False, reason='corrupt_or_stale_view_gate')
            continue
        data = ap.read_bytes()
        digest = hashlib.sha256(data).hexdigest()
        aligned_cache[v_name] = (ap, data, digest)
        hash_rows.append([
            v_name,
            v_info.get('geometry'),
            v_info.get('projection'),
            digest,
        ])
    if need_live_hash_check:
        computed_gate_hash = hashlib.sha256(
            json.dumps(hash_rows, separators=(',', ':'), allow_nan=False).encode('utf-8')
        ).hexdigest()
        if not declared_trusted_hash or computed_gate_hash != declared_trusted_hash:
            _purge_stale_outputs(out_dir)
            return dict(ok=False, reason='corrupt_or_stale_view_gate')
    sources, hashes = {}, {}
    for name, info in sorted(views_map.items()):
        if name not in CAMERAS or info.get('geometry') != 'trusted':
            continue
        cached_item = aligned_cache.get(name)
        if cached_item is not None:
            ap, data, digest = cached_item
            sources[name] = (ap, data)
            hashes[name] = digest
    if not sources:
        _purge_stale_outputs(out_dir)
        return dict(ok=False, reason='no_trusted_orthographic_views')

    if custom_bounds is not None:
        custom_bounds = {a: _numbers(custom_bounds[a], 2) for a in AXES}
        if any(hi <= lo for lo, hi in custom_bounds.values()):
            raise ValueError('bounds must be increasing')
        origin_mode = 'custom'
    if origin_mode not in ('bottom_center', 'center', 'custom'):
        raise ValueError('unknown origin mode')
    if dimensions is not None:
        dimensions = _numbers(dimensions, 3)
        if min(dimensions) <= 0:
            raise ValueError('dimensions must be positive')
    size_m = float(size_m or 0.)
    if not math.isfinite(size_m) or size_m <= 0:
        size_m = 1.
    gate_revision = int(gate.get('gate_revision') or 0)
    trusted_hash = str(gate.get('trusted_hash') or '')
    inputs = dict(schema_version=VERSION, algo_version=ALGO_VERSION, part_id=part_id, views=hashes, dimensions=dimensions,
                  size_m=size_m, origin_mode=origin_mode, custom_bounds=custom_bounds,
                  write_hull_obj=bool(write_hull_obj), scale_source=scale_source,
                  gate_revision=gate_revision, trusted_hash=trusted_hash)
    frame_hash = hashlib.sha256(json.dumps(inputs, sort_keys=True, allow_nan=False).encode()).hexdigest()
    out = Path(out_dir).resolve()
    manifest, png, contours, obj = (out/n for n in ('rulers.json', 'rulers.png', 'hull_slices.json', 'visual_hull.obj'))
    invalid_marker = out/'.rulers-invalid'
    if not force and not invalid_marker.exists() and manifest.is_file() and png.is_file() and contours.is_file():
        try:
            cached = json.loads(manifest.read_text(encoding='utf-8-sig'))
            cached_contours = json.loads(contours.read_text(encoding='utf-8-sig'))
            cached_png_sha = cached.get('rulers_png_sha256')
            cached_trusted = cached.get('trusted_views')
            cached_views = cached.get('views')
            per_view_sha_ok = (
                isinstance(cached_views, dict)
                and all(
                    isinstance(cached_views.get(tv), dict)
                    and cached_views[tv].get('sha256') == exp_sha
                    for tv, exp_sha in hashes.items()
                )
            )
            if (cached.get('frame_hash') == frame_hash
                    and cached.get('axes') == MODEL_AXES
                    and isinstance(cached.get('blockout_zones'), list)
                    and cached_contours.get('frame_hash') == frame_hash
                    and int(cached.get('gate_revision') or 0) == gate_revision
                    and str(cached.get('trusted_hash') or '') == trusted_hash
                    and isinstance(cached_trusted, list)
                    and cached_trusted == sorted(sources.keys())
                    and per_view_sha_ok
                    and isinstance(cached_png_sha, str)
                    and len(cached_png_sha) == 64
                    and hashlib.sha256(png.read_bytes()).hexdigest() == cached_png_sha
                    and (not write_hull_obj or not cached['hull_stats']['multi_axis_carved'] or obj.is_file())):
                return dict(cached, cached=True)
        except (ValueError, KeyError, AttributeError, OSError):
            pass

    views, images, warnings = {}, {}, []
    for name, (path, data) in sources.items():
        try:
            with Image.open(io.BytesIO(data)) as image:
                rgba = image.convert('RGBA')
            full, bulk = _bbox(np.asarray(rgba.getchannel('A')) > 28)
        except (ValueError, OSError) as exc:
            warnings.append(f'{name}: {exc}')
            continue
        u, v = CAMERAS[name]
        views[name] = dict(aligned_path=str(path), sha256=hashes[name], u=u.upper(), v=v.upper(),
                           full_bbox=full, bulk_bbox=bulk, full_w=full[2]-full[0], full_h=full[3]-full[1],
                           bulk_w=bulk[2]-bulk[0], bulk_h=bulk[3]-bulk[1])
        images[name] = rgba
    if not views:
        _purge_stale_outputs(out_dir)
        return dict(ok=False, reason='no_trusted_orthographic_views')
    full, full_error = _fit(views, 'full')
    bulk, bulk_error = _fit(views, 'bulk')
    mode = 'bulk' if bulk_error + 1e-8 < full_error else 'full'
    dims, bounds = _bounds(dimensions, size_m, bulk if mode == 'bulk' else full, origin_mode, custom_bounds)
    core = _register(views, bounds, mode)
    for name, info in views.items():
        images[name] = images[name].crop(info['frame_bbox'])
    hull, used, multi = _carve(images, dims, warnings)
    step = np.array(dims)/hull.shape[::-1]
    tables, slices = _sections(hull, bounds, step)
    stats = dict(grid_zyx=list(hull.shape), occupied_voxels=int(hull.sum()),
                 volume_m3=float(hull.sum()*step.prod()), multi_axis_carved=multi, carved_views=used)
    out.mkdir(parents=True, exist_ok=True)
    paths = dict(rulers_json=str(manifest), rulers_png=str(png), hull_slices_json=str(contours))
    if write_hull_obj and multi:
        stats.update(_write_obj(obj, hull, step, bounds))
        paths['visual_hull_obj'] = str(obj)
    elif obj.is_file():
        with obj.open('rb') as stream:
            generated = stream.readline(128).strip() == MARKER.encode()
        if generated:
            obj.unlink()
    _board(png, images, bounds)
    png_sha256 = hashlib.sha256(png.read_bytes()).hexdigest()
    _write(contours, dict(schema_version=VERSION, part_id=part_id, frame_hash=frame_hash,
                          gate_revision=gate_revision, trusted_hash=trusted_hash, units='m', z_slices=slices))
    result = dict(ok=True, schema_version=VERSION, algo_version=ALGO_VERSION, part_id=part_id, frame_hash=frame_hash,
                  gate_revision=gate_revision, trusted_hash=trusted_hash, rulers_png_sha256=png_sha256, units='m',
                  scale_source=scale_source, origin_mode=origin_mode, origin=[0., 0., 0.],
                  axes=MODEL_AXES.copy(), dimensions=dims, bounds=bounds,
                  bulk_bounds=core, registration_mode=mode, trusted_views=list(views), views=views,
                  sections=tables, hull_stats=stats, blockout_zones=_blockout_zones(hull, bounds),
                  warnings=warnings, paths=paths)
    _write(manifest, result)
    if invalid_marker.is_file():
        try:
            invalid_marker.unlink()
        except OSError:
            pass
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--view-gate', required=True)
    parser.add_argument('--out-dir', required=True)
    parser.add_argument('--dimensions', type=lambda s: s.split(','))
    parser.add_argument('--size-m', type=float)
    parser.add_argument('--scale-source', default='estimated')
    parser.add_argument('--origin-mode', choices=('bottom_center', 'center', 'custom'), default='bottom_center')
    parser.add_argument('--bounds-json')
    parser.add_argument('--part-id', default='part')
    parser.add_argument('--no-hull-obj', action='store_true')
    parser.add_argument('--force', action='store_true')
    args = parser.parse_args()
    raw = args.bounds_json
    if raw and not raw.lstrip().startswith('{'):
        raw = Path(raw).read_text(encoding='utf-8-sig')
    result = generate_metric_rulers(args.view_gate, args.out_dir, dimensions=args.dimensions, size_m=args.size_m,
                                    scale_source=args.scale_source, origin_mode=args.origin_mode,
                                    custom_bounds=json.loads(raw) if raw else None, part_id=args.part_id,
                                    write_hull_obj=not args.no_hull_obj, force=args.force)
    print(json.dumps(result, allow_nan=False))


if __name__ == '__main__':
    main()
