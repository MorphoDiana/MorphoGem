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


def _safe_child(base_dir: Path, rel: object) -> Path:
    """Resolve a relative asset path, rejecting absolute paths, drive letters and `..` traversal.

    The resolved target must stay strictly inside `base_dir`.
    """
    if not isinstance(rel, str) or not rel.strip():
        raise ValueError("empty path")
    raw = rel.strip()
    if "\x00" in raw:
        raise ValueError(f"invalid path: {rel!r}")
    if raw.startswith(("/", "\\")) or ":" in raw:
        raise ValueError(f"path escapes base directory: {rel!r}")
    p = Path(raw)
    if p.is_absolute() or p.drive:
        raise ValueError(f"path escapes base directory: {rel!r}")
    if any(part == ".." for part in p.parts):
        raise ValueError(f"path traversal rejected: {rel!r}")
    base = base_dir.resolve()
    try:
        target = (base / p).resolve()
        target.relative_to(base)
    except (OSError, ValueError):
        raise ValueError(f"path escapes base directory: {rel!r}") from None
    if target == base:
        raise ValueError(f"path must point inside base directory: {rel!r}")
    return target


_MAX_PIXELS = 32 * 1024 * 1024


def _load_rgba_u8(path: Path) -> np.ndarray:
    with Image.open(path) as im:
        if im.width * im.height > _MAX_PIXELS:
            raise ValueError("Image exceeds pixel budget")
        return np.asarray(im.convert("RGBA"), dtype=np.uint8)


