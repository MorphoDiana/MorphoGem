#!/usr/bin/env python3
"""Pack every rig.json layer into a Live2D Cubism or PSD2Live-ready layered PSD (MIT License).

Reads `<character-dir>/rig.json` and `layers/*.png`, writes
`<character-dir>/export/<characterId>-cubism.psd` (or `<characterId>-psd2live.psd` when
`--preset psd2live`), re-opens it with `psd-tools` to verify layer count & canvas dimensions,
and optionally renders a composite check PNG.

Presets:
  * `standard` (default): Grouped bottom-to-top folders by `group` (lowest `zIndex` first),
    layer names use `cubismId` (falling back to `id`). 100% Kinetic2D Rig Contract v1.0.
  * `psd2live`: Flat top-level pixel layers (canonical names for PSD2Live auto-rigging),
    mapping common Live2D layer IDs to official PSD2Live `PSD_LAYER_SPEC` names (`face`,
    `eyewhite_r`, `irides_r`, `eyelash_r`, `eye close_r`, `mouth close`, `mouth open`,
    `tongue`, `front hair`, `back hair`, `topwear`, `bottomwear`, `handwear_r`, `facedetail`).
    Filters out rest-invisible MorphoGem-only auxiliary differential variants (e.g. `eye_*_smile`,
    `mouth_o`) unless `--all-visible`, preventing permanent `unknown` ghost overlays in `.moc3`.

Graceful degradation: if `psd-tools` is not installed, emits a clean, actionable JSON error
with the install command instead of crashing on import.

Examples:
  python scripts/live2d/pack_cubism_psd.py --character-dir ./my-char
  python scripts/live2d/pack_cubism_psd.py --character-dir ./my-char --preset psd2live --all-visible
  python scripts/live2d/pack_cubism_psd.py --character-dir ./my-char --out ./out.psd --no-composite
"""

from __future__ import annotations

import argparse
import json
import math
import re
import sys
from collections import OrderedDict
from pathlib import Path

from PIL import Image

try:
    from psd_tools import PSDImage
    from psd_tools.api.layers import Group, PixelLayer
    from psd_tools.constants import BlendMode, Compression
    _HAS_PSD_TOOLS = True
    _BLEND_MODES = {
        "normal": BlendMode.NORMAL,
        "multiply": BlendMode.MULTIPLY,
        "screen": BlendMode.SCREEN,
    }
except ImportError:
    PSDImage = None
    Group = None
    PixelLayer = None
    BlendMode = None
    Compression = None
    _HAS_PSD_TOOLS = False
    _BLEND_MODES = {}


