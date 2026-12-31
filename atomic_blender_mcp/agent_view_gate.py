'''Preflight orthographic drawings against a common Z-up visual hull.'''
import argparse
import hashlib
import itertools
import json
import os
from pathlib import Path
import sys
import uuid

import cv2
import numpy as np
from PIL import Image, ImageDraw

if not __package__:
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from atomic_blender_mcp.strict_structure_scorer import _read_rgba_mask, _detect_unpunched_white_pockets
from scripts.align_views import remove_white_background_and_pockets

FRONT = ('front', 'back')
SIDE = ('left', 'right', 'side')
PLAN = ('top', 'bottom')
GROUPS = (FRONT, SIDE, PLAN)
ORTHO = FRONT + SIDE + PLAN
PRIMARY = ('front', 'left', 'top')
ALGO_VERSION = 2


def _prepare(path, dest):
    rgba, mask, _ = _read_rgba_mask(str(path))
    _, white = _detect_unpunched_white_pockets(rgba)
    # A studio backdrop can match an enclosed white core exactly. Reuse
    # the aligner's dark-rim test before clearing that core's AA fringe.
    if white:
        rgba = np.array(remove_white_background_and_pockets(Image.fromarray(rgba)))
    mask &= rgba[..., 3] > 28
    if not mask.any():
        raise ValueError('empty foreground')
    rgba[~mask] = 0
    Image.fromarray(rgba).save(dest)
    x, y, w, h = cv2.boundingRect(mask.astype(np.uint8))
    meta = dict(aligned_path=str(dest), fg_bbox=[x, y, x+w, y+h], width=mask.shape[1],
                height=mask.shape[0], aspect=w/h, unpunched_white_px=white,
                geometry='trusted', projection='trusted', reason='', explained_pct=None)
    return meta, rgba[y:y+h, x:x+w]


def _canonical(view, mask):
    # Voxel array axes are (-Z, +Y, +X), all starting at index zero.
    if view in ('back', 'right', 'side'):
        return mask[:, ::-1]
    return mask[::-1] if view == 'top' else mask


def _ratio(mask):
    return mask.shape[1] / mask.shape[0]


def _closure(masks):
    f, s, t = [next((v for v in group if v in masks), None) for group in GROUPS]
    if not (f and s and t):
        return None
    return 100 * abs(_ratio(masks[t]) * _ratio(masks[s]) / _ratio(masks[f]) - 1)


def _hull(masks):
    if not masks:
        return {}
    x, y, plan = [next((_ratio(masks[v]) for v in group if v in masks), None) for group in GROUPS]
    if plan:
        x = x or (y or 1) * plan
        y = y or x / plan
    dims = np.array([1., y or 1., x or 1.])
    shape = np.maximum(1, np.rint(224 * dims / dims.max()).astype(int))
    hull = np.ones(shape, bool)
    planes = {}
    for name, mask in masks.items():
        axis = 1 if name in FRONT else 2 if name in SIDE else 0
        size = tuple(np.delete(shape, axis)[::-1])
        plane = cv2.resize(_canonical(name, mask).astype(np.float32), size, interpolation=cv2.INTER_AREA) > 0
        slack = cv2.dilate(plane.astype(np.uint8), cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5)))
        hull &= np.expand_dims(slack.astype(bool), axis)
        planes[name] = (axis, plane)
    projected = {ax: hull.any(axis=ax) for ax in {a for a, _ in planes.values()}}
    return {v: round(100 * int((plane & projected[ax]).sum()) / max(1, int(plane.sum())), 2)
            for v, (ax, plane) in planes.items()}


def _iou(a, b):
    return float((a & b).sum() / max(1, (a | b).sum()))


def _features(crop):
    arr = cv2.resize(crop, (192, 192), interpolation=cv2.INTER_AREA)
    rgb = arr[..., :3]
    mask = arr[..., 3] > 128
    inside = cv2.erode(mask.astype(np.uint8), np.ones((9, 9), np.uint8),
                       borderType=cv2.BORDER_CONSTANT, borderValue=0).astype(bool)
    gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)
    edges = (cv2.Canny(cv2.GaussianBlur(gray, (3, 3), .8), 35, 95) > 0) & inside
    chroma = (np.ptp(rgb, axis=2) >= 75) & (rgb.max(2) >= 155) & inside
    return mask, inside, rgb, edges, chroma


