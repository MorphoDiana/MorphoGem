"""Run with Blender in background mode and --python-exit-code 1."""
import json
import math
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

try:
    import bmesh
    import bpy
    from mathutils import Matrix, Vector
except ModuleNotFoundError:
    raise unittest.SkipTest('Requires Blender Python')

ROOT = Path(__file__).resolve().parents[1]
sys.dont_write_bytecode = True
sys.path.insert(0, str(ROOT / 'atomic_blender_mcp'))
import agent_assembly
import agent_geometry
import agent_mirror_part
import blender_atomic_ops as ops


def circle(n, z=0):
    return [(math.cos(math.tau*i/n), math.sin(math.tau*i/n), z) for i in range(n)]


class QuadTopologyTest(unittest.TestCase):
    def test_caps(self):
        for n in (*range(3, 14), 36, 63, 128):
            for flip in (False, True):
                with self.subTest(n=n, flip=flip):
                    bm = bmesh.new()
                    ring = [bm.verts.new(p) for p in circle(n)]
                    ops.cap_ring_quads(bm, ring, Vector(), 3, flip)
                    bm.normal_update()
                    self.assertEqual(sorted(len(f.verts) for f in bm.faces), [3]*(n%2) + [4]*((n-2)//2))
                    self.assertTrue(all(f.material_index == 3 and f.calc_area() > 0 for f in bm.faces))
                    self.assertTrue(all(f.normal.z < -.99 if flip else f.normal.z > .99 for f in bm.faces))
                    self.assertAlmostEqual(sum(f.calc_area() for f in bm.faces), n*math.sin(math.tau/n)/2, places=5)
                    self.assertEqual(sum(e.is_boundary for e in bm.edges), n)
                    bm.free()

    def test_straight_cap_edges(self):
        bm = bmesh.new()
        points = [(0, 0), (1, 0), (2, 0), (2, 1), (2, 2), (1, 2), (0, 2), (0, 1)]
        ring = [bm.verts.new((x, y, 0)) for x, y in points]
        ops.cap_ring_quads(bm, ring, (1, 1, 0), 0, flip=True)
        bm.normal_update()
        self.assertTrue(all(len(f.verts) == 4 and f.normal.z < -.99 for f in bm.faces))
        self.assertAlmostEqual(sum(f.calc_area() for f in bm.faces), 4., places=5)
        bm.free()

    def test_solids(self):
        for build in (lambda bm, **kw: ops.add_lofted_rings(bm, [circle(12), circle(12, 1)], [2], **kw),
                      lambda bm, **kw: ops.add_lathe(bm, [(0, 1, 1), (1, .5, 2)], **kw),
                      lambda bm, **kw: ops.add_swept_pipe(bm, [(0, 0, 0), (0, 0, 2)], .2, collar_mat=3, **kw)):
            for kwargs in ({}, {'quad_caps': True}):
                bm = bmesh.new()
                build(bm, **kwargs)
                self.assertTrue(all(e.is_contiguous for e in bm.edges))
                self.assertEqual({len(f.verts) for f in bm.faces}, {4} if kwargs else {3, 4})
                bm.free()

    def test_sphere(self):
        bm = bmesh.new()
        anchor = bm.verts.new((7, 8, 9))
        ops.add_quad_sphere(bm, center=(0, 1, 2), radius=2, cuts=5, mat_idx=3,
                            transform=Matrix.Translation((1, 0, 0)))
        bm.normal_update()
        center = Vector((1, 1, 2))
        self.assertEqual(tuple(anchor.co), (7, 8, 9))
        self.assertEqual(len(bm.faces), 6*6**2)
        self.assertTrue(all(e.is_contiguous for e in bm.edges))
        self.assertTrue(all(len(f.verts) == 4 and f.material_index == 3 and
                            (f.calc_center_median()-center).dot(f.normal) > 0 for f in bm.faces))
        for v in bm.verts:
            if v != anchor:
                self.assertAlmostEqual((v.co-center).length, 2., places=5)
        bm.free()

    def test_join(self):
        for barrier in ('seams', 'sharp', 'materials', 'uvs'):
            bm = bmesh.new()
            verts = [bm.verts.new(p) for p in circle(4)]
            bm.faces.new(verts[:3])
            other = bm.faces.new((verts[0], verts[2], verts[3]))
            edge = bm.edges.get((verts[0], verts[2]))
            edge.seam = barrier == 'seams'
            edge.smooth = barrier != 'sharp'
            other.material_index = int(barrier == 'materials')
            if barrier == 'uvs':
                uv = bm.loops.layers.uv.new()
                for loop in other.loops:
                    loop[uv].uv = (1, 1)
            ops.quadrangulate_bmesh(bm)
            self.assertEqual(len(bm.faces), 2, barrier)
            ops.quadrangulate_bmesh(bm, **{'respect_' + barrier: False})
            self.assertEqual([len(f.verts) for f in bm.faces], [4], barrier)
            bm.free()

    def test_geometry_and_diagnostics(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            bpy.ops.wm.read_factory_settings(use_empty=True)
            bpy.ops.mesh.primitive_cube_add()
            for n in (3, 5):
                bpy.ops.mesh.primitive_circle_add(vertices=n, fill_type='NGON', location=(n, 0, 0))
            source = out / 'mixed.fbx'
            bpy.ops.export_scene.fbx(filepath=str(source), bake_anim=False)
            agent_geometry.main([str(source), tmp, 'front', '64'])
            bounds = json.loads((out / 'scene_bounds.json').read_text())
            parts = json.loads((out / 'parts.json').read_text())
            keys = ('faces', 'quad_faces', 'tri_faces', 'ngon_faces', 'quad_pct', 'triangles')
            self.assertEqual(sorted(tuple(p[k] for k in keys) for p in parts),
                             [(1, 0, 0, 1, 0., 3), (1, 0, 1, 0, 0., 1), (6, 6, 0, 0, 100., 12)])
            self.assertEqual([bounds['total_faces'], *(bounds[k] for k in keys[1:5])], [8, 6, 1, 1, 75.])
            self.assertEqual(agent_geometry.topology_report([])['quadPct'], 0.)
            # Diagnostics uses the host Python environment for OpenCV and PIL.
            check = """
import json, sys
from pathlib import Path
from atomic_blender_mcp.agent_diagnostics import _metric_check
path = Path(sys.argv[1]) / 'scene_bounds.json'
scene = json.loads(path.read_text())
for n in (1, 0):
    scene.update(ngon_faces=n, flipped_normal_pct=0, buried_parts=[], buried_face_pct=0)
    path.write_text(json.dumps(scene))
    result = dict(score=98, warnings=[])
    _metric_check(result, [], None, path.parent)
    for key in ('total_faces', 'quad_faces', 'tri_faces', 'ngon_faces', 'quad_pct'):
        assert result['metric_check'][key] == scene[key]
    assert result['score'] == 98
    assert sum('advisory' in w and 'ngon_faces' in w for w in result['warnings']) == n
"""
            subprocess.run(['python', '-B', '-c', check, tmp], cwd=ROOT, check=True)

    def test_assembly_mirror(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            bpy.ops.wm.read_factory_settings(use_empty=True)
            bpy.ops.mesh.primitive_cube_add()
            source = root / 'cube.fbx'
            bpy.ops.export_scene.fbx(filepath=str(source), bake_anim=False)
            config = root / 'parts.json'
            parts = [dict(partId=str(i), fbx=str(source), position=[2*i, 0, 0], rotation=[0]*3, scale=1)
                     for i in range(2)]
            config.write_text(json.dumps(dict(parts=parts)))
            agent_assembly.main(config, root / 'assembly')
            agent_mirror_part.mirror(root / 'assembly' / 'model.fbx', root / 'mirror')
            expected = dict(faces=12, quadFaces=12, triFaces=0, ngonFaces=0, quadPct=100.)
            for name in ('assembly', 'mirror'):
                folder = root / name
                report = json.loads((folder / (name + '.json')).read_text(encoding='utf8'))
                self.assertEqual(report['topology'], expected)
                bpy.ops.wm.read_factory_settings(use_empty=True)
                bpy.ops.import_scene.fbx(filepath=str(folder / 'model.fbx'))
                self.assertEqual(agent_geometry.topology_report(bpy.context.scene.objects), expected)


if __name__ == '__main__':
    if not unittest.main(argv=[__file__], exit=False).result.wasSuccessful():
        raise RuntimeError('Quad topology tests failed')
