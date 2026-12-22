"""Texture-independent, visible object IDs and surface evidence from the actual exported FBX.

Run under background Blender. No build scripts, lights, material maps or source
images are used to infer the geometry. Unit face normals are in camera space.
"""
import json
import sys
from pathlib import Path

import bpy
import numpy as np
from mathutils import Vector
from mathutils.bvhtree import BVHTree

SIZE = 512
# camera position direction, camera up. Match lookdev_pipeline.py.
CAMERAS = {
    'front': ((0, -1, 0), (0, 0, 1)), 'back': ((0, 1, 0), (0, 0, 1)),
    'left': ((1, 0, 0), (0, 0, 1)), 'right': ((-1, 0, 0), (0, 0, 1)),
    'top': ((0, 0, 1), (0, 1, 0)), 'bottom': ((0, 0, -1), (0, -1, 0)),
    'iso': ((1, -1.6, .9), (0, 0, 1)),
}
CAMERAS['side'] = CAMERAS['right']


def scene_meshes(fbx):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.fbx(filepath=str(fbx), use_image_search=False, use_anim=False)
    bpy.context.view_layer.update()
    vertices, triangles, owners, parts = [], [], [], []
    for ob in bpy.context.scene.objects:
        if ob.type != 'MESH' or not ob.data.polygons or ob.hide_render:
            continue
        mesh = ob.data
        coords = np.empty(len(mesh.vertices) * 3, np.float32)
        mesh.vertices.foreach_get('co', coords)
        matrix = np.asarray(ob.matrix_world)
        xyz = coords.reshape(-1, 3) @ matrix[:3, :3].T + matrix[:3, 3]
        mesh.calc_loop_triangles()
        faces = np.empty(len(mesh.loop_triangles)*3, np.int32)
        mesh.loop_triangles.foreach_get('vertices', faces)
        faces += len(vertices)
        triangles.extend(faces.reshape(-1, 3).tolist())
        vertices.extend(xyz.tolist())
        idx = len(parts)+1
        owners.extend([idx]*len(mesh.loop_triangles))
        parts.append({'id':idx, 'name':ob.name, 'triangles':len(mesh.loop_triangles),
                      'center':((xyz.min(0)+xyz.max(0))*.5).round(5).tolist(),
                      'size':np.ptp(xyz, axis=0).round(5).tolist(), 'uv':bool(mesh.uv_layers),
                      'materials':[m.name for m in mesh.materials if m]})
    if not triangles:
        raise ValueError('No triangles in exported asset')
    return BVHTree.FromPolygons(vertices, triangles, all_triangles=True), np.array(vertices), owners, parts


def project(tree, points, owners, view):
    facing, up = map(Vector, CAMERAS[view])
    facing.normalize()
    right = up.cross(facing).normalized()
    up = facing.cross(right).normalized()
    p = points @ np.asarray([right, up, facing]).T
    lo, hi = p.min(0), p.max(0)
    cx, cy, _ = (lo+hi)/2
    span = max(hi[0]-lo[0], hi[1]-lo[1], 1e-7)
    # Same tight, aspect-preserving registration as the 2D diagnostic.
    step = span / round(SIZE*.84)
    start = right*float(cx) + up*float(cy) + facing*float(hi[2]+span)
    depth = np.zeros((SIZE, SIZE), np.float32)
    normal = np.zeros((SIZE, SIZE, 3), np.float32)
    ids = np.zeros((SIZE, SIZE), np.int32)
    ray = -facing
    for y in range(SIZE):
        origin = start + up*((SIZE/2-y-.5)*step)
        for x in range(SIZE):
            _, n, i, d = tree.ray_cast(origin + right*((x+.5-SIZE/2)*step), ray)
            if i is None:
                continue
            ids[y,x] = owners[i]
            if n.dot(facing) < 0:
                n.negate()
            normal[y,x] = (n.dot(right), n.dot(up), n.dot(facing))
            depth[y,x] = d / step
    return ids, normal, depth


if __name__ == '__main__':
    src, dest, names = sys.argv[sys.argv.index('--')+1:]
    out = Path(dest)
    out.mkdir(parents=True, exist_ok=True)
    bvh, pts, owners, parts = scene_meshes(Path(src).resolve())
    for name in names.split(','):
        if name in CAMERAS:
            ids, normals, depth = project(bvh, pts, owners, name)
            np.savez_compressed(out / f'{name}.npz', ids=ids, normals=normals, depth=depth)
    (out / 'parts.json').write_text(json.dumps(parts,ensure_ascii=False,allow_nan=False),encoding='utf8')
