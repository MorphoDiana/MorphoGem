"""Static FBX simplification: -P agent_lowpoly.py -- source.fbx emptyDir faces|auto [auto|quad]."""
import json
import math
from pathlib import Path
import sys

import bmesh
import bpy
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from agent_geometry import polygon_counts, topology_report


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


def label_shells(bm):
    # Mark each edge-connected shell on faces, so losing even a small shell
    # inside a much larger mesh cannot pass the final geometry checks.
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
    return labels, shells


def prepare(obj, budget):
    mesh = obj.data
    bm = bmesh.new()
    try:
        bm.from_mesh(mesh)
        uv = list(bm.loops.layers.uv.values())
        labels, shells = label_shells(bm)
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


def compatible(edge, layers):
    if not edge.is_contiguous or edge.seam or not edge.smooth:
        return False
    a, b = edge.link_loops
    return (a.face.material_index == b.face.material_index
            and a.face.normal.dot(b.face.normal) > .94
            and all(a[uv].uv == b.link_loop_next[uv].uv and b[uv].uv == a.link_loop_next[uv].uv
                    for uv in layers))


def convex(points, normal):
    return all((p - points[i-1]).cross(points[(i+1) % 4] - p).dot(normal) > 0
               for i, p in enumerate(points))


def join_planar(bm, layers):
    # Constrain the operator itself: selecting faces alone would also let it
    # join across a different diagonal between two selected pairs.
    blocked = []
    for edge in bm.edges:
        if not edge.is_contiguous or edge.seam or any(len(f.verts) != 3 for f in edge.link_faces):
            continue
        a, b = edge.link_loops
        points = [a.vert.co, b.link_loop_prev.vert.co, b.vert.co, a.link_loop_prev.vert.co]
        if not (compatible(edge, layers) and convex(points, a.face.normal) and affine_pair(a, b, layers)):
            edge.seam = True
            blocked.append(edge)
    bmesh.ops.join_triangles(
        bm, faces=[f for f in bm.faces if len(f.verts) == 3],
        cmp_seam=True, cmp_sharp=True, cmp_uvs=True, cmp_vcols=False, cmp_materials=True,
        angle_face_threshold=.001, angle_shape_threshold=math.pi)
    for edge in blocked:
        if edge.is_valid:
            edge.seam = False


def strip_cost(edge, layers):
    if not compatible(edge, layers) or any(len(f.verts) != 4 for f in edge.link_faces):
        return None
    a, b = edge.link_loops
    # After removing both endpoints of this edge the four outer corners
    # must still form a convex quad with the original winding.
    corners = [b.link_loop_next.link_loop_next, b.link_loop_prev,
               a.link_loop_next.link_loop_next, a.link_loop_prev]
    if not convex([l.vert.co for l in corners], a.face.normal + b.face.normal):
        return None
    if layers and (a.face.normal - b.face.normal).length <= 1e-5 and not affine_pair(a, b, layers):
        return None
    for uv in layers:
        # The discarded UV samples must lie on the new two UV edges.
        for mid, left, right in ((a, corners[3], corners[0]), (b, corners[1], corners[2])):
            x, y = left[uv].uv - mid[uv].uv, right[uv].uv - mid[uv].uv
            if x.dot(y) > 1e-10 or abs(x.cross(y)) > 1e-6 * (x.length + y.length):
                return None
    return edge.calc_face_angle()