# Official PSD2Live layer-name mapping (matches PSD2Live `docs/zh/spec/PSD_LAYER_SPEC.md`).
# Critical: `irides_r/l` (NOT `EyeBall_R/L`), spaces in `front hair` / `back hair` / `eye close_r` /
# `mouth open` / `mouth close`, `topwear` / `bottomwear` / `handwear_r/l`, `facedetail`, `tongue`.
PSD2LIVE_EXACT_MAP: dict[str, str] = {
    "hair_back": "back hair",
    "hair_back_r": "back hair_r",
    "hair_back_l": "back hair_l",
    "twintail_r": "back hair_r",
    "twintail_l": "back hair_l",
    "face_base": "face",
    "face": "face",
    "head_base": "face",
    "neck": "neck",
    "torso": "topwear",
    "torso_clean": "topwear",
    "body": "topwear",
    "body_base": "topwear",
    "body_core": "topwear",
    "topwear": "topwear",
    "skirt": "bottomwear",
    "skirt_legs": "bottomwear",
    "bottomwear": "bottomwear",
    "ear_r": "ears_r",
    "ear_l": "ears_l",
    "earring_r": "earwear_r",
    "earring_l": "earwear_l",
    "earwear_r": "earwear_r",
    "earwear_l": "earwear_l",
    "leg_r": "legwear_r",
    "leg_l": "legwear_l",
    "legs": "legwear",
    "foot_r": "footwear_r",
    "foot_l": "footwear_l",
    "eye_r_white": "eyewhite_r",
    "eye_l_white": "eyewhite_l",
    "eye_r_sclera": "eyewhite_r",
    "eye_l_sclera": "eyewhite_l",
    "eye_r_iris": "irides_r",
    "eye_l_iris": "irides_l",
    "eye_r_pupil": "irides_r",
    "eye_l_pupil": "irides_l",
    "eye_r_ball": "irides_r",
    "eye_l_ball": "irides_l",
    "eye_r_highlight": "irides highlight_r",
    "eye_l_highlight": "irides highlight_l",
    "eye_r_lash": "eyelash_r",
    "eye_l_lash": "eyelash_l",
    "eye_r_eyelash": "eyelash_r",
    "eye_l_eyelash": "eyelash_l",
    "eye_r_upper_lid": "eyelash_r",
    "eye_l_upper_lid": "eyelash_l",
    "eye_r_lid": "eyelash_r",
    "eye_l_lid": "eyelash_l",
    "eye_r_lower_lash": "eyelash lower_r",
    "eye_l_lower_lash": "eyelash lower_l",
    "eye_r_lash_lower": "eyelash lower_r",
    "eye_l_lash_lower": "eyelash lower_l",
    "eye_r_crease": "eyelash lid_r",
    "eye_l_crease": "eyelash lid_l",
    "eye_r_double_lid": "eyelash lid_r",
    "eye_l_double_lid": "eyelash lid_l",
    "eye_r_eyelid_crease": "eyelash lid_r",
    "eye_l_eyelid_crease": "eyelash lid_l",
    "eye_r_lid_shadow": "eyelash shadow_r",
    "eye_l_lid_shadow": "eyelash shadow_l",
    "eye_r_closed": "eye close_r",
    "eye_l_closed": "eye close_l",
    "eye_r_close": "eye close_r",
    "eye_l_close": "eye close_l",
    "eye_r_smile": "eye_smile_r",
    "eye_l_smile": "eye_smile_l",
    "eye_r_squint": "eye_smile_r",
    "eye_l_squint": "eye_smile_l",
    "eye_r_happy": "eye_smile_r",
    "eye_l_happy": "eye_smile_l",
    "eyelid_skin_r": "eyelash eye-detail_r",
    "eyelid_skin_l": "eyelash eye-detail_l",
    "eye_r_eyelid_skin": "eyelash eye-detail_r",
    "eye_l_eyelid_skin": "eyelash eye-detail_l",
    "brow_r": "eyebrow_r",
    "brow_l": "eyebrow_l",
    "eyebrow_r": "eyebrow_r",
    "eyebrow_l": "eyebrow_l",
    "nose": "nose",
    "mouth_closed": "mouth",
    "mouth_neutral": "mouth",
    "mouth": "mouth",
    "mouth_a": "mouth open",
    "mouth_open": "mouth open",
    "mouth_cavity": "mouth open",
    "mouth_tongue": "tongue",
    "tongue": "tongue",
    "mouth_teeth_upper": "tooth-t",
    "teeth_upper": "tooth-t",
    "tooth_t": "tooth-t",
    "mouth_teeth_lower": "tooth-b",
    "teeth_lower": "tooth-b",
    "tooth_b": "tooth-b",
    "mouth_o": "mouth_o",
    "mouth_i": "mouth_i",
    "mouth_u": "mouth_u",
    "mouth_e": "mouth_e",
    "mouth_smile": "mouth_smile",
    "hair_front": "front hair",
    "bangs": "front hair",
    "hair_side_r": "front hair side_r",
    "hair_side_l": "front hair side_l",
    "ahoge": "front hair 2",
    "blush": "facedetail",
    "cheek": "facedetail",
    "cheeks": "facedetail",
    "blush_r": "facedetail_r",
    "blush_l": "facedetail_l",
    "cheek_r": "facedetail_r",
    "cheek_l": "facedetail_l",
    "hat": "headwear",
    "headwear": "headwear",
    "glasses": "eyewear",
    "eyewear": "eyewear",
    "scarf": "neckwear",
    "collar": "neckwear",
    "neckwear": "neckwear",
    "tail": "tail",
    "wing_r": "wings_r",
    "wing_l": "wings_l",
}

# MorphoGem-only auxiliary differential variants not recognized as native PSD2Live tags.
# When invisible at default rest parameters (opacity ~= 0 or defaultVisible=False), skipping
# them in `--preset psd2live` prevents PSD2Live from baking them as permanent `unknown` overlays.
_PSD2LIVE_AUX_DIFF_IDS: set[str] = {
    "eye_r_smile",
    "eye_l_smile",
    "eye_r_squint",
    "eye_l_squint",
    "eye_r_happy",
    "eye_l_happy",
    "mouth_o",
    "mouth_i",
    "mouth_u",
    "mouth_e",
    "mouth_smile",
}

