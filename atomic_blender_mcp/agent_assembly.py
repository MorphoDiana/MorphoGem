"""Background Blender: -P agent_assembly.py -- <absolute config.json> <absolute outputDir>."""
import json
import math
from pathlib import Path
import sys

import bpy
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from agent_geometry import topology_report


def read_parts(config, output):
    if not config.is_absolute() or not output.is_absolute():
        raise ValueError('Expected absolute config and output paths')
    parts = json.loads(config.read_text(encoding='utf-8-sig'))['parts']
    if not isinstance(parts, list) or not parts:
        raise ValueError('Expected a non-empty parts array')
    ids = set()
    for part in parts:
        key = part['partId']
        if not isinstance(key, str) or not key.strip() or key in ids:
            raise ValueError(f'Invalid or duplicate partId: {key!r}')
        ids.add(key)
        source = Path(part['fbx'])
        if not source.is_absolute() or source.suffix.lower() != '.fbx' or not source.is_file():
            raise ValueError(f'{key}: expected an absolute existing FBX path')
        if source.resolve() == (output / 'model.fbx').resolve():
            raise ValueError(f'{key}: output would overwrite the source')
        scale = part.setdefault('scale', 1)
        if isinstance(scale, list):
            if len(scale) != 3 or any(type(v) not in (int, float) or v != scale[0] for v in scale):
                raise ValueError(f'{key}: revise non-uniform scale')
            part['scale'] = scale[0]
        for field in ('position', 'rotation', 'scale'):
            values = [part[field]] if field == 'scale' else part[field]
            if (not isinstance(values, list) or len(values) != (1 if field == 'scale' else 3)
                    or any(type(v) not in (float, int) or not math.isfinite(v) for v in values)):
                raise ValueError(f'{key}: invalid {field}')
        if part['scale'] <= 0 or part['scale'] > 1000:
            raise ValueError(f'{key}: scale must be in (0, 1000]')
    return parts


def pack_images(images, index, key, warnings):
    # COPY flattens paths and the FBX exporter embeds only once per destination.
    # Give every image a distinct basename, including images already packed by FBX.
    for number, image in enumerate(images):
        path = Path(bpy.path.abspath(image.filepath))
        if not image.packed_file:
            if not path.is_file():
                warnings.append(f'{key}: missing texture {path.name}')
                continue
            image.pack()
        name = f'p{index}_{number}_{path.name}'
        image.name = name
        image.filepath_raw = '//model.fbm/' + name
        for packed in image.packed_files:
            packed.filepath = image.filepath_raw


def measure(objects, key, warnings):
    low, high = np.full(3, np.inf), np.full(3, -np.inf)
    faces = 0
    for obj in objects:
        if obj.type != 'MESH' or not obj.data.polygons or obj.hide_render:
            continue
        mesh = obj.data
        faces += len(mesh.polygons)
        coords = np.empty(len(mesh.vertices) * 3, np.float32)
        mesh.vertices.foreach_get('co', coords)
        matrix = np.asarray(obj.matrix_world)
        xyz = coords.reshape(-1, 3) @ matrix[:3, :3].T + matrix[:3, 3]
        low = np.minimum(low, xyz.min(axis=0))
        high = np.maximum(high, xyz.max(axis=0))
    if not faces:
        raise ValueError(f'{key}: no renderable mesh faces')
    size = high - low
    if not np.isfinite(size).all():
        raise ValueError(f'{key}: non-finite bounds')
    if size.min() <= 1e-8 or size.max() < 1e-5 or size.max() > 1000:
        warnings.append(f'{key}: degenerate or extreme dimensions (m): {size.tolist()}')
    return faces, low, high


