"""Generate locked clay guides and validate painted frames for Agent projection."""
import argparse
import json
from pathlib import Path

import cv2
import numpy as np
from PIL import Image

if __package__:
    from .agent_coloring import _prepare_projection_rgba
    from .agent_coloring_register import SIZE, buffer_size, camera_for, geometry_edges
    from .agent_coloring_repaint import _mapping, _rgba, _save_json
else:
    from agent_coloring import _prepare_projection_rgba
    from agent_coloring_register import SIZE, buffer_size, camera_for, geometry_edges
    from agent_coloring_repaint import _mapping, _rgba, _save_json


ORDER = ('front', 'left', 'top', 'back', 'right', 'iso', 'iso_back', 'side', 'bottom', 'underside')
AUXILIARY = {'back', 'iso_back', 'underside'}
WEIGHTS = {'back': .95, 'underside': .82, 'iso_back': .78, 'iso': .78}
HINT = ('Lock the 3D clay silhouette, framing, structure and part count 100%. '
        'Preserve the original hand-painted 3D PBR concept art, metal and material '
        'palette, saturation and fine surface detail. No 2D black outlines, cartoon inking '
        'or harsh cast shadows. Use soft, even texture lighting suitable for 3D projection '
        'and a pure white (#FFFFFF) background. ')


def camera_for_view(view, bounds, size=SIZE):
    return camera_for(view, bounds, size=size)


def _manifest(value, protected):
    items, base = _mapping(value or {})
    if value and not isinstance(value, dict):
        protected.add(Path(value).resolve())
    result = {}
    for name, item in items.items():
        if isinstance(item, dict) and 'path' not in item:
            continue  # e.g. stage_a_applied summary
        entry = dict(item) if isinstance(item, dict) else {'path': item}
        for key in ('path', 'meta_npz'):
            if entry.get(key):
                path = (base / entry[key]).resolve()
                protected.add(path)
                entry[key] = str(path)
        source = entry.get('stats', {}).get('source_ref')
        if source:
            protected.add((base / source).resolve())
        result[name] = entry
    return result


def _output_dir(out_dir, protected, filenames):
    out = Path(out_dir).resolve()
    if any(p.casefold() == 'aligned_refs' for p in out.parts):
        raise ValueError('Choose a separate Render-to-Paint output directory')
    for name in filenames:
        path = out / name
        if (path.is_symlink() or path in protected or
                (path.exists() and any(p.exists() and path.samefile(p) for p in protected))):
            raise ValueError(f'Refusing to overwrite a reference or link: {path}')
    out.mkdir(parents=True, exist_ok=True)
    return out


def _buffers(geo, view):
    path = geo / f'{view}.npz'
    if not path.exists() and view in ('right', 'side'):
        path = geo / ('side.npz' if view == 'right' else 'right.npz')
    with np.load(path, allow_pickle=False) as data:
        ids, normals, depth = data['ids'], data['normals'], data['depth'].astype(np.float32)
    buffer_size(ids, normals, depth)
    mask = ids > 0
    if not mask.any() or not np.isfinite(depth[mask]).all():
        raise ValueError(f'Empty or invalid geometry for {view}')
    return ids, normals, depth, mask


def _guide(ids, normals, depth, mask):
    barrier, crease, _ = geometry_edges(ids, depth, normals)
    edges = mask & (barrier | crease)
    # Normalize the local depth average by foreground coverage to avoid a dark rim.
    scale = ids.shape[0] / 512.
    weight = cv2.GaussianBlur(mask.astype(np.float32), (0, 0), 5*scale)
    local = cv2.GaussianBlur(np.where(mask, depth, 0), (0, 0), 5*scale)
    ao = np.clip((depth - local / np.maximum(weight, 1.e-6)) / (8*scale), 0, 1)
    # Upper-left key with soft fill so opposite slopes remain distinguishable.
    diffuse = -.48 * normals[..., 0] + .34 * normals[..., 1] + .81 * normals[..., 2]
    shade = 135 + 101 * diffuse - 32 * ao
    shade[edges] -= 30
    gray = np.full(ids.shape, 255, np.uint8)
    gray[mask] = np.rint(shade[mask].clip(92, 236))
    return cv2.cvtColor(gray, cv2.COLOR_GRAY2RGB), edges