def _compare(a, b, axis):
    _, inner, rgb, edge, color = a
    _, other, rgb2, edge2, color2 = b if axis is None else [np.flip(c, axis) for c in b]
    common = inner & other
    if common.sum() < 64:
        return 0., 0., 0., 255.
    u, v = rgb[common].astype(float), rgb2[common].astype(float)
    delta = float(np.abs(u-v).mean())
    u -= u.mean(0)
    v -= v.mean(0)
    denom = np.sqrt((u*u).sum() * (v*v).sum())
    corr = float((u*v).sum()/denom) if denom > len(u)*3 else 0.
    e, f = edge & common, edge2 & common
    near = lambda m: cv2.dilate(m.astype(np.uint8), np.ones((3, 3), np.uint8)) > 0
    count = int(e.sum()+f.sum())
    f1 = float(((e & near(f)).sum() + (f & near(e)).sum()) / count) if count >= 32 else 0.
    return corr, f1, _iou(color & common, color2 & common), delta


def _asymmetry(features, axis, *, min_color_delta=0):
    mask, _, rgb, edges, color = features
    if min_color_delta:
        # Slight shading can put the two sides of one continuous surface
        # on opposite sides of the binary chroma cutoff. Require a visible
        # difference between mirrored pixels before counting a color bias.
        signed = rgb.astype(np.int16)
        delta = np.abs(signed - np.flip(signed, axis)).mean(axis=2)
        color = color & (delta >= min_color_delta)
    widths = mask.mean(1-axis)
    diff = float(np.abs(widths-widths[::-1]).mean())
    def bias(m):
        profile = m.mean(1-axis)
        return float(profile[:96].mean()-profile[96:].mean())
    solid = float(widths[-38:].mean())
    base = max(0, solid - float(widths[:38].mean()))
    return max(diff, .6*base, min(1., 2*abs(bias(color))), min(1., 4*abs(bias(edges))))


def _demote(gate, name, reason, status='rejected', repair=False):
    info = gate['views'][name]
    info.update(geometry=status, projection='rejected', reason=reason)
    message = f'{name}: {reason}'
    if message not in gate['warnings']:
        gate['warnings'].append(message)
    if repair and name not in gate['repair_views']:
        gate['repair_views'].append(name)


def _occlusion(gate, features):
    elevations = [features[v] for v in FRONT+SIDE if v in features]
    asym = max((_asymmetry(f, 0) for f in elevations), default=0.)
    gate['elev_tb_asym'] = round(asym, 4)
    if 'bottom' in features:
        bottom = features['bottom']
        upper_color = any(c[:96].mean() > max(.012, 3*c[96:].mean()) for *_, c in elevations)
        if 'top' in features:
            corr, f1, chroma, _ = _compare(features['top'], bottom, 0)
            gate.update(tb_interior_corr=round(corr, 4), tb_edge_f1=round(f1, 4),
                        tb_chroma_iou=round(chroma, 4))
            clone = corr >= .50 or f1 >= .45 or (upper_color and chroma >= .45 and bottom[4].mean() > .01)
            if asym >= .14 and clone:
                _demote(gate, 'bottom', 'bottom_occlusion_inversion')
        else:
            solid = any(f[0][-38:].mean() > .72 for f in elevations)
            upper_edges = any(e[:96].mean() > max(.025, 2*e[96:].mean()) for _, _, _, e, _ in elevations)
            if solid and ((upper_color and bottom[4].mean() > .025) or
                          (upper_edges and bottom[3].mean() > .035)):
                _demote(gate, 'bottom', 'bottom_occlusion_inversion', 'advisory')
    if 'front' in features and 'back' in features:
        # Use the same color tolerance for evidence of a distinct rear
        # surface and for deciding whether the front and back look alike.
        clone_delta = 9
        asym = max((_asymmetry(features[v], int(v in SIDE), min_color_delta=clone_delta) for v in SIDE+('top',)
                    if v in features), default=0.)
        corr, _, _, delta = _compare(features['front'], features['back'], 1)
        gate.update(elev_fb_asym=round(asym, 4), fb_interior_corr=round(corr, 4))
        if asym >= .14 and corr > .82 and delta < clone_delta:
            _demote(gate, 'back', 'back_janus_clone', 'advisory')


def _vertical_edges(features):
    _, inside, rgb, _, _ = features
    gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)
    dx = np.abs(cv2.Sobel(gray, cv2.CV_32F, 1, 0))
    dy = np.abs(cv2.Sobel(gray, cv2.CV_32F, 0, 1))
    return inside & (dx > 60) & (dx > 1.5 * dy)


def _profile_corr(a, b):
    # Allow a pixel of lateral drift, retaining the layout of individual strips.
    a, b = (np.convolve(x, [.25, .5, .25], 'same') for x in (a, b))
    a -= a.mean()
    b -= b.mean()
    scale = np.linalg.norm(a) * np.linalg.norm(b)
    return float(a @ b / scale) if scale > 1e-6 else 0.


