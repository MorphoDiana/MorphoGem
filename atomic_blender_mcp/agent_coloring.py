"""Atlas projection for Blender Agent FBX snapshots (not the node pipeline)."""
import math
import os
from pathlib import Path
import subprocess
import tempfile

from collections import deque

import numpy as np

try:
    import bpy
    from mathutils import Vector
    from mathutils.bvhtree import BVHTree
except ImportError:
    bpy = None  # Allow standalone testing of image preparation.


UV_NAME = 'UV_LookDev'


def _unwrap(objects, size):
    # FBX consumers often use UV set zero regardless of Blender's active flag.
    bpy.ops.object.select_all(action='DESELECT')
    for obj in objects:
        if obj.data.users > 1:
            obj.data = obj.data.copy()
        layers = obj.data.uv_layers
        if not layers or layers[0].name != UV_NAME:
            layer = layers.get(UV_NAME) or layers.new(name=UV_NAME, do_init=False)
            if layer is None:
                raise RuntimeError(f'{obj.name}: no free UV channel')
            if layer != layers[0]:
                first = layers[0]
                values = np.empty(len(first.data)*2, np.float32)
                first.data.foreach_get('uv', values)
                layer.data.foreach_set('uv', values)
                name = first.name
                first.name = '_MG_SWAP'
                layer.name = name
                first.name = UV_NAME
        layers.active_index = 0
        layers[0].active_render = True
        obj.select_set(True)
    bpy.context.view_layer.objects.active = objects[0]
    bpy.ops.object.mode_set(mode='EDIT')
    try:
        bpy.ops.mesh.select_all(action='SELECT')
        # One multi-object packing operation, never one full atlas per object.
        # ADD scales with the source mesh and can leave distinct islands
        # touching at pixel resolution. FRACTION measures the final UV atlas.
        status = bpy.ops.uv.smart_project(angle_limit=math.radians(58), margin_method='FRACTION',
                                          island_margin=max(.0008, 2 / size), correct_aspect=False)
        if 'FINISHED' not in status:
            raise RuntimeError('Smart UV projection failed')
    finally:
        bpy.ops.object.mode_set(mode='OBJECT')


def _texels(uv, size):
    """Yield covered pixel centers and barycentric weights in bounded row batches."""
    a, b, c = uv * size - .5
    u, v = b - a, c - a
    det = u[0]*v[1] - u[1]*v[0]
    if abs(det) < 1.e-10:
        return
    x0, y0 = np.maximum(0, np.ceil(np.minimum(np.minimum(a, b), c)).astype(int))
    x1, y1 = np.minimum(size, np.floor(np.maximum(np.maximum(a, b), c)).astype(int) + 1)
    for row in range(y0, y1, 64):
        y, x = np.ogrid[row:min(row + 64, y1), x0:x1]
        s = ((x-a[0])*v[1] - (y-a[1])*v[0]) / det
        t = ((y-a[1])*u[0] - (x-a[0])*u[1]) / det
        iy, ix = np.nonzero((s >= -1.e-7) & (t >= -1.e-7) & (s+t <= 1.0000001))
        if len(ix):
            p, q = s[iy, ix], t[iy, ix]
            yield row + iy, x0 + ix, np.column_stack((1-p-q, p, q))


def _bind(objects, path):
    image = bpy.data.images.load(os.path.abspath(path), check_existing=False)
    image.colorspace_settings.name = 'sRGB'
    image['mg_projected_atlas'] = True
    # Keep polygon slot assignments and per-material surface parameters.
    replacements = {}
    for obj in objects:
        if not obj.material_slots:
            obj.data.materials.append(None)
        for slot in obj.material_slots:
            old = slot.material
            if old not in replacements:
                mat = old.copy() if old else bpy.data.materials.new('MG_ProjectedAlbedo')
                mat.use_nodes = True
                tree = mat.node_tree
                shader = next((n for n in tree.nodes if n.type == 'BSDF_PRINCIPLED'), None)
                if not shader:
                    shader = tree.nodes.new('ShaderNodeBsdfPrincipled')
                    output = tree.nodes.new('ShaderNodeOutputMaterial')
                    tree.links.new(shader.outputs['BSDF'], output.inputs['Surface'])
                base = shader.inputs['Base Color']
                previous = base.links[0].from_node if base.is_linked else None
                tex = tree.nodes.new('ShaderNodeTexImage')
                tex.image = image
                tex.extension = 'EXTEND'
                tree.links.new(tex.outputs['Color'], base)
                if previous and previous.type == 'TEX_IMAGE' and not any(s.is_linked for s in previous.outputs):
                    tree.nodes.remove(previous)
                replacements[old] = mat
            slot.material = replacements[old]


