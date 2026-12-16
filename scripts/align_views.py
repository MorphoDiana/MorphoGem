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


def _configure_stdio_utf8() -> None:
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, 'reconfigure'):
            try:
                stream.reconfigure(encoding='utf-8', errors='replace')
            except Exception:
                pass


def decontaminate_white(rgb, alpha, opaque_at: float = 0.92):
    """Remove white-background contamination from semi-transparent edges and bleed RGB.

    Unmixes the foreground color from pure white, blends with the nearest fully opaque
    pixel via Euclidean distance transform, and fills fully transparent pixels with the
    nearest opaque color to prevent 2D/3D texture filtering halos.
    """
    src = rgb.astype(np.float32)
    opaque = (alpha >= opaque_at).astype(np.uint8)
    if int(opaque.sum()) == 0:
        return rgb.copy()
    _, labels = cv2.distanceTransformWithLabels(
        1 - opaque, cv2.DIST_L2, 3, labelType=cv2.DIST_LABEL_PIXEL
    )
    oy, ox = np.where(opaque > 0)
    idx = np.clip(labels - 1, 0, len(oy) - 1)
    nearest = src[oy[idx], ox[idx]]

    a3 = alpha[:, :, None]
    unmixed = np.clip((src - (1.0 - a3) * 255.0) / np.maximum(a3, 0.08), 0.0, 255.0)
    w_near = np.clip((opaque_at - alpha) / 0.85, 0.0, 1.0)[:, :, None] * 0.65 + 0.25
    blended = nearest * w_near + unmixed * (1.0 - w_near)

    out = src.copy()
    edge = (alpha > 0.01) & (alpha < opaque_at)
    out[edge] = blended[edge]
    clear = alpha <= 0.01
    out[clear] = nearest[clear]
    return np.clip(np.round(out), 0, 255).astype(np.uint8)


def _bleed_transparent_rgba(rgba_img: Image.Image, opaque_at: int = 235) -> Image.Image:
    """Fill fully transparent pixels with nearest opaque RGB for clean texture sampling."""
    if not _HAS_CV2_NUMPY:
        return rgba_img
    arr = np.asarray(rgba_img.convert('RGBA'), dtype=np.uint8).copy()
    alpha = arr[:, :, 3]
    opaque = (alpha >= opaque_at).astype(np.uint8)
    if int(opaque.sum()) == 0:
        opaque = (alpha >= 16).astype(np.uint8)
        if int(opaque.sum()) == 0:
            return rgba_img
    _, labels = cv2.distanceTransformWithLabels(
        1 - opaque, cv2.DIST_L2, 3, labelType=cv2.DIST_LABEL_PIXEL
    )
    oy, ox = np.where(opaque > 0)
    idx = np.clip(labels - 1, 0, len(oy) - 1)
    nearest = arr[:, :, :3][oy[idx], ox[idx]]
    clear = alpha <= 2
    arr[:, :, :3][clear] = nearest[clear]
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

    # 2. Scan for enclosed pure-white background pockets surrounded by dark outline strokes
    if punch_pockets:
        seen_pocket = bytearray(w * h)
        for sy in range(1, h - 1):
            for sx in range(1, w - 1):
                si = idx(sx, sy)
                if visited[si] or seen_pocket[si]:
                    continue
                r0, g0, b0, a0 = px[sx, sy]
                if a0 < 200 or r0 < 250 or g0 < 250 or b0 < 250:
                    continue

                comp = []
                boundary_lums = []
                touches_edge = False
                pq = deque([(sx, sy)])
                seen_pocket[si] = 1

                while pq:
                    cx, cy = pq.popleft()
                    comp.append((cx, cy))
                    if cx == 0 or cy == 0 or cx == w - 1 or cy == h - 1:
                        touches_edge = True
                    for nx, ny in ((cx - 1, cy), (cx + 1, cy), (cx, cy - 1), (cx, cy + 1)):
                        if 0 <= nx < w and 0 <= ny < h:
                            ni = idx(nx, ny)
                            if seen_pocket[ni]:
                                continue
                            nr, ng, nb, na = px[nx, ny]
                            if na >= 200 and nr >= 250 and ng >= 250 and nb >= 250:
                                seen_pocket[ni] = 1
                                pq.append((nx, ny))
                            elif na >= 120:
                                boundary_lums.append((nr + ng + nb) / 3.0)

                if not touches_edge and len(comp) >= 36 and boundary_lums:
                    dark_ratio = sum(1 for v in boundary_lums if v < 155.0) / len(boundary_lums)
                    if dark_ratio >= 0.55:
                        for kx, ky in comp:
                            px[kx, ky] = (0, 0, 0, 0)

    return rgba


