"""5-Dimensional Programmatic Vector Scoring & Unified 3-Stage MorphoGem Model Evaluator.

Evaluates 3D modeling candidates against upstream 4/6 orthographic reference blueprints across:
  - Stage 1 `clay`     : V2 Pure-Structure & Surface-Curvature Dual-Box Scorer (strict_structure_scorer.py)
  - Stage 2 `coloring` : Flat/Delighted Albedo & Semantic Residual 5D Scorer (color ΔE weighted)
  - Stage 3 `material` : Full Stylized PBR + Dual-Scale Colored AO 5D Scorer (Sil/Edge/Col/Spec/Bump)

Outputs a high-contrast visual diagnostic audit board PNG + ranked machine-readable JSON defects
so the BlenderMCP Agent can iterate until `passed` (not merely a high mean score).
"""

from __future__ import annotations

import json
import os
from typing import Dict, List, Optional, Sequence, Tuple

import cv2
import numpy as np
from PIL import Image, ImageDraw

from .strict_structure_scorer import (
    _compare_framing,
    _extract_raw_rgba,
    _foreground,
    _normalize_to_canvas,
    build_strict_structure_board,
)
from .vision_aligner import OrthoCameraSpec, compute_iou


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
) -> Tuple[np.ndarray, np.ndarray, np.ndarray, dict]:
    """Load foregrounds and retain framing diagnostics before independent normalization."""
    ref_comp, ref_mask = _extract_raw_rgba(ref_path)
    ren_comp, ren_mask = _extract_raw_rgba(ren_path)
    ref_mask, ref_box = _foreground(ref_mask)
    ren_mask, ren_box = _foreground(ren_mask)
    geometry = _compare_framing(ref_box, ren_box)

    if normalize_bbox:
        ref_rgb, ref_mask = _normalize_to_canvas(ref_comp, ref_mask, ref_box["bbox_xywh"], eval_size=eval_size)
        ren_rgb, ren_mask = _normalize_to_canvas(ren_comp, ren_mask, ren_box["bbox_xywh"], eval_size=eval_size)
        # Re-composite cleanly onto requested bg_rgb and construct synthetic RGBA for score_view_vector_5d
        bg = np.array(bg_rgb, dtype=np.uint8)[None, None, :]
        ref_rgb = np.where(ref_mask[:, :, None], ref_rgb, bg)
        ren_rgba = np.zeros((eval_size, eval_size, 4), dtype=np.uint8)
        ren_rgba[:, :, :3] = ren_rgb
        ren_rgba[:, :, 3] = np.where(ren_mask, 255, 0).astype(np.uint8)
        return ref_rgb, ref_mask, ren_rgba, geometry

    if ref_mask.shape != ren_mask.shape:
        raise ValueError("raw reference and render dimensions differ; enable normalize_bbox")
    ref_raw = np.array(Image.open(ref_path).convert("RGBA"), dtype=np.uint8)
    if (ref_raw[:, :, 3] < 20).mean() > 0.05:
        ref_rgb, ref_mask = _to_composite_rgb(ref_raw, bg_rgb=bg_rgb)
    else:
        ref_rgb = ref_raw[:, :, :3]
        bg_c = np.median(
            np.array([ref_rgb[0, 0], ref_rgb[0, -1], ref_rgb[-1, 0], ref_rgb[-1, -1]], dtype=np.float32),
            axis=0,
        )
        ref_mask = np.linalg.norm(ref_rgb.astype(np.float32) - bg_c[None, None, :], axis=2) > 22.0
    ren_rgba = np.array(Image.open(ren_path).convert("RGBA"), dtype=np.uint8)
    return ref_rgb, ref_mask, ren_rgba, geometry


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
    dL = (ref_lab[:, :, 0] - ren_lab[:, :, 0]) * (100.0 / 255.0)
    da = ref_lab[:, :, 1] - ren_lab[:, :, 1]
    db = ref_lab[:, :, 2] - ren_lab[:, :, 2]
    delta_e = np.sqrt(dL * dL + da * da + db * db)

    # 2. Per-Pixel Color Fidelity (Col%) inside matched silhouette
    if np.any(inner_mask):
        col_sim_map = np.clip(1.0 - delta_e / 42.0, 0.0, 1.0)
        col_pct = round(float(col_sim_map[inner_mask].mean()) * 100.0, 1)
        mean_de = round(float(delta_e[inner_mask].mean()), 2)
    else:
        col_pct, mean_de = 0.0, 99.0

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

    salient = inner_mask & ((mag_r > 0.14) | (mag_m > 0.14))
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
        if r_std > 1e-4 and m_std > 1e-4:
            corr = float(np.corrcoef(r_lvals, m_lvals)[0, 1])
            corr_01 = max(0.0, min(1.0, 0.5 * (corr + 1.0)))
        elif abs(r_std - m_std) < 1e-3:
            corr_01 = 1.0
        else:
            corr_01 = 0.5
        r_hi = inner_mask & (ref_L >= float(np.percentile(r_lvals, 80)))
        m_hi = inner_mask & (ren_L >= float(np.percentile(m_lvals, 80)))
        spec_iou = compute_iou(r_hi, m_hi)
        exp_agree = max(0.0, 1.0 - abs(float(r_lvals.mean()) - float(m_lvals.mean())) / 0.35)
        spec_pct = round((0.45 * corr_01 + 0.35 * spec_iou + 0.20 * exp_agree) * 100.0, 1)
    else:
        spec_pct = 0.0
        r_hi = np.zeros((h, w), dtype=bool)
        m_hi = np.zeros((h, w), dtype=bool)

    # 5. Build High-Contrast [R/C/Y] Diagnostic Map
    rcy = np.full((h, w, 3), (15, 16, 20), dtype=np.uint8)
    rcy[inter_mask] = (196, 208, 220)

    grad_err = np.abs(mag_r - mag_m)
    interior_defect = inner_mask & (
        (delta_e > 16.5)
        | (grad_err > 0.34)
        | (e_ref & (~(cv2.dilate(e_ren.astype(np.uint8), cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))) > 0)))
    )
    rcy[interior_defect] = (255, 212, 38)   # Yellow = Interior Color/Bump/Edge/Spec defect
    rcy[ref_only] = (242, 48, 48)           # Red = Ref missing silhouette
    rcy[ren_only] = (42, 224, 240)          # Cyan = 3D extra silhouette

    # 6. Continuous Per-Pixel Defect Energy Map -> NMS Top-K Red Defect Boxes (#1..#4)
    e_sil = (ref_only | ren_only).astype(np.float32) * 1.35
    e_col = np.where(inner_mask, np.clip((delta_e - 8.0) / 30.0, 0.0, 1.0), 0.0).astype(np.float32) * (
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
            "overall_pct": overall,
        },
        "defects": defects,
        "annotated_render": annot,
        "rcy_map": rcy_im,
        "ref_image": Image.fromarray(ref_rgb),
    }


