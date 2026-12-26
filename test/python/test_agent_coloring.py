"""Run with Python for NumPy tests or blender -b --factory-startup --python-exit-code 1 -P test/python/test_agent_coloring.py."""
import json
from pathlib import Path
import sys
import tempfile
import unittest

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'atomic_blender_mcp'))
import agent_coloring as coloring

bpy = coloring.bpy
if bpy is not None:
    from mathutils import Vector
    import lookdev_pipeline as pipeline


class ColoringTests(unittest.TestCase):
    def test_bilinear_respects_geometry_and_masks(self):
        rgb = np.repeat(np.array([[0, 100], [60, 160]], np.uint8)[..., None], 3, axis=2)
        mask = np.ones((2, 2), bool)
        meta = dict(ids=np.ones((2, 2), int), depth=np.zeros((2, 2)),
                    valid_mask=mask.copy(), rejected_mask=~mask)
        px = np.array([0., .25, .4])
        py = np.full_like(px, .25)
        hit = (np.zeros(3, int), np.zeros(3, int))

        def samples():
            return coloring._sample_bilinear(rgb, mask, px, py, hit, meta)[:, 0]

        meta['depth'][:, 1] = 3.
        np.testing.assert_allclose(samples(), [15, 40, 55])
        for field, value in [('ids', 2), ('depth', 3.01), ('rejected_mask', True)]:
            old = meta[field].copy()
            meta[field][:, 1] = value
            np.testing.assert_allclose(samples(), 15)
            meta[field] = old
        mask[:, 1] = False
        np.testing.assert_allclose(samples(), 15)
        mask[1] = False
        np.testing.assert_array_equal(samples(), 0)

    def test_expected_id_isolation(self):
        meta = dict(ids=np.array([1, 2]), valid_mask=np.ones(2, bool), rejected_mask=np.zeros(2, bool))
        self.assertFalse(coloring._geometry_blocked(meta, slice(None), None, 1.).any())
        np.testing.assert_array_equal(coloring._geometry_blocked(meta, slice(None), None, 1., expected_id=2),
                                      [True, False])

    def test_x_symmetry(self):
        cube = np.indices((2, 2, 2)).reshape(3, -1).T + [8, 2, 3]
        self.assertTrue(coloring._is_x_symmetric(cube))
        self.assertFalse(coloring._is_x_symmetric(np.vstack((cube, [8, 2, 5]))))

    def test_snap_registered_radius(self):
        crop = np.zeros((512, 512, 4), np.uint8)
        crop[40:480, 100:400] = [80, 60, 10, 255]
        _, mask, clean = coloring._snap_foreground(crop, max_radius=3)
        self.assertTrue(mask[250, 98])
        self.assertFalse(mask[250, 97])
        self.assertTrue(coloring._snap_foreground(crop)[1][250, 90])
        np.testing.assert_array_equal(coloring._snap_foreground(crop, 0)[1], clean)

    def test_registered_mirror_noncentered_bounds(self):
        camera = dict(right=[0, 1, 0], up=[0, 0, 1], facing=[1, 0, 0],
                      cx=7., cy=3., span=5., step=.1, z_hi=6.)
        mirrored = coloring._mirror_camera(camera, np.array([2, 5, 1]), np.array([6, 9, 5]))
        self.assertEqual(mirrored['right'], [0, -1, 0])
        self.assertEqual(mirrored['facing'], [-1, 0, 0])
        a = coloring._camera_pixels(np.array([[6, 8, 4]]), camera)
        b = coloring._camera_pixels(np.array([[2, 8, 4]]), mirrored)
        np.testing.assert_allclose([511-a[0], a[1], a[2]], b)

    def test_one_sided_slope_tolerance_and_soft_guard(self):
        meta = dict(valid_mask=np.ones(5, bool), ids=np.ones(5, int),
                    depth=np.full(5, 430.), rejected_mask=np.arange(5) == 2,
                    bleed_guard=np.arange(5) == 3)
        blocked = coloring._geometry_blocked(meta, slice(None), np.array([400, 455, 430, 430, np.nan]), 1.)
        np.testing.assert_array_equal(blocked, [False, True, True, False, True])
        depth = np.array([434.5, 435., 430., 442., 443.])
        np.testing.assert_array_equal(coloring._geometry_blocked(meta, slice(None), depth, 1.),
                                      [False, True, True, True, True])
        np.testing.assert_array_equal(coloring._geometry_blocked(meta, slice(None), depth, .2),
                                      [False, False, True, False, True])

    def test_seam_requires_close_weights_continuity_and_similar_colors(self):
        colors = np.full((4, 2, 3), 100., np.float32)
        colors[:, 1] = 130
        colors[2, 1] = [240, 0, 0]
        scores = np.ones((4, 2))
        scores[1, 1] = .719
        edges = np.zeros((4, 2), bool)
        edges[3, 1] = True
        rgb, blend = coloring._feather(colors, scores, edges)
        np.testing.assert_array_equal(blend, [True, False, False, False])
        np.testing.assert_allclose(rgb[:, 0], [115, 100, 100, 100])

    def test_mirror_profiles_only(self):
        crop = np.arange(24, dtype=np.uint8).reshape(2, 3, 4)
        directions = {'front', 'back', 'left', 'right', 'side'}
        for source, target in [('left', 'right'), ('right', 'left'), ('side', 'left')]:
            views = {source: (crop, .6)}
            self.assertEqual(coloring._mirror_side(views, directions), [target])
            np.testing.assert_array_equal(views[target][0], crop[:, ::-1])
            self.assertAlmostEqual(views[target][1], .6 * .85)
            self.assertEqual(coloring._mirror_side(views, directions), [])
        for names in [('front',), ('left', 'right'), ('left', 'side')]:
            views = {name: (crop, 1.) for name in names}
            self.assertEqual(coloring._mirror_side(views, directions), [])
            self.assertEqual(tuple(views), names)
        self.assertEqual(coloring._mirror_side({'left': (crop, 1.)}, {'left'}), [])

    def test_snap_rejects_white_fringe_and_distant_background(self):
        crop = np.full((100, 100, 4), 255, np.uint8)
        crop[..., 3] = 0
        crop[10:90, 10:90, 3] = 255
        crop[11:89, 11:89, :3] = [80, 120, 160]
        crop[50, 9, 3] = 150
        rgb, mask, clean = coloring._snap_foreground(crop)
        self.assertTrue(clean[50, 11])
        self.assertFalse(clean[50, 10])
        self.assertTrue(mask[50, 7:11].all())
        self.assertFalse(mask[50, 6])
        np.testing.assert_array_equal(rgb[50, 7:11], np.tile([80, 120, 160], (4, 1)))
        crop[..., 3] = 0
        crop[50, 0] = [30, 40, 50, 200]
        rgb, mask, clean = coloring._snap_foreground(crop)
        self.assertTrue(clean[50, 0])
        self.assertFalse(mask[50, -1])
        np.testing.assert_array_equal(rgb[50, 1], [30, 40, 50])

    def test_clay_excludes_paint(self):
        clay = np.array([.7, .72, .69])
        self.assertTrue(coloring._is_neutral_clay(clay, None))
        self.assertFalse(coloring._is_neutral_clay(clay, np.zeros((3, 2))))
        for paint in ([0, 1, 0], [1, 0, 1], [.6, .3, .15], [.1, .1, .1]):
            self.assertFalse(coloring._is_neutral_clay(paint, None))

    def test_height_transfer_isolated_slots_and_hidden_fallback(self):
        atlas = np.full((1, 14, 3), 190, np.uint8)
        low, high = [100, 50, 150], [200, 150, 50]
        atlas[0, :6] = [low, low, [0]*3, high, high, [255]*3]
        atlas[0, 8] = [30, 60, 90]
        atlas[0, 12] = [155, 77, 38]
        original = atlas.copy()
        slots = np.array([[1]*8 + [2, 2, 3, 3, 0, 1]])
        z = np.array([[0]*3 + [1]*3 + [.475, 0, .5, 0, 1, 0, .5, 1]])
        seen = np.array([[True]*6 + [False, False, True] + [False]*5])
        covered = np.ones_like(seen)
        covered[0, -1] = False
        down = np.zeros_like(seen)
        down[0, [7, 11, 12]] = True
        transferred = coloring._transfer_colors(atlas, covered, seen, slots, z, down)
        np.testing.assert_array_equal(np.flatnonzero(transferred), [6, 7, 9, 10, 11])
        np.testing.assert_array_equal(atlas[seen], original[seen])
        np.testing.assert_array_equal(atlas[0, 6], [147, 97, 103])
        np.testing.assert_array_equal(atlas[0, 7], [78, 39, 117])
        np.testing.assert_array_equal(atlas[0, 9], [30, 60, 90])
        np.testing.assert_array_equal(atlas[0, 10], high)
        np.testing.assert_array_equal(atlas[0, 11], [78, 39, 117])
        np.testing.assert_array_equal(atlas[0, 12:], original[0, 12:])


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
    def apply_coloring(out, targets=None, source_fbx=src):
        target = out/'model.fbx'
        sys.argv = ['test', '--', '--mode', 'apply_coloring', '--agent_snapshot', '--fbx', str(source_fbx),
                    '--out_fbx', str(target), '--out_dir', str(out), '--tex_size', '256',
                    '--resolution', '128', '--stage', 'coloring', '--views', 'front' if targets is None else '',
                    '--ref_views_json', str(folder/'refs.json')]
        if targets is not None:
            sys.argv.extend(['--agent_parts', json.dumps(targets)])
        pipeline._cli_main()
        return target

    target = apply_coloring(folder)
    render = pipeline._load_rgba_u8(str(folder/'render_front.png'))
    np.testing.assert_allclose(render[64, 90], [30, 80, 220, 255], atol=2)
    stats = json.loads((folder/'blender_render_manifest.json').read_text())['projection']
    assert json.loads((folder/'coloring_coverage.json').read_text()) == stats
    assert not stats['used_camera_projection']
    assert stats['direct_projected_pct'] == 100. * stats['projected_texels'] / stats['covered_texels']
    # Full recoloring fills even previously painted faces from this projection.
    assert stats['projected_texels'] + stats['transferred_texels'] == stats['covered_texels']
    assert stats['valid_coverage_pct'] == 100. and stats['unpainted_clay_pct'] == 0., stats
    assert 0 < stats['projected_texels'] < stats['covered_texels']
    assert stats['synthesized_views'] == []
    assert stats['transferred_texels'] > 0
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
        # Sample both halves inside the yellow block's shadow, away from the color boundary.
        colors = [sample(a, front, .4, -.5), sample(a, front, .4, .5), sample(b, front),
                  sample(a, front, -.5, -.25), sample(a, front, -.5, .25), sample(block, front),
                  sample(a, (0,1,0), z=-.5), sample(b, (0,1,0)), sample(a, (0,0,1))]
        print(source, a.data.uv_layers.active.name, colors, flush=True)
        np.testing.assert_allclose(colors, [[200,50,25], [100,60,150], [30,80,220],
                                            [200,50,25], [100,60,150], [255,255,0],
                                            [200,50,25], [30,80,220], [100,60,150]], atol=2)
        assert len(a.material_slots) == 2
        assert a.data.uv_layers.active.name == 'UV_LookDev'
        assert 'Original' in a.data.uv_layers
        if source == 'blend':
            assert any(image.packed_file for image in bpy.data.images if 'T_Albedo' in image.name)

    # Patch A on the original FBX. B must keep its original texture and UVs.
    bpy.ops.wm.read_factory_settings(use_empty=True)
    patch = apply_coloring(folder/'patch', ['A'])
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.fbx(filepath=str(patch))
    a, b = bpy.data.objects['A'], bpy.data.objects['B']
    np.testing.assert_allclose(sample(a, front, -.5, -.25), [200, 50, 25], atol=2)
    np.testing.assert_allclose(sample(b, front), [155, 77, 38], atol=2)
    assert b.data.uv_layers.active.name == 'Original'
    assert not json.loads((patch.parent/'coloring_coverage.json').read_text())['reused_uv']

    # Repaint the previously unified FBX, then verify the exported atlas and bindings.
    bpy.ops.wm.read_factory_settings(use_empty=True)
    pipeline._save_rgb_u8(np.full_like(ref, [40, 145, 70]), str(folder/'ref.png'))
    out = folder/'repaint'
    updated = apply_coloring(out, ['A'], target)
    manifest = json.loads((out/'blender_render_manifest.json').read_text())
    assert manifest['projection']['reused_uv'] and manifest['projection']['shared_atlas'], manifest['projection']
    assert Path(manifest['albedo_texture']) == out/'T_Albedo_projected.png'
    assert not list(out.glob('T_Albedo_patch_*.png'))
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.fbx(filepath=str(updated))
    a, b, block = [bpy.data.objects[k] for k in ('A', 'B', 'Block')]
    assert coloring._shared_atlas([a, b, block])
    np.testing.assert_allclose(sample(a, front, .4, -.5), [40, 145, 70], atol=2)
    np.testing.assert_allclose(sample(b, front), [30, 80, 220], atol=2)