def import_part(part, index, warnings):
    key = part['partId']
    before = set(bpy.data.objects)
    images = set(bpy.data.images)
    bpy.ops.import_scene.fbx(filepath=part['fbx'], use_image_search=False, use_anim=False)
    objects = [obj for obj in bpy.data.objects if obj not in before]
    pack_images([img for img in bpy.data.images if img not in images], index, key, warnings)

    # Transform only the new common parent. Preserve FBX root offsets, nested
    # transforms and mesh origins; never recenter or normalize the geometry.
    root = bpy.data.objects.new(key, None)
    bpy.context.scene.collection.objects.link(root)
    for obj in objects:
        if obj.parent is None:
            obj.parent = root
    root.location = part['position']
    root.rotation_euler = tuple(map(math.radians, part['rotation']))
    root.scale = (part['scale'],) * 3
    bpy.context.view_layer.update()
    faces, low, high = measure(objects, key, warnings)
    return {'partId': key, 'partName': part.get('partName', key), 'root': root.name,
            'position': part['position'], 'rotation': part['rotation'], 'scale': part['scale'],
            'faces': faces, 'bounds': {'min': low.tolist(), 'max': high.tolist()}}


def check_fit(parts, warnings):
    # Conservative AABB hints, not mesh collision tests. A chain of touching
    # parts is connected even when the first and last parts are far apart.
    boxes = [(np.array(p['bounds']['min']), np.array(p['bounds']['max'])) for p in parts]
    spans = [max(hi - lo) for lo, hi in boxes]
    connected = [set() for _ in parts]
    for i, (lo, hi) in enumerate(boxes):
        for j in range(i):
            other_lo, other_hi = boxes[j]
            overlap = np.minimum(hi, other_hi) - np.maximum(lo, other_lo)
            tolerance = max(1e-6, 0.01 * min(spans[i], spans[j]))
            if overlap.min() >= -tolerance:
                connected[i].add(j)
                connected[j].add(i)
            if np.all(overlap > 0.2 * np.minimum(hi - lo, other_hi - other_lo)):
                warnings.append(f"{parts[i]['partId']} / {parts[j]['partId']}: possible interpenetration (AABB)")
    seen, pending = set(), {0}
    while pending:
        i = pending.pop()
        seen.add(i)
        pending.update(connected[i] - seen)
    for i, part in enumerate(parts):
        if i not in seen:
            warnings.append(f"{part['partId']}: possibly detached from {parts[0]['partId']} (AABB)")
        if spans[i] < max(spans) * 0.001:
            warnings.append(f"{part['partId']}: extreme relative size; check units")


def main(config, output):
    sources = read_parts(config, output)
    bpy.ops.wm.read_factory_settings(use_empty=True)
    units = bpy.context.scene.unit_settings
    units.system = 'METRIC'
    units.scale_length = 1.0
    warnings = []
    parts = [import_part(part, i, warnings) for i, part in enumerate(sources)]
    check_fit(parts, warnings)
    report = {'faces': sum(p['faces'] for p in parts), 'parts': parts, 'warnings': warnings}
    report['topology'] = topology_report(bpy.context.scene.objects)
    output.mkdir(parents=True, exist_ok=True)
    bpy.context.preferences.filepaths.save_version = 0
    if 'FINISHED' not in bpy.ops.wm.save_as_mainfile(filepath=str(output / 'model.blend'), relative_remap=False):
        raise RuntimeError('Could not save assembly blend')
    if 'FINISHED' not in bpy.ops.export_scene.fbx(
            filepath=str(output / 'model.fbx'), object_types={'EMPTY', 'MESH', 'ARMATURE'},
            axis_forward='-Y', axis_up='Z', apply_unit_scale=True, bake_anim=False,
            add_leaf_bones=False, path_mode='COPY', embed_textures=True, use_triangles=False):
        raise RuntimeError('Could not export assembly FBX')
    (output / 'assembly.json').write_text(json.dumps(report, ensure_ascii=False, allow_nan=False, indent=2), encoding='utf-8')


if __name__ == '__main__':
    main(*map(Path, sys.argv[sys.argv.index('--') + 1:]))