def _flood_runs(mask, y, x):
    """Consume one 4-connected component, yielding horizontal spans."""
    queue = deque([(y, x)])
    h, w = mask.shape
    while queue:
        y, x = queue.popleft()
        if not mask[y, x]:
            continue
        row = mask[y]
        left = np.flatnonzero(~row[:x])
        right = np.flatnonzero(~row[x:])
        a = int(left[-1]+1) if left.size else 0
        b = int(right[0]+x) if right.size else w
        row[a:b] = False
        yield y, a, b
        for j in (y-1, y+1):
            if 0 <= j < h:
                segment = mask[j, a:b]
                starts = np.flatnonzero(segment & ~np.r_[False, segment[:-1]])
                queue.extend((j, a+int(i)) for i in starts)


def _prepare_projection_rgba(rgba: np.ndarray) -> np.ndarray:
    """Remove only border-connected neutral studio backgrounds and dark-rimmed holes."""
    alpha = rgba[..., 3]
    corners = alpha[np.ix_([0, -1], [0, -1])]
    if (corners <= 28).sum() >= 3 or alpha.min() < 250:
        return rgba
    rgb = rgba[..., :3].astype(np.int16)
    border = np.concatenate((rgb[0], rgb[-1], rgb[:, 0], rgb[:, -1]))
    neutral = np.ptp(border, axis=1) <= 16
    white = (neutral & (border.min(axis=1) >= 240)).mean() >= .6
    if not white and (neutral.mean() < .9 or np.ptp(np.percentile(border.mean(1), [25, 75])) > 12):
        return rgba
    bg = np.median(border[neutral], axis=0).astype(np.int16)
    delta = np.abs(rgb - bg).max(axis=2)
    if not white and delta.max() <= 28:
        return rgba
    chroma = np.ptp(rgb, axis=2)
    candidate = (delta <= 16) & (chroma <= 20)
    if white:
        candidate |= (rgb.min(2) >= 240) & (chroma <= 16)
    removed = np.zeros_like(candidate)
    h, w = candidate.shape
    border_mask = np.zeros_like(candidate)
    border_mask[[0, -1]] = True
    border_mask[:, [0, -1]] = True
    for y, x in zip(*np.nonzero(candidate & border_mask)):
        if candidate[y, x]:
            for j, a, b in _flood_runs(candidate, y, x):
                removed[j, a:b] = True

    lum = rgb.mean(2)
    holes = ~removed & (rgb.min(2) >= 234) & (chroma <= 18)
    core = (rgb.min(2) >= 246) & (chroma <= 10)
    dark = np.pad(lum < 165, 2)
    near_dark = np.zeros_like(holes)
    for dy, dx in ((0, 2), (2, 0), (2, 4), (4, 2), (1, 2), (2, 1), (2, 3), (3, 2)):
        near_dark |= dark[dy:dy+h, dx:dx+w]
    for y in np.flatnonzero((holes & core).any(axis=1)):
        for x in np.flatnonzero(holes[y] & core[y]):
            if not holes[y, x]:
                continue
            spans = list(_flood_runs(holes, y, x))
            if any(j in (0, h-1) or not a or b == w for j, a, b in spans):
                continue
            # Count dark boundary contacts, including thin antialiasing halos.
            contacts = total = 0
            for j, a, b in spans:
                contacts += int(near_dark[j, a]) + int(near_dark[j, b-1])
                total += 2
                for k in (j-1, j+1):
                    edge = rgb[k, a:b].min(1) < 234
                    total += int(edge.sum())
                    contacts += int((edge & near_dark[j, a:b]).sum())
            if contacts >= .6 * total:
                for j, a, b in spans:
                    removed[j, a:b] = True
    out = rgba.copy()
    out[removed, 3] = 0
    halo = np.pad(removed, 1)
    fringe = (halo[:-2, 1:-1] | halo[2:, 1:-1] | halo[1:-1, :-2] | halo[1:-1, 2:])
    fringe &= ~removed & (chroma <= 22)
    distance = np.minimum(delta, 255-lum) if white else delta
    out[fringe, 3] = np.clip((distance[fringe]-16)*8, 0, 255).astype(np.uint8)
    return out