def _narrow_facade(front, top):
    # Compare the middle/lower wall to the near lip. Repeated roof ribs
    # visible farther back are not independent evidence of a tilted camera.
    wall, roof = _vertical_edges(front), _vertical_edges(top)
    if wall[48:].sum() < 64:
        return False
    far_edges, far_color = roof[:144].mean(0), top[4][:144].mean(0)
    for start in range(144, 181, 2):
        rows = start + np.arange(48, 192) * (192-start) // 192
        common = front[1][48:] & top[1][rows]
        edges = wall[48:] & common
        near = roof[rows] & common
        if edges.sum() < 64 or near.sum() < 64:
            continue
        profile = edges.mean(0)
        edge_corr = _profile_corr(profile, near.mean(0))
        if edge_corr < .5:
            continue
        color = front[4][48:] & common
        color_corr = _profile_corr(color.mean(0), (top[4][rows] & common).mean(0))
        unique_edges = edge_corr >= .82 and edge_corr > _profile_corr(profile, far_edges) + .2
        unique_color = color_corr >= .8 and color_corr > _profile_corr(color.mean(0), far_color) + .2
        if not (unique_edges or unique_color):
            continue
        aligned = cv2.dilate(near.astype(np.uint8), np.ones((1, 3), np.uint8))
        if aligned[edges].mean() < .55:
            continue
        # Check actual feature colors, so a large neutral background cannot
        # hide unrelated stripes with similar spacing.
        detail = edges | color
        delta = cv2.absdiff(front[2][48:], top[2][rows])[detail].mean()
        if delta < 32:
            return True
    return False


def _oblique_top(front, top, excess_depth):
    # A tilted camera compresses the facade into the near end of the plan.
    # Compare internal details at several foreshortenings, ignoring silhouettes.
    # A full-strip match (2) outranks a partial edge match (1) in the reverse
    # direction: the elevation itself may be showing the plan from above.
    if front[3].sum() < 64 or top[3][96:].sum() < 64:
        return int(_narrow_facade(front, top))
    # Foreshortening can move a single horizontal seam to any matching
    # row. With no excess depth, a level two-tone wall carries no other
    # landmark to establish tilt. Still check for a narrow detailed lip.
    rows, cols = np.nonzero(front[3])
    if (not excess_depth and np.ptp(rows) <= 3 and np.ptp(cols) >= 144
            and _vertical_edges(front).sum() < 64):
        return int(_narrow_facade(front, top))
    for start in range(48, 129, 8):
        rows = np.linspace(start, 191, 192).round().astype(int)
        strip = [channel[rows] for channel in top]
        if (front[1] & strip[1]).mean() < .12:
            continue
        corr, edges, chroma, delta = _compare(front, strip, None)
        if corr >= .70 and edges >= .50 and (delta < 24 or chroma >= .45):
            return 2
        # Weaker texture matches need independent evidence of excess depth
        # on a tall part, where height leaks substantially into the plan.
        if excess_depth and corr >= .25 and edges >= .60 and delta < 40:
            return 1
    return int(_narrow_facade(front, top))


def _check_tilt(gate, features, name, plan, turns, excess_depth=False):
    # Rotate the plan into the elevation's horizontal frame. On the underside
    # the near edge is at the top, so invert both Y axes for the strip test.
    def flip_y(channels):
        return [c[::-1] for c in channels]
    wall = features[name]
    roof = [np.rot90(c, turns if plan == 'top' else -turns) for c in features[plan]]
    if plan == 'bottom':
        wall, roof = flip_y(wall), flip_y(roof)
    oblique = _oblique_top(wall, roof, excess_depth)
    tilted = _oblique_top(flip_y(roof), flip_y(wall), False)
    if tilted > oblique:
        _demote(gate, name, 'elevation_looks_down' if plan == 'top' else 'elevation_looks_up', repair=True)
    elif oblique:
        _demote(gate, plan, plan+'_oblique_perspective', repair=True)


def _levels_z_pct(features):
    # Strong, long interior horizontal edges are landmarks for the visual
    # reviewer. They need not be visible from the opposite side of a solid.
    _, inside, rgb, edges, _ = features
    gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)
    dx = np.abs(cv2.Sobel(gray, cv2.CV_32F, 1, 0))
    dy = np.abs(cv2.Sobel(gray, cv2.CV_32F, 0, 1))
    horizontal = inside & edges & (dy > 2*dx)
    strength = np.convolve(horizontal.mean(1), np.ones(3), 'same')
    rows = []
    for y in np.argsort(-strength):
        if strength[y] < .15 or len(rows) == 6:
            break
        if all(abs(y-other) > 5 for other in rows):
            rows.append(int(y))
    return sorted(round(100*(1-(y+.5)/len(strength)), 1) for y in rows)


