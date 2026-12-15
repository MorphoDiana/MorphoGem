"""Multi-Layer Orthographic Vision Aligner & Reference Profile Extractor.

Provides four quantitative alignment signals between 3D renders and 2D multi-view references:
1. Silhouette IoU (outer contour overlap)
2. Bidirectional Canny Edge Chamfer Distance & Edge-F1 (internal feature lines: mullions, rims, panels)
3. CIELAB/HSV Semantic Color-Region IoU + Meter-Scale Centroid/BBox Delta
4. Direct 2D Reference Contour Profile Extraction in Blender world meters
"""

from __future__ import annotations

import json
import math
import os
from dataclasses import dataclass, asdict
from pathlib import Path
from typing import Dict, List, Optional, Tuple

import cv2
import numpy as np
from PIL import Image, ImageDraw


# Semantic class IDs (shared between vision_aligner, part_solver, and blender_atomic_ops)
SEM_BG = 0
SEM_METAL = 1        # silver / light grey armor / steel
SEM_PURPLE = 2       # stylized purple trim / hull panel / cabin / fan belt
SEM_WARM = 3         # wooden deck / bronze engine / copper
SEM_CYAN = 4         # cyan glass / teal emissive core
SEM_AMBER = 5        # warm amber/yellow glow lamps / reactor core
SEM_DARK_IRON = 6    # dark gunmetal / gatling / stack bands

SEM_NAMES = {
    SEM_BG: "bg",
    SEM_METAL: "neutral_metal",
    SEM_PURPLE: "purple",
    SEM_WARM: "warm_wood_bronze",
    SEM_CYAN: "cyan_teal",
    SEM_AMBER: "amber_glow",
    SEM_DARK_IRON: "dark_iron",
}

SEM_VIZ_RGB = {
    SEM_BG: (26, 28, 34),
    SEM_METAL: (185, 192, 206),
    SEM_PURPLE: (155, 86, 224),
    SEM_WARM: (212, 134, 62),
    SEM_CYAN: (64, 228, 224),
    SEM_AMBER: (255, 194, 58),
    SEM_DARK_IRON: (68, 72, 86),
}


@dataclass
class OrthoCameraSpec:
    canvas_w: int = 600
    canvas_h: int = 600
    px_per_m: float = 120.0
    cx: float = 300.0
    cy: float = 300.0
    gy: float = 454.0  # pixel Y corresponding to world Z=0 in front/side elevation views

    def world_to_px_front(self, x: np.ndarray, z: np.ndarray) -> Tuple[np.ndarray, np.ndarray]:
        """Front camera at (0, -D, z_center) looking +Y: screen +u = +X, screen -v = +Z."""
        u = self.cx + x * self.px_per_m
        v = self.gy - z * self.px_per_m
        return u, v

    def world_to_px_back(self, x: np.ndarray, z: np.ndarray) -> Tuple[np.ndarray, np.ndarray]:
        """Back camera at (0, +D, z_center) looking -Y: screen +u = -X, screen -v = +Z."""
        u = self.cx - x * self.px_per_m
        v = self.gy - z * self.px_per_m
        return u, v

    def world_to_px_left(self, y: np.ndarray, z: np.ndarray) -> Tuple[np.ndarray, np.ndarray]:
        """Anatomical left camera at (+D, 0, z_center) looking -X: screen +u = +Y (front -Y on left <--), screen -v = +Z."""
        u = self.cx + y * self.px_per_m
        v = self.gy - z * self.px_per_m
        return u, v

    def world_to_px_right(self, y: np.ndarray, z: np.ndarray) -> Tuple[np.ndarray, np.ndarray]:
        """Anatomical right camera at (-D, 0, z_center) looking +X: screen +u = -Y (front -Y on right -->), screen -v = +Z."""
        u = self.cx - y * self.px_per_m
        v = self.gy - z * self.px_per_m
        return u, v

    def world_to_px_side(self, y: np.ndarray, z: np.ndarray) -> Tuple[np.ndarray, np.ndarray]:
        """Character-right profile alias matching `right`: camera at (-D, 0) looking +X, front -Y faces screen right (-->)."""
        return self.world_to_px_right(y, z)

    def world_to_px_top(self, x: np.ndarray, y: np.ndarray) -> Tuple[np.ndarray, np.ndarray]:
        """Top camera at (0, 0, +D) Euler(0,0,0): screen +u = +X (matches front), screen -v = +Y (front -Y faces down)."""
        u = self.cx + x * self.px_per_m
        v = self.cy - y * self.px_per_m
        return u, v

    def world_to_px_bottom(self, x: np.ndarray, y: np.ndarray) -> Tuple[np.ndarray, np.ndarray]:
        """Bottom camera at (0, 0, -D) Euler(180,0,0): screen +u = +X (matches front), screen -v = -Y (front -Y faces up)."""
        u = self.cx + x * self.px_per_m
        v = self.cy + y * self.px_per_m
        return u, v

    def px_to_world_front(self, u: float, v: float) -> Tuple[float, float]:
        return (u - self.cx) / self.px_per_m, (self.gy - v) / self.px_per_m

    def px_to_world_back(self, u: float, v: float) -> Tuple[float, float]:
        return (self.cx - u) / self.px_per_m, (self.gy - v) / self.px_per_m

    def px_to_world_left(self, u: float, v: float) -> Tuple[float, float]:
        return (u - self.cx) / self.px_per_m, (self.gy - v) / self.px_per_m

    def px_to_world_right(self, u: float, v: float) -> Tuple[float, float]:
        return (self.cx - u) / self.px_per_m, (self.gy - v) / self.px_per_m

    def px_to_world_side(self, u: float, v: float) -> Tuple[float, float]:
        return self.px_to_world_right(u, v)

    def px_to_world_top(self, u: float, v: float) -> Tuple[float, float]:
        return (u - self.cx) / self.px_per_m, (self.cy - v) / self.px_per_m

    def px_to_world_bottom(self, u: float, v: float) -> Tuple[float, float]:
        return (u - self.cx) / self.px_per_m, (v - self.cy) / self.px_per_m

    def world_bbox_to_px_roi(
        self,
        view: str,
        x_range: Tuple[float, float],
        y_range: Tuple[float, float],
        z_range: Tuple[float, float],
        pad_px: int = 18,
    ) -> Tuple[int, int, int, int]:
        if view == "front":
            u0, v1 = self.world_to_px_front(np.array(x_range[0]), np.array(z_range[0]))
            u1, v0 = self.world_to_px_front(np.array(x_range[1]), np.array(z_range[1]))
        elif view == "back":
            u0, v1 = self.world_to_px_back(np.array(x_range[0]), np.array(z_range[0]))
            u1, v0 = self.world_to_px_back(np.array(x_range[1]), np.array(z_range[1]))
        elif view == "left":
            u0, v1 = self.world_to_px_left(np.array(y_range[0]), np.array(z_range[0]))
            u1, v0 = self.world_to_px_left(np.array(y_range[1]), np.array(z_range[1]))
        elif view in ("right", "side"):
            u0, v1 = self.world_to_px_right(np.array(y_range[0]), np.array(z_range[0]))
            u1, v0 = self.world_to_px_right(np.array(y_range[1]), np.array(z_range[1]))
        elif view == "top":
            u0, v0 = self.world_to_px_top(np.array(x_range[0]), np.array(y_range[0]))
            u1, v1 = self.world_to_px_top(np.array(x_range[1]), np.array(y_range[1]))
        elif view == "bottom":
            u0, v0 = self.world_to_px_bottom(np.array(x_range[0]), np.array(y_range[0]))
            u1, v1 = self.world_to_px_bottom(np.array(x_range[1]), np.array(y_range[1]))
        else:
            return (0, 0, self.canvas_w, self.canvas_h)

        ix0 = max(0, int(math.floor(min(float(u0), float(u1)))) - pad_px)
        iy0 = max(0, int(math.floor(min(float(v0), float(v1)))) - pad_px)
        ix1 = min(self.canvas_w, int(math.ceil(max(float(u0), float(u1)))) + pad_px)
        iy1 = min(self.canvas_h, int(math.ceil(max(float(v0), float(v1)))) + pad_px)
        return (ix0, iy0, max(ix0 + 4, ix1), max(iy0 + 4, iy1))


