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


def _extract_raw_rgba(path: str) -> Tuple[np.ndarray, np.ndarray]:
    """Load RGBA image and return `(comp_rgb_u8, mask_bool)` composited onto neutral studio gray (236, 238, 244)."""
    im = Image.open(path).convert("RGBA")
    arr = np.array(im, dtype=np.uint8)
    if (arr[:, :, 3] < 24).mean() > 0.05:
        mask = arr[:, :, 3] > 28
        a = arr[:, :, 3:4].astype(np.float32) / 255.0
        bg = np.array([236.0, 238.0, 244.0], dtype=np.float32)[None, None, :]
        comp = np.clip(arr[:, :, :3].astype(np.float32) * a + bg * (1.0 - a), 0, 255).astype(np.uint8)
    else:
        comp = arr[:, :, :3]
        bg_c = np.median(np.array([comp[0, 0], comp[0, -1], comp[-1, 0], comp[-1, -1]], dtype=np.float32), axis=0)
        mask = np.linalg.norm(comp.astype(np.float32) - bg_c[None, None, :], axis=2) > 22.0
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
        norm_err = (abs(d_left) + abs(d_right)) / float(max(20, span_w))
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
    """Compute pure-surface shading/reflection/curvature error map inside `inner` (ZERO hue/color bias!).

    Returns `(surface_shading_pct, surf_err_map_01, rg_norm_u8, mg_norm_u8)` where:
      - `surf_err_map_01` in [0, 1] combines local luminance SSIM mismatch (smooth highlight vs hard flat facet!)
        and multi-scale Sobel gradient field mismatch (normal curvature breaks, missing rivets/grooves, extra hard ridges).
    """
    def _norm_f01(g: np.ndarray, m: np.ndarray) -> np.ndarray:
        gf = g.astype(np.float32)
        if m.sum() > 25:
            p3, p97 = np.percentile(gf[m], 3), np.percentile(gf[m], 97)
            gf = np.clip((gf - p3) / max(12.0, p97 - p3), 0.0, 1.0)
        else:
            gf = gf / 255.0
        # Soft denoise preserves 3D curvature highlights & micro-bevels without grain noise
        return cv2.GaussianBlur(gf, (3, 3), 0.85)

    rf = _norm_f01(ref_gray, ref_mask)
    mf = _norm_f01(ren_gray, ren_mask)
    rg_u8 = np.clip(rf * 255.0, 0, 255).astype(np.uint8)
    mg_u8 = np.clip(mf * 255.0, 0, 255).astype(np.uint8)

    if inner.sum() < 40:
        return 0.0, np.zeros_like(rf), rg_u8, mg_u8

    # 1. Local Structural Shading SSIM (11x11 Gaussian window -> catches flat origami facets vs convex dome reflections!)
    mu_r = cv2.GaussianBlur(rf, (11, 11), 1.8)
    mu_m = cv2.GaussianBlur(mf, (11, 11), 1.8)
    sig_r2 = np.maximum(0.0, cv2.GaussianBlur(rf * rf, (11, 11), 1.8) - mu_r * mu_r)
    sig_m2 = np.maximum(0.0, cv2.GaussianBlur(mf * mf, (11, 11), 1.8) - mu_m * mu_m)
    sig_rm = cv2.GaussianBlur(rf * mf, (11, 11), 1.8) - mu_r * mu_m
    c1, c2 = 0.015 ** 2, 0.045 ** 2
    ssim_map = ((2.0 * mu_r * mu_m + c1) * (2.0 * sig_rm + c2)) / (
        (mu_r * mu_r + mu_m * mu_m + c1) * (sig_r2 + sig_m2 + c2) + 1e-7
    )
    ssim_err = np.clip((1.0 - ssim_map) * 0.65, 0.0, 1.0)

    # 2. Multi-Scale Surface Normal / Bump Gradient Vector Field Difference (k=3 fine seams/facets + k=7 broad curvature!)
    grad_err_acc = np.zeros_like(rf)
    for ksz, wt in ((3, 0.55), (7, 0.45)):
        gxr = cv2.Sobel(rf, cv2.CV_32F, 1, 0, ksize=ksz)
        gyr = cv2.Sobel(rf, cv2.CV_32F, 0, 1, ksize=ksz)
        gxm = cv2.Sobel(mf, cv2.CV_32F, 1, 0, ksize=ksz)
        gym = cv2.Sobel(mf, cv2.CV_32F, 0, 1, ksize=ksz)
        mr_mag = np.hypot(gxr, gyr)
        mm_mag = np.hypot(gxm, gym)
        # Scale each gradient field by its own 95th percentile so global contrast cancels while local curvature spikes stand out!
        sr = max(1e-3, float(np.percentile(mr_mag[inner], 95)))
        sm = max(1e-3, float(np.percentile(mm_mag[inner], 95)))
        gxr_n, gyr_n = gxr / sr, gyr / sr
        gxm_n, gym_n = gxm / sm, gym / sm
        # Vector difference catches BOTH missing rivets/grooves AND sharp spurious hard-facet highlight breaks!
        gdiff = np.hypot(gxr_n - gxm_n, gyr_n - gym_n)
        gdiff_s = cv2.GaussianBlur(gdiff, (5, 5), 1.0)
        grad_err_acc += wt * np.clip(gdiff_s * 0.65, 0.0, 1.0)

    surf_err_map = np.where(inner, np.clip(0.48 * ssim_err + 0.52 * grad_err_acc, 0.0, 1.0), 0.0)
    surface_shading_pct = round(max(0.0, 1.0 - float(surf_err_map[inner].mean())) * 100.0, 1)
    return surface_shading_pct, surf_err_map, rg_u8, mg_u8