def _ambiguous_plan_orientation(gate, masks, features, groups):
    # A nearly square plan can improve closure by a quarter-turn simply by
    # swapping two slightly different spans. In that case use the independent
    # set review to check the entrance, mounts and other internal landmarks.
    views = gate['views']
    required = FRONT + ('left', 'right', 'top')
    if not gate.get('whole_views') or not all(v in masks for v in required):
        return False
    if any(views[v]['geometry'] != 'trusted' for v in masks):
        return False

    def spread(a, b):
        return max(a / b, b / a)

    ratios = {v: views[v]['aspect'] for v in masks}
    top = ratios['top']
    inferred = ratios['front'] / ratios['left']
    if spread(top, inferred) <= 1.10:
        return False
    if max(spread(top, 1), spread(inferred, 1)) > 1.10:
        return False
    for a, b in (FRONT, ('left', 'right'), PLAN):
        if b in masks and spread(ratios[a], ratios[b]) > 1.05:
            return False
    for front, side, plan in itertools.product(*groups):
        if spread(ratios[front] / ratios[side], ratios[plan]) > 1.16:
            return False

    # Use all opposite views at once, not just the best-fitting triad. A
    # directional footprint or a poorly supported projection is still a veto.
    plan = features['top'][0]
    return (_iou(plan, np.rot90(plan)) >= .85 and min(_hull(masks).values()) >= 97)


def _plan_rotation_reason(gate, features, core, weakest=None):
    # A span swap can fix the ratio while turning a correctly placed entrance
    # sideways. For an over-limit near-square plan, keep the veto but request
    # the measured width/depth correction unless a turn also improves the hull.
    views = gate['views']
    if not gate.get('whole_views') or not all(v in views for v in PRIMARY):
        return 'top_orientation_wrong'
    front, left, top = (views[v]['aspect'] for v in PRIMARY)
    target = front / left
    if (max(top / target, target / top) <= 1.12 or
            max(top, 1/top, target, 1/target) > 1.16):
        return 'top_orientation_wrong'
    plan = features['top'][0]
    if _iou(plan, np.rot90(plan)) < .85:
        return 'top_orientation_wrong'
    if weakest is None:
        weakest = min(_hull(core).values())
    if weakest < 100:
        for turns in (1, -1):
            trial = dict(core, top=np.rot90(core['top'], turns))
            if min(_hull(trial).values()) > weakest:
                return 'top_orientation_wrong'
    return 'orthographic_closure_conflict'