def prepare_r2p_guides(geometry_dir, out_dir, views, source_refs=None, concept_path=None):
    geo = Path(geometry_dir)
    bounds = json.loads((geo / 'scene_bounds.json').read_text(encoding='utf-8-sig'))
    if isinstance(views, str):
        views = views.split(',')
    requested = {v.strip() for v in views}
    if not requested or requested.difference(ORDER):
        raise ValueError(f'Expected views from {ORDER}')
    order = [name for name in ORDER if name in requested]
    protected = set()
    refs = _manifest(source_refs, protected)
    plan = dict(order=order, views={}, source_refs={k: v['path'] for k, v in refs.items()})
    if concept_path:
        concept = Path(concept_path).resolve()
        protected.add(concept)
        plan['concept_path'] = str(concept)
    files = [f'{kind}_{v}.png' for v in order for kind in ('guide', 'mask', 'edges')]
    out = _output_dir(out_dir, protected, files + ['r2p_plan.json'])
    for view in order:
        try:
            buffers = _buffers(geo, view)
            guide, edges = _guide(*buffers)
        except (OSError, ValueError, KeyError, cv2.error) as exc:
            if view not in AUXILIARY:
                raise
            plan.setdefault('warnings', {})[view] = str(exc)
            continue
        anchor = ('Establish the palette from the references.' if view == order[0]
                  else f'Match the painted {order[0]} palette.')
        item = dict(camera=camera_for_view(view, bounds, size=guide.shape[0]), prompt_hint=HINT + anchor)
        for kind, pixels in [('guide', guide), ('mask', buffers[3]), ('edges', edges)]:
            path = out / f'{kind}_{view}.png'
            if pixels.dtype == bool:
                pixels = pixels.astype(np.uint8) * 255
            Image.fromarray(pixels).save(path)
            item[kind + '_path'] = str(path)
        plan['views'][view] = item
    plan['order'] = list(plan['views'])
    _save_json(out / 'r2p_plan.json', plan)
    return plan


def _foreground(path, size=SIZE):
    rgba = _prepare_projection_rgba(_rgba(path, (size, size)))
    if rgba[..., 3].min() >= 250:
        # The standard neutral-background pass leaves solid chromatic backdrops.
        rgb = rgba[..., :3].astype(np.int16)
        border = np.concatenate((rgb[0], rgb[-1], rgb[:, 0], rgb[:, -1]))
        bg = np.median(border, axis=0)
        if (np.abs(border - bg).max(1) <= 12).mean() >= .9:
            similar = np.abs(rgb - bg).max(2) <= 16
            padded = np.pad(similar.astype(np.uint8), 1, constant_values=1)
            cv2.floodFill(padded, None, (0, 0), 2)
            rgba[padded[1:-1, 1:-1] == 2, 3] = 0
    return rgba


def _transform(scale, size, dx=0, dy=0):
    offset = (size - 1) * .5 * (1 - scale)
    return np.array([[scale, 0, offset + dx], [0, scale, offset + dy]], np.float64)


def _refine(mask, target):
    """Search centered uniform scales and translations within 8 px at 512."""
    size = target.shape[0]
    radius = round(8 * size / 512.)
    src = mask.astype(np.uint8)
    padded = np.pad(target.astype(np.uint8), radius)
    area = int(target.sum())
    best = None
    for scale in (1., .995, 1.005, .99, 1.01, .985, 1.015, .98, 1.02):
        scaled = cv2.warpAffine(src, _transform(scale, size), target.shape[::-1], flags=cv2.INTER_NEAREST)
        overlap = np.rint(cv2.matchTemplate(padded, scaled, cv2.TM_CCORR))
        peak = int(overlap.max())
        y, x = np.nonzero(overlap == peak)
        idx = np.argmin((x - radius)**2 + (y - radius)**2)
        score = peak / (area + int(scaled.sum()) - peak)
        if best is None or score > best[0]:
            best = score, scale, int(x[idx])-radius, int(y[idx])-radius
        if score == 1.:
            break
    _, scale, dx, dy = best
    matrix = _transform(scale, size, dx, dy)
    aligned = cv2.warpAffine(src, matrix, target.shape[::-1], flags=cv2.INTER_NEAREST) > 0
    return aligned, matrix, scale, [dx, dy]


def _edge_p95(a, b):
    def boundary(mask):
        eroded = cv2.erode(mask.astype(np.uint8), np.ones((3, 3), np.uint8), borderValue=0)
        return mask & (eroded == 0)

    def distances(src, dst):
        return cv2.distanceTransform((~dst).astype(np.uint8), cv2.DIST_L2, cv2.DIST_MASK_PRECISE)[src]

    ea, eb = boundary(a), boundary(b)
    return float(np.percentile(np.concatenate([distances(ea, eb), distances(eb, ea)]), 95))


