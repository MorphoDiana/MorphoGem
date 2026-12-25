'''Bake a world-axis reflection into a static FBX assembly under Blender.'''
import json
from pathlib import Path
import shutil
import sys

import bmesh
import bpy
from mathutils import Matrix, Vector

sys.path.insert(0, str(Path(__file__).resolve().parent))
from agent_geometry import topology_report


def _textures(source, dest):
    dest.mkdir(parents=True, exist_ok=True)
    used = set()
    for image in bpy.data.images:
        if image.source != 'FILE' or not image.users:
            continue
        path = Path(bpy.path.abspath(image.filepath))
        name = path.name or image.name
        target = dest / name
        index = 1
        while target.name.lower() in used:
            target = dest / f'{Path(name).stem}_{index}{Path(name).suffix}'
            index += 1
        used.add(target.name.lower())
        if image.packed_file:
            target.write_bytes(image.packed_file.data)
            image.unpack(method='REMOVE')
        else:
            src = next((p for p in (path, source.with_suffix('.fbm') / name, source.parent / name)
                        if p.is_file()), None)
            if src is None:
                raise FileNotFoundError(f'Missing texture {name}')
            if src.resolve() != target.resolve():
                shutil.copy2(src, target)
        image.filepath = str(target)
        image.reload()


def mirror(source, out, axis='x'):
    source, out = Path(source).resolve(), Path(out).resolve()
    if axis not in ('x', 'y', 'z'):
        raise ValueError('Expected x, y or z')
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.fbx(filepath=str(source), use_anim=False, use_image_search=False)
    bpy.context.view_layer.update()
    _textures(source, out / 'model.fbm')
    reflection = Matrix.Scale(-1., 4, Vector(tuple(float(c == axis) for c in 'xyz')))
    objects = list(bpy.context.scene.objects)
    world = {o: o.matrix_world.copy() for o in objects}
    parts = []
    # W' = S W F and p' = F p, hence W' p' = S W p even for offset,
    # rotated parents. An already negative W needs no second local flip.
    flips = {o: reflection if w.determinant() > 0 else Matrix.Identity(4) for o, w in world.items()}
    for obj in objects:
        if world[obj].determinant() == 0:
            raise ValueError(f'Singular transform on {obj.name}')
        parent_flip = flips.get(obj.parent, reflection)
        obj.matrix_parent_inverse = parent_flip @ obj.matrix_parent_inverse @ parent_flip
        obj.matrix_basis = parent_flip @ obj.matrix_basis @ flips[obj]
        if obj.type != 'MESH':
            continue
        if obj.data.users > 1:
            obj.data = obj.data.copy()
        mesh = obj.data
        mesh.transform(flips[obj], shape_keys=True)
        bm = bmesh.new()
        try:
            bm.from_mesh(mesh)
            if flips[obj].determinant() < 0:
                bmesh.ops.reverse_faces(bm, faces=list(bm.faces))
            bmesh.ops.recalc_face_normals(bm, faces=list(bm.faces))
            bm.normal_update()
            bm.to_mesh(mesh)
        finally:
            bm.free()
        if mesh.has_custom_normals:
            mesh.normals_split_custom_set([(0., 0., 0.)] * len(mesh.loops))
        mesh.update()
        parts.append({'name': obj.name, 'faces': len(mesh.polygons)})
    bpy.context.view_layer.update()
    if not parts or any(obj.matrix_world.determinant() <= 0 for obj in objects):
        raise ValueError('Missing mesh or invalid reflected transform')
    bpy.ops.wm.save_as_mainfile(filepath=str(out / 'model.blend'), relative_remap=False)
    bpy.ops.export_scene.fbx(filepath=str(out / 'model.fbx'), axis_forward='-Y', axis_up='Z',
                             apply_unit_scale=True, bake_anim=False, add_leaf_bones=False,
                             path_mode='COPY', use_triangles=False)
    report = dict(ok=True, axis=axis, faces=sum(p['faces'] for p in parts), parts=parts)
    report['topology'] = topology_report(objects)
    (out / 'mirror.json').write_text(json.dumps(report, indent=2), encoding='utf8')


if __name__ == '__main__':
    args = sys.argv[sys.argv.index('--')+1:]
    mirror(args[0], args[1], args[2].removeprefix('axis=').lower() if len(args) > 2 else 'x')
