"""Stage scores plus advisory, view-local repair hints for the Blender Agent.

All boxes are [left, top, right, bottom) in the scorer's normalized 512px
view (origin top left), not in the padded source image or assembled board.
Held-out data never contributes to the main score or repair list.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import cv2
import numpy as np
from PIL import Image, ImageDraw

if __package__ in (None, ''):
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from atomic_blender_mcp.strict_structure_scorer import _load_rgba_and_gray
from atomic_blender_mcp.vector_defect_scorer import evaluate_model_stage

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


def _view_detail(view, ref, render, stage):
    a, b = [_load_rgba_and_gray(p, (SIZE, SIZE), normalize_bbox=True) for p in (ref, render)]
    ref_mask, render_mask = a[1], b[1]
    if not ref_mask.any() or not render_mask.any():
        raise ValueError('empty foreground')
    common = ref_mask & render_mask
    # Do not classify an absent limb or an anti-aliased silhouette as surface detail.
    interior = cv2.erode(common.astype(np.uint8), np.ones((11, 11), np.uint8)) > 0
    edges = [cv2.Canny(cv2.GaussianBlur(gray, (5, 5), 1), 30, 75).astype(bool) & interior
             for gray in (a[0], b[0])]
    near = [cv2.dilate(edge.astype(np.uint8), np.ones((7, 7), np.uint8)) > 0 for edge in edges]
    missing, extra = edges[0] & ~near[1], edges[1] & ~near[0]
    n_ref = int(edges[0].sum())
    local, errors, magnitudes = _local_errors(a, b, interior, missing, extra, stage)
    return {
        'view': view,
        'silhouette_iou_pct': round(100 * int(common.sum()) / int((ref_mask | render_mask).sum()), 2),
        'silhouette_bbox': _worst_box(ref_mask ^ render_mask),
        'reference_edge_px': n_ref,
        'missing_edge_px': int(missing.sum()),
        'extra_edge_px': int(extra.sum()),
        'missing_edge_pct': round(100 * int(missing.sum()) / n_ref, 2) if n_ref else None,
        'worst_bbox': _worst_box(missing),
        'extra_edge_bbox': _worst_box(extra),
        'local_metrics': local,
    }, cv2.boundingRect(ref_mask.astype(np.uint8))[2:], list(_peaks(view, errors, magnitudes)), (a[2], b[2], errors)


def _diagnose(views, refs, renders, stage, out_dir):
    details, warnings, extents = [], [], {}
    candidates, images = [], {}
    result = {'score': None, 'details': details, 'warnings': warnings, 'hotspots': [], 'local_board_path': None}
    for view in views:
        ref, render = refs.get(view), renders.get(view)
        if not all(isinstance(p, str) and p and Path(p).is_file() for p in (ref, render)):
            warnings.append(f'{view}: missing reference or render; skipped')
            continue
        try:
            detail, extents[view], peaks, images[view] = _view_detail(view, ref, render, stage)
            candidates.extend(peaks)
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
                                     {v: renders[v] for v in extents}, str(out_dir), eval_size=SIZE)
        if not audit.get('ok'):
            warnings.append(audit.get('error', 'Stage scoring unavailable'))
            return result
        result.update(score=audit['score'], metrics=audit['metrics'], board_path=audit['board_path'])
        report = json.loads(Path(audit['json_path']).read_text(encoding='utf-8'))
        for detail in details:
            detail['metrics'] = report['views'][detail['view']]['scores']
    except Exception as exc:
        warnings.append(f'Stage audit incomplete: {exc}')
    return result


def diagnose(refs, renders, stage, out_dir, held_out=None):
    out_dir = Path(out_dir)
    views = sorted((refs.keys() | renders.keys()) - {held_out})
    result = _diagnose(views, refs, renders, stage, out_dir)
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
    args = parser.parse_args()
    warnings = []
    result = diagnose(_manifest(args.refs, warnings), _manifest(args.renders, warnings),
                      args.stage, args.out_dir, args.held_out)
    result['warnings'].extend(warnings)
    args.out_dir.mkdir(parents=True, exist_ok=True)
    (args.out_dir / 'diagnostics.json').write_text(json.dumps(result, indent=2, allow_nan=False), encoding='utf-8')


if __name__ == '__main__':
    main()