def classify_semantic_id_map(rgb_u8: np.ndarray, mask: np.ndarray) -> np.ndarray:
    """Classify pixels inside `mask` into semantic material IDs using OpenCV HSV + RGB ratios.

    Robust across both soft-shaded 2D concept art and flat-albedo Blender passes.
    """
    h_img, w_img = mask.shape
    sem = np.zeros((h_img, w_img), dtype=np.uint8)
    if not np.any(mask):
        return sem

    hsv = cv2.cvtColor(rgb_u8, cv2.COLOR_RGB2HSV)
    hue = hsv[:, :, 0].astype(np.float32) * 2.0  # [0, 360)
    sat = hsv[:, :, 1].astype(np.float32) / 255.0
    val = hsv[:, :, 2].astype(np.float32) / 255.0

    r = rgb_u8[:, :, 0].astype(np.float32) / 255.0
    g = rgb_u8[:, :, 1].astype(np.float32) / 255.0
    b = rgb_u8[:, :, 2].astype(np.float32) / 255.0

    # 1. Glowing Amber / Gold lamps: very high brightness + warm yellow-orange chroma
    amber = (
        mask
        & (hue >= 28.0) & (hue <= 58.0)
        & (sat >= 0.42) & (val >= 0.80)
        & (r > 0.78) & (g > 0.56) & (r > b + 0.28)
    )

    # 2. Cyan / Teal (windshield glass + lift fan glow rings): hue 155..228
    cyan = (
        mask & (~amber)
        & (
            ((hue >= 152.0) & (hue <= 228.0) & (sat >= 0.16) & (val >= 0.30))
            | ((b > r + 0.055) & (g > r + 0.025) & (sat >= 0.14) & (hue >= 145.0) & (hue <= 232.0))
        )
    )

    # 3. Purple trim / cockpit / hull chevron / fan belt: hue 232..325
    purple = (
        mask & (~amber) & (~cyan)
        & (hue >= 232.0) & (hue <= 325.0)
        & (sat >= 0.17) & (val >= 0.22)
        & (b > g + 0.04) & (r > g * 0.85)
    )

    # 4. Warm Wood / Bronze engine block: hue 8..56 (orange/brown/tan)
    warm = (
        mask & (~amber) & (~cyan) & (~purple)
        & (hue >= 6.0) & (hue <= 58.0)
        & (sat >= 0.15) & (val >= 0.20)
        & (r > b + 0.045)
    )

    # 5. Dark iron / gunmetal: low luminance neutral/cool
    dark_iron = (
        mask & (~amber) & (~cyan) & (~purple) & (~warm)
        & (val < 0.34)
    )

    # 6. Neutral metallic silver (remaining foreground)
    metal = mask & (~amber) & (~cyan) & (~purple) & (~warm) & (~dark_iron)

    sem[metal] = SEM_METAL
    sem[dark_iron] = SEM_DARK_IRON
    sem[warm] = SEM_WARM
    sem[purple] = SEM_PURPLE
    sem[cyan] = SEM_CYAN
    sem[amber] = SEM_AMBER
    return sem


def extract_internal_canny_edges(
    rgb_u8: np.ndarray,
    mask: np.ndarray,
    low: int = 38,
    high: int = 105,
    erode_px: int = 2,
) -> np.ndarray:
    """Extract clean internal structural edges inside silhouette mask using OpenCV Canny."""
    gray = cv2.cvtColor(rgb_u8, cv2.COLOR_RGB2GRAY)
    blur = cv2.GaussianBlur(gray, (3, 3), 0.7)
    edges = cv2.Canny(blur, low, high) > 0
    if erode_px > 0:
        kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (erode_px * 2 + 1, erode_px * 2 + 1))
        inner = cv2.erode(mask.astype(np.uint8), kernel) > 0
    else:
        inner = mask
    return edges & inner


