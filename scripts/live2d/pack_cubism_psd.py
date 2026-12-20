#!/usr/bin/env python3
"""Pack every rig.json layer into a Live2D Cubism or PSD2Live-ready layered PSD (MIT License).

Reads `<character-dir>/rig.json` and `layers/*.png`, writes
`<character-dir>/export/<characterId>-cubism.psd` (or `<characterId>-psd2live.psd` when
`--preset psd2live`), re-opens it with `psd-tools` to verify layer count & canvas dimensions,
and optionally renders a composite check PNG.

Presets:
  * `standard` (default): Grouped bottom-to-top folders by `group` (lowest `zIndex` first),
    layer names use `cubismId` (falling back to `id`). 100% Kinetic2D Rig Contract v1.0.
  * `psd2live`: Flat top-level pixel layers (best recognition rate for PSD2Live auto-rigging),
    mapping common Live2D layer IDs to canonical PSD2Live English names (`Face`, `EyeWhite_R`,
    `EyeBall_R`, `EyelidSkin_R`, `Mouth`, `MouthOpen`, `HairFront`, `HairBack`, etc.).
    Warns via `hiddenLayerWarning` when differential layers are hidden unless `--all-visible`.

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


PSD2LIVE_EXACT_MAP: dict[str, str] = {
    "hair_back": "HairBack",
    "hair_back_r": "HairBack_R",
    "hair_back_l": "HairBack_L",
    "twintail_r": "HairBack_R",
    "twintail_l": "HairBack_L",
    "face_base": "Face",
    "face": "Face",
    "head_base": "Face",
    "neck": "Neck",
    "torso": "Body",
    "torso_clean": "Body",
    "body": "Body",
    "body_base": "Body",
    "body_core": "Body",
    "ear_r": "Ear_R",
    "ear_l": "Ear_L",
    "leg_r": "Leg_R",
    "leg_l": "Leg_L",
    "legs": "Legs",
    "eye_r_white": "EyeWhite_R",
    "eye_l_white": "EyeWhite_L",
    "eye_r_sclera": "EyeWhite_R",
    "eye_l_sclera": "EyeWhite_L",
    "eye_r_iris": "EyeBall_R",
    "eye_l_iris": "EyeBall_L",
    "eye_r_pupil": "EyeBall_R",
    "eye_l_pupil": "EyeBall_L",
    "eye_r_ball": "EyeBall_R",
    "eye_l_ball": "EyeBall_L",
    "eye_r_highlight": "EyeHighlight_R",
    "eye_l_highlight": "EyeHighlight_L",
    "eye_r_lash": "EyeLash_R",
    "eye_l_lash": "EyeLash_L",
    "eye_r_eyelash": "EyeLash_R",
    "eye_l_eyelash": "EyeLash_L",
    "eye_r_upper_lid": "EyeLash_R",
    "eye_l_upper_lid": "EyeLash_L",
    "eye_r_lid": "EyeLash_R",
    "eye_l_lid": "EyeLash_L",
    "eye_r_closed": "EyeClose_R",
    "eye_l_closed": "EyeClose_L",
    "eye_r_close": "EyeClose_R",
    "eye_l_close": "EyeClose_L",
    "eye_r_smile": "EyeSmile_R",
    "eye_l_smile": "EyeSmile_L",
    "eye_r_squint": "EyeSmile_R",
    "eye_l_squint": "EyeSmile_L",
    "eye_r_happy": "EyeSmile_R",
    "eye_l_happy": "EyeSmile_L",
    "eyelid_skin_r": "EyelidSkin_R",
    "eyelid_skin_l": "EyelidSkin_L",
    "eye_r_eyelid_skin": "EyelidSkin_R",
    "eye_l_eyelid_skin": "EyelidSkin_L",
    "brow_r": "Brow_R",
    "brow_l": "Brow_L",
    "eyebrow_r": "Brow_R",
    "eyebrow_l": "Brow_L",
    "nose": "Nose",
    "mouth_closed": "Mouth",
    "mouth_neutral": "Mouth",
    "mouth": "Mouth",
    "mouth_a": "MouthOpen",
    "mouth_open": "MouthOpen",
    "mouth_o": "MouthO",
    "mouth_i": "MouthI",
    "mouth_u": "MouthU",
    "mouth_e": "MouthE",
    "mouth_smile": "MouthSmile",
    "hair_front": "HairFront",
    "bangs": "HairFront",
    "hair_side_r": "HairSide_R",
    "hair_side_l": "HairSide_L",
    "blush": "Cheek",
    "cheek": "Cheek",
    "cheeks": "Cheek",
    "blush_r": "Cheek_R",
    "blush_l": "Cheek_L",
    "cheek_r": "Cheek_R",
    "cheek_l": "Cheek_L",
    "ahoge": "Ahoge",
    "tail": "Tail",
    "wing_r": "Wing_R",
    "wing_l": "Wing_L",
}


def map_psd2live_layer_name(ldef: dict, used_names: set[str]) -> str:
    """Map a rig.json layer definition to a canonical PSD2Live-recognized English layer name."""
    explicit = ldef.get("psd2liveName")
    if isinstance(explicit, str) and explicit.strip():
        base_name = explicit.strip()
    else:
        lid = str(ldef.get("id") or "").strip().lower()
        if lid in PSD2LIVE_EXACT_MAP:
            base_name = PSD2LIVE_EXACT_MAP[lid]
        elif re.match(r"^arm_r(?:$|_)", lid):
            suffix = lid[5:].lstrip("_")
            base_name = "Arm_R" if ("Arm_R" not in used_names or not suffix) else f"Arm_R_{suffix}"
        elif re.match(r"^arm_l(?:$|_)", lid):
            suffix = lid[5:].lstrip("_")
            base_name = "Arm_L" if ("Arm_L" not in used_names or not suffix) else f"Arm_L_{suffix}"
        elif re.match(r"^leg_r(?:$|_)", lid):
            suffix = lid[5:].lstrip("_")
            base_name = "Leg_R" if ("Leg_R" not in used_names or not suffix) else f"Leg_R_{suffix}"
        elif re.match(r"^leg_l(?:$|_)", lid):
            suffix = lid[5:].lstrip("_")
            base_name = "Leg_L" if ("Leg_L" not in used_names or not suffix) else f"Leg_L_{suffix}"
        else:
            raw = str(ldef.get("cubismId") or ldef.get("id") or "Layer").strip()
            base_name = raw[7:] if raw.startswith("ArtMesh") and len(raw) > 7 else raw

    candidate = base_name
    if candidate in used_names:
        idx = 2
        while f"{base_name}_{idx}" in used_names:
            idx += 1
        candidate = f"{base_name}_{idx}"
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
        or char_id.strip() in (".", "..")
        or ".." in char_id
        or re.search(r'[\\/:\x00-\x1f]', char_id)
    ):
        raise ValueError(f"Invalid characterId for PSD output: {char_id!r}")
    width, height = int(rig["canvas"]["width"]), int(rig["canvas"]["height"])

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
    layer_name_map: dict[str, str] = {}
    used_names: set[str] = set()

    def _add_pixel_layer(parent, ldef: dict, layer_name: str) -> None:
        nonlocal total
        layer_path = resolved_by_obj.get(id(ldef)) or _resolve_layer_src(
            character_dir, ldef.get("src"), str(ldef.get("id") or "")
        )
        img = Image.open(layer_path).convert("RGBA")
        bbox = ldef["bbox"]
        bw, bh = int(round(bbox["width"])), int(round(bbox["height"]))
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
        pl.opacity = max(0, min(255, int(round(float(ldef.get("defaultOpacity", 1.0)) * 255.0))))
        pl.blend_mode = _BLEND_MODES.get(ldef.get("blendMode", "normal"), BlendMode.NORMAL)
        layer_name_map[ldef["id"]] = layer_name
        total += 1

    if preset_norm == "psd2live":
        # Flat top-level structure yields the highest recognition accuracy in PSD2Live.
        for ldef in layers:
            lname = map_psd2live_layer_name(ldef, used_names)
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

    base_dir = character_dir.resolve()
    export_dir = character_dir / "export"
    if export_dir.is_symlink() or export_dir.resolve().parent != base_dir:
        raise ValueError("PSD export directory escapes character_dir")
    if out_path is None or composite:
        export_dir.mkdir(parents=True, exist_ok=True)
    default_filename = f"{char_id}-psd2live.psd" if preset_norm == "psd2live" else f"{char_id}-cubism.psd"
    out = out_path or (export_dir / default_filename)
    if out_path is None:
        if out.is_symlink() or out.resolve().parent != export_dir.resolve():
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