def check_layer_overlaps(
    character_dir: Path,
    overlap_out: Path | None = None,
    overlap_alpha: int = 128,
    top_n: int = 10,
) -> dict:
    """Compose default-visible layer alpha into a stack-depth map + top overlap pairs.

    Visible layers are those with `defaultVisible != False` and `stanceGroup != "guard"`.
    Each layer texture is placed at its `bbox` on the `canvas.width x canvas.height` grid;
    a pixel counts toward the stack depth when `alpha >= overlap_alpha`.
    """
    char_dir = Path(character_dir)
    result: dict = {
        "ok": False,
        "characterDir": str(char_dir),
        "alphaThreshold": int(overlap_alpha),
        "canvas": None,
        "layerCount": 0,
        "layers": [],
        "coveredPixels": 0,
        "overlapPixels": 0,
        "overlapRatio": 0.0,
        "maxStackDepth": 0,
        "overlapImage": None,
        "topOverlapPairs": [],
        "errors": [],
        "warnings": [],
    }
    rig_path = char_dir / "rig.json"
    if not rig_path.is_file():
        result["errors"].append(f"rig.json not found in {char_dir}")
        return result
    try:
        rig = json.loads(rig_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        result["errors"].append(f"failed to read rig.json: {exc}")
        return result
    if not isinstance(rig, dict):
        result["errors"].append("rig.json must contain a JSON object")
        return result
    canvas = rig.get("canvas") or {}
    if not isinstance(canvas, dict):
        result["errors"].append("rig.json canvas must be an object")
        return result
    try:
        cw, ch = int(canvas.get("width", 0)), int(canvas.get("height", 0))
    except (TypeError, ValueError, OverflowError):
        cw = ch = 0
    if cw <= 0 or ch <= 0:
        result["errors"].append("rig.json canvas width/height must be positive integers")
        return result
    result["canvas"] = {"width": cw, "height": ch}
    threshold = max(1, min(255, int(overlap_alpha)))
    result["alphaThreshold"] = threshold
    layers = rig.get("layers") or []
    if not isinstance(layers, list):
        result["errors"].append("rig.json layers must be a list")
        return result

    if cw * ch > _MAX_PIXELS or max(cw, ch) > 32768 or len(layers) > 512:
        result["errors"].append("Overlap check exceeds canvas or layer budget")
        return result
    count = np.zeros((ch, cw), dtype=np.uint16)
    masks = []
    mask_pixels = 0
    for idx, layer in enumerate(layers):
        if not isinstance(layer, dict):
            result["warnings"].append(f"layers[{idx}] is not an object; skipped")
            continue
        if layer.get("defaultVisible", True) is False or layer.get("stanceGroup") == "guard":
            continue
        lid = str(layer.get("id") or f"layer_{idx}")
        try:
            tex_path = _safe_child(char_dir, layer.get("src", ""))
        except ValueError as exc:
            result["errors"].append(f"layer {lid}: {exc}")
            continue
        if not tex_path.is_file():
            result["errors"].append(f"layer {lid}: image not found: {layer.get('src')!r}")
            continue
        bbox = layer.get("bbox")
        if not isinstance(bbox, dict):
            result["errors"].append(f"layer {lid}: missing bbox")
            continue
        try:
            bx = int(round(float(bbox.get("x", 0))))
            by = int(round(float(bbox.get("y", 0))))
            bw = int(round(float(bbox.get("width", 0))))
            bh = int(round(float(bbox.get("height", 0))))
        except (TypeError, ValueError, OverflowError):
            result["errors"].append(f"layer {lid}: invalid bbox")
            continue
        if bw <= 0 or bh <= 0:
            result["errors"].append(f"layer {lid}: bbox width/height must be positive")
            continue
        if bw * bh > _MAX_PIXELS or max(bw, bh) > 32768:
            result["errors"].append(f"layer {lid}: bbox exceeds pixel budget")
            continue
        try:
            rgba = _load_rgba_u8(tex_path)
        except Exception as exc:
            result["errors"].append(f"layer {lid}: failed to open image: {exc}")
            continue
        alpha = rgba[:, :, 3]
        if alpha.shape != (bh, bw):
            alpha = np.asarray(
                Image.fromarray(alpha).resize((bw, bh), Image.Resampling.NEAREST), dtype=np.uint8
            )
            result["warnings"].append(
                f"layer {lid}: texture {rgba.shape[1]}x{rgba.shape[0]} resized to bbox {bw}x{bh}"
            )
        x0, y0 = bx, by
        x1, y1 = bx + bw, by + bh
        if x1 <= 0 or y1 <= 0 or x0 >= cw or y0 >= ch:
            result["warnings"].append(f"layer {lid}: bbox outside canvas; skipped")
            continue
        sx0, sy0 = max(0, x0), max(0, y0)
        sx1, sy1 = min(cw, x1), min(ch, y1)
        if x0 < 0 or y0 < 0 or x1 > cw or y1 > ch:
            result["warnings"].append(f"layer {lid}: bbox clipped to canvas")
        sub = alpha[sy0 - y0 : sy1 - y0, sx0 - x0 : sx1 - x0]
        mask_pixels += sub.size
        if mask_pixels > 256 * 1024 * 1024:
            result["errors"].append("Overlap masks exceed pixel budget")
            return result
        cover = sub >= threshold
        count[sy0:sy1, sx0:sx1] += cover
        masks.append((lid, sx0, sy0, sx1, sy1, cover, int(np.count_nonzero(cover))))

    covered = count >= 1
    overlap = count >= 2
    covered_pixels = int(np.count_nonzero(covered))
    overlap_pixels = int(np.count_nonzero(overlap))
    ratio = round(overlap_pixels / max(1, covered_pixels), 4)
    max_depth = int(count.max()) if count.size else 0

    pairs: list[dict] = []
    for i in range(len(masks)):
        id_a, ax, ay, ar, ab, m_a, area_a = masks[i]
        for id_b, bx, by, br, bb, m_b, area_b in masks[i + 1:]:
            x, y, right, bottom = max(ax, bx), max(ay, by), min(ar, br), min(ab, bb)
            if right <= x or bottom <= y:
                continue
            inter = int(np.count_nonzero(
                m_a[y-ay:bottom-ay, x-ax:right-ax] & m_b[y-by:bottom-by, x-bx:right-bx]
            ))
            if inter <= 0:
                continue
            union = area_a + area_b - inter
            pairs.append(
                {
                    "layers": [id_a, id_b],
                    "overlapPixels": inter,
                    "ratioOfUnion": round(inter / max(1, union), 4),
                }
            )
    pairs.sort(key=lambda p: (-p["overlapPixels"], p["layers"][0], p["layers"][1]))
    top_limit = max(0, int(top_n))
    top_pairs = pairs[:top_limit] if top_limit else []

    heat = np.zeros((ch, cw, 3), dtype=np.uint8)
    heat[:, :] = (12, 18, 34)
    heat[count == 1] = (88, 114, 152)
    heat[count == 2] = (255, 176, 46)
    heat[count >= 3] = (244, 40, 104)

    try:
        out_path = Path(overlap_out) if overlap_out else _safe_child(char_dir, "export/overlap.png")
        out_path.parent.mkdir(parents=True, exist_ok=True)
        Image.fromarray(heat).save(str(out_path), format="PNG")
        result["overlapImage"] = str(out_path)
    except (OSError, ValueError) as exc:
        result["errors"].append(f"failed to write overlap heatmap: {exc}")

    result.update(
        ok=not result["errors"],
        layerCount=len(masks),
        layers=[item[0] for item in masks],
        coveredPixels=covered_pixels,
        overlapPixels=overlap_pixels,
        overlapRatio=ratio,
        maxStackDepth=max_depth,
        topOverlapPairs=top_pairs,
    )
    return result


def verify_layer_ownership(manifest_path: Path) -> dict:
    """Verify 4-class ownership masks (0 ignore, 1 owner-only, 2 clean, 3 no-double-cover)."""
    manifest_path = Path(manifest_path)
    base_dir = manifest_path.resolve().parent
    report: dict = {
        "manifest": str(manifest_path),
        "allPass": False,
        "total": 0,
        "passed": 0,
        "failed": 0,
        "checks": [],
        "errors": [],
    }
    if not manifest_path.is_file():
        report["errors"].append(f"ownership manifest not found: {manifest_path}")
        return report
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        report["errors"].append(f"failed to parse ownership manifest: {exc}")
        return report
    if not isinstance(manifest, dict) or not isinstance(manifest.get("checks"), list):
        report["errors"].append("ownership manifest must be an object with a 'checks' array")
        return report
    checks = manifest["checks"]
    report["total"] = len(checks)
    for idx, item in enumerate(checks):
        name = (
            str(item.get("name") or f"check_{idx + 1}")
            if isinstance(item, dict)
            else f"check_{idx + 1}"
        )
        entry: dict = {
            "name": name,
            "passed": False,
            "counts": {"missing": 0, "stray": 0, "duplicate": 0},
            "limits": {"missing": 0, "stray": 0, "duplicate": 0},
            "checkedPixels": 0,
        }
        try:
            if not isinstance(item, dict):
                raise ValueError("check entry must be a JSON object")
            raw_limits = item.get("limits") or {}
            if not isinstance(raw_limits, dict):
                raise ValueError("limits must be an object")
            limits: dict[str, int] = {}
            for key in ("missing", "stray", "duplicate"):
                try:
                    val = int(raw_limits.get(key, 0))
                except (TypeError, ValueError):
                    raise ValueError(f"limits.{key} must be an integer") from None
                if val < 0:
                    raise ValueError(f"limits.{key} must be >= 0")
                limits[key] = val
            entry["limits"] = limits
            try:
                min_alpha = int(item.get("minAlpha", 240))
                trace_alpha = int(item.get("traceAlpha", 12))
            except (TypeError, ValueError):
                raise ValueError("minAlpha/traceAlpha must be integers") from None
            min_alpha = max(0, min(255, min_alpha))
            trace_alpha = max(0, min(255, trace_alpha))
            entry["minAlpha"] = min_alpha
            entry["traceAlpha"] = trace_alpha

            owner_path = _safe_child(base_dir, item.get("owner", ""))
            mask_path = _safe_child(base_dir, item.get("mask", ""))
            other_raw = item.get("other")
            other_path = _safe_child(base_dir, other_raw) if other_raw not in (None, "") else None
            if not owner_path.is_file():
                raise ValueError(f"owner image not found: {item.get('owner')!r}")
            if not mask_path.is_file():
                raise ValueError(f"mask image not found: {item.get('mask')!r}")
            if other_raw not in (None, "") and (other_path is None or not other_path.is_file()):
                raise ValueError(f"other image not found: {other_raw!r}")

            owner_rgba = _load_rgba_u8(owner_path)
            with Image.open(mask_path) as mim:
                if mim.mode not in ("L", "1", "P"):
                    raise ValueError(f"mask must be an 8-bit grayscale image (got mode {mim.mode})")
                if mim.width * mim.height > _MAX_PIXELS:
                    raise ValueError("Mask exceeds pixel budget")
                # Preserve palette indices and 1-bit class values, not display luminance.
                mask = np.asarray(mim, dtype=np.uint8)
            if mask.shape[:2] != owner_rgba.shape[:2]:
                raise ValueError(
                    f"mask size {mask.shape[1]}x{mask.shape[0]} != owner size "
                    f"{owner_rgba.shape[1]}x{owner_rgba.shape[0]}"
                )
            owner_alpha = owner_rgba[:, :, 3]
            other_alpha = None
            if other_path is not None:
                other_rgba = _load_rgba_u8(other_path)
                if other_rgba.shape[:2] != mask.shape[:2]:
                    raise ValueError(
                        f"other size {other_rgba.shape[1]}x{other_rgba.shape[0]} != mask size "
                        f"{mask.shape[1]}x{mask.shape[0]}"
                    )
                other_alpha = other_rgba[:, :, 3]

            z1 = mask == 1
            z2 = mask == 2
            z3 = mask == 3
            counts = {
                "missing": int(np.count_nonzero(z1 & (owner_alpha < min_alpha))),
                "stray": int(np.count_nonzero(z2 & (owner_alpha >= trace_alpha))),
                "duplicate": 0,
            }
            if other_alpha is None:
                if bool(z3.any()):
                    raise ValueError("mask uses class 3 (duplicate-free zone) but 'other' image was not provided")
            else:
                counts["duplicate"] = int(
                    np.count_nonzero(z3 & (owner_alpha >= trace_alpha) & (other_alpha >= trace_alpha))
                )
            passed = all(counts[k] <= limits[k] for k in ("missing", "stray", "duplicate"))
            checked = int(np.count_nonzero(z1 | z2 | z3))
            unexpected = int(np.count_nonzero(mask > 3))
            if unexpected or not checked:
                passed = False
                entry["error"] = "Mask must contain classes 1..3 and only valid indices 0..3"
                report["errors"].append(f"{name}: {entry['error']}")
            entry.update(
                counts=counts,
                checkedPixels=checked,
                unexpectedPixels=unexpected,
                passed=bool(passed),
                owner=str(item.get("owner")),
                other=str(other_raw) if other_raw not in (None, "") else None,
                mask=str(item.get("mask")),
            )
        except ValueError as exc:
            entry["error"] = str(exc)
            entry["passed"] = False
            report["errors"].append(f"{name}: {exc}")
        except Exception as exc:  # corrupt/unsupported images fail gracefully per-check
            entry["error"] = f"{type(exc).__name__}: {exc}"
            entry["passed"] = False
            report["errors"].append(f"{name}: {entry['error']}")
        report["checks"].append(entry)
        if entry["passed"]:
            report["passed"] += 1
    report["failed"] = report["total"] - report["passed"]
    if report["total"] == 0:
        report["errors"].append("ownership manifest has no checks")
    report["allPass"] = bool(report["total"] > 0 and report["total"] == report["passed"] and not report["errors"])
    return report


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


def _emit_report(report: dict, out: Path | None) -> None:
    if out:
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(json.dumps(report, indent=2, ensure_ascii=False))


def main() -> int:
    _configure_stdio_utf8()
    ap = argparse.ArgumentParser(
        description="Verify pixel-locked variants (anchor MAE + FFT phase shift), layer overlap heatmap and 4-class ownership masks.",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=__doc__,
    )
    ap.add_argument("--base", type=Path, help="Base master image (e.g. generated/base_neutral.png); optional with --character-dir")
    ap.add_argument("variants", nargs="*", type=Path, help="Variant images to check (base itself is skipped)")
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
    ap.add_argument("--character-dir", type=Path, help="Character folder with rig.json for the layer overlap heatmap")
    ap.add_argument("--overlap-out", type=Path, help="Overlap heatmap PNG path (default <character-dir>/export/overlap.png)")
    ap.add_argument("--overlap-alpha", type=int, default=128, help="Alpha threshold 1..255 counted as layer coverage (default 128)")
    ap.add_argument("--overlap-top-n", type=int, default=10, help="Number of top overlap pairs to report (default 10)")
    ap.add_argument("--ownership-manifest", type=Path, help="JSON manifest of 4-class ownership mask checks")
    ap.add_argument("--quiet", action="store_true", help="Suppress human-readable table on stderr")
    args = ap.parse_args()

    if not args.base and not args.character_dir and not args.ownership_manifest:
        _emit_report(
            {"ok": False, "allPass": False, "error": "specify --base with variants, --character-dir, or --ownership-manifest"},
            args.out,
        )
        return 1

    report: dict = {"ok": True}
    extra_ok = True

    # ---- Pixel-lock mode (100% backward compatible) ----
    if args.base:
        if not args.base.exists():
            print(json.dumps({"ok": False, "allPass": False, "error": f"base image not found: {args.base}"}))
            return 1
        try:
            base = load_rgb_f32(args.base)
        except Exception as exc:
            print(
                json.dumps(
                    {"ok": False, "allPass": False, "error": f"failed to read base image: {exc}"},
                    ensure_ascii=False,
                )
            )
            return 1
        if args.scope == "foreground":
            fg = dilate_bool(base.min(axis=2) < 244.0, 6)
        else:
            fg = np.ones(base.shape[:2], dtype=bool)

        regions: dict[str, list] = {}
        if args.regions:
            try:
                regions = json.loads(args.regions.read_text(encoding="utf-8"))
                if not isinstance(regions, dict):
                    raise ValueError("regions JSON must be an object")
            except Exception as exc:
                print(json.dumps({"ok": False, "allPass": False, "error": f"invalid --regions file: {exc}"}, ensure_ascii=False))
                return 1
        extra: dict[str, list] = {}
        for item in args.exclude:
            stem, _, box = item.partition(":")
            try:
                extra.setdefault(stem, []).append(parse_box(box))
            except (ValueError, argparse.ArgumentTypeError) as exc:
                print(json.dumps({"ok": False, "allPass": False, "error": f"invalid --exclude value: {exc}"}, ensure_ascii=False))
                return 1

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
            try:
                entries.append(
                    check_variant(base, fg, path, boxes_for(path.stem, regions, extra), args.threshold, args.max_shift)
                )
            except Exception as exc:
                entries.append(
                    (
                        {
                            "variant": path.name,
                            "status": "FAIL",
                            "reason": f"failed to read variant: {exc}",
                            "mae": None,
                            "shift": None,
                        },
                        None,
                        None,
                    )
                )

        results = [e[0] for e in entries]
        all_pass = all(r["status"] == "PASS" for r in results)
        report.update(
            ok=all_pass,
            base=str(args.base),
            threshold=args.threshold,
            maxShiftPx=args.max_shift,
            allPass=all_pass,
            results=results,
        )
        if args.contact_sheet:
            try:
                write_contact_sheet(base, entries, args.contact_sheet)
                report["contactSheet"] = str(args.contact_sheet)
            except Exception as exc:
                report["ok"] = False
                report["allPass"] = False
                report["error"] = f"failed to write contact sheet: {exc}"
        if not args.quiet:
            print(f"\n{'STATUS':6}  {'MAE':>7}  {'SHIFT':>7}  VARIANT / REASON", file=sys.stderr)
            for r in results:
                mae_s = f"{r['mae']:.2f}" if r.get("mae") is not None else "-"
                sh_s = f"{r['shift']['magnitude']:.2f}" if r.get("shift") else "-"
                print(f"{r['status']:6}  {mae_s:>7}  {sh_s:>7}  {r['variant']}  ({r['reason']})", file=sys.stderr)
        if report["allPass"] is False:
            extra_ok = False

    # ---- Layer overlap heatmap mode ----
    if args.character_dir:
        try:
            overlap = check_layer_overlaps(
                args.character_dir,
                overlap_out=args.overlap_out,
                overlap_alpha=args.overlap_alpha,
                top_n=args.overlap_top_n,
            )
        except Exception as exc:  # defensive: never crash with an uncaught traceback
            overlap = {
                "ok": False,
                "errors": [f"{type(exc).__name__}: {exc}"],
                "coveredPixels": 0,
                "overlapPixels": 0,
                "overlapRatio": 0.0,
                "maxStackDepth": 0,
                "overlapImage": None,
                "topOverlapPairs": [],
            }
        report["overlap"] = overlap
        report["overlapRatio"] = overlap.get("overlapRatio", 0.0)
        report["topOverlapPairs"] = overlap.get("topOverlapPairs", [])
        if not overlap.get("ok"):
            extra_ok = False

    # ---- 4-class ownership mask mode ----
    if args.ownership_manifest:
        try:
            ownership = verify_layer_ownership(args.ownership_manifest)
        except Exception as exc:  # defensive
            ownership = {
                "manifest": str(args.ownership_manifest),
                "allPass": False,
                "total": 0,
                "passed": 0,
                "failed": 0,
                "checks": [],
                "errors": [f"{type(exc).__name__}: {exc}"],
            }
        report["ownership"] = ownership
        if not ownership.get("allPass"):
            extra_ok = False

    report["allPass"] = bool(extra_ok and report.get("allPass", True))
    report["ok"] = bool(report["allPass"])
    if args.out:
        try:
            args.out.parent.mkdir(parents=True, exist_ok=True)
            args.out.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        except OSError as exc:
            report["ok"] = False
            report["allPass"] = False
            report["error"] = f"failed to write --out report: {exc}"
    print(json.dumps(report, indent=2, ensure_ascii=False))
    return 0 if report["allPass"] else 1


if __name__ == "__main__":
    sys.exit(main())
