"""Unit tests for MorphoGem Atomic Blender MCP 3-Stage Scorer & Generic Palette Extractor."""

from __future__ import annotations

import os
import sys
import tempfile
import unittest
from pathlib import Path

import cv2
import numpy as np
from PIL import Image

REPO_ROOT = str(Path(__file__).resolve().parent.parent)
if REPO_ROOT not in sys.path:
    sys.path.insert(0, REPO_ROOT)

from atomic_blender_mcp import (
    evaluate_model_stage,
    extract_part_color_palette,
    find_blender_executable,
)


def _draw_hard_surface_shield(
    size: int = 256,
    base_rgb=(90, 140, 210),
    accent_rgb=(218, 172, 68),
    missing_bottom: bool = False,
    add_fake_crease: bool = False,
) -> np.ndarray:
    """Synthesize a crisp shaded hard-surface shield RGBA image with bevel seams & specular gradient."""
    rgba = np.zeros((size, size, 4), dtype=np.uint8)
    y_end = int(size * (0.64 if missing_bottom else 0.84))
    x0, x1 = int(size * 0.22), int(size * 0.78)
    y0 = int(size * 0.14)

    pts = np.array(
        [
            [x0, y0 + 18],
            [size // 2, y0],
            [x1, y0 + 18],
            [x1, int(y0 + (y_end - y0) * 0.68)],
            [size // 2, y_end],
            [x0, int(y0 + (y_end - y0) * 0.68)],
        ],
        dtype=np.int32,
    )
    mask = np.zeros((size, size), dtype=np.uint8)
    cv2.fillPoly(mask, [pts], 255)

    # Smooth horizontal curvature gradient simulating studio lighting on curved armor
    xs = np.linspace(-1.0, 1.0, size, dtype=np.float32)[None, :]
    ys = np.linspace(-1.0, 1.0, size, dtype=np.float32)[:, None]
    shade = np.clip(0.86 + 0.24 * np.cos(xs * 1.4) - 0.10 * ys, 0.45, 1.15)
    for c in range(3):
        rgba[:, :, c] = np.clip(base_rgb[c] * shade, 0, 255).astype(np.uint8)
    rgba[:, :, 3] = mask

    # Center vertical bevel ridge & inner gold trim panel
    inner_pts = np.array(
        [
            [x0 + 18, y0 + 32],
            [size // 2, y0 + 18],
            [x1 - 18, y0 + 32],
            [x1 - 18, int(y0 + (y_end - y0) * 0.58)],
            [size // 2, y_end - 18],
            [x0 + 18, int(y0 + (y_end - y0) * 0.58)],
        ],
        dtype=np.int32,
    )
    cv2.polylines(rgba, [inner_pts], True, (*accent_rgb, 255), thickness=4)
    cv2.line(rgba, (size // 2, y0 + 18), (size // 2, y_end - 18), (240, 244, 250, 255), thickness=2)

    if add_fake_crease:
        # Inject harsh jagged low-poly origami stripes absent from reference
        for k in range(4):
            yk = y0 + 44 + k * 24
            cv2.line(rgba, (x0 + 12, yk), (x1 - 12, yk + 14), (20, 20, 24, 255), thickness=3)

    # Re-apply clean alpha mask
    rgba[:, :, 3] = mask
    return rgba


class TestBlenderScorerPipeline(unittest.TestCase):
    def test_clay_v2_structure_scoring_pass_vs_defect_boxes(self):
        with tempfile.TemporaryDirectory(prefix="mgem_clay_score_") as td:
            ref_p = os.path.join(td, "ref_front.png")
            good_p = os.path.join(td, "ren_good.png")
            bad_p = os.path.join(td, "ren_bad.png")

            ref_img = _draw_hard_surface_shield()
            # Slightly softened near-identical clay render
            good_img = ref_img.copy()
            good_img[:, :, :3] = cv2.GaussianBlur(good_img[:, :, :3], (3, 3), 0.4)
            bad_img = _draw_hard_surface_shield(missing_bottom=True, add_fake_crease=True)

            Image.fromarray(ref_img).save(ref_p)
            Image.fromarray(good_img).save(good_p)
            Image.fromarray(bad_img).save(bad_p)

            res_good = evaluate_model_stage(
                stage="clay",
                ref_view_paths={"front": ref_p},
                render_view_paths={"front": good_p},
                out_dir=os.path.join(td, "audit_good"),
                part_name="Shield",
                target_score=88.0,
                eval_size=256,
            )
            self.assertTrue(res_good["ok"])
            self.assertGreaterEqual(res_good["score"], 90.0)
            self.assertTrue(res_good["passed"])
            self.assertTrue(os.path.isfile(res_good["board_path"]))

            res_bad = evaluate_model_stage(
                stage="clay",
                ref_view_paths={"front": ref_p},
                render_view_paths={"front": bad_p},
                out_dir=os.path.join(td, "audit_bad"),
                part_name="Shield",
                target_score=88.0,
                eval_size=256,
            )
            self.assertTrue(res_bad["ok"])
            self.assertLess(res_bad["score"], 85.0)
            self.assertFalse(res_bad["passed"])
            self.assertTrue(len(res_bad["defects"]) >= 1, "Must flag RED silhouette defect boxes")
            self.assertTrue(len(res_bad["surface_defects"]) >= 1, "Must flag ORANGE extra-crease surface defects")
            self.assertTrue(os.path.isfile(res_bad["board_path"]))

    def test_coloring_and_material_5d_delta_e_scoring(self):
        with tempfile.TemporaryDirectory(prefix="mgem_5d_score_") as td:
            ref_p = os.path.join(td, "ref_front.png")
            match_p = os.path.join(td, "ren_match.png")
            wrong_col_p = os.path.join(td, "ren_wrong_col.png")

            Image.fromarray(_draw_hard_surface_shield(base_rgb=(60, 120, 210))).save(ref_p)
            Image.fromarray(_draw_hard_surface_shield(base_rgb=(64, 124, 206))).save(match_p)
            Image.fromarray(_draw_hard_surface_shield(base_rgb=(215, 55, 45), accent_rgb=(40, 210, 80))).save(wrong_col_p)

            res_col_ok = evaluate_model_stage(
                stage="coloring",
                ref_view_paths={"front": ref_p},
                render_view_paths={"front": match_p},
                out_dir=os.path.join(td, "col_ok"),
                part_name="Shield",
                target_score=86.0,
                eval_size=256,
            )
            self.assertTrue(res_col_ok["passed"])
            self.assertGreaterEqual(res_col_ok["score"], 92.0)

            res_col_bad = evaluate_model_stage(
                stage="coloring",
                ref_view_paths={"front": ref_p},
                render_view_paths={"front": wrong_col_p},
                out_dir=os.path.join(td, "col_bad"),
                part_name="Shield",
                target_score=86.0,
                eval_size=256,
            )
            self.assertFalse(res_col_bad["passed"])
            self.assertLess(res_col_bad["score"], 80.0)
            self.assertTrue(
                any(d.get("dominant_cause") == "COLOR_DELTA_E" for d in res_col_bad["defects"]),
                f"Expected COLOR_DELTA_E defect, got: {res_col_bad['defects']}",
            )

            res_mat_ok = evaluate_model_stage(
                stage="material",
                ref_view_paths={"front": ref_p},
                render_view_paths={"front": match_p},
                out_dir=os.path.join(td, "mat_ok"),
                part_name="Shield",
                target_score=88.0,
                eval_size=256,
            )
            self.assertTrue(res_mat_ok["passed"])
            self.assertTrue(os.path.isfile(res_mat_ok["board_path"]))

    def test_generic_palette_extraction_and_blender_discovery(self):
        with tempfile.TemporaryDirectory(prefix="mgem_pal_") as td:
            p1 = os.path.join(td, "v1.png")
            Image.fromarray(_draw_hard_surface_shield(base_rgb=(75, 130, 220), accent_rgb=(235, 185, 55))).save(p1)
            pal = extract_part_color_palette([p1], k=4)
            self.assertTrue(pal["ok"])
            self.assertGreaterEqual(len(pal["swatches"]), 2)
            # Dominant swatch should be bluish shield body
            dom = pal["swatches"][0]["srgb"]
            self.assertGreater(dom[2], dom[0])
            # Discovery function should never crash even if env is unset
            _ = find_blender_executable()


if __name__ == "__main__":
    unittest.main()
