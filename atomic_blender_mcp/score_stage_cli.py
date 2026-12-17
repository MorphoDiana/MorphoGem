"""Standalone Python CLI wrapper for `evaluate_model_stage` and palette extraction.

Usage:
  python atomic_blender_mcp/score_stage_cli.py --stage clay --part-name Blade \
    --target-score 88 --ref-json refs.json --render-json renders.json --out-dir ./audit
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

REPO_ROOT = str(Path(__file__).resolve().parent.parent)
if REPO_ROOT not in sys.path:
    sys.path.insert(0, REPO_ROOT)

from atomic_blender_mcp.vector_defect_scorer import evaluate_model_stage


def main() -> None:
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8", errors="replace")
            except Exception:
                pass
    ap = argparse.ArgumentParser()
    ap.add_argument("--stage", required=True, choices=["clay", "coloring", "material"])
    ap.add_argument("--part-name", default="part")
    ap.add_argument("--target-score", type=float, default=88.0)
    ap.add_argument("--eval-size", type=int, default=512)
    ap.add_argument("--ref-json", required=True)
    ap.add_argument("--render-json", required=True)
    ap.add_argument("--expected-views", help="Comma-separated upstream view keys, e.g. front,left,right,back")
    ap.add_argument("--out-dir", required=True)
    args = ap.parse_args()

    refs = json.loads(Path(args.ref_json).read_text(encoding="utf-8"))
    renders = json.loads(Path(args.render_json).read_text(encoding="utf-8"))
    res = evaluate_model_stage(
        stage=args.stage,
        ref_view_paths=refs,
        render_view_paths=renders,
        out_dir=args.out_dir,
        part_name=args.part_name,
        target_score=args.target_score,
        eval_size=args.eval_size,
        normalize_bbox=True,
        expected_views=(None if args.expected_views is None else
                        [v.strip() for v in args.expected_views.split(",") if v.strip()]),
    )
    print(json.dumps(res, ensure_ascii=True))
    if not res.get("ok"):
        sys.exit(1)


if __name__ == "__main__":
    main()
