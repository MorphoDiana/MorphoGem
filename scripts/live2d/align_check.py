#!/usr/bin/env python3
"""Pixel-lock verification: anchor-region MAE & sub-pixel phase-correlation shift check (MIT License).

For each variant image compared against `--base` (`base_neutral.png`):
  1. Canvas dimensions must match `--base`.
  2. Global sub-pixel translation `(dx, dy)` is measured via FFT phase correlation on the
     anchor region (|shift| >= `--max-shift`, default 1.0 px -> FAIL).
  3. Anchor-region MAE (0..255) is measured on foreground character pixels outside allowed
     change boxes (MAE >= `--threshold`, default 3.0 -> FAIL).

`--regions` JSON maps variant file stems (supports `fnmatch` globs and `"*"`) to canonical
`[x, y, w, h]` allowed-change rectangles:
    {"*": [], "variant_eyes_closed": [[600, 520, 360, 120]], "viseme_*": [[660, 700, 220, 140]]}

Prints machine-readable JSON to stdout (and a human table to stderr unless `--quiet`).
Exit code: 0 if all variants pass, 1 otherwise.

Examples:
  python scripts/live2d/align_check.py --base generated/base_neutral.png generated/variant_*.png
  python scripts/live2d/align_check.py --base generated/base_neutral.png generated/*.png \
      --regions generated/regions.json --contact-sheet generated/_contact_sheet.png
"""

from __future__ import annotations

import argparse
import fnmatch
import json
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw


def _configure_stdio_utf8() -> None:
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8", errors="replace")
            except Exception:
                pass


def load_rgb_f32(path: Path) -> np.ndarray:
    im = Image.open(path)
    if im.mode in ("RGBA", "LA") or (im.mode == "P" and "transparency" in im.info):
        im = im.convert("RGBA")
        bg = Image.new("RGBA", im.size, (255, 255, 255, 255))
        im = Image.alpha_composite(bg, im)
    return np.asarray(im.convert("RGB"), dtype=np.float32)


def parse_box(text: str) -> list[int]:
    vals = [int(round(float(v))) for v in text.split(",")]
    if len(vals) != 4:
        raise argparse.ArgumentTypeError(f"box must be x,y,w,h: {text}")
    return vals


def boxes_for(stem: str, regions: dict[str, list], extra: dict[str, list]) -> list[list[int]]:
    out: list[list[int]] = []
    for key, boxes in regions.items():
        if key == "*" or key == stem or fnmatch.fnmatch(stem, key):
            out.extend(boxes)
    out.extend(extra.get(stem, []))
    return out


def dilate_bool(mask: np.ndarray, radius: int) -> np.ndarray:
    """Fast pure-NumPy square dilation without requiring OpenCV."""
    if radius <= 0:
        return mask
    m = mask.copy()
    for axis in (0, 1):
        acc = m.copy()
        for step in range(1, radius + 1):
            acc |= np.roll(m, step, axis=axis) | np.roll(m, -step, axis=axis)
        m = acc
    return m


def phase_shift(a: np.ndarray, b: np.ndarray) -> tuple[float, float]:
    """Estimate sub-pixel translation `(dx, dy)` that shifts `a` onto `b` via FFT phase correlation."""
    h, w = a.shape
    win = np.outer(np.hanning(h), np.hanning(w)).astype(np.float32)
    fa = np.fft.fft2((a - a.mean()) * win)
    fb = np.fft.fft2((b - b.mean()) * win)
    cross = fb * np.conj(fa)
    cross /= np.maximum(np.abs(cross), 1e-9)
    corr = np.abs(np.fft.ifft2(cross))
    py, px = np.unravel_index(int(np.argmax(corr)), corr.shape)

    def parabolic(cm: float, c0: float, cp: float) -> float:
        denom = cm - 2.0 * c0 + cp
        return 0.0 if abs(denom) < 1e-12 else 0.5 * (cm - cp) / denom

    dy = py + parabolic(corr[(py - 1) % h, px], corr[py, px], corr[(py + 1) % h, px])
    dx = px + parabolic(corr[py, (px - 1) % w], corr[py, px], corr[py, (px + 1) % w])
    if dy > h / 2.0:
        dy -= h
    if dx > w / 2.0:
        dx -= w
    return float(dx), float(dy)


