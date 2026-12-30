#!/usr/bin/env python3
"""MorphoGem Clean-Room Orthographic Multi-View Alpha & Baseline Aligner (MIT License).

Performs:
1. Exterior border pure-white flood-fill removal -> clean straight RGBA alpha channel.
2. Enclosed interior pure-white background pocket punching (e.g. hair loops, ribbon gaps,
   armpit/ankle gaps) when bounded by dark linework contours, with anti-aliased rim cleanup.
3. Optional white-edge decontamination (`decontaminate_white`, enabled by default; disable with
   `--no-dehalo`) using OpenCV distance-transform nearest-opaque unmixing & transparent RGB bleed
   when `numpy` + `cv2` are installed (graceful fallback to pure Pillow otherwise).
4. Orthographic unified world-scale normalization & pixel-exact vertical baseline lock
   so `front`, `left`, `right`, and `back` share the exact same `topY` and `bottomY`.

Usage:
  python scripts/align_views.py \
    --front raw_front.png --left raw_left.png --right raw_right.png --back raw_back.png \
    --out-dir images/ --size 1024 --prefix part_views_01

  python scripts/align_views.py \
    --single raw_part_design.png --out-dir images/ --size 1024 --prefix part_design_01
"""
import argparse
import json
import sys
from collections import deque
from pathlib import Path
from PIL import Image

try:
    import cv2
    import numpy as np
    _HAS_CV2_NUMPY = True
except ImportError:
    cv2 = None
    np = None
    _HAS_CV2_NUMPY = False

ROLES = ('front', 'back', 'left', 'right', 'side', 'top', 'bottom', 'iso')


