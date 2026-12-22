"""Static textured FBX simplification: -P agent_lowpoly.py -- source.fbx emptyDir faces|auto."""
import json
from pathlib import Path
import sys

import bmesh
import bpy
import numpy as np


def textures(output):
    # COPY flattens names. Give packed and external images unique, local names
    # and explicitly materialize sidecars (embedding alone does not do this).
    folder = output / 'model.fbm'
    folder.mkdir()
    for i, image in enumerate(bpy.data.images):
        if image.source != 'FILE':
            continue
        path = Path(bpy.path.abspath(image.filepath))
        if not image.packed_file:
            if not path.is_file():
                raise ValueError(f'Missing texture: {path.name}')
            image.pack()
        if not image.packed_file or not image.packed_file.size:
            raise ValueError(f'Cannot pack texture: {path.name}')
        name = f'tex_{i:04d}{path.suffix.lower()}'
        (folder / name).write_bytes(image.packed_file.data)
        image.filepath_raw = '//model.fbm/' + name
        for packed in image.packed_files:
            packed.filepath = image.filepath_raw


def affine_pair(a, b, layers):
    # Equal shared endpoints alone do not guarantee that changing the diagonal
    # preserves the texture. Check one affine UV map across both planar faces.
    if (a.face.normal - b.face.normal).length > 1e-5:
        return False
    origin = a.vert.co
    x = a.link_loop_next.vert.co - origin
    y = a.face.normal.cross(x)
    scale = x.length_squared
    if scale < 1e-20:
        return False
    loops = list(a.face.loops) + list(b.face.loops)
    basis = [(loop, (loop.vert.co - origin).dot(x) / scale,
              (loop.vert.co - origin).dot(y) / scale) for loop in loops]
    ref, u, v = max(basis, key=lambda t: abs(t[2]))
    if abs(v) < 1e-6:
        return False
    for layer in layers:
        start = a[layer].uv
        dx = a.link_loop_next[layer].uv - start
        dy = (ref[layer].uv - start - u * dx) / v
        if any((loop[layer].uv - start - s * dx - t * dy).length > 1e-5 for loop, s, t in basis):
            return False
    return True


def prepare(obj, budget):
    # Mark each edge-connected shell on faces, so losing even a small shell
    # inside a much larger mesh cannot pass the final geometry checks.
    mesh = obj.data
    bm = bmesh.new()
    try:
        bm.from_mesh(mesh)
        uv = list(bm.loops.layers.uv.values())
        labels = np.zeros(len(bm.faces), dtype=np.int32)
        shells = 0
        for seed in bm.faces:
            if labels[seed.index]:
                continue
            shells += 1
            labels[seed.index] = shells
            stack = [seed]
            small = []
            while stack:
                face = stack.pop()
                if len(small) <= 12:
                    small.append(face)
                for edge in face.edges:
                    for other in edge.link_faces:
                        if not labels[other.index]:
                            labels[other.index] = shells
                            stack.append(other)
            if len(small) <= 12:
                for face in small:
                    for vert in face.verts:
                        vert.tag = True
        planar, used = [], set()
        for edge in bm.edges:
            # Flat-shaded FBX often marks every edge sharp. Use the actual
            # dihedral angle instead, so smooth geometry can still collapse.
            if edge.is_contiguous and not edge.seam:
                a, b = edge.link_loops
                if (a.face.material_index == b.face.material_index
                        and a.face.normal.dot(b.face.normal) > 0.5
                        and all(a[layer].uv == b.link_loop_next[layer].uv
                                and b[layer].uv == a.link_loop_next[layer].uv for layer in uv)):
                    if (len(planar) < budget and a.face not in used and b.face not in used
                            and affine_pair(a, b, uv)):
                        planar.append(edge)
                        used.update((a.face, b.face))
                    continue
            for vert in edge.verts:
                vert.tag = True
        free = [v.index for v in bm.verts if not v.tag]
        if not free and not planar:
            return None
        attr = mesh.attributes.new('_lowpoly_shell', 'INT', 'FACE')
        attr.data.foreach_set('value', labels)
        merged = None
        if planar:
            layer = bm.faces.layers.int.new(attr.name)
            for face in bm.faces:
                face[layer] = int(labels[face.index])
            bmesh.ops.dissolve_edges(bm, edges=planar, use_verts=False)
            merged = mesh.copy()
            bm.to_mesh(merged)
            merged.update()
    finally:
        bm.free()
    if not free:
        return None, None, attr.name, shells, merged
    group = obj.vertex_groups.new(name='_lowpoly_free')
    group.add(free, 1.0, 'REPLACE')
    mod = obj.modifiers.new('Static low poly', 'DECIMATE')
    mod.decimate_type = 'COLLAPSE'
    mod.vertex_group = group.name
    mod.use_collapse_triangulate = False
    return mod, group.name, attr.name, shells, merged