def score_strict_structure_view(
    view_name: str,
    ref_path: str,
    ren_path: str,
    eval_size: int = 512,
    top_k_defects: int = 3,
    top_k_surface_defects: int = 3,
    normalize_bbox: bool = False,
) -> dict:
    """Compute brutally strict pure-geometry + surface-shading/curvature structural metrics (V2)."""
    ref_gray, ref_mask, _ = _load_rgba_and_gray(ref_path, size=(eval_size, eval_size), normalize_bbox=normalize_bbox)
    ren_gray, ren_mask, _ = _load_rgba_and_gray(ren_path, size=(eval_size, eval_size), normalize_bbox=normalize_bbox)
    h, w = ref_mask.shape

    # 1. Strict Outer Silhouette IoU
    sil_iou = compute_iou(ref_mask, ren_mask)
    sil_pct = round(sil_iou * 100.0, 1)

    ref_only = ref_mask & (~ren_mask)
    ren_only = ren_mask & (~ref_mask)
    inter = ref_mask & ren_mask

    # 2. Boundary HD95 (95th-percentile Hausdorff Distance) & Strict 2px Boundary F1
    bnd_ref = extract_boundary_edges(ref_mask)
    bnd_ren = extract_boundary_edges(ren_mask)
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

    hd95_score = max(0.0, min(100.0, (1.0 - hd95 / 25.0) * 100.0))
    bnd_2px_pct = round(bnd_f1_2px * 100.0, 1)

    # 3. 16-Slice Caliper Width & Position Profile Audit
    caliper_pct, worst_slices = _compute_caliper_profile_audit(ref_mask, ren_mask, n_slices=16)

    # 4. Pure-Surface Shading / Curvature / Reflection Continuity + Internal Structural Edges (Missed AND Extra Hard Creases!)
    k_er = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9))
    inner = cv2.erode(inter.astype(np.uint8), k_er) > 0
    if inner.sum() < 40:
        inner = inter

    surface_shading_pct, surf_err_map, rg_n, mg_n = _compute_surface_shading_map(
        ref_gray, ren_gray, ref_mask, ren_mask, inner
    )

    e_ref = (cv2.Canny(rg_n, 35, 105) > 0) & inner
    e_ren = (cv2.Canny(mg_n, 35, 105) > 0) & inner
    if e_ref.sum() > 10 and e_ren.sum() > 10:
        dt_er = compute_distance_field(e_ref, max_dist=60.0)
        dt_em = compute_distance_field(e_ren, max_dist=60.0)
        edge_ch = 0.5 * (float(dt_em[e_ref].mean()) + float(dt_er[e_ren].mean()))
        ep3 = float((dt_er[e_ren] <= 3.2).mean())
        er3 = float((dt_em[e_ref] <= 3.2).mean())
        edge_f1_3px = 2.0 * ep3 * er3 / max(1e-6, ep3 + er3)
        gxr = cv2.Sobel(rg_n.astype(np.float32), cv2.CV_32F, 1, 0, ksize=3)
        gyr = cv2.Sobel(rg_n.astype(np.float32), cv2.CV_32F, 0, 1, ksize=3)
        gxm = cv2.Sobel(mg_n.astype(np.float32), cv2.CV_32F, 1, 0, ksize=3)
        gym = cv2.Sobel(mg_n.astype(np.float32), cv2.CV_32F, 0, 1, ksize=3)
        hit_e = e_ren & (dt_er <= 3.2)
        if hit_e.sum() > 10:
            cos_a = np.abs(gxr[hit_e] * gxm[hit_e] + gyr[hit_e] * gym[hit_e]) / np.maximum(
                1e-4, np.hypot(gxr[hit_e], gyr[hit_e]) * np.hypot(gxm[hit_e], gym[hit_e])
            )
            ori_agree = float(cos_a.mean())
        else:
            ori_agree = 0.0
        missed_e = e_ref & (dt_em > 4.0)
        extra_e = e_ren & (dt_er > 4.0)  # NEW V2: Extra spurious hard creases / flat low-poly facets!
        extra_crease_pct = round(float(extra_e.sum()) / max(1, int(e_ren.sum())) * 100.0, 1)
    else:
        edge_ch, edge_f1_3px, ori_agree = 30.0, 0.0, 0.0
        dt_er = np.full((h, w), 30.0, dtype=np.float32)
        missed_e = e_ref
        extra_e = e_ren
        extra_crease_pct = 0.0

    struct_edge_pct = round((0.70 * edge_f1_3px + 0.30 * ori_agree) * 100.0, 1)

    # 5. Brutally Strict Composite Pure-Structure & Surface Score (V2)
    strict_overall = round(
        0.22 * sil_pct
        + 0.18 * bnd_2px_pct
        + 0.18 * hd95_score
        + 0.12 * caliper_pct
        + 0.15 * struct_edge_pct
        + 0.15 * surface_shading_pct,
        1,
    )
    passed_strict = (sil_pct >= 92.0 and hd95 <= 6.5 and caliper_pct >= 90.0 and surface_shading_pct >= 74.0)

    # 6. Diff Map (Col 2): Red=MissSil | Cyan=ExtraSil | Green=MissDetail | Orange=ExtraHardCrease | White=ExactHit<=2px
    smap = np.full((h, w, 3), (14, 15, 19), dtype=np.uint8)
    smap[inter] = (68, 74, 84)
    smap[ref_only] = (242, 46, 46)       # RED = missing outer silhouette
    smap[ren_only] = (40, 224, 242)      # CYAN = extra outer protrusion
    smap[missed_e] = (55, 245, 95)       # GREEN = missing ref surface detail / seam / rivet
    smap[extra_e] = (255, 148, 20)       # ORANGE = extra 3D hard facet crease / artifact!
    exact_hit = e_ren & (dt_er <= 2.2)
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

    # Col 0: Annotated Grayscale Ref (with worst caliper lines)
    ref_vis = Image.fromarray(np.stack([ref_gray] * 3, axis=2))
    dr_r = ImageDraw.Draw(ref_vis)
    for sl in worst_slices[:4]:
        py = sl["py"]
        dr_r.line([(0, py), (w - 1, py)], fill=(0, 185, 220), width=1)
        dr_r.text((6, max(2, py - 12)), f"Z={sl['slice_z_from_bottom_pct']:.0f}% dL={sl['left_err_px']:+d} dR={sl['right_err_px']:+d}", fill=(0, 110, 150))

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
        f"SURF Shade:{surface_shading_pct:.1f}% ExtraCrease:{extra_crease_pct:.1f}% Strict:{strict_overall:.1f}%",
        fill=(255, 210, 120) if surface_shading_pct < 74.0 else (120, 255, 180),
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
            "struct_edge_pct": struct_edge_pct,
            "edge_chamfer_px": round(edge_ch, 2),
            "surface_shading_pct": surface_shading_pct,
            "extra_crease_pct": extra_crease_pct,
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
            "struct_edge_pct",
            "surface_shading_pct",
            "extra_crease_pct",
            "strict_overall_pct",
        )
    }
    summary = {
        "ok": True,
        "scorer_version": "v2_surface_curvature_dual_box",
        "part_id": part_id,
        "board_path": out_board_path,
        "mean_scores": mean_sc,
        "views": views_out,
    }
    with open(out_json_path, "w", encoding="utf-8") as f:
        json.dump(summary, f, indent=2, ensure_ascii=False)
    return summary