def _check_geometry(gate, masks, features):
    views = gate['views']
    groups = [[v for v in group if v in masks and views[v]['geometry'] == 'trusted']
              for group in GROUPS]
    candidates = []
    for names in itertools.product(*(g or [None] for g in groups)):
        core = {v: masks[v] for v in names if v}
        explained = _hull(core)
        error = _closure(core)
        if error is not None:
            error = round(error, 8)  # Avoid crossing exact percentage boundaries on float noise.
        weakest = min(explained.values(), default=0.)
        # Keep input priority on near-ties, otherwise use cross-axis evidence.
        cost = max(0, (error or 0)-3) + 2*max(0, 97-weakest)
        candidates.append((cost, core, explained, error))
    _, core, explained, error = min(candidates, key=lambda row: row[0])
    gate['closure_error_pct'] = round(error, 2) if error is not None else None
    for v, pct in explained.items():
        views[v]['explained_pct'] = pct
    weakest = min(explained.values(), default=0.)
    side = next((v for v in SIDE if v in core), None)
    if 'left' in masks:
        for other in ('right', 'side'):
            if other not in masks:
                continue
            l, r = features['left'][0], features[other][0]
            if _iou(l, r) > _iou(l, r[:, ::-1]) + .08:
                suspect = other if side == 'left' else 'left'
                _demote(gate, suspect, 'side_orientation_suspect')

    # Without an independent opposite camera, reversing the side and
    # reversing the plan can be indistinguishable under a hull projection.
    if side and weakest < 92 and len(groups[1]) == 1:
        flipped = dict(core, **{side: core[side][:, ::-1]})
        gain = min(_hull(flipped).values()) - weakest
        if gain >= 4:
            _demote(gate, side, 'side_orientation_suspect', repair=True)
    review_plan = _ambiguous_plan_orientation(gate, masks, features, groups)
    if review_plan:
        gate['plan_orientation_review'] = True
        gate['warnings'].append('top: near-square footprint, verify front direction against visible landmarks')
    elif 'top' in core and error is not None:
        top = core['top']
        for alt in (top[::-1], np.rot90(top), np.rot90(top, -1)):
            trial = dict(core, top=alt)
            gain = min(_hull(trial).values()) - weakest
            improvement = error - _closure(trial)
            if (gain >= 10 and improvement >= -3) or (improvement >= 10 and _closure(trial) <= 10
                                                       and gain >= -2):
                reason = ('top_orientation_wrong' if gain > 0 else
                          _plan_rotation_reason(gate, features, core, weakest))
                _demote(gate, 'top', reason, repair=True)
                break

    if 'front' in core and 'top' in core and views['top']['geometry'] == 'trusted':
        excess_depth = (error is not None and error > 16 and _ratio(core[side]) < 1
                        and _ratio(core['top']) * _ratio(core[side]) < _ratio(core['front']))
        if gate.get('whole_views'):
            _check_tilt(gate, features, 'front', 'top', 0, excess_depth)
        elif _oblique_top(features['front'], features['top'], excess_depth):
            _demote(gate, 'top', 'top_oblique_perspective', 'rejected', repair=True)

    if side in gate['repair_views'] and 'top' in gate['repair_views']:
        gate['warnings'].append('Ambiguous front/back orientation: verify side and top together')
    if error is not None and 8 < error <= 12:
        gate['warnings'].append(f'orthographic_closure_deviation: {error:.2f}%')
    if error is not None and error > 12 and not gate['repair_views'] and not review_plan:
        plan = 'top' if 'top' in core else 'bottom'
        _demote(gate, plan, 'orthographic_closure_conflict',
                'rejected' if error > 16 else 'advisory', repair=plan == 'top')
    elif weakest < 88 and not gate['repair_views'] and core:
        # Find which constraint most improves the remaining projections when omitted.
        def leave_out(name):
            rest = {v: m for v, m in core.items() if v != name}
            return min(_hull(rest).values(), default=0.), -explained[name]
        suspect = max(reversed(core), key=leave_out)
        if leave_out(suspect)[0] > weakest + 4:
            _demote(gate, suspect, 'visual_hull_conflict', 'advisory',
                    repair=suspect not in ('back', 'bottom'))

    for group in GROUPS:
        anchor = next((v for v in group if v in core), None)
        for v in group:
            if not anchor or v == anchor or v not in masks:
                continue
            trial = {k: m for k, m in core.items() if k != anchor}
            trial[v] = masks[v]
            trial_error = _closure(trial) or 0
            support = _hull(dict(core, **{v: masks[v]}))
            views[v]['explained_pct'] = support[v]
            if views[v]['geometry'] != 'trusted':
                continue
            ratio = _ratio(masks[v]) / _ratio(core[anchor])
            deviation = 100 * (max(ratio, 1/ratio)-1)
            conflict = max(deviation, trial_error if trial_error > (error or 0)+3 else 0)
            if v == 'top' and trial_error > 10 and 'bottom' in core and not review_plan:
                # A valid bottom can win the combination search even though
                # the primary plan still needs correction.
                rotated = dict(trial, top=np.rot90(masks[v]))
                rotated_error = _closure(rotated)
                if rotated_error is not None and rotated_error <= 10 and trial_error - rotated_error >= 10:
                    _demote(gate, v, _plan_rotation_reason(gate, features, trial), repair=True)
                    continue
            if conflict > 20 or support[v] < 88 or min(support.values()) < min(88, weakest):
                reason = 'aspect_conflict' if conflict > 20 else 'visual_hull_conflict'
                _demote(gate, v, reason, 'rejected' if conflict > 28 else 'advisory',
                        repair=v == 'front' and (conflict > 24 or support[v] < 88))
    for v in masks:
        if views[v]['explained_pct'] is None:
            views[v]['explained_pct'] = _hull(dict(core, **{v: masks[v]}))[v]
    trusted = {v: m for v, m in masks.items() if views[v]['geometry'] == 'trusted'}
    fit = _hull(trusted)
    for v, pct in fit.items():
        views[v]['explained_pct'] = pct
    ceiling = float(np.mean(list(fit.values()))) if fit else 0.
    if gate['repair_views']:
        ceiling = min(ceiling, weakest)
    deviation = min(100, error or 0)
    penalty = .3*deviation + .7*max(0., deviation-12)
    gate['geometry_ceiling'] = round(max(0., ceiling - penalty), 2)
    return core


