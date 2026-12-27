"""5-Dimensional Programmatic Vector Scoring & Unified 3-Stage MorphoGem Model Evaluator.

Evaluates 3D modeling candidates against upstream 4/6 orthographic reference blueprints across:
  - Stage 1 `clay`     : V2 Pure-Structure & Surface-Curvature Dual-Box Scorer (strict_structure_scorer.py)
  - Stage 2 `coloring` : Flat/Delighted Albedo & Semantic Residual 5D Scorer (color ΔE weighted)
  - Stage 3 `material` : Full Stylized PBR + Dual-Scale Colored AO 5D Scorer (Sil/Edge/Col/Spec/Bump)

Outputs a high-contrast visual diagnostic audit board PNG + ranked machine-readable JSON defects
so the BlenderMCP Agent can iterate in a closed loop until `score >= target_score`.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Dict, List, Optional, Tuple

import cv2
import numpy as np
from PIL import Image, ImageDraw

from .strict_structure_scorer import (
    _extract_raw_rgba,
    _normalize_to_canvas,
    _silhouette_match,
    build_strict_structure_board,
)
from .vision_aligner import OrthoCameraSpec, compute_iou


def _load_geometry(path, size=512):
    """Register all channels together. Depth units are source projection pixels."""
    with np.load(path, allow_pickle=False) as data:
        ids = data['ids'].astype(np.int32)
        normals = data['normals'].astype(np.float32)
        depth = data['depth'].astype(np.float32)
    if ids.ndim != 2 or normals.shape != ids.shape + (3,) or depth.shape != ids.shape:
        raise ValueError('inconsistent geometry channel sizes')
    valid = ids > 0
    if not valid.any() or not (np.isfinite(normals[valid]).all() and np.isfinite(depth[valid]).all()):
        raise ValueError('invalid geometry foreground')
    x, y, w, h = cv2.boundingRect(valid.astype(np.uint8))
    scale = round(size * .84) / max(w, h)
    width, height = max(1, round(w*scale)), max(1, round(h*scale))
    ox, oy = (size-width)//2, (size-height)//2

    def register(arr):
        out = np.zeros((size, size) + arr.shape[2:], arr.dtype)
        out[oy:oy+height, ox:ox+width] = cv2.resize(
            arr[y:y+h, x:x+w], (width, height), interpolation=cv2.INTER_NEAREST_EXACT)
        return out

    ids, normals, depth = register(ids), register(normals), register(depth)
    length = np.linalg.norm(normals, axis=2)
    if np.any(length[ids > 0] < .01):
        raise ValueError('missing foreground normals')
    normals /= np.maximum(length[..., None], .001)
    return ids, normals, depth*scale


def _to_composite_rgb(rgba: np.ndarray, bg_rgb: Tuple[int, int, int] = (241, 243, 255)) -> Tuple[np.ndarray, np.ndarray]:
    mask = rgba[:, :, 3] > 28
    a = rgba[:, :, 3:4].astype(np.float32) / 255.0
    bg = np.array(bg_rgb, dtype=np.float32)[None, None, :]
    comp = np.clip(rgba[:, :, :3].astype(np.float32) * a + bg * (1.0 - a), 0, 255).astype(np.uint8)
    return comp, mask


def _prepare_pair_rgb_mask(
    ref_path: str,
    ren_path: str,
    eval_size: int = 512,
    normalize_bbox: bool = True,
    bg_rgb: Tuple[int, int, int] = (241, 243, 255),
) -> Tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Load `(ref_rgb, ref_mask, ren_rgba)` optionally bbox-normalized for standalone MorphoGem parts."""
    ref_comp, ref_mask = _extract_raw_rgba(ref_path)
    ren_comp, ren_mask = _extract_raw_rgba(ren_path)

    if normalize_bbox:
        ref_rgb, ref_mask = _normalize_to_canvas(ref_comp, ref_mask, eval_size=eval_size, margin=0.08)
        ren_rgb, ren_mask = _normalize_to_canvas(ren_comp, ren_mask, eval_size=eval_size, margin=0.08)
        # Re-composite cleanly onto requested bg_rgb and construct synthetic RGBA for score_view_vector_5d
        bg = np.array(bg_rgb, dtype=np.uint8)[None, None, :]
        ref_rgb = np.where(ref_mask[:, :, None], ref_rgb, bg)
        ren_rgba = np.zeros((eval_size, eval_size, 4), dtype=np.uint8)
        ren_rgba[:, :, :3] = ren_rgb
        ren_rgba[:, :, 3] = np.where(ren_mask, 255, 0).astype(np.uint8)
        return ref_rgb, ref_mask, ren_rgba

    bg = np.array(bg_rgb, dtype=np.uint8)[None, None, :]
    ref_rgb = np.where(ref_mask[:, :, None], ref_comp, bg)
    ren_rgba = np.array(Image.open(ren_path).convert("RGBA"), dtype=np.uint8)
    return ref_rgb, ref_mask, ren_rgba