def downsample_gray(gray: np.ndarray, max_side: int = 1024) -> tuple[np.ndarray, float]:
    h, w = gray.shape
    factor = max(1, int(np.ceil(max(h, w) / max_side)))
    if factor == 1:
        return gray, 1.0
    hh, ww = (h // factor) * factor, (w // factor) * factor
    return gray[:hh, :ww].reshape(hh // factor, factor, ww // factor, factor).mean(axis=(1, 3)), float(factor)


def check_variant(
    base: np.ndarray,
    fg: np.ndarray,
    path: Path,
    boxes: list[list[int]],
    threshold: float,
    max_shift: float,
) -> tuple[dict, np.ndarray | None, np.ndarray | None]:
    var = load_rgb_f32(path)
    row: dict = {"variant": path.name, "allowedRegions": boxes}
    if var.shape != base.shape:
        row.update(
            status="FAIL",
            reason=f"size {var.shape[1]}x{var.shape[0]} != base {base.shape[1]}x{base.shape[0]}",
            mae=None,
            shift=None,
        )
        return row, None, None

    h, w = base.shape[:2]
    anchor = np.ones((h, w), dtype=bool)
    for x, y, bw, bh in boxes:
        anchor[max(0, y) : max(0, y + bh), max(0, x) : max(0, x + bw)] = False
    scope = anchor & fg
    n_anchor = int(scope.sum())

    # Replace allowed-change regions with base pixels so localized edits never bias phase shift.
    var_anchor = np.where(anchor[:, :, None], var, base)
    g_base, factor = downsample_gray(base.mean(axis=2))
    g_var, _ = downsample_gray(var_anchor.mean(axis=2))
    dx, dy = phase_shift(g_base, g_var)
    dx, dy = dx * factor, dy * factor
    shift_mag = float(np.hypot(dx, dy))

    diff = np.abs(var - base).mean(axis=2)
    mae = float(diff[scope].mean()) if n_anchor else 0.0
    p99 = float(np.percentile(diff[scope], 99)) if n_anchor else 0.0

    reasons: list[str] = []
    if n_anchor == 0:
        reasons.append("no anchor pixels (allowed regions cover the entire foreground)")
    if mae >= threshold:
        reasons.append(f"anchor MAE {mae:.2f} >= {threshold}")
    if shift_mag >= max_shift:
        reasons.append(f"shift {shift_mag:.2f}px >= {max_shift}px")

    row.update(
        status="FAIL" if reasons else "PASS",
        reason="; ".join(reasons) or "ok",
        mae=round(mae, 3),
        p99=round(p99, 2),
        shift={"dx": round(dx, 2), "dy": round(dy, 2), "magnitude": round(shift_mag, 2)},
        suggestedIntegerShift=(
            {"dx": -int(round(dx)), "dy": -int(round(dy))} if shift_mag >= max_shift else None
        ),
        anchorPixels=n_anchor,
    )

    heat = np.zeros((h, w, 3), dtype=np.float32)
    amp = np.clip(diff * 8.0, 0.0, 255.0)
    heat[..., 0] = np.where(anchor, amp, amp * 0.25)
    heat[..., 1] = np.where(anchor, amp * 0.35, amp * 0.25)
    heat[..., 2] = np.where(anchor, 0.0, amp * 0.6)
    return row, var, heat


def write_contact_sheet(
    base: np.ndarray,
    entries: list[tuple[dict, np.ndarray | None, np.ndarray | None]],
    out: Path,
    thumb_h: int = 320,
) -> None:
    h, w = base.shape[:2]
    tw = max(1, int(round(w * thumb_h / h)))

    def make_thumb(arr: np.ndarray) -> Image.Image:
        return Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8)).resize(
            (tw, thumb_h), Image.Resampling.LANCZOS
        )

    cols = 3
    rows = max(1, len(entries))
    pad, label_h = 8, 22
    sheet = Image.new(
        "RGB",
        (cols * (tw + pad) + pad, rows * (thumb_h + label_h + pad) + pad),
        (18, 22, 32),
    )
    draw = ImageDraw.Draw(sheet)
    base_thumb = make_thumb(base)
    for i, (row, var, heat) in enumerate(entries):
        y = pad + i * (thumb_h + label_h + pad)
        color = (16, 185, 129) if row["status"] == "PASS" else (239, 68, 68)
        mae = row.get("mae")
        sh = row.get("shift", {}).get("magnitude") if isinstance(row.get("shift"), dict) else None
        label = (
            f"{row['status']}  {row['variant']}  "
            f"MAE={mae if mae is not None else '-'}  SHIFT={sh if sh is not None else '-'}px"
        )
        draw.text((pad, y), label[:120], fill=color)
        y += label_h
        sheet.paste(base_thumb, (pad, y))
        if var is not None:
            sheet.paste(make_thumb(var), (pad * 2 + tw, y))
        if heat is not None:
            sheet.paste(make_thumb(heat), (pad * 3 + tw * 2, y))
    out.parent.mkdir(parents=True, exist_ok=True)
    sheet.save(str(out), format="PNG")


