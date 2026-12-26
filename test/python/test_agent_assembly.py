"""blender -b --factory-startup --disable-autoexec --python-exit-code 1 -P test/python/test_agent_assembly.py"""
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

SCRIPT = Path(__file__).resolve().parents[2] / 'atomic_blender_mcp' / 'agent_assembly.py'
sys.path.insert(0, str(SCRIPT.parent))
import agent_assembly as assembly


def source(folder, red):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    folder.mkdir(parents=True)
    bpy.ops.object.empty_add(location=(0.25, 0, 0))
    parent = bpy.context.object
    bpy.ops.mesh.primitive_cube_add(size=1, location=(0.75, 0, 0))
    cube = bpy.context.object
    cube.parent = parent
    image = bpy.data.images.new('color.png', width=4, height=4)
    image.generated_color = (1, 0, 0, 1) if red else (0, 0, 1, 1)
    image.filepath_raw = str(folder / 'color.png')
    image.file_format = 'PNG'
    image.save()
    mat = bpy.data.materials.new('SameMaterial')
    mat.use_nodes = True
    tree = mat.node_tree
    tex = tree.nodes.new('ShaderNodeTexImage')
    tex.image = image
    tree.links.new(tex.outputs['Color'], tree.nodes.get('Principled BSDF').inputs['Base Color'])
    cube.data.materials.append(mat)
    path = folder / 'model.fbx'
    bpy.ops.export_scene.fbx(filepath=str(path), path_mode='COPY', embed_textures=red, bake_anim=False)
    (folder / 'color.png').unlink()
    return str(path)


class AssemblyTest(unittest.TestCase):
    def test_round_trip(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            output = base / 'out'
            config = base / 'config.json'
            parts = [{'partId': 'left', 'partName': '左', 'fbx': source(base / 'a', True),
                      'position': [1, 0, 3], 'rotation': [0, 0, 90], 'scale': 2},
                     {'partId': 'right', 'partName': '右', 'fbx': source(base / 'b', False),
                      'position': [1.5, 2, 3], 'rotation': [0, 0, 0], 'scale': 1}]
            config.write_text(json.dumps({'parts': parts}), encoding='utf-8')
            proc = subprocess.run([bpy.app.binary_path, '-b', '--factory-startup', '--disable-autoexec',
                                   '--python-exit-code', '1', '-P', str(SCRIPT), '--', str(config), str(output)],
                                  stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=90)
            self.assertEqual(proc.returncode, 0, proc.stdout.decode(errors='replace'))
            report = json.loads((output / 'assembly.json').read_text(encoding='utf-8'))
            self.assertEqual(report['faces'], 12)
            self.assertEqual([p['partName'] for p in report['parts']], ['左', '右'])
            self.assertEqual(report['warnings'], [])
            for folder in ('a', 'b'):
                shutil.rmtree(base / folder)
            for ext in ('blend', 'fbx'):
                with self.subTest(ext=ext):
                    bpy.ops.wm.read_factory_settings(use_empty=True)
                    if ext == 'blend':
                        bpy.ops.wm.open_mainfile(filepath=str(output / 'model.blend'), load_ui=False)
                    else:
                        bpy.ops.import_scene.fbx(filepath=str(output / 'model.fbx'), use_image_search=False)
                    bpy.context.view_layer.update()
                    cubes = sorted((o for o in bpy.data.objects if o.type == 'MESH'),
                                   key=lambda o: o.matrix_world.translation.x)
                    self.assertEqual(len(cubes), 2)
                    for i, cube in enumerate(cubes):
                        self.assertIsNotNone(cube.parent.parent)
                        for actual, expected in zip(cube.matrix_world.translation, (1 + 1.5*i, 2, 3)):
                            self.assertAlmostEqual(actual, expected, places=4)
                        self.assertAlmostEqual(cube.dimensions.z, 2-i, places=4)
                        nodes = cube.active_material.node_tree.nodes
                        img = next(n.image for n in nodes if n.type == 'TEX_IMAGE')
                        self.assertTrue(img.packed_file)
                        self.assertGreater(img.pixels[2*i], .95)
                        self.assertLess(img.pixels[2-2*i], .05)
            bpy.ops.wm.read_factory_settings(use_empty=True)

    def test_checks(self):
        with self.assertRaises(ValueError):
            assembly.measure([], 'empty', [])
        warnings = []
        parts = [{'partId': str(x), 'bounds': {'min': [x, 0, 0], 'max': [x+1, 1, 1]}}
                 for x in (0, .1, 10)]
        assembly.check_fit(parts, warnings)
        self.assertTrue(any('detached' in w for w in warnings))
        self.assertTrue(any('interpenetration' in w for w in warnings))


if __name__ == '__main__':
    result = unittest.main(argv=[__file__], exit=False)
    if not result.result.wasSuccessful():
        raise RuntimeError('Assembly tests failed')
