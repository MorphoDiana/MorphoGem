#!/usr/bin/env python3
"""End-to-end self-verification test suite for MorphoGem align_views & 2.5D/Live2D pipeline.

Uses temporary directories and cleans up all temporary files automatically on exit.
Verifies:
  1. Upgraded `scripts/align_views.py`: white-edge decontamination (`decontaminate_white`),
     transparent RGB bleed, enclosed dark-outlined white pocket punching, preservation of
     light-bordered white areas (eye/cloth), pixel-locked vertical baseline (`topY`/`bottomY`),
     backward-compatible JSON schema, `--no-dehalo`, `--keep-pockets`, and pure-Pillow fallback.
  2. `scripts/live2d/doctor.py`: JSON environment report & capabilities.
  3. Full 2.5D Live2D pipeline end-to-end:
     synthetic pixel-locked master + variants + 3-view head turns + normal/depth maps
     -> `align_check.py` (pass & drift detection)
     -> `slice_layers.py --update-rig --preview`
     -> `build_morph.py` (TPS+DIS with landmarks, plus `--bbox auto` 3D-viewport mode & DIS fallback)
     -> `build_lighting.py` (strict `(128,128,255)` exterior normals & `0` exterior depth)
     -> `pack_cubism_psd.py` (non-empty PSD verified by `psd_tools` read-back + missing-dep error test)
     -> `audit_rig.py --strict --json` achieving 100/100 across all 11 checks!
  4. Skill template JSON structural validation.

Run:
  python scripts/live2d/test_live2d_pipeline.py
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

import cv2
import numpy as np
from PIL import Image
from psd_tools import PSDImage

LIVE2D_DIR = Path(__file__).resolve().parent
SCRIPTS_DIR = LIVE2D_DIR.parent
REPO_ROOT = SCRIPTS_DIR.parent

sys.path.insert(0, str(SCRIPTS_DIR))
sys.path.insert(0, str(LIVE2D_DIR))
import align_views  # noqa: E402
import build_morph  # noqa: E402
import k2d_imaging  # noqa: E402
import pack_cubism_psd  # noqa: E402


def _configure_stdio_utf8() -> None:
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8", errors="replace")
            except Exception:
                pass


def run_cli(script: Path, args: list[str], expect_ok: bool = True) -> tuple[int, str, str]:
    cmd = [sys.executable, str(script), *args]
    proc = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
    if expect_ok and proc.returncode != 0:
        raise AssertionError(
            f"CLI failed (rc={proc.returncode}): {' '.join(cmd)}\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
        )
    return proc.returncode, proc.stdout, proc.stderr


def _draw_test_view(size: tuple[int, int], scale: float, dy: int, with_pocket: bool = True) -> np.ndarray:
    """Create a white-bg test character view with AA dark edges, a dark-ringed pocket, and a light white patch."""
    w, h = size
    img = np.full((h, w, 3), 255, dtype=np.uint8)
    cx = w // 2
    cy = h // 2 + dy
    rw = int(round(110 * scale))
    rh = int(round(165 * scale))

    # Colored body ellipse with smooth anti-aliased dark outline
    cv2.ellipse(img, (cx, cy), (rw, rh), 0, 0, 360, (55, 110, 185), -1, lineType=cv2.LINE_AA)
    cv2.ellipse(img, (cx, cy), (rw, rh), 0, 0, 360, (28, 30, 42), max(4, int(round(6 * scale))), lineType=cv2.LINE_AA)

    # Enclosed pure-white background pocket surrounded by dark anti-aliased linework (must be punched)
    if with_pocket:
        px, py = cx - int(round(36 * scale)), cy + int(round(20 * scale))
        pr = max(12, int(round(22 * scale)))
        cv2.circle(img, (px, py), pr, (255, 255, 255), -1, lineType=cv2.LINE_AA)
        cv2.circle(img, (px, py), pr, (25, 25, 35), max(3, int(round(5 * scale))), lineType=cv2.LINE_AA)

    # Enclosed pure-white patch inside pale skin (like an eye/white cloth, NOT dark-ringed -> must NOT be punched)
    sx, sy = cx + int(round(36 * scale)), cy - int(round(35 * scale))
    sr = max(14, int(round(24 * scale)))
    cv2.circle(img, (sx, sy), sr + 10, (238, 212, 198), -1, lineType=cv2.LINE_AA)
    cv2.circle(img, (sx, sy), sr, (255, 255, 255), -1, lineType=cv2.LINE_AA)

    return img


def test_align_views() -> dict:
    print("[1/5] Testing upgraded scripts/align_views.py ...")
    with tempfile.TemporaryDirectory(prefix="mgem_test_align_") as td:
        tmp = Path(td)
        raw_dir = tmp / "raw"
        out_dehalo = tmp / "aligned_dehalo"
        out_no_dehalo = tmp / "aligned_no_dehalo"
        out_keep_pockets = tmp / "aligned_keep_pockets"
        raw_dir.mkdir(parents=True, exist_ok=True)

        # Create 4 views with intentionally different scales and vertical positions
        specs = {
            "front": ((600, 600), 1.0, -24),
            "left": ((600, 600), 0.82, 35),
            "right": ((600, 600), 0.90, -10),
            "back": ((600, 600), 1.08, 18),
        }
        paths = {}
        for k, (sz, sc, dy) in specs.items():
            p = raw_dir / f"raw_{k}.png"
            Image.fromarray(_draw_test_view(sz, sc, dy), mode="RGB").save(str(p), format="PNG")
            paths[k] = str(p)

        # Run default (dehalo ON, punch pockets ON)
        _, stdout, _ = run_cli(
            SCRIPTS_DIR / "align_views.py",
            [
                "--front", paths["front"],
                "--left", paths["left"],
                "--right", paths["right"],
                "--back", paths["back"],
                "--out-dir", str(out_dehalo),
                "--size", "512",
                "--prefix", "hero",
            ],
        )
        res = json.loads(stdout)
        assert res["ok"] is True, "align_views JSON ok != True"
        aligned = res["aligned"]
        assert set(aligned.keys()) == {"front", "left", "right", "back"}

        tops = [aligned[k]["topY"] for k in specs]
        bots = [aligned[k]["bottomY"] for k in specs]
        assert max(tops) - min(tops) <= 2, f"topY mismatch across views: {tops}"
        assert max(bots) - min(bots) <= 2, f"bottomY mismatch across views: {bots}"

        front_rgba = np.asarray(Image.open(aligned["front"]["path"]).convert("RGBA"), dtype=np.uint8)
        assert front_rgba.shape == (512, 512, 4)

        # Verify dark-ringed pocket was punched transparent inside the bounding box
        fx0, fy0, fx1, fy1 = aligned["front"]["bbox"]
        # Pocket sits in lower-left quadrant relative to bbox center
        bcx, bcy = (fx0 + fx1) // 2, (fy0 + fy1) // 2
        pocket_sample_x = bcx - int((fx1 - fx0) * 0.16)
        pocket_sample_y = bcy + int((fy1 - fy0) * 0.06)
        pocket_alpha = int(front_rgba[pocket_sample_y, pocket_sample_x, 3])
        assert pocket_alpha < 16, f"Expected dark-ringed pocket to be punched transparent, got alpha={pocket_alpha}"

        # Verify light-bordered white patch (upper-right) remained opaque
        safe_x = bcx + int((fx1 - fx0) * 0.16)
        safe_y = bcy - int((fy1 - fy0) * 0.10)
        safe_alpha = int(front_rgba[safe_y, safe_x, 3])
        assert safe_alpha >= 240, f"Light-bordered white region was wrongly punched! alpha={safe_alpha}"

        # Verify white-edge decontamination vs --no-dehalo
        run_cli(
            SCRIPTS_DIR / "align_views.py",
            [
                "--front", paths["front"],
                "--back", paths["back"],
                "--out-dir", str(out_no_dehalo),
                "--size", "512",
                "--prefix", "hero_raw",
                "--no-dehalo",
            ],
        )
        raw_front = np.asarray(Image.open(out_no_dehalo / "hero_raw-front.png").convert("RGBA"), dtype=np.uint8)

        edge_dehalo = (front_rgba[:, :, 3] > 10) & (front_rgba[:, :, 3] < 210)
        edge_raw = (raw_front[:, :, 3] > 10) & (raw_front[:, :, 3] < 210)
        bright_dehalo = float(np.all(front_rgba[:, :, :3][edge_dehalo] > 235, axis=1).mean()) if edge_dehalo.any() else 0.0
        bright_raw = float(np.all(raw_front[:, :, :3][edge_raw] > 235, axis=1).mean()) if edge_raw.any() else 0.0
        assert bright_dehalo < 0.08, f"De-halo bright edge ratio too high: {bright_dehalo:.3f}"

        # Verify transparent bleed (transparent pixels should carry nearest foreground color, not pure 0 or 255)
        corner_rgb = tuple(int(v) for v in front_rgba[0, 0, :3])
        assert front_rgba[0, 0, 3] == 0
        assert corner_rgb != (0, 0, 0) and corner_rgb != (255, 255, 255), f"Expected RGB bleed, got {corner_rgb}"

        # Verify --keep-pockets keeps the pocket opaque
        run_cli(
            SCRIPTS_DIR / "align_views.py",
            [
                "--front", paths["front"],
                "--back", paths["back"],
                "--out-dir", str(out_keep_pockets),
                "--size", "512",
                "--prefix", "hero_kp",
                "--keep-pockets",
            ],
        )
        kp_rgba = np.asarray(Image.open(out_keep_pockets / "hero_kp-front.png").convert("RGBA"), dtype=np.uint8)
        assert int(kp_rgba[pocket_sample_y, pocket_sample_x, 3]) >= 240, "--keep-pockets failed to retain pocket"

        # Verify pure-Pillow fallback directly
        pil_out = align_views._remove_white_background_pillow(Image.open(paths["front"]).convert("RGBA"), punch_pockets=True)
        assert pil_out.mode == "RGBA" and pil_out.getpixel((0, 0))[3] == 0

        print(
            f"  PASS align_views.py: topY={tops}, bottomY={bots}, "
            f"brightEdge(dehalo={bright_dehalo*100:.2f}% vs raw={bright_raw*100:.2f}%), "
            f"pocketAlpha={pocket_alpha}, safeWhiteAlpha={safe_alpha}, bleedRGB={corner_rgb}"
        )
        return {
            "topY": tops,
            "bottomY": bots,
            "brightEdgeDehaloPct": round(bright_dehalo * 100, 2),
            "brightEdgeRawPct": round(bright_raw * 100, 2),
        }


def test_doctor() -> dict:
    print("[2/5] Testing scripts/live2d/doctor.py ...")
    _, stdout, _ = run_cli(LIVE2D_DIR / "doctor.py", ["--json"])
    rep = json.loads(stdout)
    assert rep["ok"] is True, f"doctor not ok: {rep}"
    for mod in ("PIL", "numpy", "cv2", "psd_tools", "scipy"):
        assert rep["modules"][mod]["ok"] is True, f"module {mod} not ok"
    print(
        "  PASS doctor.py: "
        + ", ".join(f"{k}={v['version']}" for k, v in rep["modules"].items())
    )
    return rep["modules"]


def _render_synthetic_character(
    size: int = 512,
    *,
    show_iris: bool = True,
    show_eyes: bool = True,
    show_mouth: bool = True,
    show_bangs: bool = True,
    eyes_closed: bool = False,
    mouth_open: bool = False,
    head_shift_x: int = 0,
    include_body_cavity: bool = True,
    hair_back_only: bool = False,
) -> np.ndarray:
    """Render a crisp, pixel-locked synthetic character on pure white #FFFFFF."""
    img = np.full((size, size, 3), 255, dtype=np.uint8)

    # 1. Hair back (behind torso/face)
    cv2.ellipse(img, (256 + head_shift_x // 2, 182), (102, 108), 0, 0, 360, (54, 40, 92), -1, cv2.LINE_AA)
    cv2.ellipse(img, (256 + head_shift_x // 2, 182), (102, 108), 0, 0, 360, (24, 20, 42), 3, cv2.LINE_AA)
    if hair_back_only:
        return img

    # 2. Body torso (jacket)
    pts_torso = np.array([[182, 268], [330, 268], [352, 464], [160, 464]], dtype=np.int32)
    cv2.fillPoly(img, [pts_torso], (58, 106, 168), lineType=cv2.LINE_AA)
    cv2.polylines(img, [pts_torso], True, (26, 36, 56), 4, lineType=cv2.LINE_AA)

    # Optional enclosed white cavity inside body silhouette (e.g. ribbon/armpit gap) to verify cavity punching
    if include_body_cavity:
        cv2.circle(img, (206, 376), 14, (255, 255, 255), -1, lineType=cv2.LINE_AA)
        cv2.circle(img, (206, 376), 14, (26, 36, 56), 3, lineType=cv2.LINE_AA)

    # 3. Face base
    fx = 256 + head_shift_x
    cv2.ellipse(img, (fx, 186), (76, 84), 0, 0, 360, (244, 210, 188), -1, cv2.LINE_AA)
    cv2.ellipse(img, (fx, 186), (76, 84), 0, 0, 360, (48, 34, 32), 3, cv2.LINE_AA)

    # 4. Eyes (left = viewer right at fx+28, right = viewer left at fx-28)
    if show_eyes:
        for ex in (fx - 28, fx + 28):
            if eyes_closed:
                cv2.ellipse(img, (ex, 186), (18, 8), 0, 10, 170, (36, 28, 38), 3, cv2.LINE_AA)
            else:
                cv2.ellipse(img, (ex, 184), (18, 14), 0, 0, 360, (255, 255, 255), -1, cv2.LINE_AA)
                cv2.ellipse(img, (ex, 184), (18, 14), 0, 0, 360, (36, 28, 38), 2, cv2.LINE_AA)
                if show_iris:
                    cv2.circle(img, (ex, 184), 8, (42, 148, 138), -1, lineType=cv2.LINE_AA)
                    cv2.circle(img, (ex, 184), 4, (24, 34, 48), -1, lineType=cv2.LINE_AA)

    # 5. Mouth
    if show_mouth:
        if mouth_open:
            cv2.ellipse(img, (fx, 224), (14, 11), 0, 0, 360, (176, 66, 82), -1, cv2.LINE_AA)
            cv2.ellipse(img, (fx, 224), (14, 11), 0, 0, 360, (48, 26, 30), 2, cv2.LINE_AA)
        else:
            cv2.ellipse(img, (fx, 222), (14, 6), 0, 15, 165, (64, 34, 38), 3, cv2.LINE_AA)

    # 6. Hair front bangs (top of head, above eyes)
    if show_bangs:
        pts_bangs = np.array(
            [[fx - 76, 156], [fx - 54, 106], [fx, 96], [fx + 54, 106], [fx + 76, 156], [fx + 38, 142], [fx, 152], [fx - 38, 142]],
            dtype=np.int32,
        )
        cv2.fillPoly(img, [pts_bangs], (78, 56, 126), lineType=cv2.LINE_AA)
        cv2.polylines(img, [pts_bangs], True, (28, 22, 48), 3, lineType=cv2.LINE_AA)

    return img


def test_full_live2d_pipeline() -> dict:
    print("[3/5] Running full end-to-end 2.5D Live2D pipeline test ...")
    with tempfile.TemporaryDirectory(prefix="mgem_test_live2d_") as td:
        char_dir = Path(td) / "test-chibi-01"
        gen_dir = char_dir / "generated"
        mv_dir = char_dir / "multiview"
        gen_dir.mkdir(parents=True, exist_ok=True)
        mv_dir.mkdir(parents=True, exist_ok=True)

        # ---- Synthesize master, underlayers, variants, 3-view head turns, normal & depth ----
        base_img = _render_synthetic_character(512, show_iris=True, eyes_closed=False, mouth_open=False, include_body_cavity=False)
        hair_back_img = _render_synthetic_character(512, hair_back_only=True)
        face_clean_img = _render_synthetic_character(512, show_eyes=False, show_mouth=False, show_bangs=False, include_body_cavity=False)
        body_with_cavity = _render_synthetic_character(512, show_iris=True, eyes_closed=False, mouth_open=False, include_body_cavity=True)
        sclera_img = _render_synthetic_character(512, show_iris=False, eyes_closed=False, mouth_open=False, include_body_cavity=False)
        closed_img = _render_synthetic_character(512, show_iris=False, eyes_closed=True, mouth_open=False, include_body_cavity=False)
        mouth_open_img = _render_synthetic_character(512, show_iris=True, eyes_closed=False, mouth_open=True, include_body_cavity=False)

        # Shifted variant to confirm align_check rejects drift
        drifted_img = np.roll(closed_img, shift=5, axis=1)
        drifted_img[:, :5] = 255

        # 3-view head turns (front, left, right)
        view_left = _render_synthetic_character(512, head_shift_x=-10, include_body_cavity=False)
        view_right = _render_synthetic_character(512, head_shift_x=10, include_body_cavity=False)

        Image.fromarray(base_img).save(str(gen_dir / "base_neutral.png"), format="PNG")
        Image.fromarray(hair_back_img).save(str(gen_dir / "underlayer_hair_back.png"), format="PNG")
        Image.fromarray(face_clean_img).save(str(gen_dir / "underlayer_face_clean.png"), format="PNG")
        Image.fromarray(body_with_cavity).save(str(gen_dir / "body_with_cavity.png"), format="PNG")
        Image.fromarray(sclera_img).save(str(gen_dir / "underlayer_sclera.png"), format="PNG")
        Image.fromarray(closed_img).save(str(gen_dir / "variant_eyes_closed.png"), format="PNG")
        Image.fromarray(mouth_open_img).save(str(gen_dir / "viseme_a.png"), format="PNG")
        Image.fromarray(drifted_img).save(str(gen_dir / "variant_drifted.png"), format="PNG")
        Image.fromarray(view_left).save(str(gen_dir / "view_left.png"), format="PNG")
        Image.fromarray(view_right).save(str(gen_dir / "view_right.png"), format="PNG")

        # Synthetic normal map (sphere-like tangent normals) and Z-depth map
        yy, xx = np.mgrid[0:512, 0:512].astype(np.float32)
        nx = np.clip((xx - 256.0) / 160.0, -0.7, 0.7)
        ny = np.clip((256.0 - yy) / 200.0, -0.7, 0.7)
        nz = np.sqrt(np.clip(1.0 - nx * nx - ny * ny, 0.15, 1.0))
        raw_norm = np.clip(np.round((np.dstack([nx, ny, nz]) * 0.5 + 0.5) * 255.0), 0, 255).astype(np.uint8)
        raw_depth = np.clip(np.round((0.85 - np.hypot(xx - 256.0, yy - 240.0) / 360.0) * 255.0), 30, 240).astype(np.uint8)
        Image.fromarray(raw_norm, "RGB").save(str(gen_dir / "normal_raw.png"), format="PNG")
        Image.fromarray(raw_depth, "L").save(str(gen_dir / "depth_raw.png"), format="PNG")

        # ---- Step A: align_check.py ----
        regions = {
            "*": [],
            "underlayer_sclera": [[206, 166, 100, 36]],
            "variant_eyes_closed": [[206, 166, 100, 36]],
            "viseme_*": [[236, 208, 40, 32]],
            "variant_drifted": [[206, 166, 100, 36]],
        }
        regions_path = gen_dir / "regions.json"
        regions_path.write_text(json.dumps(regions, indent=2), encoding="utf-8")

        _, align_out, _ = run_cli(
            LIVE2D_DIR / "align_check.py",
            [
                "--base", str(gen_dir / "base_neutral.png"),
                str(gen_dir / "underlayer_sclera.png"),
                str(gen_dir / "variant_eyes_closed.png"),
                str(gen_dir / "viseme_a.png"),
                "--regions", str(regions_path),
                "--contact-sheet", str(gen_dir / "_contact_sheet.png"),
                "--out", str(gen_dir / "align_report.json"),
                "--quiet",
            ],
        )
        align_rep = json.loads(align_out)
        assert align_rep["allPass"] is True, f"align_check failed: {align_rep}"
        assert (gen_dir / "_contact_sheet.png").exists()
        assert (gen_dir / "align_report.json").exists()

        # Verify drifted variant fails cleanly with suggestedIntegerShift
        rc_drift, drift_out, _ = run_cli(
            LIVE2D_DIR / "align_check.py",
            [
                "--base", str(gen_dir / "base_neutral.png"),
                str(gen_dir / "variant_drifted.png"),
                "--regions", str(regions_path),
                "--quiet",
            ],
            expect_ok=False,
        )
        drift_rep = json.loads(drift_out)
        assert rc_drift == 1 and drift_rep["allPass"] is False
        assert drift_rep["results"][0]["suggestedIntegerShift"] is not None

        # ---- Step B: Write cut_plan.json & rig.json, run slice_layers.py ----
        cut_plan = {
            "bgThreshold": 244,
            "defaults": {"pad": 4, "decontaminate": True, "feather": 0.0},
            "sources": {
                "base": "generated/base_neutral.png",
                "hair_back_src": "generated/underlayer_hair_back.png",
                "face_clean": "generated/underlayer_face_clean.png",
                "body_cav": "generated/body_with_cavity.png",
                "sclera": "generated/underlayer_sclera.png",
                "eyes_closed": "generated/variant_eyes_closed.png",
                "mouth_open": "generated/viseme_a.png",
            },
            "layers": [
                {
                    "id": "hair_back",
                    "source": "hair_back_src",
                    "mask": {"type": "ellipse", "cx": 256, "cy": 182, "rx": 106, "ry": 112},
                },
                {
                    "id": "torso",
                    "source": "body_cav",
                    "mask": {"type": "rect", "x": 150, "y": 262, "w": 212, "h": 212},
                    "punchCavities": True,
                    "cavityMinArea": 64,
                },
                {
                    "id": "torso_clean",
                    "source": "base",
                    "mask": {"type": "rect", "x": 150, "y": 262, "w": 212, "h": 212},
                },
                {
                    "id": "face_base",
                    "source": "face_clean",
                    "mask": {"type": "ellipse", "cx": 256, "cy": 186, "rx": 80, "ry": 88},
                },
                {
                    "id": "eye_l_white",
                    "source": "sclera",
                    "mask": {"type": "ellipse", "cx": 284, "cy": 184, "rx": 20, "ry": 16},
                    "decontaminate": False,
                    "pad": 2,
                },
                {
                    "id": "eye_l_iris",
                    "source": "base",
                    "mask": {
                        "type": "diff",
                        "against": "sclera",
                        "threshold": 18,
                        "within": {"type": "ellipse", "cx": 284, "cy": 184, "rx": 18, "ry": 14},
                    },
                    "decontaminate": False,
                    "pad": 2,
                },
                {
                    "id": "eye_l_closed",
                    "source": "eyes_closed",
                    "mask": {"type": "rect", "x": 262, "y": 172, "w": 44, "h": 26},
                    "decontaminate": False,
                    "pad": 2,
                },
                {
                    "id": "eye_r_white",
                    "source": "sclera",
                    "mask": {"type": "ellipse", "cx": 228, "cy": 184, "rx": 20, "ry": 16},
                    "decontaminate": False,
                    "pad": 2,
                },
                {
                    "id": "eye_r_iris",
                    "source": "base",
                    "mask": {
                        "type": "diff",
                        "against": "sclera",
                        "threshold": 18,
                        "within": {"type": "ellipse", "cx": 228, "cy": 184, "rx": 18, "ry": 14},
                    },
                    "decontaminate": False,
                    "pad": 2,
                },
                {
                    "id": "eye_r_closed",
                    "source": "eyes_closed",
                    "mask": {"type": "rect", "x": 206, "y": 172, "w": 44, "h": 26},
                    "decontaminate": False,
                    "pad": 2,
                },
                {
                    "id": "mouth_closed",
                    "source": "base",
                    "mask": {"type": "rect", "x": 238, "y": 214, "w": 36, "h": 18},
                    "decontaminate": False,
                    "pad": 2,
                },
                {
                    "id": "mouth_open",
                    "source": "mouth_open",
                    "mask": {"type": "rect", "x": 238, "y": 208, "w": 36, "h": 30},
                    "decontaminate": False,
                    "pad": 2,
                },
                {
                    "id": "hair_front",
                    "source": "base",
                    "mask": {
                        "type": "polygon",
                        "points": [[176, 160], [200, 102], [256, 92], [312, 102], [336, 160], [294, 146], [256, 156], [218, 146]],
                    },
                },
            ],
        }
        plan_path = char_dir / "cut_plan.json"
        plan_path.write_text(json.dumps(cut_plan, indent=2), encoding="utf-8")

        dummy_bbox = {"x": 0, "y": 0, "width": 10, "height": 10}
        rig = {
            "version": "1.0",
            "characterId": "test-chibi-01",
            "name": "Test Chibi",
            "subtitle": "MorphoGem Automated Pipeline Verification",
            "canvas": {"width": 512, "height": 512},
            "bones": [
                {"id": "root", "name": "Root", "parentId": None, "pivot": {"x": 256, "y": 464}, "bindings": []},
                {
                    "id": "torso",
                    "name": "Torso",
                    "parentId": "root",
                    "pivot": {"x": 256, "y": 360},
                    "bindings": [
                        {"param": "ParamBodyAngleX", "property": "tx", "inputRange": [-10, 10], "outputRange": [-6, 6]}
                    ],
                },
                {
                    "id": "head",
                    "name": "Head",
                    "parentId": "torso",
                    "pivot": {"x": 256, "y": 265},
                    "bindings": [
                        {"param": "ParamAngleX", "property": "perspectiveX", "inputRange": [-30, 30], "outputRange": [-0.6, 0.6]},
                        {"param": "ParamAngleY", "property": "perspectiveY", "inputRange": [-30, 30], "outputRange": [-0.5, 0.5]},
                        {"param": "ParamAngleZ", "property": "rotation", "inputRange": [-30, 30], "outputRange": [-10, 10]},
                    ],
                },
            ],
            "layers": [
                {"id": "hair_back", "cubismId": "ArtMeshHairBack", "name": "Hair Back", "group": "Hair_Back", "src": "layers/hair_back.png",
                 "zIndex": 10, "depth": -0.6, "bbox": dummy_bbox, "pivot": {"x": 256, "y": 182}, "boneId": "head", "meshGrid": [8, 10], "defaultVisible": True,
                 "bindings": [{"param": "ParamHairBack", "property": "swayBottom", "inputRange": [-1, 1], "outputRange": [-0.08, 0.08]}]},
                {"id": "torso_clean", "cubismId": "ArtMeshTorso", "name": "Torso", "group": "Body", "src": "layers/torso_clean.png",
                 "zIndex": 20, "depth": 0.0, "bbox": dummy_bbox, "pivot": {"x": 256, "y": 360}, "boneId": "torso", "meshGrid": [10, 12], "defaultVisible": True,
                 "bindings": [{"param": "ParamBreath", "property": "breatheExpand", "inputRange": [0, 1], "outputRange": [0, 1]}]},
                {"id": "face_base", "cubismId": "ArtMeshFace", "name": "Face", "group": "Face", "src": "layers/face_base.png",
                 "zIndex": 30, "depth": 0.3, "bbox": dummy_bbox, "pivot": {"x": 256, "y": 186}, "boneId": "head", "meshGrid": [12, 14], "defaultVisible": True, "bindings": []},
                {"id": "eye_l_white", "cubismId": "ArtMeshEyeLWhite", "name": "Eye L White", "group": "Eyes_L", "src": "layers/eye_l_white.png",
                 "zIndex": 40, "depth": 0.45, "bbox": dummy_bbox, "pivot": {"x": 284, "y": 184}, "boneId": "head", "meshGrid": [6, 4], "defaultVisible": True,
                 "bindings": [{"param": "ParamEyeLOpen", "property": "squashY", "inputRange": [0, 1], "outputRange": [0.9, 0]}]},
                {"id": "eye_l_iris", "cubismId": "ArtMeshEyeLIris", "name": "Eye L Iris", "group": "Eyes_L", "src": "layers/eye_l_iris.png",
                 "zIndex": 50, "depth": 0.48, "bbox": dummy_bbox, "pivot": {"x": 284, "y": 184}, "boneId": "head", "clipTo": "eye_l_white", "meshGrid": [4, 4], "defaultVisible": True,
                 "bindings": [{"param": "ParamEyeBallX", "property": "tx", "inputRange": [-1, 1], "outputRange": [-6, 6]}]},
                {"id": "eye_l_closed", "cubismId": "ArtMeshEyeLClosed", "name": "Eye L Closed", "group": "Eyes_L", "src": "layers/eye_l_closed.png",
                 "zIndex": 60, "depth": 0.5, "bbox": dummy_bbox, "pivot": {"x": 284, "y": 186}, "boneId": "head", "meshGrid": [6, 3], "defaultVisible": True,
                 "bindings": [{"param": "ParamEyeLOpen", "property": "opacity", "inputRange": [0, 0.15], "outputRange": [1, 0]}]},
                {"id": "eye_r_white", "cubismId": "ArtMeshEyeRWhite", "name": "Eye R White", "group": "Eyes_R", "src": "layers/eye_r_white.png",
                 "zIndex": 40, "depth": 0.45, "bbox": dummy_bbox, "pivot": {"x": 228, "y": 184}, "boneId": "head", "meshGrid": [6, 4], "defaultVisible": True,
                 "bindings": [{"param": "ParamEyeROpen", "property": "squashY", "inputRange": [0, 1], "outputRange": [0.9, 0]}]},
                {"id": "eye_r_iris", "cubismId": "ArtMeshEyeRIris", "name": "Eye R Iris", "group": "Eyes_R", "src": "layers/eye_r_iris.png",
                 "zIndex": 50, "depth": 0.48, "bbox": dummy_bbox, "pivot": {"x": 228, "y": 184}, "boneId": "head", "clipTo": "eye_r_white", "meshGrid": [4, 4], "defaultVisible": True,
                 "bindings": [{"param": "ParamEyeBallX", "property": "tx", "inputRange": [-1, 1], "outputRange": [-6, 6]}]},
                {"id": "eye_r_closed", "cubismId": "ArtMeshEyeRClosed", "name": "Eye R Closed", "group": "Eyes_R", "src": "layers/eye_r_closed.png",
                 "zIndex": 60, "depth": 0.5, "bbox": dummy_bbox, "pivot": {"x": 228, "y": 186}, "boneId": "head", "meshGrid": [6, 3], "defaultVisible": True,
                 "bindings": [{"param": "ParamEyeROpen", "property": "opacity", "inputRange": [0, 0.15], "outputRange": [1, 0]}]},
                {"id": "mouth_closed", "cubismId": "ArtMeshMouthClosed", "name": "Mouth Closed", "group": "Mouth", "src": "layers/mouth_closed.png",
                 "zIndex": 70, "depth": 0.55, "bbox": dummy_bbox, "pivot": {"x": 256, "y": 222}, "boneId": "head", "meshGrid": [6, 3], "defaultVisible": True,
                 "bindings": [{"param": "ParamMouthOpenY", "property": "opacity", "inputRange": [0, 0.25], "outputRange": [1, 0]}]},
                {"id": "mouth_open", "cubismId": "ArtMeshMouthOpen", "name": "Mouth Open", "group": "Mouth", "src": "layers/mouth_open.png",
                 "zIndex": 71, "depth": 0.55, "bbox": dummy_bbox, "pivot": {"x": 256, "y": 224}, "boneId": "head", "meshGrid": [6, 4], "defaultVisible": True,
                 "bindings": [{"param": "ParamMouthOpenY", "property": "opacity", "inputRange": [0, 0.25], "outputRange": [0, 1]}]},
                {"id": "hair_front", "cubismId": "ArtMeshHairFront", "name": "Hair Front", "group": "Hair_Front", "src": "layers/hair_front.png",
                 "zIndex": 80, "depth": 0.8, "bbox": dummy_bbox, "pivot": {"x": 256, "y": 124}, "boneId": "head", "meshGrid": [8, 8], "defaultVisible": True,
                 "bindings": [{"param": "ParamHairFront", "property": "swayBottom", "inputRange": [-1, 1], "outputRange": [-0.1, 0.1]}]},
            ],
            "parameters": [
                {"id": "ParamAngleX", "name": "Head Turn X", "group": "Head", "min": -30, "max": 30, "default": 0},
                {"id": "ParamAngleY", "name": "Head Turn Y", "group": "Head", "min": -30, "max": 30, "default": 0},
                {"id": "ParamAngleZ", "name": "Head Tilt", "group": "Head", "min": -30, "max": 30, "default": 0},
                {"id": "ParamEyeLOpen", "name": "Eye L Open", "group": "Eyes", "min": 0, "max": 1, "default": 1, "step": 0.01},
                {"id": "ParamEyeROpen", "name": "Eye R Open", "group": "Eyes", "min": 0, "max": 1, "default": 1, "step": 0.01},
                {"id": "ParamEyeBallX", "name": "Gaze X", "group": "Eyes", "min": -1, "max": 1, "default": 0, "step": 0.01},
                {"id": "ParamMouthOpenY", "name": "Mouth Open", "group": "Mouth", "min": 0, "max": 1, "default": 0, "step": 0.01},
                {"id": "ParamBodyAngleX", "name": "Body Turn X", "group": "Body", "min": -10, "max": 10, "default": 0},
                {"id": "ParamBreath", "name": "Breath", "group": "Body", "min": 0, "max": 1, "default": 0, "step": 0.01},
                {"id": "ParamHairFront", "name": "Hair Front Sway", "group": "Physics", "min": -1, "max": 1, "default": 0, "step": 0.01},
                {"id": "ParamHairBack", "name": "Hair Back Sway", "group": "Physics", "min": -1, "max": 1, "default": 0, "step": 0.01},
            ],
            "parameterGroups": ["Head", "Eyes", "Mouth", "Body", "Physics"],
            "physics": [
                {"id": "hair_front", "name": "Hair Front", "inputParams": [{"param": "ParamAngleX", "weight": 0.8}],
                 "outputParam": "ParamHairFront", "stiffness": 110, "damping": 12, "scale": 0.04, "min": -1, "max": 1},
                {"id": "hair_back", "name": "Hair Back", "inputParams": [{"param": "ParamAngleX", "weight": 0.6}],
                 "outputParam": "ParamHairBack", "stiffness": 70, "damping": 9, "scale": 0.05, "min": -1, "max": 1},
            ],
            "expressions": [
                {"id": "happy", "name": "Happy", "hotkey": "1", "params": {"ParamEyeLOpen": 0.5, "ParamEyeROpen": 0.5, "ParamMouthOpenY": 0.4}}
            ],
            "motions": [
                {
                    "id": "idle_breath",
                    "name": "Idle Breath",
                    "duration": 3.0,
                    "loop": True,
                    "category": "idle",
                    "keyframes": [
                        {"time": 0.0, "params": {"ParamBreath": 0.0, "ParamAngleZ": 0.0}, "easing": "easeInOut"},
                        {"time": 1.5, "params": {"ParamBreath": 1.0, "ParamAngleZ": 1.5}, "easing": "easeInOut"},
                        {"time": 3.0, "params": {"ParamBreath": 0.0, "ParamAngleZ": 0.0}},
                    ],
                }
            ],
            "quickActionIds": ["idle_breath", "happy"],
        }
        (char_dir / "rig.json").write_text(json.dumps(rig, indent=2), encoding="utf-8")

        _, slice_out, _ = run_cli(
            LIVE2D_DIR / "slice_layers.py",
            ["--character-dir", str(char_dir), "--plan", str(plan_path), "--update-rig", "--preview"],
        )
        slice_rep = json.loads(slice_out)
        assert slice_rep["ok"] is True, f"slice_layers failed: {slice_rep}"
        torso_entry = next(r for r in slice_rep["layers"] if r["id"] == "torso")
        assert torso_entry["cavitiesPunched"] >= 1, "Expected punchCavities to remove body cavity"
        assert len(slice_rep["rigUpdated"]) == len(rig["layers"])
        assert (char_dir / "export" / "_slice_preview.png").exists()

        # ---- Step C: build_morph.py (TPS+DIS with landmarks + auto bbox & DIS fallback check) ----
        # Head region bbox: x=144, y=72, w=224, h=220
        landmarks = {
            "front": [[84, 112], [140, 112], [112, 150], [112, 30], [112, 198]],
            "left": [[74, 112], [130, 112], [102, 150], [102, 30], [102, 198]],
            "right": [[94, 112], [150, 112], [122, 150], [122, 30], [122, 198]],
        }
        lm_path = mv_dir / "landmarks.json"
        lm_path.write_text(json.dumps(landmarks, indent=2), encoding="utf-8")

        _, morph_out, _ = run_cli(
            LIVE2D_DIR / "build_morph.py",
            [
                "--character-dir", str(char_dir),
                "--bbox", "144,72,224,220",
                "--views", "front=generated/base_neutral.png,left=generated/view_left.png,right=generated/view_right.png",
                "--landmarks", str(lm_path),
                "--grid", "12x14",
                "--bone", "head",
                "--baked", "face_base,hair_front",
                "--overlay", "eye_l_white,eye_l_iris,eye_r_white,eye_r_iris,mouth_closed",
                "--update-rig",
            ],
        )
        morph_rep = json.loads(morph_out)
        assert morph_rep["ok"] is True and morph_rep["scipyAvailable"] is True
        assert morph_rep["views"]["left"]["flowMethod"] == "tps+dis"
        hm = json.loads((mv_dir / "head_morph.json").read_text(encoding="utf-8"))
        expected_len = (12 + 1) * (14 + 1) * 2
        assert len(hm["views"]["left"]["fwdFlow"]) == expected_len
        assert len(hm["views"]["right"]["revFlow"]) == expected_len

        # Also test --bbox auto + individual --front/--left/--right flags (3D viewport render style) + DIS fallback
        _, morph_auto_out, _ = run_cli(
            LIVE2D_DIR / "build_morph.py",
            [
                "--character-dir", str(char_dir),
                "--bbox", "auto",
                "--front", str(gen_dir / "base_neutral.png"),
                "--left", str(gen_dir / "view_left.png"),
                "--right", str(gen_dir / "view_right.png"),
                "--grid", "8x8",
                "--prefix", "viewport_auto",
                "--no-verify-sheet",
            ],
        )
        morph_auto_rep = json.loads(morph_auto_out)
        assert morph_auto_rep["ok"] is True and morph_auto_rep["views"]["left"]["flowMethod"] == "dis"

        # Test graceful DIS fallback when allow_scipy=False
        dummy_a = np.zeros((64, 64, 4), dtype=np.uint8)
        dummy_a[16:48, 16:48] = (120, 80, 180, 255)
        dummy_b = np.roll(dummy_a, 3, axis=1)
        flow_fb, method_fb = build_morph.compute_flow(
            dummy_a, dummy_b, [[32, 32], [24, 24], [40, 40]], [[35, 32], [27, 24], [43, 40]],
            max_flow=20.0, residual_clamp=5.0, allow_scipy=False,
        )
        assert method_fb == "dis_fallback" and flow_fb.shape == (64, 64, 2)

        # ---- Step D: build_lighting.py ----
        _, light_out, _ = run_cli(
            LIVE2D_DIR / "build_lighting.py",
            [
                "--character-dir", str(char_dir),
                "--normal", "generated/normal_raw.png",
                "--depth", "generated/depth_raw.png",
                "--focus-box", "180,110,150,150",
                "--update-rig",
            ],
        )
        light_rep = json.loads(light_out)
        assert light_rep["ok"] is True
        norm_arr = np.asarray(Image.open(char_dir / "lighting" / "normal_map.png").convert("RGB"), dtype=np.uint8)
        depth_arr = np.asarray(Image.open(char_dir / "lighting" / "depth_base.png").convert("L"), dtype=np.uint8)
        # Exterior corners must strictly be (128,128,255) for normal map and 0 for depth map
        assert tuple(int(v) for v in norm_arr[0, 0]) == (128, 128, 255), f"Exterior normal != (128,128,255): {norm_arr[0, 0]}"
        assert int(depth_arr[0, 0]) == 0, f"Exterior depth != 0: {depth_arr[0, 0]}"
        assert int(depth_arr[186, 256]) > 120, f"Center face depth too dark: {depth_arr[186, 256]}"

        # ---- Step E: pack_cubism_psd.py ----
        _, psd_out, _ = run_cli(LIVE2D_DIR / "pack_cubism_psd.py", ["--character-dir", str(char_dir)])
        psd_rep = json.loads(psd_out)
        assert psd_rep["verified"] is True and psd_rep["fileSizeBytes"] > 0
        psd_file = char_dir / psd_rep["path"]
        assert psd_file.exists() and psd_file.stat().st_size > 0
        # Read back directly with psd_tools to verify Cubism group & layer integrity
        reopened = PSDImage.open(str(psd_file))
        assert reopened.width == 512 and reopened.height == 512
        pixel_layers = [l for l in reopened.descendants() if not l.is_group()]
        assert len(pixel_layers) == len(rig["layers"])
        assert "ArtMeshFace" in {l.name for l in pixel_layers}

        # Verify graceful error when psd-tools is unavailable
        orig_has = pack_cubism_psd._HAS_PSD_TOOLS
        try:
            pack_cubism_psd._HAS_PSD_TOOLS = False
            try:
                pack_cubism_psd.pack(char_dir)
                raise AssertionError("Expected MissingDependencyError when _HAS_PSD_TOOLS=False")
            except pack_cubism_psd.MissingDependencyError:
                pass
        finally:
            pack_cubism_psd._HAS_PSD_TOOLS = orig_has

        # ---- Step F: audit_rig.py --strict --json (target 100/100!) ----
        _, audit_out, audit_err = run_cli(
            LIVE2D_DIR / "audit_rig.py",
            ["--character-dir", str(char_dir), "--strict", "--json"],
        )
        assert audit_err.strip() == "", f"Expected clean stderr with --json, got: {audit_err!r}"
        manifest = json.loads(audit_out)
        score = manifest["cubismAudit"]["score"]
        checks = manifest["cubismAudit"]["checks"]
        assert len(checks) == 11, f"Expected 11 audit checks, got {len(checks)}"
        assert score == 100, f"Expected 100/100 audit score, got {score}:\n{json.dumps(checks, indent=2)}"
        assert manifest["audit"]["score"] == 100
        assert (char_dir / "manifest.json").exists()

        print(f"  PASS full 2.5D pipeline: audit={score}/100 ({len(checks)}/11 checks PASS), PSD={psd_rep['fileSizeBytes']} bytes ({psd_rep['layerCount']} layers / {psd_rep['groupCount']} groups)")
        return {
            "score": score,
            "checksPassed": sum(1 for c in checks if c["passed"]),
            "checksTotal": len(checks),
            "psdBytes": psd_rep["fileSizeBytes"],
            "psdLayers": psd_rep["layerCount"],
            "psdGroups": psd_rep["groupCount"],
        }


def test_whitebox_imaging_and_psd2live() -> dict:
    print("[4/5] Testing k2d_imaging upgrades, slice_layers new fields & PSD2Live export ...")

    # ---- 1. detect_fake_checkerboard ----
    h, w = 256, 256
    tile = 16
    yy, xx = np.mgrid[0:h, 0:w]
    checker_mask = ((xx // tile) + (yy // tile)) % 2 == 0
    fake_rgb = np.repeat(np.where(checker_mask[:, :, None], 255, 204).astype(np.uint8), 3, axis=2)
    cv2.circle(fake_rgb, (128, 128), 54, (75, 110, 190), -1, lineType=cv2.LINE_AA)
    res_fake_rgb = k2d_imaging.detect_fake_checkerboard(fake_rgb)
    assert res_fake_rgb["detected"] is True, f"Failed to detect fake RGB checkerboard: {res_fake_rgb}"

    fake_rgba_opaque = np.dstack([fake_rgb, np.full((h, w), 255, dtype=np.uint8)])
    res_fake_rgba = k2d_imaging.detect_fake_checkerboard(fake_rgba_opaque)
    assert res_fake_rgba["detected"] is True, f"Failed to detect fake opaque RGBA checkerboard: {res_fake_rgba}"

    real_rgba = np.zeros((h, w, 4), dtype=np.uint8)
    cv2.circle(real_rgba, (128, 128), 54, (75, 110, 190, 255), -1, lineType=cv2.LINE_AA)
    res_real_rgba = k2d_imaging.detect_fake_checkerboard(real_rgba)
    assert res_real_rgba["detected"] is False and res_real_rgba["hasRealAlpha"] is True, (
        f"False positive on real RGBA: {res_real_rgba}"
    )

    pure_white_rgb = np.full((h, w, 3), 255, dtype=np.uint8)
    cv2.circle(pure_white_rgb, (128, 128), 54, (75, 110, 190), -1, lineType=cv2.LINE_AA)
    res_white = k2d_imaging.detect_fake_checkerboard(pure_white_rgb)
    assert res_white["detected"] is False, f"False positive on pure white bg: {res_white}"

    grad_val = np.linspace(180, 255, w, dtype=np.uint8)[None, :]
    grad_rgb = np.repeat(np.repeat(grad_val, h, axis=0)[:, :, None], 3, axis=2)
    res_grad = k2d_imaging.detect_fake_checkerboard(grad_rgb)
    assert res_grad["detected"] is False, f"False positive on smooth gradient: {res_grad}"

    # ---- 2. purify_sclera ----
    sclera = np.zeros((128, 160, 4), dtype=np.uint8)
    cv2.ellipse(sclera, (80, 64), (48, 30), 0, 0, 360, (248, 248, 250, 255), -1, lineType=cv2.LINE_AA)
    # Contaminate interior with vivid blue iris rim + dark pupil smudge
    cv2.circle(sclera, (80, 64), 16, (40, 155, 225, 255), -1, lineType=cv2.LINE_AA)
    cv2.circle(sclera, (80, 64), 7, (22, 26, 36, 255), -1, lineType=cv2.LINE_AA)
    purified = k2d_imaging.purify_sclera(sclera)
    interior = purified[:, :, 3] >= 240
    p_rgb = purified[:, :, :3].astype(np.float32)
    p_chroma = p_rgb.max(axis=2) - p_rgb.min(axis=2)
    p_luma = 0.299 * p_rgb[:, :, 0] + 0.587 * p_rgb[:, :, 1] + 0.114 * p_rgb[:, :, 2]
    assert float(p_chroma[interior].max()) <= 16.0, f"Residual sclera chroma too high: {p_chroma[interior].max()}"
    assert float(p_luma[interior].min()) >= 192.0, f"Residual sclera luma too low: {p_luma[interior].min()}"
    # Verify top cool / bottom warm micro-gradient inside cleaned zone
    top_cool_diff = float(p_rgb[46, 80, 2] - p_rgb[46, 80, 0])
    bot_cool_diff = float(p_rgb[82, 80, 2] - p_rgb[82, 80, 0])
    assert top_cool_diff > bot_cool_diff, f"Expected top cooler than bottom: top={top_cool_diff}, bot={bot_cool_diff}"
    # Verify transparent corner received RGB bleed (not pure black)
    assert tuple(int(v) for v in purified[0, 0, :3]) != (0, 0, 0), "Expected transparent RGB bleed on purified sclera"

    # ---- 3. split_left_right ----
    # 3a. Disconnected symmetric pair
    pair_rgba = np.zeros((256, 256, 4), dtype=np.uint8)
    cv2.circle(pair_rgba, (84, 128), 26, (210, 80, 90, 255), -1, lineType=cv2.LINE_AA)   # viewer-left = R
    cv2.circle(pair_rgba, (172, 128), 26, (80, 140, 220, 255), -1, lineType=cv2.LINE_AA) # viewer-right = L
    out_r, out_l = k2d_imaging.split_left_right(pair_rgba, center_x=128)
    assert int(out_r[:, 128:, 3].max()) == 0 and int(out_r[128, 84, 3]) == 255
    assert int(out_l[:, :128, 3].max()) == 0 and int(out_l[128, 172, 3]) == 255

    # 3b. Connected component straddling center_x -> smooth 2px feathered cut
    bridge_rgba = np.zeros((128, 256, 4), dtype=np.uint8)
    cv2.rectangle(bridge_rgba, (60, 40), (196, 88), (120, 95, 175, 255), -1)
    br_r, br_l = k2d_imaging.split_left_right(bridge_rgba, center_x=128)
    assert int(br_r[64, 90, 3]) == 255 and int(br_r[64, 160, 3]) == 0
    assert int(br_l[64, 160, 3]) == 255 and int(br_l[64, 90, 3]) == 0
    seam_sum = int(br_r[64, 128, 3]) + int(br_l[64, 128, 3])
    assert 250 <= seam_sum <= 256, f"Expected seamless alpha sum at split seam, got {seam_sum}"
    assert 0 < int(br_r[64, 128, 3]) < 255, f"Expected feathered anti-aliased alpha at seam, got {br_r[64, 128, 3]}"

    # ---- 4. extract_diff_patch (external ECC alignment + soft elliptical ROI) ----
    base_e = np.full((256, 256, 3), 255, dtype=np.uint8)
    cv2.ellipse(base_e, (128, 128), (82, 96), 0, 0, 360, (242, 210, 190), -1, lineType=cv2.LINE_AA)
    cv2.ellipse(base_e, (128, 128), (82, 96), 0, 0, 360, (30, 28, 46), 4, lineType=cv2.LINE_AA)
    cv2.rectangle(base_e, (56, 18), (200, 82), (76, 52, 132), -1)  # hair outside ROI
    edited_true = base_e.copy()
    cv2.ellipse(edited_true, (128, 168), (16, 10), 0, 0, 360, (192, 52, 74), -1, lineType=cv2.LINE_AA)
    shift_m = np.array([[1.0, 0.0, 4.0], [0.0, 1.0, -3.0]], dtype=np.float32)
    edited_shifted = cv2.warpAffine(edited_true, shift_m, (256, 256), borderMode=cv2.BORDER_REPLICATE)

    diff_patch = k2d_imaging.extract_diff_patch(
        base_e, edited_shifted, [92, 144, 164, 192], d_low=14.0, d_high=38.0, align_first=True
    )
    dys, dxs = np.where(diff_patch[:, :, 3] >= 128)
    assert len(dxs) > 100, "ECC diff patch extracted too few pixels"
    assert abs(float(dxs.mean()) - 128.0) < 0.75 and abs(float(dys.mean()) - 168.0) < 0.75, (
        f"ECC alignment failed to cancel drift: centroid=({dxs.mean():.2f}, {dys.mean():.2f})"
    )
    assert int(diff_patch[:140, :, 3].max()) == 0, "Hair/exterior leaked into diff patch outside ROI"

    # ---- 5. slice_layers new fields + pack_cubism_psd --preset psd2live + export_psd2live --psd-only ----
    with tempfile.TemporaryDirectory(prefix="mgem_test_wb_") as td:
        cdir = Path(td) / "wb-char"
        gdir = cdir / "generated"
        gdir.mkdir(parents=True, exist_ok=True)

        Image.fromarray(base_e, "RGB").save(str(gdir / "base.png"), format="PNG")
        Image.fromarray(edited_shifted, "RGB").save(str(gdir / "mouth_open_shifted.png"), format="PNG")
        Image.fromarray(pair_rgba, "RGBA").save(str(gdir / "arms_pair.png"), format="PNG")
        # Full-canvas dirty sclera pair (two symmetric eyes with iris stain)
        sclera_pair = np.zeros((256, 256, 4), dtype=np.uint8)
        for ex in (96, 160):
            cv2.ellipse(sclera_pair, (ex, 120), (20, 14), 0, 0, 360, (248, 248, 250, 255), -1, lineType=cv2.LINE_AA)
            cv2.circle(sclera_pair, (ex, 120), 7, (35, 165, 220, 255), -1, lineType=cv2.LINE_AA)
        Image.fromarray(sclera_pair, "RGBA").save(str(gdir / "sclera_pair.png"), format="PNG")
        Image.fromarray(fake_rgba_opaque, "RGBA").save(str(gdir / "fake_checker.png"), format="PNG")

        plan = {
            "bgThreshold": 244,
            "defaults": {"pad": 2, "decontaminate": True},
            "sources": {
                "base": "generated/base.png",
                "mouth_shifted": "generated/mouth_open_shifted.png",
                "arms_pair": "generated/arms_pair.png",
                "sclera_pair": "generated/sclera_pair.png",
                "fake_src": "generated/fake_checker.png",
            },
            "layers": [
                {"id": "face_base", "source": "base", "mask": {"type": "ellipse", "cx": 128, "cy": 128, "rx": 84, "ry": 98}},
                {"id": "arm_r_upper", "source": "arms_pair", "splitSide": "right", "splitCenterX": 128},
                {"id": "arm_l_upper", "source": "arms_pair", "splitSide": "left", "splitCenterX": 128},
                {"id": "eye_r_white", "source": "sclera_pair", "splitSide": "right", "splitCenterX": 128, "purifySclera": True},
                {"id": "eye_l_white", "source": "sclera_pair", "splitSide": "left", "splitCenterX": 128, "purifySclera": True},
                {
                    "id": "mouth_a",
                    "source": "mouth_shifted",
                    "diffFrom": "base",
                    "diffRoi": [92, 144, 164, 192],
                    "diffLow": 14.0,
                    "diffHigh": 38.0,
                },
                {"id": "blush", "source": "fake_src", "mask": {"type": "circle" if False else "ellipse", "cx": 128, "cy": 128, "rx": 40, "ry": 40}},
            ],
        }
        plan_path = cdir / "cut_plan.json"
        plan_path.write_text(json.dumps(plan, indent=2), encoding="utf-8")

        dummy_bbox = {"x": 0, "y": 0, "width": 10, "height": 10}
        wb_rig = {
            "version": "1.0",
            "characterId": "wb-char",
            "name": "Whitebox Test",
            "canvas": {"width": 256, "height": 256},
            "bones": [{"id": "root", "name": "Root", "parentId": None, "pivot": {"x": 128, "y": 240}, "bindings": []}],
            "layers": [
                {"id": "arm_r_upper", "cubismId": "ArtMeshArmR", "name": "Arm R", "group": "Body", "src": "layers/arm_r_upper.png",
                 "zIndex": 10, "depth": -0.2, "bbox": dummy_bbox, "pivot": {"x": 84, "y": 128}, "boneId": "root", "meshGrid": [4, 4], "defaultVisible": True, "bindings": []},
                {"id": "arm_l_upper", "cubismId": "ArtMeshArmL", "name": "Arm L", "group": "Body", "src": "layers/arm_l_upper.png",
                 "zIndex": 11, "depth": -0.2, "bbox": dummy_bbox, "pivot": {"x": 172, "y": 128}, "boneId": "root", "meshGrid": [4, 4], "defaultVisible": True, "bindings": []},
                {"id": "face_base", "cubismId": "ArtMeshFace", "name": "Face", "group": "Face", "src": "layers/face_base.png",
                 "zIndex": 20, "depth": 0.3, "bbox": dummy_bbox, "pivot": {"x": 128, "y": 128}, "boneId": "root", "meshGrid": [6, 6], "defaultVisible": True, "bindings": []},
                {"id": "eye_r_white", "cubismId": "ArtMeshEyeRWhite", "name": "Eye R White", "group": "Eyes_R", "src": "layers/eye_r_white.png",
                 "zIndex": 30, "depth": 0.4, "bbox": dummy_bbox, "pivot": {"x": 96, "y": 120}, "boneId": "root", "meshGrid": [4, 4], "defaultVisible": True, "bindings": []},
                {"id": "eye_l_white", "cubismId": "ArtMeshEyeLWhite", "name": "Eye L White", "group": "Eyes_L", "src": "layers/eye_l_white.png",
                 "zIndex": 31, "depth": 0.4, "bbox": dummy_bbox, "pivot": {"x": 160, "y": 120}, "boneId": "root", "meshGrid": [4, 4], "defaultVisible": True, "bindings": []},
                {"id": "mouth_a", "cubismId": "ArtMeshMouthA", "name": "Mouth Open", "group": "Mouth", "src": "layers/mouth_a.png",
                 "zIndex": 40, "depth": 0.5, "bbox": dummy_bbox, "pivot": {"x": 128, "y": 168}, "boneId": "root", "meshGrid": [4, 4], "defaultVisible": False, "bindings": []},
                {"id": "blush", "cubismId": "ArtMeshBlush", "name": "Blush", "group": "Face", "src": "layers/blush.png",
                 "zIndex": 50, "depth": 0.55, "bbox": dummy_bbox, "pivot": {"x": 128, "y": 128}, "boneId": "root", "meshGrid": [4, 4], "defaultVisible": True, "bindings": []},
            ],
            "parameters": [],
            "physics": [],
            "expressions": [],
            "motions": [],
        }
        (cdir / "rig.json").write_text(json.dumps(wb_rig, indent=2), encoding="utf-8")

        _, sl_out, _ = run_cli(
            LIVE2D_DIR / "slice_layers.py",
            ["--character-dir", str(cdir), "--plan", str(plan_path), "--update-rig"],
        )
        sl_rep = json.loads(sl_out)
        assert sl_rep["ok"] is True, f"slice_layers new features failed: {sl_rep}"
        assert any("checkerboard" in w.lower() for w in sl_rep.get("warnings", [])), (
            f"Expected fake checkerboard warning in slice_layers output: {sl_rep.get('warnings')}"
        )

        # Verify splitSide bboxes landed on opposite sides of x=128
        by_id = {r["id"]: r for r in sl_rep["layers"]}
        assert by_id["arm_r_upper"]["bbox"]["x"] + by_id["arm_r_upper"]["bbox"]["width"] <= 130
        assert by_id["arm_l_upper"]["bbox"]["x"] >= 126

        # Verify purifySclera removed blue stain from sliced eye_r_white.png
        ew_r = np.asarray(Image.open(cdir / "layers" / "eye_r_white.png").convert("RGBA"), dtype=np.float32)
        ew_int = ew_r[:, :, 3] >= 240
        assert float((ew_r[:, :, :3].max(axis=2) - ew_r[:, :, :3].min(axis=2))[ew_int].max()) <= 16.0

        # Test pack_cubism_psd.py --preset psd2live (without --all-visible -> hiddenLayerWarning)
        _, p2l_out, _ = run_cli(
            LIVE2D_DIR / "pack_cubism_psd.py",
            ["--character-dir", str(cdir), "--preset", "psd2live", "--no-composite"],
        )
        p2l_rep = json.loads(p2l_out)
        assert p2l_rep["ok"] is True and p2l_rep["preset"] == "psd2live"
        assert p2l_rep["groupCount"] == 0, f"Expected flat PSD2Live PSD (0 groups), got {p2l_rep['groupCount']}"
        assert "hiddenLayerWarning" in p2l_rep and "mouth_a" in p2l_rep.get("hiddenLayers", [])
        expected_names = {"Arm_R", "Arm_L", "Face", "EyeWhite_R", "EyeWhite_L", "MouthOpen", "Cheek"}
        reopened_p2l = PSDImage.open(str(cdir / p2l_rep["path"]))
        actual_names = {l.name for l in reopened_p2l if not l.is_group()}
        assert expected_names == actual_names, f"PSD2Live mapped names mismatch: {actual_names} != {expected_names}"

        # Test --all-visible clears hiddenLayerWarning and sets all layers visible
        _, p2l_vis_out, _ = run_cli(
            LIVE2D_DIR / "pack_cubism_psd.py",
            ["--character-dir", str(cdir), "--preset", "psd2live", "--all-visible", "--no-composite"],
        )
        p2l_vis_rep = json.loads(p2l_vis_out)
        assert p2l_vis_rep["ok"] is True and "hiddenLayerWarning" not in p2l_vis_rep
        reopened_vis = PSDImage.open(str(cdir / p2l_vis_rep["path"]))
        assert all(l.visible for l in reopened_vis if not l.is_group()), "Expected --all-visible to force all layers visible"

        # Test export_psd2live.py --psd-only
        vts_out_dir = Path(td) / "vts_export"
        _, exp_out, _ = run_cli(
            LIVE2D_DIR / "export_psd2live.py",
            ["--character-dir", str(cdir), "--out-dir", str(vts_out_dir), "--psd-only"],
        )
        exp_rep = json.loads(exp_out)
        assert exp_rep["ok"] is True and exp_rep["compiledMoc3"] is False
        assert Path(exp_rep["psdPath"]).exists()
        assert (vts_out_dir / "README_VTS_PSD2LIVE.txt").exists()
        assert (vts_out_dir / "vts_export_report.json").exists()
        readme_txt = (vts_out_dir / "README_VTS_PSD2LIVE.txt").read_text(encoding="utf-8")
        assert "https://github.com/tsunehimatoi/psd2live/releases" in readme_txt

        # ---- 6. Security regressions (P0-4 traversal & P1-6 trusted-only discovery / safe .bat argv) ----
        import pack_cubism_psd  # noqa: E402
        import export_psd2live  # noqa: E402

        outside_png = Path(td) / "secret_outside.png"
        Image.fromarray(base_e, "RGB").save(str(outside_png), format="PNG")
        bad_cdir = Path(td) / "bad-traversal-char"
        bad_cdir.mkdir(parents=True, exist_ok=True)
        bad_rig = json.loads((cdir / "rig.json").read_text(encoding="utf-8"))
        bad_rig["layers"][0]["src"] = "../secret_outside.png"
        (bad_cdir / "rig.json").write_text(json.dumps(bad_rig), encoding="utf-8")
        try:
            pack_cubism_psd.pack(bad_cdir, preset="psd2live", composite=False)
            raise AssertionError("Expected pack_cubism_psd to reject ../ path traversal")
        except ValueError as exc:
            assert "escapes character_dir" in str(exc) or "relative path" in str(exc)

        # Managed dir without sha256Verified install-meta.json must be rejected by default
        unverified_dir = Path(td) / "managed_unverified"
        (unverified_dir / "bin").mkdir(parents=True, exist_ok=True)
        fake_bin = unverified_dir / "bin" / ("psd2live-headless.bat" if os.name == "nt" else "psd2live-headless")
        fake_bin.write_text("@echo off\n", encoding="utf-8")
        old_managed_env = os.environ.get("MORPHOGEM_PSD2LIVE_DIR")
        old_bin_env = os.environ.get("PSD2LIVE_BIN")
        try:
            os.environ["MORPHOGEM_PSD2LIVE_DIR"] = str(unverified_dir)
            os.environ.pop("PSD2LIVE_BIN", None)
            assert export_psd2live.find_psd2live_binary() is None, "Unverified managed bin should be rejected"
            # Tampered install-meta pointing outside managed dir must also be rejected
            (unverified_dir / "install-meta.json").write_text(
                json.dumps({"sha256Verified": True, "binPath": str(outside_png)}), encoding="utf-8"
            )
            assert export_psd2live.find_psd2live_binary() is None, "Out-of-dir install-meta binPath should be rejected"
            # Verified install-meta pointing inside managed dir must be accepted
            (unverified_dir / "install-meta.json").write_text(
                json.dumps({"sha256Verified": True, "binPath": str(fake_bin)}), encoding="utf-8"
            )
            assert export_psd2live.find_psd2live_binary() == fake_bin.resolve()
        finally:
            if old_managed_env is None:
                os.environ.pop("MORPHOGEM_PSD2LIVE_DIR", None)
            else:
                os.environ["MORPHOGEM_PSD2LIVE_DIR"] = old_managed_env
            if old_bin_env is None:
                os.environ.pop("PSD2LIVE_BIN", None)
            else:
                os.environ["PSD2LIVE_BIN"] = old_bin_env

        if os.name == "nt":
            bat_cmd = export_psd2live.build_psd2live_command(fake_bin, Path(td) / "模型 in.psd", Path(td) / "vts")
            assert bat_cmd[:5] == ["cmd.exe", "/d", "/s", "/c", "call"], f"Unexpected .bat cmd: {bat_cmd}"
            for bad_name in ("bad&calc.psd", "bad(group).psd", "bad;cmd.psd", "bad%PATH%.psd"):
                try:
                    export_psd2live.build_psd2live_command(fake_bin, Path(td) / bad_name, Path(td) / "vts")
                    raise AssertionError(f"Expected build_psd2live_command to reject {bad_name}")
                except ValueError:
                    pass

        # ---- 7. PR10 backport regressions: characterId/export bounds, audit_rig src bounds, isolated vts/ dir ----
        import audit_rig  # noqa: E402
        from unittest import mock  # noqa: E402

        # 7a. pack_cubism_psd rejects malicious characterId (../evil, sub/evil, bad:id, empty)
        for bad_cid in ("../evil", "..\\evil", "sub/evil", "bad:id", "", "   ", ".."):
            evil_dir = Path(td) / "evil-cid-char"
            evil_dir.mkdir(parents=True, exist_ok=True)
            evil_rig = json.loads((cdir / "rig.json").read_text(encoding="utf-8"))
            evil_rig["characterId"] = bad_cid
            (evil_dir / "rig.json").write_text(json.dumps(evil_rig), encoding="utf-8")
            try:
                pack_cubism_psd.pack(evil_dir, preset="standard", composite=False)
                raise AssertionError(f"Expected pack_cubism_psd to reject characterId={bad_cid!r}")
            except ValueError as exc:
                assert "characterId" in str(exc)
        assert not (Path(td) / "evil-cubism.psd").exists()

        # 7b. pack_cubism_psd preserves explicit external --out CLI path
        ext_out_psd = Path(td) / "explicit-external-out" / "custom.psd"
        ext_res = pack_cubism_psd.pack(cdir, out_path=ext_out_psd, composite=False, preset="psd2live")
        assert ext_res["ok"] is True and ext_out_psd.is_file()

        # 7c. pack_cubism_psd rejects symlinked export dir escaping character_dir (when OS allows symlinks)
        outside_export = Path(td) / "outside_export_target"
        outside_export.mkdir(parents=True, exist_ok=True)
        sym_cdir = Path(td) / "sym-export-char"
        sym_cdir.mkdir(parents=True, exist_ok=True)
        (sym_cdir / "rig.json").write_text((cdir / "rig.json").read_text(encoding="utf-8"), encoding="utf-8")
        (sym_cdir / "layers").mkdir(parents=True, exist_ok=True)
        for lp in (cdir / "layers").glob("*.png"):
            (sym_cdir / "layers" / lp.name).write_bytes(lp.read_bytes())
        symlink_supported = False
        try:
            os.symlink(str(outside_export), str(sym_cdir / "export"), target_is_directory=True)
            symlink_supported = True
        except OSError:
            symlink_supported = False
        if symlink_supported:
            try:
                pack_cubism_psd.pack(sym_cdir, preset="standard", composite=False)
                raise AssertionError("Expected pack_cubism_psd to reject symlinked export directory")
            except ValueError as exc:
                assert "escapes character_dir" in str(exc)

        # 7d. audit_rig rejects escaping layer src path instead of reading outside character_dir
        bad_audit_manifest = audit_rig.audit(bad_cdir, min_groups=1, allow_white=set())
        bad_ca = next(c for c in bad_audit_manifest["cubismAudit"]["checks"] if c["id"] == "canvas_alignment")
        assert bad_ca["passed"] is False and "invalid-path:" in bad_ca["detail"], (
            f"Expected audit_rig invalid-path rejection, got: {bad_ca}"
        )

        # 7e. export_psd2live isolates non-empty vts/ dir, preserves old files, cleans stray .cmo3 on failure
        stale_out = Path(td) / "stale_vts_out"
        old_vts = stale_out / "vts"
        old_vts.mkdir(parents=True, exist_ok=True)
        (old_vts / "old.moc3").write_bytes(b"OLD_MOC3_PAYLOAD")
        (old_vts / "old.model3.json").write_text('{"Version": 3}', encoding="utf-8")
        (old_vts / "old.cmo3").write_bytes(b"OLD_CMO3_PAYLOAD")
        fake_exe = Path(td) / ("PSD2Live.exe" if os.name == "nt" else "psd2live")
        fake_exe.write_bytes(b"MOCK_BIN")

        def _mock_fail_with_stray_cmo3(argv, **kwargs):
            out_idx = argv.index("--output") + 1
            run_vts_dir = Path(argv[out_idx])
            (run_vts_dir / "partial.cmo3").write_bytes(b"STRAY_CMO3")
            return subprocess.CompletedProcess(
                argv,
                1,
                stdout="",
                stderr="java.lang.IllegalArgumentException: Missing bundled runtime.jar\n\tat com.example.Main.run(Main.java:42)\n",
            )

        with mock.patch.object(export_psd2live.subprocess, "run", side_effect=_mock_fail_with_stray_cmo3):
            fail_rep = export_psd2live.export_psd2live(cdir, stale_out, psd2live_bin=fake_exe)
        assert fail_rep["compiledMoc3"] is False
        assert fail_rep["hasEditableCmo3"] is False
        assert fail_rep["psdOnly"] is True
        assert Path(fail_rep["vtsDir"]).resolve() != old_vts.resolve()
        assert Path(fail_rep["vtsDir"]).name.startswith("vts-")
        assert (old_vts / "old.moc3").read_bytes() == b"OLD_MOC3_PAYLOAD"
        assert (old_vts / "old.cmo3").read_bytes() == b"OLD_CMO3_PAYLOAD"
        assert not (Path(fail_rep["vtsDir"]) / "partial.cmo3").exists()
        assert fail_rep["generatedFiles"]["cmo3"] == []
        assert "Missing bundled runtime.jar" in (fail_rep.get("compileError") or "")
        assert any("Previous VTS files preserved" in w for w in fail_rep["warnings"])

        # 7f. export_psd2live rejects incomplete RC=0 output (missing .model3.json or empty .moc3)
        def _mock_incomplete_ok(argv, **kwargs):
            out_idx = argv.index("--output") + 1
            run_vts_dir = Path(argv[out_idx])
            (run_vts_dir / "only.moc3").write_bytes(b"MOC3_ONLY")
            return subprocess.CompletedProcess(argv, 0, stdout="ok", stderr="")

        with mock.patch.object(export_psd2live.subprocess, "run", side_effect=_mock_incomplete_ok):
            inc_rep = export_psd2live.export_psd2live(cdir, stale_out, psd2live_bin=fake_exe)
        assert inc_rep["compiledMoc3"] is False
        assert "Incomplete PSD2Live output" in (inc_rep.get("compileError") or "")

        # 7g. export_psd2live succeeds in isolated dir when both non-empty .moc3 & .model3.json are produced
        def _mock_full_ok(argv, **kwargs):
            out_idx = argv.index("--output") + 1
            run_vts_dir = Path(argv[out_idx])
            (run_vts_dir / "fresh.moc3").write_bytes(b"FRESH_MOC3")
            (run_vts_dir / "fresh.model3.json").write_text('{"Version": 3}', encoding="utf-8")
            return subprocess.CompletedProcess(argv, 0, stdout="ok", stderr="")

        with mock.patch.object(export_psd2live.subprocess, "run", side_effect=_mock_full_ok):
            ok_rep = export_psd2live.export_psd2live(cdir, stale_out, psd2live_bin=fake_exe)
        assert ok_rep["compiledMoc3"] is True
        assert ok_rep["generatedFiles"]["moc3"] == ["fresh.moc3"]
        assert ok_rep["generatedFiles"]["model3"] == ["fresh.model3.json"]
        assert Path(ok_rep["vtsDir"]).resolve() != old_vts.resolve()
        assert (old_vts / "old.moc3").read_bytes() == b"OLD_MOC3_PAYLOAD"

        print(
            f"  PASS whitebox imaging & PSD2Live: checker(detect=True/False), sclera(purified), "
            f"split(R/L + 2px seam), ECC diff(centroid=({dxs.mean():.1f},{dys.mean():.1f})), "
            f"psd2live({len(actual_names)} flat layers, --psd-only + security/isolation regressions ok)"
        )
        return {
            "checkerConfidence": res_fake_rgb["confidence"],
            "eccDiffPixels": int(len(dxs)),
            "psd2liveLayers": sorted(actual_names),
            "exportPsdBytes": exp_rep["psdBytes"],
        }


def test_skill_templates() -> dict:
    print("[5/5] Validating skill templates & JSON contracts ...")
    skill_dir = REPO_ROOT / "skills" / "morphogem-live2d-25d"
    required_files = [
        skill_dir / "SKILL.md",
        skill_dir / "references" / "rig-contract.md",
        skill_dir / "references" / "pixel-locked-art.md",
        skill_dir / "references" / "morphology-archetypes.md",
        skill_dir / "references" / "layer-protocol.md",
        skill_dir / "references" / "live2d-16-terms.md",
        skill_dir / "templates" / "rig.skeleton.humanoid.json",
        skill_dir / "templates" / "rig.skeleton.mascot.json",
        skill_dir / "templates" / "cut_plan.example.json",
    ]
    for rf in required_files:
        assert rf.exists() and rf.stat().st_size > 0, f"Missing skill file: {rf}"

    # Verify both skeleton rig JSONs satisfy audit_rig structural & motion rules
    import audit_rig  # noqa: E402

    for tpl_name in ("rig.skeleton.humanoid.json", "rig.skeleton.mascot.json"):
        tpl = json.loads((skill_dir / "templates" / tpl_name).read_text(encoding="utf-8"))
        with tempfile.TemporaryDirectory(prefix="mgem_tpl_") as td:
            d = Path(td)
            (d / "rig.json").write_text(json.dumps(tpl), encoding="utf-8")
            m = audit_rig.audit(d, min_groups=3, allow_white=set())
            by_cid = {c["id"]: c for c in m["cubismAudit"]["checks"]}
            for cid in ("cubism_naming", "rig_structure", "clip_masks", "motion_coverage"):
                assert by_cid[cid]["passed"], f"{tpl_name} failed {cid}: {by_cid[cid]['detail']}"

    cp = json.loads((skill_dir / "templates" / "cut_plan.example.json").read_text(encoding="utf-8"))
    assert "sources" in cp and "layers" in cp and len(cp["layers"]) >= 4

    print("  PASS skill files & templates validated (humanoid + mascot skeletons pass structure/naming/clip/motion checks)")
    return {"filesVerified": len(required_files)}


def main() -> int:
    _configure_stdio_utf8()
    results = {
        "alignViews": test_align_views(),
        "doctor": {k: v["version"] for k, v in test_doctor().items()},
        "live2dPipeline": test_full_live2d_pipeline(),
        "whiteboxImagingAndPsd2Live": test_whitebox_imaging_and_psd2live(),
        "skillTemplates": test_skill_templates(),
    }
    print("\nALL TESTS PASSED:")
    print(json.dumps(results, indent=2, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