def split_sheet_2x2(sheet_img_or_path, layout=('iso', 'top', 'front', 'left'), *, check_part_sheet=False):
    if isinstance(layout, str):
        layout = layout.split(',')
    layout = [s.strip() for s in layout]
    if len(layout) != 4 or len(set(layout)) != 4 or not set(layout).issubset(ROLES):
        raise ValueError('Expected four distinct view roles in quadrant order')
    sheet = sheet_img_or_path if isinstance(sheet_img_or_path, Image.Image) else Image.open(sheet_img_or_path)
    gray = sheet.convert('L')

    def clear_cut(image, horizontal, radius):
        w, h = image.size[::-1] if horizontal else image.size
        mid = w // 2
        for cut in sorted(range(mid-radius+1, mid+radius+1), key=lambda x: abs(x-mid)):
            box = (0, cut-1, h, cut+1) if horizontal else (cut-1, 0, cut+1, h)
            if all(lo >= 244 for lo, _ in image.crop(box).convert('RGB').getextrema()):
                return cut
        return None

    def seam(im, horizontal=False):
        w, h = im.size
        mid, radius = w // 2, round(w * .04)
        if mid <= 5:
            raise ValueError('Sheet too small for safety margins')
        # Prefer a narrow dark rule over a broad white gutter. Ignore the
        # crossing rule and small JPEG artifacts in the consistency test.
        runs = []
        for x in range(mid-radius, mid+radius+1):
            hist = im.crop((x, 0, x+1, h)).histogram()
            tone = 'white' if sum(hist[240:]) >= .95*h else None
            if sum(hist[:110]) >= .95*h and max(sum(hist[i:i+18]) for i in range(110)) >= .9*h:
                tone = 'dark'
            if tone and runs and runs[-1][2] == tone and runs[-1][1] == x:
                runs[-1][1] += 1
            elif tone:
                runs.append([x, x+1, tone])
        thin = [r for r in runs if r[1]-r[0] <= max(4, .04*w)]
        if check_part_sheet and not any(r[2] == 'dark' for r in thin):
            # A short projecting tip can look like a narrow, 95% white
            # divider beside a much wider real gutter. Prefer the nearest
            # cut with a full background line on BOTH sides, using the
            # same RGB threshold as exterior matting. Keep every pixel.
            cut = clear_cut(sheet, horizontal, radius)
            if cut is not None:
                return cut, cut
            # Never discard the central strip of a checked sheet if the
            # foreground crosses it. Cell validation must see those pixels.
            return None
        if thin:
            a, b, tone = min(thin, key=lambda r: (r[2] != 'dark', abs(r[0]+r[1]-2*mid)))
            if tone == 'white':
                # A white gutter is empty space between silhouettes. Keep
                # padding on both sides so the cell check can distinguish a
                # real cut from an object that ends at the gutter. A dark
                # divider, by contrast, must be removed before matting.
                cut = (a + b) // 2
                return cut, cut
            return a-4, b+4
        return mid-4, mid+4

    vertical = seam(gray)
    horizontal = seam(gray.transpose(Image.Transpose.TRANSPOSE), horizontal=True)
    t, b = horizontal or (sheet.height // 2,) * 2
    if vertical is None:
        # Split each row independently only across full, empty gutters.
        # Every input pixel belongs to exactly one cell. The ordinary
        # clipping and opposite-view checks still run before any output.
        if horizontal and t == b:
            rows = [sheet.crop((0, start, sheet.width, stop)) for start, stop in ((0, t), (b, sheet.height))]
            cuts = [clear_cut(row, False, round(sheet.width * .30)) for row in rows]
            if None not in cuts:
                cells = [row.crop((x0, 0, x1, row.height)) for row, cut in zip(rows, cuts)
                         for x0, x1 in ((0, cut), (cut, row.width))]
                return dict(zip(layout, cells))
        vertical = (sheet.width // 2,) * 2
    l, r = vertical
    boxes = [(x0, y0, x1, y1) for y0, y1 in ((0, t), (b, sheet.height))
             for x0, x1 in ((0, l), (r, sheet.width))]
    return {role: sheet.crop(box) for role, box in zip(layout, boxes)}


def _configure_stdio_utf8() -> None:
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, 'reconfigure'):
            try:
                stream.reconfigure(encoding='utf-8', errors='replace')
            except Exception:
                pass


def _opaque_labels(opaque):
    # DIST_LABEL_PIXEL indexes zeroes of the input in scan order, starting at 1.
    # Keep a compact pixel index instead of expanding RGB values for the entire canvas.
    _, labels = cv2.distanceTransformWithLabels(
        1 - opaque, cv2.DIST_L2, 3, labelType=cv2.DIST_LABEL_PIXEL
    )
    pixels = np.flatnonzero(opaque)
    labels -= 1
    np.clip(labels, 0, pixels.size - 1, out=labels)
    return pixels, labels


def decontaminate_white(rgb, alpha, opaque_at: float = 0.92):
    """Remove white-background contamination from semi-transparent edges and bleed RGB.

    Unmixes the foreground color from pure white, blends with the nearest fully opaque
    pixel via Euclidean distance transform, and fills fully transparent pixels with the
    nearest opaque color to prevent 2D/3D texture filtering halos.
    """
    opaque = (alpha >= opaque_at).astype(np.uint8)
    if not opaque.any():
        return rgb.copy()
    edge = (alpha > 0.01) & (alpha < opaque_at)
    clear = alpha <= 0.01
    out = rgb.copy()
    if not (edge.any() or clear.any()):
        return out
    pixels, labels = _opaque_labels(opaque)
    colors = rgb.reshape(-1, 3)
    out[clear] = colors[pixels[labels[clear]]]
    # Only the transition band needs floating-point unmixing and blending.
    a = alpha[edge, None]
    src = rgb[edge].astype(np.float32)
    nearest = colors[pixels[labels[edge]]].astype(np.float32)
    unmixed = np.clip((src - (1.0 - a) * 255.0) / np.maximum(a, 0.08), 0.0, 255.0)
    w_near = np.clip((opaque_at - a) / 0.85, 0.0, 1.0) * 0.65 + 0.25
    blended = (nearest * w_near + unmixed * (1.0 - w_near)).astype(np.float32, copy=False)
    out[edge] = np.clip(np.round(blended), 0, 255)
    return out


def _bleed_transparent_rgba(rgba_img: Image.Image, opaque_at: int = 235) -> Image.Image:
    """Fill fully transparent pixels with nearest opaque RGB for clean texture sampling."""
    if not _HAS_CV2_NUMPY:
        return rgba_img
    arr = np.asarray(rgba_img.convert('RGBA'), dtype=np.uint8).copy()
    alpha = arr[:, :, 3]
    opaque = (alpha >= opaque_at).astype(np.uint8)
    clear = alpha <= 2
    if not clear.any():
        return Image.fromarray(arr, mode='RGBA')
    if not opaque.any():
        opaque = (alpha >= 16).astype(np.uint8)
        if not opaque.any():
            return rgba_img
    pixels, labels = _opaque_labels(opaque)
    arr[clear, :3] = arr.reshape(-1, 4)[pixels[labels[clear]], :3]
    return Image.fromarray(arr, mode='RGBA')


def _remove_white_background_pillow(rgba: Image.Image, punch_pockets: bool = True) -> Image.Image:
    """Pure-Pillow fallback background & pocket removal when numpy/cv2 are unavailable."""
    w, h = rgba.size
    px = rgba.load()

    corners = [(0, 0), (w - 1, 0), (0, h - 1), (w - 1, h - 1)]
    already_transparent = sum(1 for cx, cy in corners if px[cx, cy][3] < 16) >= 3

    visited = bytearray(w * h)

    def idx(x: int, y: int) -> int:
        return y * w + x

    # 1. Exterior flood-fill from image borders for near-white background pixels
    if not already_transparent:
        q = deque()
        for x in range(w):
            for y in (0, h - 1):
                r, g, b, a = px[x, y]
                if a > 0 and r >= 244 and g >= 244 and b >= 244:
                    i = idx(x, y)
                    if not visited[i]:
                        visited[i] = 1
                        q.append((x, y))
        for y in range(h):
            for x in (0, w - 1):
                r, g, b, a = px[x, y]
                if a > 0 and r >= 244 and g >= 244 and b >= 244:
                    i = idx(x, y)
                    if not visited[i]:
                        visited[i] = 1
                        q.append((x, y))

        while q:
            cx, cy = q.popleft()
            px[cx, cy] = (0, 0, 0, 0)
            for nx, ny in ((cx - 1, cy), (cx + 1, cy), (cx, cy - 1), (cx, cy + 1)):
                if 0 <= nx < w and 0 <= ny < h:
                    ni = idx(nx, ny)
                    if not visited[ni]:
                        r, g, b, a = px[nx, ny]
                        if a == 0 or (r >= 245 and g >= 245 and b >= 245):
                            visited[ni] = 1
                            q.append((nx, ny))
                        elif r >= 232 and g >= 232 and b >= 232:
                            lum = (r + g + b) / 3.0
                            new_a = max(0, min(255, int((246.0 - lum) / 16.0 * a)))
                            px[nx, ny] = (r, g, b, new_a)

    # 2. Scan for enclosed near-white background pockets surrounded by dark outline strokes
    if punch_pockets:
        seen_pocket = bytearray(w * h)

        def is_near_white(r: int, g: int, b: int, a: int) -> bool:
            return (
                a >= 200
                and r >= 234
                and g >= 234
                and b >= 234
                and (max(r, g, b) - min(r, g, b)) <= 18
            )

        def is_pure_core(r: int, g: int, b: int, a: int) -> bool:
            return (
                a >= 200
                and r >= 246
                and g >= 246
                and b >= 246
                and (max(r, g, b) - min(r, g, b)) <= 10
            )

        for sy in range(1, h - 1):
            for sx in range(1, w - 1):
                si = idx(sx, sy)
                if visited[si] or seen_pocket[si]:
                    continue
                r0, g0, b0, a0 = px[sx, sy]
                if not is_pure_core(r0, g0, b0, a0):
                    continue

                comp = []
                core_cnt = 0
                boundary_steps = []
                touches_edge = False
                pq = deque([(sx, sy)])
                seen_pocket[si] = 1

                while pq:
                    cx, cy = pq.popleft()
                    cr, cg, cb, ca = px[cx, cy]
                    if is_pure_core(cr, cg, cb, ca):
                        core_cnt += 1
                    comp.append((cx, cy))
                    if cx == 0 or cy == 0 or cx == w - 1 or cy == h - 1:
                        touches_edge = True
                    for nx, ny in ((cx - 1, cy), (cx + 1, cy), (cx, cy - 1), (cx, cy + 1)):
                        if 0 <= nx < w and 0 <= ny < h:
                            ni = idx(nx, ny)
                            nr, ng, nb, na = px[nx, ny]
                            if is_near_white(nr, ng, nb, na):
                                if not seen_pocket[ni]:
                                    seen_pocket[ni] = 1
                                    pq.append((nx, ny))
                            else:
                                boundary_steps.append(((cx, cy), (nx, ny)))

                # Require a pure-white core enclosed by solid dark linework (skip 1-2px AA fringe)
                n_comp = len(comp)
                if (
                    not touches_edge
                    and n_comp >= 14
                    and core_cnt >= 6
                    and (core_cnt / float(n_comp)) >= 0.18
                    and boundary_steps
                ):
                    solid_ring = []
                    for (cx, cy), (nx, ny) in boundary_steps:
                        dx, dy = nx - cx, ny - cy
                        best_lum = None
                        for step in (1, 2, 3):
                            sx2, sy2 = cx + dx * step, cy + dy * step
                            if not (0 <= sx2 < w and 0 <= sy2 < h):
                                break
                            sr, sg, sb, sa = px[sx2, sy2]
                            if sa < 120:
                                break
                            lum = (sr + sg + sb) / 3.0
                            if best_lum is None or lum < best_lum:
                                best_lum = lum
                        if best_lum is not None:
                            solid_ring.append(best_lum)

                    if len(solid_ring) >= 6:
                        dark_ratio = sum(1 for v in solid_ring if v < 165.0) / len(solid_ring)
                        sorted_ring = sorted(solid_ring)
                        med_lum = sorted_ring[len(sorted_ring) // 2]
                        req_dark = 0.60 if n_comp >= 36 else 0.72
                        if dark_ratio >= req_dark and med_lum < 155.0:
                            comp_set = set(comp)
                            for kx, ky in comp:
                                px[kx, ky] = (0, 0, 0, 0)
                            # Soft de-fringe on 1px anti-aliased neutral border around punched pocket
                            for kx, ky in comp:
                                for nx, ny in ((kx - 1, ky), (kx + 1, ky), (kx, ky - 1), (kx, ky + 1)):
                                    if 0 <= nx < w and 0 <= ny < h and (nx, ny) not in comp_set:
                                        nr, ng, nb, na = px[nx, ny]
                                        if (
                                            na > 0
                                            and nr >= 218
                                            and ng >= 218
                                            and nb >= 218
                                            and (max(nr, ng, nb) - min(nr, ng, nb)) <= 22
                                        ):
                                            lum = (nr + ng + nb) / 3.0
                                            new_a = max(0, min(255, int((244.0 - lum) / 26.0 * na)))
                                            px[nx, ny] = (nr, ng, nb, new_a)

    return rgba


def _remove_white_background_cv2(rgba: Image.Image, punch_pockets: bool = True, dehalo: bool = True) -> Image.Image:
    """OpenCV + NumPy matting with anti-aliased pocket punching and white-edge decontamination."""
    arr = np.asarray(rgba, dtype=np.uint8).copy()
    h, w = arr.shape[:2]
    rgb = arr[:, :, :3]
    alpha_u8 = arr[:, :, 3]
    r, g, b = rgb[:, :, 0], rgb[:, :, 1], rgb[:, :, 2]
    min_ch = np.minimum(np.minimum(r, g), b).astype(np.float32)

    corners = (alpha_u8[0, 0], alpha_u8[0, w - 1], alpha_u8[h - 1, 0], alpha_u8[h - 1, w - 1])
    already_transparent = sum(1 for ca in corners if int(ca) < 16) >= 3

    # 1. Exterior flood-fill from image borders for near-white background pixels
    if not already_transparent:
        is_white = (min_ch >= 244) & (alpha_u8 > 0)
        is_clear = alpha_u8 == 0
        bg_cand = is_white | is_clear
        _, labels = cv2.connectedComponents(bg_cand.astype(np.uint8), connectivity=4)
        border_labels = np.unique(
            np.concatenate([labels[0, :], labels[-1, :], labels[:, 0], labels[:, -1]])
        )
        border_labels = border_labels[border_labels != 0]
        hard_bg = np.isin(labels, border_labels) & bg_cand
        hard_fg = ~hard_bg

        fg_u8 = hard_fg.astype(np.uint8)
        kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3))
        eroded = cv2.erode(fg_u8, kernel)
        dilated = cv2.dilate(fg_u8, kernel)
        band = (dilated > 0) & (eroded == 0)

        alpha = fg_u8.astype(np.float32) * (alpha_u8.astype(np.float32) / 255.0)
        est = np.clip((252.0 - min_ch) / 68.0, 0.0, 1.0)
        matte = alpha.copy()
        matte[band] = np.where(hard_fg[band], np.maximum(est[band], 0.35), est[band] * 0.85)
        smooth = cv2.GaussianBlur(matte, (3, 3), 0.65)
        # Soften inward only: growing the silhouette changes view scale and can restore cleared alpha.
        alpha[band] = np.minimum(alpha[band], smooth[band])
    else:
        alpha = alpha_u8.astype(np.float32) / 255.0

    # 2. Match the Pillow path's near-white pockets, including small antialiased gaps.
    punched_any = False
    if punch_pockets:
        max_ch = np.maximum(np.maximum(r, g), b)
        white_pocket = (alpha >= (200.0 / 255.0)) & (min_ch >= 234) & (max_ch - min_ch <= 18)
        n_comp, comp_labels, stats, _ = cv2.connectedComponentsWithStats(
            white_pocket.astype(np.uint8), connectivity=4
        )
        pure_core = white_pocket & (min_ch >= 246)
        core_counts = np.bincount(comp_labels[pure_core], minlength=n_comp)
        hole = np.zeros((h, w), dtype=np.uint8)
        cross3 = cv2.getStructuringElement(cv2.MORPH_CROSS, (3, 3))
        rim_kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))

        for i in range(1, n_comp):
            area = int(stats[i, cv2.CC_STAT_AREA])
            if area < 14 or core_counts[i] < max(6, 0.18 * area):
                continue
            x0 = int(stats[i, cv2.CC_STAT_LEFT])
            y0 = int(stats[i, cv2.CC_STAT_TOP])
            cw = int(stats[i, cv2.CC_STAT_WIDTH])
            ch = int(stats[i, cv2.CC_STAT_HEIGHT])
            # Ignore regions touching the image border
            if x0 <= 0 or y0 <= 0 or (x0 + cw) >= w or (y0 + ch) >= h:
                continue

            pad = 3
            rx0, ry0 = max(0, x0 - pad), max(0, y0 - pad)
            rx1, ry1 = min(w, x0 + cw + pad), min(h, y0 + ch + pad)
            roi_comp = (comp_labels[ry0:ry1, rx0:rx1] == i).astype(np.uint8)
            roi_alpha = alpha[ry0:ry1, rx0:rx1]

            # Probe up to two pixels beyond the ring to see through antialiased rims.
            solid = (roi_comp == 0) & (roi_alpha >= (120.0 / 255.0))
            ring = (cv2.dilate(roi_comp, cross3) > 0) & solid
            if np.count_nonzero(ring) < 6:
                continue
            roi_lum = rgb[ry0:ry1, rx0:rx1].astype(np.float32).mean(axis=2)
            valid_lum = np.where(solid, roi_lum, 255.0).astype(np.float32)
            ring_lum = cv2.erode(valid_lum, rim_kernel)[ring]
            req_dark = 0.60 if area >= 36 else 0.72
            if np.mean(ring_lum < 165.0) >= req_dark and np.median(ring_lum) < 155.0:
                hole[ry0:ry1, rx0:rx1][roi_comp > 0] = 1
                punched_any = True

        if punched_any:
            grown = cv2.dilate(hole, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3)))
            soft = cv2.GaussianBlur(grown.astype(np.float32), (3, 3), 0.7)
            rim_est = np.clip((252.0 - min_ch) / 68.0, 0.0, 1.0)
            alpha = np.where(
                hole > 0,
                0.0,
                np.where(soft > 0, np.minimum(alpha, np.maximum(rim_est, 1.0 - soft)), alpha),
            ).astype(np.float32)
            alpha = np.clip(alpha, 0.0, 1.0)

    # 3. White-edge decontamination & nearest-opaque RGB bleed
    if dehalo:
        if (not already_transparent) or punched_any:
            out_rgb = decontaminate_white(rgb, alpha)
        else:
            out_rgb = rgb.copy()
            out_alpha_u8 = np.clip(np.round(alpha * 255.0), 0, 255).astype(np.uint8)
            return _bleed_transparent_rgba(
                Image.fromarray(np.dstack([out_rgb, out_alpha_u8]), mode='RGBA')
            )
    else:
        out_rgb = rgb.copy()
        out_rgb[alpha <= 0.004] = 0

    out_alpha_u8 = np.clip(np.round(alpha * 255.0), 0, 255).astype(np.uint8)
    return Image.fromarray(np.dstack([out_rgb, out_alpha_u8]), mode='RGBA')