_NATIVE_DIFFERENTIALS = {"mouth open", "mouth close", "tongue", "tooth-t", "tooth-b", "eye close_r", "eye close_l"}


def _effective_tag(ldef: dict) -> str:
    explicit = ldef.get("psd2liveName")
    if isinstance(explicit, str) and explicit.strip():
        return explicit.strip().lower()
    lid = str(ldef.get("id") or "").strip().lower()
    return PSD2LIVE_EXACT_MAP.get(lid, lid)


def _finite_number(value: object) -> float | None:
    if isinstance(value, bool):
        return None
    try:
        n = float(value)
    except (ValueError, TypeError, OverflowError):
        return None
    return n if math.isfinite(n) else None


def _eval_piecewise_binding(value: float, inp: list, out: list) -> float | None:
    if not isinstance(inp, list) or not isinstance(out, list) or len(inp) != len(out) or not inp:
        return None
    inp = [_finite_number(x) for x in inp]
    out = [_finite_number(x) for x in out]
    if None in inp or None in out:
        return None
    if inp[0] > inp[-1]:
        inp.reverse()
        out.reverse()
    if any(a >= b for a, b in zip(inp, inp[1:])):
        return None
    if len(inp) == 1:
        return float(out[0])
    if value <= float(inp[0]):
        return float(out[0])
    if value >= float(inp[-1]):
        return float(out[-1])
    for i in range(len(inp) - 1):
        x0, x1 = float(inp[i]), float(inp[i + 1])
        if x0 <= value <= x1:
            t = 0.0 if abs(x1 - x0) < 1e-9 else (value - x0) / (x1 - x0)
            return float(out[i]) + (float(out[i + 1]) - float(out[i])) * t
    return float(out[-1])


def _is_rest_invisible_aux_diff(ldef: dict, default_params: dict[str, float]) -> bool:
    """Return True if a MorphoGem-only auxiliary differential layer is invisible at rest."""
    lid = str(ldef.get("id") or "").strip().lower()
    explicit = ldef.get("psd2liveName")
    if isinstance(explicit, str) and explicit.strip():
        return False
    if lid not in _PSD2LIVE_AUX_DIFF_IDS:
        return False
    if not bool(ldef.get("defaultVisible", True)):
        return True
    opacity = _finite_number(ldef.get("defaultOpacity"))
    if opacity is not None and opacity <= 0.01:
        return True
    for b in ldef.get("bindings") or []:
        if not isinstance(b, dict) or b.get("property") != "opacity":
            continue
        pname = str(b.get("param") or "")
        pval = _finite_number(default_params.get(pname))
        if pval is None:
            continue
        eval_op = _eval_piecewise_binding(pval, b.get("inputRange") or [], b.get("outputRange") or [])
        if eval_op is not None and eval_op <= 0.01:
            return True
    return False


def _resolve_psd2live_layer_opacity(ldef: dict, mapped_name: str) -> int:
    """Only native motion channels can hide the promoted mesh again at rest."""
    default_op = _finite_number(ldef.get("defaultOpacity", 1.0))
    if default_op is None:
        raise ValueError("Invalid defaultOpacity")
    if default_op > 0.01 or mapped_name.strip().lower() not in _NATIVE_DIFFERENTIALS:
        return round(max(0.0, min(1.0, default_op)) * 255)
    peak_op = 0.0
    for b in ldef.get("bindings") or []:
        if not isinstance(b, dict) or b.get("property") != "opacity":
            continue
        out_range = b.get("outputRange")
        if isinstance(out_range, list):
            for value in out_range:
                peak_op = max(peak_op, min(1.0, _finite_number(value) or 0.0))
    resolved = peak_op if peak_op > 0 else 1.0
    return max(1, min(255, int(round(resolved * 255.0))))