def check_clay_cube(folder):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.mesh.primitive_cube_add()
    cube = bpy.context.object
    ref = np.empty((64, 64, 3), np.uint8)
    ref[:32] = [200, 150, 50]
    ref[32:] = [100, 50, 150]
    path = str(folder/'clay.png')
    pipeline._save_rgb_u8(ref, path)
    stats = coloring.project_atlas(
        [cube], {'front': path, 'left': path}, str(folder/'atlas.png'), 256,
        pipeline.ORTHO_VIEW_DIRS, pipeline.project_norm_coords_to_view_uv,
        pipeline._load_rgba_u8, pipeline._save_rgb_u8)
    assert stats['synthesized_views'] == ['right']
    vertices = np.array([tuple(v.co) for v in cube.data.vertices] + [(1., 1., 3.)])
    _, mirrored, _ = coloring._projection_views({'left': path}, pipeline.ORTHO_VIEW_DIRS,
                                                pipeline._load_rgba_u8, vertices.min(0),
                                                vertices.max(0), vertices)
    assert mirrored == []
    assert stats['projected_texels'] + stats['transferred_texels'] == stats['covered_texels']
    assert .45 < stats['projected_texels'] / stats['covered_texels'] < .55
    for normal in [(1, 0, 0), (-1, 0, 0), (0, 1, 0)]:
        np.testing.assert_allclose(sample(cube, normal, z=.5), [200, 150, 50], atol=2)
        np.testing.assert_allclose(sample(cube, normal, z=-.5), [100, 50, 150], atol=2)
    np.testing.assert_allclose(sample(cube, (0, 0, -1)), [78, 39, 117], atol=2)