def remove_white_background_and_pockets(
    img: Image.Image, punch_pockets: bool = True, dehalo: bool = True
) -> Image.Image:
    rgba = img.convert('RGBA')
    if _HAS_CV2_NUMPY:
        return _remove_white_background_cv2(rgba, punch_pockets=punch_pockets, dehalo=dehalo)
    return _remove_white_background_pillow(rgba, punch_pockets=punch_pockets)


def alpha_bbox(rgba: Image.Image, alpha_threshold: int = 16):
    alpha = rgba.getchannel('A')
    lut = [255 if i >= alpha_threshold else 0 for i in range(256)]
    mask = alpha.point(lut)
    box = mask.getbbox()
    if not box:
        raise ValueError('Image contains no opaque subject pixels after background removal.')
    return box  # (x0, y0, x1, y1)


class InvalidPartSheet(ValueError):
    """A decoded image cannot supply four complete component elevations."""


def _sheet_edge_colors(source, cleaned):
    """Remove white matte and ringing in small sheet cells before upscaling.

    Only touch RGB on a one- or two-pixel blend into a stable, saturated
    surface. Preserve the alpha used for geometry and leave authored RGBA,
    white trim, thin features and contrasting outlines alone.
    """
    if source.mode not in ('RGB', 'RGBA') or (source.mode == 'RGBA' and source.getextrema()[3][0] != 255):
        return cleaned
    raw = np.asarray(source)[:, :, :3]
    out = np.array(cleaned)
    for rotation in range(4):
        src = np.rot90(raw, rotation)
        dst = np.rot90(out, rotation)
        alpha = dst[..., 3]
        start = (alpha[:, :-1] == 0) & (alpha[:, 1:] > 0) & (alpha[:, 1:] < 255)
        # A fragmented or noisy mask has no reliable local edge. Bound
        # memory independently of the number of disconnected components.
        if np.count_nonzero(start) > 65536:
            return cleaned
        y, x = np.nonzero(start)
        x += 1
        valid = (x + 5 < alpha.shape[1])
        y, x = y[valid], x[valid]
        if not x.size:
            continue
        row = src[y[:, None], x[:, None]+np.arange(6)].astype(np.float32)
        base = np.median(row[:, 3:], axis=1)
        white = 255. - base
        valid = (white.max(axis=1) >= 96) & (np.ptp(row[:, 3:], axis=1).max(axis=1) <= 9)
        valid &= np.all(alpha[y[:, None], x[:, None]+np.arange(2, 6)] >= 245, axis=1)
        delta = row[:, :3] - base[:, None]
        blend = (delta*white[:, None]).sum(axis=2) / np.maximum((white*white).sum(axis=1, keepdims=True), 1.)
        error = np.abs(delta - blend[:, :, None]*white[:, None]).max(axis=2)
        # Require evidence of a real fractional blend, not a white line
        # followed by an abrupt transition to an unrelated pigment.
        valid &= (blend[:, 0] > .12) & (error[:, 0] <= 14)
        valid &= (blend[:, 0] - blend[:, 1] > .10) & (blend[:, 1] < .86)
        valid &= (blend[:, 0] < .85) | (blend[:, 1] > .13)
        # The first solid pixel can be a dark outline. If its outside
        # neighbour blends with white, remove the matte there alone.
        # Never thicken the dark line by copying it into a second pixel.
        stroke = row[:, 1]
        contrast = 255. - stroke
        coverage = ((255.-row[:, 0])*contrast).sum(axis=1) / np.maximum((contrast*contrast).sum(axis=1), 1.)
        outline = valid & (coverage > .12) & (coverage < .85) & (blend[:, 1] < 0.)
        outline &= (np.abs(255.-row[:, 0]-coverage[:, None]*contrast).max(axis=1) <= 10)
        dst[y[outline], x[outline], :3] = base[outline]
        valid &= ((blend[:, 1] > .08) & (error[:, 1] <= 14)) | (np.abs(delta[:, 1]).max(axis=1) <= 21)
        valid &= np.abs(delta[:, 2]).max(axis=1) <= 21
        for i in range(3):
            dst[y[valid], x[valid]+i, :3] = base[valid]
    return Image.fromarray(out)