def _regional_color(ref, render, mask):
    """Return regional Lab similarity and retained interior gradient energy."""
    if not mask.any():
        return 0., 0.

    def energy(lab):
        # Smooth pixel noise slightly, retaining edges in luminance and chroma.
        smooth = cv2.GaussianBlur(lab, (3, 3), .8)
        gx = cv2.Sobel(smooth, cv2.CV_32F, 1, 0, scale=.125)
        gy = cv2.Sobel(smooth, cv2.CV_32F, 0, 1, scale=.125)
        return float((gx * gx + gy * gy)[mask].sum(axis=1).mean())

    reference_energy = energy(ref)
    sharpness = 100. if reference_energy < .01 else 100 * min(1., energy(render) / reference_energy)

    def pool(image, n):
        return cv2.resize(image, (n, n), interpolation=cv2.INTER_AREA)

    # A pooled pixel spans 4px. Search up to 8px without matching the matte.
    valid = pool(mask.astype(np.float32), 128) >= .99
    a, b = pool(ref, 128), pool(render, 128)
    forward = np.full(valid.shape, np.inf, np.float32)
    backward = forward.copy()
    for dy in range(-2, 3):
        for dx in range(-2, 3):
            if dx*dx + dy*dy > 4:
                continue
            p = np.s_[max(0, -dy):128-max(0, dy), max(0, -dx):128-max(0, dx)]
            q = np.s_[max(0, dy):128-max(0, -dy), max(0, dx):128-max(0, -dx)]
            delta = cv2.magnitude(a[p][..., 0] - b[q][..., 0],
                                  cv2.magnitude(a[p][..., 1] - b[q][..., 1],
                                                a[p][..., 2] - b[q][..., 2]))
            delta[~(valid[p] & valid[q])] = np.inf
            np.minimum(forward[p], delta, out=forward[p])
            np.minimum(backward[q], delta, out=backward[q])
    if valid.any():
        local = np.mean([np.minimum(d[valid], 50).mean() for d in (forward, backward)])
    else:
        local = np.linalg.norm(ref[mask] - render[mask], axis=1).mean()

    # Local searches alone would accept duplicated or widened stripes.
    regional = []
    for n in (2, 4):
        area = pool(mask.astype(np.float32), n)
        def moments(lab):
            weight = np.maximum(area[..., None], 1.e-6)
            mean = pool(lab * mask[..., None], n) / weight
            second = pool(lab**2 * mask[..., None], n) / weight
            return mean, np.sqrt(np.maximum(0, second - mean**2))
        shifts = [np.linalg.norm(x-y, axis=2) for x, y in zip(moments(ref), moments(render))]
        regional.append(np.average(.7 * shifts[0] + .3 * shifts[1], weights=area))
    return float(np.clip(100 - 1.5 * local - .7 * np.mean(regional), 0, 100)), sharpness


def _bleed_samples(lab, depth, interior, jump, axis):
    """Compare the first 5 far-bank pixels with colors inside each surface."""
    y, x = np.nonzero(jump)
    if not len(y):
        return 0, 0
    step = (1-axis, axis)
    sign = np.where(depth[y, x] > depth[y-step[0], x-step[1]], 1, -1)
    def at(offset):
        shift = sign * offset - (sign < 0)
        return ((y + shift * step[0]).clip(0, depth.shape[0]-1),
                (x + shift * step[1]).clip(0, depth.shape[1]-1))
    near, far = at(-3), at(12)
    separation = np.linalg.norm(lab[near] - lab[far], axis=1)
    usable = (interior[near] & interior[far] & (separation > 15) &
              (np.abs(depth[near] - depth[at(-1)]) < 3) &
              (np.abs(depth[far] - depth[at(0)]) < 3))
    leaked = total = 0
    for i in range(5):
        pos = at(i)
        valid = usable & interior[pos] & (np.abs(depth[pos] - depth[far]) < 3)
        d_near = np.linalg.norm(lab[pos] - lab[near], axis=1)
        d_far = np.linalg.norm(lab[pos] - lab[far], axis=1)
        leaked += int((valid & (d_near < .45 * separation) &
                       (d_far > np.maximum(14., d_near + 8.))).sum())
        total += int(valid.sum())
    return leaked, total


def _surface_color(lab, mask, geometry, ref, ref_mask):
    ids, normals, depth = geometry
    valid = (ids > 0) & np.isfinite(depth)
    depth_span = float(np.ptp(depth[valid])) if valid.any() else 0.
    depth_jump = max(8., .03 * depth_span)
    interior = cv2.erode((mask & valid).astype(np.uint8), np.ones((5, 5), np.uint8)) > 0
    folds = np.zeros_like(interior)
    bevel = interior & (np.abs(normals[..., 2]) < .95)
    leaked = samples = 0
    for axis in (0, 1):
        pair = interior & np.roll(interior, 1, axis)
        pair.swapaxes(0, axis)[0] = False  # Opposite image borders are not neighbors.
        jump = pair & (np.abs(depth - np.roll(depth, 1, axis)) > depth_jump)
        bend = pair & (np.linalg.norm(normals - np.roll(normals, 1, axis), axis=2) > .3)
        folds |= jump | bend
        bad, count = _bleed_samples(lab, depth, interior, jump, axis)
        leaked += bad
        samples += count

    dist = cv2.distanceTransform((~folds).astype(np.uint8), cv2.DIST_L2, 5)
    band = cv2.dilate(bevel.astype(np.uint8), np.ones((7, 7), np.uint8)) > 0
    common = interior & (cv2.erode(ref_mask.astype(np.uint8), np.ones((5, 5), np.uint8)) > 0)
    edges, render_rate = _twin_rate(lab, interior, band & common, dist)
    ref_edges, ref_rate = _twin_rate(ref, common, band & common, dist)
    close = edges & (dist <= 20)
    if close.any():
        alignment = np.clip((12 - dist[close]) / 10, 0, 1).mean()
    else:
        alignment = 0. if (ref_edges & (dist <= 20)).any() else 1.
    return dict(struct_align_pct=100 * float(alignment),
                bleed_rate_pct=100 * leaked / max(1, samples),
                ghosting_rate_pct=max(0., render_rate - ref_rate))


