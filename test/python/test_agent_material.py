"""Run in Blender: blender -b --factory-startup --python-exit-code 1 -P test/python/test_agent_material.py"""
import sys
from pathlib import Path
import unittest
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
    assert pipeline.apply_dual_scale_stylized_pbr([obj], agent_snapshot=True) == 1
    assert pipeline.apply_dual_scale_stylized_pbr([obj], agent_snapshot=True) == 0
    assert bsdf.inputs['Emission Strength'].default_value == 3.0
    for name, node in sources.items():
        actual = bsdf.inputs[name].links[0].from_node
        index = {'Base Color': 6, 'Normal': 'Normal', 'Roughness': 2}.get(name)
        if index is not None:
            actual = actual.inputs[index].links[0].from_node
        assert actual == node, name
    print('AGENT_MATERIAL_OK')


if __name__ == '__main__':
    check_material()
