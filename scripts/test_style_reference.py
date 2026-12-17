"""Run: python -B -m unittest discover -s scripts -p test_style_reference.py"""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import numpy as np
from PIL import Image, ImageDraw


class StyleReferenceTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.art = Image.new('RGBA', (240, 240))
        pen = ImageDraw.Draw(self.art)
        pen.rectangle((35, 25, 205, 215), '#163A78')
        pen.rectangle((45, 40, 120, 200), '#BD4726')
        for y in range(45, 190, 10):
            pen.line((130, y, 195, y), '#051532', width=3)
        self.reference = self.save('原画', self.art)

    def save(self, name, image):
        path = self.root / (name + '.png')
        image.save(path)
        return str(path)

    def run_cli(self, views, inline=False):
        mapping = self.root / '视图.json'
        mapping.write_text(json.dumps(views), encoding='utf-8')
        out = self.root / 'result.json'
        subprocess.run([sys.executable, '-B', str(Path(__file__).with_name('style_reference.py')),
                        '--reference', self.reference, '--views-json',
                        json.dumps(views) if inline else str(mapping), '--out', str(out)], check=True)
        report = json.loads(out.read_text(encoding='utf-8'))
        self.assertTrue(report['ok'])
        return report

    def test_profile_only(self):
        report = self.run_cli({})
        self.assertEqual(report['views'], {})
        profile = report['profile']
        self.assertIn('#163A78', [entry['hex'] for entry in profile['palette']])
        self.assertLess(len(json.dumps(profile)), 2048)

    def test_gray_and_alpha_identical(self):
        gray = Image.new('RGB', self.art.size, '#717171')
        gray.paste(self.art, mask=self.art.getchannel('A'))
        self.reference = self.save('gray', gray)
        view = self.run_cli({'front': self.save('front', self.art)}, inline=True)['views']['front']
        self.assertEqual(view['status'], 'compared')
        self.assertEqual((view['styleScore'], view['colorScore']), (100, 100))
        self.assertFalse(view['blocking'])

    def test_washout_and_angle(self):
        white = Image.new('RGBA', self.art.size, 'white')
        washed = Image.blend(self.art, white, .42)
        washed.putalpha(self.art.getchannel('A'))
        path = self.save('washed', washed)
        angle = self.art.transform(self.art.size, Image.Transform.AFFINE,
                                   (1.4, .18, -69, 0, 1, 0))
        views = self.run_cli({'front': path, 'side': path, 'back': self.save('angle', angle)})['views']
        front = views['front']
        self.assertTrue(front['blocking'])
        self.assertIn('global_washout', front['reasons'])
        self.assertLess(front['colorScore'], 70)
        self.assertLess(front['styleScore'], 80)
        self.assertFalse(views['side']['blocking'])
        self.assertGreater(views['back']['colorScore'], 90)
        self.assertFalse(views['back']['blocking'])
        self.assertFalse(self.run_cli({'front': self.save('angle', angle)})['views']['front']['blocking'])

    def test_front_axes_do_not_copy_source_perspective_or_require_symmetry(self):
        facade = Image.new('RGBA', (500, 500))
        draw = ImageDraw.Draw(facade)
        draw.rectangle((90, 90, 410, 410), '#163A78')
        for i in (130, 210, 310, 375):
            draw.line((90, i, 410, i), 'white', 4)
            draw.line((i, 90, i, 410), 'white', 4)
        draw.rectangle((132, 132, 207, 207), '#BD4726')
        skew = facade.transform(facade.size, Image.Transform.AFFINE, (1, 0, 0, .25, 1, -62))
        self.reference = self.save('perspective', skew)
        path = self.save('level', facade)
        views = self.run_cli({'front': path, 'top': self.reference})['views']
        self.assertNotIn('geometry', views['top'])
        level = views['front']['geometry']
        self.assertEqual(level['status'], 'compared')
        self.assertFalse(level['blocking'])
        self.assertIsNone(level['structureCap'])
        for image, reason in [(skew, 'oblique_facade'), (facade.rotate(14), 'rotated_structural_axes')]:
            with self.subTest(reason=reason):
                result = self.run_cli({'front': self.save('tilted', image)})['views']['front']
                geometry = result['geometry']
                self.assertIn(reason, geometry['reasons'])
                self.assertTrue(geometry['blocking'])
                self.assertLess(geometry['structureCap'], 90)
                if image is skew:
                    self.assertEqual(result['styleScore'], 100)
                    self.assertIn('identical_source_check_viewpoint', geometry['reasons'])

    def test_identical_level_front_only_prompts_review(self):
        result = self.run_cli({'front': self.save('copy', self.art)})['views']['front']['geometry']
        self.assertEqual(result['reasons'].count('identical_source_check_viewpoint'), 1)
        self.assertFalse(result['blocking'])
        self.assertIsNone(result['structureCap'])

    def test_multiple_exposed_decks_not_one_bevel(self):
        image = Image.new('RGBA', (500, 500))
        draw = ImageDraw.Draw(image)
        for y in (130, 310):
            draw.rectangle((60, y, 330, y + 110), '#163A78')
            draw.polygon([(60, y), (160, y - 55), (430, y - 55), (330, y)], '#CEDDFF')
            draw.polygon([(330, y), (430, y - 55), (430, y + 55), (330, y + 110)], '#202030')
            geometry = self.run_cli({'front': self.save('decks', image)})['views']['front']['geometry']
            if y == 130:
                self.assertFalse(geometry['blocking'])
            else:
                self.assertEqual(geometry['possibleTopPlaneLevels'], 2)
                self.assertIn('repeated_exposed_depth_planes', geometry['reasons'])
                self.assertTrue(geometry['blocking'])

    def test_upper_alpha_hints_localize_but_do_not_veto(self):
        image = self.art.copy()
        pen = ImageDraw.Draw(image)
        pen.rectangle((66, 48, 81, 67), (0, 0, 0, 0))
        pen.rectangle((100, 156, 120, 183), (0, 0, 0, 0))
        pen.rectangle((143, 3, 145, 20), 'white')
        geometry = self.run_cli({'front': self.save('antenna', image)})['views']['front']['geometry']
        self.assertEqual(geometry['upperHoles']['boxesXYWH'], [[66, 48, 16, 20]])
        self.assertEqual(geometry['upperFragments']['boxesXYWH'], [[143, 3, 3, 18]])
        self.assertFalse(geometry['blocking'])
        self.assertIsNone(geometry['structureCap'])
        clipped = self.save('clipped', image.crop((0, 40, 240, 240)))
        geometry = self.run_cli({'front': clipped})['views']['front']['geometry']
        self.assertIn('possible_upper_crop', geometry['reasons'])
        self.assertEqual(geometry['status'], 'inconclusive')
        self.assertFalse(geometry['blocking'])

    def test_unreliable_masks(self):
        noise = np.random.default_rng(13).integers(0, 256, (240, 240, 3), dtype=np.uint8)
        noisy = self.save('noise', Image.fromarray(noise))
        views = self.run_cli({'front': noisy, 'side': self.save('crop', self.art.crop((50, 0, 240, 240))),
                              'back': self.save('empty', Image.new('RGBA', self.art.size))})['views']
        geometry = views['front']['geometry']
        self.assertEqual(geometry['status'], 'inconclusive')
        self.assertFalse(geometry['blocking'])
        self.assertIsNone(geometry['structureCap'])
        self.reference = noisy
        views['badReference'] = self.run_cli({'front': self.save('ok', self.art)})['views']['front']
        for view in views.values():
            self.assertEqual(view['status'], 'inconclusive')
            self.assertTrue(view['reasons'])
            self.assertIsNone(view['colorScore'])
            self.assertIsNone(view['styleScore'])
            self.assertFalse(view['blocking'])


if __name__ == '__main__':
    unittest.main()
