"""Stage scores plus advisory, view-local repair hints for the Blender Agent.

All boxes are [left, top, right, bottom) in the scorer's normalized 512px
view (origin top left), not in the padded source image or assembled board.
Held-out data never contributes to the main score or repair list.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import sys
from pathlib import Path

import cv2
import numpy as np
from PIL import Image, ImageDraw

if __package__ in (None, ''):
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from atomic_blender_mcp.agent_metric_rulers import CAMERAS
from atomic_blender_mcp.strict_structure_scorer import _compute_paint_chroma_weight, _fill_enclosed_holes, _load_rgba_and_gray
from atomic_blender_mcp.vector_defect_scorer import _load_geometry, evaluate_model_stage

SIZE = 512


def _worst_box(error):
    """Tight box around the largest error cluster, joining nearby edge fragments."""
    if not error.any():
        return None
    grouped = cv2.dilate(error.astype(np.uint8), np.ones((9, 9), np.uint8))
    _, labels = cv2.connectedComponents(grouped)
    worst = np.bincount(labels[error]).argmax()
    x, y, w, h = cv2.boundingRect((error & (labels == worst)).astype(np.uint8))
    return [x, y, x + w, y + h]


def _local_errors(a, b, interior, missing, extra, stage):
    # Signed band-pass contrast catches relief changes below the Canny threshold
    # and reversed grooves without penalizing a constant exposure offset.
    def relief(gray):
        smooth = cv2.GaussianBlur(gray.astype(np.float32), (5, 5), 1)
        return smooth - cv2.GaussianBlur(smooth, (0, 0), 4)

    contrast = np.abs(relief(a[0]) - relief(b[0]))
    # Avoid counting the same absent line twice or sampling the studio backdrop.
    safe = cv2.erode((interior & ~(missing | extra)).astype(np.uint8), np.ones((15, 15), np.uint8)) > 0
    structure = safe & (contrast >= 5)
    errors = {
        'missing_edge': missing, 'extra_edge': extra,
        'missing_geometry': a[1] & ~b[1], 'extra_geometry': b[1] & ~a[1],
        'structure_mismatch': structure,
    }
    metrics = {'interior_px': int(interior.sum()), 'structure_mismatch_px': int(structure.sum()),
               'color_mismatch_px': None, 'mean_delta_e': None}
    magnitudes = {'structure_mismatch': ('mean_contrast_error', contrast, 20)}
    if stage != 'clay':
        # Floating-point CIELAB uses L*=0..100 and signed a*, b* (Delta E 76).
        labs = [cv2.cvtColor(pair[2].astype(np.float32) / 255, cv2.COLOR_RGB2LAB) for pair in (a, b)]
        delta = np.linalg.norm(labs[0] - labs[1], axis=2)
        errors['color_mismatch'] = interior & (delta >= 10)
        magnitudes['color_mismatch'] = ('mean_delta_e', delta, 42)
        metrics.update(color_mismatch_px=int(errors['color_mismatch'].sum()),
                       mean_delta_e=round(float(delta[interior].mean()), 2) if interior.any() else None)
    return metrics, errors, magnitudes


def _peaks(view, errors, magnitudes):
    """Up to three disjoint patches per channel. Bound even long connected seams."""
    for kind, mask in errors.items():
        remaining = mask.copy()
        is_line = kind.endswith('_edge')
        # Lines have one-pixel support, unlike areas. Rank by local evidence,
        # not by percentage of the entire part, which hides small defects.
        minimum, scale = (10, 80) if is_line else (32, 800)
        strength = np.ones(mask.shape, np.float32)
        if kind in magnitudes:
            name, values, saturation = magnitudes[kind]
            strength = np.minimum(values / saturation, 1)
        for _ in range(3):
            if remaining.sum() < minimum:
                break
            heat = cv2.boxFilter(strength * remaining, -1, (97, 97), normalize=False,
                                 borderType=cv2.BORDER_CONSTANT)
            _, _, _, (x, y) = cv2.minMaxLoc(heat)
            region = np.s_[max(0, y-80):y+81, max(0, x-80):x+81]
            patch = remaining[region]
            count = int(patch.sum())
            if count >= minimum:
                dx, dy, w, h = cv2.boundingRect(patch.astype(np.uint8))
                left, top = region[1].start + dx, region[0].start + dy
                metrics = {'affected_px': count}
                if kind in magnitudes:
                    metrics[name] = round(float(values[region][patch].mean()), 2)
                evidence = float(strength[region][patch].sum())
                yield {'view': view, 'kind': kind, 'bbox': [left, top, left+w, top+h],
                       'severity': round(100 * evidence / (scale + evidence), 2), 'metrics': metrics}
            patch[:] = False


def _local_board(hotspots, images, out_dir):
    """One row per ranked patch, with the same crop and zoom in all three close-ups."""
    tile, row = 208, 266
    board = Image.new('RGB', (4 * tile, len(hotspots) * row), '#18202b')
    draw = ImageDraw.Draw(board)
    for hit in hotspots:
        ref, render, errors = images[hit['view']]
        x, y, r, b = hit['bbox']
        side = max(64, max(r-x, b-y) + 36)
        left = min(SIZE-side, max(0, (x+r-side)//2))
        top = min(SIZE-side, max(0, (y+b-side)//2))
        crop = (left, top, left+side, top+side)
        overview = Image.fromarray(ref)
        ImageDraw.Draw(overview).rectangle((x, y, r-1, b-1), outline='#ff3058', width=5)
        overlay = render.copy()
        mark = np.zeros((SIZE, SIZE), np.uint8)
        mark[y:b, x:r] = errors[hit['kind']][y:b, x:r]
        overlay[cv2.dilate(mark, np.ones((3, 3), np.uint8)) > 0] = (255, 48, 88)
        offset = (hit['rank'] - 1) * row
        label = (f"#{hit['rank']}  {hit['view']}  {hit['kind']}  severity {hit['severity']}  "
                 f"box {hit['bbox']}  {hit['metrics']}")
        draw.text((6, offset+5), label.encode('ascii', 'replace').decode(), fill='white')
        for i, (title, image) in enumerate([('Location / reference', overview), ('Reference', ref),
                                             ('Render', render), ('Error / render', overlay)]):
            if i:
                image = Image.fromarray(image).crop(crop)
            draw.text((i*tile+6, offset+27), title, fill='#a8d8ff')
            board.paste(image.resize((tile-4, tile-4), Image.Resampling.LANCZOS), (i*tile+2, offset+47))
    out_dir.mkdir(parents=True, exist_ok=True)
    path = out_dir / 'local_comparison.png'
    board.save(path)
    return str(path)


def _surface_evidence(ids, normals, depth):
    """Measure relief only inside the geometry, excluding silhouette transitions."""
    mask = ids > 0
    inner = cv2.erode(mask.astype(np.uint8), np.ones((11, 11), np.uint8),
                      borderType=cv2.BORDER_CONSTANT, borderValue=0) > 0
    if inner.sum() < 32:
        inner = cv2.erode(mask.astype(np.uint8), np.ones((3, 3), np.uint8),
                          borderType=cv2.BORDER_CONSTANT, borderValue=0) > 0
    if inner.sum() < 16:
        inner = mask
    if inner.sum() < 16:
        raise ValueError('insufficient interior geometry')
    nz = np.abs(normals[..., 2])
    bends = np.zeros_like(mask)
    sharp = np.zeros_like(mask)
    steps = np.zeros_like(mask)
    seams = np.zeros_like(mask)
    for axis in (0, 1):
        for span, angle in ((1, 16), (3, 18), (5, 22)):
            pair = mask & np.roll(mask, span, axis=axis)
            dot = (normals * np.roll(normals, span, axis=axis)).sum(2)
            turn = pair & (dot < np.cos(np.deg2rad(angle)))
            bends |= turn | np.roll(turn, -span, axis=axis)
            if span == 1:
                sharp |= turn
                # Depth steps count independently. A remaining ID boundary
                # only counts if the normals turn across that same pair.
                seams |= turn & (ids != np.roll(ids, 1, axis))
        adj = mask & np.roll(mask, 1, axis=axis)
        slope = np.maximum(.15, np.minimum(nz, np.roll(nz, 1, axis)))
        steps |= adj & (np.abs(depth - np.roll(depth, 1, axis)) * slope > 1.2)
    grooves = np.abs(cv2.Laplacian(depth, cv2.CV_32F)) > 1.2
    creases = inner & (bends | grooves | steps)
    # Sharp jumps away from steps and part boundaries suggest faceting.
    supported = cv2.dilate((steps | seams).astype(np.uint8), np.ones((3, 3), np.uint8)) > 0
    facet_density = float((sharp & ~supported)[inner].mean())
    smoothness = 1 - min(.5, max(0, facet_density-.025)*3)
    x, y, w, h = cv2.boundingRect(inner.astype(np.uint8))
    spans = []
    for rows in np.array_split(np.arange(y, y+h), 3):
        for cols in np.array_split(np.arange(x, x+w), 3):
            tile = np.ix_(rows, cols)
            z = depth[tile][inner[tile]]
            if z.size >= 16:
                spans.append(float(np.ptp(np.percentile(z, [5, 95]))))
    local = float(np.mean(np.clip(np.array(spans)/8, 0, 1))) if spans else 0.
    global_span = float(np.ptp(np.percentile(depth[inner], [2, 98])))
    relief = .55*local + .45*min(1., global_span/12)
    varied = float((nz[inner] < .985).mean())
    coverage = float(creases[inner].mean())
    discontinuity = float((steps | grooves | seams)[inner].mean())
    metrics = dict(normal_variation_pct=round(100*varied, 2), crease_pct=round(100*coverage, 2),
                   depth_span_px=round(global_span, 2), tile_depth_spans_px=[round(s, 2) for s in spans],
                   smoothness_pct=round(100*smoothness, 2), step_or_seam_pct=round(100*discontinuity, 2))
    # Smooth curvature can supply relief without hard creases. Conversely
    # stepped assemblies often have large planar faces and narrow bevels.
    volume = min(1., .45*relief + .32*min(1., varied/.08) + .34*min(1., coverage/.016)
                 + .18*min(1., discontinuity/.006))
    flat = varied < .08 and discontinuity < .001 and global_span < 2
    distance = cv2.distanceTransform((~creases).astype(np.uint8), cv2.DIST_L2, 5)
    return dict(metrics=metrics, distance=distance, volume=volume, smoothness=smoothness, flat=flat)


def _reference_lines(gray, rgb, interior):
    # Fill narrow dark strokes, then exclude chromatic transitions even if
    # the two sides of a paint stripe differ strongly in luminance.
    gray = cv2.morphologyEx(gray, cv2.MORPH_CLOSE, np.ones((5, 5), np.uint8))
    lines = cv2.Canny(cv2.GaussianBlur(gray, (5, 5), 1.3), 28, 68) > 0
    ab = cv2.cvtColor(rgb, cv2.COLOR_RGB2LAB)[..., 1:]
    kernel = np.ones((7, 7), np.uint8)
    chroma = cv2.morphologyEx(ab, cv2.MORPH_GRADIENT, kernel).max(axis=2)
    return lines & interior & (chroma < 18)


def _score_geometry(lines, scores, *, metrics, distance, volume, smoothness, flat):
    count = int(lines.sum())
    complex_ref = count >= 80
    support = float(np.clip((12-distance[lines])/6, 0, 1).mean()) if complex_ref else 1.
    veto = flat and complex_ref
    # Sparse drawings impose little evidence for internal detail.
    if not complex_ref:
        volume = max(.80, volume)
    structure = min(100., (70*volume + 22*support + 8)*smoothness)
    if veto:
        structure = min(34., structure)
    structure = round(structure, 1)
    hd = max(0., float(scores['hd95_px']) - 3.)
    if hd <= 9.:
        hd_smooth = 100. - (22. / 9.) * hd
    else:
        hd_smooth = 78. * float(np.exp(-(hd - 9.) / 26.))
    boundary = .65 * hd_smooth + .35 * float(scores['sil_match_3px_pct'])
    fit = round(.55*scores['sil_match_3px_pct'] + .25*scores['caliper_3px_pct'] + .20*boundary, 1)
    clay = round(.58*fit + .42*structure, 1)
    metrics.update(flat_extrusion_veto=veto, reference_structure_px=count,
                   reference_support_pct=round(100*support, 2), volumetric_relief_pct=round(100*volume, 2))
    return dict(clay_gate_pct=min(62., clay) if veto else clay, geometry_fit_pct=fit,
                true_3d_structure_pct=structure, true_3d_metrics=metrics, flat_extrusion_veto=veto)


def _view_detail(view, ref, render, stage, evidence=None):
    a, b = [_load_rgba_and_gray(p, (SIZE, SIZE), normalize_bbox=True) for p in (ref, render)]
    ref_mask, render_mask = a[1], b[1]
    if not ref_mask.any() or not render_mask.any():
        raise ValueError('empty foreground')
    eval_ref_mask = ref_mask
    if stage == 'clay':
        ref_apertures = _fill_enclosed_holes(ref_mask) & (~ref_mask)
        if int((ref_apertures & render_mask).sum()) >= 64:
            ren_edges = cv2.Canny(cv2.GaussianBlur(b[0], (3, 3), 0.7), 36, 105) > 0
            ren_near = cv2.dilate(ren_edges.astype(np.uint8), np.ones((7, 7), np.uint8)) > 0
            ap_num, ap_lbl, ap_stats, _ = cv2.connectedComponentsWithStats(ref_apertures.astype(np.uint8), connectivity=4)
            k_ring = np.ones((3, 3), dtype=np.uint8)
            valid_occ = np.zeros_like(ref_mask, dtype=bool)
            for idx in range(1, ap_num):
                if int(ap_stats[idx, cv2.CC_STAT_AREA]) < 64:
                    continue
                ap = ap_lbl == idx
                ring = (cv2.dilate(ap.astype(np.uint8), k_ring) > 0) & (~ap) & ref_mask
                if int(ring.sum()) >= 12 and float(ren_near[ring].mean()) >= 0.45:
                    valid_occ |= ap & render_mask
            eval_ref_mask = ref_mask | valid_occ
    common = eval_ref_mask & render_mask
    # Do not classify an absent limb or an anti-aliased silhouette as surface detail.
    interior = cv2.erode((ref_mask & render_mask).astype(np.uint8), np.ones((11, 11), np.uint8)) > 0
    if evidence is None:
        edges = [cv2.Canny(cv2.GaussianBlur(gray, (5, 5), 1), 30, 75).astype(bool) & interior
                 for gray in (a[0], b[0])]
        if stage == 'clay':
            cross_domain, paint_mask, _ = _compute_paint_chroma_weight(a[2], b[2], interior)
            if cross_domain and (edges[0] & ~paint_mask).any():
                edges[0] &= ~paint_mask
        near = [cv2.dilate(edge.astype(np.uint8), np.ones((7, 7), np.uint8)) > 0 for edge in edges]
        lines = edges[0]
        missing, extra = lines & ~near[1], edges[1] & ~near[0]
        local, errors, magnitudes = _local_errors((a[0], eval_ref_mask, a[2]), b, interior, missing, extra, stage)
    else:
        lines = _reference_lines(a[0], a[2], interior)
        missing = lines & (evidence['distance'] > 6)
        extra = np.zeros_like(missing)  # Additional relief need not appear in artwork.
        errors = dict(missing_edge=missing, missing_geometry=eval_ref_mask & ~render_mask,
                      extra_geometry=render_mask & ~eval_ref_mask)
        magnitudes = {}
        local = dict(interior_px=int(interior.sum()), structure_mismatch_px=None,
                     color_mismatch_px=None, mean_delta_e=None)
    n_ref = int(lines.sum())
    slack = cv2.dilate(ref_mask.astype(np.uint8), cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (13, 13)))
    outside = 100 * int((render_mask & (slack == 0)).sum()) / int(render_mask.sum())
    mirror_hint = None
    if view in ('left', 'right', 'side'):
        orig_iou = int((ref_mask & render_mask).sum()) / max(1, int((ref_mask | render_mask).sum()))
        flip_ref = ref_mask[:, ::-1]
        flip_iou = int((flip_ref & render_mask).sum()) / max(1, int((flip_ref | render_mask).sum()))
        if flip_iou > orig_iou + 0.08:
            front_side = 'LEFT (<--)' if view == 'left' else 'RIGHT (-->)'
            mirror_hint = (f"{view}: reference appears horizontally mirrored ({100*orig_iou:.1f}% vs "
                           f"{100*flip_iou:.1f}% mirrored IoU); canonical {view} camera places front (-Y) on screen {front_side}")
    return {
        'view': view,
        'hull_outside_pct': outside,
        'silhouette_iou_pct': round(100 * int(common.sum()) / int((eval_ref_mask | render_mask).sum()), 2),
        'silhouette_bbox': _worst_box(eval_ref_mask ^ render_mask),
        'reference_edge_px': n_ref,
        'missing_edge_px': int(missing.sum()),
        'extra_edge_px': int(extra.sum()),
        'missing_edge_pct': round(100 * int(missing.sum()) / n_ref, 2) if n_ref else None,
        'worst_bbox': _worst_box(missing),
        'extra_edge_bbox': _worst_box(extra),
        'local_metrics': local,
    }, cv2.boundingRect(ref_mask.astype(np.uint8))[2:], list(_peaks(view, errors, magnitudes)), (a[2], b[2], errors), mirror_hint, lines


def _diagnose(views, refs, renders, stage, out_dir, geometry_dir=None, coverage_json=None):
    geometry, reference_lines = {}, {}
    details, warnings, extents = [], [], {}
    candidates, images = [], {}
    result = {'score': None, 'details': details, 'warnings': warnings, 'hotspots': [], 'local_board_path': None}
    for view in views:
        ref, render = refs.get(view), renders.get(view)
        if not all(isinstance(p, str) and p and Path(p).is_file() for p in (ref, render)):
            warnings.append(f'{view}: missing reference or render; skipped')
            continue
        try:
            if stage == 'clay' and geometry_dir and view in ORTHO:
                try:
                    path = Path(geometry_dir) / f'{view}.npz'
                    geometry[view] = _surface_evidence(*_load_geometry(path))
                except Exception as exc:
                    warnings.append(f'{view}: geometry unavailable ({exc})')
            pair = _view_detail(view, ref, render, stage, geometry.get(view))
            detail, extents[view], peaks, images[view], mirror_hint, reference_lines[view] = pair
            candidates.extend(peaks)
            if mirror_hint:
                warnings.append(mirror_hint)
        except Exception as exc:  # Isolate image decoder failures to this pair.
            warnings.append(f'{view}: {exc}; skipped')
            continue
        details.append(detail)
    if not details:
        warnings.append('No usable view pairs')
        return result

    candidates.sort(key=lambda hit: -hit['severity'])
    result['hotspots'] = candidates[:10]
    for rank, hit in enumerate(result['hotspots'], 1):
        hit['rank'] = rank
    if candidates:
        try:
            result['local_board_path'] = _local_board(result['hotspots'], images, out_dir)
        except OSError as exc:
            warnings.append(f'Local board unavailable: {exc}')

    # Opposing orthographic views should agree in aspect. Do not guess which
    # reference is wrong, discard the weaker score, or impose a pass/fail gate.
    for v, other in [('front', 'back'), ('left', 'right'), ('left', 'side'), ('top', 'bottom')]:
        if v in extents and other in extents:
            w, h = extents[v]
            x, y = extents[other]
            if max(w * y, h * x) > 1.2 * min(w * y, h * x):
                warnings.append(f'{v}/{other}: conflicting reference aspect ratios; scores advisory')
    try:
        audit = evaluate_model_stage(stage, {v: refs[v] for v in extents},
                                     {v: renders[v] for v in extents}, str(out_dir), eval_size=SIZE,
                                     geometry_dir=geometry_dir, coverage_json=coverage_json)
        warnings.extend(audit.get('warnings', []))
        if not audit.get('ok'):
            warnings.append(audit.get('error', 'Stage scoring unavailable'))
            return result
        result.update(score=audit['score'], metrics=audit['metrics'], board_path=audit['board_path'])
        result.update({k: v for k, v in audit.items() if k.startswith('coloring_') or k == 'legacy_coloring_score'})
        report = json.loads(Path(audit['json_path']).read_text(encoding='utf-8'))
        for detail in details:
            detail['metrics'] = report['views'][detail['view']]['scores']
            view = detail['view']
            if 'coloring_v2_metrics' in report['views'][view]:
                detail['coloring_v2_metrics'] = report['views'][view]['coloring_v2_metrics']
            if view in geometry:
                detail.update(_score_geometry(reference_lines[view], detail['metrics'], **geometry[view]))
                if detail['flat_extrusion_veto']:
                    warnings.append(f'{view}: flat_extrusion_veto - flat surface lacks reference relief')
        if any('clay_gate_pct' in d for d in details):
            values = [d.get('clay_gate_pct', d['metrics']['strict_overall_pct']) for d in details]
            any_veto = any(d.get('flat_extrusion_veto') for d in details)
            agg = round(float(np.mean(values)), 1)
            if any_veto:
                agg = min(62.0, agg)
            result.update(legacy_strict_score=audit['score'], flat_extrusion_veto=any_veto, score=agg)
    except Exception as exc:
        warnings.append(f'Stage audit incomplete: {exc}')
    return result


ORTHO = {'front', 'back', 'left', 'right', 'side', 'top', 'bottom'}


def _waiver_evidence(stage, details, flat_veto):
    def _finite_metric(val, *, pct=False, non_neg=False):
        if isinstance(val, bool) or not isinstance(val, (int, float)):
            return None
        f = float(val)
        if not math.isfinite(f):
            return None
        if pct and (f < 0.0 or f > 100.0):
            return None
        if non_neg and f < 0.0:
            return None
        return f

    def values(key, *, pct=False, non_neg=False):
        out = []
        for d in details:
            raw = d.get(key, d.get('metrics', {}).get(key))
            val = _finite_metric(raw, pct=pct, non_neg=non_neg)
            if val is not None:
                out.append(val)
        return out

    def mean(key, *, pct=False, non_neg=False):
        data = values(key, pct=pct, non_neg=non_neg)
        return round(float(np.mean(data)), 6) if data else None

    n_views = len(details)
    sil6_vals = values('sil_match_6px_pct', pct=True)
    complete_sil6 = bool(n_views > 0 and len(sil6_vals) == n_views)
    sil6 = round(float(np.mean(sil6_vals)), 6) if complete_sil6 else mean('sil_match_6px_pct', pct=True)
    evidence = dict(mean_sil_match_6px_pct=sil6)
    if stage == 'clay':
        sil3_vals = values('sil_match_3px_pct', pct=True)
        hd_vals = values('hd95_px', non_neg=True)
        s3d_vals = values('true_3d_structure_pct', pct=True)
        complete_clay = bool(
            complete_sil6
            and len(sil3_vals) == n_views
            and len(hd_vals) == n_views
            and len(s3d_vals) == n_views
        )
        sil3 = round(float(np.mean(sil3_vals)), 6) if len(sil3_vals) == n_views and n_views > 0 else None
        hd = max(hd_vals) if len(hd_vals) == n_views and n_views > 0 else None
        structure = round(float(np.mean(s3d_vals)), 6) if len(s3d_vals) == n_views and n_views > 0 else None
        weakest = min(s3d_vals) if len(s3d_vals) == n_views and n_views > 0 else None
        evidence.update(mean_sil_match_3px_pct=sil3, max_hd95_px=hd,
                        mean_geometry_fit_pct=mean('geometry_fit_pct', pct=True),
                        mean_true_3d_structure_pct=structure, min_true_3d_structure_pct=weakest)
        minor = (not flat_veto and complete_clay and sil3 is not None and hd is not None
                 and sil6 is not None and sil6 >= 92.5 and (sil6-sil3 >= 1.0 or sil3 >= 93.0) and hd <= 18.0
                 and structure is not None and weakest is not None
                 and structure >= 82.0 and weakest >= 75.0)
    else:
        core_vals = values('core_delta_e', non_neg=True)
        complete_color = bool(complete_sil6 and len(core_vals) == n_views)
        core = round(float(np.mean(core_vals)), 6) if len(core_vals) == n_views and n_views > 0 else None
        stable = bool(complete_color and core is not None and core <= 10.5)
        evidence.update(mean_core_delta_e=core, mean_delta_e=mean('mean_delta_e', non_neg=True), interior_color_stable=stable)
        minor = bool(complete_color and sil6 is not None and sil6 >= 92.0 and stable)
    evidence['minor_projection_mismatch'] = bool(minor)
    return evidence


def _box_size(box):
    if isinstance(box, dict):
        if 'size' in box:
            box = box['size']
        elif 'min' in box and 'max' in box:
            box = [box['min'], box['max']]
        elif all(a in box for a in 'xyz'):
            box = np.array([box[a] for a in 'xyz']).T
        else:
            return None
    array = np.asarray(box, dtype=float)
    if array.shape == (2, 3):
        array = array[1]-array[0]
    if array.shape == (3,) and np.isfinite(array).all():
        return array
    return None


def _metric_check(result, details, rulers, geometry_dir):
    path = Path(geometry_dir)/'scene_bounds.json' if geometry_dir else None
    if rulers is None and not (path and path.is_file()):
        return
    warnings = result['warnings']
    scene = _manifest(path, warnings) if path and path.is_file() else {}
    if rulers is not None and not isinstance(rulers, dict):
        rulers = _manifest(Path(rulers), warnings)
    rulers = rulers or {}
    outside = float(np.mean([d['hull_outside_pct'] for d in details])) if details else None
    check = result['metric_check'] = dict(hull_outside_pct=outside, reference_hull_violation=False)
    for key in ('buried_parts', 'buried_face_pct', 'flipped_normal_pct', 'total_triangles',
                'total_faces', 'quad_faces', 'tri_faces', 'ngon_faces', 'quad_pct'):
        if key in scene:
            check[key] = scene[key]
    if check.get('ngon_faces', 0) > 0:
        warnings.append(f"advisory: ngon_faces {check['ngon_faces']}. Inspect and split N-gons.")
    if check.get('buried_parts'):
        warnings.append(f"buried_parts: {check['buried_parts']}. Cut openings or remove hidden components.")
    buried = check.get('buried_face_pct', 0)
    flipped = check.get('flipped_normal_pct', 0)
    if buried >= 15:
        warnings.append(f'buried_face_pct {buried:.2f}% >= 15%: inspect geometry inside solid shells.')
    if flipped >= 5:
        warnings.append(f'flipped_normal_pct {flipped:.2f}% >= 5%: check winding and outward normals.')
    if check.get('total_triangles', 0) > 200000:
        warnings.append(f"total_triangles {check['total_triangles']} > 200000: reduce excessive subdivision.")
    if buried >= 25 or flipped >= 15:
        warnings.append('Severe buried geometry or reversed normals: score capped at 62.')
        if result.get('score') is not None:
            result['score'] = min(62., result['score'])
    if outside is not None and outside > 8.0:
        warnings.append(f'advisory: hull_outside_pct {outside:.2f}% exceeds 8%')

    target = _box_size(rulers.get('dimensions', rulers.get('bounds')))
    actual = _box_size(scene)
    if target is not None:
        check['target_dimensions'] = target.tolist()
    if actual is not None:
        check['actual_dimensions'] = actual.tolist()
    if target is not None and actual is not None and target.min() > 0 and actual.max() > 0:
        # Longest side measures global scale. Compare all three axes after removing it.
        scale = float(actual.max()/target.max())
        errors = 100*np.abs(actual/(scale*target)-1)
        check.update(scale_error_pct=round(100*abs(scale-1), 5),
                     proportion_error_pct=round(float(errors.max()), 5),
                     axis_proportion_error_pct=errors.round(5).tolist())
        offset = scene.get('bottom_center_offset')
        if offset is None and 'min' in scene:
            offset = np.asarray(scene['min']) + actual*[.5, .5, 0]
        if offset is not None:
            expected = np.zeros(3)
            bounds = rulers.get('bounds') or {}
            if all(a in bounds for a in 'xyz'):
                expected = [np.mean(bounds['x']), np.mean(bounds['y']), bounds['z'][0]]
            elif rulers.get('origin_mode') == 'center':
                expected[2] = -target[2]/2
            delta = np.asarray(offset)-expected
            check['bottom_center_offset_m'] = delta.round(7).tolist()
            if np.linalg.norm(delta) > .02*target.max():
                warnings.append('advisory: bottom_center_offset_m exceeds 2% of target size')
        for key in ('scale_error_pct', 'proportion_error_pct'):
            if check[key] > 5:
                warnings.append(f'advisory: {key} {check[key]:.2f}% exceeds 5%')

    stats = rulers.get('hull_stats') or {}
    count = stats.get('hull_obj_triangles')
    hull_size = _box_size(stats.get('hull_obj_bounds'))
    if hull_size is None:
        hull_size = target
    matches = (scene.get('object_count') == 1 and count and count > 0
               and abs(scene.get('total_triangles', 0)-count) <= .03*count
               and actual is not None and hull_size is not None and hull_size.min() > 0
               and np.all(np.abs(actual/hull_size-1) <= .02+1e-9))
    veto = bool(scene.get('has_reference_hull_object') or matches)
    result['reference_hull_veto'] = check['reference_hull_violation'] = veto
    if veto:
        reason = 'reference hull object present' if scene.get('has_reference_hull_object') else 'mesh matches reference hull triangles and bounds'
        warnings.append(f'reference_hull_veto: {reason}. Remove the reference hull before export.')
        if result['score'] is not None:
            result['score'] = min(45., result['score'])


def _repair_deltas(bounds, check, hotspots):
    if not isinstance(bounds, dict) or not (check or hotspots):
        return None
    for axis in 'xyz':
        span = bounds.get(axis)
        if (not isinstance(span, (list, tuple)) or len(span) != 2
                or not all(type(v) in (int, float) and math.isfinite(v) for v in span)
                or span[0] >= span[1]):
            return None

    world = []
    deltas = dict(world_hotspots=world)
    actual, target = check.get('actual_dimensions'), check.get('target_dimensions')
    if actual is not None and target is not None:
        deltas['axis_delta_m'] = {'d'+a: round(x-y, 7) for a, x, y in zip('xyz', actual, target)}
    offset = check.get('bottom_center_offset_m')
    if offset is not None:
        deltas['recenter_shift_m'] = [-v for v in offset]

    kinds = ('missing_geometry', 'extra_geometry', 'structure_mismatch')
    candidates = (h for h in hotspots if h['kind'] in kinds and h['view'] in CAMERAS)
    for hit in sorted(candidates, key=lambda h: (h['kind'] == 'structure_mismatch', -h['severity']))[:6]:
        intervals = {}
        for i, (sign, axis) in enumerate(CAMERAS[hit['view']]):
            lo, hi = bounds[axis]
            start, end = hit['bbox'][i::2]
            # Rows increase downwards, while the second camera axis points up.
            if (sign == '-') != bool(i):
                start, end = SIZE-end, SIZE-start
            intervals[axis] = [round(lo + (hi-lo)*p/SIZE, 7) for p in (start, end)]
        world.append(dict(view=hit['view'], kind=hit['kind'], severity=hit['severity'], world_bounds=intervals))
    return deltas


def diagnose(refs, renders, stage, out_dir, held_out=None, geometry_dir=None, view_gate=None, rulers=None,
             coverage_json=None):
    out_dir = Path(out_dir)
    refs = {k: str(p) if isinstance(p, Path) else p for k, p in refs.items()}
    renders = {k: str(p) if isinstance(p, Path) else p for k, p in renders.items()}
    advisory = []
    gate = None
    gate_base = Path(view_gate).resolve().parent if isinstance(view_gate, (str, Path)) else None

    def _resolve_gate_aligned_path(raw_aligned):
        if not isinstance(raw_aligned, str) or not raw_aligned.strip():
            return None
        p = Path(raw_aligned)
        if not p.is_absolute() and gate_base is not None:
            p = gate_base / p
        return p

    views = (refs.keys() | renders.keys()) - {held_out}
    if view_gate is not None:
        gate = view_gate if isinstance(view_gate, dict) else json.loads(
            Path(view_gate).read_text(encoding='utf-8-sig'))
        info = gate.get('views')
        if not isinstance(info, dict):
            raise ValueError('view_gate.views must be an object')
        raw_declared = gate.get('trusted_geometry_views')
        declared_candidates = (set(raw_declared) if isinstance(raw_declared, list) else set(info.keys())) & ORTHO
        declared_trusted = set()
        for v in sorted(declared_candidates):
            row = info.get(v)
            if not isinstance(row, dict):
                raise ValueError(f'Missing view record in view_gate for trusted view {v}')
            if row.get('geometry', 'trusted') != 'trusted':
                continue
            declared_trusted.add(v)
        trust_key = 'geometry'
        if stage == 'coloring':
            projected = {v for v in declared_trusted if info[v].get('projection') == 'trusted'}
            # Fall back only for a gate without trusted projections, never for missing renders.
            if projected:
                declared_trusted = projected
                trust_key = 'projection'
        for v in sorted(declared_trusted):
            ap = _resolve_gate_aligned_path(info[v].get('aligned_path'))
            if ap is None:
                raise ValueError(f'Missing aligned_path in view_gate for trusted view {v}')
            if not ap.is_file():
                raise FileNotFoundError(f'Missing aligned reference image for trusted view {v}: {ap}')
        for name, row in info.items():
            if not isinstance(row, dict):
                continue
            ap = _resolve_gate_aligned_path(row.get('aligned_path'))
            if ap is not None and ap.is_file():
                refs[name] = str(ap)
                if name != held_out and name in renders:
                    views.add(name)
        trusted = declared_trusted & views
        if info:
            advisory = sorted((views & ORTHO & renders.keys()) - trusted)
            views = trusted
    loaded_rulers = None
    if rulers is not None:
        loaded_rulers = rulers if isinstance(rulers, dict) else _manifest(Path(rulers), [])
        if gate is not None and isinstance(loaded_rulers, dict) and loaded_rulers:
            g_rev = int(gate.get('gate_revision') or 0)
            r_rev = int(loaded_rulers.get('gate_revision') or 0)
            g_hash = str(gate.get('trusted_hash') or '')
            r_hash = str(loaded_rulers.get('trusted_hash') or '')
            if (g_rev > 0 and r_rev > 0 and g_rev != r_rev) or (g_hash and r_hash and g_hash != r_hash):
                raise ValueError(f'Mismatched view_gate and rulers revision ({g_rev}/{g_hash[:8]} vs {r_rev}/{r_hash[:8]})')
    result = _diagnose(sorted(views), refs, renders, stage, out_dir, geometry_dir, coverage_json)
    if gate is not None or loaded_rulers is not None:
        aligned_hashes = {}
        if isinstance(gate, dict) and isinstance(gate.get('views'), dict):
            for v_name, v_row in sorted(gate['views'].items()):
                if not isinstance(v_row, dict):
                    continue
                ap_path = _resolve_gate_aligned_path(v_row.get('aligned_path'))
                if ap_path is not None and ap_path.is_file():
                    aligned_hashes[v_name] = hashlib.sha256(ap_path.read_bytes()).hexdigest()
        elif isinstance(loaded_rulers, dict) and isinstance(loaded_rulers.get('views'), dict):
            for v_name, v_row in sorted(loaded_rulers['views'].items()):
                if isinstance(v_row, dict) and isinstance(v_row.get('sha256'), str) and len(v_row['sha256']) == 64:
                    aligned_hashes[v_name] = v_row['sha256'].lower()
        result['gate_binding'] = dict(
            gate_revision=int((gate or {}).get('gate_revision') or (loaded_rulers or {}).get('gate_revision') or 0) or None,
            trusted_hash=str((gate or {}).get('trusted_hash') or (loaded_rulers or {}).get('trusted_hash') or '') or None,
            rulers_frame_hash=str((loaded_rulers or {}).get('frame_hash') or '') or None,
            **(dict(aligned_hashes=aligned_hashes) if aligned_hashes else {}),
        )
    evidence_views = trusted if view_gate is not None else ORTHO
    details = [d for d in result['details'] if d['view'] in evidence_views]
    result['waiver_evidence'] = _waiver_evidence(stage, details, result.get('flat_extrusion_veto'))
    _metric_check(result, details, loaded_rulers if loaded_rulers is not None else rulers, geometry_dir)
    if isinstance(loaded_rulers, dict):
        deltas = _repair_deltas(loaded_rulers.get('bounds'), result.get('metric_check', {}), result['hotspots'])
        if deltas is not None:
            result['repair_deltas'] = deltas
    if view_gate is not None:
        result['advisory_details'] = []
    if advisory:
        check = _diagnose(advisory, refs, renders, stage, out_dir / 'advisory', geometry_dir)
        result['advisory_details'] = check['details']
        result['warnings'].extend(f'advisory: {w}' for w in check['warnings'])
        for detail in check['details']:
            name = detail['view']
            row = info.get(name, {})
            detail.update(trust_status=row.get(trust_key, 'advisory'), trust_reason=row.get('reason', ''))
            result['warnings'].append(f"{name}: {detail['trust_status']} excluded ({detail['trust_reason']})")
    result.update(stage=stage, bbox_space='normalized 512x512 xyxy, top-left, exclusive end')
    if held_out:
        check = _diagnose([held_out], refs, renders, stage, out_dir / 'held_out')
        result['held_out'] = dict(check, view=held_out)
        result['warnings'].extend(f'held-out: {w}' for w in check['warnings'])
    return result


def _manifest(path, warnings):
    def unique(pairs):
        entries = {}
        for name, value in pairs:
            if name in entries and entries[name] != value:
                warnings.append(f'{path}: conflicting paths for {name}; skipped')
                value = None
            entries[name] = value
        return entries

    try:
        data = json.loads(path.read_text(encoding='utf-8-sig'), object_pairs_hook=unique)
        if not isinstance(data, dict):
            raise ValueError('expected view-to-path dictionary')
        return data
    except (OSError, ValueError) as exc:
        warnings.append(f'{path}: {exc}')
        return {}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--refs', required=True, type=Path)
    parser.add_argument('--renders', required=True, type=Path)
    parser.add_argument('--stage', required=True, choices=('clay', 'coloring', 'material'))
    parser.add_argument('--out-dir', required=True, type=Path)
    parser.add_argument('--held-out')
    parser.add_argument('--geometry-dir', type=Path)
    parser.add_argument('--coverage-json', type=Path)
    parser.add_argument('--view-gate', type=Path)
    parser.add_argument('--rulers-json', type=Path)
    args = parser.parse_args()
    warnings = []
    result = diagnose(_manifest(args.refs, warnings), _manifest(args.renders, warnings),
                      args.stage, args.out_dir, args.held_out, args.geometry_dir, args.view_gate, args.rulers_json,
                      args.coverage_json)
    result['warnings'].extend(warnings)
    args.out_dir.mkdir(parents=True, exist_ok=True)
    (args.out_dir / 'diagnostics.json').write_text(json.dumps(result, indent=2, allow_nan=False), encoding='utf-8')


if __name__ == '__main__':
    main()