def _mirror_side(crops, directions):
    """Add at most one missing profile. Front and back are independent."""
    right = 'right' if 'right' in crops else 'side'
    if 'left' in crops and right not in crops:
        source, target = 'left', 'right'
    elif right in crops and 'left' not in crops:
        source, target = right, 'left'
    else:
        return []
    if target not in directions:
        return []
    crop, confidence = crops[source]
    crops[target] = crop[:, ::-1], confidence * .85
    return [target]


def _is_x_symmetric(vertices):
    """Compare occupied voxels around the assembly's mid-X plane, ignoring vertex density."""
    points = np.asarray(vertices, dtype=np.float64)
    if not points.size or not np.isfinite(points).all():
        return False
    span = np.ptp(points, axis=0)
    xyz = np.rint((points - points.min(0)) * 64 / np.maximum(span, 1.e-12)).astype(int)
    occupied = np.zeros((65, 65, 65), bool)
    occupied[tuple(xyz.T)] = True
    # Allow one voxel of tessellation/rounding error without wrapping the bounds.
    near = occupied.copy()
    for axis in range(3):
        layer = np.moveaxis(near, axis, 0)
        prev = layer.copy()
        layer[1:] |= prev[:-1]
        layer[:-1] |= prev[1:]
    return span[0] < 1.e-12 or np.count_nonzero(occupied & near[::-1]) >= .95 * occupied.sum()


def _snap_foreground(crop, max_radius=None, meta=None):
    """Shrink the opaque core, then propagate only its RGB one pixel per round."""
    alpha = crop[..., 3]
    h, w = alpha.shape
    opaque = np.pad(alpha >= 245, 1)
    clean = opaque[1:-1, 1:-1].copy()
    for y in range(3):
        for x in range(3):
            clean &= opaque[y:y+h, x:x+w]
    if not clean.any():
        clean = alpha >= 200
    rgb = crop[..., :3].copy()
    mask = clean.copy()
    if meta:
        mask = (alpha >= 245) & meta['valid_mask'] & ~meta['rejected_mask']
    radius = min(24, max(2, math.ceil(max(h, w) * .04)))
    if max_radius is not None:
        radius = min(radius, max(0, int(max_radius)))
    edges = ((np.s_[1:, :], np.s_[:-1, :]), (np.s_[:-1, :], np.s_[1:, :]),
             (np.s_[:, 1:], np.s_[:, :-1]), (np.s_[:, :-1], np.s_[:, 1:]))
    for _ in range(radius):
        if mask.all():
            break
        previous = mask.copy()
        for dst, src in edges:
            fill = previous[src] & ~mask[dst]
            if meta:
                fill &= (meta['ids'][src] == meta['ids'][dst]) & ~meta['rejected_mask'][dst]
                fill &= meta['valid_mask'][dst] & (np.abs(meta['depth'][src] - meta['depth'][dst]) <= 3.)
            if fill.any():
                rgb[dst][fill] = rgb[src][fill]
                mask[dst][fill] = True
    return rgb, mask, clean


def _is_neutral_clay(color, old_uv):
    # _source returns normalized sRGB. Preserve dark paint even if achromatic.
    return old_uv is None and np.ptp(color) <= .08 and .4 <= np.mean(color) <= 1.


def _height_palette(rgb, nz):
    bands = np.clip((nz * 20).astype(np.int32), 0, 19)
    levels = np.unique(bands)
    medians = np.array([np.median(rgb[bands == level], axis=0) for level in levels])
    return np.column_stack([np.interp(np.arange(20), levels, channel) for channel in medians.T])


