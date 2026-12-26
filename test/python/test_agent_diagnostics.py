"""Black-box tests: python -B test/python/test_agent_diagnostics.py."""
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

CLI = Path(__file__).resolve().parents[2] / 'atomic_blender_mcp' / 'agent_diagnostics.py'
sys.path.insert(0, str(CLI.parents[1]))
from atomic_blender_mcp.agent_diagnostics import (
    _metric_check, _repair_deltas, _surface_evidence, _waiver_evidence, diagnose,
)
from atomic_blender_mcp.vector_defect_scorer import _coloring_v2


class AgentDiagnosticsTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        image = Image.new('RGBA', (256, 256))
        self.blank = self.save(image, 'blank')
        draw = ImageDraw.Draw(image)
        draw.rectangle((28, 28, 227, 227), fill='gray')
        self.flat = self.save(image, 'flat')
        draw.ellipse((150, 60, 190, 100), fill='black')
        self.detail = self.save(image, 'detail')
        self.thin = self.save(image.resize((128, 256)), 'thin')

    def save(self, image, name):
        path = self.root / f'{name}.png'
        image.save(path)
        return str(path)

    def run_cli(self, refs, renders, stage='clay', held=None, geometry=None, gate=None, rulers=None,
                coverage=None):
        out = self.root / stage
        cmd = [sys.executable, '-B', str(CLI), '--stage', stage, '--out-dir', str(out)]
        for key, data in [('refs', refs), ('renders', renders)]:
            path = self.root / f'{key}.json'
            path.write_text(data if isinstance(data, str) else json.dumps(data, allow_nan=False), encoding='utf-8')
            cmd.extend(['--' + key, str(path)])
        if geometry:
            cmd.extend(['--geometry-dir', str(geometry)])
        if coverage:
            cmd.extend(['--coverage-json', str(coverage)])
        if gate:
            path = self.root / 'gate.json'
            path.write_text(json.dumps(gate, allow_nan=False))
            cmd.extend(['--view-gate', str(path)])
        if rulers is not None:
            path = self.root / 'rulers.json'
            path.write_text(json.dumps(rulers, allow_nan=False))
            cmd.extend(['--rulers-json', str(path)])
        if held:
            cmd.extend(['--held-out', held])
        subprocess.run(cmd, cwd=self.root, check=True, timeout=60)
        return json.loads((out / 'diagnostics.json').read_text(encoding='utf-8'))

    def test_coloring_v2_groove_calibration(self):
        ids = np.zeros((512, 512), np.int32)
        ids[41:471, 41:471] = 1
        depth = np.full(ids.shape, 420, np.float32)
        depth[:, 310:] += 25
        normals = np.zeros((*ids.shape, 3), np.float32)
        normals[..., 2] = 1
        normals[:, 150:190] = (.6, 0, .8)
        np.savez(self.root/'front.npz', ids=ids, normals=normals, depth=depth)

        def sample(name, offset=0, leak=0, gray=False, twin=False):
            image = Image.new('RGBA', (512, 512))
            draw = ImageDraw.Draw(image)
            draw.rectangle((41, 41, 470, 470), fill=(160, 160, 160) if gray else (190, 60, 30))
            if not gray:
                draw.rectangle((150+offset, 41, 189+offset, 470), fill=(255, 218, 80))
                draw.rectangle((310+leak, 41, 470, 470), fill=(30, 90, 190))
                if twin:
                    draw.rectangle((155, 41, 158, 470), fill=(190, 60, 30))
            return self.save(image, name)

        ref = sample('reference', offset=12)
        def score(path):
            return diagnose({'front': ref}, {'front': path}, 'coloring', self.root,
                            geometry_dir=self.root)
        good, skew, bleed, gray = [score(p) for p in
            (sample('good'), ref, sample('bleed', leak=7), sample('clay', gray=True))]
        for row in (good, skew, bleed, gray):
            self.assertIn('coloring_v2_metrics', row, row['warnings'])
            self.assertEqual(row['score'], row['coloring_v2_score'])
            self.assertIn('sil_pct', row['metrics'])
        self.assertGreater(good['score'], skew['score'])
        self.assertGreater(skew['score'], bleed['score'])
        self.assertGreater(bleed['score'], gray['score'])
        self.assertLess(good['legacy_coloring_score'], skew['legacy_coloring_score'])
        self.assertGreater(good['coloring_v2_metrics']['reg_col_pct'], 95)
        self.assertEqual(gray['coloring_v2_metrics']['struct_align_pct'], 0.)
        self.assertGreater(good['coloring_v2_metrics']['struct_align_pct'],
                           skew['coloring_v2_metrics']['struct_align_pct'])
        self.assertFalse(good['coloring_veto'] or skew['coloring_veto'])
        self.assertIn('occlusion_bleed', bleed['coloring_veto_reasons'])
        self.assertIn('unpainted_clay', gray['coloring_veto_reasons'])
        self.assertLessEqual(bleed['score'], 62)
        self.assertGreater(bleed['coloring_v2_metrics']['bleed_rate_pct'], 75)
        striped = sample('double', twin=True)
        twin = score(striped)
        self.assertGreater(twin['coloring_v2_metrics']['ghosting_rate_pct'], 0)
        self.assertLess(twin['score'], good['score'])
        matched = diagnose({'front': striped}, {'front': striped}, 'coloring', self.root,
                           geometry_dir=self.root)
        self.assertEqual(matched['coloring_v2_metrics']['ghosting_rate_pct'], 0)
        partial = score(sample('partial', leak=2))
        self.assertAlmostEqual(partial['coloring_v2_metrics']['bleed_rate_pct'], 40.)
        self.assertNotIn('occlusion_bleed', partial['coloring_veto_reasons'])
        depth[:, 310:] -= 19
        np.savez(self.root/'front.npz', ids=ids, normals=normals, depth=depth)
        bevel = score(sample('bevel', leak=7))
        self.assertEqual(bevel['coloring_v2_metrics']['bleed_rate_pct'], 0)
        self.assertNotIn('occlusion_bleed', bevel['coloring_veto_reasons'])

    def test_coloring_veto_boundaries(self):
        def reasons(gray=0., valid=100., view_gray=0., bleed=0.):
            view = dict(unpainted_clay_pct=view_gray, bleed_rate_pct=bleed)
            coverage = dict(unpainted_clay_pct=gray, valid_coverage_pct=valid)
            return _coloring_v2([view], coverage, 100.)['coloring_veto_reasons']

        self.assertEqual(reasons(gray=34.9, valid=55.1, view_gray=54.9, bleed=47.9), [])
        self.assertEqual(reasons(gray=35), ['unpainted_clay'])
        self.assertEqual(reasons(valid=55), ['unpainted_clay'])
        self.assertEqual(reasons(view_gray=55), ['unpainted_clay'])
        self.assertEqual(reasons(bleed=48), ['occlusion_bleed'])

    def test_direct_projection_penalty_and_veto(self):
        for direct in (2.99, 3., 11.99, 12., 19., 20.):
            row = _coloring_v2([dict(reg_col_pct=100.)], dict(direct_projected_pct=direct), 100.)
            self.assertEqual(row['coloring_v2_metrics']['direct_projected_pct'], direct)
            self.assertEqual('low_direct_projection' in ' '.join(row['warnings']), direct < 20)
            self.assertEqual(row['coloring_v2_score'] < 100, direct < 20)
            self.assertEqual('low_direct_projection' in row['coloring_veto_reasons'], direct < 12)
            self.assertEqual(row['coloring_veto'], direct < 12)
            self.assertEqual('unpainted_clay' in row['coloring_veto_reasons'], direct < 3)

    def test_coplanar_object_ids_do_not_create_relief(self):
        ids = np.ones((128, 128), np.int32)
        depth = np.full(ids.shape, 100., np.float32)
        normals = np.zeros((*ids.shape, 3), np.float32)
        normals[..., 2] = 1.
        flat = _surface_evidence(ids, normals, depth)
        ids += np.arange(128) // 4
        split = _surface_evidence(ids, normals, depth)
        self.assertEqual(split['metrics'], flat['metrics'])
        self.assertEqual(split['volume'], 0.)
        self.assertTrue(split['flat'])
        depth[:, 64:] += 8
        self.assertGreater(_surface_evidence(ids, normals, depth)['metrics']['step_or_seam_pct'], 0.)

    def test_geometry_warning_and_cap_boundaries(self):
        for buried, flipped, triangles, names, cap in [
                (14.99, 4.99, 200000, [], False), (15., 5., 200001, ['screen'], False),
                (25., 0., 50, [], True), (0., 15., 50, [], True)]:
            scene = dict(buried_parts=names, buried_face_pct=buried,
                         flipped_normal_pct=flipped, total_triangles=triangles)
            (self.root / 'scene_bounds.json').write_text(json.dumps(scene))
            row = dict(score=99., warnings=[])
            _metric_check(row, [], None, self.root)
            for key, warn in zip(scene, (bool(names), buried >= 15, flipped >= 5, triangles > 200000)):
                self.assertEqual(row['metric_check'][key], scene[key])
                self.assertEqual(key in ' '.join(row['warnings']), warn)
            self.assertEqual(row['score'], 62. if cap else 99.)

    def test_coloring_coverage_cli_discovery_and_bias(self):
        def solid(name, color):
            image = Image.new('RGBA', (256, 256))
            ImageDraw.Draw(image).rectangle((28, 28, 227, 227), fill=color)
            return {'front': self.save(image, name)}

        red, green = solid('red', 'red'), solid('green', 'green')
        legacy = self.run_cli(red, red, 'coloring')
        self.assertNotIn('coloring_v2_score', legacy)
        coverage = self.root/'coloring'/'coloring_coverage.json'
        coverage.write_text(json.dumps(dict(valid_coverage_pct=81, unpainted_clay_pct=12)))
        result = self.run_cli(red, red, 'coloring')
        self.assertEqual(result['coloring_v2_metrics']['coverage_pct'], 81)
        self.assertAlmostEqual(result['score'], 100 - .15 * 19, places=1)
        result = self.run_cli(red, green, 'coloring')
        self.assertIn('global_color_shift', result['coloring_veto_reasons'])
        self.assertTrue(result['coloring_veto'])
        self.assertLessEqual(result['score'], 62)
        override = self.root/'override.json'
        override.write_text(json.dumps(dict(valid_coverage_pct=25, unpainted_clay_pct=80)))
        result = self.run_cli(red, red, 'coloring', coverage=override)
        self.assertEqual(result['coloring_v2_metrics']['unpainted_clay_pct'], 80)
        self.assertIn('unpainted_clay', result['coloring_veto_reasons'])
        for direct, veto in ((2.99, True), (3., False)):
            override.write_text(json.dumps(dict(valid_coverage_pct=100, unpainted_clay_pct=0,
                                                direct_projected_pct=direct)))
            result = self.run_cli(red, red, 'coloring', coverage=override)
            self.assertEqual('unpainted_clay' in result['coloring_veto_reasons'], veto)
            self.assertIn('low_direct_projection', ' '.join(result['warnings']))

    def test_metric_repair_without_scoring_changes(self):
        scene = dict(size=[4.25, 1.9, 3], bottom_center_offset=[1.2, -.5, .95])
        (self.root/'scene_bounds.json').write_text(json.dumps(scene))
        rulers = dict(dimensions=[4, 2, 3], bounds=dict(x=[-1, 3], y=[-1, 1], z=[1, 4]))
        refs, renders = {'front': self.flat}, {'front': self.thin}
        baseline = diagnose(refs, renders, 'clay', self.root, geometry_dir=self.root)
        self.assertNotIn('repair_deltas', baseline)
        result = diagnose(refs, renders, 'clay', self.root, geometry_dir=self.root, rulers=rulers)
        for key in ('score', 'details', 'waiver_evidence', 'hotspots'):
            self.assertEqual(result[key], baseline[key])
        repair = result['repair_deltas']
        self.assertEqual(repair['axis_delta_m'], dict(dx=.25, dy=-.1, dz=0))
        self.assertEqual(repair['recenter_shift_m'], [-.2, .5, .05])
        self.assertEqual(repair['world_hotspots'][0]['kind'], 'missing_geometry')

    def test_metric_hotspot_camera_signs_and_priority(self):
        bounds = dict(x=[-2, 2], y=[1, 9], z=[0, 12])
        def hit(view, kind='extra_geometry', severity=10):
            return dict(view=view, kind=kind, severity=severity, bbox=[0, 0, 128, 128])
        expected = dict(front=dict(x=[-2, -1], z=[9, 12]), back=dict(x=[1, 2], z=[9, 12]),
                        left=dict(y=[1, 3], z=[9, 12]), right=dict(y=[7, 9], z=[9, 12]),
                        side=dict(y=[7, 9], z=[9, 12]), top=dict(x=[-2, -1], y=[7, 9]),
                        bottom=dict(x=[-2, -1], y=[1, 3]))
        for view, intervals in expected.items():
            hits = [hit('iso'), hit('front', 'structure_mismatch', 98), hit(view)]
            repair = _repair_deltas(bounds, {}, hits)
            self.assertNotIn('axis_delta_m', repair)
            self.assertNotIn('recenter_shift_m', repair)
            self.assertEqual(repair['world_hotspots'][0]['world_bounds'], intervals)
            self.assertEqual(repair['world_hotspots'][1]['kind'], 'structure_mismatch')
        self.assertEqual(len(_repair_deltas(bounds, {}, hits*5)['world_hotspots']), 6)
        self.assertIsNone(_repair_deltas(dict(bounds, z=[1, 1]), {}, hits))

    def test_reference_hull_veto_and_advisory_dimensions(self):
        refs = {'front': self.detail}
        rulers = dict(dimensions=[2, 2, 2], hull_stats=dict(
            hull_obj_triangles=1000, hull_obj_bounds=dict(x=[-1, 1], y=[-.5, .5], z=[0, 1])))
        scene = dict(size=[2.04, 1, .98], bottom_center_offset=[0, .3, 0],
                     object_count=1, total_triangles=1030, has_reference_hull_object=False)
        baseline = self.run_cli(refs, refs, 'material')
        self.assertGreater(baseline['score'], 45)
        for triangles, objects, named, size, veto in (
                (1030, 1, False, 2.04, True), (1031, 1, False, 2.04, False),
                (970, 1, False, 2.05, False), (1000, 2, False, 2., False), (80, 2, True, 2., True)):
            scene.update(total_triangles=triangles, object_count=objects, has_reference_hull_object=named)
            scene['size'][0] = size
            (self.root/'scene_bounds.json').write_text(json.dumps(scene, allow_nan=False))
            report = self.run_cli(refs, refs, 'material', geometry=self.root, rulers=None if named else rulers)
            check = report['metric_check']
            self.assertEqual(report['reference_hull_veto'], veto)
            self.assertEqual(check['reference_hull_violation'], veto)
            self.assertEqual(report['score'], 45 if veto else baseline['score'])
            self.assertEqual('reference_hull_veto' in str(report['warnings']), veto)
            if not named:
                self.assertEqual(check['bottom_center_offset_m'], [0, .3, 0])
                self.assertEqual(check['actual_dimensions'], scene['size'])
                self.assertGreater(check['proportion_error_pct'], 45)
                self.assertIn('advisory', str(report['warnings']))

    def test_core_and_outside_evidence(self):
        with Image.open(self.flat) as im:
            ImageDraw.Draw(im).rectangle((28, 28, 227, 227), outline='red', width=2)
            rim = self.save(im, 'rim')
            ImageDraw.Draw(im).rectangle((28, 28, 227, 227), fill='red')
            changed = self.save(im, 'changed')
        for image, stable in ((rim, True), (changed, False)):
            result = self.run_cli({'front': self.flat}, {'front': image}, 'coloring')
            evidence = result['waiver_evidence']
            self.assertEqual(evidence['mean_sil_match_6px_pct'], 100.)
            self.assertEqual(evidence['interior_color_stable'], stable)
            self.assertEqual(evidence['minor_projection_mismatch'], stable)
            self.assertEqual(evidence['mean_core_delta_e'], result['metrics']['core_delta_e'])
            if stable:
                self.assertLess(evidence['mean_core_delta_e'], evidence['mean_delta_e'])
        report = self.run_cli({'front': self.thin}, {'front': self.flat}, rulers={})
        self.assertGreater(report['metric_check']['hull_outside_pct'], 40)
        self.assertIn('hull_outside_pct', str(report['warnings']))
        self.assertFalse(report['waiver_evidence']['minor_projection_mismatch'])

    def test_waiver_boundaries_and_trusted_only(self):
        metrics = dict(sil_match_3px_pct=91.5, sil_match_6px_pct=92.5, hd95_px=18.)
        rows = [dict(metrics=metrics, true_3d_structure_pct=value) for value in (75, 89)]
        self.assertTrue(_waiver_evidence('clay', rows, False)['minor_projection_mismatch'])
        self.assertFalse(_waiver_evidence('clay', rows, True)['minor_projection_mismatch'])
        for key, value in [('sil_match_3px_pct', 91.6), ('sil_match_6px_pct', 92.4), ('hd95_px', 18.1)]:
            changed = [dict(row, metrics={**metrics, key: value}) for row in rows]
            self.assertFalse(_waiver_evidence('clay', changed, False)['minor_projection_mismatch'])
        for a, b in [(74, 90), (75, 88)]:
            changed = [dict(metrics=metrics, true_3d_structure_pct=value) for value in (a, b)]
            self.assertFalse(_waiver_evidence('clay', changed, False)['minor_projection_mismatch'])
        for sil, core, expected in [(92, 10.5, True), (92, 10.51, False), (91.9, 10.5, False)]:
            rows = [dict(metrics=dict(sil_match_6px_pct=sil, core_delta_e=core))]
            self.assertEqual(_waiver_evidence('material', rows, False)['minor_projection_mismatch'], expected)
        report = diagnose({'front': self.flat}, {'front': self.flat}, 'clay', self.root,
                          view_gate={'views': {'front': {'geometry': 'advisory'}}}, rulers={})
        self.assertFalse(report['waiver_evidence']['minor_projection_mismatch'])
        self.assertIsNone(report['metric_check']['hull_outside_pct'])

    def test_depth_steps_bevels_and_flat_veto(self):
        image = Image.new('RGBA', (512, 512))
        draw = ImageDraw.Draw(image)
        draw.polygon([(42, 41), (469, 41), (471, 470), (40, 470)], fill='#999999')
        draw.rectangle((124, 130, 390, 370), fill='#585858')
        draw.rectangle((200, 190, 330, 290), fill='#bbbbbb')
        draw.rectangle((65, 205, 448, 240), fill='orange')
        ref = self.save(image, 'paint')
        ids = np.zeros((512, 512), np.int32)
        ids[41:471, 41:471] = 1
        normals = np.zeros((*ids.shape, 3), np.float32)
        normals[..., 2] = 1
        depth = np.full(ids.shape, 500., np.float32)
        for flat in (True, False):
            if not flat:
                for i, (y, x, b, r) in enumerate([(128, 122, 369, 389), (188, 198, 289, 329)], 2):
                    ids[y:b, x:r] = i
                    depth[y:b, x:r] -= 18
                    for k in range(9):
                        normals[y:b, x+k] = (-.6, 0, .8)
                        normals[y:b, r-k-1] = (.6, 0, .8)
                        depth[y:b, [x+k, r-k-1]] += (9-k)*.75
            np.savez(self.root/'front.npz', ids=ids, normals=normals, depth=depth)
            report = self.run_cli({'front': ref}, {'front': self.flat}, geometry=self.root)
            detail = report['details'][0]
            self.assertIn('legacy_strict_score', report, report['warnings'])
            self.assertEqual(detail['true_3d_metrics']['flat_extrusion_veto'], flat)
            self.assertEqual(report['score'], detail['clay_gate_pct'])
            evidence = report['waiver_evidence']
            self.assertEqual(evidence['mean_true_3d_structure_pct'], detail['true_3d_structure_pct'])
            self.assertEqual(evidence['min_true_3d_structure_pct'], detail['true_3d_structure_pct'])
            self.assertEqual(evidence['mean_geometry_fit_pct'], detail['geometry_fit_pct'])
            if flat:
                self.assertFalse(evidence['minor_projection_mismatch'])
                self.assertLessEqual(report['score'], 62)
                self.assertLess(detail['true_3d_structure_pct'], 35)
                self.assertIn('flat_extrusion_veto', str(report['warnings']))
            else:
                self.assertGreaterEqual(report['score'], 90, detail)

    def test_gate_excludes_rejected_and_prefers_aligned(self):
        gate = {'trusted_geometry_views': ['front'], 'views': {
            'front': {'geometry': 'trusted', 'aligned_path': self.detail},
            'bottom': {'geometry': 'rejected', 'reason': 'bottom_occlusion_inversion'}}}
        baseline = self.run_cli({'front': self.detail}, {'front': self.detail})
        report = self.run_cli({'front': self.thin, 'bottom': self.thin},
                              {'front': self.detail, 'bottom': self.flat}, gate=gate)
        self.assertEqual(report['score'], baseline['score'])
        self.assertEqual(report['waiver_evidence'], baseline['waiver_evidence'])
        self.assertEqual([d['view'] for d in report['details']], ['front'])
        rejected = report['advisory_details'][0]
        self.assertEqual(rejected['trust_status'], 'rejected')
        self.assertEqual(rejected['trust_reason'], 'bottom_occlusion_inversion')
        self.assertIn('bottom', str(report['warnings']))

    def test_coloring_uses_projection_trust_for_score_and_veto(self):
        def swatch(color):
            image = Image.new('RGBA', (256, 256))
            ImageDraw.Draw(image).rectangle((28, 28, 227, 227), fill=color)
            return self.save(image, color)

        red, green = swatch('red'), swatch('green')
        coverage = self.root / 'coverage.json'
        coverage.write_text(json.dumps(dict(valid_coverage_pct=100, unpainted_clay_pct=0)))
        gate = {'views': {
            'front': dict(geometry='trusted', projection='trusted', aligned_path=red),
            'top': dict(geometry='trusted', projection='rejected', aligned_path=green,
                        reason='top_oblique_perspective'),
            'left': dict(geometry='trusted', projection='advisory', aligned_path=green,
                         reason='uncertain')}}
        refs = dict(front=green, top=green, left=green)
        renders = dict.fromkeys(refs, red)
        before = Path(green).read_bytes()
        report = diagnose(refs, renders, 'coloring', self.root/'filtered', view_gate=gate,
                          coverage_json=coverage)
        self.assertEqual([d['view'] for d in report['details']], ['front'], report['warnings'])
        self.assertEqual(report['score'], 100, report['warnings'])
        self.assertFalse(report['coloring_veto'])
        self.assertEqual([(d['view'], d['trust_status'], d['trust_reason'])
                          for d in report['advisory_details']],
                         [('left', 'advisory', 'uncertain'), ('top', 'rejected', 'top_oblique_perspective')])
        self.assertEqual(refs['front'], green)
        self.assertEqual(Path(green).read_bytes(), before)
        for stage in ('clay', 'material'):
            other = diagnose(refs, renders, stage, self.root/stage, view_gate=gate)
            self.assertEqual({d['view'] for d in other['details']}, set(refs))
            self.assertFalse(other['advisory_details'])

        gate['views']['front']['projection'] = 'rejected'
        fallback = diagnose(refs, renders, 'coloring', self.root/'fallback', view_gate=gate,
                            coverage_json=coverage)
        self.assertEqual({d['view'] for d in fallback['details']}, set(refs))
        self.assertTrue(fallback['coloring_veto'])
        self.assertLess(fallback['score'], report['score'])

    def test_missing_detail_localized_independently_of_shape(self):
        refs = {'front': self.detail, 'back': self.detail, 'left': self.flat}
        report = self.run_cli(refs, {'front': self.flat, 'back': self.detail, 'left': self.thin})
        self.assertFalse(report['warnings'])
        by_view = {d['view']: d for d in report['details']}
        front = by_view['front']
        self.assertEqual(front['silhouette_iou_pct'], 100)
        self.assertIsNone(front['silhouette_bbox'])
        self.assertGreater(front['missing_edge_pct'], 95)
        x, y, right, bottom = front['worst_bbox']
        self.assertTrue(256 < x < 345 < right < 460 and 60 < y < 155 < bottom < 256)
        self.assertEqual(by_view['back']['missing_edge_pct'], 0)
        self.assertIsNone(by_view['back']['worst_bbox'])
        self.assertLess(by_view['left']['silhouette_iou_pct'], 60)
        self.assertIsNotNone(by_view['left']['silhouette_bbox'])
        self.assertIsNone(by_view['left']['worst_bbox'])

    def test_ranked_patches_and_board_match_normalized_defects(self):
        report = self.run_cli({'front': self.detail, 'back': self.flat, 'left': self.flat},
                              {'front': self.flat, 'back': self.detail, 'left': self.thin})
        hits = report['hotspots']
        self.assertEqual([h['rank'] for h in hits], list(range(1, len(hits)+1)))
        scores = [h['severity'] for h in hits]
        self.assertEqual(scores, sorted(scores, reverse=True))
        self.assertTrue(all(0 < s <= 100 for s in scores))
        by_kind = {(h['view'], h['kind']): h for h in hits}
        self.assertIn(('left', 'missing_geometry'), by_kind)
        for pair in [('front', 'missing_edge'), ('back', 'extra_edge')]:
            hit = by_kind[pair]
            x, y, r, b = hit['bbox']
            self.assertTrue(256 < x < 345 < r < 460 and 60 < y < 155 < b < 256)
            self.assertGreater(hit['metrics']['affected_px'], 100)
        self.assertNotEqual(report['board_path'], report['local_board_path'])
        with Image.open(report['local_board_path']) as board:
            self.assertEqual(board.format, 'PNG')
            w, height = board.size
            row = height // len(hits)
            i = by_kind['front', 'missing_edge']['rank'] - 1
            # A missing black circle is visible only in the reference close-up.
            ref = board.crop((w//4, i*row+48, w//2, (i+1)*row-16))
            render = board.crop((w//2, i*row+48, 3*w//4, (i+1)*row-16))
            self.assertLess(ref.getpixel((ref.width//2, ref.height//2))[0], 10)
            self.assertGreater(render.getpixel((ref.width//2, ref.height//2))[0], 100)

    def test_low_contrast_relief_without_canny_edges(self):
        with Image.open(self.flat) as image:
            ImageDraw.Draw(image).rectangle((75, 85, 115, 115), fill=(144, 144, 144))
            relief = self.save(image, 'relief')
        report = self.run_cli({'front': relief}, {'front': self.flat})
        detail = report['details'][0]
        self.assertEqual(detail['missing_edge_px'], 0)
        self.assertGreater(detail['local_metrics']['structure_mismatch_px'], 30)
        self.assertEqual(report['hotspots'][0]['kind'], 'structure_mismatch')
        self.assertGreaterEqual(report['hotspots'][0]['metrics']['mean_contrast_error'], 5)

    def test_isoluminant_patch_only_scored_as_color_outside_clay(self):
        with Image.open(self.flat) as image:
            ImageDraw.Draw(image).rectangle((155, 65, 170, 80), fill=(255, 88, 0))
            color = self.save(image, 'color')
            padded = Image.new('RGBA', (410, 400))
            padded.paste(image, (130, 25))
            shifted = self.save(padded, 'shifted')
        for stage in ('clay', 'coloring', 'material'):
            with self.subTest(stage=stage):
                report = self.run_cli({'front': color, 'back': color},
                                      {'front': self.flat, 'back': shifted}, stage)
                details = {d['view']: d['local_metrics'] for d in report['details']}
                self.assertEqual(details['back']['structure_mismatch_px'], 0)
                if stage == 'clay':
                    self.assertIsNone(details['front']['mean_delta_e'])
                    self.assertFalse(report['hotspots'])
                    continue
                self.assertEqual(details['back']['mean_delta_e'], 0)
                self.assertLess(details['front']['mean_delta_e'], 1)
                self.assertGreater(details['front']['color_mismatch_px'], 500)
                self.assertEqual(len(report['hotspots']), 1)
                hit = report['hotspots'][0]
                self.assertEqual((hit['view'], hit['kind']), ('front', 'color_mismatch'))
                self.assertGreater(hit['metrics']['mean_delta_e'], 50)
                x, y, r, b = hit['bbox']
                self.assertTrue(295 < x < 330 < r < 370 and 100 < y < 135 < b < 175)

    def test_stage_scores_and_independent_holdout(self):
        for stage, metric in [('clay', 'strict_overall_pct'), ('coloring', 'overall_pct'), ('material', 'overall_pct')]:
            with self.subTest(stage=stage):
                report = self.run_cli({'front': self.detail, 'iso': self.detail},
                                      {'front': self.detail, 'iso': self.thin}, stage, 'iso')
                self.assertFalse(report['warnings'])
                evidence = report['waiver_evidence']
                self.assertEqual(evidence['minor_projection_mismatch'], stage != 'clay')
                self.assertEqual(evidence['mean_sil_match_6px_pct'], report['metrics']['sil_match_6px_pct'])
                if stage == 'clay':
                    self.assertEqual(evidence['mean_sil_match_3px_pct'], 100)
                    self.assertEqual(evidence['max_hd95_px'], 0)
                    self.assertIsNone(evidence['mean_true_3d_structure_pct'])
                self.assertEqual([d['view'] for d in report['details']], ['front'])
                self.assertAlmostEqual(report['score'], report['details'][0]['metrics'][metric], delta=0.06)
                held = report['held_out']
                self.assertEqual(held['details'][0]['view'], 'iso')
                self.assertGreater(report['score'], held['score'])
                self.assertNotEqual(report['board_path'], held['board_path'])
                self.assertEqual(report['hotspots'], [])
                self.assertIsNone(report['local_board_path'])
                self.assertEqual({h['view'] for h in held['hotspots']}, {'iso'})
                self.assertEqual(Path(held['local_board_path']).parent, self.root / stage / 'held_out')
                self.assertTrue(Path(held['local_board_path']).is_file())

    def test_bad_inputs_do_not_block_other_views(self):
        bad = self.root / 'broken.png'
        bad.write_bytes(b'not a PNG')
        refs = {'front': self.flat, 'back': self.thin, 'top': str(bad), 'bottom': self.blank, 'right': self.flat}
        report = self.run_cli(refs, {k: v for k, v in refs.items() if k != 'right'}, held='iso')
        self.assertIsInstance(report['score'], (float, int))
        self.assertIsNone(report['held_out']['score'])
        self.assertEqual(len(report['details']), 2)
        for term in ('conflicting', 'top', 'bottom', 'right', 'iso'):
            self.assertIn(term, ' '.join(report['warnings']))

    def test_no_usable_pairs_and_conflicting_manifest(self):
        refs = '{"front":%s,"front":%s}' % (json.dumps(self.flat, allow_nan=False), json.dumps(self.detail, allow_nan=False))
        report = self.run_cli(refs, {'front': self.flat})
        self.assertIsNone(report['score'])
        self.assertFalse(report['waiver_evidence']['minor_projection_mismatch'])
        self.assertEqual(report['details'], [])
        self.assertEqual(report['hotspots'], [])
        self.assertIsNone(report['local_board_path'])
        self.assertIn('conflicting', ' '.join(report['warnings']))

    def test_horizontally_mirrored_side_view_emits_canonical_camera_warning(self):
        asym_ref = Image.new('RGBA', (256, 256))
        d_ref = ImageDraw.Draw(asym_ref)
        # Front nose protruding LEFT (<--) as in a `left` view, mistakenly registered under `right`
        d_ref.rectangle((110, 40, 210, 220), fill=(150, 150, 150, 255))
        d_ref.rectangle((36, 60, 110, 130), fill=(150, 150, 150, 255))
        ref_p = self.save(asym_ref, 'asym_ref_wrong_right')
        ren_p = self.save(asym_ref.transpose(Image.Transpose.FLIP_LEFT_RIGHT), 'asym_ren_canonical_right')
        report = self.run_cli({'right': ref_p}, {'right': ren_p}, stage='clay')
        self.assertTrue(
            any('horizontally mirrored' in w and 'RIGHT (-->)' in w for w in report['warnings']),
            f"Expected horizontal mirror warning, got: {report['warnings']}",
        )

    def test_rejected_view_never_reenters_hard_score_when_trusted_render_missing(self):
        from atomic_blender_mcp.agent_diagnostics import diagnose
        gate = {
            'schema_version': 1,
            'trusted_geometry_views': ['front'],
            'views': {
                'front': {'geometry': 'trusted', 'projection': 'trusted', 'aligned_path': self.detail},
                'bottom': {'geometry': 'rejected', 'projection': 'rejected', 'reason': 'bottom_occlusion_inversion', 'aligned_path': self.flat},
            },
        }
        # Only rejected 'bottom' has a render; trusted 'front' has no render -> score MUST be None, never 100 from bottom!
        rep = diagnose({'front': self.detail, 'bottom': self.flat}, {'bottom': self.flat}, 'clay', self.root / 'rej_only', view_gate=gate)
        self.assertIsNone(rep['score'])
        self.assertEqual(rep['details'], [])
        self.assertEqual([d['view'] for d in rep['advisory_details']], ['bottom'])


if __name__ == '__main__':
    unittest.main()