def _remove_white_background_cv2(rgba: Image.Image, punch_pockets: bool = True, dehalo: bool = True) -> Image.Image:
    """OpenCV + NumPy matting with anti-aliased pocket punching and white-edge decontamination."""
    arr = np.asarray(rgba, dtype=np.uint8).copy()
    h, w = arr.shape[:2]
    rgb = arr[:, :, :3]
    alpha_u8 = arr[:, :, 3]

    corners = (alpha_u8[0, 0], alpha_u8[0, w - 1], alpha_u8[h - 1, 0], alpha_u8[h - 1, w - 1])
    already_transparent = sum(1 for ca in corners if int(ca) < 16) >= 3

    # 1. Exterior flood-fill from image borders for near-white background pixels
    if not already_transparent:
        is_white = np.all(rgb >= 244, axis=2) & (alpha_u8 > 0)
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
        min_ch = rgb.min(axis=2).astype(np.float32)
        est = np.clip((252.0 - min_ch) / 68.0, 0.0, 1.0)
        alpha[band] = np.where(hard_fg[band], np.maximum(est[band], 0.35), est[band] * 0.85)
        alpha[hard_bg & ~band] = 0.0
        smooth = cv2.GaussianBlur(alpha, (3, 3), 0.65)
        alpha[band] = smooth[band]
        alpha = np.clip(alpha, 0.0, 1.0)
    else:
        alpha = alpha_u8.astype(np.float32) / 255.0

    # 2. Scan for enclosed pure-white background pockets surrounded by dark outline strokes
    punched_any = False
    if punch_pockets:
        white_pocket = (alpha >= (200.0 / 255.0)) & np.all(rgb >= 250, axis=2)
        n_comp, comp_labels, stats, _ = cv2.connectedComponentsWithStats(
            white_pocket.astype(np.uint8), connectivity=4
        )
        hole = np.zeros((h, w), dtype=np.uint8)
        lum_full = rgb.astype(np.float32).mean(axis=2)
        cross3 = cv2.getStructuringElement(cv2.MORPH_CROSS, (3, 3))
        box3 = np.ones((3, 3), dtype=np.uint8)

        for i in range(1, n_comp):
            area = int(stats[i, cv2.CC_STAT_AREA])
            if area < 36:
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
            roi_lum = lum_full[ry0:ry1, rx0:rx1]

            # 1px exterior ring around the white pocket; use local 3x3 min luminance of opaque
            # pixels so a 1px anti-aliased gray rim between white and dark linework still detects
            # the enclosing dark outline without mis-punching white clothing or eye whites.
            ring = (cv2.dilate(roi_comp, cross3) > 0) & (roi_comp == 0) & (roi_alpha >= (120.0 / 255.0))
            if not np.any(ring):
                continue
            valid_lum = np.where((roi_alpha >= (120.0 / 255.0)) & (roi_comp == 0), roi_lum, 255.0).astype(np.float32)
            local_dark = cv2.erode(valid_lum, box3)
            dark_ratio = float(np.mean(local_dark[ring] < 155.0))
            if dark_ratio >= 0.55:
                hole[ry0:ry1, rx0:rx1][roi_comp > 0] = 1
                punched_any = True

        if punched_any:
            grown = cv2.dilate(hole, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3)))
            soft = cv2.GaussianBlur(grown.astype(np.float32), (3, 3), 0.7)
            rim_est = np.clip((252.0 - rgb.min(axis=2).astype(np.float32)) / 68.0, 0.0, 1.0)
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


