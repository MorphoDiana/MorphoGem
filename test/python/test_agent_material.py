"""Run in Blender: blender -b --factory-startup --python-exit-code 1 -P test/python/test_agent_material.py"""
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch
try:
    import bpy
except ModuleNotFoundError:
    raise unittest.SkipTest('Requires Blender Python')
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'atomic_blender_mcp'))
import lookdev_pipeline as pipeline


def check_material():
    bpy.ops.mesh.primitive_cube_add()
    obj = bpy.context.object
    mat = bpy.data.materials.new('Panel')
    mat.use_nodes = True
    obj.data.materials.append(mat)
    tree = mat.node_tree
    bsdf = next(n for n in tree.nodes if n.type == 'BSDF_PRINCIPLED')
    sources = {}
    for name in ['Roughness', 'Base Color', 'Emission Color', 'Metallic', 'Alpha', 'Normal']:
        node = tree.nodes.new('ShaderNodeNormalMap' if name == 'Normal' else 'ShaderNodeTexImage')
        tree.links.new(node.outputs[0], bsdf.inputs[name])
        sources[name] = node
    bsdf.inputs['Emission Strength'].default_value = 3.0
    assert pipeline.apply_dual_scale_stylized_pbr(
        [obj], agent_snapshot=True, material_settings={'roughness': .7, 'specular': .25, 'metallic': .2}) == 1
    assert abs(bsdf.inputs['Specular IOR Level'].default_value - .25) < 1e-6
    assert pipeline.apply_dual_scale_stylized_pbr([obj], agent_snapshot=True) == 0
    assert bsdf.inputs['Emission Strength'].default_value == 3.0
    for name, node in sources.items():
        actual = bsdf.inputs[name].links[0].from_node
        index = {'Base Color': 6, 'Normal': 'Normal', 'Roughness': 2}.get(name)
        if index is not None:
            actual = actual.inputs[index].links[0].from_node
        assert actual == node, name
    print('AGENT_MATERIAL_OK')


def check_material_repair():
    bpy.ops.mesh.primitive_cube_add()
    obj = bpy.context.object
    mat = bpy.data.materials.new('Painted')
    mat.use_nodes = True
    obj.data.materials.append(mat)
    tree = mat.node_tree
    bsdf = next(n for n in tree.nodes if n.type == 'BSDF_PRINCIPLED')
    atlas = tree.nodes.new('ShaderNodeTexImage')
    tree.links.new(atlas.outputs[0], bsdf.inputs['Base Color'])
    for bad in ({}, {'metallic': -1}, {'roughness': True}, {'specular': 1.1}, {'other': .2}):
        with unittest.TestCase().assertRaises(ValueError):
            pipeline.apply_dual_scale_stylized_pbr([obj], agent_snapshot=True, material_settings=bad)
    saved = []

    def verify_before_export():
        assert bsdf.inputs['Base Color'].links[0].from_node == atlas
        saved.append(tuple(bsdf.inputs[key].default_value for key in ('Roughness', 'Specular IOR Level', 'Metallic')))

    assert pipeline.apply_dual_scale_stylized_pbr(
        [obj], agent_snapshot=True, before_ao=verify_before_export,
        material_settings={'roughness': .875, 'specular': .125, 'metallic': 0}) == 1
    assert saved == [(.875, .125, 0)]
    print('AGENT_MATERIAL_REPAIR_OK')


def check_studio_lights():
    from mathutils import Vector
    scene = bpy.context.scene
    imported = bpy.data.objects.new('ImportedLamp', bpy.data.lights.new('ImportedLamp', 'POINT'))
    scene.collection.objects.link(imported)
    imported.data.energy = 1000
    origin = Vector((0., 0., .3))
    setup = pipeline.setup_blender52_studio_lighting_and_compositor
    setup(scene, origin, .6, stage='material')
    assert not imported.hide_render
    for scale in (.6, 2.4):
        setup(scene, origin, scale, stage='material', agent_snapshot=True)
        assert imported.hide_render and imported.data.energy == 1000
        active = [o for o in scene.objects if o.type == 'LIGHT' and not o.hide_render]
        assert len(active) == 3 and all(o.data.type == 'AREA' for o in active)
        key = max(active, key=lambda o: o.data.energy)
        offset = key.location - origin
        assert offset.x < 0 and offset.y < 0 and offset.z > 0
        assert offset.length > 10 * scale
        if scale == .6:
            strength = key.data.energy / offset.length**2
        else:
            assert abs(key.data.energy / offset.length**2 - strength) < 1.e-4


def check_camera_batch():
    scene = bpy.context.scene
    camera = scene.camera
    mesh = bpy.context.object
    calls = []

    def render(*, write_still):
        assert write_still and scene.render.use_persistent_data and scene.cycles.denoising_use_gpu
        calls.append((Path(scene.render.filepath).stem, tuple(scene.camera.location)))
        if len(calls) == 2:
            raise RuntimeError('interrupted render')
        return {'FINISHED'}

    # Use real Blender cameras, only mock the expensive device and render calls.
    ops = SimpleNamespace(render=SimpleNamespace(render=render))
    stub = SimpleNamespace(context=bpy.context, data=bpy.data, ops=ops, app=bpy.app)
    with TemporaryDirectory() as out, patch.object(pipeline, 'bpy', stub), patch.object(sys, 'platform', 'win32'), \
            patch.object(pipeline, '_enable_fast_render_engine', return_value='CYCLES_CUDA'), \
            patch.object(pipeline, '_can_offload_oidn', return_value=True):
        scene.cycles.denoising_use_gpu = False
        for previous in (False, True):
            scene.render.use_persistent_data = previous
            calls.clear()
            with unittest.TestCase().assertRaisesRegex(RuntimeError, 'interrupted render'):
                pipeline.render_orthographic_stage_views(
                    [mesh], out, 'material', ['front', 'iso'], agent_snapshot=True)
            assert scene.render.use_persistent_data == previous and scene.camera == camera
            assert not scene.cycles.denoising_use_gpu
            assert [name for name, _ in calls] == ['render_front', 'render_iso']
            assert calls[0][1] != calls[1][1]

        def low_memory(*, write_still):
            calls.append((Path(scene.render.filepath).stem, scene.cycles.denoising_use_gpu))
            if scene.cycles.denoising_use_gpu:
                raise RuntimeError('CUDA out of memory')
            assert not scene.render.use_persistent_data
            return {'FINISHED'}

        calls.clear()
        scene.render.use_persistent_data = False
        ops.render.render = low_memory
        rendered = pipeline.render_orthographic_stage_views(
            [mesh], out, 'material', ['front', 'iso'], agent_snapshot=True)
        assert list(rendered) == ['front', 'iso']
        assert calls == [('render_front', True), ('render_front', False), ('render_iso', False)]
        assert not scene.render.use_persistent_data and not scene.cycles.denoising_use_gpu

        ops.render.render = lambda **kw: {'CANCELLED'}
        with unittest.TestCase().assertRaisesRegex(RuntimeError, 'did not finish: front'):
            pipeline.render_orthographic_stage_views(
                [mesh], out, 'material', ['front', 'iso'], agent_snapshot=True)
        assert not scene.render.use_persistent_data and not scene.cycles.denoising_use_gpu


if __name__ == '__main__':
    check_material()
    check_material_repair()
    check_studio_lights()
    check_camera_batch()