def _anchor_palette(rgb, reference):
    def lab_pixels(colors):
        return cv2.cvtColor(colors[:, None].astype(np.float32) / 255, cv2.COLOR_RGB2LAB)

    def center(lab):
        lo, hi = np.percentile(lab, (3, 97), axis=0)
        return np.clip(lab, lo, hi).mean(axis=0)

    pixels = reference[reference[..., 3] >= 200, :3]
    if not len(pixels):
        return rgb
    lab = lab_pixels(rgb)
    ref_lab = lab_pixels(pixels)
    delta = center(ref_lab) - center(lab)
    distance = np.linalg.norm(delta)
    # Opposing hues can cancel in the mean even when the concept is vivid.
    chroma = np.linalg.norm(lab[..., 1:], axis=-1).mean()
    ref_chroma = np.linalg.norm(ref_lab[..., 1:], axis=-1).mean()
    boost = np.clip(.2 * (ref_chroma - chroma) / max(chroma, 10.), 0., .10)
    if distance < 10 and boost < .02:
        return rgb
    if distance >= 10:
        lab += delta * min(.2, 6. / distance)
    lab[..., 1:] *= 1. + boost
    return np.rint(cv2.cvtColor(lab, cv2.COLOR_LAB2RGB)[:, 0] * 255).astype(np.uint8)


def _paint_frame(rgba, matrix, target, reference):
    # Interpolate premultiplied colors so the backdrop cannot tint the silhouette.
    frame = rgba.astype(np.float32)
    frame[..., :3] *= frame[..., 3:]
    frame = cv2.warpAffine(frame, matrix, target.shape[::-1])
    rgb = np.rint(frame[..., :3] / np.maximum(frame[..., 3:], 1)).clip(0, 255).astype(np.uint8)
    present = target & (frame[..., 3] >= 127.5)
    missing = target & ~present
    if missing.any():
        _, labels = cv2.distanceTransformWithLabels(
            (~present).astype(np.uint8), cv2.DIST_L2, 5, labelType=cv2.DIST_LABEL_PIXEL)
        rgb[missing] = rgb[present][labels[missing] - 1]
    if reference is not None:
        rgb[target] = _anchor_palette(rgb[target], reference)
    rgb[~target] = 0
    return np.dstack((rgb, target.astype(np.uint8) * 255)), missing


def _check_thresholds(min_iou, max_edge_p95):
    if not 0 <= min_iou <= 1 or not 0 <= max_edge_p95 < np.inf:
        raise ValueError('Invalid silhouette thresholds')


def _check_view(geometry_dir, view, painted_path, min_iou, max_edge_p95):
    info = dict(ok=False, iou=None, edge_p95=None, reason='', shift_px=[0, 0], scale=1.)
    try:
        _check_thresholds(min_iou, max_edge_p95)
        if view not in ORDER:
            raise ValueError('Unknown geometry view')
        if not painted_path:
            raise ValueError('No painted image')
        buffers = _buffers(Path(geometry_dir), view)
        target = buffers[3]
        size = target.shape[0]
        rgba = _foreground(painted_path, size)
        mask = rgba[..., 3] >= 128
        if not mask.any():
            raise ValueError('Empty painted foreground')
        aligned, matrix, scale, shift = _refine(mask, target)
        info.update(scale=scale, shift_px=shift)
        if not aligned.any():
            raise ValueError('Empty aligned foreground')
        iou = float((aligned & target).sum() / (aligned | target).sum())
        p95 = _edge_p95(aligned, target)
        limit = max(max_edge_p95, 6.5) if iou >= .96 else max_edge_p95
        effective_max_p95 = limit * size / 512.
        info.update(iou=iou, edge_p95=p95, effective_max_p95=effective_max_p95)
        failures = []
        if iou < min_iou or iou == 0:
            failures.append('silhouette_iou below threshold')
        if p95 > effective_max_p95:
            failures.append('edge_p95_px above threshold')
        if failures:
            raise ValueError(', '.join(failures))
    except (OSError, ValueError, KeyError, cv2.error) as exc:
        info['reason'] = str(exc)
        return info, None
    info['ok'] = True
    return info, (buffers, rgba, matrix)


def validate_r2p_view(geometry_dir, view, painted_path, min_iou=.92, max_edge_p95=5.):
    """Apply the pack gate to one candidate without writing files or applying fallback."""
    info, _ = _check_view(geometry_dir, view, painted_path, min_iou, max_edge_p95)
    return info


