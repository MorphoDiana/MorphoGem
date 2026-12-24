"""Prepare masked repair requests and merge returned pixels into Stage B frames."""
import argparse
import json
from pathlib import Path

import cv2
import numpy as np
from PIL import Image

if __package__:
    from .agent_coloring_register import FACING, _path, _prepare_projection_rgba, geometry_edges
else:
    from agent_coloring_register import FACING, _path, _prepare_projection_rgba, geometry_edges


def _mapping(value):
    if isinstance(value, dict):
        return value, Path.cwd()
    path = Path(value)
    return json.loads(path.read_text(encoding='utf-8-sig')), path.parent


def _inputs(reg_manifest, out_dir):
    manifest, base = _mapping(reg_manifest)
    out = Path(out_dir).resolve()
    if 'aligned_refs' in (part.casefold() for part in out.parts):
        raise ValueError('Choose a separate Stage A output directory')
    views = {}
    for view, item in manifest.items():
        if view not in FACING:
            continue
        stats = dict(item['stats'])
        stats['source_ref'] = str(_path(stats['source_ref'], base))
        views[view] = dict(item, stats=stats, path=str(_path(item, base)),
                           meta_npz=str(_path(item['meta_npz'], base)))
    if not views:
        raise ValueError('No registered views')
    out.mkdir(parents=True, exist_ok=True)
    sources = [Path(item['stats']['source_ref']) for item in views.values()]

    def output(name):
        path = out / name
        if path.is_symlink() or (path.exists() and any(path.samefile(src) for src in sources)):
            raise ValueError(f'Refusing to overwrite reference or link: {path}')
        return path

    return views, output


def _rgba(path, size=None):
    with Image.open(path) as image:
        image = image.convert('RGBA')
        if size and image.size != size:
            image = image.resize(size, Image.Resampling.LANCZOS)
        return np.array(image)


def _save_json(path, data):
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2, allow_nan=False), encoding='utf8')


def prepare_stage_a_guide(reg_manifest, geometry_dir, out_dir, clay_renders=None, min_rejected_ratio=0.06):
    views, output = _inputs(reg_manifest, out_dir)
    renders, base = _mapping(clay_renders or {})
    renders = renders.get('rendered_views', renders)
    plan = {'views': {}}
    for view, item in views.items():
        stats = item['stats']
        if not stats.get('stage_a_needed') and stats['rejected_ratio'] < min_rejected_ratio:
            continue
        guide = _rgba(item['path'])
        with np.load(item['meta_npz'], allow_pickle=False) as meta:
            mask = meta['rejected_mask'].astype(bool)
        buffer = Path(geometry_dir) / f'{view}.npz'
        if not buffer.exists() and view in ('side', 'right'):
            buffer = buffer.with_name('right.npz' if view == 'side' else 'side.npz')
        with np.load(buffer, allow_pickle=False) as geo:
            hard, fold, _ = geometry_edges(geo['ids'], geo['depth'], geo['normals'])
        lines = hard | fold
        if view in renders:
            clay = _rgba(_path(renders[view], base), mask.shape[::-1])
            gray = cv2.cvtColor(clay, cv2.COLOR_RGBA2GRAY)
            lines |= cv2.Canny(gray, 32, 96) > 0
        # Keep the context pixel-exact, including the transparent exterior.
        guide[mask] = (255, 225, 203, 255)
        guide[mask & lines] = (60, 43, 38, 255)
        png, binary = output(f'stage_a_guide_{view}.png'), output(f'stage_a_mask_{view}.png')
        Image.fromarray(guide).save(png)
        Image.fromarray(mask.astype(np.uint8) * 255).save(binary)
        plan['views'][view] = dict(
            source_ref=stats['source_ref'], guide_path=str(png), mask_path=str(binary),
            rejected_ratio=stats['rejected_ratio'],
            prompt_hint='Paint only inside the white mask. Follow the guide creases and adjacent '
                        'flat albedo colors. Preserve framing and remove guide ink and tint.')
    _save_json(output('stage_a_plan.json'), plan)
    return plan