def main() -> int:
    _configure_stdio_utf8()
    ap = argparse.ArgumentParser(
        description="Verify pixel-locked variants against base_neutral (anchor MAE + FFT phase shift).",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=__doc__,
    )
    ap.add_argument("--base", required=True, type=Path, help="Base master image (e.g. generated/base_neutral.png)")
    ap.add_argument("variants", nargs="+", type=Path, help="Variant images to check (base itself is skipped)")
    ap.add_argument("--regions", type=Path, help="JSON of allowed-change boxes per variant stem")
    ap.add_argument(
        "--exclude",
        action="append",
        default=[],
        metavar="STEM:x,y,w,h",
        help="Extra allowed-change box for one variant stem (repeatable)",
    )
    ap.add_argument("--threshold", type=float, default=3.0, help="Max anchor MAE 0..255 (default 3.0)")
    ap.add_argument("--max-shift", type=float, default=1.0, help="Max global drift in px (default 1.0)")
    ap.add_argument(
        "--scope",
        choices=["foreground", "all"],
        default="foreground",
        help="Measure MAE on foreground character pixels only (default) or entire canvas",
    )
    ap.add_argument(
        "--contact-sheet",
        type=Path,
        help="Write a PNG contact sheet (base | variant | anchor diff x8)",
    )
    ap.add_argument(
        "--out",
        type=Path,
        help="Optional path to also write the JSON report (e.g. generated/align_report.json)",
    )
    ap.add_argument("--quiet", action="store_true", help="Suppress human-readable table on stderr")
    args = ap.parse_args()

    if not args.base.exists():
        print(json.dumps({"ok": False, "allPass": False, "error": f"base image not found: {args.base}"}))
        return 1

    base = load_rgb_f32(args.base)
    if args.scope == "foreground":
        fg = dilate_bool(base.min(axis=2) < 244.0, 6)
    else:
        fg = np.ones(base.shape[:2], dtype=bool)

    regions: dict[str, list] = {}
    if args.regions:
        regions = json.loads(args.regions.read_text(encoding="utf-8"))
    extra: dict[str, list] = {}
    for item in args.exclude:
        stem, _, box = item.partition(":")
        extra.setdefault(stem, []).append(parse_box(box))

    base_resolved = args.base.resolve()
    entries = []
    for path in args.variants:
        if path.exists() and path.resolve() == base_resolved:
            continue
        if path.name.startswith("_"):
            continue
        if not path.exists():
            entries.append(
                (
                    {"variant": path.name, "status": "FAIL", "reason": "file not found", "mae": None, "shift": None},
                    None,
                    None,
                )
            )
            continue
        entries.append(
            check_variant(base, fg, path, boxes_for(path.stem, regions, extra), args.threshold, args.max_shift)
        )

    results = [e[0] for e in entries]
    all_pass = all(r["status"] == "PASS" for r in results)
    report: dict = {
        "ok": all_pass,
        "base": str(args.base),
        "threshold": args.threshold,
        "maxShiftPx": args.max_shift,
        "allPass": all_pass,
        "results": results,
    }
    if args.contact_sheet:
        write_contact_sheet(base, entries, args.contact_sheet)
        report["contactSheet"] = str(args.contact_sheet)
    if args.out:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    print(json.dumps(report, indent=2, ensure_ascii=False))
    if not args.quiet:
        print(f"\n{'STATUS':6}  {'MAE':>7}  {'SHIFT':>7}  VARIANT / REASON", file=sys.stderr)
        for r in results:
            mae_s = f"{r['mae']:.2f}" if r.get("mae") is not None else "-"
            sh_s = f"{r['shift']['magnitude']:.2f}" if r.get("shift") else "-"
            print(f"{r['status']:6}  {mae_s:>7}  {sh_s:>7}  {r['variant']}  ({r['reason']})", file=sys.stderr)
    return 0 if all_pass else 1


if __name__ == "__main__":
    sys.exit(main())