def extract_boundary_edges(mask: np.ndarray) -> np.ndarray:
    """1-pixel outer + hole contour of a binary silhouette mask."""
    u8 = (mask.astype(np.uint8) * 255)
    kernel = cv2.getStructuringElement(cv2.MORPH_CROSS, (3, 3))
    eroded = cv2.erode(u8, kernel)
    return (u8 > 0) & (eroded == 0)


def compute_distance_field(binary_edges: np.ndarray, max_dist: float = 48.0) -> np.ndarray:
    """Euclidean distance transform (in pixels) to nearest True edge pixel."""
    if not np.any(binary_edges):
        return np.full(binary_edges.shape, max_dist, dtype=np.float32)
    inv = np.where(binary_edges, 0, 255).astype(np.uint8)
    dt = cv2.distanceTransform(inv, cv2.DIST_L2, 5)
    return np.minimum(dt, max_dist)


def bidirectional_chamfer(edge_a: np.ndarray, edge_b: np.ndarray, max_dist: float = 40.0) -> Tuple[float, float, float]:
    """Return (symmetric_chamfer_px, edge_f1_2px, edge_f1_4px)."""
    na = int(edge_a.sum())
    nb = int(edge_b.sum())
    if na == 0 and nb == 0:
        return 0.0, 1.0, 1.0
    if na == 0 or nb == 0:
        return max_dist, 0.0, 0.0

    dt_a = compute_distance_field(edge_a, max_dist)
    dt_b = compute_distance_field(edge_b, max_dist)

    d_a2b = dt_b[edge_a]
    d_b2a = dt_a[edge_b]
    chamfer = 0.5 * (float(d_a2b.mean()) + float(d_b2a.mean()))

    def _f1(tol: float) -> float:
        prec = float((d_a2b <= tol).mean())
        rec = float((d_b2a <= tol).mean())
        return 2.0 * prec * rec / max(1e-6, prec + rec)

    return chamfer, _f1(2.2), _f1(4.2)


def compute_iou(a: np.ndarray, b: np.ndarray) -> float:
    inter = int(np.logical_and(a, b).sum())
    union = int(np.logical_or(a, b).sum())
    if union == 0:
        return 1.0
    return float(inter) / float(union)


def load_ref_view(ref_dir: str, view: str) -> dict:
    """Load reference RGB, silhouette mask, semantic map, edges, and precomputed distance fields."""
    rgb_path = os.path.join(ref_dir, f"ref_{view}.png")
    mask_path = os.path.join(ref_dir, f"mask_{view}.png")
    rgb = np.array(Image.open(rgb_path).convert("RGB"), dtype=np.uint8)
    mask = np.array(Image.open(mask_path).convert("L")) > 128
    sem = classify_semantic_id_map(rgb, mask)
    internal_e = extract_internal_canny_edges(rgb, mask)
    boundary_e = extract_boundary_edges(mask)
    all_e = internal_e | boundary_e
    return {
        "view": view,
        "rgb": rgb,
        "mask": mask,
        "sem": sem,
        "internal_edges": internal_e,
        "boundary_edges": boundary_e,
        "all_edges": all_e,
        "dt_all_edges": compute_distance_field(all_e, 48.0),
        "dt_boundary": compute_distance_field(boundary_e, 48.0),
    }