def _lock_palette(rgb, source):
    """Match winsorized Lab moments. Constant channels map to the target mean."""
    def moments(pixels):
        lab = cv2.cvtColor(pixels.reshape(-1, 1, 3).astype(np.float32) / 255,
                           cv2.COLOR_RGB2LAB)
        lo, hi = np.percentile(lab, [2, 98], axis=0)
        robust = np.clip(lab, lo, hi)
        return lab, robust.mean(axis=0), robust.std(axis=0)

    foreground = _prepare_projection_rgba(source)
    valid = foreground[..., 3] >= 200
    if not valid.any():
        raise ValueError('Empty reference palette')
    _, target, spread = moments(foreground[valid, :3])
    lab, center, scale = moments(rgb)
    corrected = (lab - center) * (spread / np.maximum(scale, 1.e-4)) + target
    return cv2.cvtColor(corrected.astype(np.float32), cv2.COLOR_LAB2RGB)[:, 0] * 255


def _merge(frame, meta, repaint, source):
    rejected = meta['rejected_mask'].astype(bool)
    valid = meta['valid_mask'].astype(bool)
    fill = rejected & (repaint[..., 3] >= 128)
    if fill.any():
        colors = _lock_palette(repaint[fill, :3], source)
        # Inward feather against nearby registered colors. Rejected RGBA is
        # transparent black, so blending against its RGB would leave dark seams.
        context = (valid & ~rejected & (frame[..., 3] >= 128)).astype(np.float32)
        weight = cv2.GaussianBlur(context, (5, 5), 1)
        around = cv2.GaussianBlur(frame[..., :3] * context[..., None], (5, 5), 1)
        dist = cv2.distanceTransform(rejected.astype(np.uint8), cv2.DIST_L2, 5)
        blend = np.where(weight > 0, np.clip(1 - dist / 3, 0, 1), 0)[fill, None]
        edge = around[fill] / np.maximum(weight[fill, None], 1.e-6)
        frame[fill, :3] = np.rint(colors * (1 - blend) + edge * blend).clip(0, 255)
        frame[fill, 3] = 255
    meta.update(valid_mask=valid | fill, rejected_mask=rejected & ~fill,
                stage_a_filled=meta.get('stage_a_filled', False) | fill)
    return int(fill.sum())


def compose_stage_a_repaint(reg_manifest, repainted_map, out_dir):
    views, output = _inputs(reg_manifest, out_dir)
    paints, base = _mapping(repainted_map)
    applied = {}
    for view, item in views.items():
        if view not in paints:
            continue
        stats = item['stats']
        frame = _rgba(item['path'])
        with np.load(item['meta_npz'], allow_pickle=False) as data:
            meta = dict(data)
        repaint = _rgba(_path(paints[view], base), frame.shape[:2][::-1])
        count = _merge(frame, meta, repaint, _rgba(stats['source_ref']))
        remaining = meta['rejected_mask']
        ratio = float(remaining.sum() / max(1, (remaining | meta['valid_mask']).sum()))
        stats.update(stage_a_applied=bool(count), stage_a_filled=count,
                     rejected_ratio=ratio, stage_a_needed=ratio >= .08)
        png, archive = output(f'reg_{view}.png'), output(f'reg_{view}_meta.npz')
        Image.fromarray(frame).save(png)
        np.savez_compressed(archive, **meta)
        item.update(path=str(png), meta_npz=str(archive))
        applied[view] = count
    views['stage_a_applied'] = dict(views=applied, filled_px=sum(applied.values()))
    _save_json(output('registered_projection.json'), views)
    return views


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--mode', choices=('prepare', 'compose'), required=True)
    parser.add_argument('--reg-manifest', required=True)
    parser.add_argument('--out-dir', required=True)
    parser.add_argument('--geometry-dir')
    parser.add_argument('--clay-renders')
    parser.add_argument('--min-rejected-ratio', type=float, default=.06)
    parser.add_argument('--repainted-map')
    args = parser.parse_args()
    if args.mode == 'prepare':
        if not args.geometry_dir:
            parser.error('prepare requires --geometry-dir')
        prepare_stage_a_guide(args.reg_manifest, args.geometry_dir, args.out_dir,
                              args.clay_renders, args.min_rejected_ratio)
    else:
        if not args.repainted_map:
            parser.error('compose requires --repainted-map')
        compose_stage_a_repaint(args.reg_manifest, args.repainted_map, args.out_dir)


if __name__ == '__main__':
    main()
