"""Brutally Strict Pure-Structure & Surface-Curvature Geometry Scorer V2 (Zero Color Bias — Clay/MatCap Only!).

Evaluates BOTH 3D outer silhouette fidelity AND internal surface quality (curvature continuity,
light reflection / shading gradients, micro-detail bumps, and extra hard-faceted low-poly creases!):
  1. Sil_IoU%       - Strict binary outer silhouette IoU (target >= 92%)
  2. HD95_px        - 95th-percentile Bidirectional Hausdorff Boundary Distance in pixels (target <= 6.5px)
  3. Bnd_F1_2px%    - Strict 2-pixel tolerance outer boundary precision/recall F1
  4. Caliper_16%    - 16-slice horizontal caliper width/position curve fidelity
  5. Struct_Edge%   - Internal structural edge F1@3px + Sobel orientation cosine (penalizes BOTH missed detail AND extra hard creases!)
  6. Surf_Shade%    - Local Surface Shading SSIM + Multi-Scale Normal/Specular Gradient Agreement inside the overlapping interior!
  7. Extra_Crease%  - % of 3D internal edges that are bogus extra hard creases / flat origami facets absent from the reference!
  8. Strict_Struct% - Combined hard structural + surface score

Dual Independent Defect Box Lists (Surface defects can NEVER be drowned out by silhouette boxes!):
  - RED Boxes    `#1..#3`: Outer silhouette mismatch (`MISSING_GEOMETRY` / `EXTRA_PROTRUSION`)
  - ORANGE Boxes `S1..S3`: Internal surface quality defects (`HARD_FACET_OR_EXTRA_CREASE` / `MISSING_SURFACE_DETAIL` / `SHADING_CURVATURE_MISMATCH`)

Outputs:
  - 4-Column Pure Structure & Surface Audit Board:
      Col 0: Grayscale Reference + 16-slice caliper probes
      Col 1: Neutral Clay 3D Render + RED Silhouette Boxes (`#1..#3`) + ORANGE Surface Boxes (`S1..S3`)
      Col 2: Silhouette & Edge Diff Map (Red=MissSil | Cyan=ExtraSil | Green=MissDetail | Orange=ExtraHardCrease | White=ExactHit<=2px)
      Col 3: Surface Shading & Curvature Error Heatmap (Dark=Smooth Match | Bright Yellow/Red=Facet Break / Reflection / Bump Error)
  - Structured JSON Defect Report with both `defects` (silhouette) and `surface_defects` (internal quality).
"""

from __future__ import annotations

import json
import math
import os
from pathlib import Path
from typing import Dict, List, Optional, Tuple

import cv2
import numpy as np
from PIL import Image, ImageDraw

from .vision_aligner import compute_distance_field, compute_iou, extract_boundary_edges


def _detect_unpunched_white_pockets(rgba_u8: np.ndarray) -> Tuple[int, int]:
    """Detect enclosed pure-white background pockets surrounded by dark linework that lack transparency."""
    h, w = rgba_u8.shape[:2]
    if h <= 8 or w <= 8:
        return 0, 0
    r = rgba_u8[:, :, 0].astype(np.int16)
    g = rgba_u8[:, :, 1].astype(np.int16)
    b = rgba_u8[:, :, 2].astype(np.int16)
    a = rgba_u8[:, :, 3]
    sat = np.maximum(np.maximum(r, g), b) - np.minimum(np.minimum(r, g), b)
    lum = (r + g + b).astype(np.float32) / 3.0
    near_white = (a >= 200) & (r >= 234) & (g >= 234) & (b >= 234) & (sat <= 18)
    pure_core = (a >= 200) & (r >= 246) & (g >= 246) & (b >= 246) & (sat <= 10)
    if int(pure_core.sum()) < 14:
        return 0, 0

    num, labels, stats, _ = cv2.connectedComponentsWithStats(near_white.astype(np.uint8), connectivity=4)
    if num <= 1:
        return 0, 0

    # Min opaque luminance within 2px radius (steps 1..3 past 1-2px AA halo without crossing transparency)
    opaque_lum = np.where(a >= 120, lum, 255.0).astype(np.float32)
    min_lum_2px = cv2.erode(opaque_lum, np.ones((5, 5), dtype=np.uint8))
    k_4conn = np.array([[0, 1, 0], [1, 1, 1], [0, 1, 0]], dtype=np.uint8)

    pocket_count = 0
    total_white_px = 0
    for i in range(1, num):
        area = int(stats[i, cv2.CC_STAT_AREA])
        if area < 14:
            continue
        x0 = int(stats[i, cv2.CC_STAT_LEFT])
        y0 = int(stats[i, cv2.CC_STAT_TOP])
        bw = int(stats[i, cv2.CC_STAT_WIDTH])
        bh = int(stats[i, cv2.CC_STAT_HEIGHT])
        if x0 <= 0 or y0 <= 0 or x0 + bw >= w or y0 + bh >= h:
            continue

        px0, py0 = max(0, x0 - 2), max(0, y0 - 2)
        px1, py1 = min(w, x0 + bw + 2), min(h, y0 + bh + 2)
        comp = labels[py0:py1, px0:px1] == i
        core_cnt = int((comp & pure_core[py0:py1, px0:px1]).sum())
        if core_cnt < 6 or (core_cnt / float(area)) < 0.18:
            continue

        edge = (cv2.dilate(comp.astype(np.uint8), k_4conn) > 0) & (~comp)
        valid_edge = edge & (a[py0:py1, px0:px1] >= 120)
        if int(valid_edge.sum()) < 6:
            continue
        ring_vals = min_lum_2px[py0:py1, px0:px1][valid_edge]
        dark_ratio = float((ring_vals < 165.0).mean())
        med_lum = float(np.median(ring_vals))
        req_dark = 0.60 if area >= 36 else 0.72
        if dark_ratio >= req_dark and med_lum < 155.0:
            pocket_count += 1
            total_white_px += area

    return pocket_count, total_white_px


def _fill_enclosed_holes(mask: np.ndarray) -> np.ndarray:
    """Fill all interior holes not connected to the 2D canvas border."""
    h, w = mask.shape[:2]
    inv = (~mask).astype(np.uint8)
    num, labels = cv2.connectedComponents(inv, connectivity=4)
    if num <= 1:
        return mask.copy()
    border_labels = set(np.unique(labels[0, :])) | set(np.unique(labels[-1, :])) | set(np.unique(labels[:, 0])) | set(np.unique(labels[:, -1]))
    border_labels.discard(0)
    outer_bg = np.isin(labels, list(border_labels))
    return ~outer_bg


def _filter_micro_holes(mask: np.ndarray, min_hole_px: int = 36) -> np.ndarray:
    """Fill tiny sub-threshold interior pinholes while preserving real openings >= min_hole_px."""
    holes = _fill_enclosed_holes(mask) & (~mask)
    if not holes.any():
        return mask.copy()
    num, lbl, stats, _ = cv2.connectedComponentsWithStats(holes.astype(np.uint8), connectivity=4)
    out = mask.copy()
    for idx in range(1, num):
        if int(stats[idx, cv2.CC_STAT_AREA]) < min_hole_px:
            out |= (lbl == idx)
    return out