def geometry(mesh, key, shells):
    labels = np.empty(len(mesh.polygons), np.int32)
    mesh.attributes[key].data.foreach_get('value', labels)
    if not labels.size or labels.min() < 1 or labels.max() > shells:
        raise ValueError('Invalid shell after decimation')
    materials = np.empty_like(labels)
    mesh.polygons.foreach_get('material_index', materials)
    regions = np.unique((labels.astype(np.int64) << 32) + materials)
    areas = np.empty(len(labels), np.float32)
    mesh.polygons.foreach_get('area', areas)
    area = np.bincount(labels, weights=areas, minlength=shells + 1)[1:]
    if not np.isfinite(area).all() or (area <= 0).any():
        raise ValueError('Missing or degenerate mesh component')
    xyz = np.empty((len(mesh.vertices), 3), np.float32)
    mesh.vertices.foreach_get('co', xyz.ravel())
    indices = np.empty(len(mesh.loops), np.int32)
    mesh.loops.foreach_get('vertex_index', indices)
    counts = np.empty_like(labels)
    mesh.polygons.foreach_get('loop_total', counts)
    ids = np.repeat(labels - 1, counts)
    lo, hi = np.full((shells, 3), np.inf), np.full((shells, 3), -np.inf)
    np.minimum.at(lo, ids, xyz[indices])
    np.maximum.at(hi, ids, xyz[indices])
    if not np.isfinite(hi - lo).all():
        raise ValueError('Invalid mesh bounds')
    for layer in mesh.uv_layers:
        coords = np.empty(2 * len(mesh.loops), np.float32)
        layer.uv.foreach_get('vector', coords)
        if not np.isfinite(coords).all():
            raise ValueError('Invalid UV coordinates')
    return regions, area, lo, hi


def safe(original, result, key, shells, baseline):
    regions, area, lo, hi = baseline
    try:
        new_regions, new_area, new_lo, new_hi = geometry(result, key, shells)
    except (KeyError, ValueError):
        return False
    tolerance = .06 * (hi - lo).max(axis=1, keepdims=True)
    return (np.array_equal(regions, new_regions) and len(original.uv_layers) == len(result.uv_layers)
            and (abs(new_area / area - 1) <= .2).all() and (abs(new_lo - lo) <= tolerance).all()
            and (abs(new_hi - hi) <= tolerance).all())