def _transfer_colors(atlas, covered, observed, object_ids, height, downward):
    """NumPy fallback. Transfer from current observations within each object."""
    rgb = atlas.reshape(-1, 3)
    seen, ids, z, down = (a.ravel() for a in (observed, object_ids, height, downward))
    active = np.flatnonzero(covered & (object_ids > 0))
    transferred = np.zeros_like(covered, dtype=bool)
    if not active.size or not seen.any():
        return transferred
    # Group once so many small parts don't each scan the full atlas.
    keys = ids[active]
    boundaries = np.cumsum(np.bincount(keys))[1:-1]
    grouped = active[np.argsort(keys, kind='stable')]
    global_palette = None
    for group in np.split(grouped, boundaries):
        visible = seen[group]
        missing = group[~visible]
        if not missing.size:
            continue
        if visible.any():
            local = z[group]
            nz = (local - local.min()) / max(float(np.ptp(local)), 1.e-12)
            palette = _height_palette(rgb[group[visible]], nz[visible])
            target_z = nz[~visible]
        else:
            # Never feed transferred colors into the fallback for hidden parts.
            if global_palette is None:
                global_palette = _height_palette(rgb[seen], z[seen])
            palette = global_palette
            target_z = z[missing]
        bands = np.clip((target_z * 20).astype(np.int32), 0, 19)
        colors = palette[bands]
        bottom = down[missing]
        if bottom.any():
            donors = group[visible]
            if donors.size:
                clean = donors[(rgb[donors].max(1) < 232) & (np.ptp(rgb[donors], axis=1) < 150)]
                if clean.size:
                    donors = clean
                lower = donors[z[donors] <= .35]
                colors[bottom] = np.median(rgb[lower if lower.size else donors], axis=0)
            colors[bottom] *= .78
        rgb[missing] = np.rint(colors).astype(np.uint8)
        transferred.flat[missing] = True
    return transferred


def _camera_pixels(points, camera):
    half = camera.get('size', 512) / 2 - .5
    step = camera['step']
    px = (points @ camera['right'] - camera['cx']) / step + half
    py = half - (points @ camera['up'] - camera['cy']) / step
    depth = (camera['z_hi'] + camera['span'] - points @ camera['facing']) / step
    return px, py, depth


def _mirror_camera(camera, low, high):
    facing = -np.asarray(camera['facing'])
    return dict(camera, right=(-np.asarray(camera['right'])).tolist(), cx=-camera['cx'],
                facing=facing.tolist(), z_hi=float(max(low @ facing, high @ facing)))


def _load_meta(path, shape):
    with np.load(path, allow_pickle=False) as data:
        meta = {key: data[key] for key in ('depth', 'ids', 'valid_mask', 'rejected_mask', 'bleed_guard')}
    if any(value.shape != shape for value in meta.values()):
        raise ValueError('Registration buffers must match the full reference frame')
    for key in ('valid_mask', 'rejected_mask', 'bleed_guard'):
        meta[key] = meta[key].astype(bool)
    edge = np.zeros(shape, bool)
    for a, b in [(np.s_[1:, :], np.s_[:-1, :]), (np.s_[:, 1:], np.s_[:, :-1])]:
        jump = ((meta['ids'][a] != meta['ids'][b]) |
                (np.abs(meta['depth'][a] - meta['depth'][b]) > 3.))
        edge[a] |= jump
        edge[b] |= jump
    meta['edge'] = edge
    return meta


def _geometry_blocked(meta, hit, depth, cosine, expected_id=None):
    blocked = meta['rejected_mask'][hit] | ~meta['valid_mask'][hit] | (meta['ids'][hit] <= 0)
    if expected_id is not None:
        blocked |= meta['ids'][hit] != expected_id
    if depth is not None:
        delta = depth - meta['depth'][hit]
        tol = max(4.5, 2.5 / max(cosine, .15))
        blocked |= ~np.isfinite(delta) | (delta > tol)
    return blocked


def _sample_bilinear(rgb, snap_mask, px, py, hit, meta=None):
    """Interpolate around a prevalidated nearest hit, renormalizing safe taps."""
    h, w = snap_mask.shape
    px, py = np.clip(px, 0, w-1), np.clip(py, 0, h-1)
    x, y = px.astype(int), py.astype(int)
    fx, fy = px-x, py-y
    total = np.zeros((len(x), 3))
    weight = np.zeros(len(x))
    if meta:
        owner, depth = meta['ids'][hit], meta['depth'][hit]
    for row, wy in ((y, 1-fy), (np.minimum(y+1, h-1), fy)):
        for col, wx in ((x, 1-fx), (np.minimum(x+1, w-1), fx)):
            tap = row, col
            safe = snap_mask[tap]
            if meta:
                safe &= meta['valid_mask'][tap] & ~meta['rejected_mask'][tap]
                safe &= (meta['ids'][tap] == owner) & (np.abs(meta['depth'][tap] - depth) <= 3.)
            t = wx * wy * safe
            total += rgb[tap] * t[:, None]
            weight += t
    return np.divide(total, weight[:, None], out=rgb[hit].astype(float), where=weight[:, None] > 0)


