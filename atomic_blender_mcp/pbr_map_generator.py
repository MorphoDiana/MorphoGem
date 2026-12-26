"""Semantic PBR Map Synthesizer (Pure NumPy + PIL/Blender Fallback, Zero Hard cv2 Dependency).

Generates 4/5 differentiated PBR texture maps from a calibrated Albedo texture:
  - `T_Metallic_<prefix>.png`
  - `T_Roughness_<prefix>.png` (with noise deadzone + cavity micro-roughness)
  - `T_Bump_<prefix>.png` (band-pass detail height with flat-surface noise suppression)
  - `T_Emissive_<prefix>.png` (with connected-component size filtering to block ambient false positives)
  - `T_IceMask_<prefix>.png` (when `style_preset="ice_crystal"`)

Also provides Unicode-safe RGBA/RGB/Gray image I/O helpers (`load_image_rgba_u8`,
`save_rgb_u8`, `save_gray_u8`) that work seamlessly in both system Python (PIL)
and stock Blender Python (`bpy.data.images` with zero PIL/cv2 dependency).
"""

from __future__ import annotations

import os
from collections import deque
from pathlib import Path
from typing import Dict, Tuple

import numpy as np


def load_image_rgba_u8(path: str) -> np.ndarray:
    """Load an image file (Unicode path safe) as top-down uint8 `(H, W, 4)` RGBA."""
    abs_p = os.path.abspath(path)
    try:
        from PIL import Image

        with Image.open(abs_p) as im:
            return np.array(im.convert("RGBA"), dtype=np.uint8)
    except ImportError:
        pass

    import bpy

    img = bpy.data.images.load(abs_p, check_existing=False)
    try:
        w, h = int(img.size[0]), int(img.size[1])
        ch = int(getattr(img, "channels", 4) or 4)
        buf = np.empty(w * h * ch, dtype=np.float32)
        img.pixels.foreach_get(buf)
        arr = buf.reshape((h, w, ch))[::-1]  # Blender bottom-up -> top-down
        u8 = np.clip(np.round(arr * 255.0), 0, 255).astype(np.uint8)
        if ch == 4:
            return np.ascontiguousarray(u8)
        rgba = np.empty((h, w, 4), dtype=np.uint8)
        if ch == 3:
            rgba[:, :, :3] = u8
        else:
            rgba[:, :, :3] = u8[:, :, 0:1]
        rgba[:, :, 3] = 255
        return rgba
    finally:
        bpy.data.images.remove(img, do_unlink=True)


def save_rgb_u8(rgb_u8: np.ndarray, path: str) -> str:
    """Save top-down uint8 `(H, W, 3)` RGB array as PNG (Unicode path safe)."""
    abs_p = os.path.abspath(path)
    os.makedirs(os.path.dirname(abs_p), exist_ok=True)
    try:
        from PIL import Image

        Image.fromarray(np.ascontiguousarray(rgb_u8), mode="RGB").save(abs_p)
        return abs_p
    except ImportError:
        pass

    import bpy

    h, w = int(rgb_u8.shape[0]), int(rgb_u8.shape[1])
    im = bpy.data.images.new("_MG_TmpSaveRGB", width=w, height=h, alpha=False)
    try:
        rgba = np.empty((h, w, 4), dtype=np.float32)
        rgba[:, :, :3] = rgb_u8[::-1].astype(np.float32) / 255.0
        rgba[:, :, 3] = 1.0
        im.pixels.foreach_set(rgba.ravel())
        im.filepath_raw = abs_p
        im.file_format = "PNG"
        im.save()
    finally:
        bpy.data.images.remove(im, do_unlink=True)
    return abs_p


def save_gray_u8(gray_u8: np.ndarray, path: str) -> str:
    """Save top-down uint8 `(H, W)` grayscale array as PNG (Unicode path safe)."""
    abs_p = os.path.abspath(path)
    os.makedirs(os.path.dirname(abs_p), exist_ok=True)
    try:
        from PIL import Image

        Image.fromarray(np.ascontiguousarray(gray_u8), mode="L").save(abs_p)
        return abs_p
    except ImportError:
        pass

    rgb_u8 = np.repeat(gray_u8[:, :, None], 3, axis=2)
    return save_rgb_u8(rgb_u8, abs_p)