def map_psd2live_layer_name(
    ldef: dict,
    used_names: set[str],
    *,
    has_open_mouth: bool = False,
) -> str:
    """Map a rig.json layer definition to an official PSD2Live-recognized layer name."""
    explicit = ldef.get("psd2liveName")
    if isinstance(explicit, str) and explicit.strip():
        base_name = explicit.strip()
    else:
        lid = str(ldef.get("id") or "").strip().lower()
        if lid in ("mouth_closed", "mouth_neutral") and has_open_mouth:
            base_name = "mouth close"
        elif lid in PSD2LIVE_EXACT_MAP:
            base_name = PSD2LIVE_EXACT_MAP[lid]
        elif re.match(r"^arm_r(?:$|_)", lid):
            suffix = lid[5:].lstrip("_")
            base_name = "handwear_r" if ("handwear_r" not in used_names or not suffix) else f"handwear {suffix}_r"
        elif re.match(r"^arm_l(?:$|_)", lid):
            suffix = lid[5:].lstrip("_")
            base_name = "handwear_l" if ("handwear_l" not in used_names or not suffix) else f"handwear {suffix}_l"
        elif re.match(r"^leg_r(?:$|_)", lid):
            suffix = lid[5:].lstrip("_")
            base_name = "legwear_r" if ("legwear_r" not in used_names or not suffix) else f"legwear {suffix}_r"
        elif re.match(r"^leg_l(?:$|_)", lid):
            suffix = lid[5:].lstrip("_")
            base_name = "legwear_l" if ("legwear_l" not in used_names or not suffix) else f"legwear {suffix}_l"
        else:
            raw = str(ldef.get("cubismId") or ldef.get("id") or "Layer").strip()
            base_name = raw[7:] if raw.startswith("ArtMesh") and len(raw) > 7 else raw

    candidate = base_name
    if candidate in used_names:
        idx = 2
        while f"{base_name} {idx}" in used_names:
            idx += 1
        candidate = f"{base_name} {idx}"
    used_names.add(candidate)
    return candidate


def _configure_stdio_utf8() -> None:
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8", errors="replace")
            except Exception:
                pass


class MissingDependencyError(RuntimeError):
    """Raised when psd-tools is not installed in the active Python environment."""


def _resolve_layer_src(character_dir: Path, raw_src: object, layer_id: str = "") -> Path:
    """Resolve a layer `src` from rig.json and ensure it stays strictly inside `character_dir`."""
    if not isinstance(raw_src, str) or not raw_src.strip():
        raise ValueError(f"Layer {layer_id!r} has an empty or invalid 'src' path")
    if "\x00" in raw_src:
        raise ValueError(f"Layer {layer_id!r} 'src' contains a NUL byte")
    src_path = Path(raw_src)
    if src_path.is_absolute() or src_path.drive:
        raise ValueError(f"Layer {layer_id!r} 'src' must be a relative path inside character_dir: {raw_src!r}")
    base_dir = character_dir.resolve()
    resolved = (base_dir / src_path).resolve()
    try:
        resolved.relative_to(base_dir)
    except ValueError as exc:
        raise ValueError(
            f"Layer {layer_id!r} 'src' escapes character_dir ({base_dir}): {raw_src!r}"
        ) from exc
    if resolved == base_dir:
        raise ValueError(f"Layer {layer_id!r} 'src' points to character_dir itself: {raw_src!r}")
    return resolved


def _check_size(width: int, height: int, label: str) -> None:
    if min(width, height) < 1 or max(width, height) > 30000 or width * height > 32 * 1024 * 1024:
        raise ValueError(f"Invalid or oversized {label}: {width}x{height}")