def _twin_rate(lab, interior, band, dist):
    # Repeated parallel transitions on a slope, excluding two real fold edges.
    edges = np.zeros_like(interior)
    twins = np.zeros_like(interior)
    for axis in (0, 1):
        grad = lab - np.roll(lab, 1, axis)
        strength = np.linalg.norm(grad, axis=2)
        edge = interior & np.roll(interior, 1, axis) & (strength > 12)
        edge.swapaxes(0, axis)[0] = False
        edges |= edge
        direction = grad / np.maximum(1, strength[..., None])
        for shift in range(3, 11):
            pair = edge & band & np.roll(edge & band, shift, axis)
            pair.swapaxes(0, axis)[:shift] = False
            pair &= (dist > 2) | np.roll(dist > 2, shift, axis)
            if pair.any():
                parallel = (direction[pair] * np.roll(direction, shift, axis)[pair]).sum(1)
                pair[pair] = np.abs(parallel) > .85
                twins |= pair | np.roll(pair, -shift, axis)
    return edges, 100 * int(twins.sum()) / max(1, int((edges & band).sum()))


def _color_view(ref_rgb, ref_mask, rgba, geometry):
    render_mask = rgba[..., 3] > 28
    common = ref_mask & render_mask
    inner = cv2.erode(common.astype(np.uint8), np.ones((5, 5), np.uint8)) > 0
    if not inner.any():
        inner = common
    ref, render = [cv2.cvtColor(rgb.astype(np.float32) / 255, cv2.COLOR_RGB2LAB)
                   for rgb in (ref_rgb, rgba[..., :3])]
    regional, sharpness = _regional_color(ref, render, inner)
    result = dict(reg_col_pct=regional, sharpness_pct=sharpness)
    if inner.any():
        a, b = ref[inner], render[inner]
        bias = np.linalg.norm((a - b).mean(0))
        # Neutral paints are valid where the design is itself neutral.
        gray = (np.linalg.norm(b[:, 1:], axis=1) < 6) & (np.linalg.norm(a[:, 1:], axis=1) > 14)
        unpainted = 100 * gray.mean()
    else:
        bias, unpainted = 100., 100.
    result.update(global_delta_e=float(bias), unpainted_clay_pct=float(unpainted))
    if geometry is not None:
        result.update(_surface_color(render, render_mask, geometry, ref, ref_mask))
    return result


def _coloring_v2(views, coverage, legacy):
    def mean(key, default=0.):
        values = [v[key] for v in views if key in v]
        return float(np.mean(values)) if values else default

    bleed, ghost = mean('bleed_rate_pct'), mean('ghosting_rate_pct')
    gray = coverage.get('unpainted_clay_pct', mean('unpainted_clay_pct'))
    valid = coverage.get('valid_coverage_pct', 100 - gray)
    direct = coverage.get('direct_projected_pct')
    metrics = dict(reg_col_pct=mean('reg_col_pct'), struct_align_pct=mean('struct_align_pct', 100.),
                   sharpness_pct=mean('sharpness_pct', 100.), direct_projected_pct=direct,
                   cleanliness_pct=100 - min(100., bleed + ghost),
                   coverage_pct=min(valid, 100 - gray), unpainted_clay_pct=gray,
                   bleed_rate_pct=bleed, ghosting_rate_pct=ghost, global_delta_e=mean('global_delta_e'))
    score = sum(metrics[k] * w for k, w in [('reg_col_pct', .35), ('struct_align_pct', .25),
                                            ('cleanliness_pct', .25), ('coverage_pct', .15)])
    reasons = []
    warnings = []
    if direct is not None and direct < 20.:
        warnings.append(f'low_direct_projection: direct_projected_pct {direct:.2f}% < 20%')
        score -= .5 * (20. - direct)
        if direct < 12.:
            reasons.append('low_direct_projection')
    if metrics['sharpness_pct'] < 45.:
        score -= 6. * (1. - metrics['sharpness_pct'] / 45.)
    score = max(0., score)
    if (gray >= 35 or valid <= 55 or mean('unpainted_clay_pct') >= 55
            or (direct is not None and direct < 3.0)):
        reasons.append('unpainted_clay')
        score = min(score, 45.)
    if metrics['global_delta_e'] >= 30:
        reasons.append('global_color_shift')
    if bleed >= 48:
        reasons.append('occlusion_bleed')
    return dict(legacy_coloring_score=legacy, coloring_v2_score=round(min(62., score) if reasons else score, 2),
                coloring_v2_metrics={k: round(v, 3) if v is not None else None for k, v in metrics.items()},
                warnings=warnings,
                coloring_veto=bool(reasons), coloring_veto_reasons=reasons)