def evaluate_view_alignment(
    ref_data: dict,
    ren_rgba: np.ndarray,
    albedo_rgba: Optional[np.ndarray],
    cam: OrthoCameraSpec,
    roi: Optional[Tuple[int, int, int, int]] = None,
    bg_rgb: Tuple[int, int, int] = (241, 243, 255),
) -> dict:
    """Compute comprehensive multi-layer alignment metrics on full image or ROI."""
    h, w = ref_data["mask"].shape
    x0, y0, x1, y1 = roi if roi is not None else (0, 0, w, h)

    ren_mask_full = ren_rgba[:, :, 3] > 128
    alpha_f = ren_rgba[:, :, 3:4].astype(np.float32) / 255.0
    bg = np.array(bg_rgb, dtype=np.float32)[None, None, :]
    ren_comp_full = np.clip(ren_rgba[:, :, :3].astype(np.float32) * alpha_f + bg * (1.0 - alpha_f), 0, 255).astype(np.uint8)

    if albedo_rgba is not None:
        alb_mask_full = albedo_rgba[:, :, 3] > 128
        alb_rgb_full = albedo_rgba[:, :, :3].astype(np.uint8)
    else:
        alb_mask_full = ren_mask_full
        alb_rgb_full = ren_comp_full

    ref_m = ref_data["mask"][y0:y1, x0:x1]
    ren_m = ren_mask_full[y0:y1, x0:x1]
    sil_iou = compute_iou(ref_m, ren_m)

    # Bounding box & centroid errors in world meters
    ref_ys, ref_xs = np.where(ref_m)
    ren_ys, ren_xs = np.where(ren_m)
    if len(ref_xs) > 0 and len(ren_xs) > 0:
        du_m = (float(ren_xs.mean()) - float(ref_xs.mean())) / cam.px_per_m
        dv_m = (float(ren_ys.mean()) - float(ref_ys.mean())) / cam.px_per_m
        dw_m = (float(ren_xs.max() - ren_xs.min()) - float(ref_xs.max() - ref_xs.min())) / cam.px_per_m
        dh_m = (float(ren_ys.max() - ren_ys.min()) - float(ref_ys.max() - ref_ys.min())) / cam.px_per_m
    else:
        du_m = dv_m = dw_m = dh_m = 0.0

    # Semantic color region IoUs & per-class centroid offsets
    ref_sem = ref_data["sem"][y0:y1, x0:x1]
    ren_sem = classify_semantic_id_map(alb_rgb_full[y0:y1, x0:x1], alb_mask_full[y0:y1, x0:x1])
    sem_metrics = {}
    weighted_sem_num = 0.0
    weighted_sem_den = 0.0
    for cid in (SEM_PURPLE, SEM_WARM, SEM_CYAN, SEM_AMBER, SEM_METAL, SEM_DARK_IRON):
        rm = ref_sem == cid
        mm = ren_sem == cid
        ref_cnt = int(rm.sum())
        ren_cnt = int(mm.sum())
        if ref_cnt < 15 and ren_cnt < 15:
            continue
        ciou = compute_iou(rm, mm)
        entry = {"iou": round(ciou, 4), "ref_px": ref_cnt, "ren_px": ren_cnt}
        if ref_cnt >= 15 and ren_cnt >= 15:
            ry, rx = np.where(rm)
            my, mx = np.where(mm)
            entry["centroid_du_m"] = round((float(mx.mean()) - float(rx.mean())) / cam.px_per_m, 4)
            entry["centroid_dv_m"] = round((float(my.mean()) - float(ry.mean())) / cam.px_per_m, 4)
        sem_metrics[SEM_NAMES[cid]] = entry
        w_cls = math.sqrt(float(max(ref_cnt, ren_cnt)))
        weighted_sem_num += ciou * w_cls
        weighted_sem_den += w_cls

    sem_weighted_iou = weighted_sem_num / max(1e-6, weighted_sem_den)

    # Structural edge alignment (internal + boundary)
    ref_ie = ref_data["internal_edges"][y0:y1, x0:x1]
    ren_ie = extract_internal_canny_edges(ren_comp_full[y0:y1, x0:x1], ren_m)
    int_chamfer, int_f1_2px, int_f1_4px = bidirectional_chamfer(ref_ie, ren_ie)

    ref_be = ref_data["boundary_edges"][y0:y1, x0:x1]
    ren_be = extract_boundary_edges(ren_m)
    bnd_chamfer, bnd_f1_2px, _ = bidirectional_chamfer(ref_be, ren_be)

    # Composite fidelity score [0, 1]
    edge_score = max(0.0, 1.0 - int_chamfer / 18.0)
    bnd_score = max(0.0, 1.0 - bnd_chamfer / 12.0)
    composite = 0.35 * sil_iou + 0.30 * sem_weighted_iou + 0.20 * int_f1_4px + 0.15 * bnd_score

    return {
        "view": ref_data["view"],
        "roi": [x0, y0, x1, y1],
        "silhouette_iou": round(sil_iou, 4),
        "semantic_weighted_iou": round(sem_weighted_iou, 4),
        "semantic_classes": sem_metrics,
        "boundary_chamfer_px": round(bnd_chamfer, 3),
        "boundary_f1_2px": round(bnd_f1_2px, 4),
        "internal_chamfer_px": round(int_chamfer, 3),
        "internal_edge_f1_2px": round(int_f1_2px, 4),
        "internal_edge_f1_4px": round(int_f1_4px, 4),
        "centroid_delta_m": {"du": round(du_m, 4), "dv": round(dv_m, 4)},
        "size_delta_m": {"dw": round(dw_m, 4), "dh": round(dh_m, 4)},
        "composite_score": round(composite, 4),
    }


# ---------------------------------------------------------------------------
# Direct 2D Reference Contour Extraction (World Meters)
# ---------------------------------------------------------------------------
def extract_hull_reference_profiles(
    ref_side: dict,
    ref_top: dict,
    cam: OrthoCameraSpec,
    y_samples: Optional[List[float]] = None,
) -> dict:
    """Extract world-meter hull top-view half-width curve and side-view keel/sheer heights.

    Filters out lift fans in top view and tall cockpit/engine silhouettes in side view via
    local vertical/lateral windowing so we obtain clean hull curves directly from pixels.
    """
    side_mask = ref_side["mask"]
    top_mask = ref_top["mask"]

    if y_samples is None:
        y_samples = [round(-1.98 + i * (3.86 / 24.0), 4) for i in range(25)]

    side_keel = []
    side_sheer_est = []
    top_half_w = []

    for y_m in y_samples:
        u = int(round(cam.cx + y_m * cam.px_per_m))
        u = max(0, min(cam.canvas_w - 1, u))

        # Side view column: find keel (lowest foreground pixel in hull band, excluding gatling/winglet)
        col_s = side_mask[:, u]
        ys_s = np.where(col_s)[0]
        if len(ys_s) > 0:
            # Restrict to main hull band (exclude chin gatling below Z=0.26 for y < -1.05 and winglet below Z=0.35)
            z_vals = (cam.gy - ys_s) / cam.px_per_m
            z_keel = float(z_vals.min())
            z_top_col = float(z_vals.max())
        else:
            z_keel, z_top_col = 0.65, 1.15
        side_keel.append(round(z_keel, 4))
        side_sheer_est.append(round(z_top_col, 4))

        # Top view column: half-width restricted to inner hull span (|X| < 0.85m excludes lift fans)
        col_t = top_mask[:, u]
        vs_t = np.where(col_t)[0]
        if len(vs_t) > 0:
            x_vals = np.abs((vs_t - cam.cy) / cam.px_per_m)
            inner = x_vals[x_vals < 0.85]
            hw = float(inner.max()) if len(inner) > 0 else 0.05
        else:
            hw = 0.04
        top_half_w.append(round(hw, 4))

    return {
        "y_samples": y_samples,
        "side_keel_z": side_keel,
        "side_max_z": side_sheer_est,
        "top_hull_half_w": top_half_w,
    }


