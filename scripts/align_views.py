#!/usr/bin/env python3
"""MorphoGem Clean-Room Orthographic Multi-View Alpha & Baseline Aligner (MIT License).

Performs:
1. Exterior border pure-white flood-fill removal -> clean RGBA alpha channel.
2. Enclosed interior pure-white background pocket punching (e.g. hair loops, ribbon gaps,
   armpit/ankle gaps) when bounded by dark linework contours.
3. Orthographic unified world-scale normalization & pixel-exact vertical baseline lock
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

ROLES = ('front', 'back', 'left', 'right', 'side', 'top', 'bottom', 'iso')


def split_sheet_2x2(sheet_img_or_path, layout=('iso', 'top', 'front', 'left')):
    if isinstance(layout, str):
        layout = layout.split(',')
    layout = [s.strip() for s in layout]
    if len(layout) != 4 or len(set(layout)) != 4 or not set(layout).issubset(ROLES):
        raise ValueError('Expected four distinct view roles in quadrant order')
    sheet = sheet_img_or_path if isinstance(sheet_img_or_path, Image.Image) else Image.open(sheet_img_or_path)
    gray = sheet.convert('L')

    def seam(im):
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
        if thin:
            a, b, _ = min(thin, key=lambda r: (r[2] != 'dark', abs(r[0]+r[1]-2*mid)))
            return a-4, b+4
        return mid-4, mid+4

    l, r = seam(gray)
    t, b = seam(gray.transpose(Image.Transpose.TRANSPOSE))
    boxes = [(x0, y0, x1, y1) for y0, y1 in ((0, t), (b, sheet.height))
             for x0, x1 in ((0, l), (r, sheet.width))]
    return {role: sheet.crop(box) for role, box in zip(layout, boxes)}


def remove_white_background_and_pockets(img: Image.Image, punch_pockets: bool = True) -> Image.Image:
    rgba = img.convert('RGBA')
    w, h = rgba.size
    px = rgba.load()

    # Check if image already has meaningful transparency on corners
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
                            # Soft anti-aliased fringe attenuation right on silhouette boundary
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


def alpha_bbox(rgba: Image.Image, alpha_threshold: int = 16):
    alpha = rgba.getchannel('A')
    lut = [255 if i >= alpha_threshold else 0 for i in range(256)]
    mask = alpha.point(lut)
    box = mask.getbbox()
    if not box:
        raise ValueError('Image contains no opaque subject pixels after background removal.')
    return box  # (x0, y0, x1, y1)


def align_orthographic_views(view_paths: dict, out_dir: Path, size: int = 1024, prefix: str = 'part', margin: float = 0.06, punch_pockets: bool = True):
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
        cleaned = remove_white_background_and_pockets(source, punch_pockets=punch_pockets)
        x0, y0, x1, y1 = alpha_bbox(cleaned)
        cropped = cleaned.crop((x0, y0, x1, y1))
        crops[key] = cropped
        if key != 'iso':
            raw_sizes[key] = cropped.size

    if not crops:
        raise ValueError('No input views provided.')

    anchor_key = next((k for k in ROLES if k in raw_sizes), next(iter(raw_sizes), None))
    anchor_w, anchor_h = raw_sizes.get(anchor_key, (1, 1))

    # Step 1: Unified 3D orthographic world-scale normalization:
    # - Horizontal elevation views (front/back/left/right/side) share vertical world height Y (`anchor_h`).
    # - Axial plan views (top/bottom) project onto the horizontal XZ plane (width = X matching `front`,
    #   height = Z matching `left`/`right`). Infer missing dimensions from the plan aspect.
    norm_dims = {}
    if anchor_key not in ('top', 'bottom'):
        for key, (cw, ch) in raw_sizes.items():
            if key in ('top', 'bottom'):
                continue
            rel_scale = anchor_h / max(1, ch)
            norm_dims[key] = (cw * rel_scale, float(anchor_h))

        side_keys = [k for k in ('left', 'right', 'side') if k in norm_dims]
        world_x = float(anchor_w)
        world_z = (sum(norm_dims[k][0] for k in side_keys) / len(side_keys)) if side_keys else None

        for key in ('top', 'bottom'):
            if key not in raw_sizes:
                continue
            cw, ch = raw_sizes[key]
            if world_z is not None and (anchor_key not in ('front', 'back') or world_z > world_x):
                rel_scale = world_z / max(1, ch)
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
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, 'reconfigure'):
            try:
                stream.reconfigure(encoding='utf-8', errors='replace')
            except Exception:
                pass
    parser = argparse.ArgumentParser(description='MorphoGem Orthographic Multi-View Aligner')
    parser.add_argument('--single', default='', help='Single part-design PNG/JPG (outputs <prefix>-design.png)')
    parser.add_argument('--sheet-2x2')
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
    args = parser.parse_args()

    if args.single:
        view_map = {'design': args.single}
    else:
        if not args.front and not args.sheet_2x2:
            parser.error('provide --front, --sheet-2x2 or --single')
        view_map = split_sheet_2x2(args.sheet_2x2, args.layout) if args.sheet_2x2 else {}
        view_map.update({k: getattr(args, k) for k in ROLES if getattr(args, k)})

    summary = align_orthographic_views(
        view_paths=view_map,
        out_dir=Path(args.out_dir).resolve(),
        size=args.size,
        prefix=args.prefix,
        margin=args.margin,
        punch_pockets=not args.keep_pockets,
    )
    print(json.dumps({'ok': True, 'aligned': summary}, indent=2, ensure_ascii=True))


if __name__ == '__main__':
    main()