def simplify(objects, source_faces, target, automatic):
    jobs, chosen = {}, {}
    count = source_faces
    for obj in objects:
        if obj.data.users > 1:
            obj.data = obj.data.copy()
        job = prepare(obj, max(0, count - target)) if len(obj.data.polygons) > 12 else None
        if not job:
            continue
        mod, group, key, shells, merged = job
        baseline = geometry(obj.data, key, shells)
        jobs[obj] = mod, group, key, shells, baseline
        if merged and safe(obj.data, merged, key, shells, baseline) and len(merged.polygons) < len(obj.data.polygons):
            chosen[obj] = merged
            count -= len(obj.data.polygons) - len(merged.polygons)

    # Collapse ratio is measured in triangles. Keep an independent incumbent
    # per object: an unsafe trial never replaces a planar merge or the source.
    # The fallback sweep handles discontinuities from locked hard-surface edges.
    low, high = 0.0, 1.0
    ratio = target / source_faces
    sweep = iter((.5, .65, .75, .85, .9, .95, .98, .3, .1, .01))
    for step in range(18):
        if count < source_faces and abs(count - target) <= target * .01:
            break
        for mod, *_ in jobs.values():
            if mod:
                mod.ratio = ratio
        graph = bpy.context.evaluated_depsgraph_get()
        trial = source_faces
        for obj, (mod, group, key, shells, baseline) in jobs.items():
            if not mod:
                continue
            evaluated = obj.evaluated_get(graph)
            size = len(evaluated.data.polygons)
            trial -= max(0, len(obj.data.polygons) - size)
            proposed = count + size - len(chosen.get(obj, obj.data).polygons)
            if size >= len(obj.data.polygons) or abs(proposed - target) >= abs(count - target):
                continue
            result = bpy.data.meshes.new_from_object(evaluated, preserve_all_data_layers=True, depsgraph=graph)
            if safe(obj.data, result, key, shells, baseline):
                if obj in chosen:
                    bpy.data.meshes.remove(chosen[obj])
                chosen[obj] = result
                count = proposed
            else:
                bpy.data.meshes.remove(result)
        if step < 7:
            if trial > target:
                high = ratio
            else:
                low = ratio
            ratio = (low + high) / 2
        else:
            ratio = next(sweep, .99)
    if count >= source_faces or (not automatic and abs(count - target) > target * .05):
        raise ValueError(f'Cannot safely reach {target} polygons; closest: {count}')
    for obj, (mod, group, key, *_) in jobs.items():
        if mod:
            obj.modifiers.remove(mod)
        if obj in chosen:
            obj.data = chosen[obj]
        obj.data.attributes.remove(obj.data.attributes[key])
        if group and group in obj.vertex_groups:
            obj.vertex_groups.remove(obj.vertex_groups[group])
    bpy.context.view_layer.update()
    if sum(len(o.data.polygons) for o in objects) != count:
        raise RuntimeError('Unexpected final face count')
    return count


def main(source, output, target):
    source, output = Path(source).resolve(), Path(output).resolve()
    if not source.is_file() or source.suffix.lower() != '.fbx':
        raise ValueError('Expected an existing FBX file')
    automatic = target == 'auto'
    if not automatic and (not target.isascii() or not target.isdecimal() or int(target) <= 0):
        raise ValueError('Expected auto or a positive integer polygon target')
    output.mkdir(parents=True, exist_ok=True)
    if any(output.iterdir()):
        raise ValueError('Expected an independent empty output directory')
    bpy.ops.wm.read_factory_settings(use_empty=True)
    if 'FINISHED' not in bpy.ops.import_scene.fbx(filepath=str(source), use_anim=False, use_image_search=False):
        raise RuntimeError('FBX import failed')
    objects = [o for o in bpy.context.scene.objects if o.type == 'MESH' and o.data.polygons]
    if any(o.modifiers or o.data.shape_keys for o in objects):
        raise ValueError('Only static meshes without modifiers or shape keys are supported')
    source_faces = sum(len(o.data.polygons) for o in objects)
    target = max(1, round(source_faces * .4)) if automatic else int(target)
    if target >= source_faces:
        raise ValueError(f'Target must be below source polygon count ({source_faces})')
    faces = simplify(objects, source_faces, target, automatic)
    textures(output)
    if 'FINISHED' not in bpy.ops.export_scene.fbx(
            filepath=str(output / 'model.fbx'), object_types={'EMPTY', 'MESH'},
            axis_forward='-Y', axis_up='Z', apply_unit_scale=True, bake_anim=False,
            path_mode='COPY', embed_textures=True):
        raise RuntimeError('FBX export failed')
    report = {'faces': faces, 'sourceFaces': source_faces, 'targetFaces': target,
              'meshCount': len(objects), 'method': 'DECIMATE_COLLAPSE', 'auto': automatic,
              'targetMet': abs(faces - target) <= target * .05}
    (output / 'lowpoly.json').write_text(json.dumps(report, indent=2), encoding='utf-8')


if __name__ == '__main__':
    main(*sys.argv[sys.argv.index('--') + 1:])