def _axis_checks(views):
    # Independent image zoom cancels out of these ratios. Constrain plan width
    # given the side depth, then depth given front width, in units of height.
    ratios = {v: row['aspect'] for v, row in views.items()}
    checks = {}

    def measure(key, expected, actual):
        checks[key] = dict(expected=round(expected, 5), actual=round(actual, 5),
                           deviation_pct=round(100*(actual/expected-1), 4))

    for a, b in (FRONT, ('left', 'right'), PLAN):
        if a in ratios and b in ratios:
            measure(a+'_'+b, ratios[a], ratios[b])
    if all(v in ratios for v in PRIMARY):
        x, y, plan = (ratios[v] for v in PRIMARY)
        measure('front_top', x, plan*y)
        measure('left_top', y, x/plan)
    return checks


def _closure_verified(gate):
    checks = gate['axis_checks']
    tolerance = 16 if gate.get('plan_orientation_review') else 12
    return (all(v in gate['views'] and gate['views'][v]['geometry'] == 'trusted' for v in PRIMARY)
            and all(abs(checks[k]['deviation_pct']) <= tolerance for k in ('front_top', 'left_top')))


def _supported_pair(gate, a, b):
    # A pair can straddle the independently measured ratio. Only defer this
    # borderline case to set review if BOTH estimates are within 7% of it.
    # A 15% spread, a one-sided outlier or a rejected axis still needs repair.
    views = gate['views']
    if not _closure_verified(gate) or views[b]['geometry'] != 'trusted':
        return False
    x, y, plan = (views[k]['aspect'] for k in PRIMARY)
    expected = {'front': y * plan, 'left': x / plan, 'top': x / y}[a]
    low, high = sorted((views[a]['aspect'], views[b]['aspect']))
    if low < expected < high and max(expected / low, high / expected) <= 1.07:
        gate['axis_checks'][a+'_'+b]['cross_axis_aspect'] = round(expected, 5)
        return True
    return False


def _whole_geometry(gate, refs, features, core):
    # A valid alternate camera can make the best hull score excellent even
    # when one of the actual generation anchors is wrong. Check both members
    # of every supplied pair and report the primary triad's own closure.
    views = gate['views']
    checks = gate['axis_checks']
    notes = gate['repair_notes'] = {}
    gate['levels_z_pct'] = {v: _levels_z_pct(features[v]) for v in FRONT+SIDE if v in features}
    gate['closure_error_pct'] = (round(abs(checks['front_top']['deviation_pct']), 2)
                                 if 'front_top' in checks else None)
    for a, b, ratio, flip in [('front', 'back', 'width/height', 1),
                              ('left', 'right', 'depth/height', 1),
                              ('top', 'bottom', 'width/depth', 0)]:
        if a not in features or b not in features:
            continue
        anchor, suspect = (b, a) if b in core else (a, b)
        if views[anchor]['geometry'] != 'trusted':
            anchor, suspect = suspect, anchor
        source, target = views[anchor]['aspect'], views[suspect]['aspect']
        if round(100*(max(source/target, target/source)-1), 6) > 12 and not _supported_pair(gate, a, b):
            notes[suspect] = (f'{suspect}: change foreground {ratio} from {target:.3f} to '
                              f'{source:.3f} to match {anchor}. Keep the camera orthographic.')
            if views[suspect]['geometry'] == 'trusted':
                _demote(gate, suspect, 'aspect_conflict')
        first, second = features[a][0], features[b][0]
        if (views[suspect]['geometry'] == 'trusted'
                and _iou(first, second) > _iou(first, np.flip(second, flip)) + .08):
            _demote(gate, suspect, 'opposite_orientation_suspect')

    if all(v in features for v in PRIMARY):
        if all(views[v]['geometry'] == 'trusted' for v in PRIMARY) and not _closure_verified(gate):
            _demote(gate, 'top', 'orthographic_closure_conflict')
        if views['top']['reason'] == 'orthographic_closure_conflict':
            ratio = views['front']['aspect']/views['left']['aspect']
            notes['top'] = (f"top: change foreground width/depth from {views['top']['aspect']:.3f} "
                            f"to {ratio:.3f}. Match front width X and left depth Y, front at bottom.")

    for plan in PLAN:
        for v, turns in [('front', 0), ('left', -1), ('right', 1), ('back', 2)]:
            if plan not in features or views[plan]['geometry'] != 'trusted':
                break
            if plan == 'top' and v == 'front' and plan in core and v in core:
                continue
            if v in features and views[v]['geometry'] == 'trusted':
                _check_tilt(gate, features, v, plan, turns)

    fixes = {
        'top_orientation_wrong': 'Look straight down from +Z. Put front (-Y) at bottom and +X at right.',
        'top_oblique_perspective': 'Look straight down from +Z. Remove vertical facade details from the near edge.',
        'bottom_oblique_perspective': 'Look straight up from -Z. Remove vertical facade details from the near edge.',
        'elevation_looks_down': 'Remove visible upper horizontal surfaces. Use zero downward tilt.',
        'elevation_looks_up': 'Remove visible undersides. Use zero upward tilt.',
        'back_janus_clone': 'Show the rear surfaces. Hide front details occluded by the body.',
        'bottom_occlusion_inversion': 'Show the underside. Hide all occluded upper features.',
        'visual_hull_conflict': 'Match the silhouette and mounting heights to the other projections.',
        'missing': 'Provide the missing orthographic projection with an isolated, visible subject.',
    }
    direction = {'left': 'front at left', 'right': 'front at right', 'back': '+X at left',
                 'front': '+X at right', 'top': 'front at bottom', 'bottom': 'front at top'}
    for v in dict.fromkeys((*PRIMARY, *(v for v in ORTHO if v in refs))):
        if v in views and views[v]['geometry'] == 'trusted':
            continue
        if v not in gate['repair_views']:
            gate['repair_views'].append(v)
        reason = views[v]['reason'] if v in views else 'missing'
        fix = fixes.get(reason, f"Restore the correct camera with {direction.get(v, 'front at right')}.")
        notes.setdefault(v, f'{v}: {fix}')