def score_view_vector_5d(
    view_name: str,
    ref_rgb: np.ndarray,
    ref_mask: np.ndarray,
    ren_rgba: np.ndarray,
    cam: Optional[OrthoCameraSpec] = None,
    bg_rgb: Tuple[int, int, int] = (241, 243, 255),
    top_k_defects: int = 4,
    stage_mode: str = "material",
) -> dict:
    """Run full 5D programmatic vector scoring + [R/C/Y] map + Top-K auto-defect boxes."""
    h, w = ref_mask.shape
    if ren_rgba.shape[0] != h or ren_rgba.shape[1] != w:
        ren_rgba = cv2.resize(ren_rgba, (w, h), interpolation=cv2.INTER_AREA)

    ren_rgb, ren_mask = _to_composite_rgb(ren_rgba, bg_rgb=bg_rgb)

    # 1. Silhouette IoU (Sil%)
    sil_iou = compute_iou(ref_mask, ren_mask)
    sil_pct = round(sil_iou * 100.0, 1)
    sil_match6 = _silhouette_match(ref_mask, ren_mask, max(2, round(6 * max(h, w) / 512)))

    inter_mask = ref_mask & ren_mask
    ref_only = ref_mask & (~ren_mask)
    ren_only = ren_mask & (~ref_mask)

    # Erode intersection by 2px so outer silhouette edge doesn't pollute interior color/bump/spec scores
    k3 = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))
    inner_mask = cv2.erode(inter_mask.astype(np.uint8), k3) > 0
    if inner_mask.sum() < 30:
        inner_mask = inter_mask

    # Convert both to float CIELAB for perceptual color (a*, b*) & lighting/reflection (L*) separation
    ref_lab = cv2.cvtColor(ref_rgb, cv2.COLOR_RGB2LAB).astype(np.float32)
    ren_lab = cv2.cvtColor(ren_rgb, cv2.COLOR_RGB2LAB).astype(np.float32)
    ref_L_100 = ref_lab[:, :, 0] * (100.0 / 255.0)
    ren_L_100 = ren_lab[:, :, 0] * (100.0 / 255.0)
    dL = ref_L_100 - ren_L_100
    da = ref_lab[:, :, 1] - ren_lab[:, :, 1]
    db = ref_lab[:, :, 2] - ren_lab[:, :, 2]
    delta_e = np.sqrt(dL * dL + da * da + db * db)
    # Keep raw, uncorrected core ΔE for Agent waiver evidence, even for material renders.
    core = cv2.erode(inter_mask.astype(np.uint8), cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (11, 11))) > 0
    if core.sum() < 24:
        core = inner_mask
    core_de = round(float(delta_e[core].mean()), 2) if core.any() else 99.0
    delta_e_chroma = np.sqrt(da * da + db * db)

    if stage_mode == "material" and np.any(inner_mask):
        # Decouple PBR Cycles/AgX shading contrast from intrinsic material chromaticity fidelity:
        # 1) match 5%-95% luminance distribution; 2) compensate CIELAB chroma shrinkage in shaded areas.
        r_p5, r_p95 = np.percentile(ref_L_100[inner_mask], (5.0, 95.0))
        m_p5, m_p95 = np.percentile(ren_L_100[inner_mask], (5.0, 95.0))
        scale_L = float(np.clip((r_p95 - r_p5) / max(4.0, float(m_p95 - m_p5)), 0.5, 2.0))
        ren_L_aligned = np.clip((ren_L_100 - m_p5) * scale_L + r_p5, 0.0, 100.0)
        dL_norm = ref_L_100 - ren_L_aligned
        l_comp = np.clip((ref_L_100 + 18.0) / (ren_L_100 + 18.0), 0.65, 1.48)
        da_mat = (ref_lab[:, :, 1] - 128.0) - (ren_lab[:, :, 1] - 128.0) * l_comp
        db_mat = (ref_lab[:, :, 2] - 128.0) - (ren_lab[:, :, 2] - 128.0) * l_comp
        delta_e_eval = np.sqrt((0.35 * dL_norm) ** 2 + da_mat * da_mat + db_mat * db_mat)
    else:
        delta_e_eval = delta_e

    # 2. Per-Pixel Color Fidelity (Col%) inside matched silhouette
    if np.any(inner_mask):
        col_sim_map = np.clip(1.0 - delta_e_eval / 42.0, 0.0, 1.0)
        col_pct = round(float(col_sim_map[inner_mask].mean()) * 100.0, 1)
        mean_de = round(float(delta_e[inner_mask].mean()), 2)
        mean_chroma_de = round(float(delta_e_chroma[inner_mask].mean()), 2)
    else:
        col_pct, mean_de, mean_chroma_de = 0.0, 99.0, 99.0

    # 3. Vector Edge Alignment (Edge%) — Sobel gradient vector orientation + Canny tolerance F1
    ref_L = ref_lab[:, :, 0] / 255.0
    ren_L = ren_lab[:, :, 0] / 255.0
    ref_Lb = cv2.GaussianBlur(ref_L, (3, 3), 0.7)
    ren_Lb = cv2.GaussianBlur(ren_L, (3, 3), 0.7)

    gx_r = cv2.Sobel(ref_Lb, cv2.CV_32F, 1, 0, ksize=3)
    gy_r = cv2.Sobel(ref_Lb, cv2.CV_32F, 0, 1, ksize=3)
    gx_m = cv2.Sobel(ren_Lb, cv2.CV_32F, 1, 0, ksize=3)
    gy_m = cv2.Sobel(ren_Lb, cv2.CV_32F, 0, 1, ksize=3)

    mag_r = np.hypot(gx_r, gy_r)
    mag_m = np.hypot(gx_m, gy_m)

    e_ref = (cv2.Canny((ref_Lb * 255).astype(np.uint8), 32, 95) > 0) & inner_mask
    e_ren = (cv2.Canny((ren_Lb * 255).astype(np.uint8), 32, 95) > 0) & inner_mask
    kd = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (7, 7))
    if e_ref.sum() > 0 and e_ren.sum() > 0:
        prec = float((e_ren & (cv2.dilate(e_ref.astype(np.uint8), kd) > 0)).sum()) / float(e_ren.sum())
        rec = float((e_ref & (cv2.dilate(e_ren.astype(np.uint8), kd) > 0)).sum()) / float(e_ref.sum())
        canny_f1 = 2.0 * prec * rec / max(1e-6, prec + rec)
    elif e_ref.sum() == 0 and e_ren.sum() == 0 and inner_mask.sum() > 30:
        canny_f1 = 1.0
    else:
        canny_f1 = 0.0

    # Gaussian 3x3 followed by Sobel 3x3 reads two pixels either side. A
    # resampled silhouette can also contain one pixel of mixed background.
    # Keep this exclusion local to material relief, preserving the full
    # silhouette, color, Canny and raw delta-E measurements.
    relief_mask = inner_mask
    if stage_mode == "material":
        interior = cv2.erode(inter_mask.astype(np.uint8), np.ones((7, 7), np.uint8)) > 0
        if interior.sum() > 30:
            relief_mask = interior
    salient = relief_mask & ((mag_r > 0.14) | (mag_m > 0.14))
    if np.any(salient):
        dot = gx_r * gx_m + gy_r * gy_m
        denom = np.maximum(1e-5, mag_r * mag_m)
        cos_sim = np.clip(dot / denom, -1.0, 1.0)
        mag_agree = 1.0 - np.abs(mag_r - mag_m) / np.maximum(0.15, mag_r + mag_m)
        vec_sim = np.clip(0.5 * (cos_sim + 1.0) * mag_agree, 0.0, 1.0)
        bump_score = float(vec_sim[salient].mean())
    else:
        bump_score = 1.0 if inner_mask.sum() > 30 else 0.0

    edge_pct = round((0.62 * canny_f1 + 0.38 * bump_score) * 100.0, 1)
    bump_pct = round(bump_score * 100.0, 1)

    # 4. Surface Specular & Lighting Reflection Match (Spec%)
    if inner_mask.sum() > 50:
        r_lvals = ref_L[inner_mask]
        m_lvals = ren_L[inner_mask]
        r_std = float(r_lvals.std())
        m_std = float(m_lvals.std())
        # Opposite rounding at adjacent 8-bit L* levels can give a perfectly
        # negative correlation on two constant matte surfaces. Only when the
        # entire range of BOTH surfaces fits within one L* unit is there no
        # highlight pattern to rank. Exposure is still compared below.
        flat_pair = stage_mode == "material" and max(np.ptp(r_lvals), np.ptp(m_lvals)) <= .01
        if flat_pair:
            corr_01 = 1.0
        elif r_std > 1e-4 and m_std > 1e-4:
            corr = float(np.corrcoef(r_lvals, m_lvals)[0, 1])
            corr_01 = max(0.0, min(1.0, 0.5 * (corr + 1.0)))
        elif abs(r_std - m_std) < 1e-3:
            corr_01 = 1.0
        else:
            corr_01 = 0.5
        r_hi = inner_mask & (ref_L >= float(np.percentile(r_lvals, 80)))
        m_hi = inner_mask & (ren_L >= float(np.percentile(m_lvals, 80)))
        if flat_pair:
            r_hi.fill(False)
            m_hi.fill(False)
        spec_iou = 1.0 if flat_pair else compute_iou(r_hi, m_hi)
        exp_agree = max(0.0, 1.0 - abs(float(r_lvals.mean()) - float(m_lvals.mean())) / 0.35)
        spec_pct = round((0.45 * corr_01 + 0.35 * spec_iou + 0.20 * exp_agree) * 100.0, 1)
    else:
        spec_pct = 0.0
        r_hi = np.zeros((h, w), dtype=bool)
        m_hi = np.zeros((h, w), dtype=bool)

    # 5. Build High-Contrast [R/C/Y] Diagnostic Map
    rcy = np.full((h, w, 3), (15, 16, 20), dtype=np.uint8)
    rcy[inter_mask] = (196, 208, 220)

    grad_err = np.where(relief_mask, np.abs(mag_r - mag_m), 0.)
    interior_defect = inner_mask & (
        (delta_e_eval > 16.5)
        | (grad_err > 0.34)
        | (e_ref & (~(cv2.dilate(e_ren.astype(np.uint8), cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))) > 0)))
    )
    rcy[interior_defect] = (255, 212, 38)   # Yellow = Interior Color/Bump/Edge/Spec defect
    rcy[ref_only] = (242, 48, 48)           # Red = Ref missing silhouette
    rcy[ren_only] = (42, 224, 240)          # Cyan = 3D extra silhouette

    # 6. Continuous Per-Pixel Defect Energy Map -> NMS Top-K Red Defect Boxes (#1..#4)
    e_sil = (ref_only | ren_only).astype(np.float32) * 1.35
    e_col = np.where(inner_mask, np.clip((delta_e_eval - 8.0) / 30.0, 0.0, 1.0), 0.0).astype(np.float32) * (
        1.25 if stage_mode == "coloring" else 0.90
    )
    e_bmp = np.where(inner_mask, np.clip(grad_err / 0.55, 0.0, 1.0), 0.0).astype(np.float32) * 0.85
    e_spc = (r_hi ^ m_hi).astype(np.float32) * (0.20 if stage_mode == "coloring" else 0.45)
    energy = e_sil + e_col + e_bmp + e_spc

    win = max(28, int(round(min(w, h) * 0.095)))
    if win % 2 == 0:
        win += 1
    heat = cv2.boxFilter(energy, cv2.CV_32F, (win, win), normalize=True)

    valid_zone = (
        cv2.dilate((ref_mask | ren_mask).astype(np.uint8), cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (19, 19))) > 0
    )
    heat = np.where(valid_zone, heat, 0.0)

    defects = []
    heat_work = heat.copy()
    half_w = win // 2
    min_sep = int(round(win * 1.15))

    for rank in range(1, top_k_defects + 1):
        _, max_val, _, max_loc = cv2.minMaxLoc(heat_work)
        if max_val < 0.08:
            break
        cx_p, cy_p = int(max_loc[0]), int(max_loc[1])
        x0, y0 = max(0, cx_p - half_w), max(0, cy_p - half_w)
        x1, y1 = min(w, cx_p + half_w), min(h, cy_p + half_w)

        sx0, sy0 = max(0, cx_p - min_sep), max(0, cy_p - min_sep)
        sx1, sy1 = min(w, cx_p + min_sep), min(h, cy_p + min_sep)
        heat_work[sy0:sy1, sx0:sx1] = 0.0

        sub_miss = float(ref_only[y0:y1, x0:x1].mean())
        sub_extra = float(ren_only[y0:y1, x0:x1].mean())
        sub_col = float(e_col[y0:y1, x0:x1].mean())
        sub_bmp = float(e_bmp[y0:y1, x0:x1].mean())
        sub_spc = float(e_spc[y0:y1, x0:x1].mean())

        causes = {
            "MISSING_SILHOUETTE": sub_miss * 1.4,
            "EXTRA_PROTRUSION": sub_extra * 1.4,
            "COLOR_DELTA_E": sub_col,
            "BUMP_OR_SEAM_DEFECT": sub_bmp,
            "SPECULAR_REFLECTION_GAP": sub_spc,
        }
        dom_cause = max(causes, key=causes.get)
        advice_map = {
            "MISSING_SILHOUETTE": "参考图存在结构但 3D 缺失（红区偏多）：向外扩展该部位轮廓、补齐缺件或增大对应尺度。",
            "EXTRA_PROTRUSION": "3D 几何超出参考图轮廓（青区偏多）：向内收窄轮廓、修剪多余凸起或调整倾角/偏移。",
            "COLOR_DELTA_E": "像素色差 ΔE 偏高（黄区集中）：校准该区域 BaseColor 饱和度/明度，或优化多视图去光影残差投射贴图边界。",
            "BUMP_OR_SEAM_DEFECT": "表面凹凸/结构边缘矢量不匹配：补充真实 3D 凹槽、板缝、倒角或调整法线曲率以还原受光轮廓线。",
            "SPECULAR_REFLECTION_GAP": "高光反射位置或强度偏离参考图：微调 Roughness/Metallic/Coat 或双尺度 AO 凹槽粗糙度权重。",
        }

        world_coord = None
        if cam is not None and view_name in ("front", "back", "left", "right", "side", "top", "bottom"):
            if view_name == "front":
                wx, wz = cam.px_to_world_front(cx_p, cy_p)
                world_coord = {"x": round(wx, 3), "z": round(wz, 3)}
            elif view_name == "back":
                wx, wz = cam.px_to_world_back(cx_p, cy_p)
                world_coord = {"x": round(wx, 3), "z": round(wz, 3)}
            elif view_name == "left":
                wy, wz = cam.px_to_world_left(cx_p, cy_p)
                world_coord = {"y": round(wy, 3), "z": round(wz, 3)}
            elif view_name in ("right", "side"):
                wy, wz = cam.px_to_world_right(cx_p, cy_p)
                world_coord = {"y": round(wy, 3), "z": round(wz, 3)}
            elif view_name == "top":
                wx, wy = cam.px_to_world_top(cx_p, cy_p)
                world_coord = {"x": round(wx, 3), "y": round(wy, 3)}
            elif view_name == "bottom":
                wx, wy = cam.px_to_world_bottom(cx_p, cy_p)
                world_coord = {"x": round(wx, 3), "y": round(wy, 3)}

        defects.append({
            "id": f"#{rank}",
            "view": view_name,
            "severity": round(float(max_val), 3),
            "bbox_px": [x0, y0, x1, y1],
            "center_px": [cx_p, cy_p],
            "world_coord_m": world_coord,
            "cause": dom_cause,
            "dominant_cause": dom_cause,
            "breakdown": {
                "miss_sil": round(sub_miss, 3),
                "extra_sil": round(sub_extra, 3),
                "color_err": round(sub_col, 3),
                "bump_edge_err": round(sub_bmp, 3),
                "spec_err": round(sub_spc, 3),
            },
            "fix_action": advice_map[dom_cause],
        })

    annot = Image.fromarray(ren_rgb.copy())
    draw = ImageDraw.Draw(annot)
    for d in defects:
        x0, y0, x1, y1 = d["bbox_px"]
        draw.rectangle([(x0, y0), (x1, y1)], outline=(235, 36, 36), width=2)
        tag_y = max(0, y0 - 15)
        draw.rectangle([(x0, tag_y), (x0 + 24, tag_y + 15)], fill=(235, 36, 36))
        draw.text((x0 + 4, tag_y + 2), d["id"], fill=(255, 255, 255))

    rcy_im = Image.fromarray(rcy)
    dr = ImageDraw.Draw(rcy_im)
    dr.rectangle([(0, 0), (w, 22)], fill=(12, 13, 17))
    dr.text(
        (6, 5),
        f"{view_name.upper()} Sil:{sil_pct:.1f}% Edge:{edge_pct:.1f}% Col:{col_pct:.1f}% Spec:{spec_pct:.1f}% Bump:{bump_pct:.1f}%",
        fill=(235, 240, 248),
    )

    if stage_mode == "coloring":
        overall = round(0.28 * sil_pct + 0.24 * edge_pct + 0.48 * col_pct, 1)
    else:
        overall = round(0.24 * sil_pct + 0.16 * edge_pct + 0.30 * col_pct + 0.16 * spec_pct + 0.14 * bump_pct, 1)

    return {
        "view": view_name,
        "scores": {
            "sil_pct": sil_pct,
            "edge_pct": edge_pct,
            "col_pct": col_pct,
            "spec_pct": spec_pct,
            "bump_pct": bump_pct,
            "mean_delta_e": mean_de,
            "core_delta_e": core_de,
            "sil_match_6px_pct": sil_match6,
            "mean_chroma_delta_e": mean_chroma_de,
            "overall_pct": overall,
        },
        "defects": defects,
        "annotated_render": annot,
        "rcy_map": rcy_im,
        "ref_image": Image.fromarray(ref_rgb),
    }


