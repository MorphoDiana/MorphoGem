"""Atlas projection for Blender Agent FBX snapshots (not the node pipeline)."""
import math
import os

import bpy
import numpy as np
from mathutils import Vector
from mathutils.bvhtree import BVHTree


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
        status = bpy.ops.uv.smart_project(angle_limit=math.radians(58), margin_method='ADD',
                                          island_margin=max(.002, 3 / size), correct_aspect=False)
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


def _srgb(linear):
    x = np.clip(linear, 0, 1)
    return np.where(x <= .0031308, 12.92*x, 1.055*x**(1/2.4)-.055)


def _source(obj, slot, cache):
    # Save the original FBX albedo before changing the active UV. Unobserved
    # texels should not take the average color of unrelated visible objects.
    mat = slot.material if slot else None
    color = tuple(mat.diffuse_color[:3]) if mat else (.5, .5, .5)
    bsdf = next((n for n in mat.node_tree.nodes if n.type == 'BSDF_PRINCIPLED'), None) if mat and mat.node_tree else None
    image = None
    if bsdf:
        base = bsdf.inputs['Base Color']
        color = tuple(base.default_value[:3])
        if base.is_linked and base.links[0].from_node.type == 'TEX_IMAGE':
            image = base.links[0].from_node.image
    uv = pixels = None
    if image and image.size[0] and obj.data.uv_layers.active:
        if image not in cache:
            w, h = image.size
            buf = np.empty((h, w, 4), np.float32)
            image.pixels.foreach_get(buf.ravel())
            # Blender byte images expose normalized storage bytes, not linear RGB.
            cache[image] = _srgb(buf[..., :3]) if image.is_float else buf[..., :3]
        pixels = cache[image]
        uv = np.empty((len(obj.data.loops), 2), np.float32)
        obj.data.uv_layers.active.data.foreach_get('uv', uv.ravel())
    return _srgb(np.array(color)), uv, pixels


def _bind(objects, path):
    image = bpy.data.images.load(os.path.abspath(path), check_existing=False)
    image.colorspace_settings.name = 'sRGB'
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


def project_atlas(meshes, paths, output, size, directions, project, load, save, targets=None):
    views = []
    for name, path in paths.items():
        if name not in directions or not path or not os.path.isfile(path):
            continue
        rgba = load(path)
        y, x = np.nonzero(rgba[..., 3] > 28)
        if len(x) >= 16:
            crop = rgba[y.min():y.max()+1, x.min():x.max()+1]
            views.append((name, Vector(directions[name][0]), crop))
    if not views:
        raise ValueError('No usable orthographic foreground for Agent coloring')

    scene_objects = [obj for obj in meshes if obj.data.polygons]
    objects = [obj for obj in scene_objects if targets is None or obj.name in targets]
    if not objects or (targets is not None and set(targets) != {o.name for o in objects}):
        raise ValueError('Invalid projection targets: use exact FBX mesh names from part_review.json')
    cache = {}
    sources = {obj: [_source(obj, slot, cache) for slot in (list(obj.material_slots) or [None])]
               for obj in objects}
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
    extent = vertices.max(axis=0) - low
    epsilon = extent.max() * 1.e-6
    extent = np.maximum(extent, 1.e-12)
    atlas = np.zeros((size, size, 3), np.uint8)
    covered = np.zeros((size, size), bool)
    observed = np.zeros_like(covered)
    for obj in objects:
        mesh = obj.data
        uv = mesh.uv_layers[UV_NAME].data
        normals = obj.matrix_world.to_3x3().inverted_safe().transposed()
        for tri in mesh.loop_triangles:
            loops = list(tri.loops)
            coords = vertices[np.array(tri.vertices) + offsets[obj]]
            normal = (normals @ tri.normal).normalized()
            color, old_uv, pixels = sources[obj][tri.material_index]
            for y, x, weights in _texels(np.array([uv[i].uv for i in loops]), size):
                points = weights @ coords
                normalized = ((points - low) / extent).T
                total = np.zeros((len(x), 3))
                weight = np.zeros(len(x))
                for name, direction, rgba in views:
                    cosine = normal.dot(direction)
                    if cosine <= .12:
                        continue
                    u, v = project(*normalized, name)
                    h, w = rgba.shape[:2]
                    samples = rgba[np.rint(np.clip(v,0,1)*(h-1)).astype(int), np.rint(np.clip(u,0,1)*(w-1)).astype(int)]
                    # Offset along the actual camera ray, not the normal. Even a
                    # thin blocker counts; the tolerance scales with the asset.
                    valid = np.flatnonzero(samples[:, 3] >= 200)
                    visible = np.fromiter((bvh.ray_cast(Vector(points[i]) + direction*epsilon,
                                                        direction)[0] is None for i in valid), bool, len(valid))
                    ids = valid[visible]
                    factor = cosine ** 6
                    total[ids] += samples[ids, :3] * factor
                    weight[ids] += factor
                seen = weight > 0
                if old_uv is not None:
                    orig = weights @ old_uv[loops]
                    h, w = pixels.shape[:2]
                    color = pixels[(orig[:, 1]*h).astype(int) % h, (orig[:, 0]*w).astype(int) % w]
                total[~seen] = (color[~seen] if old_uv is not None else color) * 255
                total[seen] /= weight[seen, None]
                atlas[y, x] = np.rint(total).astype(np.uint8)
                covered[y, x] = True
                observed[y, x] = seen
    if not observed.any():
        raise ValueError('No visible Agent atlas texels; check geometry and reference directions')
    stats = {'covered_texels': int(covered.sum()), 'projected_texels': int(observed.sum()),
             'objects': [obj.name for obj in objects]}
    # Extend only into unused gutters. Never average across islands or wrap edges.
    for _ in range(6):
        previous = covered.copy()
        for dy, dx in ((1,0), (-1,0), (0,1), (0,-1)):
            dst = (slice(max(0,dy), size+min(0,dy)), slice(max(0,dx), size+min(0,dx)))
            src = (slice(max(0,-dy), size-max(0,dy)), slice(max(0,-dx), size-max(0,dx)))
            fill = previous[src] & ~covered[dst]
            atlas[dst][fill] = atlas[src][fill]
            covered[dst][fill] = True
    save(atlas[::-1], output)
    _bind(objects, output)
    return stats
