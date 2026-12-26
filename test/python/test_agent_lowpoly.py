"""blender -b --factory-startup --disable-autoexec --python-exit-code 1 -P test/python/test_agent_lowpoly.py"""
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

try:
    import bpy
except ModuleNotFoundError:
    raise unittest.SkipTest('Requires Blender Python (bpy)')

SCRIPT = Path(__file__).resolve().parents[2] / 'atomic_blender_mcp' / 'agent_lowpoly.py'
sys.dont_write_bytecode = True
sys.path.insert(0, str(SCRIPT.parent))
import bmesh
from blender_atomic_ops import add_quad_sphere
from agent_lowpoly import join_planar


def quad_ball():
    bm = bmesh.new()
    add_quad_sphere(bm, radius=1, cuts=15)
    bm.normal_update()
    uv = bm.loops.layers.uv.new('UVMap')
    for face in bm.faces:
        face.smooth = True
        axis = max(range(3), key=lambda i: abs(face.normal[i]))
        for loop in face.loops:
            p = loop.vert.co
            loop[uv].uv = tuple(.5 + .5 * p[i] / abs(p[axis]) for i in range(3) if i != axis)
    mesh = bpy.data.meshes.new('QuadBall')
    bm.to_mesh(mesh)
    bm.free()
    obj = bpy.data.objects.new('QuadBall', mesh)
    bpy.context.scene.collection.objects.link(obj)
    return obj


def fixture(folder, embed, quad=False):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    folder.mkdir()
    if quad:
        ball = quad_ball()
    else:
        bpy.ops.mesh.primitive_uv_sphere_add(segments=48, ring_count=24)
        ball = bpy.context.object
    ball.name = 'Body'
    image = bpy.data.images.new('red.png', width=8, height=8)
    image.generated_color = (1, 0, 0, 1)
    image.filepath_raw = str(folder / 'red.png')
    image.file_format = 'PNG'
    image.save()
    for name in ('Top', 'Bottom'):
        mat = bpy.data.materials.new(name)
        mat.use_nodes = True
        tree = mat.node_tree
        node = tree.nodes.new('ShaderNodeTexImage')
        node.image = image
        tree.links.new(node.outputs['Color'], tree.nodes.get('Principled BSDF').inputs['Base Color'])
        ball.data.materials.append(mat)
    for face in ball.data.polygons:
        face.material_index = int(face.center.z < 0)
    bpy.ops.mesh.primitive_cube_add(size=.1, location=(2, 0, 0))
    ball.select_set(True)
    bpy.context.view_layer.objects.active = ball
    bpy.ops.object.join()
    if not quad:
        bpy.ops.mesh.primitive_ico_sphere_add(subdivisions=3, location=(-3, 0, 0))
    bpy.ops.mesh.primitive_cube_add(size=.2, location=(0, 3, 0))
    source = folder / 'model.fbx'
    bpy.ops.export_scene.fbx(filepath=str(source), path_mode='COPY', embed_textures=embed, bake_anim=False)
    (folder / 'red.png').unlink()
    return source


def run_cli(source, out, target, *args):
    return subprocess.run([bpy.app.binary_path, '-b', '--factory-startup', '--disable-autoexec',
                           '--python-exit-code', '1', '-P', str(SCRIPT), '--', str(source), str(out), str(target), *args],
                          stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=90)


