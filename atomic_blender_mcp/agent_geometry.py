"""Texture-independent, visible object IDs and surface evidence from the actual exported FBX.

Run under background Blender. No build scripts, lights, material maps or source
images are used to infer the geometry. Unit face normals are in camera space.
"""
import argparse
import json
import sys
from pathlib import Path

import numpy as np

SIZE = 1024
# camera position direction, camera up. Match lookdev_pipeline.py.
CAMERAS = {
    'front': ((0, -1, 0), (0, 0, 1)), 'back': ((0, 1, 0), (0, 0, 1)),
    'left': ((1, 0, 0), (0, 0, 1)), 'right': ((-1, 0, 0), (0, 0, 1)),
    'top': ((0, 0, 1), (0, 1, 0)), 'bottom': ((0, 0, -1), (0, -1, 0)),
    'iso': ((1, -1.6, .9), (0, 0, 1)),
    'iso_back': ((-1, 1.6, .85), (0, 0, 1)),
    'underside': ((1, -1.45, -.85), (0, 0, 1)),
}
CAMERAS['side'] = CAMERAS['right']


def polygon_counts(mesh):
    sizes = np.empty(len(mesh.polygons), np.int32)
    mesh.polygons.foreach_get('loop_total', sizes)
    return dict(faces=len(sizes), quad_faces=int(np.count_nonzero(sizes == 4)),
                tri_faces=int(np.count_nonzero(sizes == 3)), ngon_faces=int(np.count_nonzero(sizes > 4)))


def quad_pct(counts):
    return round(100 * counts['quad_faces'] / counts['faces'], 2) if counts['faces'] else 0.0


def topology_report(objects):
    counts = [polygon_counts(o.data) for o in objects if o.type == 'MESH']
    totals = sum_counts(counts)
    return dict(faces=totals['faces'], quadFaces=totals['quad_faces'], triFaces=totals['tri_faces'],
                ngonFaces=totals['ngon_faces'], quadPct=quad_pct(totals))


def sum_counts(parts):
    return {k: sum(p[k] for p in parts) for k in ('faces', 'quad_faces', 'tri_faces', 'ngon_faces')}


def scene_meshes(fbx, out=None):
    import bpy
    from mathutils.bvhtree import BVHTree

    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.fbx(filepath=str(fbx), use_image_search=False, use_anim=False)
    bpy.context.view_layer.update()
    vertices, triangles, owners, parts = [], [], [], []
    total_area = aligned_area = 0.
    has_reference = any(token in ob.name.casefold() for ob in bpy.context.scene.objects
                        for token in ('mg_reference_hull', 'visual_hull'))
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
        if out is not None:
            # Cross products in world coordinates include non-uniform object scale.
            a, b, c = xyz[faces.reshape(-1, 3)].transpose(1, 0, 2)
            cross = np.cross(b - a, c - a)
            twice_area = np.linalg.norm(cross, axis=1)
            aligned = np.abs(cross).max(axis=1) >= .985 * twice_area
            total_area += float(twice_area.sum())
            aligned_area += float(twice_area[aligned].sum())
        faces += len(vertices)
        triangles.extend(faces.reshape(-1, 3).tolist())
        vertices.extend(xyz.tolist())
        idx = len(parts)+1
        owners.extend([idx]*len(mesh.loop_triangles))
        counts = polygon_counts(mesh)
        parts.append({'id':idx, 'name':ob.name, 'triangles':len(mesh.loop_triangles),
                      **counts, 'quad_pct':quad_pct(counts),
                      'center':((xyz.min(0)+xyz.max(0))*.5).round(5).tolist(),
                      'size':np.ptp(xyz, axis=0).round(5).tolist(), 'uv':bool(mesh.uv_layers),
                      'materials':[m.name for m in mesh.materials if m]})
    if not triangles:
        raise ValueError('No triangles in exported asset')
    points = np.array(vertices)
    if out is not None:
        lo, hi = points.min(0), points.max(0)
        offset = (lo + hi) / 2
        offset[2] = lo[2]
        bounds = dict(min=lo.tolist(), max=hi.tolist(), size=(hi-lo).tolist(),
                      bottom_center_offset=offset.tolist(), total_triangles=len(triangles),
                      object_count=len(parts), object_names=[p['name'] for p in parts],
                      has_reference_hull_object=has_reference,
                      axis_aligned_area_pct=round(100 * aligned_area / total_area, 5) if total_area else 0.)
        counts = sum_counts(parts)
        bounds.update(counts, quad_pct=quad_pct(counts))
        bounds['total_faces'] = bounds.pop('faces')
        (out / 'scene_bounds.json').write_text(json.dumps(bounds, allow_nan=False), encoding='utf8')
    return BVHTree.FromPolygons(vertices, triangles, all_triangles=True), points, owners, parts