def _color_evidence(view_pairs, geometry_dir, coverage_json, warnings):
    geometry, coverage = {}, {}
    if geometry_dir:
        for view in view_pairs:
            path = Path(geometry_dir) / f'{view}.npz'
            if not path.exists() and view in ('side', 'right'):
                path = path.with_name('right.npz' if view == 'side' else 'side.npz')
            if path.is_file():
                try:
                    geometry[view] = _load_geometry(path)
                except (ValueError, OSError, KeyError) as exc:
                    warnings.append(f'{view}: geometry unavailable ({exc})')
    if coverage_json is not None:
        try:
            data = coverage_json if isinstance(coverage_json, dict) else json.loads(
                Path(coverage_json).read_text(encoding='utf-8-sig'))
            for key in ('valid_coverage_pct', 'unpainted_clay_pct', 'direct_projected_pct'):
                if key in data:
                    value = float(data[key])
                    if not 0 <= value <= 100:
                        raise ValueError(key)
                    coverage[key] = value
        except (ValueError, OSError, TypeError) as exc:
            warnings.append(f'Coloring coverage unavailable ({exc})')
    return geometry, coverage


def build_vector_defect_report_board(
    view_pairs: Dict[str, Tuple[str, str]],
    out_board_path: str,
    out_json_path: str,
    cam: Optional[OrthoCameraSpec] = None,
    tile_size: int = 512,
    bg_rgb: Tuple[int, int, int] = (241, 243, 255),
    normalize_bbox: bool = True,
    stage_mode: str = "material",
    color_geometry=None,
    coverage=None,
) -> dict:
    """Build a 3-Column Vector Defect Diagnostic Board (`Ref | Annotated 3D | [R/C/Y] Map`) + JSON checklist."""
    rows = []
    report_views = {}
    all_defects = []

    for vname, (ref_p, ren_p) in view_pairs.items():
        if not (os.path.isfile(ref_p) and os.path.isfile(ren_p)):
            continue
        ref_rgb, ref_mask, ren_rgba = _prepare_pair_rgb_mask(
            ref_p, ren_p, eval_size=tile_size, normalize_bbox=normalize_bbox, bg_rgb=bg_rgb
        )
        res = score_view_vector_5d(
            vname, ref_rgb, ref_mask, ren_rgba, cam=cam, bg_rgb=bg_rgb, stage_mode=stage_mode
        )
        rows.append(res)
        report_views[vname] = {"scores": res["scores"], "defects": res["defects"]}
        if stage_mode == 'coloring' and (color_geometry or coverage):
            frames = (ref_rgb, ref_mask, ren_rgba) if tile_size == 512 and normalize_bbox else (
                _prepare_pair_rgb_mask(ref_p, ren_p))
            report_views[vname]['coloring_v2_metrics'] = _color_view(
                *frames, (color_geometry or {}).get(vname))
        all_defects.extend(res["defects"])

    if not rows:
        return {"ok": False, "error": "No valid view pairs found"}

    board = Image.new("RGB", (tile_size * 3, tile_size * len(rows)), (20, 22, 26))
    for r_i, res in enumerate(rows):
        for c_i, im in enumerate((res["ref_image"], res["annotated_render"], res["rcy_map"])):
            rs = im.resize((tile_size, tile_size), Image.Resampling.LANCZOS)
            board.paste(rs, (c_i * tile_size, r_i * tile_size))

    os.makedirs(os.path.dirname(os.path.abspath(out_board_path)), exist_ok=True)
    board.save(out_board_path)

    all_defects.sort(key=lambda d: d["severity"], reverse=True)
    summary = {
        "ok": True,
        "stage": stage_mode,
        "board_path": os.path.abspath(out_board_path),
        "mean_scores": {
            k: round(float(np.mean([report_views[v]["scores"][k] for v in report_views])), 2)
            for k in ("sil_pct", "sil_match_6px_pct", "edge_pct", "col_pct", "spec_pct", "bump_pct",
                      "mean_delta_e", "core_delta_e", "mean_chroma_delta_e", "overall_pct")
        },
        "views": report_views,
        "ranked_defect_checklist": all_defects,
    }
    if stage_mode == 'coloring' and (color_geometry or coverage):
        summary.update(_coloring_v2([v['coloring_v2_metrics'] for v in report_views.values()],
                                    coverage or {}, round(summary['mean_scores']['overall_pct'], 1)))
    os.makedirs(os.path.dirname(os.path.abspath(out_json_path)), exist_ok=True)
    with open(out_json_path, "w", encoding="utf-8") as f:
        json.dump(summary, f, indent=2, ensure_ascii=False, allow_nan=False)
    return summary


