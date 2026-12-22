"""blender -b --factory-startup --disable-autoexec --python-exit-code 1 -P scripts/test_agent_lowpoly.py"""
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

try:
    import bpy
except ModuleNotFoundError:
    raise unittest.SkipTest('Requires Blender Python (bpy)')

SCRIPT = Path(__file__).resolve().parents[1] / 'atomic_blender_mcp' / 'agent_lowpoly.py'


def fixture(folder, embed):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    folder.mkdir()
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
    bpy.ops.mesh.primitive_ico_sphere_add(subdivisions=3, location=(-3, 0, 0))
    bpy.ops.mesh.primitive_cube_add(size=.2, location=(0, 3, 0))
    source = folder / 'model.fbx'
    bpy.ops.export_scene.fbx(filepath=str(source), path_mode='COPY', embed_textures=embed, bake_anim=False)
    (folder / 'red.png').unlink()
    return source


def run_cli(source, out, target):
    return subprocess.run([bpy.app.binary_path, '-b', '--factory-startup', '--disable-autoexec',
                           '--python-exit-code', '1', '-P', str(SCRIPT), '--', str(source), str(out), str(target)],
                          stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=90)


class LowpolyTest(unittest.TestCase):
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