def pack(
    character_dir: Path,
    out_path: Path | None = None,
    composite: bool = True,
    preset: str = "standard",
    all_visible: bool = False,
) -> dict:
    if not _HAS_PSD_TOOLS or PSDImage is None:
        raise MissingDependencyError(
            "psd-tools is required to pack Live2D Cubism PSD files. "
            "Install it with: python -m pip install psd-tools"
        )

    preset_norm = str(preset or "standard").strip().lower()
    if preset_norm not in ("standard", "psd2live"):
        raise ValueError(f"Unsupported preset {preset!r}; expected 'standard' or 'psd2live'")

    rig_path = character_dir / "rig.json"
    if not rig_path.exists():
        raise FileNotFoundError(f"rig.json not found at {rig_path}")

    rig = json.loads(rig_path.read_text(encoding="utf-8"))
    char_id = rig["characterId"]
    if (
        not isinstance(char_id, str)
        or not char_id.strip()
        or char_id.strip() == "."
        or ".." in char_id
        or re.search(r'[\\/:\x00-\x1f]', char_id)
    ):
        raise ValueError(f"Invalid characterId for PSD output: {char_id!r}")
    width, height = int(rig["canvas"]["width"]), int(rig["canvas"]["height"])

    _check_size(width, height, "canvas")
    layers = sorted(rig.get("layers", []), key=lambda l: l["zIndex"])
    if not layers:
        raise ValueError("rig.json contains no layers to pack")

    resolved_srcs: list[tuple[dict, Path]] = []
    missing: list[str] = []
    for ldef in layers:
        lid = str(ldef.get("id") or "")
        rpath = _resolve_layer_src(character_dir, ldef.get("src"), lid)
        resolved_srcs.append((ldef, rpath))
        if not rpath.is_file():
            missing.append(str(ldef.get("src")))
    if missing:
        raise FileNotFoundError(
            f"Missing layer PNGs: {', '.join(missing[:8])}{' ...' if len(missing) > 8 else ''}"
        )
    resolved_by_obj = {id(ldef): rpath for ldef, rpath in resolved_srcs}

    psd = PSDImage.new(mode="RGBA", size=(width, height), color=(0, 0, 0, 0), depth=8)
    total = 0
    resized: list[str] = []
    hidden_layers: list[str] = []
    skipped_aux_diff: list[str] = []
    layer_name_map: dict[str, str] = {}
    used_names: set[str] = set()
    default_params: dict[str, float] = {
        str(p["id"]): value
        for p in (rig.get("parameters") or [])
        if isinstance(p, dict) and p.get("id") and (value := _finite_number(p.get("default"))) is not None
    }
    has_open_mouth = any(
        _effective_tag(l) == "mouth open"
        for l in layers
    )

    def _add_pixel_layer(parent, ldef: dict, layer_name: str) -> None:
        nonlocal total
        layer_path = resolved_by_obj.get(id(ldef)) or _resolve_layer_src(
            character_dir, ldef.get("src"), str(ldef.get("id") or "")
        )
        bbox = ldef["bbox"]
        bw, bh = int(round(bbox["width"])), int(round(bbox["height"]))
        _check_size(bw, bh, "layer bbox")
        with Image.open(layer_path) as source:
            _check_size(*source.size, "layer texture")
            img = source.convert("RGBA")
        if img.size != (bw, bh):
            resized.append(ldef["id"])
            img = img.resize((bw, bh), Image.Resampling.LANCZOS)

        pl = PixelLayer.frompil(
            img,
            parent,
            name=layer_name,
            top=int(round(bbox["y"])),
            left=int(round(bbox["x"])),
            compression=Compression.RLE,
        )
        default_vis = bool(ldef.get("defaultVisible", True))
        if not default_vis:
            hidden_layers.append(ldef["id"])
        pl.visible = True if all_visible else default_vis
        if preset_norm == "psd2live":
            pl.opacity = _resolve_psd2live_layer_opacity(ldef, layer_name)
        else:
            pl.opacity = max(0, min(255, int(round(float(ldef.get("defaultOpacity", 1.0)) * 255.0))))
        pl.blend_mode = _BLEND_MODES.get(ldef.get("blendMode", "normal"), BlendMode.NORMAL)
        layer_name_map[ldef["id"]] = layer_name
        total += 1

    if preset_norm == "psd2live":
        # Flat top-level structure yields the highest recognition accuracy in PSD2Live.
        for ldef in layers:
            if not all_visible and _is_rest_invisible_aux_diff(ldef, default_params):
                skipped_aux_diff.append(str(ldef.get("id") or ""))
                continue
            lname = map_psd2live_layer_name(ldef, used_names, has_open_mouth=has_open_mouth)
            _add_pixel_layer(psd, ldef, lname)
    else:
        groups: OrderedDict[str, list[dict]] = OrderedDict()
        for layer in layers:
            groups.setdefault(layer.get("group") or "Ungrouped", []).append(layer)
        ordered = sorted(groups.items(), key=lambda kv: min(l["zIndex"] for l in kv[1]))

        for group_name, group_layers in ordered:
            folder = Group.new(psd, name=group_name, open_folder=True)
            folder.visible = True
            for ldef in group_layers:
                lname = ldef.get("cubismId") or ldef["id"]
                _add_pixel_layer(folder, ldef, lname)

    export_dir = character_dir / "export"
    if export_dir.is_symlink() or export_dir.resolve().parent != character_dir.resolve():
        raise ValueError("PSD export directory escapes character_dir")
    if out_path is None or composite:
        export_dir.mkdir(parents=True, exist_ok=True)
    default_filename = f"{char_id}-psd2live.psd" if preset_norm == "psd2live" else f"{char_id}-cubism.psd"
    out = out_path or (export_dir / default_filename)
    if out_path is None and (out.is_symlink() or out.resolve().parent != export_dir.resolve()):
        raise ValueError(f"Refusing linked or out-of-bounds default PSD output: {out}")
    out.parent.mkdir(parents=True, exist_ok=True)
    psd.save(str(out))

    reopened = PSDImage.open(str(out))
    group_count = sum(1 for layer in reopened if layer.is_group())
    pixel_count = sum(1 for layer in reopened.descendants() if not layer.is_group())
    if composite:
        comp = reopened.composite()
        if comp is not None:
            comp_name = (
                f"{char_id}-psd2live-composite-check.png"
                if preset_norm == "psd2live"
                else f"{char_id}-psd-composite-check.png"
            )
            comp_path = export_dir / comp_name
            if comp_path.is_symlink() or comp_path.resolve().parent != export_dir.resolve():
                raise ValueError(f"Refusing linked or out-of-bounds composite output: {comp_path}")
            comp.save(str(comp_path), format="PNG")

    try:
        rel = out.resolve().relative_to(character_dir.resolve()).as_posix()
    except ValueError:
        rel = str(out)

    verified = bool(pixel_count == total and reopened.width == width and reopened.height == height)
    result: dict = {
        "ok": verified,
        "preset": preset_norm,
        "allVisible": bool(all_visible),
        "path": rel,
        "fileSizeBytes": out.stat().st_size,
        "layerCount": pixel_count,
        "groupCount": group_count,
        "canvas": {"width": reopened.width, "height": reopened.height},
        "verified": verified,
        "resizedLayers": resized,
        "skippedAuxDifferentialLayers": skipped_aux_diff,
        "layerNameMap": layer_name_map,
    }
    if preset_norm == "psd2live" and hidden_layers and not all_visible:
        result["hiddenLayers"] = hidden_layers
        result["hiddenLayerWarning"] = (
            f"{len(hidden_layers)} differential/hidden layer(s) ({', '.join(hidden_layers[:8])}"
            f"{' ...' if len(hidden_layers) > 8 else ''}) have defaultVisible=false; "
            "PSD2Live skips hidden PSD layers by default. Re-run with --all-visible if you want PSD2Live to import them."
        )
    return result


