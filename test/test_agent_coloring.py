"""Run in background Blender with --python-exit-code 1."""
import os
from pathlib import Path
import sys
import tempfile
from unittest.mock import patch

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'atomic_blender_mcp'))
import agent_coloring as coloring


def sample(obj, normal):
    face = next(p for p in obj.data.polygons if p.normal.dot(normal) > .99)
    layer = obj.data.uv_layers.active
    uv = np.mean([tuple(layer.data[i].uv) for i in face.loop_indices], axis=0)
    material = obj.material_slots[face.material_index].material
    shader = next(n for n in material.node_tree.nodes if n.type == 'BSDF_PRINCIPLED')
    image = shader.inputs['Base Color'].links[0].from_node.image
    x, y = (uv * image.size[:]).astype(int)
    offset = 4 * (y * image.size[0] + x)
    return np.rint(np.array(image.pixels[offset:offset+3]) * 255)


def check(folder):
    import bpy
    from mathutils import Vector
    import lookdev_pipeline as pipeline

    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.mesh.primitive_cube_add(location=(-1.5, 0, 0))
    a = bpy.context.object
    bpy.ops.mesh.primitive_cube_add(location=(1.5, 0, 0))
    b = bpy.context.object

    def paint(name, color, targets=None):
        ref = str(folder/f'{name}.png')
        pipeline._save_rgb_u8(np.full((64, 128, 3), color, np.uint8), ref)
        stats = coloring.project_atlas([a, b], {'front': ref}, str(folder/f'{name}_atlas.png'), 192,
                                       pipeline.ORTHO_VIEW_DIRS, pipeline.project_norm_coords_to_view_uv,
                                       pipeline._load_rgba_u8, pipeline._save_rgb_u8, targets=targets)
        assert 0 < stats['transferred_texels'] < stats['covered_texels'], stats
        assert stats['projected_texels'] + stats['transferred_texels'] == stats['covered_texels'], stats
        for obj in [a, b] if targets is None else [a]:
            for normal, factor in [((0,-1,0), 1.), ((0,1,0), 1.), ((0,0,-1), .78)]:
                np.testing.assert_allclose(sample(obj, Vector(normal)), np.array(color)*factor, atol=2)

    with patch.dict(os.environ, MORPHOGEM_VISION_PYTHON=''):
        paint('first', [210, 155, 25])
        paint('second', [40, 70, 110])
    if os.environ.get('MORPHOGEM_VISION_PYTHON'):
        with patch.object(coloring, '_transfer_colors', side_effect=AssertionError('unexpected fallback')):
            paint('vision', [70, 110, 155])
    original = b.active_material
    old_uv = [tuple(item.uv) for item in b.data.uv_layers.active.data]
    paint('local', [180, 45, 80], [a.name])
    assert b.active_material == original
    assert old_uv == [tuple(item.uv) for item in b.data.uv_layers.active.data]


if __name__ == '__main__':
    with tempfile.TemporaryDirectory() as directory:
        check(Path(directory))