def strips(bm, layers, key, protected):
    # Follow opposite edges at regular vertices in both directions. Only
    # complete loops or boundary-to-boundary strips can lose both endpoints
    # of every dissolved edge without leaving a pentagon or T-junction.
    label = bm.faces.layers.int[key]
    visited = set()
    options = []
    for seed in bm.edges:
        if seed in visited or not seed.is_contiguous or seed.link_faces[0][label] in protected:
            continue
        stack, chain, faces = [seed], [], set()
        cost, valid = 0., True
        while stack:
            edge = stack.pop()
            if edge in visited:
                continue
            visited.add(edge)
            chain.append(edge)
            angle = strip_cost(edge, layers)
            if angle is None or any(f in faces for f in edge.link_faces):
                valid = False
            else:
                cost = max(cost, angle)
            faces.update(edge.link_faces)
            for v in edge.verts:
                if v.is_boundary and len(v.link_edges) == 3 and v.is_manifold:
                    continue
                if not v.is_manifold or len(v.link_edges) != 4:
                    valid = False
                    continue
                opposite = [e for e in v.link_edges if not any(f in edge.link_faces for f in e.link_faces)]
                if len(opposite) != 1:
                    valid = False
                else:
                    stack.append(opposite[0])
        if valid:
            options.append((cost, chain, faces))
    return sorted(options, key=lambda item: item[0])


def dissolve_strips(bm, goal, key, protected):
    layers = list(bm.loops.layers.uv.values())
    while len(bm.faces) > goal:
        remaining = len(bm.faces) - goal
        batch, used = [], set()
        for _, chain, faces in strips(bm, layers, key, protected):
            if len(chain) >= 2 * remaining or not used.isdisjoint(faces):
                continue
            batch.extend(chain)
            used.update(faces)
            remaining -= len(chain)
            if remaining <= 0:
                break
        if not batch:
            break
        before = len(bm.faces)
        bmesh.ops.dissolve_edges(bm, edges=batch, use_verts=True)
        bm.normal_update()
        if len(bm.faces) != before - len(batch) or any(len(f.verts) > 4 for f in bm.faces):
            return False
    return True


def quad_candidates(obj, goal):
    original = obj.data
    bm = bmesh.new()
    bm.from_mesh(original)
    labels, shells = label_shells(bm)
    attr = original.attributes.new('_lowpoly_shell', 'INT', 'FACE')
    key = attr.name
    attr.data.foreach_set('value', labels)
    baseline = geometry(original, key, shells)
    protected = set(np.flatnonzero(np.bincount(labels) <= 12)) - {0}
    layer = bm.faces.layers.int.new(key)
    for f in bm.faces:
        f[layer] = int(labels[f.index])
    # Blender synthesizes all-sharp edges from flat FBX split normals even
    # where no edge smoothing flags were authored. Keep local sharp markings.
    if original.has_custom_normals and not any(e.smooth for e in bm.edges):
        for e in bm.edges:
            if e.is_contiguous and e.calc_face_angle() < math.radians(20):
                e.smooth = True
    layers = list(bm.loops.layers.uv.values())
    if any(len(f.verts) == 3 for f in bm.faces):
        join_planar(bm, layers)
        bm.normal_update()
    # UNSUBDIV has no boundary mask. Only use it on unrestricted quad grids.
    unrestricted = (not protected and all(len(f.verts) == 4 for f in bm.faces)
                    and all(compatible(e, layers) for e in bm.edges))
    base = original.copy()
    bm.to_mesh(base)
    bm.free()
    base.update()
    choices = [original]

    def consider(mesh):
        counts = polygon_counts(mesh)
        if (counts['faces'] <= len(original.polygons) and not counts['ngon_faces']
                and safe(original, mesh, key, shells, baseline)):
            choices.append(mesh)
            return True
        bpy.data.meshes.remove(mesh)
        return False

    if not consider(base):
        return key, choices
    if unrestricted and len(base.polygons) > goal:
        obj.data = base
        mod = obj.modifiers.new('Quad grid', 'DECIMATE')
        mod.decimate_type = 'UNSUBDIV'
        try:
            for i in range(1, 7):
                mod.iterations = i
                graph = bpy.context.evaluated_depsgraph_get()
                evaluated = obj.evaluated_get(graph)
                if len(evaluated.data.polygons) >= len(base.polygons):
                    continue
                mesh = bpy.data.meshes.new_from_object(evaluated, preserve_all_data_layers=True, depsgraph=graph)
                consider(mesh)
        finally:
            obj.modifiers.remove(mod)
            obj.data = original
    for mesh in sorted(choices[1:], key=lambda m: len(m.polygons)):
        if len(mesh.polygons) <= goal or any(len(c.polygons) == goal for c in choices):
            continue
        bm = bmesh.new()
        try:
            bm.from_mesh(mesh)
            if (dissolve_strips(bm, goal, key, protected) and len(bm.faces) < len(mesh.polygons)):
                trial = mesh.copy()
                bm.to_mesh(trial)
                trial.update()
                consider(trial)
        finally:
            bm.free()
    return key, choices