def main() -> int:
    _configure_stdio_utf8()
    ap = argparse.ArgumentParser(
        description="Pack rig.json layers into a grouped Live2D Cubism PSD or flat PSD2Live-ready PSD.",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=__doc__,
    )
    ap.add_argument("--character-dir", required=True, type=Path, help="Character folder containing rig.json")
    ap.add_argument("--out", type=Path, help="Output PSD path (default: export/<characterId>-cubism.psd)")
    ap.add_argument(
        "--preset",
        choices=["standard", "psd2live"],
        default="standard",
        help="PSD layout preset: 'standard' (Cubism grouped folders) or 'psd2live' (flat canonical English names)",
    )
    ap.add_argument(
        "--all-visible",
        action="store_true",
        help="Force all PSD layers visible (recommended when compiling hidden differential layers with PSD2Live)",
    )
    ap.add_argument("--no-composite", action="store_true", help="Skip rendering the composite check PNG")
    args = ap.parse_args()

    try:
        info = pack(
            args.character_dir,
            args.out,
            composite=not args.no_composite,
            preset=args.preset,
            all_visible=args.all_visible,
        )
    except MissingDependencyError as exc:
        print(
            json.dumps(
                {
                    "ok": False,
                    "verified": False,
                    "missingDependency": "psd-tools",
                    "error": str(exc),
                    "fix": "python -m pip install psd-tools",
                },
                indent=2,
                ensure_ascii=False,
            )
        )
        return 1
    except (FileNotFoundError, KeyError, ValueError) as exc:
        print(json.dumps({"ok": False, "verified": False, "error": str(exc)}, indent=2, ensure_ascii=False))
        return 1

    if info["resizedLayers"]:
        print(
            f"WARNING: PNG size != bbox, resized: {', '.join(info['resizedLayers'])}",
            file=sys.stderr,
        )
    if info.get("hiddenLayerWarning"):
        print(f"WARNING: {info['hiddenLayerWarning']}", file=sys.stderr)
    print(json.dumps(info, indent=2, ensure_ascii=False))
    return 0 if info["verified"] else 1


if __name__ == "__main__":
    sys.exit(main())