def align_orthographic_views(
    view_paths: dict,
    out_dir: Path,
    size: int = 1024,
    prefix: str = 'part',
    margin: float = 0.06,
    punch_pockets: bool = True,
    dehalo: bool = True,
):
    if size <= 0:
        raise ValueError('Canvas size must be a positive integer.')
    if not 0.0 <= margin < 0.5:
        raise ValueError('Margin must be in the range [0, 0.5).')
    out_dir.mkdir(parents=True, exist_ok=True)
    crops = {}
    raw_sizes = {}

    for key, p in view_paths.items():
        if not p:
            continue
        cleaned = remove_white_background_and_pockets(
            Image.open(p), punch_pockets=punch_pockets, dehalo=dehalo
        )
        x0, y0, x1, y1 = alpha_bbox(cleaned)
        cropped = cleaned.crop((x0, y0, x1, y1))
        crops[key] = cropped
        raw_sizes[key] = (x1 - x0, y1 - y0)

    if not crops:
        raise ValueError('No input views provided.')

    anchor_key = 'front' if 'front' in crops else next(iter(crops.keys()))
    _, anchor_h = raw_sizes[anchor_key]

    # Step 1: Match every view's vertical height to anchor_h so all views share identical orthographic scale
    norm_dims = {}
    for key, (cw, ch) in raw_sizes.items():
        rel_scale = anchor_h / max(1, ch)
        norm_dims[key] = (cw * rel_scale, float(anchor_h))

    # Step 2: Fit the widest/tallest normalized extent cleanly inside canvas `size * (1 - 2 * margin)`
    usable = size * (1.0 - 2.0 * margin)
    max_extent = max([float(anchor_h)] + [nw for nw, _ in norm_dims.values()])
    global_fit = usable / max(1.0, max_extent)

    # Keep each dimension within the canvas even when rounding a very small usable area.
    target_h = max(1, min(size, int(round(anchor_h * global_fit))))
    locked_top_y = (size - target_h) // 2

    results = {}
    for key, cropped in crops.items():
        cw, ch = cropped.size
        target_w = max(1, min(size, int(round(cw * global_fit))))
        resized = cropped.resize((target_w, target_h), Image.Resampling.LANCZOS)

        canvas = Image.new('RGBA', (size, size), (0, 0, 0, 0))
        paste_x = (size - target_w) // 2
        # Direct RGBA paste preserves straight-alpha RGB on semi-transparent borders
        canvas.paste(resized, (paste_x, locked_top_y))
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
            'topY': fy0,
            'bottomY': fy1,
        }

    return results


def main():
    _configure_stdio_utf8()
    parser = argparse.ArgumentParser(description='MorphoGem Orthographic Multi-View Aligner')
    parser.add_argument('--front', required=True, help='Front view PNG/JPG')
    parser.add_argument('--left', default='', help='Character-left view PNG/JPG')
    parser.add_argument('--right', default='', help='Character-right / side view PNG/JPG')
    parser.add_argument('--back', required=True, help='Back view PNG/JPG')
    parser.add_argument('--side', default='', help='Optional 3-view side alias')
    parser.add_argument('--out-dir', required=True, help='Destination folder for aligned RGBA PNGs')
    parser.add_argument('--size', type=int, default=1024, help='Output square resolution (1024 or 2048)')
    parser.add_argument('--prefix', default='part', help='Output filename prefix (<prefix>-front.png)')
    parser.add_argument('--margin', type=float, default=0.06, help='Canvas margin fraction (default 0.06)')
    parser.add_argument('--keep-pockets', action='store_true', help='Disable automatic interior white-pocket punching')
    parser.add_argument('--no-dehalo', action='store_true', help='Disable white-edge decontamination and transparent RGB bleed')
    args = parser.parse_args()

    view_map = {'front': args.front, 'back': args.back}
    if args.left:
        view_map['left'] = args.left
    if args.right:
        view_map['right'] = args.right
    if args.side and 'side' not in view_map:
        view_map['side'] = args.side

    summary = align_orthographic_views(
        view_paths=view_map,
        out_dir=Path(args.out_dir).resolve(),
        size=args.size,
        prefix=args.prefix,
        margin=args.margin,
        punch_pockets=not args.keep_pockets,
        dehalo=not args.no_dehalo,
    )
    print(json.dumps({'ok': True, 'aligned': summary}, indent=2, ensure_ascii=False))


if __name__ == '__main__':
    main()
