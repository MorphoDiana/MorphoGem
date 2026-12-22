"""blender -b --factory-startup --python-exit-code 1 -P scripts/test_agent_coloring.py"""
import json
from pathlib import Path
import sys
import tempfile
import unittest

try:
    import bpy
except ModuleNotFoundError:
    raise unittest.SkipTest('Requires Blender Python (bpy)')
import numpy as np
from mathutils import Vector

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'atomic_blender_mcp'))
import lookdev_pipeline as pipeline


def sample(obj, normal, x=0, z=0):
    mesh = obj.data
    face = next(f for f in mesh.polygons if f.normal.dot(Vector(normal)) > .99)
    layer = mesh.uv_layers.active
    uv = Vector((0., 0.))
    for i in face.loop_indices:
        v = mesh.vertices[mesh.loops[i].vertex_index].co
        uv += layer.data[i].uv * ((1 + x*v.x)*(1 + z*v.z)/4)
    mat = obj.material_slots[face.material_index].material
    shader = next(n for n in mat.node_tree.nodes if n.type == 'BSDF_PRINCIPLED')
    img = shader.inputs['Base Color'].links[0].from_node.image
    w, h = img.size
    i = (int(uv.y*h)*w + int(uv.x*w))*4
    return np.rint(np.array(img.pixels[i:i+3])*255).astype(int)


def assert_disjoint_uv(objects):
    # Separating-axis test on the actual UV triangles, independent of the
    # projector/raster size. A shared edge has no area and is allowed.
    groups = []
    for obj in objects:
        mesh = obj.data
        mesh.calc_loop_triangles()
        uv = mesh.uv_layers['UV_LookDev'].data
        triangles = [np.array([uv[i].uv for i in tri.loops]) for tri in mesh.loop_triangles]
        assert triangles and all(np.isfinite(t).all() for t in triangles)
        assert all(abs(np.linalg.det(t[1:] - t[0])) > 1.e-12 for t in triangles)
        for other, group in groups:
            for a in triangles:
                for b in group:
                    edges = np.vstack([np.roll(t, 1, axis=0) - t for t in (a, b)])
                    axes = edges[:, ::-1] * [-1, 1]
                    axes /= np.linalg.norm(axes, axis=1, keepdims=True)
                    p, q = a @ axes.T, b @ axes.T
                    overlap = np.minimum(p.max(0), q.max(0)) - np.maximum(p.min(0), q.min(0))
                    assert overlap.min() <= 1.e-7, f'UV overlap: {obj.name} and {other}'
        groups.append((obj.name, triangles))


def run(folder):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    for name, x in [('A', -1.), ('B', 1.)]:
        bpy.ops.mesh.primitive_cube_add(location=(x, 0, 0))
        obj = bpy.context.object
        obj.name = name
        mat = bpy.data.materials.new(name)
        mat.use_nodes = True
        mat.node_tree.nodes['Principled BSDF'].inputs['Base Color'].default_value = (0, 1, 0, 1)
        obj.data.materials.append(mat)
        obj.data.uv_layers.active.name = 'Original'
        if name == 'B':
            tree = mat.node_tree
            for socket, rgb in [('Roughness', [90, 90, 90]), ('Base Color', [155, 77, 38])]:
                path = str(folder / (socket + '.png'))
                pipeline._save_rgb_u8(np.tile(np.uint8(rgb), (16, 16, 1)), path)
                tex = tree.nodes.new('ShaderNodeTexImage')
                tex.image = bpy.data.images.load(path)
                tree.links.new(tex.outputs[0], tree.nodes['Principled BSDF'].inputs[socket])
            flat = pipeline._build_flat_albedo_override_material(mat, 0, agent_snapshot=True)
            assert next(n.image for n in flat.node_tree.nodes if n.type == 'TEX_IMAGE') == tex.image
            bpy.data.materials.remove(flat)
        else:
            second = mat.copy()
            second.node_tree.nodes['Principled BSDF'].inputs['Base Color'].default_value = (1, 0, 1, 1)
            obj.data.materials.append(second)
            next(f for f in obj.data.polygons if f.normal.z > .9).material_index = 1
    # Thin foreground blocker covers only part of A, much closer than 0.0025.
    bpy.ops.mesh.primitive_cube_add(location=(-1.5, -1.0005, 0))
    obj = bpy.context.object
    obj.name = 'Block'
    obj.scale = (.25, .0002, .5)
    src = folder/'source.fbx'
    bpy.ops.export_scene.fbx(filepath=str(src))
    ref = np.empty((64, 128, 3), dtype=np.uint8)
    ref[:, :64] = [200, 50, 25]
    ref[:32, :64] = [100, 60, 150]
    ref[:, 64:] = [30, 80, 220]
    ref[16:48, 8:24] = [255, 255, 0]
    pipeline._save_rgb_u8(ref, str(folder/'ref.png'))
    (folder/'refs.json').write_text(json.dumps({'front':str(folder/'ref.png')}))
    target = folder/'model.fbx'
    sys.argv = ['test', '--', '--mode', 'apply_coloring', '--agent_snapshot', '--fbx', str(src),
                '--out_fbx', str(target), '--out_dir', str(folder), '--tex_size', '256',
                '--resolution', '128', '--stage', 'coloring', '--views', 'front',
                '--ref_views_json', str(folder/'refs.json')]
    pipeline._cli_main()
    render = pipeline._load_rgba_u8(str(folder/'render_front.png'))
    np.testing.assert_allclose(render[64, 90], [30, 80, 220, 255], atol=2)
    stats = json.loads((folder/'blender_render_manifest.json').read_text())['projection']
    assert 0 < stats['projected_texels'] < stats['covered_texels']
    for source in ['scene', 'blend', 'fbx', 'material']:
        if source == 'material':
            bpy.ops.wm.read_factory_settings(use_empty=True)
            out = folder/'material'
            sys.argv = ['test', '--', '--mode', 'apply_material', '--agent_snapshot', '--fbx', str(target),
                        '--out_fbx', str(out/'model.fbx'), '--out_dir', str(out), '--views', '']
            pipeline._cli_main()
            bpy.ops.wm.read_factory_settings(use_empty=True)
            bpy.ops.import_scene.fbx(filepath=str(out/'model.fbx'))
        if source == 'blend':
            bpy.ops.wm.open_mainfile(filepath=str(folder/'model.blend'))
        if source == 'fbx':
            bpy.ops.wm.read_factory_settings(use_empty=True)
            bpy.ops.import_scene.fbx(filepath=str(target))
        a, b, block = [bpy.data.objects[k] for k in ('A', 'B', 'Block')]
        assert_disjoint_uv([a, b, block])
        front = (0,-1,0)
        colors = [sample(a, front, .4, -.5), sample(a, front, .4, .5), sample(b, front),
                  sample(a, front, -.5), sample(a, (0,1,0)), sample(block, front),
                  sample(b, (0,1,0)), sample(a, (0,0,1))]
        print(source, a.data.uv_layers.active.name, colors, flush=True)
        np.testing.assert_allclose(colors, [[200,50,25], [100,60,150], [30,80,220],
                                            [0,255,0], [0,255,0], [255,255,0],
                                            [155,77,38], [255,0,255]], atol=2)
        assert len(a.material_slots) == 2
        assert a.data.uv_layers.active.name == 'UV_LookDev'
        assert 'Original' in a.data.uv_layers
        if source == 'blend':
            assert any(image.packed_file for image in bpy.data.images if 'T_Albedo' in image.name)


if __name__ == '__main__':
    with tempfile.TemporaryDirectory() as tmp:
        run(Path(tmp))
    print('AGENT_COLOR_OK')