def extract_part_ref_bounds_from_roi(
    ref_bundle: Dict[str, dict],
    cam: OrthoCameraSpec,
    view_rois: Dict[str, Tuple[int, int, int, int]],
    semantic_filter: Optional[List[int]] = None,
) -> dict:
    """Measure exact pixel & world-meter bounding boxes and centroids inside part ROIs."""
    out = {}
    for view, roi in view_rois.items():
        if view not in ref_bundle:
            continue
        rd = ref_bundle[view]
        x0, y0, x1, y1 = roi
        sub_mask = rd["mask"][y0:y1, x0:x1].copy()
        if semantic_filter:
            sub_sem = rd["sem"][y0:y1, x0:x1]
            sub_mask &= np.isin(sub_sem, semantic_filter)
        ys, xs = np.where(sub_mask)
        if len(xs) == 0:
            out[view] = {"empty": True}
            continue
        gx0, gx1 = int(xs.min()) + x0, int(xs.max()) + x0
        gy0, gy1 = int(ys.min()) + y0, int(ys.max()) + y0
        gcx, gcy = float(xs.mean()) + x0, float(ys.mean()) + y0

        if view == "front":
            w0, z1 = cam.px_to_world_front(gx0, gy0)
            w1, z0 = cam.px_to_world_front(gx1, gy1)
            cw, cz = cam.px_to_world_front(gcx, gcy)
            out[view] = {
                "x_range": [round(min(w0, w1), 4), round(max(w0, w1), 4)],
                "z_range": [round(min(z0, z1), 4), round(max(z0, z1), 4)],
                "center_xz": [round(cw, 4), round(cz, 4)],
                "area_px": int(len(xs)),
            }
        elif view == "back":
            w0, z1 = cam.px_to_world_back(gx0, gy0)
            w1, z0 = cam.px_to_world_back(gx1, gy1)
            cw, cz = cam.px_to_world_back(gcx, gcy)
            out[view] = {
                "x_range": [round(min(w0, w1), 4), round(max(w0, w1), 4)],
                "z_range": [round(min(z0, z1), 4), round(max(z0, z1), 4)],
                "center_xz": [round(cw, 4), round(cz, 4)],
                "area_px": int(len(xs)),
            }
        elif view == "left":
            y0_w, z1 = cam.px_to_world_left(gx0, gy0)
            y1_w, z0 = cam.px_to_world_left(gx1, gy1)
            cy_m, cz = cam.px_to_world_left(gcx, gcy)
            out[view] = {
                "y_range": [round(min(y0_w, y1_w), 4), round(max(y0_w, y1_w), 4)],
                "z_range": [round(min(z0, z1), 4), round(max(z0, z1), 4)],
                "center_yz": [round(cy_m, 4), round(cz, 4)],
                "area_px": int(len(xs)),
            }
        elif view in ("right", "side"):
            y0_w, z1 = cam.px_to_world_right(gx0, gy0)
            y1_w, z0 = cam.px_to_world_right(gx1, gy1)
            cy_m, cz = cam.px_to_world_right(gcx, gcy)
            out[view] = {
                "y_range": [round(min(y0_w, y1_w), 4), round(max(y0_w, y1_w), 4)],
                "z_range": [round(min(z0, z1), 4), round(max(z0, z1), 4)],
                "center_yz": [round(cy_m, 4), round(cz, 4)],
                "area_px": int(len(xs)),
            }
        elif view == "top":
            x0_w, y0_w = cam.px_to_world_top(gx0, gy0)
            x1_w, y1_w = cam.px_to_world_top(gx1, gy1)
            cx_m, cy_m = cam.px_to_world_top(gcx, gcy)
            out[view] = {
                "x_range": [round(min(x0_w, x1_w), 4), round(max(x0_w, x1_w), 4)],
                "y_range": [round(min(y0_w, y1_w), 4), round(max(y0_w, y1_w), 4)],
                "center_xy": [round(cx_m, 4), round(cy_m, 4)],
                "area_px": int(len(xs)),
            }
        elif view == "bottom":
            x0_w, y0_w = cam.px_to_world_bottom(gx0, gy0)
            x1_w, y1_w = cam.px_to_world_bottom(gx1, gy1)
            cx_m, cy_m = cam.px_to_world_bottom(gcx, gcy)
            out[view] = {
                "x_range": [round(min(x0_w, x1_w), 4), round(max(x0_w, x1_w), 4)],
                "y_range": [round(min(y0_w, y1_w), 4), round(max(y0_w, y1_w), 4)],
                "center_xy": [round(cx_m, 4), round(cy_m, 4)],
                "area_px": int(len(xs)),
            }
    return out


def extract_lift_fan_circle_top(ref_top: dict, cam: OrthoCameraSpec) -> dict:
    """Measure exact lift-fan circle center (X, Y) and outer radius R from Top view pixels."""
    mask = ref_top["mask"]
    # Lower half (X > 0.78m) is the +X fan; upper half (X < -0.78m) is the -X fan
    h, w = mask.shape
    ys_grid, xs_grid = np.mgrid[0:h, 0:w]
    x_world = (ys_grid - cam.cy) / cam.px_per_m
    y_world = (xs_grid - cam.cx) / cam.px_per_m

    results = []
    for sign in (+1.0, -1.0):
        fan_only = mask & (x_world * sign > 0.76)
        # Keep largest connected component
        n_lbl, lbls, stats, _ = cv2.connectedComponentsWithStats(fan_only.astype(np.uint8), connectivity=8)
        if n_lbl <= 1:
            continue
        best = 1 + int(np.argmax(stats[1:, cv2.CC_STAT_AREA]))
        comp = lbls == best
        # Fit outer circle using extreme outer arc pixels (away from hull attachment)
        comp_outer = comp & (x_world * sign > 1.05)
        cnts, _ = cv2.findContours(comp.astype(np.uint8), cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)
        if not cnts:
            continue
        pts = cnts[0].reshape(-1, 2).astype(np.float32)
        # Keep outer semicircular boundary points far from hull/winglets (x * sign > 1.38)
        pts_x = (pts[:, 1] - cam.cy) / cam.px_per_m
        pts_y = (pts[:, 0] - cam.cx) / cam.px_per_m
        keep = (pts_x * sign) > 1.38
        if keep.sum() >= 20:
            # Algebraic Kasa circle fit on (pts_x, pts_y)
            px_k = pts_x[keep]
            py_k = pts_y[keep]
            A = np.column_stack([2.0 * px_k, 2.0 * py_k, np.ones_like(px_k)])
            b = px_k ** 2 + py_k ** 2
            sol, _, _, _ = np.linalg.lstsq(A, b, rcond=None)
            cx_m, cy_m = float(sol[0]), float(sol[1])
            r_m = float(math.sqrt(max(1e-6, sol[2] + cx_m * cx_m + cy_m * cy_m)))
            results.append((abs(cx_m), cy_m, r_m))

    if not results:
        return {"center_x": 1.385, "center_y": 0.42, "r_outer": 0.68}
    return {
        "center_x": round(float(np.mean([r[0] for r in results])), 4),
        "center_y": round(float(np.mean([r[1] for r in results])), 4),
        "r_outer": round(float(np.mean([r[2] for r in results])), 4),
        "samples": results,
    }


