#!/usr/bin/env python3
"""MorphoGem 2.5D/Live2D Environment Doctor (MIT License).

Checks Python version and package readiness for the deterministic Live2D 2.5D pipeline:
  * Python >= 3.10
  * Pillow (`PIL`)      - required for image IO
  * NumPy (`numpy`)     - required for array math & alignment
  * OpenCV (`cv2`)      - required for matting, de-halo, cavity cleanup, DIS flow
  * psd-tools (`psd_tools`) - required for grouped Cubism PSD export & audit
  * SciPy (`scipy`)     - optional (enables landmark TPS prior in build_morph.py;
                          without SciPy, build_morph.py degrades cleanly to DIS optical flow)

Prints JSON to stdout by default (use `--human` for readable text summary).
Exit code: 0 = ready (all required packages available), 1 = missing required package or Python < 3.10.

Examples:
  python scripts/live2d/doctor.py
  python scripts/live2d/doctor.py --json
  python scripts/live2d/doctor.py --human
"""

from __future__ import annotations

import argparse
import importlib
import json
import os
import platform
import sys
from pathlib import Path


def _configure_stdio_utf8() -> None:
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8", errors="replace")
            except Exception:
                pass


PACKAGES = [
    # (import_name, pip_name, required, purpose)
    ("PIL", "pillow", True, "image IO"),
    ("numpy", "numpy", True, "array math and FFT phase correlation"),
    ("cv2", "opencv-python-headless", True, "matting, de-halo, cavity cleanup, DIS optical flow"),
    ("psd_tools", "psd-tools", True, "Live2D Cubism grouped PSD export and verification"),
    ("scipy", "scipy", False, "landmark thin-plate-spline prior in build_morph.py (optional)"),
]

IMAGE_GEN_ENV = [
    ("GEMINI_API_KEY", "Gemini / Nano Banana image API"),
    ("GOOGLE_API_KEY", "Google AI Studio"),
    ("GOOGLE_CLOUD_PROJECT", "Vertex AI image models"),
    ("OPENAI_API_KEY", "OpenAI image API"),
    ("FAL_KEY", "fal.ai hosted image models"),
    ("REPLICATE_API_TOKEN", "Replicate hosted image models"),
]


def check_packages() -> tuple[list[dict], dict[str, dict]]:
    items: list[dict] = []
    by_mod: dict[str, dict] = {}
    for mod, pip_name, required, purpose in PACKAGES:
        try:
            m = importlib.import_module(mod)
            ver = getattr(m, "__version__", None) or getattr(m, "VERSION", None) or "unknown"
            entry = {
                "module": mod,
                "package": pip_name,
                "ok": True,
                "version": str(ver),
                "required": required,
                "purpose": purpose,
            }
        except Exception as exc:
            entry = {
                "module": mod,
                "package": pip_name,
                "ok": False,
                "version": None,
                "error": str(exc).splitlines()[0][:180],
                "required": required,
                "purpose": purpose,
            }
        items.append(entry)
        by_mod[mod] = entry
    return items, by_mod


def run() -> dict:
    py_ok = sys.version_info >= (3, 10)
    packages, by_mod = check_packages()
    image_gen = [{"env": k, "provider": desc} for k, desc in IMAGE_GEN_ENV if os.environ.get(k)]

    missing_required = [p["package"] for p in packages if p["required"] and not p["ok"]]
    missing_optional = [p["package"] for p in packages if not p["required"] and not p["ok"]]

    blocking: list[str] = []
    warnings: list[str] = []

    if not py_ok:
        blocking.append(f"Python {platform.python_version()} < 3.10")
    if missing_required:
        blocking.append(f"Missing required packages: {', '.join(missing_required)}")
    if missing_optional:
        warnings.append(
            f"Optional packages missing: {', '.join(missing_optional)} "
            "(build_morph.py will automatically fall back to OpenCV DIS optical flow)."
        )

    all_missing = [p["package"] for p in packages if not p["ok"]]
    fix = f"python -m pip install {' '.join(all_missing)}" if all_missing else None

    can_align = bool(py_ok and by_mod["PIL"]["ok"] and by_mod["numpy"]["ok"])
    can_slice = bool(can_align and by_mod["cv2"]["ok"])
    can_morph = bool(can_slice)
    can_morph_tps = bool(can_morph and by_mod["scipy"]["ok"])
    can_pack_psd = bool(py_ok and by_mod["PIL"]["ok"] and by_mod["psd_tools"]["ok"])

    return {
        "ok": not blocking,
        "ready": not blocking,
        "contractVersion": "1.0",
        "pipelineRoot": str(Path(__file__).resolve().parent),
        "python": {
            "version": platform.python_version(),
            "ok": py_ok,
            "executable": sys.executable,
            "platform": platform.system(),
        },
        "packages": packages,
        "modules": {
            k: {
                "ok": v["ok"],
                "version": v["version"],
                "package": v["package"],
                "required": v["required"],
                **({"error": v["error"]} if not v["ok"] else {}),
            }
            for k, v in by_mod.items()
        },
        "capabilities": {
            "alignCheck": can_align,
            "sliceLayers": can_slice,
            "buildLighting": can_slice,
            "buildMorphDis": can_morph,
            "buildMorphTps": can_morph_tps,
            "packCubismPsd": can_pack_psd,
            "auditRig": can_align,
        },
        "imageGeneration": {
            "envCredentials": image_gen,
            "note": "Agents may also use built-in image generation tools or MorphoGem 3D viewport renders.",
        },
        "blocking": blocking,
        "warnings": warnings,
        "fix": fix,
    }


def print_human(report: dict) -> None:
    def mark(ok: bool) -> str:
        return "OK " if ok else "!! "

    py = report["python"]
    print(f"{mark(py['ok'])}Python {py['version']} ({py['executable']})")
    for p in report["packages"]:
        tag = "" if p["required"] else " (optional)"
        detail = p["version"] if p["ok"] else p.get("error", "missing")
        print(f"{mark(p['ok'])}{p['module']} / {p['package']}{tag}: {detail}")
    for b in report["blocking"]:
        print(f"BLOCKING: {b}")
    for w in report["warnings"]:
        print(f"WARNING: {w}")
    if report["fix"]:
        print(f"FIX: {report['fix']}")
    print("READY" if report["ok"] else "NOT READY")


def main() -> int:
    _configure_stdio_utf8()
    ap = argparse.ArgumentParser(
        description="MorphoGem Live2D/2.5D Python environment self-check."
    )
    ap.add_argument(
        "--json",
        action="store_true",
        help="Print machine-readable JSON (default behavior).",
    )
    ap.add_argument(
        "--human",
        action="store_true",
        help="Print human-readable summary instead of JSON.",
    )
    args = ap.parse_args()

    report = run()
    if args.human and not args.json:
        print_human(report)
    else:
        print(json.dumps(report, indent=2, ensure_ascii=False))
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
