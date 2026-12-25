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
        stats = coloring.project_atlas([a, b], {'front': ref}, str(folder/f'{name}_atlas.png'),
                                       128 if targets else 192,
                                       pipeline.ORTHO_VIEW_DIRS, pipeline.project_norm_coords_to_view_uv,
                                       pipeline._load_rgba_u8, pipeline._save_rgb_u8, targets=targets)
        assert 0 < stats['transferred_texels'] < stats['covered_texels'], stats
        assert stats['projected_texels'] + stats['transferred_texels'] == stats['covered_texels'], stats
        for obj in [a, b] if targets is None else [a]:
            for normal, factor in [((0,-1,0), 1.), ((0,1,0), 1.), ((0,0,-1), .78)]:
                np.testing.assert_allclose(sample(obj, Vector(normal)), np.array(color)*factor, atol=2)
        return stats

    with patch.dict(os.environ, MORPHOGEM_VISION_PYTHON=''):
        paint('first', [210, 155, 25])
        paint('second', [40, 70, 110])
    # Registration uses scene order even when the projection list is reversed.
    scene = [o for o in bpy.context.scene.objects if o.type == 'MESH']
    ids = np.full((64, 128), scene.index(a)+1, np.int32)
    ids[:, 64:] = scene.index(b)+1
    meta = folder/'owners.npz'
    np.savez(meta, ids=ids, valid_mask=ids > 0, depth=np.ones_like(ids, float),
             rejected_mask=ids < 0, bleed_guard=ids < 0)
    entry = dict(path=str(folder/'second.png'), meta_npz=str(meta))
    stats = coloring.project_atlas(scene[::-1], {'front': entry}, str(folder/'registered_atlas.png'),
                                   192, pipeline.ORTHO_VIEW_DIRS, pipeline.project_norm_coords_to_view_uv,
                                   pipeline._load_rgba_u8, pipeline._save_rgb_u8)
    assert stats['rejected_bleed_texels'] == 0 and stats['projected_texels'] > 0, stats
    if os.environ.get('MORPHOGEM_VISION_PYTHON'):
        with patch.object(coloring, '_transfer_colors', side_effect=AssertionError('unexpected fallback')):
            paint('vision', [70, 110, 155])
    original = b.active_material
    old_uv = [tuple(item.uv) for item in b.data.uv_layers.active.data]
    target_uv = [tuple(item.uv) for item in a.data.uv_layers.active.data]
    image = coloring._shared_atlas([a, b])
    before = pipeline._load_rgba_u8(image.filepath)
    image.pack()
    mask = np.zeros((192, 192), bool)
    for tri in a.data.loop_triangles:
        for y, x, _ in coloring._texels(np.array(target_uv)[list(tri.loops)], 192):
            mask[y, x] = True
    with patch.object(coloring, '_unwrap', side_effect=AssertionError('unexpected unwrap')):
        stats = paint('local', [180, 45, 80], [a.name])
    assert stats['reused_uv'] and stats['shared_atlas'] and stats['covered_texels'] == mask.sum(), stats
    assert coloring._shared_atlas([a, b]) == image
    after = pipeline._load_rgba_u8(str(folder/'local_atlas.png'))
    np.testing.assert_array_equal(before[~mask[::-1]], after[~mask[::-1]])
    assert target_uv == [tuple(item.uv) for item in a.data.uv_layers.active.data]
    assert b.active_material == original
    assert old_uv == [tuple(item.uv) for item in b.data.uv_layers.active.data]
    for item, uv in zip(a.data.uv_layers.active.data, old_uv):
        item.uv = uv
    assert not coloring._can_reuse_uv([a, b], [a], 192)
    for item in a.data.uv_layers.active.data:
        item.uv = (0., 0.)
    assert not coloring._can_reuse_uv([a, b], [a], 192)


if __name__ == '__main__':
    with tempfile.TemporaryDirectory() as directory:
        check(Path(directory))
