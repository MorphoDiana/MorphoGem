#!/usr/bin/env python3
"""Post-process raw normal / depth / sheen maps into Live2D/2.5D lighting assets (MIT License).

Outputs canvas-aligned lighting maps into `<character-dir>/lighting/`:
  * `normal_map.png`    Unit-normalized OpenGL tangent-space normals (R=+X right, G=+Y up,
                        B=+Z viewer). Outside the silhouette is strictly flat `(128, 128, 255)`.
  * `specular_mask.png` R = gloss (uniform `--gloss` or `--gloss-mask`),
                        G = effect sheen (brightening diff from `--sheen-variant`),
                        B = rim curvature (`clip((1 - nz) * 1.8, 0, 1)`), masked by silhouette.
  * `depth_base.png`    Calibrated Z-depth for pose A (white = near, strictly 0 outside
                        silhouette; median depth inside `--focus-box` mapped to `--focus-depth`).
  * `depth_guard.png`   Calibrated Z-depth for alternate pose B when `--depth-b` is supplied.

Supports both pure-white-background masters and transparent RGBA masters (e.g. MorphoGem renders).

Examples:
  python scripts/live2d/build_lighting.py --character-dir ./my-char \
      --normal generated/normal_map_raw.png --depth generated/depth_raw.png \
      --focus-box 640,160,260,220 --update-rig
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import cv2
import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent))
from k2d_imaging import configure_stdio_utf8, extract_fg_alpha, load_rgb  # noqa: E402


def _resolve_path(char_dir: Path, raw: str) -> Path:
    p = Path(raw)
    return p if p.is_absolute() else (char_dir / p)


def parse_box(s: str) -> tuple[int, int, int, int]:
    vals = [int(round(float(x))) for x in s.split(",")]
    if len(vals) != 4:
        raise argparse.ArgumentTypeError("box must be X,Y,W,H")
    return vals[0], vals[1], vals[2], vals[3]


def find_base(char_dir: Path) -> Path | None:
    for ext in ("png", "jpg", "jpeg", "webp"):
        p = char_dir / f"generated/base_neutral.{ext}"
        if p.exists():
            return p
    return None


def load_base_and_fg(path: Path, bg_thresh: int = 244) -> tuple[np.ndarray, np.ndarray]:
    """Load base RGB and float32 [0,1] silhouette mask (respecting existing RGBA alpha if present)."""
    with Image.open(path) as im:
        if im.mode in ("RGBA", "LA") or (im.mode == "P" and "transparency" in im.info):
            rgba = np.asarray(im.convert("RGBA"), dtype=np.uint8)
            if int(rgba[:, :, 3].min()) < 255:
                return rgba[:, :, :3].copy(), rgba[:, :, 3].astype(np.float32) / 255.0
    rgb = load_rgb(path)
    return rgb, extract_fg_alpha(rgb, bg_thresh=bg_thresh)


def load_sized(path: Path, size: tuple[int, int], gray: bool = False) -> np.ndarray:
    im = Image.open(path).convert("L" if gray else "RGB")
    if im.size != size:
        print(
            f"WARNING: {path.name} is {im.size}, resizing to {size} (regenerate at canvas size if possible)",
            file=sys.stderr,
        )
        im = im.resize(size, Image.Resampling.LANCZOS)
    return np.asarray(im, dtype=np.float32) / 255.0


def calibrate_depth(
    raw: np.ndarray,
    fg: np.ndarray,
    focus: tuple[int, int, int, int] | None,
    focus_depth: float,
    max_depth: float,
) -> np.ndarray:
    if focus:
        x, y, bw, bh = focus
        h, w = raw.shape[:2]
        x0, y0 = max(0, x), max(0, y)
        x1, y1 = min(w, x + bw), min(h, y + bh)
        region = raw[y0:y1, x0:x1][fg[y0:y1, x0:x1] > 0.5]
    else:
        region = raw[fg > 0.5]
    med = float(np.median(region)) if region.size else 0.5
    cal = np.clip(raw * (focus_depth / max(0.25, med)), 0.0, max_depth)
    cal = cv2.GaussianBlur(cal, (5, 5), 1.0)
    # Hard zero outside the silhouette prevents background depth bleed and bokeh halos.
    cal *= (fg > 0.12).astype(np.float32)
    return np.clip(np.round(cal * 255.0), 0, 255).astype(np.uint8)


def main() -> int:
    configure_stdio_utf8()
    ap = argparse.ArgumentParser(
        description="Build normalized normal_map, specular_mask, and calibrated depth maps.",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=__doc__,
    )
    ap.add_argument("--character-dir", required=True, type=Path, help="Character folder")
    ap.add_argument("--normal", required=True, help="Raw normal map path (relative to character-dir or absolute)")
    ap.add_argument("--depth", help="Raw depth map for default pose (white = near)")
    ap.add_argument("--depth-b", help="Raw depth map for alternate pose B")
    ap.add_argument("--base", help="Silhouette source for default pose (default: generated/base_neutral.*)")
    ap.add_argument("--base-b", help="Silhouette source for pose B (default: --base)")
    ap.add_argument("--focus-box", type=parse_box, help="X,Y,W,H region whose median depth maps to --focus-depth")
    ap.add_argument("--focus-depth", type=float, default=0.76, help="Calibrated focus depth 0..1 (default 0.76)")
    ap.add_argument("--max-depth", type=float, default=0.90, help="Depth ceiling 0..1 for pose A (default 0.90)")
    ap.add_argument("--gloss", type=float, default=0.45, help="Uniform gloss 0..1 when no --gloss-mask")
    ap.add_argument("--gloss-mask", help="Grayscale gloss mask (white = glossy)")
    ap.add_argument("--sheen-variant", help="Variant image whose brightening vs base drives sheen (G)")
    ap.add_argument("--bg-threshold", type=int, default=244, help="White background threshold (default 244)")
    ap.add_argument("--update-rig", action="store_true", help="Write rig.json lighting paths")
    args = ap.parse_args()

    cd = args.character_dir
    base_path = _resolve_path(cd, args.base) if args.base else find_base(cd)
    if base_path is None or not base_path.exists():
        print(json.dumps({"ok": False, "error": "base image not found; pass --base"}, ensure_ascii=False))
        return 1

    normal_path = _resolve_path(cd, args.normal)
    if not normal_path.exists():
        print(json.dumps({"ok": False, "error": f"normal map not found: {normal_path}"}, ensure_ascii=False))
        return 1

    base, fg = load_base_and_fg(base_path, bg_thresh=args.bg_threshold)
    h, w = base.shape[:2]

    rig_path = cd / "rig.json"
    if rig_path.exists():
        cv_ = json.loads(rig_path.read_text(encoding="utf-8"))["canvas"]
        if (int(cv_["width"]), int(cv_["height"])) != (w, h):
            print(
                json.dumps(
                    {
                        "ok": False,
                        "error": f"base {w}x{h} != rig canvas {cv_['width']}x{cv_['height']}",
                    },
                    ensure_ascii=False,
                )
            )
            return 1

    out = cd / "lighting"
    out.mkdir(parents=True, exist_ok=True)
    result: dict[str, str] = {}

    # 1. Unit-normalized OpenGL tangent-space normal map, strictly (128, 128, 255) outside silhouette
    n = load_sized(normal_path, (w, h)) * 2.0 - 1.0
    n[:, :, 2] = np.maximum(n[:, :, 2], 0.15)
    n /= np.maximum(np.linalg.norm(n, axis=2, keepdims=True), 1e-5)

    flat = np.zeros_like(n)
    flat[:, :, 2] = 1.0
    n = n * fg[:, :, None] + flat * (1.0 - fg[:, :, None])
    n /= np.maximum(np.linalg.norm(n, axis=2, keepdims=True), 1e-5)

    normal_u8 = np.clip(np.round((n * 0.5 + 0.5) * 255.0), 0, 255).astype(np.uint8)
    outside = fg <= 0.004
    normal_u8[outside] = (128, 128, 255)
    Image.fromarray(normal_u8, "RGB").save(str(out / "normal_map.png"), format="PNG")
    result["normalMap"] = "lighting/normal_map.png"

    # 2. Specular mask (R=gloss, G=sheen, B=rim)
    if args.gloss_mask:
        gloss = load_sized(_resolve_path(cd, args.gloss_mask), (w, h), gray=True)
    else:
        gloss = np.full((h, w), float(np.clip(args.gloss, 0.0, 1.0)), dtype=np.float32)
    gloss *= fg

    sheen = np.zeros((h, w), dtype=np.float32)
    if args.sheen_variant:
        var = load_sized(_resolve_path(cd, args.sheen_variant), (w, h)) * 255.0
        b_f32 = base.astype(np.float32)
        diff = np.abs(var - b_f32).mean(axis=2)
        bright = var.mean(axis=2) - b_f32.mean(axis=2)
        sheen = np.clip((diff - 10.0) / 28.0, 0.0, 1.0) * np.clip((bright + 12.0) / 26.0, 0.0, 1.0)
        sheen = cv2.GaussianBlur(sheen, (3, 3), 0.6) * fg

    rim = np.clip((1.0 - n[:, :, 2]) * 1.8, 0.0, 1.0) * fg
    spec = np.dstack([gloss, sheen, rim])
    Image.fromarray(np.clip(np.round(spec * 255.0), 0, 255).astype(np.uint8), "RGB").save(
        str(out / "specular_mask.png"), format="PNG"
    )
    result["specularMask"] = "lighting/specular_mask.png"

    # 3. Calibrated Z-depth maps (white = near, 0 outside silhouette)
    if args.depth:
        depth_path = _resolve_path(cd, args.depth)
        if not depth_path.exists():
            print(json.dumps({"ok": False, "error": f"depth map not found: {depth_path}"}, ensure_ascii=False))
            return 1
        d_base = calibrate_depth(
            load_sized(depth_path, (w, h), gray=True), fg, args.focus_box, args.focus_depth, args.max_depth
        )
        Image.fromarray(d_base, "L").convert("RGB").save(str(out / "depth_base.png"), format="PNG")
        result["depthMapBase"] = "lighting/depth_base.png"

    if args.depth_b:
        depth_b_path = _resolve_path(cd, args.depth_b)
        if not depth_b_path.exists():
            print(json.dumps({"ok": False, "error": f"depth-b map not found: {depth_b_path}"}, ensure_ascii=False))
            return 1
        fg_b = fg
        if args.base_b:
            _, fg_b = load_base_and_fg(_resolve_path(cd, args.base_b), bg_thresh=args.bg_threshold)
        d_guard = calibrate_depth(
            load_sized(depth_b_path, (w, h), gray=True), fg_b, args.focus_box, args.focus_depth, 1.0
        )
        Image.fromarray(d_guard, "L").convert("RGB").save(str(out / "depth_guard.png"), format="PNG")
        result["depthMapGuard"] = "lighting/depth_guard.png"

    lighting_meta = {"canvas": {"width": w, "height": h}, **result}
    (out / "lighting.json").write_text(
        json.dumps(lighting_meta, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
    )

    if args.update_rig and rig_path.exists():
        rig = json.loads(rig_path.read_text(encoding="utf-8"))
        rig["lighting"] = {**(rig.get("lighting") or {}), **result}
        rig_path.write_text(json.dumps(rig, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    print(json.dumps({"ok": True, "lighting": result, "canvas": [w, h]}, indent=2, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