def validate_quad(stats, source_faces, target, automatic):
    count = stats['faces']
    if stats['ngonFaces'] or stats['quadFaces'] < .95 * count:
        raise ValueError(f'Unsafe quad topology: {stats}')
    if count >= source_faces or (not automatic and abs(count - target) > target * .05):
        raise ValueError(f'Cannot safely reach {target} quad polygons; closest: {count}')


def simplify_quad(objects, source_faces, target, automatic):
    # Reserve small objects first, then apportion the remaining budget.
    remaining, budget = source_faces, target
    for obj in sorted(objects, key=lambda o: len(o.data.polygons)):
        if obj.data.users > 1:
            obj.data = obj.data.copy()
        size = len(obj.data.polygons)
        goal = max(1, round(size * budget / remaining))
        key, choices = quad_candidates(obj, goal)

        def rank(mesh):
            counts = polygon_counts(mesh)
            return (counts['ngon_faces'], max(0, .95 * counts['faces'] - counts['quad_faces']),
                    abs(counts['faces'] - goal))

        best = min(choices, key=rank)
        remaining -= size
        budget -= len(best.polygons)
        obj.data = best
        for mesh in choices:
            if mesh != best and not mesh.users:
                bpy.data.meshes.remove(mesh)
        best.attributes.remove(best.attributes[key])
    bpy.context.view_layer.update()
    validate_quad(topology_report(objects), source_faces, target, automatic)


def main(source, output, target, topology='auto'):
    if topology not in ('auto', 'quad'):
        raise ValueError('Expected auto or quad topology')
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
    if topology == 'quad':
        simplify_quad(objects, source_faces, target, automatic)
    else:
        simplify(objects, source_faces, target, automatic)
    textures(output)
    if 'FINISHED' not in bpy.ops.export_scene.fbx(
            filepath=str(output / 'model.fbx'), object_types={'EMPTY', 'MESH'},
            axis_forward='-Y', axis_up='Z', apply_unit_scale=True, bake_anim=False,
            path_mode='COPY', embed_textures=True, use_triangles=False):
        raise RuntimeError('FBX export failed')
    mesh_count = len(objects)
    bpy.ops.wm.read_factory_settings(use_empty=True)
    if 'FINISHED' not in bpy.ops.import_scene.fbx(filepath=str(output / 'model.fbx'),
                                                 use_anim=False, use_image_search=False):
        raise RuntimeError('FBX verification import failed')
    report = topology_report(bpy.context.scene.objects)
    if topology == 'quad':
        try:
            validate_quad(report, source_faces, target, automatic)
        except ValueError:
            (output / 'model.fbx').unlink()
            raise
    report.update(sourceFaces=source_faces, targetFaces=target, topology=topology,
                  meshCount=mesh_count, method='QUAD_RETOPO' if topology == 'quad' else 'DECIMATE_COLLAPSE',
                  auto=automatic, targetMet=abs(report['faces'] - target) <= target * .05)
    (output / 'lowpoly.json').write_text(json.dumps(report, indent=2), encoding='utf-8')


if __name__ == '__main__':
    main(*sys.argv[sys.argv.index('--') + 1:])