def _trusted_hash(gate):
    rows = []
    for name, info in sorted(gate['views'].items()):
        path = Path(info.get('aligned_path') or '')
        digest = hashlib.sha256(path.read_bytes()).hexdigest() if path.is_file() else None
        rows.append((name, info['geometry'], info['projection'], digest))
    return hashlib.sha256(json.dumps(rows, separators=(',', ':'), allow_nan=False).encode()).hexdigest()


def _atomic_write_text(path: Path, content: str):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f'.tmp-{os.getpid()}-{uuid.uuid4().hex[:8]}-{path.name}')
    try:
        with tmp.open('w', encoding='utf8') as handle:
            handle.write(content)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp, path)
    finally:
        if tmp.exists():
            try:
                tmp.unlink()
            except OSError:
                pass


def _atomic_save_image(board: Image.Image, target_path: str | Path):
    dest = Path(target_path)
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_name(f'.tmp-{os.getpid()}-{uuid.uuid4().hex[:8]}-{dest.name}')
    try:
        board.save(tmp, format='PNG')
        os.replace(tmp, dest)
    finally:
        if tmp.exists():
            try:
                tmp.unlink()
            except OSError:
                pass


def _save(path, gate):
    target_path = Path(path)
    if 'gate_revision' in gate:
        in_rev = gate['gate_revision']
        if isinstance(in_rev, bool) or not isinstance(in_rev, int) or in_rev < 0:
            raise ValueError(f'Invalid incoming gate_revision: {in_rev!r}')
        prev_rev = in_rev
    else:
        prev_rev = 0
    try:
        raw_prev = target_path.read_text(encoding='utf-8-sig')
    except FileNotFoundError:
        raw_prev = None
    if raw_prev is not None:
        disk_prev = json.loads(raw_prev)
        if not isinstance(disk_prev, dict):
            raise ValueError(f'Existing view_gate.json must be a JSON object: {target_path}')
        if 'gate_revision' in disk_prev:
            disk_rev = disk_prev['gate_revision']
            if isinstance(disk_rev, bool) or not isinstance(disk_rev, int) or disk_rev < 1:
                raise ValueError(f'Invalid gate_revision in existing view_gate.json: {disk_rev!r}')
            prev_rev = max(prev_rev, disk_rev)
    gate['algo_version'] = ALGO_VERSION
    gate['gate_revision'] = prev_rev + 1
    gate['trusted_hash'] = _trusted_hash(gate)
    for mode in ('geometry', 'projection'):
        gate[f'trusted_{mode}_views'] = [v for v, info in gate['views'].items() if info[mode] == 'trusted']
    gate['needs_view_repair'] = bool(gate['repair_views'])
    _atomic_write_text(target_path, json.dumps(gate, indent=2, allow_nan=False))
    return gate