def pack_r2p_views(geometry_dir, painted_map, source_refs, out_dir, fallback_manifest=None,
                   min_iou=.92, max_edge_p95=5., palette_lock=True, concept_path=None):
    _check_thresholds(min_iou, max_edge_p95)
    geo = Path(geometry_dir)
    bounds = json.loads((geo / 'scene_bounds.json').read_text(encoding='utf-8-sig'))
    protected = set()
    paints = _manifest(painted_map, protected)
    refs = _manifest(source_refs, protected)
    fallback = _manifest(fallback_manifest, protected)
    concept = Path(concept_path).resolve() if concept_path else None
    if concept:
        protected.add(concept)
    files = ['r2p_projection.json', 'r2p_report.json']
    for view in paints.keys() & set(ORDER):
        files.extend([f'r2p_{view}.png', f'r2p_{view}_meta.npz'])
    out = _output_dir(out_dir, protected, files)
    projection = {}
    report = dict(views={}, min_iou=min_iou, max_edge_p95=max_edge_p95)
    anchor = None
    # Registered entries may precede the requested views in the manifest.
    for view in sorted(paints, key=lambda v: (v in AUXILIARY, ORDER.index(v) if v in ORDER else len(ORDER))):
        entry = paints[view]
        info, aligned_view = _check_view(geo, view, entry['path'], min_iou, max_edge_p95)
        info.update(status='skipped', source=None)
        report['views'][view] = info
        if aligned_view is None:
            if view in fallback and view not in AUXILIARY:
                projection[view] = dict(fallback[view], source='fallback_stage_b')
                info.update(status='fallback', source='fallback_stage_b')
            continue

        (ids, normals, depth, target), rgba, matrix = aligned_view
        size = ids.shape[0]
        reference = None
        if palette_lock:
            ref = concept or refs.get(view, {}).get('path')
            if not ref and anchor is None and refs:
                ref = (refs.get('front') or next(iter(refs.values())))['path']
            reference = anchor
            if ref:
                try:
                    reference = _foreground(ref, size)
                except (OSError, ValueError, cv2.error) as exc:
                    info['palette_warning'] = str(exc)
        frame, missing = _paint_frame(rgba, matrix, target, reference)
        if anchor is None and view in ('front', 'left', 'top', 'right'):
            anchor = frame
        _, _, guard = geometry_edges(ids, depth, normals)
        png, meta = out / f'r2p_{view}.png', out / f'r2p_{view}_meta.npz'
        Image.fromarray(frame).save(png)
        np.savez_compressed(meta, depth=depth, ids=ids, valid_mask=target,
                            rejected_mask=missing, bleed_guard=guard)
        projection[view] = dict(path=str(png), meta_npz=str(meta), camera=camera_for_view(view, bounds, size=size),
                                registered=True, weight=WEIGHTS.get(view, 1.), source='r2p')
        info.update(status='passed', source='r2p', filled_missing_pct=float(100 * missing.sum() / target.sum()))
    _save_json(out / 'r2p_projection.json', projection)
    _save_json(out / 'r2p_report.json', report)
    return projection


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--mode', choices=('prepare', 'pack', 'validate'), required=True)
    parser.add_argument('--geometry-dir', required=True)
    parser.add_argument('--out-dir')
    parser.add_argument('--view')
    parser.add_argument('--painted-path', '--painted')
    parser.add_argument('--views', nargs='+')
    parser.add_argument('--source-refs')
    parser.add_argument('--concept-path')
    parser.add_argument('--painted-map')
    parser.add_argument('--fallback-manifest')
    parser.add_argument('--min-iou', type=float, default=.92)
    parser.add_argument('--max-edge-p95', type=float, default=5.)
    parser.add_argument('--palette-lock', action=argparse.BooleanOptionalAction, default=True)
    args = parser.parse_args()
    if args.mode == 'validate':
        if not args.view or not args.painted_path:
            parser.error('validate requires --view and --painted-path')
        result = validate_r2p_view(args.geometry_dir, args.view, args.painted_path,
                                   args.min_iou, args.max_edge_p95)
        print(json.dumps(result, allow_nan=False))
        return
    if not args.out_dir:
        parser.error('prepare and pack require --out-dir')
    if args.mode == 'prepare':
        if not args.views:
            parser.error('prepare requires --views')
        views = [v for group in args.views for v in group.split(',')]
        prepare_r2p_guides(args.geometry_dir, args.out_dir, views, args.source_refs, args.concept_path)
    else:
        if not args.painted_map:
            parser.error('pack requires --painted-map')
        pack_r2p_views(args.geometry_dir, args.painted_map, args.source_refs, args.out_dir,
                       args.fallback_manifest, args.min_iou, args.max_edge_p95, args.palette_lock,
                       concept_path=args.concept_path)


if __name__ == '__main__':
    main()