def _feather(colors, scores, edges):
    """Only the two strongest observations can share a smooth transition."""
    ratio = scores[:, 1] / np.maximum(scores[:, 0], 1.e-30)
    similar = np.max(np.abs(colors[:, 0] - colors[:, 1]), axis=1) <= 48
    blend = (ratio >= .72) & ~edges.any(axis=1) & similar
    t = np.where(blend, (ratio - .72) / .28, 0.)
    mix = .5 * t*t * (3 - 2*t)
    return colors[:, 0] + (colors[:, 1] - colors[:, 0]) * mix[:, None], blend


def _projection_views(paths, directions, load, low, high, vertices=None):
    crops = {}
    frames = {}
    for name, entry in paths.items():
        if not isinstance(entry, dict):
            entry = {'path': entry}
        path = entry.get('path')
        confidence = float(entry.get('weight', 1.0))
        if not math.isfinite(confidence) or confidence <= 0:
            continue
        camera = entry.get('camera')
        if (not camera and name not in directions) or not path or not os.path.isfile(path):
            continue
        rgba = load(path)
        if camera and camera.get('fit_to_vertices') and vertices is not None:
            # Reproduce agent_geometry.project using the full assembly, including
            # when only a subset of meshes is being painted.
            basis = np.array([camera[k] for k in ('right', 'up', 'facing')])
            projected = vertices @ basis.T
            lo, hi = projected.min(0), projected.max(0)
            span = max(*(hi - lo)[:2], 1.e-7)
            camera = dict(camera, cx=(lo[0]+hi[0])/2, cy=(lo[1]+hi[1])/2,
                          z_hi=hi[2], span=span, step=span/round(camera['size']*.84))
        meta_path = entry.get('meta_npz')
        if camera or meta_path or entry.get('registered'):
            meta = _load_meta(meta_path, rgba.shape[:2]) if meta_path else None
            frames[name] = camera, meta
            crops[name] = rgba, confidence
            continue
        rgba = _prepare_projection_rgba(rgba)
        y, x = np.nonzero(rgba[..., 3] > 28)
        if len(x) >= 16:
            crop = rgba[y.min():y.max()+1, x.min():x.max()+1]
            crops[name] = crop, confidence
    if not crops:
        raise ValueError('No usable orthographic foreground for Agent coloring')
    one_side = ('left' in crops) != ('right' in crops or 'side' in crops)
    synthesized = []
    if one_side and (vertices is None or _is_x_symmetric(vertices)):
        synthesized = _mirror_side(crops, directions)
    for target in synthesized:
        source = 'left' if target == 'right' else ('right' if 'right' in crops else 'side')
        if source in frames:
            camera, meta = frames[source]
            frames[target] = (_mirror_camera(camera, low, high) if camera else None,
                              {k: v[:, ::-1] for k, v in meta.items()} if meta else None)
    views = []
    for name, (crop, confidence) in crops.items():
        camera, meta = frames.get(name, (None, None))
        direction = Vector(camera['facing']).normalized() if camera else Vector(directions[name][0])
        rgb, mask, clean = _snap_foreground(crop, 3 if name in frames else None, meta)
        views.append((name, direction, (rgb, mask, clean), confidence, camera, meta))
    return views, synthesized, list(frames)