def check_registered_cube(folder):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.mesh.primitive_cube_add()
    cube = bpy.context.object
    path = str(folder/'registered.png')
    ref = np.full((512, 512, 3), [30, 80, 180], np.uint8)
    ref[:, :256] = [200, 80, 30]
    pipeline._save_rgb_u8(ref, path)
    meta = folder/'left.npz'
    y, x = np.indices(ref.shape[:2])
    valid = (x >= 41) & (x < 471) & (y >= 41) & (y < 471)
    np.savez(meta, ids=valid.astype(int), valid_mask=valid, depth=np.where(x < 100, 385., 430.),
             bleed_guard=(x >= 200) & (x < 300), rejected_mask=x >= 410)
    camera = dict(right=[0, 1, 0], up=[0, 0, 1], facing=[1, 0, 0], cx=0., cy=0.,
                  span=2., step=2./430, z_hi=1., size=512)
    entry = dict(path=path, camera=camera, meta_npz=str(meta), registered=True)
    views, _, _ = coloring._projection_views({'left': entry}, pipeline.ORTHO_VIEW_DIRS,
                                             pipeline._load_rgba_u8, np.full(3, -1), np.ones(3))
    for key in ('depth', 'bleed_guard', 'rejected_mask', 'ids'):
        np.testing.assert_array_equal(views[1][-1][key], views[0][-1][key][:, ::-1])
    stats = coloring.project_atlas([cube], {'left': entry}, str(folder/'reg_atlas.png'), 256,
                                   pipeline.ORTHO_VIEW_DIRS, None, pipeline._load_rgba_u8,
                                   pipeline._save_rgb_u8)
    assert stats['registered_views'] == ['left', 'right'] and stats['used_camera_projection']
    assert stats['rejected_bleed_texels'] > 0 and stats['seam_blend_texels'] == 0
    assert 21 < stats['direct_projected_pct'] < 26, stats
    assert stats['valid_coverage_pct'] == 100. and stats['unpainted_clay_pct'] == 0., stats
    stats = {}
    pipeline.project_multiview_albedo_texture([cube], {'front': path},
                                             str(folder/'standard.png'), 128, stats=stats)
    assert 0 < stats['projected_texels'] < stats['covered_texels']
    assert stats['atlas_coverage_pct'] == 100. * stats['projected_texels'] / 128**2


