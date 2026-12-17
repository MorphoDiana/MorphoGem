#!/usr/bin/env python3
"""MorphoGem Clean-Room Mask Overlay Compositor & Orthographic Head-Ratio Ruler (MIT License).

Subcommands:
  1. mask-overlay:
     Composites a character/prop concept image with a user-supplied Mask image
     (binary B/W, alpha mask, painted overlay, or multi-color ID mask) to produce
     an unmistakable visual extraction guide:
       - Target masked component stays at 100% crisp original colors.
       - Outside-mask regions are dimmed to 20% low-contrast dark slate.
       - A 3px bright cyan/rose contour outlines the exact mask boundary.

  2. ratio-ruler:
     Generates a 1024x1024 orthographic proportion chart divided into exact head
     units (0.0H .. R*H) with a neutral mannequin silhouette matching R heads tall.
"""
from __future__ import annotations

import argparse
from collections import deque
import json
import math
import sys
from pathlib import Path
from PIL import Image, ImageDraw

try:
    import numpy as np
except ImportError:  # pragma: no cover
    np = None


def parse_hex_rgb(hex_str: str) -> tuple[int, int, int]:
    s = (hex_str or '#ff3b30').strip().lstrip('#')
    if len(s) == 3:
        s = ''.join(ch * 2 for ch in s)
    if len(s) != 6:
        return (255, 59, 48)
    try:
        return (int(s[0:2], 16), int(s[2:4], 16), int(s[4:6], 16))
    except ValueError:
        return (255, 59, 48)


def extract_binary_mask(mask_img: Image.Image, mode: str, color_hex: str) -> list[int]:
    rgba = mask_img.convert('RGBA')
    w, h = rgba.size
    data = list(rgba.getdata())
    n = w * h

    mode = (mode or 'auto').lower()
    if mode == 'auto':
        transparent_cnt = sum(1 for _, _, _, a in data[::16] if a < 128)
        opaque_cnt = sum(1 for _, _, _, a in data[::16] if a >= 128)
        sample_total = max(1, transparent_cnt + opaque_cnt)
        if 0.03 <= (opaque_cnt / sample_total) <= 0.94 and transparent_cnt > 0:
            mode = 'alpha'
        else:
            # Check if colorful vs B&W
            sat_cnt = sum(1 for r, g, b, a in data[::16] if a >= 64 and (max(r, g, b) - min(r, g, b)) > 45)
            if sat_cnt / sample_total > 0.04:
                # High-saturation painted mask over dark/white background
                out = [0] * n
                for i, (r, g, b, a) in enumerate(data):
                    if a >= 64 and (max(r, g, b) - min(r, g, b)) > 40:
                        out[i] = 1
                return out
            # B&W mask: if background corners are white, dark pixels might be target unless majority is black
            corners = [data[0], data[w - 1], data[(h - 1) * w], data[n - 1]]
            corner_lum = sum((c[0] + c[1] + c[2]) / 3.0 for c in corners) / 4.0
            bright_ratio = sum(1 for r, g, b, _ in data[::16] if (r + g + b) > 380) / sample_total
            if corner_lum > 220 and bright_ratio > 0.55:
                # Black-on-white silhouette mask
                return [1 if (a >= 64 and (r + g + b) < 380) else 0 for r, g, b, a in data]
            mode = 'white'

    if mode == 'alpha':
        return [1 if a >= 96 else 0 for _, _, _, a in data]

    if mode == 'color':
        tr, tg, tb = parse_hex_rgb(color_hex)
        # Discover rival major color centroids to prevent bleeding across adjacent ID mask blocks
        buckets: dict[int, list[int]] = {}
        step = max(1, (w * h) // 40000)
        for r, g, b, a in data[::step]:
            if a < 64:
                continue
            k = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3)
            bkt = buckets.get(k)
            if bkt is None:
                buckets[k] = [1, r, g, b]
            else:
                bkt[0] += 1
                bkt[1] += r
                bkt[2] += g
                bkt[3] += b
        rivals: list[tuple[int, int, int]] = []
        for cnt, sr, sg, sb in sorted(buckets.values(), key=lambda x: -x[0])[:24]:
            mr, mg, mb = sr // cnt, sg // cnt, sb // cnt
            if (mr - tr) ** 2 + (mg - tg) ** 2 + (mb - tb) ** 2 <= 38 * 38:
                continue
            if all((mr - rr) ** 2 + (mg - rg) ** 2 + (mb - rb) ** 2 > 44 * 44 for rr, rg, rb in rivals):
                rivals.append((mr, mg, mb))

        tol_sq = 76 * 76
        out = [0] * n
        for i, (r, g, b, a) in enumerate(data):
            if a < 48:
                continue
            d_target = (r - tr) ** 2 + (g - tg) ** 2 + (b - tb) ** 2
            if d_target > tol_sq:
                continue
            if any((r - rr) ** 2 + (g - rg) ** 2 + (b - rb) ** 2 < d_target for rr, rg, rb in rivals):
                continue
            out[i] = 1
        return out

    # Default 'white': bright pixels = target component
    return [1 if (a >= 64 and (r + g + b) >= 360) else 0 for r, g, b, a in data]


def build_mask_overlay(source_path: Path, mask_path: Path, out_path: Path, mode: str, color_hex: str) -> dict:
    src = Image.open(source_path).convert('RGBA')
    w, h = src.size
    msk_raw = Image.open(mask_path).convert('RGBA')
    if msk_raw.size != (w, h):
        msk_raw = msk_raw.resize((w, h), Image.Resampling.NEAREST)

    fg = extract_binary_mask(msk_raw, mode, color_hex)
    src_px = list(src.getdata())
    out_px = [(0, 0, 0, 255)] * (w * h)

    # Dilate 3px boundary ring for unmistakable contour highlight
    radius = max(2, min(5, round(max(w, h) / 360)))
    fg_count = sum(fg)

    for y in range(h):
        row = y * w
        for x in range(w):
            i = row + x
            r, g, b, a = src_px[i]
            # Composite transparent source against neutral dark backdrop first
            if a < 255:
                af = a / 255.0
                r = int(r * af + 24 * (1.0 - af))
                g = int(g * af + 28 * (1.0 - af))
                b = int(b * af + 38 * (1.0 - af))

            if fg[i]:
                # Check if within `radius` of a non-fg pixel -> crisp inner/outer boundary
                is_edge = False
                for dy in (-radius, 0, radius):
                    ny = y + dy
                    if ny < 0 or ny >= h:
                        is_edge = True
                        break
                    for dx in (-radius, 0, radius):
                        nx = x + dx
                        if nx < 0 or nx >= w or not fg[ny * w + nx]:
                            is_edge = True
                            break
                    if is_edge:
                        break
                if is_edge:
                    out_px[i] = (0, 240, 255, 255)
                else:
                    out_px[i] = (r, g, b, 255)
            else:
                # Check immediate outer halo
                near_fg = False
                for dy in (-1, 0, 1):
                    ny = y + dy
                    if 0 <= ny < h:
                        for dx in (-1, 0, 1):
                            nx = x + dx
                            if 0 <= nx < w and fg[ny * w + nx]:
                                near_fg = True
                                break
                    if near_fg:
                        break
                if near_fg:
                    out_px[i] = (255, 45, 110, 255)
                else:
                    out_px[i] = (int(r * 0.20 + 10), int(g * 0.20 + 14), int(b * 0.22 + 22), 255)

    out_img = Image.new('RGBA', (w, h))
    out_img.putdata(out_px)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_img.save(out_path, format='PNG')
    return {
        'width': w,
        'height': h,
        'coverageRatio': round(fg_count / max(1, w * h), 4),
        'output': str(out_path),
    }