def _board(gate):
    board = Image.new('RGB', (900, 56 + 255 * max(1, (len(gate['views'])+2)//3)), '#15202d')
    draw = ImageDraw.Draw(board)
    error = gate['closure_error_pct']
    closure = 'unverified' if error is None else f'{error}%'
    if error is not None and not gate.get('closure_verified'):
        closure += ' (primary axes unverified)'
    draw.text((14, 14), f"ORTHOGRAPHIC CHECK    Closure error {closure}    "
              f"Hull ceiling {gate['geometry_ceiling']}%    Internal structure needs visual review", fill='white')
    for i, (v, info) in enumerate(gate['views'].items()):
        x, y = 300*(i%3)+12, 56+255*(i//3)
        with Image.open(info['aligned_path']) as im:
            tile = im.crop(info['fg_bbox'])
            tile.thumbnail((266, 178))
            board.paste(tile, (x+134-tile.width//2, y+89-tile.height//2), tile)
        color = {'trusted': '#83e8bc', 'held_out': '#8abde9', 'advisory': '#ffd885',
                 'rejected': '#ff8484'}[info['geometry']]
        draw.text((x, y+185), f"{v.upper()}   {info['geometry']}   Hull {info['explained_pct']}%", fill=color)
        draw.text((x, y+205), info['reason'][:43].encode('ascii', 'replace').decode(), fill=color)
    _atomic_save_image(board, gate['board_path'])


def evaluate_view_gate(refs: dict[str, str], out_dir: str | Path, design_path: str | None = None,
                       part_id: str = 'part', *, whole_views: bool = False) -> dict:
    out = Path(out_dir).resolve()
    aligned = out / 'aligned_refs'
    aligned.mkdir(parents=True, exist_ok=True)
    gate = dict(schema_version=1, algo_version=ALGO_VERSION, part_id=part_id, views={}, repair_views=[], warnings=[],
                board_path=str(out / 'view_gate_board.png'))
    if whole_views:
        gate['whole_views'] = True
    masks, features = {}, {}
    for name in ORTHO + ('iso',):
        path = refs.get(name) or (design_path if name == 'iso' else None)
        if not path:
            continue
        try:
            info, crop = _prepare(path, aligned / f'ref_{name}.png')
        except (OSError, ValueError) as exc:
            gate['warnings'].append(f'{name}: {exc}')
            continue
        gate['views'][name] = info
        if name == 'iso':
            info.update(geometry='held_out', projection='rejected', reason='observation_only')
        else:
            features[name] = _features(crop)
            masks[name] = crop[..., 3] > 28
    _occlusion(gate, features)
    core = _check_geometry(gate, masks, features)
    gate['axis_checks'] = _axis_checks(gate['views'])
    if whole_views:
        _whole_geometry(gate, refs, features, core)
    gate['closure_verified'] = _closure_verified(gate)
    _board(gate)
    return _save(out / 'view_gate.json', gate)


def apply_audit_demotions(gate_json_path: str | Path, rejected_views: list[dict]) -> dict:
    path = Path(gate_json_path)
    gate = json.loads(path.read_text(encoding='utf-8-sig'))
    previous = json.dumps(gate, allow_nan=False)
    remaining = {v for v, row in gate.get('views', {}).items() if v != 'iso' and row.get('geometry') == 'trusted'}
    for item in rejected_views:
        v = item['view']
        if v in gate['views'] and v != 'iso':
            if v in remaining:
                if len(remaining) <= 1:
                    continue
                remaining.remove(v)
            _demote(gate, v, item.get('reason') or 'audit_rejected', repair=gate.get('whole_views', False))
            if v in PRIMARY:
                gate['closure_verified'] = False
    if previous == json.dumps(gate, allow_nan=False) and gate.get('trusted_hash') == _trusted_hash(gate):
        return gate
    if gate.get('board_path') and all(Path(row['aligned_path']).is_file() for row in gate['views'].values()):
        _board(gate)
    return _save(path, gate)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--refs', type=Path)
    parser.add_argument('--out-dir', type=Path, required=True)
    parser.add_argument('--design')
    parser.add_argument('--part-id', default='part')
    parser.add_argument('--whole-views', action='store_true',
                        help='Require front/left/top closure and check every supplied opposite view.')
    parser.add_argument('--demote-json', type=Path)
    args = parser.parse_args()
    target = args.out_dir / 'view_gate.json'
    if args.refs or not (args.demote_json and target.is_file()):
        if not args.refs:
            parser.error('provide --refs to evaluate a new gate')
        result = evaluate_view_gate(json.loads(args.refs.read_text(encoding='utf-8-sig')),
                                    args.out_dir, args.design, args.part_id, whole_views=args.whole_views)
    if args.demote_json:
        items = json.loads(args.demote_json.read_text(encoding='utf-8-sig'))
        result = apply_audit_demotions(target, items if isinstance(items, list) else items['rejected_views'])
    print(json.dumps(result, allow_nan=False))