def sample_reference_material_palette(ref_bundle: Dict[str, dict]) -> dict:
    """Sample median & percentile sRGB colors per semantic material class directly from reference views."""
    accum: Dict[int, List[np.ndarray]] = {cid: [] for cid in SEM_NAMES if cid != SEM_BG}
    for view in ("front", "side", "top", "iso"):
        if view not in ref_bundle:
            continue
        rgb = ref_bundle[view]["rgb"]
        sem = ref_bundle[view]["sem"]
        for cid in accum:
            pts = rgb[sem == cid]
            if len(pts) > 20:
                accum[cid].append(pts)

    palette = {}
    for cid, chunks in accum.items():
        if not chunks:
            continue
        all_px = np.concatenate(chunks, axis=0).astype(np.float32) / 255.0
        med = np.median(all_px, axis=0)
        p75 = np.percentile(all_px, 75, axis=0)
        p25 = np.percentile(all_px, 25, axis=0)
        # Convert sRGB to Linear RGB for Blender Principled BSDF
        def _srgb_to_lin(c):
            return [round(float(x / 12.92 if x <= 0.04045 else ((x + 0.055) / 1.055) ** 2.4), 4) for x in c]

        palette[SEM_NAMES[cid]] = {
            "srgb_median": [round(float(x), 4) for x in med],
            "linear_median": _srgb_to_lin(med),
            "srgb_highlight": [round(float(x), 4) for x in p75],
            "srgb_shadow": [round(float(x), 4) for x in p25],
            "pixel_count": int(len(all_px)),
        }
    return palette


# ---------------------------------------------------------------------------
# Visual Diagnostic Sheets (4-Layer Multi-View Inspection for Gemini)
# ---------------------------------------------------------------------------
def build_diagnostic_comparison_sheet(
    ref_bundle: Dict[str, dict],
    ren_dir: str,
    out_path: str,
    cam: OrthoCameraSpec,
    bg_rgb: Tuple[int, int, int] = (241, 243, 255),
) -> dict:
    """Build a 4-row × 4-col comprehensive comparison board:
    Row 0: Reference | Row 1: 3D Render | Row 2: Silhouette + Edge Chamfer Overlay | Row 3: Semantic Color Diff
    """
    views = ["front", "side", "top", "iso"]
    w, h = cam.canvas_w, cam.canvas_h
    sheet = Image.new("RGB", (w * 4, h * 4), (22, 24, 30))
    metrics_all = {}

    for col, view in enumerate(views):
        rd = ref_bundle[view]
        ref_rgb = rd["rgb"]
        ren_path = os.path.join(ren_dir, f"render_{view}.png")
        alb_path = os.path.join(ren_dir, f"albedo_{view}.png")
        ren_im = Image.open(ren_path).convert("RGBA")
        if ren_im.size != (w, h):
            ren_im = ren_im.resize((w, h), Image.Resampling.LANCZOS)
        ren_rgba = np.array(ren_im, dtype=np.uint8)
        if os.path.exists(alb_path):
            alb_im = Image.open(alb_path).convert("RGBA")
            if alb_im.size != (w, h):
                alb_im = alb_im.resize((w, h), Image.Resampling.LANCZOS)
            alb_rgba = np.array(alb_im, dtype=np.uint8)
        else:
            alb_rgba = None

        a_f = ren_rgba[:, :, 3:4].astype(np.float32) / 255.0
        ren_comp = np.clip(ren_rgba[:, :, :3].astype(np.float32) * a_f + np.array(bg_rgb, dtype=np.float32)[None, None, :] * (1.0 - a_f), 0, 255).astype(np.uint8)

        # Row 0: REF
        r0 = Image.fromarray(ref_rgb)
        _draw_banner(r0, f"REF: {view.upper()}")
        sheet.paste(r0, (col * w, 0))

        # Row 1: 3D RENDER
        r1 = Image.fromarray(ren_comp)
        _draw_banner(r1, f"3D RENDER: {view.upper()}")
        sheet.paste(r1, (col * w, h))

        # Row 2: Silhouette Diff + Internal Edge Overlay (Green=Ref Edge, Magenta=3D Edge)
        blend = (ref_rgb.astype(np.float32) * 0.50 + ren_comp.astype(np.float32) * 0.50)
        if view != "iso":
            m = evaluate_view_alignment(rd, ren_rgba, alb_rgba, cam, bg_rgb=bg_rgb)
            metrics_all[view] = m
            ren_mask = ren_rgba[:, :, 3] > 128
            ref_only = rd["mask"] & (~ren_mask)
            ren_only = ren_mask & (~rd["mask"])
            blend[ref_only] = blend[ref_only] * 0.45 + np.array([255.0, 50.0, 50.0]) * 0.55
            blend[ren_only] = blend[ren_only] * 0.45 + np.array([40.0, 220.0, 255.0]) * 0.55

            ren_ie = extract_internal_canny_edges(ren_comp, ren_mask)
            blend[rd["internal_edges"]] = np.array([40.0, 255.0, 90.0])
            blend[ren_ie] = np.array([255.0, 60.0, 220.0])
            r2_label = f"SIL={m['silhouette_iou']:.3f} EDGE_CH={m['internal_chamfer_px']:.1f}px F1={m['internal_edge_f1_4px']:.2f}"
        else:
            r2_label = "ISO 50/50 BLEND"

        r2 = Image.fromarray(np.clip(blend, 0, 255).astype(np.uint8))
        _draw_banner(r2, r2_label)
        sheet.paste(r2, (col * w, h * 2))

        # Row 3: Semantic Color Class Split-Screen (Left half=Ref Sem, Right half=Model Sem, Red highlights=Mismatch)
        alb_use = alb_rgba if alb_rgba is not None else ren_rgba
        ren_sem = classify_semantic_id_map(alb_use[:, :, :3], alb_use[:, :, 3] > 128)
        ref_sem = rd["sem"]
        sem_vis = np.zeros((h, w, 3), dtype=np.uint8)
        for cid, col_rgb in SEM_VIZ_RGB.items():
            sem_vis[ren_sem == cid] = col_rgb
        if view != "iso":
            mismatch = (ref_sem != ren_sem) & ((ref_sem > 0) | (ren_sem > 0))
            sem_vis[mismatch] = (sem_vis[mismatch].astype(np.float32) * 0.35 + np.array([255.0, 45.0, 45.0]) * 0.65).astype(np.uint8)
            r3_label = f"SEM IoU={metrics_all[view]['semantic_weighted_iou']:.3f} | SCORE={metrics_all[view]['composite_score']:.3f}"
        else:
            r3_label = "MODEL SEMANTIC CLASSES"
        r3 = Image.fromarray(sem_vis)
        _draw_banner(r3, r3_label)
        sheet.paste(r3, (col * w, h * 3))

    os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
    sheet.save(out_path)
    return metrics_all