def _rgb_to_hsv_deg(rgb_01: np.ndarray) -> Tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Vectorized sRGB `[0,1]` -> `(Hue_deg [0,360), Sat [0,1], Val [0,1])`."""
    r = rgb_01[:, :, 0]
    g = rgb_01[:, :, 1]
    b = rgb_01[:, :, 2]
    cmax = np.maximum(np.maximum(r, g), b)
    cmin = np.minimum(np.minimum(r, g), b)
    diff = cmax - cmin

    sat = np.where(cmax > 1e-6, diff / np.maximum(1e-6, cmax), 0.0).astype(np.float32)
    val = cmax.astype(np.float32)

    safe_diff = np.maximum(1e-6, diff)
    h = np.zeros_like(val, dtype=np.float32)
    m_r = (diff > 1e-6) & (cmax == r)
    m_g = (diff > 1e-6) & (~m_r) & (cmax == g)
    m_b = (diff > 1e-6) & (~m_r) & (~m_g)
    h[m_r] = (60.0 * ((g[m_r] - b[m_r]) / safe_diff[m_r])) % 360.0
    h[m_g] = 60.0 * ((b[m_g] - r[m_g]) / safe_diff[m_g]) + 120.0
    h[m_b] = 60.0 * ((r[m_b] - g[m_b]) / safe_diff[m_b]) + 240.0
    h = np.mod(h, 360.0).astype(np.float32)
    return h, sat, val


def _box_blur(arr: np.ndarray, radius: int, passes: int = 2) -> np.ndarray:
    """Fast O(H*W) separable box blur (multi-pass approximates Gaussian smoothly) using NumPy only."""
    if radius <= 0:
        return arr.astype(np.float32)
    out = arr.astype(np.float32, copy=True)
    k = 2 * radius + 1
    inv_k = np.float32(1.0 / k)
    for _ in range(max(1, passes)):
        # Horizontal pass
        pad_x = np.pad(out, ((0, 0), (radius + 1, radius)), mode="edge")
        pad_x[:, 0] = 0.0
        cs_x = np.cumsum(pad_x, axis=1, dtype=np.float64)
        out = ((cs_x[:, k:] - cs_x[:, :-k]) * inv_k).astype(np.float32)
        # Vertical pass
        pad_y = np.pad(out, ((radius + 1, radius), (0, 0)), mode="edge")
        pad_y[0, :] = 0.0
        cs_y = np.cumsum(pad_y, axis=0, dtype=np.float64)
        out = ((cs_y[k:, :] - cs_y[:-k, :]) * inv_k).astype(np.float32)
    return out


def _morph_open_3x3(mask_bool: np.ndarray) -> np.ndarray:
    """Pure NumPy 3x3 morphological opening (erosion followed by dilation)."""
    h, w = mask_bool.shape
    pad_e = np.pad(mask_bool, ((1, 1), (1, 1)), mode="constant", constant_values=False)
    eroded = np.ones((h, w), dtype=bool)
    for dy in (0, 1, 2):
        for dx in (0, 1, 2):
            eroded &= pad_e[dy : dy + h, dx : dx + w]

    pad_d = np.pad(eroded, ((1, 1), (1, 1)), mode="constant", constant_values=False)
    dilated = np.zeros((h, w), dtype=bool)
    for dy in (0, 1, 2):
        for dx in (0, 1, 2):
            dilated |= pad_d[dy : dy + h, dx : dx + w]
    return dilated


def _filter_large_emissive_components(
    mask_bool: np.ndarray,
    max_dim_px: int,
    max_area_px: int,
) -> np.ndarray:
    """Remove oversized solid cyan blocks (e.g. ambient sky reflections on decks) while keeping thin LEDs."""
    if not np.any(mask_bool):
        return mask_bool.copy()

    try:
        import cv2

        num, lbl, stats, _ = cv2.connectedComponentsWithStats(mask_bool.astype(np.uint8), connectivity=8)
        out = mask_bool.copy()
        for ci in range(1, num):
            cw = int(stats[ci, cv2.CC_STAT_WIDTH])
            ch = int(stats[ci, cv2.CC_STAT_HEIGHT])
            carea = int(stats[ci, cv2.CC_STAT_AREA])
            if (cw > max_dim_px and ch > max_dim_px) or carea > max_area_px:
                out[lbl == ci] = False
        return out
    except ImportError:
        pass

    h, w = mask_bool.shape
    step = max(1, (max(h, w) + 255) // 256)
    if step > 1:
        # Block-OR downsample so thin LEDs remain connected, preserving area estimate
        nh = (h + step - 1) // step
        nw = (w + step - 1) // step
        pad_m = np.pad(mask_bool, ((0, nh * step - h), (0, nw * step - w)), mode="constant", constant_values=False)
        coarse = pad_m.reshape(nh, step, nw, step).any(axis=(1, 3))
    else:
        coarse = mask_bool.copy()
        nh, nw = h, w

    visited = np.zeros((nh, nw), dtype=bool)
    keep_coarse = coarse.copy()
    cys, cxs = np.where(coarse)
    cell_area = step * step
    neighbors = ((-1, -1), (-1, 0), (-1, 1), (0, -1), (0, 1), (1, -1), (1, 0), (1, 1))

    for sy, sx in zip(cys.tolist(), cxs.tolist()):
        if visited[sy, sx]:
            continue
        q = deque([(sy, sx)])
        visited[sy, sx] = True
        comp = []
        min_x = max_x = sx
        min_y = max_y = sy
        while q:
            cy, cx = q.popleft()
            comp.append((cy, cx))
            if cx < min_x:
                min_x = cx
            if cx > max_x:
                max_x = cx
            if cy < min_y:
                min_y = cy
            if cy > max_y:
                max_y = cy
            for dy, dx in neighbors:
                ny, nx = cy + dy, cx + dx
                if 0 <= ny < nh and 0 <= nx < nw and coarse[ny, nx] and not visited[ny, nx]:
                    visited[ny, nx] = True
                    q.append((ny, nx))

        bw = (max_x - min_x + 1) * step
        bh = (max_y - min_y + 1) * step
        est_area = len(comp) * cell_area
        if (bw > max_dim_px and bh > max_dim_px) or est_area > max_area_px:
            for cy, cx in comp:
                keep_coarse[cy, cx] = False

    if step == 1:
        return mask_bool & keep_coarse
    up = np.repeat(np.repeat(keep_coarse, step, axis=0), step, axis=1)[:h, :w]
    return mask_bool & up


def synthesize_pbr_maps_from_albedo(
    albedo_path: str,
    out_dir: str,
    prefix: str = "part",
    enable_emissive: bool = True,
    style_preset: str = "hard_surface",
) -> Dict[str, object]:
    """Derive differentiated PBR maps (`T_Metallic`, `T_Roughness`, `T_Bump`, `T_Emissive`,
    plus `T_IceMask` when `style_preset="ice_crystal"`) from a Stage 2 Albedo image.
    """
    out_path = Path(out_dir)
    out_path.mkdir(parents=True, exist_ok=True)

    rgba_u8 = load_image_rgba_u8(albedo_path)
    rgb = rgba_u8[:, :, :3].astype(np.float32) / 255.0
    h_img, w_img = rgb.shape[:2]

    H, S, V = _rgb_to_hsv_deg(rgb)
    L = (0.2126 * rgb[:, :, 0] + 0.7152 * rgb[:, :, 1] + 0.0722 * rgb[:, :, 2]).astype(np.float32)
    R, G, B = rgb[:, :, 0], rgb[:, :, 1], rgb[:, :, 2]

    def _to_u8(arr_01: np.ndarray) -> np.ndarray:
        return np.clip(np.round(arr_01 * 255.0), 0, 255).astype(np.uint8)

    if style_preset == "ice_crystal":
        snow_raw = np.clip((V - 0.78) / 0.12, 0.0, 1.0) * np.clip((0.26 - S) / 0.12, 0.0, 1.0)
        snow_mask = _box_blur(snow_raw, radius=2, passes=2)
        ice_mask = np.clip(1.0 - snow_mask, 0.0, 1.0)

        metallic = 0.02 * ice_mask
        l_den = _box_blur(L, radius=1, passes=2)
        l_broad = _box_blur(L, radius=4, passes=2)
        hp_ice = l_den - l_broad
        hp_clean = np.sign(hp_ice) * np.maximum(0.0, np.abs(hp_ice) - 0.015)
        rough_var = np.clip(hp_clean * 0.35, -0.03, 0.04)
        roughness = np.clip(0.18 * ice_mask + 0.84 * snow_mask + rough_var, 0.10, 0.90)

        core_glow = np.clip((S - 0.40) / 0.28, 0.0, 1.0) * ice_mask * np.clip((B - R) / 0.25, 0.0, 1.0)
        core_glow = _box_blur(core_glow, radius=3, passes=2) if enable_emissive else np.zeros_like(L)
        emissive = np.clip(rgb * core_glow[:, :, None] * 0.35, 0.0, 1.0)
        bump = np.clip(0.5 + 1.8 * hp_clean, 0.0, 1.0)

        p_met = save_gray_u8(_to_u8(metallic), str(out_path / f"T_Metallic_{prefix}.png"))
        p_rgh = save_gray_u8(_to_u8(roughness), str(out_path / f"T_Roughness_{prefix}.png"))
        p_bmp = save_gray_u8(_to_u8(bump), str(out_path / f"T_Bump_{prefix}.png"))
        p_ems = save_rgb_u8(_to_u8(emissive), str(out_path / f"T_Emissive_{prefix}.png"))
        p_ice = save_gray_u8(_to_u8(ice_mask), str(out_path / f"T_IceMask_{prefix}.png"))
        return {
            "style_preset": style_preset,
            "metallic": p_met,
            "roughness": p_rgh,
            "bump": p_bmp,
            "emissive": p_ems,
            "ice_mask": p_ice,
            "mean_metallic": round(float(metallic.mean()), 3),
            "mean_roughness": round(float(roughness.mean()), 3),
            "emissive_pct": round(float((core_glow > 0.15).mean()) * 100.0, 2),
        }

    # Hard-Surface Stylized Armor PBR Semantic Segmentation
    if enable_emissive:
        is_cyan = (B > 0.72) & (G > 0.56) & ((B - R) > 0.24) & (S > 0.36) & (V > 0.68)
        em_opened = _morph_open_3x3(is_cyan)
        max_dim_px = max(32, int(round(max(h_img, w_img) * 0.065)))
        max_area_px = max(1024, int(round(h_img * w_img * 0.0095)))
        em_filtered = _filter_large_emissive_components(em_opened, max_dim_px=max_dim_px, max_area_px=max_area_px)
        em_mask = np.clip(_box_blur(em_filtered.astype(np.float32), radius=1, passes=2), 0.0, 1.0)
        em_col = np.clip(rgb * np.array([0.85, 1.0, 1.12], dtype=np.float32)[None, None, :], 0.0, 1.0)
        emissive = em_col * em_mask[:, :, None]
    else:
        em_mask = np.zeros_like(L, dtype=np.float32)
        emissive = np.zeros_like(rgb, dtype=np.float32)

    snow_raw = np.clip((V - 0.80) / 0.10, 0.0, 1.0) * np.clip((0.18 - S) / 0.10, 0.0, 1.0) * (1.0 - em_mask)
    snow_m = _box_blur(snow_raw, radius=1, passes=2)

    hue_warm = ((H < 68.0) | (H > 315.0)).astype(np.float32)
    paint_raw = np.clip((S - 0.24) / 0.18, 0.0, 1.0) * hue_warm * (1.0 - em_mask)
    warm_brown = np.clip(((R - B) - 0.035) / 0.08, 0.0, 1.0) * (1.0 - em_mask) * np.clip((0.68 - V) / 0.2, 0.0, 1.0)
    paint_m = _box_blur(np.clip(np.maximum(paint_raw, warm_brown * 0.7), 0.0, 1.0), radius=1, passes=2)

    dark_raw = np.clip((0.36 - V) / 0.15, 0.0, 1.0) * (1.0 - paint_m) * (1.0 - em_mask)
    dark_m = _box_blur(dark_raw, radius=1, passes=2)

    rest_w = np.maximum(1e-4, 1.0 - np.clip(em_mask + snow_m + paint_m + dark_m, 0.0, 1.0))
    w_tot = em_mask + snow_m + paint_m + dark_m + rest_w
    w_em = em_mask / w_tot
    w_sn = snow_m / w_tot
    w_pt = paint_m / w_tot
    w_dk = dark_m / w_tot
    w_st = rest_w / w_tot

    metallic = np.clip(0.42 * w_st + 0.62 * w_dk + 0.14 * w_pt + 0.0 * w_sn + 0.0 * w_em, 0.0, 0.88)

    l_den = _box_blur(L, radius=1, passes=1)
    l_b5 = _box_blur(l_den, radius=2, passes=2)
    l_b13 = _box_blur(l_den, radius=5, passes=2)
    hp = 0.60 * (l_den - l_b5) + 0.40 * (l_den - l_b13)
    hp_clean = np.sign(hp) * np.maximum(0.0, np.abs(hp) - 0.018)
    micro_r = np.clip(-hp_clean * 0.45, -0.05, 0.05)

    roughness = np.clip(
        0.36 * w_st + 0.44 * w_dk + 0.42 * w_pt + 0.85 * w_sn + 0.14 * w_em + micro_r * (1.0 - w_em),
        0.10,
        0.92,
    )
    bump = np.clip(0.5 + 2.0 * hp_clean * (1.0 - w_em), 0.0, 1.0)

    p_met = save_gray_u8(_to_u8(metallic), str(out_path / f"T_Metallic_{prefix}.png"))
    p_rgh = save_gray_u8(_to_u8(roughness), str(out_path / f"T_Roughness_{prefix}.png"))
    p_bmp = save_gray_u8(_to_u8(bump), str(out_path / f"T_Bump_{prefix}.png"))
    p_ems = save_rgb_u8(_to_u8(emissive), str(out_path / f"T_Emissive_{prefix}.png"))
    return {
        "style_preset": style_preset,
        "metallic": p_met,
        "roughness": p_rgh,
        "bump": p_bmp,
        "emissive": p_ems,
        "mean_metallic": round(float(metallic.mean()), 3),
        "mean_roughness": round(float(roughness.mean()), 3),
        "emissive_pct": round(float((em_mask > 0.25).mean()) * 100.0, 2),
    }