def _complete_atlas(atlas, object_ids, covered, observed, downward, height):
    """All buffers are top-down here, including the subprocess exchange."""
    if bpy is not None:
        import hashlib
        import json
        config = json.loads(os.environ['MORPHOGEM_VISION_LAUNCH'])
        python = Path(config['python']).resolve(strict=True)
        launcher = Path(config['launcher']).resolve(strict=True)
        script = Path(__file__).with_name('agent_coloring_complete.py').resolve(strict=True)
        version = '%d.%d' % bpy.app.version[:2]
        expected = Path(bpy.app.binary_path).parent / version / 'python' / 'bin' / 'python.exe'
        if python != expected or launcher != Path(os.environ['TEMP']) / 'complete.py':
            raise RuntimeError('VISION_RUNTIME_INCOMPATIBLE')
        for file, key in ((python, 'pythonHash'), (launcher, 'launcherHash'), (script, 'completionHash')):
            if hashlib.sha256(file.read_bytes()).hexdigest() != config[key]:
                raise RuntimeError('VISION_RUNTIME_INCOMPATIBLE')
        with tempfile.TemporaryDirectory(prefix='mg-color-', dir=launcher.parent) as directory:
            source = Path(directory) / 'source.npz'
            result = Path(directory) / 'result.npy'
            np.savez(source, atlas=atlas, object_ids=object_ids, covered=covered,
                     observed=observed, downward=downward, height=height)
            env = {k: os.environ[k] for k in ('SystemRoot', 'WINDIR', 'TEMP', 'TMP') if k in os.environ}
            subprocess.run([str(python), '-I', '-S', '-B', str(launcher), str(source), str(result)],
                           check=True, timeout=180, env=env, cwd=directory, close_fds=True,
                           creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
            completed = np.load(result, allow_pickle=False)
            if completed.shape != atlas.shape or completed.dtype != atlas.dtype:
                raise ValueError('Invalid completion output')
            return completed, covered & ~observed

    atlas = np.ascontiguousarray(atlas)
    transferred = _transfer_colors(atlas, covered, observed, object_ids, height, downward)
    # Copy the nearest occupied neighbor into unused gutters without blending.
    rows, cols = covered.shape
    filled = covered.copy()
    for _ in range(max(8, (max(rows, cols) + 255) // 256)):
        previous = filled.copy()
        for dy, dx in ((1,0), (-1,0), (0,1), (0,-1)):
            dst = (slice(max(0,dy), rows+min(0,dy)), slice(max(0,dx), cols+min(0,dx)))
            src = (slice(max(0,-dy), rows-max(0,dy)), slice(max(0,-dx), cols-max(0,dx)))
            fill = previous[src] & ~filled[dst]
            atlas[dst][fill] = atlas[src][fill]
            filled[dst][fill] = True
    return atlas, transferred


def _shared_atlas(objects):
    """Find a single directly linked Base Color image in the LookDev UV space."""
    image = None
    for obj in objects:
        if UV_NAME not in obj.data.uv_layers or not obj.material_slots:
            return None
        for slot in obj.material_slots:
            mat = slot.material
            if not mat or not mat.use_nodes:
                return None
            shader = next((n for n in mat.node_tree.nodes if n.type == 'BSDF_PRINCIPLED'), None)
            if not shader or not shader.inputs['Base Color'].is_linked:
                return None
            tex = shader.inputs['Base Color'].links[0].from_node
            if tex.type != 'TEX_IMAGE' or not tex.image or (image and tex.image != image):
                return None
            image = tex.image
    # FBX drops custom properties on images but preserves the pipeline filename.
    if (image and (image.get('mg_projected_atlas') or
                   Path(image.filepath).name.startswith(('T_Albedo_projected', 'T_Albedo_patch_')))
            and image.size[0] == image.size[1] > 0 and image.channels == 4):
        return image


def _can_reuse_uv(scene_objects, objects, size):
    """Validate in the same pixel-center convention as projection, before editing any mesh."""
    targets = set(objects)
    if any(UV_NAME not in obj.data.uv_layers for obj in objects):
        return False
    occupied = np.zeros((size, size), np.int32)
    ordered = [*objects, *(o for o in scene_objects if o not in targets)]
    for index, obj in enumerate(ordered, 1):
        mesh = obj.data
        layer = mesh.uv_layers.get(UV_NAME)
        if not layer:
            continue
        mesh.calc_loop_triangles()
        uv = np.empty((len(layer.data), 2), np.float32)
        layer.data.foreach_get('uv', uv.ravel())
        if not np.isfinite(uv).all() or uv.min() < -1.e-6 or uv.max() > 1.000001:
            return False
        target = obj in targets
        touched = False
        for tri in mesh.loop_triangles:
            coords = uv[list(tri.loops)].astype(float)
            a, b, c = coords
            if target and abs(np.linalg.det([b-a, c-a])) < 1.e-12:
                return False
            for y, x, weights in _texels(coords, size):
                # Adjacent triangles of one surface may share edge centers.
                owners = occupied[y, x]
                conflict = owners != 0
                if conflict.any() and ((owners[conflict] != index).any() or
                                       (weights[conflict] > 1.e-7).all(axis=1).any()):
                    return False
                if target:
                    occupied[y, x] = index
                    touched = True
        if target and not touched:
            return False
    return True


def _merge_atlas(image, atlas, mask):
    # Read the actual datablock (also works with packed images). Only target
    # centers are writable; neither old paint nor other islands feed completion.
    pixels = np.empty((*mask.shape, 4), np.float32)
    image.pixels.foreach_get(pixels.ravel())
    rgb = pixels[::-1, :, :3]
    np.multiply(rgb, 255, out=rgb)
    np.rint(rgb, out=rgb)
    base = rgb.clip(0, 255, out=rgb).astype(np.uint8)
    base[mask] = atlas[mask]
    return base


def project_atlas(meshes, paths, output, size, directions, project, load, save, targets=None,
                  shared_output=None):

    renderable = (ob for ob in bpy.context.scene.objects
                  if ob.type == 'MESH' and ob.data.polygons and not ob.hide_render)
    scene_ids = {ob: index for index, ob in enumerate(renderable, 1)}
    scene_objects = [obj for obj in meshes if obj in scene_ids]
    objects = [obj for obj in scene_objects if targets is None or obj.name in targets]
    if not objects or (targets is not None and set(targets) != {o.name for o in objects}):
        raise ValueError('Invalid projection targets: use exact FBX mesh names from part_review.json')
    shared = _shared_atlas(scene_objects) if targets is not None else None
    base = shared or (_shared_atlas(objects) if targets is not None else None)
    atlas_size = base.size[0] if base else size
    reused = targets is not None and _can_reuse_uv(scene_objects, objects, atlas_size)
    if reused:
        size = atlas_size
        if shared and shared_output:
            output = shared_output
        for obj in objects:
            if obj.data.users > 1:
                obj.data = obj.data.copy()
            layers = obj.data.uv_layers
            layers.active = layers[UV_NAME]
            layers.active.active_render = True
    else:
        _unwrap(objects, size)
    vertices, triangles, offsets = [], [], {}
    # Even a local correction needs the whole assembly for framing and occlusion.
    for obj in scene_objects:
        mesh = obj.data
        mesh.calc_loop_triangles()
        start = len(vertices)
        offsets[obj] = start
        vertices.extend(obj.matrix_world @ v.co for v in mesh.vertices)
        triangles.extend(tuple(start+i for i in tri.vertices) for tri in mesh.loop_triangles)
    bvh = BVHTree.FromPolygons(vertices, triangles, all_triangles=True)
    vertices = np.asarray(vertices, dtype=np.float64)
    low = vertices.min(axis=0)
    high = vertices.max(axis=0)
    views, synthesized, registered = _projection_views(paths, directions, load, low, high, vertices)
    max_ids = {name: int(meta['ids'].max()) for name, *_, meta in views
               if meta and name not in synthesized}
    extent = high - low
    epsilon = extent.max() * 1.e-6
    extent = np.maximum(extent, 1.e-12)
    atlas = np.zeros((size, size, 3), np.uint8)
    covered = np.zeros((size, size), bool)
    observed = np.zeros_like(covered)
    blocked = np.zeros_like(covered)
    blended = np.zeros_like(covered)
    object_ids = np.zeros_like(covered, dtype=np.int32)
    height = np.zeros_like(covered, dtype=np.float32)
    downward = np.zeros_like(covered)
    for object_id, obj in enumerate(objects, 1):
        scene_id = scene_ids[obj]
        mesh = obj.data
        uv = mesh.uv_layers[UV_NAME].data
        normals = obj.matrix_world.to_3x3().inverted_safe().transposed()
        for tri in mesh.loop_triangles:
            loops = list(tri.loops)
            coords = vertices[np.array(tri.vertices) + offsets[obj]]
            normal = (normals @ tri.normal).normalized()
            for y, x, weights in _texels(np.array([uv[i].uv for i in loops]), size):
                points = weights @ coords
                normalized = ((points - low) / extent).T
                colors = np.zeros((len(x), 2, 3), np.float32)
                scores = np.zeros((len(x), 2))
                edges = np.zeros_like(scores, bool)
                for name, direction, (snap_rgb, snap_mask, clean), confidence, camera, meta in views:
                    cosine = normal.dot(direction)
                    if cosine <= .12:
                        continue
                    h, w = snap_mask.shape
                    depth = None
                    if camera:
                        px, py, depth = _camera_pixels(points, camera)
                        inside = (px >= -.5) & (px < w-.5) & (py >= -.5) & (py < h-.5)
                    else:
                        u, v = project(*normalized, name)
                        px, py = np.clip(u, 0, 1)*(w-1), np.clip(v, 0, 1)*(h-1)
                        inside = np.ones(len(x), bool)
                    # The nearest pixel anchors visibility and ownership only.
                    row = (py + .5).astype(int).clip(0, h-1)
                    col = (px + .5).astype(int).clip(0, w-1)
                    # Offset along the actual camera ray, not the normal. Even a
                    # thin blocker counts; the tolerance scales with the asset.
                    valid = np.flatnonzero(inside if meta else inside & snap_mask[row, col])
                    visible = np.fromiter((bvh.ray_cast(Vector(points[i]) + direction*epsilon,
                                                        direction)[0] is None for i in valid), bool, len(valid))
                    ids = valid[visible]
                    hit = row[ids], col[ids]
                    if meta:
                        expected = scene_id if scene_id <= max_ids.get(name, 0) else None
                        reject = _geometry_blocked(meta, hit, depth[ids] if depth is not None else None,
                                                   cosine, expected_id=expected)
                        rejected = ids[reject]
                        blocked[y[rejected], x[rejected]] = True
                        ids = ids[~reject & snap_mask[hit]]
                        hit = row[ids], col[ids]
                    factor = cosine ** 2 * confidence * np.where(clean[hit], 1., .55)
                    if meta:
                        factor[meta['bleed_guard'][hit]] *= .12
                    keep = factor > scores[ids, 1]
                    ids, factor = ids[keep], factor[keep]
                    if not ids.size:
                        continue
                    first = factor > scores[ids, 0]
                    promoted = ids[first]
                    for values in (scores, colors, edges):
                        values[promoted, 1] = values[promoted, 0]
                    rank = ids, (~first).astype(int)
                    hit = row[ids], col[ids]
                    scores[rank] = factor
                    colors[rank] = _sample_bilinear(snap_rgb, snap_mask, px[ids], py[ids], hit, meta)
                    edges[rank] = ~clean[hit]
                    if meta:
                        edges[rank] |= meta['edge'][hit] | meta['bleed_guard'][hit]
                seen = scores[:, 0] > 0
                total, seam = _feather(colors, scores, edges)
                blended[y, x] = seam
                atlas[y, x] = np.rint(total).astype(np.uint8)
                covered[y, x] = True
                observed[y, x] = seen
                object_ids[y, x] = object_id
                height[y, x] = normalized[2]
                downward[y, x] = normal.z < -.35
    if not observed.any():
        raise ValueError('No visible Agent atlas texels; check geometry and reference directions')
    atlas, transferred = _complete_atlas(atlas[::-1], object_ids[::-1], covered[::-1], observed[::-1],
                                         downward[::-1], height[::-1])
    total_covered, direct = int(covered.sum()), int(observed.sum())
    completed = int(transferred.sum())
    missing = total_covered - direct - completed
    stats = {'covered_texels': total_covered, 'projected_texels': direct,
             'direct_projected_pct': 100. * direct / max(1, total_covered),
             'valid_coverage_pct': 100. * (direct + completed) / total_covered,
             'unpainted_clay_pct': 100. * missing / total_covered,
             'rejected_bleed_texels': int(blocked.sum()), 'seam_blend_texels': int(blended.sum()),
             'registered_views': registered, 'used_camera_projection': any(v[4] for v in views),
             'transferred_texels': completed, 'synthesized_views': synthesized,
             'reused_uv': reused, 'shared_atlas': reused and shared is not None,
             'objects': [obj.name for obj in objects]}
    if reused and base:
        atlas = _merge_atlas(base, atlas, covered[::-1])
    save(atlas, output)
    if reused and shared:
        # Keep every material slot and image link intact, including on non-targets.
        if shared.packed_file:
            shared.unpack(method='REMOVE')
        shared.filepath_raw = os.path.abspath(output)
        shared.reload()
        shared['mg_projected_atlas'] = True
    else:
        _bind(objects, output)
    return stats