def build_ratio_ruler(ratio: float, size: int, pose: str, out_path: Path) -> dict:
    r = max(1.5, min(9.5, float(ratio)))
    s = max(512, min(2048, int(size)))
    img = Image.new('RGBA', (s, s), (255, 255, 255, 255))
    draw = ImageDraw.Draw(img)

    top_y = round(s * 0.06)
    bot_y = round(s * 0.94)
    span_h = bot_y - top_y
    head_h = span_h / r
    cx = s // 2

    # Head zone vs Body+Legs zone subtle tint bands
    chin_y = round(top_y + head_h)
    draw.rectangle([round(s * 0.14), top_y, round(s * 0.86), chin_y], fill=(232, 250, 255, 255))
    draw.rectangle([round(s * 0.14), chin_y, round(s * 0.86), bot_y], fill=(245, 248, 252, 255))

    # Stylized neutral mannequin silhouette matching R heads
    head_rx = max(14, round(head_h * (0.44 if r <= 3.5 else 0.37)))
    head_cy = round(top_y + head_h * 0.5)
    head_ry = max(16, round(head_h * 0.49))
    draw.ellipse([cx - head_rx, head_cy - head_ry, cx + head_rx, head_cy + head_ry],
                 fill=(186, 230, 253, 255), outline=(14, 116, 144, 255), width=3)

    body_total = max(24.0, span_h - head_h)
    neck_h = max(4, round(head_h * (0.08 if r <= 3.2 else 0.16)))
    shoulder_y = chin_y + neck_h
    chibi_factor = max(0.0, min(1.0, (4.2 - r) / 2.2))
    torso_frac = 0.48 * chibi_factor + 0.37 * (1.0 - chibi_factor)
    crotch_y = round(shoulder_y + (bot_y - shoulder_y) * torso_frac)

    shoulder_hw = round(head_rx * (0.95 * chibi_factor + 1.55 * (1.0 - chibi_factor)))
    hip_hw = round(head_rx * (0.92 * chibi_factor + 1.18 * (1.0 - chibi_factor)))

    # Neck
    neck_hw = max(6, round(head_rx * 0.32))
    draw.rectangle([cx - neck_hw, chin_y - 2, cx + neck_hw, shoulder_y + 4], fill=(203, 213, 225, 255))

    # Torso + Pelvis polygon
    draw.polygon([
        (cx - shoulder_hw, shoulder_y),
        (cx + shoulder_hw, shoulder_y),
        (cx + hip_hw, crotch_y),
        (cx - hip_hw, crotch_y),
    ], fill=(203, 213, 225, 255), outline=(71, 85, 105, 255))

    # Arms (T-pose or A-pose)
    arm_len = round(body_total * (0.36 * chibi_factor + 0.42 * (1.0 - chibi_factor)))
    arm_thick = max(8, round(head_rx * (0.42 * chibi_factor + 0.30 * (1.0 - chibi_factor))))
    ang = math.radians(42.0 if (pose or 't').lower() == 'a' else 4.0)
    for sign in (-1, 1):
        sx0 = cx + sign * shoulder_hw
        sy0 = shoulder_y + arm_thick // 2
        ex0 = round(sx0 + sign * math.cos(ang) * arm_len)
        ey0 = round(sy0 + math.sin(ang) * arm_len)
        draw.line([(sx0, sy0), (ex0, ey0)], fill=(180, 194, 212, 255), width=arm_thick)

    # Legs (crotch_y -> bot_y)
    leg_thick = max(10, round(hip_hw * (0.72 * chibi_factor + 0.58 * (1.0 - chibi_factor))))
    leg_offset = max(leg_thick // 2 + 3, round(hip_hw * 0.56))
    for sign in (-1, 1):
        lx = cx + sign * leg_offset
        draw.line([(lx, crotch_y), (lx, bot_y - 2)], fill=(180, 194, 212, 255), width=leg_thick)

    # Horizontal Head-Unit Grid Lines (0H .. ceil(R)H + exact R*H baseline)
    whole_steps = int(math.floor(r + 1e-6))
    for k in range(0, whole_steps + 1):
        yk = round(top_y + k * head_h)
        is_crown = (k == 0)
        is_chin = (k == 1)
        color = (225, 29, 72, 255) if (is_crown or is_chin) else (100, 116, 139, 255)
        width = 3 if (is_crown or is_chin) else 2
        draw.line([(round(s * 0.06), yk), (round(s * 0.94), yk)], fill=color, width=width)
        lbl = f'{k}.0H (CROWN)' if is_crown else (f'1.0H (CHIN)' if is_chin else f'{k}.0H')
        draw.text((round(s * 0.065), max(4, yk - 14)), lbl, fill=color)

    # Exact Feet Soles line (R * H)
    draw.line([(round(s * 0.06), bot_y), (round(s * 0.94), bot_y)], fill=(225, 29, 72, 255), width=3)
    draw.text((round(s * 0.065), bot_y + 4), f'{r:g}H (FEET SOLES)  |  HEAD = 1/{r:g} TOTAL HEIGHT', fill=(225, 29, 72, 255))

    out_path.parent.mkdir(parents=True, exist_ok=True)
    img.save(out_path, format='PNG')
    return {'ratio': r, 'size': s, 'output': str(out_path)}


def _parse_bbox(raw) -> tuple[float, float, float, float] | None:
    if raw is None:
        return None
    if isinstance(raw, str):
        parts = [p.strip() for p in raw.split(',') if p.strip()]
    elif isinstance(raw, (list, tuple)):
        parts = list(raw)
    else:
        return None
    if len(parts) != 4:
        return None
    try:
        vals = [max(0.0, min(1.0, float(v))) for v in parts]
    except Exception:
        return None
    x0, y0, x1, y1 = vals
    if x1 <= x0 + 0.005 or y1 <= y0 + 0.005:
        return None
    return (x0, y0, x1, y1)


def _composite_checkerboard(im: Image.Image, cell: int = 16) -> Image.Image:
    rgba = im.convert('RGBA')
    w, h = rgba.size
    bg = Image.new('RGBA', (w, h), (22, 28, 42, 255))
    draw = ImageDraw.Draw(bg)
    for y in range(0, h, cell):
        row_odd = (y // cell) & 1
        for x in range(0, w, cell):
            if ((x // cell) + row_odd) & 1:
                draw.rectangle([x, y, min(w - 1, x + cell - 1), min(h - 1, y + cell - 1)], fill=(34, 42, 62, 255))
    return Image.alpha_composite(bg, rgba)


def _fit_into_box(im: Image.Image, target_w: int, target_h: int, fill_rgba=(16, 22, 34, 255), checkerboard: bool = False) -> Image.Image:
    base_src = _composite_checkerboard(im) if checkerboard else im.convert('RGBA')
    sw, sh = max(1, base_src.width), max(1, base_src.height)
    scale = min((target_w - 8) / sw, (target_h - 8) / sh)
    nw = max(1, int(round(sw * scale)))
    nh = max(1, int(round(sh * scale)))
    resized = base_src.resize((nw, nh), Image.Resampling.LANCZOS)
    canvas = Image.new('RGBA', (target_w, target_h), fill_rgba)
    px = (target_w - nw) // 2
    py = (target_h - nh) // 2
    canvas.paste(resized, (px, py))
    return canvas


def _draw_locator_image(src_im: Image.Image, bbox: tuple[float, float, float, float] | None, label: str = '') -> Image.Image:
    base = _composite_checkerboard(src_im) if src_im.mode == 'RGBA' else src_im.convert('RGBA')
    w, h = base.size
    if bbox is None:
        out = base.copy()
        draw = ImageDraw.Draw(out)
        if label:
            draw.rectangle([6, 6, min(w - 6, 6 + len(label) * 8 + 14), 26], fill=(15, 23, 42, 230), outline=(56, 189, 248, 255), width=1)
            draw.text((12, 10), label, fill=(226, 232, 240, 255))
        return out

    x0 = max(0, min(w - 2, int(round(bbox[0] * w))))
    y0 = max(0, min(h - 2, int(round(bbox[1] * h))))
    x1 = max(x0 + 2, min(w, int(round(bbox[2] * w))))
    y1 = max(y0 + 2, min(h, int(round(bbox[3] * h))))

    dimmed = Image.eval(base.convert('RGB'), lambda v: int(v * 0.45 + 10)).convert('RGBA')
    crop = base.crop((x0, y0, x1, y1))
    dimmed.paste(crop, (x0, y0))
    draw = ImageDraw.Draw(dimmed)
    bw = max(3, round(max(w, h) / 220))
    draw.rectangle([x0, y0, x1 - 1, y1 - 1], outline=(255, 59, 48, 255), width=bw)
    if label:
        tag_y = max(4, y0 - 20)
        tag_w = min(w - 6, x0 + len(label) * 7 + 14)
        draw.rectangle([x0, tag_y, max(x0 + 48, tag_w), min(h - 2, tag_y + 18)], fill=(220, 38, 38, 245))
        draw.text((x0 + 5, tag_y + 3), label, fill=(255, 255, 255, 255))
    return dimmed


def _build_cropped_square(src_im: Image.Image, bbox: tuple[float, float, float, float] | None, size: int = 1024, pad: float = 0.12) -> Image.Image:
    base = _composite_checkerboard(src_im) if src_im.mode == 'RGBA' else src_im.convert('RGBA')
    w, h = base.size
    if bbox is None:
        return _fit_into_box(base, size, size)
    bx0, by0, bx1, by1 = bbox
    bw = max(0.01, bx1 - bx0)
    bh = max(0.01, by1 - by0)
    px0 = max(0, int(math.floor((bx0 - bw * pad) * w)))
    py0 = max(0, int(math.floor((by0 - bh * pad) * h)))
    px1 = min(w, int(math.ceil((bx1 + bw * pad) * w)))
    py1 = min(h, int(math.ceil((by1 + bh * pad) * h)))
    cropped = base.crop((px0, py0, max(px0 + 2, px1), max(py0 + 2, py1)))
    return _fit_into_box(cropped, size, size)


def build_bbox_guide(source_path: Path, bbox_raw: str, out_crop: Path | None, out_locator: Path | None, size: int = 1024, pad: float = 0.12, label: str = 'TARGET') -> dict:
    src = Image.open(source_path)
    bbox = _parse_bbox(bbox_raw)
    res = {'ok': True, 'bbox': list(bbox) if bbox else None}
    if out_locator is not None:
        loc_im = _draw_locator_image(src, bbox, label=label)
        out_locator.parent.mkdir(parents=True, exist_ok=True)
        loc_im.save(out_locator, format='PNG')
        res['locator_path'] = str(out_locator)
    if out_crop is not None:
        crop_im = _build_cropped_square(src, bbox, size=max(256, min(2048, int(size))), pad=float(pad))
        out_crop.parent.mkdir(parents=True, exist_ok=True)
        crop_im.save(out_crop, format='PNG')
        res['crop_path'] = str(out_crop)
    return res


def build_split_audit_board(
    source_path: Path,
    design_path: Path,
    out_path: Path,
    part_id: str = 'part',
    rev: str = 'v1',
    threshold: float = 85.0,
    source_bbox_raw: str = '',
    guide_views_json: Path | None = None,
    guide_bboxes_json: Path | None = None,
) -> dict:
    src_im = Image.open(source_path) if source_path.is_file() else Image.new('RGBA', (512, 512), (20, 26, 38, 255))
    des_im = Image.open(design_path) if design_path.is_file() else Image.new('RGBA', (512, 512), (20, 26, 38, 255))
    src_bbox = _parse_bbox(source_bbox_raw)

    guide_views = {}
    if guide_views_json and guide_views_json.is_file():
        try:
            raw_gv = json.loads(guide_views_json.read_text(encoding='utf-8'))
            if isinstance(raw_gv, dict):
                guide_views = {k: Path(v) for k, v in raw_gv.items() if isinstance(v, str) and Path(v).is_file()}
        except Exception:
            guide_views = {}

    guide_bboxes = {}
    if guide_bboxes_json and guide_bboxes_json.is_file():
        try:
            raw_gb = json.loads(guide_bboxes_json.read_text(encoding='utf-8'))
            if isinstance(raw_gb, dict):
                for k, v in raw_gb.items():
                    pb = _parse_bbox(v)
                    if pb:
                        guide_bboxes[k] = pb
        except Exception:
            guide_bboxes = {}

    col_w = 512
    tile_h = 512
    header_h = 68
    board_w = col_w * 3
    board_h = header_h + tile_h
    board = Image.new('RGBA', (board_w, board_h), (14, 19, 30, 255))
    draw = ImageDraw.Draw(board)

    # Header bar
    draw.rectangle([0, 0, board_w - 1, header_h - 1], fill=(15, 23, 42, 255))
    draw.text((14, 10), f'SPLIT STRUCTURAL AUDIT | {part_id} ({rev}) | Target >= {threshold:.0f}%', fill=(241, 245, 249, 255))
    col_titles = [
        'COL 1: WHOLE/SOURCE LOCATOR',
        'COL 2: DUAL REF (ORTHO + CROP)',
        f'COL 3: SPLIT CANDIDATE ({rev})',
    ]
    for ci, ct in enumerate(col_titles):
        cx = ci * col_w + 14
        draw.text((cx, 40), ct, fill=(94, 234, 212, 255))

    # Column 1: Whole-Views or Source Locator
    primary_gv = next((k for k in ('front', 'left', 'right', 'side', 'back') if k in guide_views), None)
    top_gv = 'top' if 'top' in guide_views else ('back' if primary_gv != 'back' and 'back' in guide_views else None)
    if primary_gv and top_gv:
        im1 = _fit_into_box(_draw_locator_image(Image.open(guide_views[primary_gv]), guide_bboxes.get(primary_gv), f'GUIDE {primary_gv.upper()}'), col_w, tile_h // 2)
        im2 = _fit_into_box(_draw_locator_image(Image.open(guide_views[top_gv]), guide_bboxes.get(top_gv), f'GUIDE {top_gv.upper()}'), col_w, tile_h // 2)
        board.paste(im1, (0, header_h))
        board.paste(im2, (0, header_h + tile_h // 2))
    elif primary_gv:
        im1 = _fit_into_box(_draw_locator_image(Image.open(guide_views[primary_gv]), guide_bboxes.get(primary_gv), f'GUIDE {primary_gv.upper()}'), col_w, tile_h // 2)
        im2 = _fit_into_box(_draw_locator_image(src_im, src_bbox, 'SOURCE'), col_w, tile_h // 2)
        board.paste(im1, (0, header_h))
        board.paste(im2, (0, header_h + tile_h // 2))
    else:
        col1 = _fit_into_box(_draw_locator_image(src_im, src_bbox, 'SOURCE LOCATOR'), col_w, tile_h)
        board.paste(col1, (0, header_h))

    # Column 2: Dual Reference (Ortho Crop + High-Res Source Crop)
    if primary_gv:
        gv_im = Image.open(guide_views[primary_gv])
        ortho_crop = _build_cropped_square(gv_im, guide_bboxes.get(primary_gv), size=512, pad=0.14)
        ortho_half = _fit_into_box(ortho_crop, col_w, tile_h // 2)
        src_crop = _build_cropped_square(src_im, src_bbox, size=512, pad=0.12)
        src_half = _fit_into_box(src_crop, col_w, tile_h // 2)
        board.paste(ortho_half, (col_w, header_h))
        board.paste(src_half, (col_w, header_h + tile_h // 2))
    else:
        col2 = _build_cropped_square(src_im, src_bbox, size=col_w, pad=0.12)
        board.paste(col2, (col_w, header_h))

    # Column 3: Split Candidate over checkerboard
    col3 = _fit_into_box(des_im, col_w, tile_h, checkerboard=True)
    board.paste(col3, (col_w * 2, header_h))

    # Crisp borders
    draw.line([(col_w, 0), (col_w, board_h)], fill=(51, 65, 85, 255), width=2)
    draw.line([(col_w * 2, 0), (col_w * 2, board_h)], fill=(51, 65, 85, 255), width=2)
    draw.line([(0, header_h), (board_w, header_h)], fill=(51, 65, 85, 255), width=2)

    out_path.parent.mkdir(parents=True, exist_ok=True)
    board.save(out_path, format='PNG')
    return {'ok': True, 'board_path': str(out_path), 'width': board_w, 'height': board_h}


def _extract_fg_mask(im: Image.Image) -> tuple[np.ndarray, np.ndarray]:
    """Extract `(comp_rgba_u8, mask_bool)` handling transparent alpha, white-studio bg, and tiny 1x1 fixtures."""
    rgba = im.convert('RGBA')
    arr = np.array(rgba, dtype=np.uint8)
    h, w = arr.shape[:2]
    if w <= 4 or h <= 4:
        mask = arr[:, :, 3] >= 32
        if not mask.any():
            mask = np.ones((h, w), dtype=bool)
        return arr, mask

    alpha = arr[:, :, 3]
    trans_ratio = float((alpha < 24).mean())
    if trans_ratio >= 0.03:
        mask = alpha >= 32
    else:
        corners = np.array([arr[0, 0, :3], arr[0, -1, :3], arr[-1, 0, :3], arr[-1, -1, :3]], dtype=np.float32)
        bg = np.median(corners, axis=0)
        dist = np.linalg.norm(arr[:, :, :3].astype(np.float32) - bg[None, None, :], axis=2)
        mask = (alpha >= 32) & (dist > 22.0)
        if float(mask.mean()) < 0.002 and float((alpha >= 32).mean()) > 0.90:
            # Solid filled test frame without background border
            lums = arr[:, :, :3].mean(axis=2)
            if float((lums < 245).mean()) > 0.01:
                mask = lums < 245
    return arr, mask


def _tight_bbox(mask: np.ndarray) -> tuple[int, int, int, int]:
    ys, xs = np.where(mask)
    if len(xs) == 0:
        h, w = mask.shape
        return (0, 0, max(1, w), max(1, h))
    return (int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1)


def _resize_mask_bool(mask_crop: np.ndarray, tw: int, th: int) -> np.ndarray:
    im = Image.fromarray((mask_crop.astype(np.uint8) * 255), mode='L')
    rs = im.resize((max(1, int(tw)), max(1, int(th))), Image.Resampling.BILINEAR)
    return np.array(rs, dtype=np.uint8) >= 120


def _dilate_1px(m: np.ndarray) -> np.ndarray:
    h, w = m.shape
    out = m.copy()
    if h > 1:
        out[1:, :] |= m[:-1, :]
        out[:-1, :] |= m[1:, :]
    if w > 1:
        out[:, 1:] |= m[:, :-1]
        out[:, :-1] |= m[:, 1:]
    return out


def _fit_pair_crops(crop_a: np.ndarray, crop_b: np.ndarray, grid: int = 128, match_mode: str = 'elev') -> tuple[np.ndarray, np.ndarray]:
    """Fit two tight-cropped binary masks into a shared `grid x grid` frame preserving relative aspect differences."""
    ha, wa = crop_a.shape
    hb, wb = crop_b.shape
    if match_mode == 'elev':
        # Both elevation views should span the same vertical height; scale widths relative to height
        asp_a = wa / max(1.0, ha)
        asp_b = wb / max(1.0, hb)
        max_asp = max(1.0, asp_a, asp_b)
        nh = max(8, int(round((grid - 8) / max_asp)))
        nw_a = max(4, min(grid - 4, int(round(nh * asp_a))))
        nw_b = max(4, min(grid - 4, int(round(nh * asp_b))))
        ra = _resize_mask_bool(crop_a, nw_a, nh)
        rb = _resize_mask_bool(crop_b, nw_b, nh)
        ga = np.zeros((grid, grid), dtype=bool)
        gb = np.zeros((grid, grid), dtype=bool)
        ya = (grid - nh) // 2
        xa = (grid - nw_a) // 2
        xb = (grid - nw_b) // 2
        ga[ya:ya + nh, xa:xa + nw_a] = ra
        gb[ya:ya + nh, xb:xb + nw_b] = rb
        return ga, gb

    # Plan pair (`top`, `bottom`): align width = 1.0 and preserve Y/X aspect ratio difference
    asp_a = ha / max(1.0, wa)  # H/W
    asp_b = hb / max(1.0, wb)
    max_asp = max(1.0, asp_a, asp_b)
    nw = max(8, int(round((grid - 8) / max_asp)))
    nh_a = max(4, min(grid - 4, int(round(nw * asp_a))))
    nh_b = max(4, min(grid - 4, int(round(nw * asp_b))))
    ra = _resize_mask_bool(crop_a, nw, nh_a)
    rb = _resize_mask_bool(crop_b, nw, nh_b)
    ga = np.zeros((grid, grid), dtype=bool)
    gb = np.zeros((grid, grid), dtype=bool)
    xa = (grid - nw) // 2
    ya = (grid - nh_a) // 2
    yb = (grid - nh_b) // 2
    ga[ya:ya + nh_a, xa:xa + nw] = ra
    gb[yb:yb + nh_b, xa:xa + nw] = rb
    return ga, gb


def _mask_iou_pct(a: np.ndarray, b: np.ndarray) -> float:
    inter = int((a & b).sum())
    union = int((a | b).sum())
    if union == 0:
        return 100.0
    return 100.0 * inter / float(union)


def _caliper_16_pct(a: np.ndarray, b: np.ndarray) -> float:
    h, w = a.shape
    rows = np.linspace(2, max(2, h - 3), 16).astype(int)
    scores = []
    for y in rows:
        xa = np.where(a[y])[0]
        xb = np.where(b[y])[0]
        if len(xa) == 0 and len(xb) == 0:
            scores.append(1.0)
        elif len(xa) == 0 or len(xb) == 0:
            scores.append(0.0)
        else:
            la, ra = int(xa.min()), int(xa.max())
            lb, rb = int(xb.min()), int(xb.max())
            wa, wb = ra - la + 1, rb - lb + 1
            width_sim = 1.0 - abs(wa - wb) / float(max(1, w))
            pos_sim = 1.0 - (abs(la - lb) + abs(ra - rb)) / float(max(2, 2 * w))
            scores.append(max(0.0, 0.55 * width_sim + 0.45 * pos_sim))
    return 100.0 * (sum(scores) / max(1, len(scores)))


def _diff_overlay_tile(a: np.ndarray, b: np.ndarray, tile_w: int, tile_h: int, title: str, badge: str, alert_text: str = '') -> Image.Image:
    h, w = a.shape
    rgb = np.full((h, w, 3), (18, 24, 38), dtype=np.uint8)
    both = a & b
    only_a = a & (~b)
    only_b = b & (~a)
    rgb[both] = (52, 211, 153)
    rgb[only_a] = (248, 113, 113)
    rgb[only_b] = (56, 189, 248)
    im = Image.fromarray(rgb, mode='RGB').convert('RGBA')
    tile = _fit_into_box(im, tile_w, tile_h, fill_rgba=(16, 22, 34, 255))
    draw = ImageDraw.Draw(tile)
    draw.rectangle([4, 4, tile_w - 5, 42], fill=(15, 23, 42, 225), outline=(51, 65, 85, 255), width=1)
    draw.text((10, 8), title[:44], fill=(226, 232, 240, 255))
    draw.text((10, 24), badge[:48], fill=(94, 234, 212, 255))
    if alert_text:
        draw.rectangle([6, tile_h - 32, tile_w - 7, tile_h - 6], fill=(185, 28, 28, 235), outline=(254, 202, 202, 255), width=1)
        draw.text((12, tile_h - 25), alert_text[:46], fill=(255, 255, 255, 255))
    return tile


def _count_unpunched_white_pockets(rgba_arr: np.ndarray) -> tuple[int, int]:
    """Detect enclosed pure-white background holes bounded by dark linework that were not punched transparent."""
    h, w = rgba_arr.shape[:2]
    if h <= 8 or w <= 8:
        return (0, 0)
    r = rgba_arr[:, :, 0].astype(np.int16)
    g = rgba_arr[:, :, 1].astype(np.int16)
    b = rgba_arr[:, :, 2].astype(np.int16)
    a = rgba_arr[:, :, 3]
    sat = np.maximum(np.maximum(r, g), b) - np.minimum(np.minimum(r, g), b)
    near_white = (a >= 200) & (r >= 234) & (g >= 234) & (b >= 234) & (sat <= 18)
    pure_core = (a >= 200) & (r >= 246) & (g >= 246) & (b >= 246) & (sat <= 10)
    ys, xs = np.where(pure_core)
    if len(xs) < 14:
        return (0, 0)

    seen = [[False] * w for _ in range(h)]
    nw_list = near_white.tolist()
    pc_list = pure_core.tolist()
    a_list = a.tolist()
    lum_list = ((r + g + b) / 3.0).tolist()

    pocket_count = 0
    total_white_px = 0
    for y_raw, x_raw in zip(ys.tolist(), xs.tolist()):
        if y_raw <= 0 or y_raw >= h - 1 or x_raw <= 0 or x_raw >= w - 1:
            continue
        if seen[y_raw][x_raw]:
            continue
        q = deque([(x_raw, y_raw)])
        seen[y_raw][x_raw] = True
        comp = []
        core_cnt = 0
        bsteps = []
        touches = False
        while q:
            cx, cy = q.popleft()
            if pc_list[cy][cx]:
                core_cnt += 1
            comp.append((cx, cy))
            if cx == 0 or cy == 0 or cx == w - 1 or cy == h - 1:
                touches = True
            for nx, ny in ((cx - 1, cy), (cx + 1, cy), (cx, cy - 1), (cx, cy + 1)):
                if 0 <= nx < w and 0 <= ny < h:
                    if nw_list[ny][nx]:
                        if not seen[ny][nx]:
                            seen[ny][nx] = True
                            q.append((nx, ny))
                    else:
                        bsteps.append(((cx, cy), (nx, ny)))

        n_comp = len(comp)
        if touches or n_comp < 14 or core_cnt < 6 or (core_cnt / float(n_comp)) < 0.18 or not bsteps:
            continue

        solid_ring = []
        for (cx, cy), (nx, ny) in bsteps:
            dx, dy = nx - cx, ny - cy
            best_lum = None
            for step in (1, 2, 3):
                sx2, sy2 = cx + dx * step, cy + dy * step
                if not (0 <= sx2 < w and 0 <= sy2 < h):
                    break
                if a_list[sy2][sx2] < 120:
                    break
                l_val = lum_list[sy2][sx2]
                if best_lum is None or l_val < best_lum:
                    best_lum = l_val
            if best_lum is not None:
                solid_ring.append(best_lum)

        if len(solid_ring) >= 6:
            dark_ratio = sum(1 for v in solid_ring if v < 165.0) / len(solid_ring)
            sr_sorted = sorted(solid_ring)
            med_lum = sr_sorted[len(sr_sorted) // 2]
            req_dark = 0.60 if n_comp >= 36 else 0.72
            if dark_ratio >= req_dark and med_lum < 155.0:
                pocket_count += 1
                total_white_px += n_comp

    return (pocket_count, total_white_px)


def _tight_crop_rgba(rgba_arr: np.ndarray, bbox: list[int], size: int = 128) -> np.ndarray:
    x0, y0, x1, y1 = bbox
    crop_im = Image.fromarray(rgba_arr[y0:y1, x0:x1], mode='RGBA').resize((size, size), Image.Resampling.LANCZOS)
    return np.array(crop_im, dtype=np.uint8)


def _erode_2px(mask: np.ndarray) -> np.ndarray:
    cur = mask.copy()
    for _ in range(2):
        er = np.zeros_like(cur, dtype=bool)
        if cur.shape[0] > 2 and cur.shape[1] > 2:
            er[1:-1, 1:-1] = (
                cur[1:-1, 1:-1]
                & cur[:-2, 1:-1]
                & cur[2:, 1:-1]
                & cur[1:-1, :-2]
                & cur[1:-1, 2:]
            )
        cur = er
    return cur


def _reference_comparison(path, projection, loaded, stats):
    """Screen for contradictions, not identity. Alpha says nothing about camera pose."""
    result = {'status': 'unavailable', 'reason': 'no_reference', 'projection': projection,
              'background': None, 'crop_risk': None, 'per_view': {}}
    if path is None:
        return result
    with Image.open(path) as image:
        rgba, mask = _extract_fg_mask(image)
    h, w = mask.shape
    x0, y0, x1, y1 = _tight_bbox(mask)
    transparent = float((rgba[:, :, 3] < 24).mean()) >= 0.03
    result.update(status='inconclusive', background='transparent' if transparent else 'opaque_or_uncertain',
                  crop_risk=min(x0, y0, w - x1, h - y1) <= 1 if transparent and mask.any() else None)
    if not transparent:
        return dict(result, reason='no_reliable_alpha')
    if min(x1 - x0, y1 - y0) < 12 or int(mask.sum()) < 100:
        return dict(result, reason='insufficient_foreground')
    if result['crop_risk']:
        return dict(result, reason='possible_crop')
    if projection == 'perspective':
        return dict(result, reason='perspective_not_comparable')

    def palette(arr, bbox):
        # Bounded sampling; ignore transparent RGB and antialiased borders.
        patch = _tight_crop_rgba(arr, bbox, 96)
        colors = patch[:, :, :3][patch[:, :, 3] >= 192].astype(np.float32)
        if len(colors) < 100:
            return None
        center = np.median(colors, axis=0)
        coverage = float((np.linalg.norm(colors - center, axis=1) <= 48).mean())
        return center, coverage

    ref_palette = palette(rgba, [x0, y0, x1, y1])
    if ref_palette is None:
        return dict(result, reason='insufficient_opaque_pixels')
    ref_color, ref_share = ref_palette
    result.update(bbox=[x0, y0, x1, y1], median_rgb=ref_color.tolist(), dominant_share=round(ref_share, 3))
    for key in ('front', 'back', 'side', 'left', 'right'):
        if key not in loaded:
            continue
        arr, fg = loaded[key]
        st = stats[key]
        a, b, c, d = st['bbox']
        if not st['alpha_mask'] or min(a, b, st['w'] - c, st['h'] - d) <= 1 or min(c - a, d - b) < 12:
            return dict(result, reason=f'unreliable_{key}_mask')
        colors = palette(arr, st['bbox'])
        if colors is None:
            return dict(result, reason=f'insufficient_{key}_pixels')
        color, share = colors
        ga, gb = _fit_pair_crops(mask[y0:y1, x0:x1], fg[b:d, a:c])
        iou = max(_mask_iou_pct(ga, gb), _mask_iou_pct(ga, np.fliplr(gb)))
        distance = float(np.linalg.norm(ref_color - color))
        # Different lighting, pose, or a different visible face alone is not a contradiction.
        conflict = (iou < 84 and distance > 150 and min(ref_share, share) >= 0.75
                    and min(float(np.ptp(ref_color)), float(np.ptp(color))) >= 65
                    and float(np.linalg.norm((ref_color - ref_color.mean()) - (color - color.mean()))) > 140)
        result['per_view'][key] = {'silhouette_iou_pct': round(iou, 1), 'color_distance_rgb': round(distance, 1),
                                   'median_rgb': color.tolist(), 'dominant_share': round(share, 3), 'conflict': conflict}
    # Unknown projection: require independent color AND silhouette disagreement in every elevation.
    mismatch = all(v['conflict'] for v in result['per_view'].values())
    return dict(result, status='mismatch' if mismatch else 'compared',
                reason='joint_color_and_shape_conflict' if mismatch else 'no_conclusive_conflict')


def _three_view_geometry(loaded, stats, row_w, pair, defects):
    """Depth is independent of front width. Only occupied Z levels must agree."""
    side = next(k for k in ('side', 'left', 'right') if k in stats)
    fs, ss = stats['front'], stats[side]
    result = {'side_key': side, 'side_bbox': ss['bbox'], 'front_back_iou_pct': pair['mirror_iou_pct']}

    def report(code, view, cause, fix, blocking=True):
        defects.append({'code': code, 'view': view, 'bbox': stats[view]['bbox'], 'blocking': blocking,
                        'severity': 0.9 if blocking else 0.55, 'cause': cause, 'fixAction': fix})

    if pair['mirror_iou_pct'] < 72 and not pair['wrong_orientation']:
        report('FRONT_BACK_GEOMETRY_MISMATCH', 'back', f'Mirrored back vs front IoU={pair["mirror_iou_pct"]}%.',
               'Match the front silhouette and width at the same elevation scale.')
    if ss['bw'] < 4 or ss['bh'] < 8 or ss['fg_ratio'] > 0.99:
        report('SIDE_DEGENERATE', side, f'Unresolved side silhouette: {ss["bw"]}x{ss["bh"]} px, fill={ss["fg_ratio"]:.3f}.',
               'Supply a higher resolution side with a visible transparent margin.')
    pf, pb, ps = (row_w[k] > 0.02 for k in ('front', 'back', side))
    bad = np.flatnonzero((pf == pb) & (pf != ps)).tolist()
    result['inconsistent_z_bins_32_top_down'] = bad
    if len(bad) >= 4:
        report('SIDE_Z_GAP', side, f'Side occupancy differs from both front and back in 32 top-down Z bins: {bad}.',
               'Check missing or extra side bands at the listed heights; preserve real gaps.')
    # A plain sphere or box may legitimately have identical projections. Flag only detailed copies for review.
    if abs(fs['aspect'] / ss['aspect'] - 1) < 0.02 and fs['alpha_mask'] and ss['alpha_mask']:
        front = _tight_crop_rgba(loaded['front'][0], fs['bbox'])
        profile = _tight_crop_rgba(loaded[side][0], ss['bbox'])
        inner = _erode_2px(front[:, :, 3] >= 192)
        if inner.sum() >= 100 and front[inner, :3].std(axis=0).max() > 20:
            diff = min(float(np.abs(front.astype(float) - candidate).mean()) for candidate in (profile, np.fliplr(profile)))
            result['front_side_rgba_mae'] = round(diff, 2)
            if diff < 1:
                report('SIDE_FRONT_CLONE', side, f'Near-identical detailed front and side crops (RGBA MAE={diff:.2f}).',
                       'Verify side-specific features against the reference; symmetry may be legitimate.', False)
    return result


def build_views_audit_board(
    views_json: Path,
    out_board: Path,
    out_metrics: Path | None = None,
    design_path: Path | None = None,
    part_id: str = 'part',
    part_name: str = '',
    threshold: float = 85.0,
    symmetry_x: bool = False,
    reference_projection: str = 'unknown',
) -> dict:
    if np is None:
        raise RuntimeError('NumPy is required for views-audit-board.')
    raw_map = json.loads(views_json.read_text(encoding='utf-8'))
    views_order = [k for k in ('front', 'back', 'left', 'right', 'side', 'top', 'bottom') if k in raw_map]
    keys = set(views_order)
    elevations = {'front', 'back', 'left', 'right'}
    if not (keys in (elevations, elevations | {'top', 'bottom'}) or
            (len(keys) == 3 and {'front', 'back'} <= keys and keys & {'left', 'right', 'side'})):
        raise ValueError('Incomplete views: expected front, back and one side, or a complete 4/6-view set.')

    loaded = {}
    crops = {}
    stats = {}
    fg_masks = {}
    for vk in views_order:
        with Image.open(raw_map[vk]) as im:
            if min(im.size) < 8:
                raise ValueError(f'{vk}: insufficient resolution for views audit ({im.size}).')
            rgba_arr, mask = _extract_fg_mask(im)
        h, w = mask.shape
        x0, y0, x1, y1 = _tight_bbox(mask)
        bw, bh = max(1, x1 - x0), max(1, y1 - y0)
        loaded[vk] = (rgba_arr, mask)
        fg_masks[vk] = mask
        crops[vk] = mask[y0:y1, x0:x1]
        stats[vk] = {
            'w': w, 'h': h,
            'bbox': [x0, y0, x1, y1],
            'nx0': x0 / float(max(1, w)),
            'ny0': y0 / float(max(1, h)),
            'nx1': x1 / float(max(1, w)),
            'ny1': y1 / float(max(1, h)),
            'nw': bw / float(max(1, w)),
            'nh': bh / float(max(1, h)),
            'bw': bw, 'bh': bh,
            'aspect': bw / float(bh),
            'fg_ratio': float(mask.mean()),
            'alpha_mask': float((rgba_arr[:, :, 3] < 24).mean()) >= 0.03,
        }

    auto_defects = []
    suspect_set = set()
    unpunched_white_px = {}
    for vk, st in stats.items():
        if st['w'] > 4 and st['h'] > 4 and st['fg_ratio'] < 0.002:
            auto_defects.append({
                'code': 'EMPTY_OR_BLANK_VIEW', 'blocking': True,
                'severity': 0.95,
                'view': vk,
                'cause': f'View {vk} foreground ratio is near zero ({st["fg_ratio"]:.4f}).',
                'fixAction': f'Regenerate {vk} with crisp opaque silhouette aligned to front.',
            })
            suspect_set.add(vk)
        if st['w'] > 8 and st['h'] > 8:
            p_cnt, p_px = _count_unpunched_white_pockets(loaded[vk][0])
            unpunched_white_px[vk] = int(p_px)
            if p_px >= 400:
                auto_defects.append({
                    'code': 'UNPUNCHED_WHITE_POCKETS',
                    'severity': 0.72,
                    'view': vk,
                    'cause': f'View {vk} retains {p_cnt} enclosed opaque white background pockets ({p_px}px).',
                    'fixAction': 'Re-run scripts/align_views.py without --keep-pockets to punch enclosed interior white background holes.',
                })
                suspect_set.add(vk)

    # 1. Opposite-pair mirror consistency (35%)
    pair_details = {}
    pair_scores = []
    right_key = 'right' if 'right' in crops else ('side' if ('side' in crops and 'left' in crops) else None)

    def eval_pair(pair_name: str, ka: str, kb: str, flip_mode: str, err_code: str, bad_views: list[str], fix_msg: str):
        nonlocal pair_scores
        match_mode = 'plan' if flip_mode == 'flip_y' else 'elev'
        ga, gb = _fit_pair_crops(crops[ka], crops[kb], grid=128, match_mode=match_mode)
        gb_expected = np.flip(gb, axis=0) if flip_mode == 'flip_y' else np.flip(gb, axis=1)
        m_iou = _mask_iou_pct(ga, gb_expected)
        u_iou = _mask_iou_pct(ga, gb)
        fx_iou = _mask_iou_pct(ga, np.flip(gb, axis=1)) if flip_mode == 'flip_y' else 0.0
        cal = _caliper_16_pct(ga, gb_expected)

        wrong_dir = False
        if flip_mode == 'flip_y':
            wrong_dir = (max(u_iou, fx_iou) > m_iou + 8.0) and (m_iou < 84.0)
        else:
            wrong_dir = (u_iou > m_iou + 8.0) and (m_iou < 84.0)

        p_score = max(0.0, (0.70 * m_iou + 0.30 * cal) - (25.0 if wrong_dir else 0.0))
        if wrong_dir:
            auto_defects.append({
                'code': err_code,
                'severity': 0.95,
                'view': bad_views[0],
                'cause': f'{ka} vs {kb}: expected {flip_mode} IoU={m_iou:.1f}% < unflipped IoU={u_iou:.1f}%.',
                'fixAction': fix_msg,
            })
            for bv in bad_views:
                suspect_set.add(bv)

        pair_details[pair_name] = {
            'mirror_iou_pct': round(m_iou, 1),
            'unflipped_iou_pct': round(u_iou, 1),
            'caliper_16_pct': round(cal, 1),
            'wrong_orientation': bool(wrong_dir),
            'pair_score_pct': round(p_score, 1),
            '_ga': ga,
            '_gb_expected': gb_expected,
        }
        pair_scores.append(p_score)

    if 'front' in crops and 'back' in crops:
        eval_pair(
            'front_back', 'front', 'back', 'flip_x', 'BACK_NOT_MIRRORED', ['back'],
            'Regenerate back view cleanly horizontally mirrored vs front asymmetrical details.'
        )
    if 'left' in crops and right_key:
        eval_pair(
            'left_right', 'left', right_key, 'flip_x', 'SIDE_MIRROR_NOT_FLIPPED', [right_key],
            f'Fix {right_key} view: object front (-Y) must face screen RIGHT (-->) horizontally mirrored vs left (<--).'
        )
    if 'top' in crops and 'bottom' in crops:
        eval_pair(
            'top_bottom', 'top', 'bottom', 'flip_y', 'TOP_BOTTOM_AXIS_FLIPPED', ['bottom'],
            'Fix bottom view orientation: Blender Ctrl+NumPad 7 requires front facing UP and X matching front without left/right mirror.'
        )

    mirror_pair_score_pct = sum(pair_scores) / len(pair_scores) if pair_scores else 100.0

    # 2. 3D Visual Hull Cross-View Reprojection Consistency (30%)
    N = 64
    canon = {}
    if 'front' in crops:
        canon['front'] = _resize_mask_bool(crops['front'], N, N)
    if 'back' in crops:
        canon['back'] = np.flip(_resize_mask_bool(crops['back'], N, N), axis=1)
    if 'left' in crops:
        canon['left'] = _resize_mask_bool(crops['left'], N, N)
    rk_hull = 'right' if 'right' in crops else ('side' if 'side' in crops else None)
    if rk_hull:
        canon[rk_hull] = np.flip(_resize_mask_bool(crops[rk_hull], N, N), axis=1)
    if 'top' in crops:
        canon['top'] = np.flip(_resize_mask_bool(crops['top'], N, N), axis=0)
    if 'bottom' in crops:
        canon['bottom'] = _resize_mask_bool(crops['bottom'], N, N)

    def _carve_hull(cm: dict) -> np.ndarray:
        v = np.ones((N, N, N), dtype=bool)
        if 'front' in cm:
            v &= _dilate_1px(cm['front'])[:, None, :]
        if 'back' in cm:
            v &= _dilate_1px(cm['back'])[:, None, :]
        if 'left' in cm:
            v &= _dilate_1px(cm['left'])[:, :, None]
        if rk_hull and rk_hull in cm:
            v &= _dilate_1px(cm[rk_hull])[:, :, None]
        if 'top' in cm:
            v &= _dilate_1px(cm['top'])[None, :, :]
        if 'bottom' in cm:
            v &= _dilate_1px(cm['bottom'])[None, :, :]
        return v

    hull = _carve_hull(canon)
    reproj_planes = {
        'xz': hull.any(axis=1),
        'yz': hull.any(axis=2),
        'xy': hull.any(axis=0),
    }

    reproj_pct = {}
    orphan_maps = {}
    for vk, cm_v in canon.items():
        plane = reproj_planes['xz'] if vk in ('front', 'back') else (reproj_planes['xy'] if vk in ('top', 'bottom') else reproj_planes['yz'])
        fg_cnt = int(cm_v.sum())
        if fg_cnt == 0:
            reproj_pct[vk] = 0.0
            orphan_maps[vk] = cm_v.copy()
        else:
            hit_cnt = int((cm_v & plane).sum())
            reproj_pct[vk] = 100.0 * hit_cnt / float(fg_cnt)
            orphan_maps[vk] = cm_v & (~plane)
            if reproj_pct[vk] < 82.0:
                if vk != 'front' or len(canon) <= 2:
                    suspect_set.add(vk)

    # Check if top view was rotated 90deg or vertically flipped (front facing UP instead of DOWN)
    if 'top' in canon and 'front' in canon and ('left' in canon or rk_hull in canon):
        top_score_cur = reproj_pct.get('top', 100.0)
        if top_score_cur < 82.0:
            base_no_top = _carve_hull({k: v for k, v in canon.items() if k not in ('top', 'bottom')})
            xy_no_top = _dilate_1px(base_no_top.any(axis=0))
            raw_top = _resize_mask_bool(crops['top'], N, N)
            cand_alt = [
                ('flipped vertical (front facing UP)', raw_top),
                ('rotated 90deg', np.rot90(raw_top, 1)),
                ('rotated -90deg', np.rot90(raw_top, 3)),
            ]
            best_lbl, best_pct = '', top_score_cur
            for lbl, alt_m in cand_alt:
                pct = 100.0 * int((alt_m & xy_no_top).sum()) / float(max(1, int(alt_m.sum())))
                if pct > best_pct:
                    best_pct = pct
                    best_lbl = lbl
            if best_lbl and best_pct >= top_score_cur + 12.0:
                auto_defects.append({
                    'code': 'TOP_ORIENTATION_WRONG',
                    'severity': 0.90,
                    'view': 'top',
                    'cause': f'Top view fits 3D hull significantly better if {best_lbl} ({best_pct:.1f}% vs {top_score_cur:.1f}%).',
                    'fixAction': 'Regenerate top (Blender NumPad 7): X axis matches front left-to-right, front faces DOWN (bottom of image).',
                })
                suspect_set.add('top')

    visual_hull_consistency_pct = sum(reproj_pct.values()) / max(1, len(reproj_pct))

    # 3. XYZ Bounding-Box & Baseline Closure (20%)
    elev_keys = [k for k in ('front', 'back', 'left', 'right', 'side') if k in stats]
    xyz_terms = []
    canvas_z_align_pct = 100.0
    if len(elev_keys) >= 2:
        top_ys = [stats[k]['ny0'] for k in elev_keys]
        bot_ys = [stats[k]['ny1'] for k in elev_keys]
        nhs = [stats[k]['nh'] for k in elev_keys]
        top_sp = max(top_ys) - min(top_ys)
        bot_sp = max(bot_ys) - min(bot_ys)
        h_sp = max(nhs) - min(nhs)
        canvas_z_align_pct = 100.0 * max(0.0, 1.0 - 2.5 * (top_sp + bot_sp) - 1.5 * h_sp)
        xyz_terms.append(canvas_z_align_pct)
        if canvas_z_align_pct < 82.0:
            worst_z = max(elev_keys, key=lambda k: abs(stats[k]['ny0'] - stats[elev_keys[0]]['ny0']) + abs(stats[k]['ny1'] - stats[elev_keys[0]]['ny1']))
            auto_defects.append({
                'code': 'Z_LEVEL_MISALIGNED', 'blocking': canvas_z_align_pct < 60.0,
                'bbox': stats[worst_z]['bbox'],
                'severity': 0.80,
                'view': worst_z,
                'cause': f'Elevation baseline spread too large (canvas_z_align={canvas_z_align_pct:.1f}%, outlier={worst_z}).',
                'fixAction': f'Re-align {worst_z} height/baseline with front and run align_views.py across all views.',
            })
            if worst_z != 'front':
                suspect_set.add(worst_z)

    x_fb_match_pct = 100.0
    if 'front' in stats and 'back' in stats:
        af, ab = stats['front']['aspect'], stats['back']['aspect']
        x_fb_match_pct = 100.0 * min(af, ab) / max(1e-5, max(af, ab))
        xyz_terms.append(x_fb_match_pct)

    y_lr_match_pct = 100.0
    if 'left' in stats and rk_hull in stats:
        al, ar = stats['left']['aspect'], stats[rk_hull]['aspect']
        y_lr_match_pct = 100.0 * min(al, ar) / max(1e-5, max(al, ar))
        xyz_terms.append(y_lr_match_pct)

    top_aspect_closure_pct = None
    expected_xy = None
    actual_xy = None
    if 'top' in stats and ('front' in stats or 'back' in stats) and ('left' in stats or rk_hull in stats):
        ax_list = [stats[k]['aspect'] for k in ('front', 'back') if k in stats]
        ay_list = [stats[k]['aspect'] for k in ('left', 'right', 'side') if k in stats]
        mean_ax = sum(ax_list) / len(ax_list)
        mean_ay = sum(ay_list) / len(ay_list)
        expected_xy = mean_ax / max(1e-5, mean_ay)
        actual_xy = stats['top']['aspect']
        top_aspect_closure_pct = 100.0 * min(actual_xy, expected_xy) / max(1e-5, max(actual_xy, expected_xy))
        xyz_terms.append(top_aspect_closure_pct)

        # Also check canvas pixel scale ratio consistency
        fb_nw = sum(stats[k]['nw'] for k in ('front', 'back') if k in stats) / len([k for k in ('front', 'back') if k in stats])
        lr_nw = sum(stats[k]['nw'] for k in ('left', 'right', 'side') if k in stats) / len([k for k in ('left', 'right', 'side') if k in stats])
        top_nw_match = 100.0 * min(stats['top']['nw'], fb_nw) / max(1e-5, max(stats['top']['nw'], fb_nw))
        top_nh_match = 100.0 * min(stats['top']['nh'], lr_nw) / max(1e-5, max(stats['top']['nh'], lr_nw))
        xyz_terms.append(0.5 * (top_nw_match + top_nh_match))

        inv_closure = 100.0 * min(1.0 / max(1e-5, actual_xy), expected_xy) / max(1e-5, max(1.0 / max(1e-5, actual_xy), expected_xy))
        if top_aspect_closure_pct < 76.0 and inv_closure > top_aspect_closure_pct + 12.0 and (abs(expected_xy - 1.0) > 0.14 or abs(actual_xy - 1.0) > 0.14):
            auto_defects.append({
                'code': 'XYZ_ASPECT_MISMATCH',
                'severity': 0.85,
                'view': 'top',
                'cause': f'Top view X:Y aspect={actual_xy:.2f} contradicts F/L expected {expected_xy:.2f} (1/aspect closure={inv_closure:.1f}%).',
                'fixAction': 'Fix top view orientation/aspect so horizontal X width matches front and vertical Y depth matches left/right.',
            })
            suspect_set.add('top')

    xyz_box_closure_pct = sum(xyz_terms) / len(xyz_terms) if xyz_terms else 100.0

    # 4. Z-Slice Height Profile Consistency (15%)
    z_terms = []
    def _row_widths(mask_64: np.ndarray) -> np.ndarray:
        # Downsample 64 rows to 32 rows, fraction of row occupied
        return mask_64.reshape(32, 2, 64).mean(axis=(1, 2))

    row_w = {vk: _row_widths(cm_v) for vk, cm_v in canon.items() if vk in ('front', 'back', 'left', 'right', 'side')}
    for a_k, b_k in (('front', 'back'), ('left', rk_hull)):
        if a_k in row_w and b_k in row_w:
            wa, wb = row_w[a_k], row_w[b_k]
            denom = float(max(1e-5, max(float(wa.max()), float(wb.max()))))
            z_terms.append((0.75, 100.0 * max(0.0, 1.0 - float(np.abs(wa - wb).mean()) / denom)))

    # Cross-elevation Z-slice presence agreement (did a gap along height Z disappear on side vs front?)
    if 'front' in row_w and (rk_hull in row_w or 'left' in row_w):
        side_k = 'left' if 'left' in row_w else rk_hull
        pf = row_w['front'] > 0.02
        ps = row_w[side_k] > 0.02
        u_pres = int((pf | ps).sum())
        pres_iou = 100.0 * int((pf & ps).sum()) / float(max(1, u_pres)) if u_pres else 100.0
        z_terms.append((0.25, pres_iou))

    if z_terms:
        w_tot = sum(w for w, _ in z_terms)
        z_profile_consistency_pct = sum(w * s for w, s in z_terms) / w_tot
    else:
        z_profile_consistency_pct = 100.0

    janus_back_clone = False
    fb_interior_rgb_diff = None
    fb_interior_corr = None
    if 'front' in loaded and 'back' in loaded and stats['front']['w'] > 4 and stats['back']['w'] > 4:
        cf = _tight_crop_rgba(loaded['front'][0], stats['front']['bbox'], 128)
        cb = np.flip(_tight_crop_rgba(loaded['back'][0], stats['back']['bbox'], 128), axis=1)
        inter_e = _erode_2px((cf[:, :, 3] > 128) & (cb[:, :, 3] > 128))
        if int(inter_e.sum()) >= 100:
            gf_vals = cf[:, :, :3].astype(np.float32).mean(axis=2)[inter_e]
            gb_vals = cb[:, :, :3].astype(np.float32).mean(axis=2)[inter_e]
            if float(gf_vals.std()) > 8.0 and float(gb_vals.std()) > 8.0:
                fb_interior_rgb_diff = round(
                    float(np.abs(cf[:, :, :3].astype(np.float32) - cb[:, :, :3].astype(np.float32)).mean(axis=2)[inter_e].mean()),
                    2,
                )
                fb_interior_corr = round(float(np.corrcoef(gf_vals, gb_vals)[0, 1]), 3)
                physically_asym = False
                if 'top' in loaded and stats['top']['w'] > 4:
                    ct = _tight_crop_rgba(loaded['top'][0], stats['top']['bbox'], 128)
                    mt = ct[:, :, 3] > 128
                    mt_flip = np.flip(mt, axis=0)
                    top_fb_iou = float((mt & mt_flip).sum()) / float(max(1, int((mt | mt_flip).sum())))
                    inter_t = mt & mt_flip
                    ct_flip = np.flip(ct, axis=0)
                    top_fb_diff = (
                        float(np.abs(ct[:, :, :3].astype(np.float32) - ct_flip[:, :, :3].astype(np.float32)).mean(axis=2)[inter_t].mean())
                        if int(inter_t.sum()) >= 50
                        else 0.0
                    )
                    physically_asym = (top_fb_iou < 0.90) or (top_fb_diff > 24.0)
                elif 'left' in loaded or rk_hull in loaded:
                    sk = 'left' if 'left' in loaded else rk_hull
                    if sk and stats[sk]['w'] > 4:
                        cs = _tight_crop_rgba(loaded[sk][0], stats[sk]['bbox'], 128)
                        ms = cs[:, :, 3] > 128
                        ms_flip = np.flip(ms, axis=1)
                        side_fb_iou = float((ms & ms_flip).sum()) / float(max(1, int((ms | ms_flip).sum())))
                        inter_s = ms & ms_flip
                        cs_flip = np.flip(cs, axis=1)
                        side_fb_diff = (
                            float(np.abs(cs[:, :, :3].astype(np.float32) - cs_flip[:, :, :3].astype(np.float32)).mean(axis=2)[inter_s].mean())
                            if int(inter_s.sum()) >= 50
                            else 0.0
                        )
                        physically_asym = (side_fb_iou < 0.84) or (side_fb_diff > 24.0)

                if physically_asym and fb_interior_rgb_diff < 16.0 and fb_interior_corr > 0.82:
                    janus_back_clone = True
                    auto_defects.append({
                        'code': 'BACK_JANUS_MIRROR_CLONE',
                        'severity': 0.92,
                        'view': 'back',
                        'cause': f'Back view mirrors front interior details (RGB diff={fb_interior_rgb_diff:.1f}, corr={fb_interior_corr:+.2f}) despite top/side front-back asymmetry.',
                        'fixAction': 'Regenerate back view matching top/left/right rear geometry instead of cloning front-only structures.',
                    })
                    suspect_set.add('back')

    quant_score_pct = round(
        0.35 * mirror_pair_score_pct
        + 0.30 * visual_hull_consistency_pct
        + 0.20 * xyz_box_closure_pct
        + 0.15 * z_profile_consistency_pct,
        1,
    )
    if janus_back_clone:
        quant_score_pct = min(quant_score_pct, 69.0)
    three_geometry = None
    if len(views_order) == 3:
        three_geometry = _three_view_geometry(loaded, stats, row_w, pair_details['front_back'], auto_defects)
    comparison = _reference_comparison(design_path, reference_projection, loaded, stats)
    if comparison['status'] == 'mismatch':
        front = comparison['per_view']['front']
        auto_defects.append({
            'code': 'REFERENCE_APPEARANCE_MISMATCH', 'severity': 0.95, 'blocking': True,
            'view': 'front', 'bbox': stats['front']['bbox'], 'affected_views': elev_keys,
            'cause': f'All elevations contradict reference color and shape (front RGB distance={front["color_distance_rgb"]}, silhouette IoU={front["silhouette_iou_pct"]}%).',
            'fixAction': 'Verify the reference and camera pose, then restore the source palette and silhouette across elevations.',
        })
        suspect_set.update(elev_keys)
    if any(d.get('blocking') for d in auto_defects):
        quant_score_pct = min(quant_score_pct, 59.0)
    suspect_set.update(d['view'] for d in auto_defects)
    suspect_views = sorted(suspect_set)

    # Render 1536x1040 2-Row Diagnostic Board PNG
    board_w, board_h = 1536, 1040
    header_h, row1_h, row2_h = 72, 480, 488
    board = Image.new('RGBA', (board_w, board_h), (14, 19, 30, 255))
    bdraw = ImageDraw.Draw(board)
    bdraw.rectangle([0, 0, board_w - 1, header_h - 1], fill=(15, 23, 42, 255))

    hdr_title = f'ORTHO MULTI-VIEW ALIGNMENT AUDIT | {part_id} | Target >= {threshold:.0f}% | Quant Math: {quant_score_pct:.1f}%'
    fb_str = f'{pair_details["front_back"]["mirror_iou_pct"]:.0f}%' if 'front_back' in pair_details else 'N/A'
    lr_str = f'{pair_details["left_right"]["mirror_iou_pct"]:.0f}%' if 'left_right' in pair_details else 'N/A'
    tb_str = f'{pair_details["top_bottom"]["mirror_iou_pct"]:.0f}%' if 'top_bottom' in pair_details else 'N/A'
    hdr_sub = (
        f'F<->B:{fb_str} | L<->R:{lr_str} | T<->B:{tb_str} | '
        f'3D Hull:{visual_hull_consistency_pct:.1f}% | XYZ Box:{xyz_box_closure_pct:.1f}% | Z-Prof:{z_profile_consistency_pct:.1f}%'
    )
    bdraw.text((16, 12), hdr_title[:120], fill=(241, 245, 249, 255))
    bdraw.text((16, 40), hdr_sub[:140], fill=(94, 234, 212, 255))

    # Row 1: Optional Ref Design + up to 4 Elevation Views with continuous horizontal Z projection rails
    row1_items = []
    if design_path and design_path.is_file():
        row1_items.append((f'REF: {comparison["status"]}', Image.open(design_path), None, None))
    for vk in ('front', 'back', 'left', rk_hull):
        if vk and vk in loaded:
            rgba_arr, mask = loaded[vk]
            om = orphan_maps.get(vk)
            if om is not None and om.any():
                # Project orphan mask back onto full image canvas inside tight bbox
                st = stats[vk]
                x0, y0, x1, y1 = st['bbox']
                om_full = np.zeros(mask.shape, dtype=bool)
                om_crop = np.flip(om, axis=1) if vk in ('back', 'right', 'side') else om
                om_rs = _resize_mask_bool(om_crop, x1 - x0, y1 - y0)
                om_full[y0:y1, x0:x1] = om_rs & mask[y0:y1, x0:x1]
                overlay_arr = rgba_arr.copy()
                overlay_arr[om_full, 0] = 255
                overlay_arr[om_full, 1] = np.minimum(overlay_arr[om_full, 1], 45)
                overlay_arr[om_full, 2] = np.minimum(overlay_arr[om_full, 2], 45)
                overlay_arr[om_full, 3] = 255
                vis_im = Image.fromarray(overlay_arr, mode='RGBA')
            else:
                vis_im = Image.fromarray(rgba_arr, mode='RGBA')
            lbl = f'{vk.upper()} (Reproj {reproj_pct.get(vk, 100.0):.0f}%)'
            row1_items.append((lbl, vis_im, vk, stats[vk]))

    n_r1 = max(1, len(row1_items))
    col1_w = board_w // n_r1
    for idx, (lbl, im_obj, vk, st) in enumerate(row1_items):
        x_start = idx * col1_w
        w_cur = (board_w - x_start) if idx == n_r1 - 1 else col1_w
        tile = _fit_into_box(im_obj, w_cur, row1_h, fill_rgba=(16, 22, 34, 255), checkerboard=True)
        tdraw = ImageDraw.Draw(tile)
        tdraw.rectangle([6, 6, min(w_cur - 7, 220), 28], fill=(15, 23, 42, 220), outline=(56, 189, 248, 255), width=1)
        tdraw.text((12, 11), lbl[:28], fill=(226, 232, 240, 255))
        board.paste(tile, (x_start, header_h))
        bdraw.line([(x_start, header_h), (x_start, header_h + row1_h)], fill=(51, 65, 85, 255), width=2)

    # Continuous Z-level guide rails across elevation tiles aligned to front bbox
    elev_start_x = col1_w if (design_path and design_path.is_file() and n_r1 > 1) else 0
    if 'front' in stats:
        fst = stats['front']
        pad_box_h = row1_h - 8
        scale_f = min((col1_w - 8) / max(1, fst['w']), pad_box_h / max(1, fst['h']))
        py_f = header_h + (row1_h - int(round(fst['h'] * scale_f))) // 2
        f_top_px = py_f + fst['ny0'] * fst['h'] * scale_f
        f_bot_px = py_f + fst['ny1'] * fst['h'] * scale_f
        for frac in (0.0, 0.25, 0.5, 0.75, 1.0):
            gy = int(round(f_top_px + (f_bot_px - f_top_px) * frac))
            col_line = (56, 189, 248, 190) if frac in (0.0, 1.0) else (251, 191, 36, 140)
            bdraw.line([(elev_start_x + 4, gy), (board_w - 4, gy)], fill=col_line, width=1)

    # Row 2: 4 Diagnostic Tiles
    r2_y = header_h + row1_h
    r2_w = board_w // 4
    r2_tiles = []

    if 'front_back' in pair_details:
        pd_fb = pair_details['front_back']
        fb_alert = (
            'ALERT: BACK NOT MIRRORED!'
            if pd_fb['wrong_orientation']
            else ('ALERT: BACK CLONES FRONT (JANUS)!' if janus_back_clone else '')
        )
        r2_tiles.append(_diff_overlay_tile(
            pd_fb['_ga'], pd_fb['_gb_expected'], r2_w, row2_h,
            'TILE 1: FRONT vs FLIP_X(BACK)',
            f'Mirror IoU: {pd_fb["mirror_iou_pct"]:.1f}% | Caliper: {pd_fb["caliper_16_pct"]:.1f}%',
            fb_alert,
        ))
    else:
        r2_tiles.append(_fit_into_box(Image.new('RGBA', (64, 64), (16, 22, 34, 255)), r2_w, row2_h))

    if 'left_right' in pair_details:
        pd_lr = pair_details['left_right']
        r2_tiles.append(_diff_overlay_tile(
            pd_lr['_ga'], pd_lr['_gb_expected'], r2_w, row2_h,
            f'TILE 2: LEFT vs FLIP_X({(right_key or "right").upper()})',
            f'Mirror IoU: {pd_lr["mirror_iou_pct"]:.1f}% | Caliper: {pd_lr["caliper_16_pct"]:.1f}%',
            'ALERT: SIDE MIRROR NOT FLIPPED!' if pd_lr['wrong_orientation'] else '',
        ))
    else:
        t2 = Image.new('RGBA', (r2_w, row2_h), (16, 22, 34, 255))
        ImageDraw.Draw(t2).text((16, 20), 'TILE 2: Single Side Mode (N/A)', fill=(148, 163, 184, 255))
        r2_tiles.append(t2)

    if 'top' in loaded:
        rgba_t, mask_t = loaded['top']
        om_t = orphan_maps.get('top')
        if om_t is not None and om_t.any():
            st_t = stats['top']
            x0, y0, x1, y1 = st_t['bbox']
            om_full = np.zeros(mask_t.shape, dtype=bool)
            om_full[y0:y1, x0:x1] = _resize_mask_bool(np.flip(om_t, axis=0), x1 - x0, y1 - y0) & mask_t[y0:y1, x0:x1]
            arr_t = rgba_t.copy()
            arr_t[om_full, 0] = 255
            arr_t[om_full, 1] = 45
            arr_t[om_full, 2] = 45
            arr_t[om_full, 3] = 255
            top_vis = Image.fromarray(arr_t, mode='RGBA')
        else:
            top_vis = Image.fromarray(rgba_t, mode='RGBA')
        t3 = _fit_into_box(top_vis, r2_w, row2_h, fill_rgba=(16, 22, 34, 255), checkerboard=True)
        d3 = ImageDraw.Draw(t3)
        d3.rectangle([4, 4, r2_w - 5, 42], fill=(15, 23, 42, 225), outline=(51, 65, 85, 255), width=1)
        d3.text((10, 8), f'TILE 3: TOP (NumPad 7) | Reproj {reproj_pct.get("top", 100.0):.1f}%', fill=(226, 232, 240, 255))
        xy_txt = (
            f'XY:{actual_xy:.2f} vs Exp:{expected_xy:.2f} ({top_aspect_closure_pct:.0f}%)'
            if (actual_xy is not None and expected_xy is not None and top_aspect_closure_pct is not None)
            else f'Top Aspect: {stats["top"]["aspect"]:.2f}'
        )
        d3.text((10, 24), xy_txt, fill=(94, 234, 212, 255))
        r2_tiles.append(t3)
    else:
        t3 = Image.new('RGBA', (r2_w, row2_h), (16, 22, 34, 255))
        ImageDraw.Draw(t3).text((16, 20), 'TILE 3: TOP VIEW (4-View Mode)', fill=(148, 163, 184, 255))
        r2_tiles.append(t3)

    if 'top_bottom' in pair_details:
        pd_tb = pair_details['top_bottom']
        r2_tiles.append(_diff_overlay_tile(
            pd_tb['_ga'], pd_tb['_gb_expected'], board_w - 3 * r2_w, row2_h,
            'TILE 4: TOP vs FLIP_Y(BOTTOM)',
            f'Mirror IoU: {pd_tb["mirror_iou_pct"]:.1f}% | XYZ Close: {xyz_box_closure_pct:.1f}%',
            'ALERT: TOP/BOTTOM AXIS FLIPPED!' if pd_tb['wrong_orientation'] else '',
        ))
    else:
        t4 = Image.new('RGBA', (board_w - 3 * r2_w, row2_h), (16, 22, 34, 255))
        d4 = ImageDraw.Draw(t4)
        d4.text((14, 14), 'TILE 4: Z-PROFILE & SUMMARY', fill=(226, 232, 240, 255))
        d4.text((14, 40), f'Quant Score: {quant_score_pct:.1f}% / {threshold:.0f}%', fill=(94, 234, 212, 255))
        d4.text((14, 64), f'Suspect Views: {", ".join(suspect_views) if suspect_views else "None"}', fill=(252, 165, 165, 255) if suspect_views else (134, 239, 172, 255))
        for di, d in enumerate(auto_defects[:5]):
            d4.text((14, 96 + di * 22), f'[{d["code"]}] ({d["view"]})', fill=(248, 113, 113, 255))
        r2_tiles.append(t4)

    for idx, t_im in enumerate(r2_tiles):
        board.paste(t_im, (idx * r2_w, r2_y))
        bdraw.line([(idx * r2_w, r2_y), (idx * r2_w, board_h)], fill=(51, 65, 85, 255), width=2)
    bdraw.line([(0, header_h), (board_w, header_h)], fill=(51, 65, 85, 255), width=2)
    bdraw.line([(0, r2_y), (board_w, r2_y)], fill=(51, 65, 85, 255), width=2)

    out_board.parent.mkdir(parents=True, exist_ok=True)
    board.save(out_board, format='PNG')

    # Strip internal boolean arrays from pair_details
    clean_pairs = {}
    for pk, pv in pair_details.items():
        clean_pairs[pk] = {k: v for k, v in pv.items() if not k.startswith('_')}

    metrics_payload = {
        'ok': True,
        'part_id': part_id,
        'part_name': part_name,
        'quant_score_pct': quant_score_pct,
        'reference_comparison': comparison,
        'three_view_geometry': three_geometry,
        'view_stats': stats,
        'threshold': float(threshold),
        'symmetry_x': bool(symmetry_x),
        'mirror_pair_score_pct': round(mirror_pair_score_pct, 1),
        'visual_hull_consistency_pct': round(visual_hull_consistency_pct, 1),
        'xyz_box_closure_pct': round(xyz_box_closure_pct, 1),
        'z_profile_consistency_pct': round(z_profile_consistency_pct, 1),
        'canvas_z_align_pct': round(canvas_z_align_pct, 1),
        'x_fb_match_pct': round(x_fb_match_pct, 1),
        'y_lr_match_pct': round(y_lr_match_pct, 1),
        'top_aspect_closure_pct': round(top_aspect_closure_pct, 1) if top_aspect_closure_pct is not None else None,
        'fb_interior_rgb_diff': fb_interior_rgb_diff,
        'fb_interior_corr': fb_interior_corr,
        'unpunched_white_px': unpunched_white_px,
        'pair_details': clean_pairs,
        'view_reproj_pct': {k: round(v, 1) for k, v in reproj_pct.items()},
        'auto_defects': auto_defects,
        'suspect_views': suspect_views,
        'board_path': str(out_board),
        'width': board_w,
        'height': board_h,
    }
    if out_metrics is not None:
        out_metrics.parent.mkdir(parents=True, exist_ok=True)
        out_metrics.write_text(json.dumps(metrics_payload, ensure_ascii=True, indent=2), encoding='utf-8')
        metrics_payload['metrics_path'] = str(out_metrics)
    return metrics_payload


def main() -> None:
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, 'reconfigure'):
            try:
                stream.reconfigure(encoding='utf-8', errors='replace')
            except Exception:
                pass
    parser = argparse.ArgumentParser(description='MorphoGem Guide Image Generator')
    sub = parser.add_subparsers(dest='cmd', required=True)

    p_mask = sub.add_parser('mask-overlay')
    p_mask.add_argument('--source', required=True)
    p_mask.add_argument('--mask', required=True)
    p_mask.add_argument('--mode', default='auto')
    p_mask.add_argument('--color', default='#ff3b30')
    p_mask.add_argument('--out', required=True)

    p_ruler = sub.add_parser('ratio-ruler')
    p_ruler.add_argument('--ratio', type=float, required=True)
    p_ruler.add_argument('--size', type=int, default=1024)
    p_ruler.add_argument('--pose', default='t')
    p_ruler.add_argument('--out', required=True)

    p_bbox = sub.add_parser('bbox-guide')
    p_bbox.add_argument('--source', required=True)
    p_bbox.add_argument('--bbox', default='')
    p_bbox.add_argument('--out-crop', default='')
    p_bbox.add_argument('--out-locator', default='')
    p_bbox.add_argument('--size', type=int, default=1024)
    p_bbox.add_argument('--pad', type=float, default=0.12)
    p_bbox.add_argument('--label', default='TARGET')

    p_board = sub.add_parser('split-audit-board')
    p_board.add_argument('--source', required=True)
    p_board.add_argument('--design', required=True)
    p_board.add_argument('--out', required=True)
    p_board.add_argument('--part-id', default='part')
    p_board.add_argument('--rev', default='v1')
    p_board.add_argument('--threshold', type=float, default=85.0)
    p_board.add_argument('--source-bbox', default='')
    p_board.add_argument('--guide-views-json', default='')
    p_board.add_argument('--guide-bboxes-json', default='')

    p_va = sub.add_parser('views-audit-board')
    p_va.add_argument('--views-json', required=True)
    p_va.add_argument('--out-board', required=True)
    p_va.add_argument('--out-metrics', default='')
    p_va.add_argument('--design', default='')
    p_va.add_argument('--reference-projection', choices=('unknown', 'perspective', 'orthographic'), default='unknown')
    p_va.add_argument('--part-id', default='part')
    p_va.add_argument('--part-name', default='')
    p_va.add_argument('--threshold', type=float, default=85.0)
    p_va.add_argument('--symmetry-x', action='store_true')

    args = parser.parse_args()
    if args.cmd == 'mask-overlay':
        out = build_mask_overlay(Path(args.source), Path(args.mask), Path(args.out), args.mode, args.color)
        print(json.dumps({'ok': True, **out}, ensure_ascii=True))
    elif args.cmd == 'ratio-ruler':
        out = build_ratio_ruler(args.ratio, args.size, args.pose, Path(args.out))
        print(json.dumps({'ok': True, **out}, ensure_ascii=True))
    elif args.cmd == 'bbox-guide':
        out = build_bbox_guide(
            Path(args.source),
            args.bbox,
            Path(args.out_crop) if args.out_crop else None,
            Path(args.out_locator) if args.out_locator else None,
            size=args.size,
            pad=args.pad,
            label=args.label,
        )
        print(json.dumps(out, ensure_ascii=True))
    elif args.cmd == 'split-audit-board':
        out = build_split_audit_board(
            Path(args.source),
            Path(args.design),
            Path(args.out),
            part_id=args.part_id,
            rev=args.rev,
            threshold=args.threshold,
            source_bbox_raw=args.source_bbox,
            guide_views_json=Path(args.guide_views_json) if args.guide_views_json else None,
            guide_bboxes_json=Path(args.guide_bboxes_json) if args.guide_bboxes_json else None,
        )
        print(json.dumps(out, ensure_ascii=True))
    elif args.cmd == 'views-audit-board':
        out = build_views_audit_board(
            Path(args.views_json),
            Path(args.out_board),
            out_metrics=Path(args.out_metrics) if args.out_metrics else None,
            design_path=Path(args.design) if args.design else None,
            part_id=args.part_id,
            part_name=args.part_name,
            threshold=args.threshold,
            symmetry_x=bool(args.symmetry_x),
            reference_projection=args.reference_projection,
        )
        print(json.dumps(out, ensure_ascii=True))


if __name__ == '__main__':
    main()