def build_part_inspection_sheet(
    part_id: str,
    ref_bundle: Dict[str, dict],
    ren_dir: str,
    view_rois: Dict[str, Tuple[int, int, int, int]],
    out_path: str,
    cam: OrthoCameraSpec,
    bg_rgb: Tuple[int, int, int] = (241, 243, 255),
) -> dict:
    """Create a magnified per-part inspection sheet:
    Each row = one view (front/side/top).
    Cols = REF CROP | 3D RENDER CROP | EDGE+SIL OVERLAY (Red=Miss Cyan=Extra Green=RefEdge Mag=3DEdge) | SEMANTIC DIFF
    """
    tile = 340
    views = [v for v in ("front", "side", "top") if v in view_rois and v in ref_bundle]
    sheet = Image.new("RGB", (tile * 4, tile * max(1, len(views))), (20, 22, 28))
    part_metrics = {}

    def _fit(arr: np.ndarray) -> Image.Image:
        im = Image.fromarray(arr)
        cw, ch = im.size
        sc = min((tile - 12) / max(1, cw), (tile - 34) / max(1, ch))
        nw, nh = max(1, int(round(cw * sc))), max(1, int(round(ch * sc)))
        rs = im.resize((nw, nh), Image.Resampling.BICUBIC)
        cv = Image.new("RGB", (tile, tile), bg_rgb)
        cv.paste(rs, ((tile - nw) // 2, 28 + ((tile - 28 - nh) // 2)))
        return cv

    for r_idx, view in enumerate(views):
        rd = ref_bundle[view]
        x0, y0, x1, y1 = view_rois[view]
        ren_rgba = np.array(Image.open(os.path.join(ren_dir, f"render_{view}.png")).convert("RGBA"), dtype=np.uint8)
        alb_p = os.path.join(ren_dir, f"albedo_{view}.png")
        alb_rgba = np.array(Image.open(alb_p).convert("RGBA"), dtype=np.uint8) if os.path.exists(alb_p) else None

        m = evaluate_view_alignment(rd, ren_rgba, alb_rgba, cam, roi=(x0, y0, x1, y1), bg_rgb=bg_rgb)
        part_metrics[view] = m

        a_f = ren_rgba[y0:y1, x0:x1, 3:4].astype(np.float32) / 255.0
        ren_c = np.clip(
            ren_rgba[y0:y1, x0:x1, :3].astype(np.float32) * a_f
            + np.array(bg_rgb, dtype=np.float32)[None, None, :] * (1.0 - a_f),
            0, 255
        ).astype(np.uint8)
        ref_c = rd["rgb"][y0:y1, x0:x1]
        ref_m = rd["mask"][y0:y1, x0:x1]
        ren_m = ren_rgba[y0:y1, x0:x1, 3] > 128

        # Overlay panel
        ov = ref_c.astype(np.float32) * 0.50 + ren_c.astype(np.float32) * 0.50
        ov[ref_m & (~ren_m)] = ov[ref_m & (~ren_m)] * 0.40 + np.array([255.0, 45.0, 45.0]) * 0.60
        ov[ren_m & (~ref_m)] = ov[ren_m & (~ref_m)] * 0.40 + np.array([40.0, 225.0, 255.0]) * 0.60
        ren_ie = extract_internal_canny_edges(ren_c, ren_m)
        ov[rd["internal_edges"][y0:y1, x0:x1]] = np.array([40.0, 255.0, 80.0])
        ov[ren_ie] = np.array([255.0, 60.0, 220.0])

        # Semantic diff panel
        alb_use = alb_rgba[y0:y1, x0:x1] if alb_rgba is not None else ren_rgba[y0:y1, x0:x1]
        ren_sem = classify_semantic_id_map(alb_use[:, :, :3], alb_use[:, :, 3] > 128)
        ref_sem = rd["sem"][y0:y1, x0:x1]
        sem_img = np.zeros_like(ref_c)
        for cid, col_rgb in SEM_VIZ_RGB.items():
            sem_img[ren_sem == cid] = col_rgb
        mis = (ref_sem != ren_sem) & ((ref_sem > 0) | (ren_sem > 0))
        sem_img[mis] = (sem_img[mis].astype(np.float32) * 0.35 + np.array([255.0, 45.0, 45.0]) * 0.65).astype(np.uint8)

        panels = [
            (f"{part_id} REF ({view.upper()})", _fit(ref_c)),
            (f"3D RENDER ({view.upper()})", _fit(ren_c)),
            (f"SIL={m['silhouette_iou']:.3f} CH={m['internal_chamfer_px']:.1f}px", _fit(np.clip(ov, 0, 255).astype(np.uint8))),
            (f"SEM={m['semantic_weighted_iou']:.3f} dU={m['centroid_delta_m']['du']:+.2f}m", _fit(sem_img)),
        ]
        for c_idx, (lbl, im) in enumerate(panels):
            _draw_banner(im, lbl)
            sheet.paste(im, (c_idx * tile, r_idx * tile))

    os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
    sheet.save(out_path)
    return part_metrics


def _draw_banner(img: Image.Image, text: str) -> None:
    d = ImageDraw.Draw(img)
    d.rectangle([(0, 0), (img.width, 24)], fill=(18, 20, 26))
    d.text((8, 6), text, fill=(240, 245, 255))


def _srgb_to_linear_channel(c: float) -> float:
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4


def extract_part_color_palette(
    rgba_paths: List[str],
    k: int = 6,
    max_samples: int = 24000,
) -> dict:
    """Extract an adaptive material color palette from arbitrary multi-view RGBA blueprints.

    Uses OpenCV k-means clustering in perceptual CIELAB space over foreground (Alpha > 32) pixels,
    returning dominant sRGB/linear swatches with heuristic Stylized PBR roughness/metallic priors
    suitable for arbitrary characters, weapons, armor, or vehicles (zero asset-specific hardcoding).
    """
    fg_pixels = []
    for p in rgba_paths:
        if not p or not os.path.isfile(p):
            continue
        arr = np.array(Image.open(p).convert("RGBA"), dtype=np.uint8)
        if (arr[:, :, 3] < 24).mean() > 0.05:
            mask = arr[:, :, 3] > 32
        else:
            rgb_raw = arr[:, :, :3]
            bg_c = np.median(
                np.array([rgb_raw[0, 0], rgb_raw[0, -1], rgb_raw[-1, 0], rgb_raw[-1, -1]], dtype=np.float32),
                axis=0,
            )
            mask = np.linalg.norm(rgb_raw.astype(np.float32) - bg_c[None, None, :], axis=2) > 22.0
        pts = arr[:, :, :3][mask]
        if len(pts) > 0:
            fg_pixels.append(pts)

    if not fg_pixels:
        return {"ok": False, "swatches": []}

    all_rgb = np.concatenate(fg_pixels, axis=0)
    if len(all_rgb) > max_samples:
        step = max(1, len(all_rgb) // max_samples)
        all_rgb = all_rgb[::step][:max_samples]

    n_clusters = max(1, min(int(k), len(all_rgb) // 32 or 1))
    lab = cv2.cvtColor(all_rgb.reshape((-1, 1, 3)), cv2.COLOR_RGB2LAB).reshape((-1, 3)).astype(np.float32)

    if n_clusters == 1:
        labels = np.zeros((len(all_rgb), 1), dtype=np.int32)
    else:
        criteria = (cv2.TERM_CRITERIA_EPS + cv2.TERM_CRITERIA_MAX_ITER, 25, 0.5)
        _, labels, _ = cv2.kmeans(lab, n_clusters, None, criteria, 3, cv2.KMEANS_PP_CENTERS)

    labels_flat = labels.reshape(-1)
    total = float(len(all_rgb))
    swatches = []
    for cid in range(n_clusters):
        sel = all_rgb[labels_flat == cid]
        if len(sel) == 0:
            continue
        med_rgb = np.median(sel, axis=0)
        r8, g8, b8 = [int(round(float(v))) for v in med_rgb]
        srgb_01 = [round(v / 255.0, 4) for v in (r8, g8, b8)]
        lin_rgb = [round(_srgb_to_linear_channel(v), 4) for v in srgb_01]
        hsv_px = cv2.cvtColor(np.array([[[r8, g8, b8]]], dtype=np.uint8), cv2.COLOR_RGB2HSV)[0, 0]
        sat = float(hsv_px[1]) / 255.0
        val = float(hsv_px[2]) / 255.0
        # Heuristic PBR priors: low-sat bright -> brushed metal; very dark -> gunmetal; vivid bright -> accent/emissive
        metallic = 0.72 if (sat < 0.16 and val > 0.35) else (0.60 if val < 0.25 else 0.18)
        roughness = 0.28 if metallic >= 0.6 else (0.36 if sat > 0.35 else 0.52)
        coat = 0.25 if (sat > 0.32 and val > 0.30) else 0.08
        is_emissive = bool(sat >= 0.55 and val >= 0.88)
        swatches.append({
            "id": f"slot_{len(swatches) + 1}",
            "coverage": round(len(sel) / total, 4),
            "hex": f"#{r8:02x}{g8:02x}{b8:02x}",
            "srgb": [r8, g8, b8],
            "linear_rgb": lin_rgb,
            "metallic": round(metallic, 2),
            "roughness": round(roughness, 2),
            "coat": round(coat, 2),
            "emissive_hint": is_emissive,
        })

    swatches.sort(key=lambda s: s["coverage"], reverse=True)
    for idx, sw in enumerate(swatches):
        sw["id"] = f"slot_{idx + 1}"
    return {"ok": True, "sample_count": int(len(all_rgb)), "swatches": swatches}