def _check_part_cell(cleaned):
    try:
        x0, y0, x1, y1 = alpha_bbox(cleaned, 96)
    except ValueError as exc:
        raise InvalidPartSheet('empty cell') from exc
    w, h = x1 - x0, y1 - y0
    if min(cleaned.size) < 32 or min(w, h) < 3 or max(w, h) < min(cleaned.size) * .14:
        raise InvalidPartSheet('undersized subject')
    if not (0 < x0 and 0 < y0 and x1 < cleaned.width and y1 < cleaned.height):
        raise InvalidPartSheet('subject clipped by a sheet edge or gutter')


def _check_part_proportions(sizes):
    # Alignment locks elevation heights. Check for missing or unrelated cells
    # before that normalization can make bad cuts look like a complete set.
    heights = [h for _, h in sizes.values()]
    if min(heights) < .60 * max(heights):
        raise InvalidPartSheet('inconsistent elevation heights')
    for first, second in (('front', 'back'), ('left', 'right')):
        w, h = sizes[first]
        u, v = sizes[second]
        if min(w*v, u*h) < .60 * max(w*v, u*h):
            raise InvalidPartSheet('incompatible opposite silhouettes')


def align_orthographic_views(
    view_paths: dict,
    out_dir: Path,
    size: int = 1024,
    prefix: str = 'part',
    margin: float = 0.06,
    punch_pockets: bool = True,
    dehalo: bool = True,
    check_part_sheet: bool = False,
):
    if size <= 0:
        raise ValueError('Canvas size must be a positive integer.')
    if not 0.0 <= margin < 0.5:
        raise ValueError('Margin must be in the range [0, 0.5).')
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    crops = {}
    raw_sizes = {}

    for key, p in view_paths.items():
        if not p:
            continue
        source = p if isinstance(p, Image.Image) else Image.open(p)
        cleaned = remove_white_background_and_pockets(source, punch_pockets=punch_pockets, dehalo=dehalo)
        if check_part_sheet:
            _check_part_cell(cleaned)
            if dehalo and _HAS_CV2_NUMPY:
                cleaned = _sheet_edge_colors(source, cleaned)
        x0, y0, x1, y1 = alpha_bbox(cleaned)
        cropped = cleaned.crop((x0, y0, x1, y1))
        crops[key] = cropped
        if key != 'iso':
            raw_sizes[key] = cropped.size

    if not crops:
        raise ValueError('No input views provided.')
    if check_part_sheet:
        _check_part_proportions(raw_sizes)

    anchor_key = next((k for k in ROLES if k in raw_sizes), next(iter(raw_sizes), None))
    anchor_w, anchor_h = raw_sizes.get(anchor_key, (1, 1))

    # Step 1: Unified 3D orthographic world-scale normalization:
    # - Elevations (front/back/left/right/side) share Blender world height Z (`anchor_h`).
    # - Plans (top/bottom) project onto XY: width X matches front/back, depth Y
    #   matches left/right. Use one isotropic scale so bad proportions remain
    #   measurable by the view gate. Never stretch a plan to fit both axes.
    norm_dims = {}
    if anchor_key not in ('top', 'bottom'):
        for key, (cw, ch) in raw_sizes.items():
            if key in ('top', 'bottom'):
                continue
            rel_scale = anchor_h / max(1, ch)
            norm_dims[key] = (cw * rel_scale, float(anchor_h))

        side_keys = [k for k in ('left', 'right', 'side') if k in norm_dims]
        world_x = float(anchor_w)
        world_y = (sum(norm_dims[k][0] for k in side_keys) / len(side_keys)) if side_keys else None

        for key in ('top', 'bottom'):
            if key not in raw_sizes:
                continue
            cw, ch = raw_sizes[key]
            if world_y is not None and (anchor_key not in ('front', 'back') or world_y > world_x):
                rel_scale = world_y / max(1, ch)
            else:
                rel_scale = world_x / max(1, cw)
            norm_dims[key] = (cw * rel_scale, ch * rel_scale)
    else:
        for key, (cw, ch) in raw_sizes.items():
            rel_scale = anchor_h / max(1, ch)
            norm_dims[key] = (cw * rel_scale, float(anchor_h))

    # Step 2: Fit the widest/tallest normalized extent cleanly inside canvas `size * (1 - 2 * margin)`
    usable = size * (1.0 - 2.0 * margin)
    max_extent = max((max(pair) for pair in norm_dims.values()), default=1)
    global_fit = usable / max(1.0, max_extent)

    # Keep each dimension within the canvas even when rounding a very small usable area.
    locked_elev_h = max(1, min(size, int(round(anchor_h * global_fit))))
    locked_top_y = (size - locked_elev_h) // 2

    results = {}
    for key, cropped in crops.items():
        nw, nh = norm_dims.get(key, cropped.size)
        fit = usable / max(nw, nh) if key == 'iso' else global_fit
        target_w = max(1, min(size, int(round(nw * fit))))
        if key in ('top', 'bottom', 'iso'):
            target_h = max(1, min(size, int(round(nh * fit))))
            paste_y = (size - target_h) // 2
        else:
            target_h = locked_elev_h
            paste_y = locked_top_y
        resized = cropped.resize((target_w, target_h), Image.Resampling.LANCZOS)

        canvas = Image.new('RGBA', (size, size), (0, 0, 0, 0))
        paste_x = (size - target_w) // 2
        # Pasting an RGBA image with itself as the mask multiplies alpha twice in Pillow.
        # Omit the mask so resized antialiased edge alpha is preserved exactly.
        canvas.paste(resized, (paste_x, paste_y))
        if dehalo and _HAS_CV2_NUMPY:
            canvas = _bleed_transparent_rgba(canvas)

        out_file = out_dir / f'{prefix}-{key}.png'
        canvas.save(out_file, format='PNG')
        fx0, fy0, fx1, fy1 = alpha_bbox(canvas, alpha_threshold=16)
        results[key] = {
            'path': str(out_file),
            'width': size,
            'height': size,
            'bbox': [fx0, fy0, fx1, fy1],
            'leftX': fx0,
            'rightX': fx1,
            'topY': fy0,
            'bottomY': fy1,
        }

    return results