def check_oblique_camera(folder):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    # Keep all three visible faces above the .12 projection cosine cutoff.
    bpy.ops.mesh.primitive_cube_add(rotation=(0, 0, .2))
    cube = bpy.context.object
    path = str(folder/'iso.png')
    pipeline._save_rgb_u8(np.full((512, 512, 3), [30, 110, 180], np.uint8), path)
    facing = Vector((1, -1.6, .9)).normalized()
    right = Vector((0, 0, 1)).cross(facing).normalized()
    up = facing.cross(right).normalized()
    camera = dict(right=list(right), up=list(up), facing=list(facing), cx=0., cy=0.,
                  span=10., step=10./430, z_hi=5., size=512, fit_to_vertices=True)
    paths = {'iso': dict(path=path, camera=camera), 'iso_back': path}
    vertices = np.array([cube.matrix_world @ v.co for v in cube.data.vertices])
    views, _, registered = coloring._projection_views(
        paths, pipeline.ORTHO_VIEW_DIRS, pipeline._load_rgba_u8, vertices.min(0), vertices.max(0), vertices)
    assert len(views) == 1 and registered == ['iso']
    assert (views[0][1] - facing).length < 1.e-6
    x, y, depth = coloring._camera_pixels(vertices, views[0][4])
    np.testing.assert_allclose([max(np.ptp(x), np.ptp(y)), depth.min()], [430, 430])
    stats = coloring.project_atlas([cube], paths, str(folder/'iso_atlas.png'), 256,
                                   pipeline.ORTHO_VIEW_DIRS, None, pipeline._load_rgba_u8,
                                   pipeline._save_rgb_u8)
    assert stats['registered_views'] == ['iso'] and stats['used_camera_projection']
    assert 45 < stats['direct_projected_pct'] < 55, stats


if __name__ == '__main__' and bpy is None:
    unittest.main()
elif __name__ == '__main__':
    from unittest.mock import patch
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from vision_fixture import vision_launch
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(ColoringTests)
    assert unittest.TextTestRunner().run(suite).wasSuccessful()

    # These two fixtures check the NumPy fallback's exact height-band colors.
    # Vision instead feathers occluded regions and shades hidden islands.
    complete = coloring._complete_atlas
    def numpy_complete(*args):
        with patch.object(coloring, 'bpy', None):
            return complete(*args)

    with vision_launch(coloring), tempfile.TemporaryDirectory() as tmp:
        with patch.object(coloring, '_complete_atlas', numpy_complete):
            run(Path(tmp))
            check_clay_cube(Path(tmp))
        check_registered_cube(Path(tmp))
        check_oblique_camera(Path(tmp))
    print('AGENT_COLOR_OK')