def evaluate_model_stage(
    stage: str,
    ref_view_paths: Dict[str, str],
    render_view_paths: Dict[str, str],
    out_dir: str,
    part_name: str = "part",
    target_score: float = 88.0,
    eval_size: int = 512,
    normalize_bbox: bool = True,
    geometry_dir=None,
    coverage_json=None,
) -> dict:
    """Unified 3-stage quantitative scorer for MorphoGem (`clay` -> `coloring` -> `material`).

    - `clay`: Pure-structure & surface-curvature V2 scorer (`strict_structure_scorer.py`), zero color bias.
    - `coloring`: V2 with geometry or coverage, legacy Sil/Edge/Col otherwise.
    - `material`: Full 5D Stylized PBR + Dual-Scale AO scorer (`Sil/Edge/Col/Spec/Bump`).
    """
    norm_stage = stage if stage in ("clay", "coloring", "material") else "clay"
    os.makedirs(out_dir, exist_ok=True)
    view_order = ("front", "left", "right", "back", "top", "bottom", "side")
    view_pairs: Dict[str, Tuple[str, str]] = {}
    for v in view_order:
        rp = ref_view_paths.get(v)
        mp = render_view_paths.get(v)
        if rp and mp and os.path.isfile(rp) and os.path.isfile(mp):
            view_pairs[v] = (rp, mp)
    for v, rp in ref_view_paths.items():
        if v not in view_pairs and v in render_view_paths:
            mp = render_view_paths[v]
            if os.path.isfile(rp) and os.path.isfile(mp):
                view_pairs[v] = (rp, mp)

    if not view_pairs:
        return {"ok": False, "error": "No matching reference & render view pairs provided."}

    board_path = os.path.abspath(os.path.join(out_dir, f"{norm_stage}_audit_board.png"))
    json_path = os.path.abspath(os.path.join(out_dir, f"{norm_stage}_audit_report.json"))

    if norm_stage == "clay":
        raw = build_strict_structure_board(
            part_id=part_name,
            view_pairs=view_pairs,
            out_board_path=board_path,
            out_json_path=json_path,
            eval_size=eval_size,
            normalize_bbox=normalize_bbox,
        )
        mean_sc = raw.get("mean_scores", {})
        score = round(float(mean_sc.get("strict_overall_pct", 0.0)), 1)
        defects: List[dict] = []
        surface_defects: List[dict] = []
        for vdata in (raw.get("views") or {}).values():
            defects.extend(vdata.get("defects") or [])
            surface_defects.extend(vdata.get("surface_defects") or [])
        defects.sort(key=lambda d: float(d.get("severity", 0.0)), reverse=True)
        surface_defects.sort(key=lambda d: float(d.get("severity", 0.0)), reverse=True)
        return {
            "ok": True,
            "stage": "clay",
            "part_name": part_name,
            "views_evaluated": list(view_pairs.keys()),
            "score": score,
            "target_score": round(float(target_score), 1),
            "passed": bool(score >= float(target_score)),
            "metrics": mean_sc,
            "defects": defects[:8],
            "surface_defects": surface_defects[:8],
            "board_path": board_path,
            "json_path": json_path,
        }

    warnings = []
    geometry, coverage = {}, {}
    if norm_stage == 'coloring':
        auto = Path(out_dir) / 'coloring_coverage.json'
        if coverage_json is None and auto.is_file():
            coverage_json = auto
        geometry, coverage = _color_evidence(view_pairs, geometry_dir, coverage_json, warnings)
    raw = build_vector_defect_report_board(
        view_pairs=view_pairs,
        out_board_path=board_path,
        out_json_path=json_path,
        tile_size=eval_size,
        normalize_bbox=normalize_bbox,
        stage_mode=norm_stage,
        color_geometry=geometry,
        coverage=coverage,
    )
    mean_sc = raw.get("mean_scores", {})
    warnings.extend(raw.get('warnings', []))
    score = raw.get('coloring_v2_score', round(float(mean_sc.get("overall_pct", 0.0)), 1))
    defects = list(raw.get("ranked_defect_checklist") or [])[:8]
    return {
        "ok": True,
        "stage": norm_stage,
        **{k: v for k, v in raw.items() if k.startswith('coloring_') or k == 'legacy_coloring_score'},
        **({'warnings': warnings} if warnings else {}),
        "part_name": part_name,
        "views_evaluated": list(view_pairs.keys()),
        "score": score,
        "target_score": round(float(target_score), 1),
        "passed": bool(score >= float(target_score) and not raw.get('coloring_veto')),
        "metrics": mean_sc,
        "defects": defects,
        "surface_defects": [],
        "board_path": board_path,
        "json_path": json_path,
    }