def project(tree, points, owners, view, size=SIZE):
    from mathutils import Vector

    facing, up = map(Vector, CAMERAS[view])
    facing.normalize()
    right = up.cross(facing).normalized()
    up = facing.cross(right).normalized()
    p = points @ np.asarray([right, up, facing]).T
    lo, hi = p.min(0), p.max(0)
    cx, cy, _ = (lo+hi)/2
    span = max(hi[0]-lo[0], hi[1]-lo[1], 1e-7)
    # Same tight, aspect-preserving registration as the 2D diagnostic.
    step = span / round(size*.84)
    start = right*float(cx) + up*float(cy) + facing*float(hi[2]+span)
    depth = np.zeros((size, size), np.float32)
    normal = np.zeros((size, size, 3), np.float32)
    ids = np.zeros((size, size), np.int32)
    # The camera is centered on the projected bounds. Round outwards for grazing rays.
    x0, y0 = np.maximum(0, np.floor(size/2 - (hi[:2]-lo[:2])/(2*step)).astype(int))
    ray = -facing
    for y in range(y0, size-y0):
        origin = start + up*((size/2-y-.5)*step)
        for x in range(x0, size-x0):
            _, n, i, d = tree.ray_cast(origin + right*((x+.5-size/2)*step), ray)
            if i is None:
                continue
            ids[y,x] = owners[i]
            normal[y,x] = (n.dot(right), n.dot(up), n.dot(facing))
            depth[y,x] = d / step
    return ids, normal, depth


def main(argv):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('src')
    parser.add_argument('dest')
    parser.add_argument('names')
    parser.add_argument('resolution', nargs='?', type=int)
    parser.add_argument('--size', type=int)
    args = parser.parse_args(argv)
    size = args.size if args.size is not None else args.resolution
    if size is None:
        size = SIZE
    if size < 64:
        parser.error('size must be at least 64')
    out = Path(args.dest)
    out.mkdir(parents=True, exist_ok=True)
    bvh, pts, owners, parts = scene_meshes(Path(args.src).resolve(), out)
    bounds_path = out / 'scene_bounds.json'
    bounds = json.loads(bounds_path.read_text(encoding='utf8'))
    for part in parts:
        part.update(visible_px=0, visible_views=[])
    backfaces = hits = 0
    for name in dict.fromkeys(args.names.split(',')):
        if name not in CAMERAS:
            continue
        ids, normals, depth = project(bvh, pts, owners, name, size)
        counts = np.bincount(ids.ravel(), minlength=len(parts)+1)
        for part in parts:
            count = int(counts[part['id']])
            if count:
                part['visible_px'] += count
                part['visible_views'].append(name)
        hits += int(counts[1:].sum())
        # Preserve face-forward buffers for shading, with reversible winding evidence.
        backface_mask = normals[..., 2] < 0
        backfaces += int(backface_mask.sum())
        normals[backface_mask] *= -1
        np.savez_compressed(out / f'{name}.npz', ids=ids, normals=normals, depth=depth,
                            backface_mask=backface_mask)
    for part in parts:
        part['buried'] = part['visible_px'] < 16 and part['triangles'] >= 12
    buried = [p for p in parts if p['buried']]
    bounds.update(buried_parts=[p['name'] for p in buried],
                  buried_face_pct=round(100 * sum(p['triangles'] for p in buried) / bounds['total_triangles'], 5),
                  backface_hit_px=backfaces, flipped_normal_pct=round(100 * backfaces / max(1, hits), 5))
    bounds_path.write_text(json.dumps(bounds, allow_nan=False), encoding='utf8')
    (out / 'parts.json').write_text(json.dumps(parts,ensure_ascii=False,allow_nan=False),encoding='utf8')


if __name__ == '__main__':
    main(sys.argv[sys.argv.index('--')+1:])
