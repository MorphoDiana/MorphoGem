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


def _view_detail(view, ref, render):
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
    }, cv2.boundingRect(ref_mask.astype(np.uint8))[2:]


def _diagnose(views, refs, renders, stage, out_dir):
    details, warnings, extents = [], [], {}
    result = {'score': None, 'details': details, 'warnings': warnings}
    for view in views:
        ref, render = refs.get(view), renders.get(view)
        if not all(isinstance(p, str) and p and Path(p).is_file() for p in (ref, render)):
            warnings.append(f'{view}: missing reference or render; skipped')
            continue
        try:
            detail, extents[view] = _view_detail(view, ref, render)
        except Exception as exc:  # Isolate image decoder failures to this pair.
            warnings.append(f'{view}: {exc}; skipped')
            continue
        details.append(detail)
    if not details:
        warnings.append('No usable view pairs')
        return result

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