def build_vector_defect_report_board(
    view_pairs: Dict[str, Tuple[str, str]],
    out_board_path: str,
    out_json_path: Optional[str],
    cam: Optional[OrthoCameraSpec] = None,
    tile_size: int = 512,
    bg_rgb: Tuple[int, int, int] = (241, 243, 255),
    normalize_bbox: bool = True,
    stage_mode: str = "material",
) -> dict:
    """Build a 3-Column Vector Defect Diagnostic Board (`Ref | Annotated 3D | [R/C/Y] Map`) + JSON checklist."""
    rows = []
    report_views = {}
    all_defects = []

    for vname, (ref_p, ren_p) in view_pairs.items():
        try:
            ref_rgb, ref_mask, ren_rgba, geometry = _prepare_pair_rgb_mask(
                ref_p, ren_p, eval_size=tile_size, normalize_bbox=normalize_bbox, bg_rgb=bg_rgb
            )
        except (OSError, ValueError) as exc:
            return {"ok": False, "passed": False, "failed_views": [vname], "error": f"{vname}: {exc}"}
        res = score_view_vector_5d(
            vname, ref_rgb, ref_mask, ren_rgba, cam=cam, bg_rgb=bg_rgb, stage_mode=stage_mode
        )
        rows.append(res)
        report_views[vname] = {"scores": res["scores"], "defects": res["defects"], "geometry": geometry}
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
            for k in ("sil_pct", "edge_pct", "col_pct", "spec_pct", "bump_pct", "mean_delta_e", "overall_pct")
        },
        "views": report_views,
        "ranked_defect_checklist": all_defects,
    }
    if out_json_path is not None:
        os.makedirs(os.path.dirname(os.path.abspath(out_json_path)), exist_ok=True)
        with open(out_json_path, "w", encoding="utf-8") as f:
            json.dump(summary, f, indent=2, ensure_ascii=False)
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
    expected_views: Optional[Sequence[str]] = None,
) -> dict:
    """Unified 3-stage quantitative scorer for MorphoGem (`clay` -> `coloring` -> `material`).

    By default require the union of both maps. Pass the upstream specification
    explicitly to detect a view omitted from both maps. Inputs must be aligned
    orthographic canvases; normalization affects appearance scores, not framing.

    - `clay`: Pure-structure & surface-curvature V2 scorer (`strict_structure_scorer.py`), zero color bias.
    - `coloring`: Albedo & semantic residual scorer (`0.48*Col + 0.28*Sil + 0.24*Edge`, CIELAB ΔE).
    - `material`: Full 5D Stylized PBR + Dual-Scale AO scorer (`Sil/Edge/Col/Spec/Bump`).
    """
    norm_stage = stage if stage in ("clay", "coloring", "material") else "clay"
    os.makedirs(out_dir, exist_ok=True)
    view_order = ("front", "left", "right", "back", "top", "bottom", "side")
    if expected_views is None:
        keys = dict.fromkeys([*ref_view_paths, *render_view_paths])
        expected = [v for v in view_order if v in keys] + [v for v in keys if v not in view_order]
    else:
        expected = list(dict.fromkeys(expected_views))

    def incomplete(reasons: List[str], failed: List[str]) -> dict:
        return {
            "ok": False, "passed": False, "stage": norm_stage,
            "expected_views": expected, "views_evaluated": [], "failed_views": failed,
            "failure_reasons": reasons, "error": "; ".join(reasons),
        }

    if not expected:
        return incomplete(["No expected views provided"], [])
    if not 0 <= target_score <= 100:
        return incomplete(["target_score must be in [0, 100]"], [])
    missing = {}
    for v in expected:
        for label, paths in (("reference", ref_view_paths), ("render", render_view_paths)):
            path = paths.get(v)
            if not isinstance(path, (str, os.PathLike)) or not os.path.isfile(path):
                missing.setdefault(v, []).append(label)
    if missing:
        return incomplete([f"{v}: missing {' and '.join(labels)}" for v, labels in missing.items()], list(missing))
    view_pairs = {v: (ref_view_paths[v], render_view_paths[v]) for v in expected}

    board_path = os.path.abspath(os.path.join(out_dir, f"{norm_stage}_audit_board.png"))
    json_path = os.path.abspath(os.path.join(out_dir, f"{norm_stage}_audit_report.json"))

    board_args = dict(view_pairs=view_pairs, out_board_path=board_path, out_json_path=None,
                      normalize_bbox=normalize_bbox)
    if norm_stage == "clay":
        raw = build_strict_structure_board(part_id=part_name, eval_size=eval_size, **board_args)
        score_key = "strict_overall_pct"
    else:
        raw = build_vector_defect_report_board(tile_size=eval_size, stage_mode=norm_stage, **board_args)
        score_key = "overall_pct"
    if not raw.get("ok"):
        return incomplete([raw["error"]], raw.get("failed_views", expected))
    views = raw["views"]
    omitted = [v for v in expected if v not in views]
    if omitted:
        return incomplete([f"{v}: not evaluated" for v in omitted], omitted)

    # A mean remains useful for ranking iterations, but cannot certify any one view.
    view_scores = {v: data["scores"][score_key] for v, data in views.items()}
    geometry_limits = {"aspect_error_pct": 10, "extent_error_pct": 12, "center_error_pct": 8}
    failures = []
    failed_views = []
    for v, data in views.items():
        reasons = []
        if not view_scores[v] >= target_score:
            reasons.append(f"{score_key}={view_scores[v]} < {target_score}")
        if norm_stage == "clay" and data.get("passed_strict") is not True:
            reasons.extend(data.get("strict_failures") or ["passed_strict=false"])
        for key, limit in geometry_limits.items():
            error = data["geometry"][key]
            if error > limit + 1e-9:
                reasons.append(f"{key}={error:.2f} > {limit}")
        data["passed"] = not reasons
        data["failure_reasons"] = reasons
        if reasons:
            failed_views.append(v)
            failures.extend(f"{v}: {reason}" for reason in reasons)

    acceptance = {
        "stage": norm_stage, "expected_views": expected, "views_evaluated": list(views),
        "score": round(float(raw["mean_scores"][score_key]), 1), "target_score": float(target_score),
        "passed": not failures, "failed_views": failed_views, "failure_reasons": failures,
        "view_scores": view_scores, "min_view_score": min(view_scores.values()),
        "normalize_bbox": normalize_bbox, "geometry_limits": geometry_limits,
    }
    with open(json_path, "w", encoding="utf-8") as f:
        json.dump({**raw, **acceptance}, f, indent=2, ensure_ascii=False)

    def ranked(key: str) -> List[dict]:
        items = [item for data in views.values() for item in data.get(key, [])]
        return sorted(items, key=lambda d: float(d.get("severity", 0.0)), reverse=True)[:8]

    return {
        **acceptance, "ok": True, "part_name": part_name, "metrics": raw["mean_scores"],
        "view_geometry": {v: data["geometry"] for v, data in views.items()},
        "defects": ranked("defects"), "surface_defects": ranked("surface_defects"),
        "board_path": board_path, "json_path": json_path,
    }