class LowpolyTest(unittest.TestCase):
    def check_topology(self, report, topology):
        sizes = [p.loop_total for o in bpy.context.scene.objects if o.type == 'MESH' for p in o.data.polygons]
        self.assertEqual(report['topology'], topology)
        self.assertEqual(report['faces'], len(sizes))
        self.assertEqual(report['triFaces'], sizes.count(3))
        self.assertEqual(report['quadFaces'], sizes.count(4))
        self.assertEqual(report['ngonFaces'], sum(n > 4 for n in sizes))
        self.assertEqual(report['quadPct'], round(100 * sizes.count(4) / len(sizes), 2))
        if topology == 'quad':
            self.assertEqual(report['method'], 'QUAD_RETOPO')
            self.assertEqual(report['ngonFaces'], 0)
            self.assertGreaterEqual(report['quadPct'], 95.)
            self.assertLess(report['faces'], report['sourceFaces'])

    def run_quad(self, source, out, target):
        proc = run_cli(source, out, target, 'quad')
        self.assertEqual(proc.returncode, 0, proc.stdout.decode(errors='replace')[-1200:])
        report = json.loads((out / 'lowpoly.json').read_text())
        bpy.ops.wm.read_factory_settings(use_empty=True)
        bpy.ops.import_scene.fbx(filepath=str(out / 'model.fbx'), use_image_search=False)
        self.check_topology(report, 'quad')
        if target != 'auto':
            self.assertLessEqual(abs(report['faces'] - target), .05 * target)
        return report

    def test_quad_sphere(self):
        with tempfile.TemporaryDirectory() as tmp:
            bpy.ops.wm.read_factory_settings(use_empty=True)
            ball = quad_ball()
            ball.data.uv_layers.remove(ball.data.uv_layers[0])
            source = Path(tmp) / 'ball.fbx'
            bpy.ops.export_scene.fbx(filepath=str(source), bake_anim=False)
            for target in (700, 950, 'auto'):
                with self.subTest(target=target):
                    self.run_quad(source, Path(tmp) / str(target), target)
            for target, mode in ((10, 'quad'), (700, 'invalid')):
                out = Path(tmp) / mode
                proc = run_cli(source, out, target, mode)
                self.assertNotEqual(proc.returncode, 0)
                self.assertIn(b'ValueError', proc.stdout)
                self.assertFalse((out / 'lowpoly.json').exists())

    def test_quad_textures_and_shells(self):
        with tempfile.TemporaryDirectory() as tmp:
            source = fixture(Path(tmp) / 'in', True, quad=True)
            for target in (700, 950):
                with self.subTest(target=target):
                    self.run_quad(source, Path(tmp) / str(target), target)
                    body = bpy.data.objects['Body'].data
                    self.assertEqual(len(body.uv_layers), 1)
                    self.assertEqual(sum(p.center.x > 1.5 for p in body.polygons), 6)
                    self.assertEqual({p.material_index for p in body.polygons if p.center.x < 1.5}, {0, 1})
                    self.assertEqual(sorted(len(o.data.polygons) for o in bpy.data.objects if o.type == 'MESH')[0], 6)
                    for mat in body.materials:
                        if mat:
                            self.assertTrue(next(n.image for n in mat.node_tree.nodes if n.type == 'TEX_IMAGE').packed_file)

    def test_quad_plane(self):
        with tempfile.TemporaryDirectory() as tmp:
            bpy.ops.wm.read_factory_settings(use_empty=True)
            bpy.ops.mesh.primitive_grid_add(x_subdivisions=16, y_subdivisions=16)
            obj = bpy.context.object
            obj.modifiers.new('Triangles', 'TRIANGULATE')
            source = Path(tmp) / 'plane.fbx'
            bpy.ops.export_scene.fbx(filepath=str(source), bake_anim=False)
            report = self.run_quad(source, Path(tmp) / 'out', len(obj.data.polygons))
            self.assertEqual(report['quadFaces'] * 2, report['sourceFaces'])

    def test_quad_join_barriers(self):
        for barrier in ('seam', 'sharp', 'uv', 'material', 'normal', 'concave'):
            with self.subTest(barrier=barrier):
                bm = bmesh.new()
                pts = [(0, 0, 0), (1, 0, 0), (1, 1, 0), (0, 1, 0)]
                verts = [bm.verts.new(p) for p in pts]
                bm.faces.new(verts[:3])
                other = bm.faces.new((verts[0], verts[2], verts[3]))
                edge = bm.edges.get((verts[0], verts[2]))
                edge.seam = barrier == 'seam'
                edge.smooth = barrier != 'sharp'
                other.material_index = int(barrier == 'material')
                if barrier == 'normal':
                    verts[3].co.z = .01
                if barrier == 'concave':
                    verts[2].co = (.25, .25, 0)
                uv = bm.loops.layers.uv.new()
                for face in bm.faces:
                    for loop in face.loops:
                        loop[uv].uv = loop.vert.co.xy
                        if barrier == 'uv' and loop.vert == verts[3]:
                            loop[uv].uv.x += .25
                bm.normal_update()
                join_planar(bm, [uv])
                self.assertEqual(len(bm.faces), 2)
                bm.free()

    def test_roundtrip(self):
        for embed, target in ((True, 950), (False, 950), (True, 'auto')):
            with self.subTest(embed=embed, target=target), tempfile.TemporaryDirectory() as tmp:
                out = Path(tmp) / 'out'
                out.mkdir()
                source = fixture(Path(tmp) / 'in', embed)
                before = {p: p.read_bytes() for p in source.parent.rglob('*') if p.is_file()}
                proc = run_cli(source, out, target)
                self.assertEqual(proc.returncode, 0, proc.stdout.decode(errors='replace'))
                self.assertEqual(before, {p: p.read_bytes() for p in source.parent.rglob('*') if p.is_file()})
                report = json.loads((out / 'lowpoly.json').read_text())
                self.assertEqual(report['sourceFaces'], 48*24 + 320 + 12)
                expected = 594 if target == 'auto' else target
                self.assertEqual(report['targetFaces'], expected)
                self.assertEqual(report['auto'], target == 'auto')
                self.assertTrue(report['targetMet'])
                self.assertLessEqual(abs(report['faces'] - expected), expected * .05)
                texture, = (out / 'model.fbm').glob('*.png')
                self.assertTrue(texture.read_bytes().startswith(b'\x89PNG'))
                shutil.rmtree(source.parent)
                texture.unlink()
                bpy.ops.wm.read_factory_settings(use_empty=True)
                bpy.ops.import_scene.fbx(filepath=str(out / 'model.fbx'), use_image_search=False)
                meshes = [o.data for o in bpy.data.objects if o.type == 'MESH']
                self.check_topology(report, 'auto')
                self.assertEqual(len(meshes), 3)
                self.assertEqual(sum(len(m.polygons) for m in meshes), report['faces'])
                body = bpy.data.objects['Body'].data
                self.assertTrue(body.uv_layers)
                self.assertEqual(sum(p.center.x > 1.5 for p in body.polygons), 6)
                self.assertEqual({p.material_index for p in body.polygons if p.center.x < 1.5}, {0, 1})
                for mat in body.materials:
                    if mat:
                        image = next(n.image for n in mat.node_tree.nodes if n.type == 'TEX_IMAGE')
                        self.assertTrue(image.packed_file)
                        self.assertGreater(image.pixels[0], .95)
                bpy.ops.wm.read_factory_settings(use_empty=True)

    def test_planar_fallback(self):
        with tempfile.TemporaryDirectory() as tmp:
            bpy.ops.wm.read_factory_settings(use_empty=True)
            mesh = bpy.data.meshes.new('Tiles')
            vertices, faces = [], []
            for i in range(10):
                vertices.extend((2*i+x, y, 0) for x, y in ((0, 0), (1, 0), (1, 1), (0, 1)))
                faces.extend([(4*i, 4*i+1, 4*i+2), (4*i, 4*i+2, 4*i+3)])
            mesh.from_pydata(vertices, [], faces)
            uv = mesh.uv_layers.new()
            for loop in mesh.loops:
                uv.uv[loop.index].vector = vertices[loop.vertex_index][:2]
            # Two UV seams and one continuous but non-affine texture mapping.
            for idx in (3, 9, 17):
                uv.uv[idx].vector.x += .25
            bpy.context.scene.collection.objects.link(bpy.data.objects.new('Tiles', mesh))
            source = Path(tmp) / 'model.fbx'
            bpy.ops.export_scene.fbx(filepath=str(source), bake_anim=False)
            out = Path(tmp) / 'out'
            proc = run_cli(source, out, 'auto')
            self.assertEqual(proc.returncode, 0, proc.stdout.decode(errors='replace'))
            report = json.loads((out / 'lowpoly.json').read_text())
            self.assertEqual((report['faces'], report['targetFaces']), (13, 8))
            self.assertFalse(report['targetMet'])
            self.assertNotEqual(run_cli(source, Path(tmp) / 'strict', 8).returncode, 0)
            bpy.ops.wm.read_factory_settings(use_empty=True)
            bpy.ops.mesh.primitive_cube_add()
            bpy.ops.export_scene.fbx(filepath=str(source), bake_anim=False)
            self.assertNotEqual(run_cli(source, Path(tmp) / 'nochange', 'auto').returncode, 0)

    def test_refuse(self):
        with tempfile.TemporaryDirectory() as tmp:
            source = fixture(Path(tmp) / 'in', True)
            out = Path(tmp) / 'out'
            for target in ('1.2', 9999, 10):
                proc = run_cli(source, out, target)
                self.assertNotEqual(proc.returncode, 0)
                self.assertIn(b'ValueError', proc.stdout)
                self.assertFalse((out / 'model.fbx').exists())
                self.assertFalse((out / 'lowpoly.json').exists())
            original = source.read_bytes()
            proc = run_cli(source, source.parent, 950)
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn(b'empty output directory', proc.stdout)
            self.assertEqual(source.read_bytes(), original)


if __name__ == '__main__':
    result = unittest.main(argv=[__file__], exit=False)
    if not result.result.wasSuccessful():
        raise RuntimeError('Lowpoly tests failed')