def main():
    _configure_stdio_utf8()
    parser = argparse.ArgumentParser(description='MorphoGem Orthographic Multi-View Aligner')
    parser.add_argument('--single', default='', help='Single part-design PNG/JPG (outputs <prefix>-design.png)')
    parser.add_argument('--sheet-2x2')
    parser.add_argument('--check-part-sheet', action='store_true',
                        help='Reject incomplete four-elevation sheets before writing aligned PNGs')
    parser.add_argument('--layout', default='iso,top,front,left')
    parser.add_argument('--iso')
    parser.add_argument('--front', default='', help='Front view PNG/JPG')
    parser.add_argument('--left', default='', help='Character-left view PNG/JPG')
    parser.add_argument('--right', default='', help='Character-right / side view PNG/JPG')
    parser.add_argument('--back', default='', help='Back view PNG/JPG')
    parser.add_argument('--side', default='', help='Optional 3-view side alias')
    parser.add_argument('--top', default='', help='Optional top orthographic view PNG/JPG (6-view mode)')
    parser.add_argument('--bottom', default='', help='Optional bottom orthographic view PNG/JPG (6-view mode)')
    parser.add_argument('--out-dir', required=True, help='Destination folder for aligned RGBA PNGs')
    parser.add_argument('--size', type=int, default=1024, help='Output square resolution (1024 or 2048)')
    parser.add_argument('--prefix', default='part', help='Output filename prefix (<prefix>-front.png or <prefix>-design.png)')
    parser.add_argument('--margin', type=float, default=0.06, help='Canvas margin fraction (default 0.06)')
    parser.add_argument('--keep-pockets', action='store_true', help='Disable automatic interior white-pocket punching')
    parser.add_argument('--no-dehalo', action='store_true', help='Disable white-edge decontamination and transparent RGB bleed')
    args = parser.parse_args()

    if args.check_part_sheet and (not args.sheet_2x2 or args.single or
                                  args.layout != 'front,left,right,back' or any(getattr(args, k) for k in ROLES)):
        parser.error('--check-part-sheet requires a front,left,right,back sheet without overrides')
    if args.single:
        view_map = {'design': args.single}
    else:
        if not args.front and not args.sheet_2x2:
            parser.error('provide --front, --sheet-2x2 or --single')
        view_map = split_sheet_2x2(args.sheet_2x2, args.layout,
                                   check_part_sheet=args.check_part_sheet) if args.sheet_2x2 else {}
        view_map.update({k: getattr(args, k) for k in ROLES if getattr(args, k)})

    try:
        summary = align_orthographic_views(
            view_paths=view_map,
            out_dir=Path(args.out_dir).resolve(),
            size=args.size,
            prefix=args.prefix,
            margin=args.margin,
            punch_pockets=not args.keep_pockets,
            dehalo=not args.no_dehalo,
            check_part_sheet=args.check_part_sheet,
        )
    except InvalidPartSheet as exc:
        print(json.dumps({'ok': False, 'reason': 'invalid_part_sheet', 'detail': str(exc)}))
        return
    print(json.dumps({'ok': True, 'aligned': summary}, indent=2, ensure_ascii=True))


if __name__ == '__main__':
    main()
