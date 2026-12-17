"""End-to-end synthetic candidate tests: python -B scripts/test_assembly_review.py"""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
import zipfile

from PIL import Image, ImageDraw


class AssemblyReview(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.project = self.root / 'test.mgem'
        self.original = self.image('original', (190, 90, 40))
        nodes = [dict(id=k, type=t) for k, t in [('unused', 'source_image'), ('wired', 'source_image'),
                 ('v', 'part_views'), ('m', 'blender_model'), ('a', 'assembly_export')]]
        nodes[1]['data'] = {'image': {'path': 'documents/node-graph/source.png'}}
        edges = [dict(fromNode=a, toNode=b, toPort=c) for a, b, c in
                 [('wired', 'v', 'source'), ('v', 'm', 'views'), ('m', 'a', 'meshes')]]
        with zipfile.ZipFile(self.project, 'w') as z:
            z.writestr('project.json', json.dumps(dict(format='morphogem-project', version=2,
                                                       nodeGraph=dict(nodes=nodes, edges=edges))))
            z.write(self.original, 'documents/node-graph/source.png')
        self.before = self.project.read_bytes()

    def image(self, name, color, shift=0, scale=1, flip=False):
        im = Image.new('RGBA', (180*scale, 160*scale))
        draw = ImageDraw.Draw(im)
        for box in [(30, 20, 59, 119), (60, 90, 109, 119)]:
            x, y, r, b = box
            draw.rectangle(((x+shift)*scale, y*scale, (r+1+shift)*scale-1, (b+1)*scale-1), fill=color)
        path = self.root / f'{name}.png'
        (im.transpose(Image.Transpose.FLIP_LEFT_RIGHT) if flip else im).save(path)
        return path

    def cli(self, *args, timeout=30):
        cli = Path(__file__).with_name('assembly-review.mjs')
        result = subprocess.run(['node', cli, self.project, self.root / 'output', *args],
                                env=dict(os.environ, MORPHOGEM_PYTHON=sys.executable),
                                capture_output=True, encoding='utf8', timeout=timeout)
        self.assertEqual(self.project.read_bytes(), self.before)
        return result

    def test_camera_framing_and_defects(self):
        wrong = self.image('wrong', (190, 90, 40), flip=True)
        color = self.image('blue', (10, 40, 230))
        dark = self.image('dark', (32, 15, 8))
        good = self.image('good', (190, 90, 40), shift=26, scale=2)
        result = self.cli('--candidate', wrong, '--candidate', dark, '--candidate', color, '--candidate', good)
        self.assertEqual(result.returncode, 0, result.stderr)
        summary = json.loads(result.stdout)
        self.assertEqual(summary['sourceNode'], 'wired')
        self.assertEqual(summary['unseenSurfaces'], 'unknown')
        self.assertEqual(summary['status'], 'independent_visual_review_required')
        self.assertEqual(Path(summary['selected']['camera']['path']), good)
        with Image.open(summary['board']) as board:
            board.verify()
        with Image.open(summary['sourceImage']) as source, Image.open(self.original) as original:
            self.assertEqual(source.size, original.size)
            self.assertEqual(source.tobytes(), original.tobytes())
        with Image.open(summary['alignedRender']) as aligned:
            self.assertEqual(aligned.size, (180, 160))
            # Bicubic resampling can leave a faint fringe outside the 50% silhouette.
            mask = aligned.getchannel('A').point(lambda a: 255 if a >= 128 else 0)
            self.assertEqual(mask.getbbox(), (30, 20, 110, 120))
        self.assertEqual(summary['selected']['renderToSourceScaleDxDy'][0], 0.5)
        report = json.loads(Path(summary['report']).read_text(encoding='utf8'))
        by_path = {Path(row['camera']['path']): row for row in report['candidates']}
        self.assertGreater(by_path[good]['silhouetteIoU'], 0.99)
        self.assertLess(by_path[good]['meanDeltaE76'], 0.1)
        self.assertGreater(by_path[wrong]['missingFraction'], 0.3)
        self.assertGreater(by_path[wrong]['extraFraction'], 0.3)
        self.assertGreater(by_path[color]['meanChromaPlaneDistance'], 50)
        self.assertLess(by_path[dark]['meanSignedDeltaL'], -25)

    @unittest.skipUnless(os.environ.get('BLENDER'), 'Set BLENDER for end-to-end export + camera sweep')
    def test_blender_export(self):
        fbx = self.root / 'part.fbx'
        setup = ('import bpy; bpy.ops.wm.read_factory_settings(use_empty=True); '
                 'bpy.ops.mesh.primitive_cube_add(scale=(0.3,0.3,1)); '
                 'bpy.ops.mesh.primitive_cube_add(location=(0.8,0,-0.7),scale=(0.5,0.3,0.3)); '
                 f'bpy.ops.export_scene.fbx(filepath={str(fbx)!r}, bake_anim=False)')
        subprocess.run([os.environ['BLENDER'], '--background', '--factory-startup', '--python-exit-code', '1',
                        '--python-expr', setup], check=True, stdout=subprocess.PIPE, timeout=60)
        with zipfile.ZipFile(self.project) as archive:
            project = json.loads(archive.read('project.json'))
        node = next(n for n in project['nodeGraph']['nodes'] if n['id'] == 'm')
        name = 'documents/node-graph/part.fbx'
        node['data'] = dict(selectedId='part', candidates=[dict(id='part', path=name)])
        with zipfile.ZipFile(self.project, 'w') as archive:
            archive.writestr('project.json', json.dumps(project))
            archive.write(self.original, 'documents/node-graph/source.png')
            archive.write(fbx, name)
        self.before = self.project.read_bytes()
        result = self.cli(timeout=300)
        if result.returncode:
            logs = [p.read_text(errors='replace')[-2000:] for p in self.root.rglob('blender.log')]
            self.fail(f'{result.stderr} {logs}')
        summary = json.loads(result.stdout)
        self.assertTrue(Path(summary['mesh']).is_file())
        self.assertGreater(summary['selected']['silhouetteIoU'], 0.95)
        self.assertEqual(summary['selected']['camera']['yawDeg'], 0)
        self.assertEqual(summary['selected']['camera']['elevationDeg'], 0)

    def test_highlight_detail_and_ambiguous_view(self):
        path = self.image('gloss', (190, 90, 40))
        with Image.open(path) as im:
            ImageDraw.Draw(im).rectangle((39, 34, 49, 94), fill='white')
            im.save(path)
        result = self.cli('--candidate', path, '--candidate', path)
        self.assertEqual(result.returncode, 0, result.stderr)
        summary = json.loads(result.stdout)
        self.assertTrue(any('Near tie' in w for w in summary['warnings']))
        best = summary['selected']
        self.assertEqual(best['silhouetteIoU'], 1)
        self.assertGreater(best['render']['brightFractionL90'], 0.1)
        self.assertGreater(best['render']['localDetailL'], best['reference']['localDetailL'] + 0.1)

    def test_directional_light_and_opaque_background(self):
        path = self.root / 'plain.png'
        im = Image.new('RGB', (180, 160), 'white')
        draw = ImageDraw.Draw(im)
        draw.rectangle((30, 20, 59, 69), fill=(250, 180, 140))
        draw.rectangle((30, 70, 59, 119), fill=(95, 45, 20))
        draw.rectangle((60, 90, 109, 119), fill=(95, 45, 20))
        im.save(path)
        result = self.cli('--candidate', path)
        self.assertEqual(result.returncode, 0, result.stderr)
        summary = json.loads(result.stdout)
        regions = summary['selected']['regions']
        self.assertGreater(regions['topLeft']['meanSignedDeltaL'], 15)
        self.assertLess(regions['bottomLeft']['meanSignedDeltaL'], -15)
        self.assertNotIn('topRight', regions)
        self.assertTrue(any('inferred background' in w for w in summary['warnings']))
        with Image.open(summary['alignedRender']) as aligned:
            self.assertEqual(aligned.getchannel('A').getbbox(), (30, 20, 110, 120))

    def test_empty_edge_on_view_does_not_discard_valid_camera(self):
        edge = self.root / 'edge.png'
        Image.new('RGBA', (100, 100)).save(edge)
        good = self.image('front', (190, 90, 40), shift=12)
        result = self.cli('--candidate', edge, '--candidate', good)
        self.assertEqual(result.returncode, 0, result.stderr)
        summary = json.loads(result.stdout)
        report = json.loads(Path(summary['report']).read_text(encoding='utf8'))
        self.assertEqual(Path(summary['selected']['camera']['path']), good)
        self.assertEqual(Path(report['rejectedViews'][0]['camera']['path']), edge)
        self.assertTrue(any('unusable' in w for w in summary['warnings']))

    def test_reject_unwired_or_empty(self):
        result = self.cli('--source-node', 'unused', '--candidate', self.original)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('wired source_image', result.stderr)
        blank = self.root / 'blank.png'
        Image.new('RGBA', (100, 100)).save(blank)
        result = self.cli('--candidate', blank)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Empty or tiny', result.stderr)
        self.assertFalse(list(self.root.rglob('review.json')))


if __name__ == '__main__':
    unittest.main()
