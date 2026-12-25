import json
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from atomic_blender_mcp.agent_part_review import breaks, review


class PartReviewTest(unittest.TestCase):
    def test_texture_cannot_supply_depth_or_color_leak_to_other_objects(self):
        for factor in (1, 2):
            with self.subTest(size=512 * factor):
                self.check_review(factor)

    def check_review(self, factor):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            geo = folder/'geometry'
            geo.mkdir()
            (geo/'parts.json').write_text(json.dumps([{'id':1,'name':'Left'}, {'id':2,'name':'Right'}]))
            ids = np.zeros((512,512),np.int32)
            ids[41:471,41:256] = 1
            ids[41:471,256:471] = 2
            normals = np.zeros((512,512,3),np.float32)
            normals[...,2] = 1
            depth = np.ones_like(ids,dtype=np.float32)
            self.assertFalse(breaks(ids,normals,depth)[128,128])
            depth[:,128:] += 20
            self.assertTrue(breaks(ids,normals,depth)[128,128])
            depth.fill(1)
            if factor != 1:
                ids, normals, depth = [a.repeat(factor, 0).repeat(factor, 1) for a in (ids, normals, depth)]
            for view in ('front','iso'):
                np.savez(geo/f'{view}.npz',ids=ids,normals=normals,depth=depth)
            image = Image.new('RGBA',(512,512))
            draw = ImageDraw.Draw(image)
            draw.rectangle((41,41,470,470),fill='white')
            draw.rectangle((90,90,180,190),fill='black')
            image.save(folder/'ref.png')
            draw.rectangle((300,80,450,400),fill='red')
            image.save(folder/'render_front.png')
            image.save(folder/'render_iso.png')
            (folder/'refs.json').write_text(json.dumps({v:str(folder/'ref.png') for v in ('front','iso')}))
            result = review(folder,'coloring')
            self.assertEqual([r['view'] for r in result['views']],['front','front'])
            left,right = result['views']
            self.assertEqual(right['bbox'], [v * factor for v in (256, 41, 471, 471)])
            self.assertEqual(left['name'],'Left')
            self.assertGreater(left['review_edge_pct'],95)
            self.assertEqual(left['color_outlier_pct'],0)
            self.assertGreater(right['color_outlier_pct'],40)
            self.assertTrue((folder/result['boards'][0]).is_file())
            self.assertNotIn('color_outlier_pct',review(folder,'clay')['views'][0])


if __name__ == '__main__':
    unittest.main()