def _segment_opaque_foreground(comp: np.ndarray) -> np.ndarray:
    """Segment foreground from an opaque studio backdrop using border-connected flood-fill.

    Prevents mid-gray (#787878/#808080) studio backgrounds from punching thousands of
    Swiss-cheese holes into steel/gray metallic subjects while still cutting out genuine
    large uniform enclosed background apertures (such as open gates or arches).
    """
    h, w = comp.shape[:2]
    cf = comp.astype(np.float32)
    b = max(1, min(4, h // 16, w // 16))
    border_pixels = np.concatenate(
        [
            cf[:b, :, :].reshape(-1, 3),
            cf[-b:, :, :].reshape(-1, 3),
            cf[:, :b, :].reshape(-1, 3),
            cf[:, -b:, :].reshape(-1, 3),
        ],
        axis=0,
    )
    bg_init = np.median(border_pixels, axis=0)
    b_dist = np.linalg.norm(border_pixels - bg_init[None, :], axis=1)
    inliers = border_pixels[b_dist <= 36.0]
    if len(inliers) >= 16:
        bg_c = np.median(inliers, axis=0)
        bg_std = float(np.std(np.linalg.norm(inliers - bg_c[None, :], axis=1)))
    else:
        bg_c = bg_init
        bg_std = 4.0

    dist = np.linalg.norm(cf - bg_c[None, None, :], axis=2)
    tol = max(22.0, min(34.0, 18.0 + 2.5 * bg_std))

    # Detect crisp object silhouette boundaries so soft neutral floor shadows merge with outer bg
    gray = cv2.cvtColor(comp, cv2.COLOR_RGB2GRAY).astype(np.float32)
    gray_blur = cv2.GaussianBlur(gray, (3, 3), 0.8)
    gx = cv2.Sobel(gray_blur, cv2.CV_32F, 1, 0, ksize=3)
    gy = cv2.Sobel(gray_blur, cv2.CV_32F, 0, 1, ksize=3)
    grad = np.hypot(gx, gy)

    sat = np.max(cf, axis=2) - np.min(cf, axis=2)
    bg_sat = float(np.max(bg_c) - np.min(bg_c))
    bg_lum = float(bg_c.mean())
    lum = cf.mean(axis=2)
    soft_shadow = (
        (bg_sat <= 16.0)
        & (np.abs(sat - bg_sat) <= 12.0)
        & (lum <= bg_lum + 4.0)
        & (dist <= 46.0)
        & (grad <= 10.0)
    )
    bg_cand = (dist <= tol) | soft_shadow

    num, labels = cv2.connectedComponents(bg_cand.astype(np.uint8), connectivity=4)
    border_labels = (
        set(np.unique(labels[0, :]))
        | set(np.unique(labels[-1, :]))
        | set(np.unique(labels[:, 0]))
        | set(np.unique(labels[:, -1]))
    )
    border_labels.discard(0)
    if not border_labels:
        return dist > 22.0

    outer_bg = np.isin(labels, list(border_labels))

    # Cut out genuine uniform studio-backdrop enclosed apertures (including repeated grille openings)
    # while ignoring shaded gray metallic armor facets.
    aperture_cand = (~outer_bg) & (dist <= 7.5)
    min_ap_area = max(36, int(h * w * 0.00018))
    if int(aperture_cand.sum()) >= min_ap_area:
        ap_num, ap_lbl, ap_stats, _ = cv2.connectedComponentsWithStats(aperture_cand.astype(np.uint8), connectivity=4)
        k_ring = np.ones((3, 3), dtype=np.uint8)
        for idx in range(1, ap_num):
            area = int(ap_stats[idx, cv2.CC_STAT_AREA])
            if area < min_ap_area:
                continue
            x0 = max(0, int(ap_stats[idx, cv2.CC_STAT_LEFT]) - 2)
            y0 = max(0, int(ap_stats[idx, cv2.CC_STAT_TOP]) - 2)
            x1 = min(w, int(ap_stats[idx, cv2.CC_STAT_LEFT] + ap_stats[idx, cv2.CC_STAT_WIDTH]) + 2)
            y1 = min(h, int(ap_stats[idx, cv2.CC_STAT_TOP] + ap_stats[idx, cv2.CC_STAT_HEIGHT]) + 2)
            sub_ap = ap_lbl[y0:y1, x0:x1] == idx
            if float(dist[y0:y1, x0:x1][sub_ap].mean()) > 5.5:
                continue
            if float(gray[y0:y1, x0:x1][sub_ap].std()) > 3.0:
                continue
            ring = (cv2.dilate(sub_ap.astype(np.uint8), k_ring) > 0) & (~sub_ap)
            if ring.any() and float(np.median(grad[y0:y1, x0:x1][ring])) >= 16.0:
                outer_bg[y0:y1, x0:x1] |= sub_ap

    fg = ~outer_bg
    if int(fg.sum()) < 20:
        return dist > 22.0
    return fg


def _read_rgba_mask(path: str) -> Tuple[np.ndarray, np.ndarray, bool]:
    """Segment the original pixels once, before any scoring-specific compositing."""
    with Image.open(path) as image:
        arr = np.array(image.convert("RGBA"), dtype=np.uint8)
    has_alpha = (arr[:, :, 3] < 24).mean() > 0.05
    mask = arr[:, :, 3] > 28 if has_alpha else _segment_opaque_foreground(arr[:, :, :3])
    return arr, mask, has_alpha


def _extract_raw_rgba(path: str) -> Tuple[np.ndarray, np.ndarray]:
    """Load RGBA image and return `(comp_rgb_u8, mask_bool)` composited onto neutral studio gray (236, 238, 244)."""
    arr, mask, has_alpha = _read_rgba_mask(path)
    if has_alpha:
        a = arr[:, :, 3:4].astype(np.float32) / 255.0
        bg = np.array([236.0, 238.0, 244.0], dtype=np.float32)[None, None, :]
        comp = np.clip(arr[:, :, :3].astype(np.float32) * a + bg * (1.0 - a), 0, 255).astype(np.uint8)
    else:
        comp = arr[:, :, :3]
    return comp, mask


def _normalize_to_canvas(comp: np.ndarray, mask: np.ndarray, eval_size: int = 512, margin: float = 0.08) -> Tuple[np.ndarray, np.ndarray]:
    """Uniformly scale (aspect-ratio preserving!) & center the main foreground object onto `eval_size x eval_size`.
    Used for standalone isolated-part auditing so arbitrary reference canvas whitespace never skews evaluation,
    while preserving 100% of true aspect ratio, silhouette, internal edges, and surface curvature details!
    """
    # Filter tiny stray dust specks (<0.05% of image) before computing tight bbox
    num, lbl, st, _ = cv2.connectedComponentsWithStats(mask.astype(np.uint8), connectivity=8)
    min_a = max(16, int(mask.size * 0.0004))
    clean_m = np.zeros_like(mask, dtype=bool)
    for i in range(1, num):
        if st[i, cv2.CC_STAT_AREA] >= min_a:
            clean_m |= (lbl == i)
    if clean_m.sum() < 20:
        clean_m = mask

    ys, xs = np.where(clean_m)
    if len(xs) < 10:
        im_c = Image.fromarray(comp).resize((eval_size, eval_size), Image.Resampling.LANCZOS)
        im_m = Image.fromarray((clean_m.astype(np.uint8) * 255)).resize((eval_size, eval_size), Image.Resampling.NEAREST)
        return np.array(im_c, dtype=np.uint8), (np.array(im_m) > 127)

    x0, x1 = int(xs.min()), int(xs.max()) + 1
    y0, y1 = int(ys.min()), int(ys.max()) + 1
    bw, bh = x1 - x0, y1 - y0
    target = max(32, int(round(eval_size * (1.0 - 2.0 * margin))))
    scale = target / float(max(bw, bh))
    nw = max(1, int(round(bw * scale)))
    nh = max(1, int(round(bh * scale)))

    crop_c = Image.fromarray(comp[y0:y1, x0:x1]).resize((nw, nh), Image.Resampling.LANCZOS)
    crop_m = Image.fromarray((clean_m[y0:y1, x0:x1].astype(np.uint8) * 255)).resize((nw, nh), Image.Resampling.BILINEAR)

    out_c = np.full((eval_size, eval_size, 3), (236, 238, 244), dtype=np.uint8)
    out_m = np.zeros((eval_size, eval_size), dtype=bool)
    ox = (eval_size - nw) // 2
    oy = (eval_size - nh) // 2
    m_rs = np.array(crop_m) > 127
    c_rs = np.array(crop_c, dtype=np.uint8)
    # Composite cleanly onto neutral background using resized mask
    out_c[oy:oy + nh, ox:ox + nw] = np.where(m_rs[:, :, None], c_rs, out_c[oy:oy + nh, ox:ox + nw])
    out_m[oy:oy + nh, ox:ox + nw] = m_rs
    return out_c, out_m


def _load_rgba_and_gray(
    path: str,
    size: Optional[Tuple[int, int]] = None,
    normalize_bbox: bool = False,
    margin: float = 0.08,
) -> Tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Return `(gray_u8, mask_bool, comp_rgb_u8)` composited onto neutral studio gray (236, 238, 244)."""
    comp, mask = _extract_raw_rgba(path)
    eval_size = size[0] if size is not None else comp.shape[0]
    if normalize_bbox:
        comp, mask = _normalize_to_canvas(comp, mask, eval_size=eval_size, margin=margin)
    elif size is not None and (comp.shape[1], comp.shape[0]) != size:
        comp = np.array(Image.fromarray(comp).resize(size, Image.Resampling.LANCZOS), dtype=np.uint8)
        mask = np.array(Image.fromarray((mask.astype(np.uint8) * 255)).resize(size, Image.Resampling.BILINEAR)) > 127
    gray = cv2.cvtColor(comp, cv2.COLOR_RGB2GRAY)
    return gray, mask, comp


def _compute_caliper_profile_audit(
    ref_mask: np.ndarray,
    ren_mask: np.ndarray,
    n_slices: int = 16,
    dead_zone: int = 0,
) -> Tuple[float, List[dict]]:
    """Slice bounding box into `n_slices` horizontal rows and measure exact left/right edge
    & width discrepancy between Reference and 3D render.
    """
    union = ref_mask | ren_mask
    ys, xs = np.where(union)
    if len(ys) < 20:
        return 0.0, []
    y0, y1 = int(ys.min()), int(ys.max())
    x0, x1 = int(xs.min()), int(xs.max())
    span_h = max(1, y1 - y0)
    span_w = max(1, x1 - x0)

    slice_reports = []
    errs = []
    for k in range(n_slices):
        frac = (k + 0.5) / float(n_slices)  # 0 = top, 1 = bottom
        py = int(round(y0 + frac * span_h))
        py = max(0, min(ref_mask.shape[0] - 1, py))
        r_xs = np.where(ref_mask[py])[0]
        m_xs = np.where(ren_mask[py])[0]

        if len(r_xs) == 0 and len(m_xs) == 0:
            continue
        if len(r_xs) == 0 or len(m_xs) == 0:
            errs.append(1.0)
            slice_reports.append({
                "slice_z_from_bottom_pct": round((1.0 - frac) * 100.0, 1),
                "py": py,
                "status": "COMPLETELY_MISSING_OR_EXTRA",
                "left_err_px": 0,
                "right_err_px": 0,
                "width_err_px": int(len(m_xs) - len(r_xs)),
            })
            continue

        rl, rr = int(r_xs.min()), int(r_xs.max())
        ml, mr = int(m_xs.min()), int(m_xs.max())
        d_left = ml - rl    # negative -> 3D sticks out LEFT; positive -> 3D missing on LEFT
        d_right = mr - rr   # positive -> 3D sticks out RIGHT; negative -> 3D missing on RIGHT
        d_width = (mr - ml) - (rr - rl)
        norm_err = sum(max(0, abs(d) - dead_zone) for d in (d_left, d_right)) / float(max(20, span_w))
        errs.append(min(1.0, norm_err * 2.2))

        if abs(d_left) >= 5 or abs(d_right) >= 5:
            slice_reports.append({
                "slice_z_from_bottom_pct": round((1.0 - frac) * 100.0, 1),
                "py": py,
                "ref_span": [rl, rr],
                "ren_span": [ml, mr],
                "left_err_px": d_left,
                "right_err_px": d_right,
                "width_err_px": d_width,
            })

    caliper_score = max(0.0, 1.0 - float(np.mean(errs))) * 100.0 if errs else 0.0
    slice_reports.sort(key=lambda s: abs(s.get("left_err_px", 0)) + abs(s.get("right_err_px", 0)) + abs(s.get("width_err_px", 0)), reverse=True)
    return round(caliper_score, 1), slice_reports


def _compute_surface_shading_map(
    ref_gray: np.ndarray,
    ren_gray: np.ndarray,
    ref_mask: np.ndarray,
    ren_mask: np.ndarray,
    inner: np.ndarray,
) -> Tuple[float, np.ndarray, np.ndarray, np.ndarray]:
    """Compute pure-surface shading/relief/structure-tensor error map inside `inner` (ZERO hue/color or flat-gray bias!).

    Returns `(surface_shading_pct, surf_err_map_01, rg_norm_u8, mg_norm_u8)` where:
      - `surf_err_map_01` in [0, 1] combines local luminance SSIM mismatch, multi-scale relief energy mismatch
        (preventing flat blank surfaces from beating detailed models), and lighting-sign-invariant Structure Tensor diff.
    """
    def _norm_f01(g: np.ndarray, m: np.ndarray) -> Tuple[np.ndarray, np.ndarray]:
        gf = g.astype(np.float32)
        if m.sum() > 25:
            p3, p97 = np.percentile(gf[m], 3), np.percentile(gf[m], 97)
            span = float(p97 - p3)
            if span < 8.0:
                u8 = np.full(g.shape, 128, dtype=np.uint8)
            else:
                u8 = np.clip((gf - p3) / max(12.0, span) * 255.0, 0, 255).astype(np.uint8)
        else:
            u8 = g.copy()
        # Bilateral filter removes Cycles/AO grain & soft brush noise while keeping crisp bevels, seams & pipes
        bf_u8 = cv2.bilateralFilter(u8, 5, 28, 28)
        return bf_u8.astype(np.float32) / 255.0, bf_u8

    rf, rg_u8 = _norm_f01(ref_gray, ref_mask)
    mf, mg_u8 = _norm_f01(ren_gray, ren_mask)

    if inner.sum() < 40:
        return 0.0, np.zeros_like(rf), rg_u8, mg_u8

    # 1. Local Structural Shading SSIM (11x11 Gaussian window)
    mu_r = cv2.GaussianBlur(rf, (11, 11), 1.8)
    mu_m = cv2.GaussianBlur(mf, (11, 11), 1.8)
    sig_r2 = np.maximum(0.0, cv2.GaussianBlur(rf * rf, (11, 11), 1.8) - mu_r * mu_r)
    sig_m2 = np.maximum(0.0, cv2.GaussianBlur(mf * mf, (11, 11), 1.8) - mu_m * mu_m)
    sig_rm = cv2.GaussianBlur(rf * mf, (11, 11), 1.8) - mu_r * mu_m
    c1, c2 = 0.015 ** 2, 0.045 ** 2
    ssim_map = ((2.0 * mu_r * mu_m + c1) * (2.0 * sig_rm + c2)) / (
        (mu_r * mu_r + mu_m * mu_m + c1) * (sig_r2 + sig_m2 + c2) + 1e-7
    )
    ssim_err = np.clip((1.0 - ssim_map) * 0.75, 0.0, 1.0)

    # 2. Multi-Scale Local Relief Energy Mismatch (penalizes BOTH missing pipes/grooves and flat blank walls!)
    grad_mag_err_acc = np.zeros_like(rf)
    gxr3 = cv2.Sobel(rf, cv2.CV_32F, 1, 0, ksize=3)
    gyr3 = cv2.Sobel(rf, cv2.CV_32F, 0, 1, ksize=3)
    gxm3 = cv2.Sobel(mf, cv2.CV_32F, 1, 0, ksize=3)
    gym3 = cv2.Sobel(mf, cv2.CV_32F, 0, 1, ksize=3)
    sr3 = max(0.35, float(np.percentile(np.hypot(gxr3, gyr3)[inner], 95)))
    sm3 = max(0.35, float(np.percentile(np.hypot(gxm3, gym3)[inner], 95)))

    for ksz, wt, min_s in ((3, 0.55, 0.35), (7, 0.45, 4.0)):
        if ksz == 3:
            gxr, gyr, gxm, gym = gxr3, gyr3, gxm3, gym3
            sr, sm = sr3, sm3
        else:
            gxr = cv2.Sobel(rf, cv2.CV_32F, 1, 0, ksize=ksz)
            gyr = cv2.Sobel(rf, cv2.CV_32F, 0, 1, ksize=ksz)
            gxm = cv2.Sobel(mf, cv2.CV_32F, 1, 0, ksize=ksz)
            gym = cv2.Sobel(mf, cv2.CV_32F, 0, 1, ksize=ksz)
            sr = max(min_s, float(np.percentile(np.hypot(gxr, gyr)[inner], 95)))
            sm = max(min_s, float(np.percentile(np.hypot(gxm, gym)[inner], 95)))
        mr_n = np.clip(np.hypot(gxr, gyr) / sr, 0.0, 1.5)
        mm_n = np.clip(np.hypot(gxm, gym) / sm, 0.0, 1.5)
        er_loc = cv2.GaussianBlur(mr_n, (9, 9), 2.0)
        em_loc = cv2.GaussianBlur(mm_n, (9, 9), 2.0)
        mag_diff = np.abs(er_loc - em_loc) / np.maximum(0.18, np.maximum(er_loc, em_loc))
        grad_mag_err_acc += wt * np.clip(mag_diff, 0.0, 1.0)

    # 3. Lighting-Sign-Invariant 3D Structure Tensor Mismatch (catches vertical vs horizontal rib orientation swaps!)
    def _structure_tensor(gx: np.ndarray, gy: np.ndarray, sc: float) -> np.ndarray:
        gxn = np.clip(gx / sc, -2.0, 2.0)
        gyn = np.clip(gy / sc, -2.0, 2.0)
        jxx = cv2.GaussianBlur(gxn * gxn, (11, 11), 2.2)
        jyy = cv2.GaussianBlur(gyn * gyn, (11, 11), 2.2)
        jxy = cv2.GaussianBlur(gxn * gyn, (11, 11), 2.2)
        return np.stack([jxx + jyy, jxx - jyy, 2.0 * jxy], axis=-1)

    tr = _structure_tensor(gxr3, gyr3, sr3)
    tm = _structure_tensor(gxm3, gym3, sm3)
    tr_norm = np.linalg.norm(tr, axis=-1)
    tm_norm = np.linalg.norm(tm, axis=-1)
    tensor_err = np.clip(
        np.linalg.norm(tr - tm, axis=-1) / np.maximum(0.08, tr_norm + tm_norm),
        0.0,
        1.0,
    )

    # Gradients and tensors lose the sign of a ridge. Compare each softened
    # center to its wider surround, allowing small lighting differences.
    def signed_relief(gray):
        gray = gray.astype(np.float32) / 255.
        return cv2.GaussianBlur(gray, (0, 0), 1.2) - cv2.GaussianBlur(gray, (0, 0), 5.)

    ref_relief = signed_relief(ref_gray)
    ren_relief = signed_relief(ren_gray)
    opposite = np.where(ref_relief * ren_relief < 0, np.minimum(np.abs(ref_relief), np.abs(ren_relief)), 0.)
    false_pit = np.where(np.abs(ref_relief) < .015, -ren_relief, 0.)
    polarity_err = np.clip((np.maximum(opposite, false_pit) - .025) / .10, 0., 1.)
    surf_err_map = np.where(
        inner,
        np.clip(0.25 * ssim_err + 0.35 * grad_mag_err_acc + 0.40 * tensor_err + .20 * polarity_err, 0.0, 1.0),
        0.0,
    )
    surface_shading_pct = round(max(0.0, 1.0 - float(surf_err_map[inner].mean())) * 100.0, 1)
    return surface_shading_pct, surf_err_map, rg_u8, mg_u8


def _compute_paint_chroma_weight(
    ref_rgb: np.ndarray,
    ren_rgb: np.ndarray,
    inner: np.ndarray,
) -> Tuple[bool, np.ndarray, np.ndarray]:
    """Detect colored-reference vs monochrome-clay evaluation and locate pure paint/albedo chroma transitions.

    Returns `(cross_domain_clay, paint_edge_mask, surf_paint_weight)` so painted stripes/emissives
    on colored concept blueprints do not falsely penalize untextured clay geometry, while keeping
    achromatic 3D relief and flat-blank checks strictly active.
    """
    h, w = inner.shape[:2]
    if int(inner.sum()) < 64:
        return False, np.zeros((h, w), dtype=bool), np.ones((h, w), dtype=np.float32)

    ref_lab = cv2.cvtColor(ref_rgb, cv2.COLOR_RGB2LAB).astype(np.float32)
    ren_lab = cv2.cvtColor(ren_rgb, cv2.COLOR_RGB2LAB).astype(np.float32)
    ref_chroma = np.hypot(ref_lab[:, :, 1] - 128.0, ref_lab[:, :, 2] - 128.0)
    ren_chroma = np.hypot(ren_lab[:, :, 1] - 128.0, ren_lab[:, :, 2] - 128.0)

    ren_c90 = float(np.percentile(ren_chroma[inner], 90))
    ref_c90 = float(np.percentile(ref_chroma[inner], 90))
    if not (ren_c90 < 6.0 and ref_c90 > 10.0):
        return False, np.zeros((h, w), dtype=bool), np.ones((h, w), dtype=np.float32)

    ab_a = cv2.GaussianBlur(ref_lab[:, :, 1], (3, 3), 0.8)
    ab_b = cv2.GaussianBlur(ref_lab[:, :, 2], (3, 3), 0.8)
    c_grad = np.hypot(cv2.Sobel(ab_a, cv2.CV_32F, 1, 0, ksize=3), cv2.Sobel(ab_a, cv2.CV_32F, 0, 1, ksize=3)) + np.hypot(
        cv2.Sobel(ab_b, cv2.CV_32F, 1, 0, ksize=3), cv2.Sobel(ab_b, cv2.CV_32F, 0, 1, ksize=3)
    )
    paint_edge = inner & (c_grad >= 18.0)
    paint_edge_dil = cv2.dilate(paint_edge.astype(np.uint8), np.ones((3, 3), dtype=np.uint8)) > 0
    # Attenuate local surface-shading error along strong paint/emissive color transitions
    c_smooth = cv2.GaussianBlur(c_grad, (9, 9), 2.0)
    surf_weight = 1.0 - 0.55 * np.clip((c_smooth - 8.0) / 36.0, 0.0, 1.0)
    return True, paint_edge_dil, surf_weight.astype(np.float32)


def _silhouette_match(ref_mask, ren_mask, radius):
    band = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2*radius+1, 2*radius+1))
    missing = ref_mask & (cv2.dilate(ren_mask.astype(np.uint8), band) == 0)
    extra = ren_mask & (cv2.dilate(ref_mask.astype(np.uint8), band) == 0)
    unmatched = int(missing.sum() + extra.sum())
    return round(100 * (1 - unmatched / max(1, int((ref_mask | ren_mask).sum()))), 1)


def score_strict_structure_view(
    view_name: str,
    ref_path: str,
    ren_path: str,
    eval_size: int = 512,
    top_k_defects: int = 3,
    top_k_surface_defects: int = 3,
    normalize_bbox: bool = False,
) -> dict:
    """Compute brutally strict pure-geometry + structure-tensor + regional surface structural metrics (V3)."""
    raw_ref_rgba = np.array(Image.open(ref_path).convert("RGBA"), dtype=np.uint8)
    unpunched_white_cnt, unpunched_white_px = _detect_unpunched_white_pockets(raw_ref_rgba)
    ref_gray, ref_mask, ref_rgb = _load_rgba_and_gray(ref_path, size=(eval_size, eval_size), normalize_bbox=normalize_bbox)
    ren_gray, ren_mask, ren_rgb = _load_rgba_and_gray(ren_path, size=(eval_size, eval_size), normalize_bbox=normalize_bbox)
    h, w = ref_mask.shape

    # Identify enclosed reference apertures (e.g. front gate archway) that are legitimately
    # occluded by recessed rear walls in 3D, verified by matching 3D doorway frame edges.
    ref_outer = _fill_enclosed_holes(ref_mask)
    ref_apertures = ref_outer & (~ref_mask)
    valid_occluded = np.zeros_like(ref_mask, dtype=bool)
    if int((ref_apertures & ren_mask).sum()) >= 64:
        ren_frame_edges = cv2.Canny(cv2.GaussianBlur(ren_gray, (3, 3), 0.7), 36, 105) > 0
        ren_frame_near = cv2.dilate(ren_frame_edges.astype(np.uint8), np.ones((7, 7), dtype=np.uint8)) > 0
        ap_num, ap_lbl, ap_stats, _ = cv2.connectedComponentsWithStats(ref_apertures.astype(np.uint8), connectivity=4)
        k_ring = np.ones((3, 3), dtype=np.uint8)
        for idx in range(1, ap_num):
            if int(ap_stats[idx, cv2.CC_STAT_AREA]) < 64:
                continue
            ap = ap_lbl == idx
            ring = (cv2.dilate(ap.astype(np.uint8), k_ring) > 0) & (~ap) & ref_mask
            if int(ring.sum()) >= 12 and float(ren_frame_near[ring].mean()) >= 0.45:
                valid_occluded |= ap & ren_mask

    eval_ref_mask = ref_mask | valid_occluded

    # 1. Strict Outer Silhouette IoU
    sil_iou = compute_iou(eval_ref_mask, ren_mask)
    sil_pct = round(sil_iou * 100.0, 1)

    ref_only = eval_ref_mask & (~ren_mask)
    ren_only = ren_mask & (~eval_ref_mask)
    inter = eval_ref_mask & ren_mask

    # 2. Boundary HD95 & Strict 2px Boundary F1 (symmetric micro-hole filtering on both masks)
    bnd_ref = extract_boundary_edges(_filter_micro_holes(eval_ref_mask, min_hole_px=36))
    bnd_ren = extract_boundary_edges(_filter_micro_holes(ren_mask, min_hole_px=36))
    if np.any(bnd_ref) and np.any(bnd_ren):
        dt_ref = compute_distance_field(bnd_ref, max_dist=120.0)
        dt_ren = compute_distance_field(bnd_ren, max_dist=120.0)
        d_r2m = dt_ren[bnd_ref]
        d_m2r = dt_ref[bnd_ren]
        hd95 = float(max(np.percentile(d_r2m, 95), np.percentile(d_m2r, 95)))
        bnd_chamfer = 0.5 * (float(d_r2m.mean()) + float(d_m2r.mean()))
        p2 = float((d_m2r <= 2.2).mean())
        r2 = float((d_r2m <= 2.2).mean())
        bnd_f1_2px = 2.0 * p2 * r2 / max(1e-6, p2 + r2)
    else:
        hd95, bnd_chamfer, bnd_f1_2px = 99.0, 99.0, 0.0

    if hd95 <= 18.0:
        hd95_score = max(0.0, min(100.0, (1.0 - (hd95 / 18.0) * 0.72) * 100.0))
    else:
        hd95_score = max(0.0, min(28.0, 28.0 * math.exp(-(hd95 - 18.0) / 32.0)))
    bnd_2px_pct = round(bnd_f1_2px * 100.0, 1)

    # 3. 16-Slice Caliper Width & Position Profile Audit
    caliper_pct, worst_slices = _compute_caliper_profile_audit(eval_ref_mask, ren_mask, n_slices=16)
    radius = max(1, round(3 * eval_size / 512))
    radius6 = max(2, round(6 * eval_size / 512))
    sil_match = _silhouette_match(eval_ref_mask, ren_mask, radius)
    sil_match6 = _silhouette_match(eval_ref_mask, ren_mask, radius6)
    relaxed_caliper, _ = _compute_caliper_profile_audit(eval_ref_mask, ren_mask, dead_zone=radius)

    # 4. Pure-Surface Shading / Curvature / Reflection Continuity + Internal Structural Edges (Missed AND Extra Hard Creases!)
    k_er = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9))
    inner = cv2.erode((ref_mask & ren_mask).astype(np.uint8), k_er) > 0
    if inner.sum() < 40:
        inner = ref_mask & ren_mask

    cross_domain_clay, paint_edge_mask, surf_paint_weight = _compute_paint_chroma_weight(ref_rgb, ren_rgb, inner)

    surface_shading_pct, surf_err_map, rg_n, mg_n = _compute_surface_shading_map(
        ref_gray, ren_gray, ref_mask, ren_mask, inner
    )
    if cross_domain_clay and inner.sum() >= 40:
        # Verify the clay render still carries real 3D relief energy before discounting painted stripes
        gx_m_chk = cv2.Sobel(mg_n.astype(np.float32) / 255.0, cv2.CV_32F, 1, 0, ksize=3)
        gy_m_chk = cv2.Sobel(mg_n.astype(np.float32) / 255.0, cv2.CV_32F, 0, 1, ksize=3)
        clay_relief_p95 = float(np.percentile(np.hypot(gx_m_chk, gy_m_chk)[inner], 95))
        if clay_relief_p95 >= 0.12:
            surf_err_map = np.where(inner, surf_err_map * surf_paint_weight, 0.0)
            surface_shading_pct = round(max(0.0, 1.0 - float(surf_err_map[inner].mean())) * 100.0, 1)

    e_ref_all = (cv2.Canny(rg_n, 52, 135) > 0) & inner
    e_ren = (cv2.Canny(mg_n, 52, 135) > 0) & inner
    e_ref = (e_ref_all & (~paint_edge_mask)) if cross_domain_clay else e_ref_all
    if cross_domain_clay and e_ref.sum() <= 10 and e_ref_all.sum() > 10:
        e_ref = e_ref_all
    hit_tol = 3.0 if cross_domain_clay else 2.2
    if e_ref.sum() > 10 and e_ren.sum() > 10:
        dt_er_all = compute_distance_field(e_ref_all, max_dist=60.0)
        dt_er = compute_distance_field(e_ref, max_dist=60.0)
        dt_em = compute_distance_field(e_ren, max_dist=60.0)
        edge_ch = 0.5 * (float(dt_em[e_ref].mean()) + float(dt_er_all[e_ren].mean()))
        ep2 = float((dt_er_all[e_ren] <= hit_tol).mean())
        er2 = float((dt_em[e_ref] <= hit_tol).mean())
        edge_f1_2px = 2.0 * ep2 * er2 / max(1e-6, ep2 + er2)
        gxr = cv2.Sobel(rg_n.astype(np.float32), cv2.CV_32F, 1, 0, ksize=3)
        gyr = cv2.Sobel(rg_n.astype(np.float32), cv2.CV_32F, 0, 1, ksize=3)
        gxm = cv2.Sobel(mg_n.astype(np.float32), cv2.CV_32F, 1, 0, ksize=3)
        gym = cv2.Sobel(mg_n.astype(np.float32), cv2.CV_32F, 0, 1, ksize=3)
        hit_e = e_ren & (dt_er_all <= hit_tol)
        if hit_e.sum() > 10:
            cos_a = np.abs(gxr[hit_e] * gxm[hit_e] + gyr[hit_e] * gym[hit_e]) / np.maximum(
                1e-4, np.hypot(gxr[hit_e], gyr[hit_e]) * np.hypot(gxm[hit_e], gym[hit_e])
            )
            ori_agree = float(cos_a.mean())
        else:
            ori_agree = 0.0
        missed_e = e_ref & (dt_em > 3.0)
        extra_e = e_ren & (dt_er_all > 3.0)  # Spurious hard creases absent from both geom & paint seams
        extra_crease_pct = round(float(extra_e.sum()) / max(1, int(e_ren.sum())) * 100.0, 1)
    elif e_ref.sum() <= 10 and e_ren.sum() <= 10 and inner.sum() > 30:
        edge_ch, edge_f1_2px, ori_agree = 0.0, 1.0, 1.0
        dt_er_all = np.full((h, w), 30.0, dtype=np.float32)
        dt_er = dt_er_all
        dt_em = np.full((h, w), 30.0, dtype=np.float32)
        missed_e = e_ref
        extra_e = e_ren
        extra_crease_pct = 0.0
    elif e_ref.sum() <= 10 and e_ren.sum() > 10 and inner.sum() > 30:
        spurious_ratio = min(1.0, float(e_ren.sum() - 10) / max(120.0, float(inner.sum()) * 0.025))
        smooth_score = max(0.0, 1.0 - spurious_ratio)
        edge_ch, edge_f1_2px, ori_agree = 30.0 * spurious_ratio, smooth_score, smooth_score
        dt_er_all = np.full((h, w), 30.0, dtype=np.float32)
        dt_er = dt_er_all
        dt_em = np.full((h, w), 30.0, dtype=np.float32)
        missed_e = e_ref
        extra_e = e_ren
        extra_crease_pct = round(spurious_ratio * 100.0, 1)
    else:
        edge_ch, edge_f1_2px, ori_agree = 30.0, 0.0, 0.0
        dt_er_all = np.full((h, w), 30.0, dtype=np.float32)
        dt_er = dt_er_all
        dt_em = np.full((h, w), 30.0, dtype=np.float32)
        missed_e = e_ref
        extra_e = e_ren
        extra_crease_pct = 0.0

    struct_edge_pct = round((0.75 * edge_f1_2px + 0.25 * ori_agree) * 100.0, 1)

    # 4B. Regional Worst-Tile Structural Floor (3x3 grid inside foreground bbox prevents global averaging from hiding local failures!)
    ys_in, xs_in = np.where(inner)
    tile_scores = []
    if len(xs_in) >= 40:
        iy0, iy1 = int(ys_in.min()), int(ys_in.max()) + 1
        ix0, ix1 = int(xs_in.min()), int(xs_in.max()) + 1
        min_tile_area = max(60, int(inner.sum() * 0.05))
        for gy in range(3):
            ty0 = iy0 + (iy1 - iy0) * gy // 3
            ty1 = iy0 + (iy1 - iy0) * (gy + 1) // 3
            for gx in range(3):
                tx0 = ix0 + (ix1 - ix0) * gx // 3
                tx1 = ix0 + (ix1 - ix0) * (gx + 1) // 3
                sub_in = inner[ty0:ty1, tx0:tx1]
                if int(sub_in.sum()) < min_tile_area:
                    continue
                sub_er = e_ref[ty0:ty1, tx0:tx1]
                sub_em = e_ren[ty0:ty1, tx0:tx1]
                if int(sub_er.sum()) >= 10:
                    t_rec = float((dt_em[ty0:ty1, tx0:tx1][sub_er] <= hit_tol).mean())
                    t_prec = float((dt_er_all[ty0:ty1, tx0:tx1][sub_em] <= hit_tol).mean()) if int(sub_em.sum()) >= 5 else 0.0
                    t_ef1 = 2.0 * t_rec * t_prec / max(1e-6, t_rec + t_prec)
                else:
                    t_ef1 = 1.0 if int((dt_er_all[ty0:ty1, tx0:tx1][sub_em] > hit_tol).sum()) < 15 else 0.4
                t_shd = max(0.0, 1.0 - float(surf_err_map[ty0:ty1, tx0:tx1][sub_in].mean()))
                tile_scores.append((0.55 * t_ef1 + 0.45 * t_shd) * 100.0)
    tile_scores.sort()
    region_struct_min_pct = round(
        float(np.mean(tile_scores[:2])) if len(tile_scores) >= 2 else (tile_scores[0] if tile_scores else surface_shading_pct),
        1,
    )

    # 5. Brutally Strict Composite Pure-Structure & Regional Surface Score (V3)
    strict_overall = round(
        0.18 * sil_pct
        + 0.14 * bnd_2px_pct
        + 0.12 * hd95_score
        + 0.08 * caliper_pct
        + 0.20 * struct_edge_pct
        + 0.18 * surface_shading_pct
        + 0.10 * region_struct_min_pct,
        1,
    )
    passed_strict = (
        sil_pct >= 92.0
        and hd95 <= 6.5
        and caliper_pct >= 90.0
        and surface_shading_pct >= 70.0
        and region_struct_min_pct >= 62.0
    )

    # 6. Diff Map (Col 2): Red=MissSil | Cyan=ExtraSil | Green=MissDetail | Orange=ExtraHardCrease | White=ExactHit<=2px
    smap = np.full((h, w, 3), (14, 15, 19), dtype=np.uint8)
    smap[inter] = (68, 74, 84)
    smap[ref_only] = (242, 46, 46)       # RED = missing outer silhouette
    smap[ren_only] = (40, 224, 242)      # CYAN = extra outer protrusion
    smap[missed_e] = (55, 245, 95)       # GREEN = missing ref surface detail / seam / rivet
    smap[extra_e] = (255, 148, 20)       # ORANGE = extra 3D hard facet crease / artifact!
    exact_hit = e_ren & (dt_er_all <= hit_tol)
    smap[exact_hit] = (255, 255, 255)    # WHITE = exact <=2px internal feature hit!

    # 7A. Outer Silhouette Red Defect Boxes `#1..#K` (PURE outer silhouette error!)
    win = max(32, int(round(w * 0.11)))
    if win % 2 == 0:
        win += 1
    hw = win // 2
    sep = int(round(win * 1.1))

    sil_energy = (ref_only | ren_only).astype(np.float32) * 1.5
    sil_heat = cv2.boxFilter(sil_energy, cv2.CV_32F, (win, win), normalize=True)
    valid_sil = cv2.dilate((ref_mask | ren_mask).astype(np.uint8), np.ones((15, 15), np.uint8)) > 0
    sil_heat = np.where(valid_sil, sil_heat, 0.0)

    defects = []
    for rk in range(1, top_k_defects + 1):
        _, mv, _, ml = cv2.minMaxLoc(sil_heat)
        if mv < 0.05:
            break
        cx, cy = int(ml[0]), int(ml[1])
        x0, y0 = max(0, cx - hw), max(0, cy - hw)
        x1, y1 = min(w, cx + hw), min(h, cy + hw)
        sil_heat[max(0, cy - sep):min(h, cy + sep), max(0, cx - sep):min(w, cx + sep)] = 0.0

        m_miss = float(ref_only[y0:y1, x0:x1].mean())
        m_ext = float(ren_only[y0:y1, x0:x1].mean())
        cause = "MISSING_GEOMETRY" if m_miss >= m_ext else "EXTRA_PROTRUSION"
        defects.append({
            "id": f"#{rk}",
            "view": view_name,
            "severity": round(float(mv), 3),
            "bbox_px": [x0, y0, x1, y1],
            "cause": cause,
            "miss_ratio": round(m_miss, 3),
            "extra_ratio": round(m_ext, 3),
        })

    # 7B. NEW V2: Internal Surface / Curvature / Hard-Crease ORANGE Defect Boxes `S1..SK` (NEVER drowned out by silhouette!)
    surf_win = max(34, int(round(w * 0.12)))
    if surf_win % 2 == 0:
        surf_win += 1
    s_hw = surf_win // 2
    s_sep = int(round(surf_win * 1.05))
    surf_energy = (
        extra_e.astype(np.float32) * 2.0
        + missed_e.astype(np.float32) * 1.4
        + surf_err_map.astype(np.float32) * 1.15
    )
    # Require >=35% of window to be inside the valid eroded interior so boxes focus strictly on surface quality!
    in_frac = cv2.boxFilter(inner.astype(np.float32), cv2.CV_32F, (surf_win, surf_win), normalize=True)
    surf_heat = cv2.boxFilter(surf_energy, cv2.CV_32F, (surf_win, surf_win), normalize=True)
    surf_heat = np.where((in_frac >= 0.35) & inner, surf_heat / np.maximum(0.35, in_frac), 0.0)

    surface_defects = []
    for rk in range(1, top_k_surface_defects + 1):
        _, mv, _, ml = cv2.minMaxLoc(surf_heat)
        if mv < 0.22:
            break
        cx, cy = int(ml[0]), int(ml[1])
        x0, y0 = max(0, cx - s_hw), max(0, cy - s_hw)
        x1, y1 = min(w, cx + s_hw), min(h, cy + s_hw)
        surf_heat[max(0, cy - s_sep):min(h, cy + s_sep), max(0, cx - s_sep):min(w, cx + s_sep)] = 0.0

        sub_in = inner[y0:y1, x0:x1]
        n_in = max(1, int(sub_in.sum()))
        r_ext_e = float((extra_e[y0:y1, x0:x1] & sub_in).sum()) / n_in
        r_mis_e = float((missed_e[y0:y1, x0:x1] & sub_in).sum()) / n_in
        r_shd = float(surf_err_map[y0:y1, x0:x1][sub_in].mean()) if sub_in.any() else 0.0

        if r_ext_e * 2.2 >= max(r_mis_e * 1.5, r_shd * 0.45):
            scause = "HARD_FACET_OR_EXTRA_CREASE"
        elif r_mis_e * 1.5 >= r_shd * 0.45:
            scause = "MISSING_SURFACE_DETAIL"
        else:
            scause = "SHADING_CURVATURE_MISMATCH"

        surface_defects.append({
            "id": f"S{rk}",
            "view": view_name,
            "severity": round(float(mv), 3),
            "bbox_px": [x0, y0, x1, y1],
            "cause": scause,
            "extra_crease_density": round(r_ext_e, 3),
            "missed_detail_density": round(r_mis_e, 3),
            "shading_err": round(r_shd, 3),
        })

    # Col 0: Annotated Grayscale Ref (with worst caliper lines + unpunched white-hole warning strip)
    ref_vis = Image.fromarray(np.stack([ref_gray] * 3, axis=2))
    dr_r = ImageDraw.Draw(ref_vis)
    if unpunched_white_px >= 250:
        dr_r.rectangle([(0, 0), (w, 24)], fill=(185, 28, 28))
        dr_r.text(
            (6, 6),
            f"WARN: {unpunched_white_px}px UN-PUNCHED WHITE HOLES - RE-RUN align_views.py",
            fill=(255, 255, 255),
        )
    for sl in worst_slices[:4]:
        py = sl["py"]
        dr_r.line([(0, py), (w - 1, py)], fill=(0, 185, 220), width=1)
        dr_r.text((6, max(26 if unpunched_white_px >= 250 else 2, py - 12)), f"Z={sl['slice_z_from_bottom_pct']:.0f}% dL={sl['left_err_px']:+d} dR={sl['right_err_px']:+d}", fill=(0, 110, 150))

    # Col 1: Pure Clay 3D + RED Silhouette Boxes (#1..#3) + ORANGE Surface-Quality Boxes (S1..S3)!
    ren_vis = Image.fromarray(np.stack([ren_gray] * 3, axis=2))
    dr_m = ImageDraw.Draw(ren_vis)
    for d in defects:
        x0, y0, x1, y1 = d["bbox_px"]
        dr_m.rectangle([(x0, y0), (x1, y1)], outline=(235, 36, 36), width=2)
        ty = max(0, y0 - 15)
        dr_m.rectangle([(x0, ty), (x0 + 24, ty + 15)], fill=(235, 36, 36))
        dr_m.text((x0 + 4, ty + 2), d["id"], fill=(255, 255, 255))
    for sd in surface_defects:
        x0, y0, x1, y1 = sd["bbox_px"]
        dr_m.rectangle([(x0, y0), (x1, y1)], outline=(255, 150, 0), width=2)
        ty = min(h - 15, y1) if y0 < 16 else max(0, y0 - 15)
        dr_m.rectangle([(x0, ty), (x0 + 24, ty + 15)], fill=(235, 130, 0))
        dr_m.text((x0 + 4, ty + 2), sd["id"], fill=(255, 255, 255))

    # Col 2: Diff Map
    smap_im = Image.fromarray(smap)
    dr_s = ImageDraw.Draw(smap_im)
    dr_s.rectangle([(0, 0), (w, 24)], fill=(12, 13, 17))
    tag = "PASS" if passed_strict else "FAIL"
    dr_s.text(
        (6, 6),
        f"{view_name.upper()} [{tag}] Sil:{sil_pct:.1f}% HD95:{hd95:.1f}px Cal:{caliper_pct:.1f}% Edg:{struct_edge_pct:.1f}%",
        fill=(120, 255, 165) if passed_strict else (255, 185, 110),
    )

    # Col 3: Surface Shading & Curvature Error Heatmap (Inferno colormap inside `inner`!)
    err_u8 = np.clip(surf_err_map * 255.0 * 1.45, 0, 255).astype(np.uint8)
    heat_bgr = cv2.applyColorMap(err_u8, cv2.COLORMAP_INFERNO)
    heat_rgb = cv2.cvtColor(heat_bgr, cv2.COLOR_BGR2RGB)
    heat_canvas = np.full((h, w, 3), (18, 20, 26), dtype=np.uint8)
    heat_canvas[inter] = (34, 38, 48)
    heat_canvas[inner] = heat_rgb[inner]
    # Overlay crisp cyan/orange dots for extra hard creases right on heatmap
    heat_canvas[extra_e] = (0, 255, 255)
    shade_im = Image.fromarray(heat_canvas)
    dr_h = ImageDraw.Draw(shade_im)
    dr_h.rectangle([(0, 0), (w, 24)], fill=(12, 13, 17))
    dr_h.text(
        (6, 6),
        f"SURF Shade:{surface_shading_pct:.1f}% RegMin:{region_struct_min_pct:.0f}% ExtraC:{extra_crease_pct:.1f}% Strict:{strict_overall:.1f}%",
        fill=(255, 210, 120) if surface_shading_pct < 70.0 else (120, 255, 180),
    )
    for sd in surface_defects:
        x0, y0, x1, y1 = sd["bbox_px"]
        dr_h.rectangle([(x0, y0), (x1, y1)], outline=(255, 180, 40), width=2)
        dr_h.text((x0 + 3, max(26, y0 + 2)), sd["id"], fill=(255, 230, 120))

    return {
        "view": view_name,
        "passed_strict": passed_strict,
        "scores": {
            "sil_pct": sil_pct,
            "bnd_f1_2px_pct": bnd_2px_pct,
            "hd95_px": round(hd95, 2),
            "bnd_chamfer_px": round(bnd_chamfer, 2),
            "caliper_16_pct": caliper_pct,
            "sil_match_3px_pct": sil_match,
            "sil_match_6px_pct": sil_match6,
            "caliper_3px_pct": relaxed_caliper,
            "struct_edge_pct": struct_edge_pct,
            "edge_chamfer_px": round(edge_ch, 2),
            "surface_shading_pct": surface_shading_pct,
            "region_struct_min_pct": region_struct_min_pct,
            "extra_crease_pct": extra_crease_pct,
            "unpunched_white_px": int(unpunched_white_px),
            "unpunched_white_count": int(unpunched_white_cnt),
            "strict_overall_pct": strict_overall,
        },
        "worst_caliper_slices": worst_slices[:5],
        "defects": defects,
        "surface_defects": surface_defects,
        "ref_vis": ref_vis,
        "ren_vis": ren_vis,
        "smap_vis": smap_im,
        "shade_vis": shade_im,
    }


def build_strict_structure_board(
    part_id: str,
    view_pairs: Dict[str, Tuple[str, str]],
    out_board_path: str,
    out_json_path: str,
    eval_size: int = 512,
    normalize_bbox: bool = False,
) -> dict:
    rows = []
    views_out = {}
    for vname, (rp, mp) in view_pairs.items():
        if not (os.path.isfile(rp) and os.path.isfile(mp)):
            continue
        r = score_strict_structure_view(
            vname, rp, mp, eval_size=eval_size, normalize_bbox=normalize_bbox
        )
        rows.append(r)
        views_out[vname] = {
            "passed_strict": r["passed_strict"],
            "scores": r["scores"],
            "worst_caliper_slices": r["worst_caliper_slices"],
            "defects": r["defects"],
            "surface_defects": r["surface_defects"],
        }

    board = Image.new("RGB", (eval_size * 4, eval_size * len(rows)), (18, 20, 26))
    for i, r in enumerate(rows):
        board.paste(r["ref_vis"],   (0,             i * eval_size))
        board.paste(r["ren_vis"],   (eval_size,     i * eval_size))
        board.paste(r["smap_vis"],  (eval_size * 2, i * eval_size))
        board.paste(r["shade_vis"], (eval_size * 3, i * eval_size))
    os.makedirs(os.path.dirname(os.path.abspath(out_board_path)), exist_ok=True)
    board.save(out_board_path)

    mean_sc = {
        k: round(float(np.mean([views_out[v]["scores"][k] for v in views_out])), 2)
        for k in (
            "sil_pct",
            "bnd_f1_2px_pct",
            "hd95_px",
            "caliper_16_pct",
            "sil_match_3px_pct",
            "sil_match_6px_pct",
            "caliper_3px_pct",
            "struct_edge_pct",
            "surface_shading_pct",
            "region_struct_min_pct",
            "extra_crease_pct",
            "unpunched_white_px",
            "strict_overall_pct",
        )
    }
    summary = {
        "ok": True,
        "scorer_version": "v3_structure_tensor_regional_dual_box",
        "part_id": part_id,
        "board_path": out_board_path,
        "mean_scores": mean_sc,
        "views": views_out,
    }
    with open(out_json_path, "w", encoding="utf-8") as f:
        json.dump(summary, f, indent=2, ensure_ascii=False, allow_nan=False)
    return summary
